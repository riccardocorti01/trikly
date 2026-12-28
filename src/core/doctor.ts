import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { CheckpointManager } from './checkpoint.js';
import { detectProviders } from './detect.js';
import { getGitStatus } from './git.js';
import { t } from './i18n.js';
import { loadProjectMemory, TRIKLY_MEMORY_FILE } from './memory.js';
import type { SessionManager } from './session.js';
import { listSkills } from './skills.js';

const execFileAsync = promisify(execFile);

export interface DoctorReport {
  ok: boolean;
  report: string;
}

async function probeCliVersion(
  binary: string,
  args: string[],
): Promise<string | null> {
  try {
    const { stdout, stderr } = await execFileAsync(binary, args, {
      timeout: 3000,
      windowsHide: true,
    });
    const first = `${stdout}\n${stderr}`
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0);
    return first ?? null;
  } catch {
    return null;
  }
}

export async function runDoctor(
  cwd: string,
  session: SessionManager,
  checkpoints: CheckpointManager,
): Promise<DoctorReport> {
  const [npmVersion, gitVersion, providers, gitStatus, memory, cpList, skills] =
    await Promise.all([
      probeCliVersion('npm', ['-v']),
      probeCliVersion('git', ['--version']),
      detectProviders(),
      getGitStatus(cwd),
      loadProjectMemory(cwd),
      checkpoints.listCheckpoints(),
      listSkills(cwd),
    ]);

  const activeSkills = session.getActiveSkills();
  const connectedCount = providers.filter((p) => p.status === 'connected').length;

  const lines: string[] = [t('doctor.title')];

  // Runtime
  lines.push(`  Node.js       ${process.version}`);
  lines.push(`  npm           ${npmVersion ?? t('doctor.notDetected')}`);

  // CLIs
  for (const provider of providers) {
    const badge =
      provider.status === 'connected'
        ? `● ${t('sys.connected')}`
        : `○ ${t('sys.missing')}`;
    const detail =
      provider.status === 'connected'
        ? `${provider.path ?? ''}${provider.version ? ` (${provider.version})` : ''}`
        : t('sys.notInPath');
    lines.push(`  CLI ${provider.id.padEnd(9)} ${badge} — ${detail}`);
  }

  // Git
  if (!gitVersion) {
    lines.push(`  git           ${t('sys.notInPath')}`);
  } else if (!gitStatus.ok) {
    lines.push(`  git           ${gitVersion} — ${t('doctor.gitNotRepo')}`);
  } else if (!gitStatus.hasChanges) {
    lines.push(`  git           ${gitVersion} — ${t('doctor.gitClean')}`);
  } else {
    const changedCount = gitStatus.status
      .split(/\r?\n/)
      .filter((line) => line.trim().length > 0).length;
    lines.push(
      `  git           ${gitVersion} — ${t('doctor.gitDirty', { count: changedCount })}${gitStatus.hasStaged ? t('doctor.gitStaged') : ''}`,
    );
  }

  // Project state
  lines.push(
    `  ${TRIKLY_MEMORY_FILE.padEnd(13)} ${memory ? t('doctor.present', { count: memory.length }) : t('doctor.absent')}`,
  );
  lines.push(`  checkpoints   ${cpList.length} (.trikly/checkpoints/)`);
  lines.push(
    `  skills        ${t('doctor.skills', { installed: skills.length, active: activeSkills.length })}${activeSkills.length > 0 ? ` (${activeSkills.join(', ')})` : ''}`,
  );

  const ok = Boolean(npmVersion) && connectedCount > 0;
  return {
    ok,
    report: lines.join('\n'),
  };
}

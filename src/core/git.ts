import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { redactSecrets } from './secrets.js';

const execFileAsync = promisify(execFile);

export interface GitDiffResult {
  ok: boolean;
  diff: string;
  error?: string;
}

export interface GitStatusResult {
  ok: boolean;
  status: string;
  hasStaged: boolean;
  hasChanges: boolean;
  error?: string;
}

export interface GitCommitResult {
  ok: boolean;
  output: string;
}

export async function getGitDiff(
  cwd: string,
  staged = false,
): Promise<GitDiffResult> {
  const args = staged ? ['diff', '--staged'] : ['diff'];
  try {
    const { stdout } = await execFileAsync('git', args, {
      cwd,
      maxBuffer: 2 * 1024 * 1024,
      windowsHide: true,
    });
    return { ok: true, diff: redactSecrets(stdout.trimEnd()) };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, diff: '', error: redactSecrets(message) };
  }
}

export async function getGitStatus(cwd: string): Promise<GitStatusResult> {
  try {
    const { stdout } = await execFileAsync('git', ['status', '--short'], {
      cwd,
      maxBuffer: 512 * 1024,
      windowsHide: true,
    });
    const status = stdout.trimEnd();
    const lines = status
      .split(/\r?\n/)
      .filter((line) => line.trim().length > 0);
    const hasStaged = lines.some((line) => {
      const x = line[0] ?? ' ';
      return x !== ' ' && x !== '?';
    });
    return {
      ok: true,
      status,
      hasStaged,
      hasChanges: lines.length > 0,
    };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      status: '',
      hasStaged: false,
      hasChanges: false,
      error: message,
    };
  }
}

export async function commitChanges(
  cwd: string,
  message: string,
  stageAll: boolean,
): Promise<GitCommitResult> {
  const trimmed = message.trim();
  if (!trimmed) {
    return { ok: false, output: 'Messaggio di commit vuoto.' };
  }

  try {
    if (stageAll) {
      await execFileAsync('git', ['add', '-A'], { cwd, windowsHide: true });
    }
    const { stdout, stderr } = await execFileAsync(
      'git',
      ['commit', '-m', trimmed],
      { cwd, windowsHide: true },
    );
    const combined = `${stdout}\n${stderr}`.trim();
    return {
      ok: true,
      output: combined || `Commit creato: ${trimmed}`,
    };
  } catch (err: unknown) {
    const messageText = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      output: `Errore git commit: ${messageText}`,
    };
  }
}

export function extractConventionalCommit(raw: string): string {
  const withoutFences = raw
    .replace(/```[a-zA-Z]*\r?\n?/g, '')
    .replace(/```/g, '')
    .trim();

  const firstLine =
    withoutFences
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? '';

  return firstLine
    .replace(/^commit\s*message\s*:\s*/i, '')
    .replace(/^['"`]+|['"`]+$/g, '')
    .trim()
    .slice(0, 100);
}

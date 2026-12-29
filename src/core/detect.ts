import { execFile } from 'node:child_process';
import { constants as fsConstants } from 'node:fs';
import { access, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { planSafeSpawn } from './platform.js';
import type { ProviderId, ProviderInfo } from './types.js';

const execFileAsync = promisify(execFile);

export interface ProviderMeta {
  id: ProviderId;
  name: string;
  binary: string;
  description: string;
}

export const PROVIDER_ORDER: readonly ProviderId[] = ['agy', 'claude', 'codex'];

export const PROVIDERS_META: Record<ProviderId, ProviderMeta> = {
  agy: {
    id: 'agy',
    name: 'Antigravity',
    binary: 'agy',
    description: 'Antigravity CLI (Google DeepMind)',
  },
  claude: {
    id: 'claude',
    name: 'Claude Code',
    binary: 'claude',
    description: 'Anthropic Claude Code CLI',
  },
  codex: {
    id: 'codex',
    name: 'ChatGPT/Codex',
    binary: 'codex',
    description: 'OpenAI Codex CLI',
  },
};

export async function findBinaryInPath(binary: string): Promise<string | null> {
  const pathEnv = process.env.PATH ?? '';
  const dirs = pathEnv.split(path.delimiter).filter((dir) => dir.length > 0);
  const extensions =
    process.platform === 'win32'
      ? (process.env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';')
      : [''];

  for (const dir of dirs) {
    for (const ext of extensions) {
      const candidate = path.join(dir, `${binary}${ext}`);
      try {
        await access(candidate, fsConstants.X_OK);
        const info = await stat(candidate);
        if (info.isFile()) {
          return candidate;
        }
      } catch {
        // Candidate does not exist or is not executable.
      }
    }
  }

  return null;
}

export async function probeVersion(binPath: string): Promise<string | null> {
  try {
    const plan = planSafeSpawn(binPath, ['--version']);
    const { stdout, stderr } = await execFileAsync(plan.command, plan.args, {
      timeout: 2500,
      windowsHide: true,
      shell: plan.shell,
      maxBuffer: 64 * 1024,
    });
    const combined = `${stdout}\n${stderr}`;
    const firstLine = combined
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0);
    return firstLine ?? null;
  } catch (err: unknown) {
    if (err && typeof err === 'object') {
      const stdout =
        'stdout' in err && typeof err.stdout === 'string' ? err.stdout : '';
      const stderr =
        'stderr' in err && typeof err.stderr === 'string' ? err.stderr : '';
      const firstLine = `${stdout}\n${stderr}`
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find((line) => line.length > 0);
      if (firstLine && firstLine.length <= 120) {
        return firstLine;
      }
    }
    return null;
  }
}

export interface BinaryInspection {
  resolvedPath: string;
  isGuiIde: boolean;
  reason?: string;
}

export async function inspectBinaryPath(
  binPath: string,
): Promise<BinaryInspection> {
  let resolvedPath = binPath;
  try {
    resolvedPath = await realpath(binPath);
  } catch {
    resolvedPath = binPath;
  }

  const normalized = resolvedPath.split(path.sep).join('/');
  if (/\.app\/Contents\//i.test(normalized)) {
    return {
      resolvedPath,
      isGuiIde: true,
      reason: `Launcher app desktop rilevato (${resolvedPath})`,
    };
  }
  if (/antigravity-ide/i.test(normalized)) {
    return {
      resolvedPath,
      isGuiIde: true,
      reason: `Launcher Antigravity IDE rilevato (${resolvedPath})`,
    };
  }

  return { resolvedPath, isGuiIde: false };
}

export async function detectProvider(id: ProviderId): Promise<ProviderInfo> {
  const meta = PROVIDERS_META[id];
  const checkedAt = new Date().toISOString();
  const binPath = await findBinaryInPath(meta.binary);

  if (!binPath) {
    return {
      id: meta.id,
      name: meta.name,
      binary: meta.binary,
      status: 'missing',
      path: null,
      version: null,
      checkedAt,
    };
  }

  const inspection = id === 'agy' ? await inspectBinaryPath(binPath) : null;
  if (inspection?.isGuiIde) {
    return {
      id: meta.id,
      name: meta.name,
      binary: meta.binary,
      status: 'connected',
      path: binPath,
      version: 'GUI IDE launcher (non-CLI)',
      checkedAt,
    };
  }

  const version = await probeVersion(binPath);

  return {
    id: meta.id,
    name: meta.name,
    binary: meta.binary,
    status: 'connected',
    path: binPath,
    version,
    checkedAt,
  };
}

export async function detectProviders(): Promise<ProviderInfo[]> {
  return Promise.all(PROVIDER_ORDER.map((id) => detectProvider(id)));
}

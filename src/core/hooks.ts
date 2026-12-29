import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { t } from './i18n.js';
import { redactSecrets } from './secrets.js';
import { getWorkspaceTrustStatus } from './trust.js';

export const SAFE_HOOK_ENV_KEYS = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'TMPDIR',
  'TEMP',
  'TMP',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TERM',
  'NO_COLOR',
  'FORCE_COLOR',
  'SystemRoot',
  'ComSpec',
  'USERPROFILE',
  'PATHEXT',
] as const;

const MAX_HOOK_OUTPUT_BYTES = 64 * 1024;
const HOOK_KILL_GRACE_MS = 500;

function buildSafeHookEnv(
  event: HookEvent,
  payload: Record<string, unknown>,
  toolName?: string,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of SAFE_HOOK_ENV_KEYS) {
    const val = process.env[key];
    if (val !== undefined) {
      env[key] = val;
    }
  }
  env.TRIKLY_HOOK_EVENT = event;
  env.TRIKLY_TOOL_NAME = toolName ?? '';
  env.TRIKLY_HOOK_PAYLOAD = redactSecrets(JSON.stringify(payload));
  return env;
}

export type HookEvent = 'PreToolUse' | 'PostToolUse' | 'Stop';

export interface HookRule {
  matcher?: string;
  command: string;
}

export interface HooksConfig {
  PreToolUse: HookRule[];
  PostToolUse: HookRule[];
  Stop: HookRule[];
}

export interface HookRunResult {
  blocked: boolean;
  skippedUntrusted?: boolean;
  reason?: string;
  outputs: string[];
}

export function countConfiguredHooks(config: HooksConfig): number {
  return (
    config.PreToolUse.length +
    config.PostToolUse.length +
    config.Stop.length
  );
}

function normalizeRules(raw: unknown): HookRule[] {
  if (!Array.isArray(raw)) return [];
  const rules: HookRule[] = [];
  for (const entry of raw) {
    if (typeof entry === 'string' && entry.trim().length > 0) {
      rules.push({ command: entry.trim() });
    } else if (entry && typeof entry === 'object') {
      const obj = entry as { matcher?: unknown; command?: unknown };
      if (typeof obj.command === 'string' && obj.command.trim().length > 0) {
        rules.push({
          matcher:
            typeof obj.matcher === 'string' && obj.matcher.trim().length > 0
              ? obj.matcher.trim()
              : undefined,
          command: obj.command.trim(),
        });
      }
    }
  }
  return rules;
}

export async function loadHooksConfig(cwd: string): Promise<HooksConfig> {
  const hooksPath = path.join(path.resolve(cwd), '.trikly', 'hooks.json');
  try {
    const raw = await readFile(hooksPath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') {
      return { PreToolUse: [], PostToolUse: [], Stop: [] };
    }
    const obj = parsed as Partial<Record<HookEvent, unknown>> & {
      hooks?: Partial<Record<HookEvent, unknown>>;
    };
    const root = obj.hooks && typeof obj.hooks === 'object' ? obj.hooks : obj;
    return {
      PreToolUse: normalizeRules(root.PreToolUse),
      PostToolUse: normalizeRules(root.PostToolUse),
      Stop: normalizeRules(root.Stop),
    };
  } catch {
    return { PreToolUse: [], PostToolUse: [], Stop: [] };
  }
}

function matcherApplies(matcher: string | undefined, toolName?: string): boolean {
  if (!matcher || matcher === '*') return true;
  if (!toolName) return false;
  try {
    return new RegExp(matcher, 'i').test(toolName);
  } catch {
    return toolName.toLowerCase() === matcher.toLowerCase();
  }
}

function executeSingleHook(
  cwd: string,
  command: string,
  event: HookEvent,
  payload: Record<string, unknown>,
  toolName?: string,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let truncated = false;
    let settled = false;
    let killTimer: NodeJS.Timeout | null = null;

    const child = spawn(command, {
      cwd,
      shell: true,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: buildSafeHookEnv(event, payload, toolName),
    });

    const cleanup = (): void => {
      clearTimeout(timer);
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = null;
      }
    };

    const timer = setTimeout(() => {
      if (settled) return;
      try {
        child.kill('SIGTERM');
      } catch {
        // Ignore.
      }
      killTimer = setTimeout(() => {
        if (settled) return;
        try {
          child.kill('SIGKILL');
        } catch {
          // Ignore.
        }
      }, HOOK_KILL_GRACE_MS);
      killTimer.unref?.();
    }, 15_000);
    timer.unref?.();

    const appendBounded = (
      chunk: Buffer,
      target: Buffer[],
      current: number,
    ): number => {
      if (current >= MAX_HOOK_OUTPUT_BYTES) {
        truncated = true;
        return current;
      }
      const remaining = MAX_HOOK_OUTPUT_BYTES - current;
      if (chunk.length > remaining) {
        target.push(chunk.subarray(0, remaining));
        truncated = true;
        return MAX_HOOK_OUTPUT_BYTES;
      }
      target.push(chunk);
      return current + chunk.length;
    };

    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutBytes = appendBounded(chunk, stdoutChunks, stdoutBytes);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderrBytes = appendBounded(chunk, stderrChunks, stderrBytes);
    });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({
        exitCode: 1,
        stdout: redactSecrets(Buffer.concat(stdoutChunks).toString('utf8')),
        stderr: redactSecrets(err.message),
      });
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      const suffix = truncated ? '\n[output hook troncato]' : '';
      resolve({
        exitCode: code ?? 1,
        stdout: redactSecrets(Buffer.concat(stdoutChunks).toString('utf8') + suffix),
        stderr: redactSecrets(Buffer.concat(stderrChunks).toString('utf8')),
      });
    });
  });
}

export async function runHooks(
  cwd: string,
  event: HookEvent,
  payload: Record<string, unknown>,
  toolName?: string,
): Promise<HookRunResult> {
  const config = await loadHooksConfig(cwd);
  const rules = config[event].filter((rule) =>
    matcherApplies(rule.matcher, toolName),
  );
  if (rules.length === 0) {
    return { blocked: false, outputs: [] };
  }

  // Never execute repository hooks unless the workspace is explicitly trusted
  // and .trikly/hooks.json matches the authorized SHA-256 hash.
  const trustStatus = await getWorkspaceTrustStatus(cwd);
  if (!trustStatus.trusted) {
    return {
      blocked: false,
      skippedUntrusted: true,
      reason:
        trustStatus.reason === 'hooks_changed'
          ? t('trust.hooksChanged', { count: rules.length })
          : t('trust.hooksBlocked', { count: rules.length }),
      outputs: [],
    };
  }

  const outputs: string[] = [];
  for (const rule of rules) {
    const res = await executeSingleHook(cwd, rule.command, event, payload, toolName);
    const combined = redactSecrets(`${res.stderr}\n${res.stdout}`.trim());
    if (combined) {
      outputs.push(combined);
    }
    if (event === 'PreToolUse' && res.exitCode === 2) {
      return {
        blocked: true,
        reason:
          combined || `Hook PreToolUse (${rule.command}) ha bloccato il tool (exit 2).`,
        outputs,
      };
    }
  }

  return { blocked: false, outputs };
}

export function formatHooksSummary(config: HooksConfig): string {
  const events: readonly HookEvent[] = ['PreToolUse', 'PostToolUse', 'Stop'];
  const total = countConfiguredHooks(config);
  if (total === 0) {
    return t('hooks.empty');
  }

  const lines: string[] = [t('hooks.title')];
  for (const ev of events) {
    const list = config[ev];
    if (list.length === 0) {
      lines.push(`  ${ev}: ${t('hooks.none')}`);
      continue;
    }
    lines.push(`  ${ev} (${list.length}):`);
    for (const rule of list) {
      const m = rule.matcher ? ` [${rule.matcher}]` : '';
      lines.push(`    - ${rule.command}${m}`);
    }
  }
  return lines.join('\n');
}

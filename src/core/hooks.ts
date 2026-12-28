import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { t } from './i18n.js';
import { sanitizeChildEnv } from './security.js';

const MAX_HOOK_OUTPUT_BYTES = 256 * 1024;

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
  reason?: string;
  outputs: string[];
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
    let stdout = '';
    let stderr = '';
    let settled = false;

    const child = spawn(command, {
      cwd,
      shell: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...sanitizeChildEnv(process.env),
        TRIKLY_HOOK_EVENT: event,
        TRIKLY_TOOL_NAME: toolName ?? '',
        TRIKLY_HOOK_PAYLOAD: JSON.stringify(payload),
      },
    });

    const timer = setTimeout(() => {
      if (!settled) {
        child.kill('SIGTERM');
      }
    }, 15_000);

    child.stdout.on('data', (chunk: Buffer) => {
      if (stdout.length < MAX_HOOK_OUTPUT_BYTES) {
        stdout += chunk.toString('utf8').slice(0, MAX_HOOK_OUTPUT_BYTES - stdout.length);
      }
    });
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length < MAX_HOOK_OUTPUT_BYTES) {
        stderr += chunk.toString('utf8').slice(0, MAX_HOOK_OUTPUT_BYTES - stderr.length);
      }
    });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ exitCode: 1, stdout, stderr: err.message });
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ exitCode: code ?? 1, stdout, stderr });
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

  const outputs: string[] = [];
  for (const rule of rules) {
    const res = await executeSingleHook(cwd, rule.command, event, payload, toolName);
    const combined = `${res.stderr}\n${res.stdout}`.trim();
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
  const total = events.reduce((sum, ev) => sum + config[ev].length, 0);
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

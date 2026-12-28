import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { t } from './i18n.js';
import type { ToolName } from './types.js';

export type PermissionMode = 'manual' | 'acceptEdits' | 'plan' | 'auto';

export const PERMISSION_MODES: readonly PermissionMode[] = [
  'manual',
  'acceptEdits',
  'plan',
  'auto',
];

export interface PermissionRules {
  allow: string[];
  ask: string[];
  deny: string[];
}

export interface PermissionDecision {
  decision: 'allow' | 'ask' | 'deny';
  reason?: string;
}

const EMPTY_RULES: PermissionRules = {
  allow: [],
  ask: [],
  deny: [],
};

const READ_ONLY_TOOLS = new Set<ToolName>([
  'list_files',
  'read_file',
  'search_code',
]);

const DANGEROUS_SHELL_PATTERNS: ReadonlyArray<{ label: string; pattern: RegExp }> = [
  {
    label: 'comando distruttivo (rm -rf)',
    pattern: /\brm\s+-[a-zA-Z]*r[a-zA-Z]*f|\brm\s+-[a-zA-Z]*f[a-zA-Z]*r/i,
  },
  {
    label: 'pipe-to-shell (curl/wget | sh/bash)',
    pattern: /\b(curl|wget)\b[^\n|]*\|\s*(sudo\s+)?(sh|bash|zsh|pwsh|powershell)\b/i,
  },
  {
    label: 'git push --force',
    pattern: /\bgit\s+push\b[^\n]*(\s-f\b|\s--force\b|\s--force-with-lease\b)/i,
  },
  {
    label: 'comando di sistema distruttivo (mkfs/dd)',
    pattern: /\b(mkfs\.|dd\s+if=|:\(\)\s*\{)/i,
  },
];

export function isPermissionMode(value: string): value is PermissionMode {
  return (
    value === 'manual' ||
    value === 'acceptEdits' ||
    value === 'plan' ||
    value === 'auto'
  );
}

export function nextPermissionMode(current: PermissionMode): PermissionMode {
  const idx = PERMISSION_MODES.indexOf(current);
  const next = PERMISSION_MODES[(idx + 1) % PERMISSION_MODES.length];
  return next ?? 'manual';
}

export function describePermissionMode(mode: PermissionMode): string {
  switch (mode) {
    case 'manual':
      return t('perm.manual');
    case 'acceptEdits':
      return t('perm.acceptEdits');
    case 'plan':
      return t('perm.plan');
    case 'auto':
      return t('perm.auto');
  }
}

export async function loadPermissionRules(cwd: string): Promise<PermissionRules> {
  const settingsPath = path.join(path.resolve(cwd), '.trikly', 'settings.json');
  try {
    const raw = await readFile(settingsPath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') {
      return { allow: [], ask: [], deny: [] };
    }
    const obj = parsed as { permissions?: unknown };
    const perms =
      obj.permissions && typeof obj.permissions === 'object'
        ? (obj.permissions as Partial<PermissionRules>)
        : (parsed as Partial<PermissionRules>);

    const toStringList = (val: unknown): string[] =>
      Array.isArray(val)
        ? val.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
        : [];

    return {
      allow: toStringList(perms.allow),
      ask: toStringList(perms.ask),
      deny: toStringList(perms.deny),
    };
  } catch {
    return { allow: [], ask: [], deny: [] };
  }
}

function getActionSubject(tool: ToolName, args: Record<string, unknown>): string {
  if ((tool === 'apply_edit' || tool === 'read_file') && typeof args.path === 'string') {
    return `${tool}:${args.path}`;
  }
  if (tool === 'list_files' && typeof args.dir === 'string') {
    return `${tool}:${args.dir}`;
  }
  if (tool === 'search_code' && typeof args.query === 'string') {
    return `${tool}:${args.query}`;
  }
  if (tool === 'run_command' && typeof args.command === 'string') {
    return `${tool}:${args.command}`;
  }
  return tool;
}

function matchesRule(rule: string, tool: ToolName, subject: string): boolean {
  const trimmed = rule.trim();
  if (!trimmed) return false;
  if (trimmed === '*' || trimmed === tool) return true;
  if (trimmed.endsWith('*')) {
    return subject.startsWith(trimmed.slice(0, -1));
  }
  return subject === trimmed || subject.includes(trimmed);
}

export function isSensitivePath(rawPath: string): boolean {
  const normalized = rawPath
    .split(path.sep)
    .join('/')
    .replace(/^(?:\.\/)+/, '')
    .toLowerCase();
  const base = path.posix.basename(normalized);
  return (
    normalized === '.git' ||
    normalized.startsWith('.git/') ||
    normalized.includes('/.git/') ||
    normalized === '.env' ||
    normalized.startsWith('.env.') ||
    normalized.includes('/.env') ||
    normalized === '.trikly/settings.json' ||
    normalized === '.trikly/hooks.json' ||
    normalized === '.npmrc' ||
    normalized.endsWith('/.npmrc') ||
    base === 'id_rsa' ||
    base === 'id_ed25519' ||
    base.endsWith('.pem') ||
    base.endsWith('.key')
  );
}

function findDangerousShellPattern(command: string): string | null {
  for (const entry of DANGEROUS_SHELL_PATTERNS) {
    if (entry.pattern.test(command)) {
      return entry.label;
    }
  }
  return null;
}

export function evaluateToolPermission(params: {
  mode: PermissionMode;
  tool: ToolName;
  args: Record<string, unknown>;
  rules?: PermissionRules;
}): PermissionDecision {
  const { mode, tool, args } = params;
  const rules = params.rules ?? EMPTY_RULES;
  const subject = getActionSubject(tool, args);

  // 1. Deny rules ALWAYS win
  for (const rule of rules.deny) {
    if (matchesRule(rule, tool, subject)) {
      return {
        decision: 'deny',
        reason: `bloccato da regola deny (${rule})`,
      };
    }
  }

  // 2. Hard safety guards for sensitive paths & destructive commands
  if (tool === 'apply_edit' && typeof args.path === 'string' && isSensitivePath(args.path)) {
    if (mode === 'auto' || mode === 'plan') {
      return {
        decision: 'deny',
        reason: `modifica bloccata su file sensibile (${args.path}) in modalità ${mode}`,
      };
    }
    return {
      decision: 'ask',
      reason: `attenzione: modifica su file sensibile (${args.path})`,
    };
  }

  if (tool === 'read_file' && typeof args.path === 'string' && isSensitivePath(args.path)) {
    const explicitlyAllowed = rules.allow.some((rule) =>
      matchesRule(rule, tool, subject),
    );
    if (!explicitlyAllowed) {
      return {
        decision: 'deny',
        reason: `lettura bloccata su file sensibile (${args.path})`,
      };
    }
  }

  if (tool === 'run_command' && typeof args.command === 'string') {
    const danger = findDangerousShellPattern(args.command);
    if (danger) {
      if (mode === 'auto' || mode === 'plan') {
        return {
          decision: 'deny',
          reason: `bloccato ${danger} in modalità ${mode}`,
        };
      }
      return {
        decision: 'ask',
        reason: `attenzione: rilevato ${danger}`,
      };
    }
  }

  // 3. Read-only tools are always allowed (unless explicitly denied above)
  if (READ_ONLY_TOOLS.has(tool)) {
    return { decision: 'allow' };
  }

  // 4. Plan mode blocks all mutating/shell tools
  if (mode === 'plan') {
    return {
      decision: 'deny',
      reason: `modalità plan (sola lettura) — premi Shift+Tab per cambiare`,
    };
  }

  // 5. Explicit ask rules override allow rules
  for (const rule of rules.ask) {
    if (matchesRule(rule, tool, subject)) {
      return { decision: 'ask', reason: `regola ask (${rule})` };
    }
  }

  // 6. Explicit allow rules
  for (const rule of rules.allow) {
    if (matchesRule(rule, tool, subject)) {
      return { decision: 'allow' };
    }
  }

  // 7. Mode defaults
  switch (mode) {
    case 'manual':
      return { decision: 'ask' };
    case 'acceptEdits':
      return {
        decision: tool === 'apply_edit' || tool === 'undo_last_edit' ? 'allow' : 'ask',
      };
    case 'auto':
      return { decision: 'allow' };
  }
}

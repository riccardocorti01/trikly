import { getLanguageSystemInstruction, t } from './i18n.js';
import { buildProviderInvocation, runProviderStream } from './router.js';
import type { PendingApprovalInput, ProviderId, ProviderInfo } from './types.js';

export interface ArenaEntry {
  provider: ProviderId;
  ok: boolean;
  durationMs: number;
  summary: string;
  output: string;
  readOnlyEnforced?: boolean;
  error?: string;
}

export interface ArenaResult {
  task: string;
  entries: ArenaEntry[];
  createdAt: string;
}

export interface RunArenaOptions {
  task: string;
  providers: ProviderInfo[];
  cwd: string;
  projectMemory?: string | null;
  activeSkillsPrompt?: string;
  pinnedFilesPrompt?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  requestApproval?: (approval: PendingApprovalInput) => Promise<boolean>;
}

function summarizeOutput(text: string): string {
  const clean = text.trim();
  if (!clean) return '(nessun output)';
  const lines = clean
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const preview = lines.slice(0, 3).join(' / ');
  return preview.length > 180 ? `${preview.slice(0, 180)}…` : preview;
}

export async function runArena(options: RunArenaOptions): Promise<ArenaResult> {
  const connected = options.providers.filter((p) => p.status === 'connected');
  if (connected.length === 0) {
    return {
      task: options.task,
      entries: [],
      createdAt: new Date().toISOString(),
    };
  }

  const promptSections = [
    'Sei in modalità /arena (SOLA LETTURA / PROPOSTA).',
    getLanguageSystemInstruction(),
    'NON modificare file sul disco. Proponi una soluzione concisa, concreta e pronta da applicare (file da toccare, strategia, eventuali rischi/snippet).',
    `Directory di lavoro: ${options.cwd}`,
  ];

  if (options.projectMemory?.trim()) {
    promptSections.push(`Memoria di progetto (TRIKLY.md):\n${options.projectMemory.trim()}`);
  }
  if (options.activeSkillsPrompt?.trim()) {
    promptSections.push(`Skill attive:\n${options.activeSkillsPrompt.trim()}`);
  }
  if (options.pinnedFilesPrompt?.trim()) {
    promptSections.push(options.pinnedFilesPrompt.trim());
  }

  promptSections.push(`[TASK]\n${options.task}`);
  const fullPrompt = promptSections.join('\n\n---\n\n');

  // 1. Check native read-only enforcement and request approvals SEQUENTIALLY
  // so multiple unguarded providers never collide on a single UI prompt.
  const preRejected = new Map<ProviderId, ArenaEntry>();
  const approvedToRun: Array<{ provider: ProviderInfo; readOnlyEnforced: boolean }> = [];

  for (const provider of connected) {
    let previewEnforced = false;
    try {
      previewEnforced = buildProviderInvocation(provider, fullPrompt, {
        enforceReadOnly: true,
      }).readOnlyEnforced;
    } catch {
      previewEnforced = false;
    }

    if (!previewEnforced) {
      const approved = options.requestApproval
        ? await options.requestApproval({
            kind: 'command',
            command: `[arena: read-only non garantito su ${provider.id} (TRIKLY_*_ARGS)]`,
            cwd: options.cwd,
          })
        : false;
      if (!approved) {
        const msg = `Esecuzione annullata: read-only nativo non garantito su ${provider.id} (override TRIKLY_*_ARGS attivo).`;
        preRejected.set(provider.id, {
          provider: provider.id,
          ok: false,
          durationMs: 0,
          summary: msg,
          output: '',
          readOnlyEnforced: false,
          error: msg,
        });
        continue;
      }
    }

    approvedToRun.push({ provider, readOnlyEnforced: previewEnforced });
  }

  // 2. Run all authorized providers in parallel.
  const settled = await Promise.allSettled(
    approvedToRun.map(async ({ provider, readOnlyEnforced }): Promise<ArenaEntry> => {
      const start = Date.now();
      const res = await runProviderStream({
        provider,
        prompt: fullPrompt,
        cwd: options.cwd,
        signal: options.signal,
        timeoutMs: options.timeoutMs ?? 90_000,
        enforceReadOnly: true,
      });
      const durationMs = Date.now() - start;
      const output = res.stdout.trim();
      if (res.ok) {
        return {
          provider: provider.id,
          ok: true,
          durationMs,
          summary: summarizeOutput(output),
          output,
          readOnlyEnforced,
        };
      }
      return {
        provider: provider.id,
        ok: false,
        durationMs,
        summary: res.error ?? 'errore',
        output,
        readOnlyEnforced,
        error: res.error ?? (res.stderr.trim() || 'Errore sconosciuto'),
      };
    }),
  );

  const ranEntries = new Map<ProviderId, ArenaEntry>();
  settled.forEach((item, idx) => {
    const providerId = approvedToRun[idx]?.provider.id ?? 'agy';
    if (item.status === 'fulfilled') {
      ranEntries.set(providerId, item.value);
      return;
    }
    const reason =
      item.reason instanceof Error ? item.reason.message : String(item.reason);
    ranEntries.set(providerId, {
      provider: providerId,
      ok: false,
      durationMs: 0,
      summary: reason,
      output: '',
      error: reason,
    });
  });

  const entries: ArenaEntry[] = connected.map((provider) => {
    const rejected = preRejected.get(provider.id);
    if (rejected) return rejected;
    const ran = ranEntries.get(provider.id);
    if (ran) return ran;
    return {
      provider: provider.id,
      ok: false,
      durationMs: 0,
      summary: 'Errore sconosciuto',
      output: '',
      error: 'Errore sconosciuto',
    };
  });

  return {
    task: options.task,
    entries,
    createdAt: new Date().toISOString(),
  };
}

export function formatArenaComparison(result: ArenaResult): string {
  if (result.entries.length === 0) {
    return t('sys.arenaNoProviders');
  }

  const lines: string[] = [
    t('sys.arenaTitle', { count: result.entries.length, task: result.task }),
  ];

  result.entries.forEach((entry, index) => {
    const num = index + 1;
    const status = entry.ok ? '✓ ok' : '✗ err';
    const secs = (entry.durationMs / 1000).toFixed(1);
    lines.push(`  [${num}] ${entry.provider.padEnd(7)} ${status.padEnd(6)} ${secs}s`);
    lines.push(`      ${entry.summary}`);
  });

  lines.push('');
  lines.push(t('sys.arenaPickHint'));
  return lines.join('\n');
}

export function pickArenaEntry(
  result: ArenaResult,
  selector: string,
): ArenaEntry | null {
  const clean = selector.trim().toLowerCase();
  if (!clean) return null;

  if (/^[1-9]$/.test(clean)) {
    const idx = Number(clean) - 1;
    return result.entries[idx] ?? null;
  }

  return (
    result.entries.find((entry) => entry.provider.toLowerCase() === clean) ?? null
  );
}

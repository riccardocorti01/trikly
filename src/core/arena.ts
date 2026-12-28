import { getLanguageSystemInstruction, t } from './i18n.js';
import { runProviderStream } from './router.js';
import type { ProviderId, ProviderInfo } from './types.js';

export interface ArenaEntry {
  provider: ProviderId;
  ok: boolean;
  durationMs: number;
  summary: string;
  output: string;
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

  const settled = await Promise.allSettled(
    connected.map(async (provider): Promise<ArenaEntry> => {
      const start = Date.now();
      const res = await runProviderStream({
        provider,
        prompt: fullPrompt,
        cwd: options.cwd,
        signal: options.signal,
        timeoutMs: options.timeoutMs ?? 90_000,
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
        };
      }
      return {
        provider: provider.id,
        ok: false,
        durationMs,
        summary: res.error ?? 'errore',
        output,
        error: res.error ?? (res.stderr.trim() || 'Errore sconosciuto'),
      };
    }),
  );

  const entries: ArenaEntry[] = settled.map((item, idx) => {
    const providerId = connected[idx]?.id ?? 'agy';
    if (item.status === 'fulfilled') {
      return item.value;
    }
    const reason =
      item.reason instanceof Error ? item.reason.message : String(item.reason);
    return {
      provider: providerId,
      ok: false,
      durationMs: 0,
      summary: reason,
      output: '',
      error: reason,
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

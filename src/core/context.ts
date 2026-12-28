import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { t } from './i18n.js';
import { loadProjectMemory, TRIKLY_MEMORY_FILE } from './memory.js';
import type { SessionManager } from './session.js';
import { buildActiveSkillsPrompt } from './skills.js';
import {
  resolveSafeRealPath,
  toCanonicalRelativePosix,
} from './security.js';

const MAX_PINNED_FILE_BYTES = 128 * 1024;
const MAX_PINNED_CHARS = 12_000;

export interface LoadedPinnedFile {
  path: string;
  content: string;
  chars: number;
  truncated: boolean;
}

export interface PinnedFilesBundle {
  prompt: string;
  loaded: LoadedPinnedFile[];
  skipped: Array<{ path: string; reason: string }>;
}

const FILE_MENTION_REGEX = /(?:^|\s)@([a-zA-Z0-9._\-/]+)/g;

export function extractFileMentions(text: string): string[] {
  const found = new Set<string>();
  FILE_MENTION_REGEX.lastIndex = 0;

  let match: RegExpExecArray | null;
  while ((match = FILE_MENTION_REGEX.exec(text)) !== null) {
    const raw = match[1]?.replace(/[.,;:!?)]+$/, '');
    if (raw && !raw.startsWith('/')) {
      found.add(raw);
    }
  }

  return Array.from(found);
}

export function estimateTokens(chars: number): number {
  return Math.ceil(Math.max(0, chars) / 4);
}

export async function loadPinnedFile(
  cwd: string,
  targetPath: string,
): Promise<{ ok: true; file: LoadedPinnedFile } | { ok: false; reason: string }> {
  try {
    const absPath = await resolveSafeRealPath(cwd, targetPath);
    const relPath = toCanonicalRelativePosix(cwd, absPath);
    const info = await stat(absPath);

    if (!info.isFile()) {
      return { ok: false, reason: 'non è un file' };
    }
    if (info.size > MAX_PINNED_FILE_BYTES) {
      return { ok: false, reason: `troppo grande (${info.size} byte)` };
    }

    const buf = await readFile(absPath);
    const sample = Math.min(buf.length, 4096);
    for (let i = 0; i < sample; i++) {
      if (buf[i] === 0) {
        return { ok: false, reason: 'file binario' };
      }
    }

    let content = buf.toString('utf8');
    let truncated = false;
    if (content.length > MAX_PINNED_CHARS) {
      content = `${content.slice(0, MAX_PINNED_CHARS)}\n… (troncato)`;
      truncated = true;
    }

    return {
      ok: true,
      file: {
        path: relPath,
        content,
        chars: content.length,
        truncated,
      },
    };
  } catch (err: unknown) {
    return {
      ok: false,
      reason: err instanceof Error ? err.message : 'file non leggibile',
    };
  }
}

export async function buildPinnedFilesPrompt(
  cwd: string,
  paths: readonly string[],
): Promise<PinnedFilesBundle> {
  if (paths.length === 0) {
    return { prompt: '', loaded: [], skipped: [] };
  }

  const loaded: LoadedPinnedFile[] = [];
  const skipped: Array<{ path: string; reason: string }> = [];

  for (const relPath of paths) {
    const res = await loadPinnedFile(cwd, relPath);
    if (res.ok) {
      loaded.push(res.file);
    } else {
      skipped.push({ path: relPath, reason: res.reason });
    }
  }

  if (loaded.length === 0) {
    return { prompt: '', loaded, skipped };
  }

  const sections = loaded.map(
    (file) =>
      `[PINNED_FILE: ${file.path}]\n\`\`\`\n${file.content}\n\`\`\``,
  );

  return {
    prompt: `File pinnati nel contesto (@file):\n${sections.join('\n\n')}`,
    loaded,
    skipped,
  };
}

export async function buildContextReport(
  cwd: string,
  session: SessionManager,
): Promise<string> {
  const pinnedPaths = session.getPinnedFiles();
  const activeSkills = session.getActiveSkills();
  const activePlan = session.getActivePlan();
  const recent = session.getRecentMessages(10);

  const [memory, pinnedBundle, skillsPrompt] = await Promise.all([
    loadProjectMemory(cwd),
    buildPinnedFilesPrompt(cwd, pinnedPaths),
    buildActiveSkillsPrompt(cwd, activeSkills),
  ]);

  const memoryChars = memory?.length ?? 0;
  const planChars = activePlan?.length ?? 0;
  const skillsChars = skillsPrompt.length;
  const pinnedChars = pinnedBundle.loaded.reduce((sum, f) => sum + f.chars, 0);
  const historyChars = recent.reduce((sum, m) => sum + m.content.length, 0);
  const totalChars =
    memoryChars + planChars + skillsChars + pinnedChars + historyChars;

  const lines: string[] = [t('context.title')];
  lines.push(
    `  ${TRIKLY_MEMORY_FILE.padEnd(14)} ${memory ? `${memoryChars} chars (~${estimateTokens(memoryChars)} tok)` : t('context.none')}`,
  );
  lines.push(
    `  ${t('context.planLabel').padEnd(14)} ${activePlan ? `${planChars} chars (~${estimateTokens(planChars)} tok)` : t('context.none')}`,
  );
  lines.push(
    `  ${t('context.skillsLabel').padEnd(14)} ${activeSkills.length > 0 ? `${activeSkills.join(', ')} (${skillsChars} chars)` : t('context.noneFem')}`,
  );
  lines.push(
    `  ${t('context.pinnedLabel').padEnd(14)} ${pinnedBundle.loaded.length > 0 ? pinnedBundle.loaded.map((f) => `${f.path} (${f.chars}c)`).join(', ') : t('context.none')}`,
  );
  if (pinnedBundle.skipped.length > 0) {
    lines.push(
      `  ${t('context.ignoredLabel').padEnd(14)} ${pinnedBundle.skipped.map((s) => `${s.path} (${s.reason})`).join(', ')}`,
    );
  }
  lines.push(
    `  ${t('context.historyLabel').padEnd(14)} ${t('context.messages', { count: recent.length, chars: historyChars })}`,
  );
  lines.push(
    `  ${t('context.total', { chars: totalChars, tokens: estimateTokens(totalChars) })}`,
  );

  return lines.join('\n');
}

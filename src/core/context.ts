import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import type { EngineEventBus } from '../engine/events.js';
import {
  defaultRepoAnalyzer,
  type RepoAnalysisResult,
  type RepoAnalyzer,
} from '../engine/repo-analyzer.js';
import { t } from './i18n.js';
import { loadProjectMemory, TRIKLY_MEMORY_FILE } from './memory.js';
import { isSensitiveFilePath } from './secrets.js';
import type { SessionManager } from './session.js';
import { buildActiveSkillsPrompt } from './skills.js';
import { resolveSafePath, toPosixRelative } from './tools.js';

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
    const absPath = resolveSafePath(cwd, targetPath);
    const relPath = toPosixRelative(cwd, absPath);
    if (isSensitiveFilePath(relPath) || isSensitiveFilePath(targetPath)) {
      return { ok: false, reason: 'file sensibile protetto (.env/chiave)' };
    }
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

export interface FormatProjectContextOptions {
  maxChars?: number;
  projectMemory?: string | null;
  pinnedFiles?: readonly string[];
}

export function formatProjectContextPrompt(
  analysis: RepoAnalysisResult,
  options?: FormatProjectContextOptions,
): string {
  const maxChars = Math.max(200, options?.maxChars ?? 2400);
  const memoryLower = (options?.projectMemory ?? '').toLowerCase();
  const hasMemoryScripts = memoryLower.includes('## scripts');
  const hasMemoryStructure = memoryLower.includes('## structure');
  const pinnedSet = new Set(
    (options?.pinnedFiles ?? []).map((p) => p.split(path.sep).join('/')),
  );

  const lines: string[] = [
    `Contesto repository (RepoAnalyzer — ${analysis.projectName}):`,
    `- Tipo: ${analysis.projectType} | Origine nome: ${analysis.projectNameSource}`,
  ];

  if (analysis.description) {
    lines.push(`- Descrizione: ${analysis.description}`);
  }
  if (analysis.languages.length > 0) {
    const langText = analysis.languages
      .slice(0, 5)
      .map((l) => `${l.name} (${l.percentage}%, ${l.role})`)
      .join(', ');
    lines.push(`- Linguaggi: ${langText}`);
  }
  if (analysis.frameworks.length > 0) {
    lines.push(
      `- Framework: ${analysis.frameworks
        .slice(0, 8)
        .map((f) => f.name)
        .join(', ')}`,
    );
  }
  if (analysis.packageManagers.length > 0) {
    lines.push(`- Package manager: ${analysis.packageManagers.join(', ')}`);
  }
  if (!hasMemoryStructure && analysis.sourceDirectories.length > 0) {
    lines.push(`- Directory sorgenti: ${analysis.sourceDirectories.join(', ')}`);
  }
  if (!hasMemoryStructure && analysis.testDirectories.length > 0) {
    lines.push(`- Directory test: ${analysis.testDirectories.slice(0, 6).join(', ')}`);
  }
  if (analysis.entryPoints.length > 0) {
    lines.push(`- Entry point: ${analysis.entryPoints.slice(0, 6).join(', ')}`);
  }

  const scriptEntries = Object.entries(analysis.scripts);
  if (!hasMemoryScripts && scriptEntries.length > 0) {
    const compactScripts = scriptEntries
      .slice(0, 6)
      .map(([name]) => (name === 'test' ? 'npm test' : `npm run ${name}`))
      .join(', ');
    lines.push(`- Script: ${compactScripts}`);
  }

  const filteredImportant = analysis.importantFiles
    .filter((f) => !pinnedSet.has(f.path))
    .slice(0, 8)
    .map((f) => f.path);
  if (filteredImportant.length > 0) {
    lines.push(`- File chiave: ${filteredImportant.join(', ')}`);
  }

  if (analysis.gitInfo.isRepo) {
    const branch = analysis.gitInfo.branch ?? 'unknown';
    const state = analysis.gitInfo.hasConflicts
      ? 'conflitti'
      : analysis.gitInfo.hasChanges
        ? `${analysis.gitInfo.modifiedFiles.length} mod / ${analysis.gitInfo.untrackedFiles.length} untracked`
        : 'pulito';
    lines.push(`- Git: branch=${branch} (${state})`);
  }

  if (analysis.analysisMetadata.partial) {
    lines.push(
      `- Nota: analisi parziale (${analysis.analysisMetadata.truncationReasons.join(', ')}).`,
    );
  }

  const joined = lines.join('\n');
  if (joined.length <= maxChars) {
    return joined;
  }
  return `${joined.slice(0, Math.max(0, maxChars - 18))}\n… (troncato)`;
}

export async function getProjectContextPrompt(
  cwd: string,
  options?: {
    analyzer?: RepoAnalyzer;
    events?: EngineEventBus;
    signal?: AbortSignal;
    maxChars?: number;
    projectMemory?: string | null;
    pinnedFiles?: readonly string[];
  },
): Promise<{ prompt: string; analysis: RepoAnalysisResult }> {
  const analyzer = options?.analyzer ?? defaultRepoAnalyzer;
  const analysis = await analyzer.analyze(cwd, {
    events: options?.events,
    signal: options?.signal,
  });
  const prompt = formatProjectContextPrompt(analysis, {
    maxChars: options?.maxChars,
    projectMemory: options?.projectMemory,
    pinnedFiles: options?.pinnedFiles,
  });
  return { prompt, analysis };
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
  const cachedAnalysis = defaultRepoAnalyzer.getCached(cwd);
  const analysisSummary = cachedAnalysis
    ? formatProjectContextPrompt(cachedAnalysis, {
        maxChars: 1200,
        projectMemory: memory,
        pinnedFiles: pinnedPaths,
      })
    : '';

  const memoryChars = memory?.length ?? 0;
  const analysisChars = analysisSummary.length;
  const planChars = activePlan?.length ?? 0;
  const skillsChars = skillsPrompt.length;
  const pinnedChars = pinnedBundle.loaded.reduce((sum, f) => sum + f.chars, 0);
  const historyChars = recent.reduce((sum, m) => sum + m.content.length, 0);
  const totalChars =
    memoryChars + analysisChars + planChars + skillsChars + pinnedChars + historyChars;

  const lines: string[] = [t('context.title')];
  lines.push(
    `  ${TRIKLY_MEMORY_FILE.padEnd(14)} ${memory ? `${memoryChars} chars (~${estimateTokens(memoryChars)} tok)` : t('context.none')}`,
  );
  lines.push(
    `  ${'RepoAnalysis'.padEnd(14)} ${cachedAnalysis ? `${cachedAnalysis.projectName} (${cachedAnalysis.analysisMetadata.scannedFiles} file${cachedAnalysis.analysisMetadata.partial ? ', parziale' : ''}, ~${estimateTokens(analysisChars)} tok)` : t('context.none')}`,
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

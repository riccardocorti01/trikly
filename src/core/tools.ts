import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { readdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import chalk from 'chalk';
import { createTwoFilesPatch } from 'diff';
import {
  applyPatch,
  createFileTool,
  deleteFileTool,
  editFileTool,
  renameFileTool,
  type EditHunk,
} from '../engine/patch.js';
import type { EngineEventBus } from '../engine/events.js';
import { defaultRepoAnalyzer } from '../engine/repo-analyzer.js';
import type { CheckpointManager } from './checkpoint.js';
import {
  evaluateToolPermission,
  type PermissionMode,
  type PermissionRules,
} from './permissions.js';
import { isSensitiveFilePath, redactSecrets } from './secrets.js';
import type { SessionManager } from './session.js';
import type {
  PendingApprovalInput,
  ToolCall,
  ToolResult,
  UndoSnapshot,
} from './types.js';

export const IGNORED_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'references',
  '.trikly',
]);

const MAX_FILE_READ_BYTES = 512 * 1024;
const MAX_LINE_OUTPUT = 400;

export interface ToolContext {
  cwd: string;
  autoApprove: boolean;
  permissionMode?: PermissionMode;
  permissionRules?: PermissionRules;
  session: SessionManager;
  checkpoints?: CheckpointManager;
  requestApproval: (approval: PendingApprovalInput) => Promise<boolean>;
  signal?: AbortSignal;
  events?: EngineEventBus;
}

export function formatColoredDiff(unifiedDiff: string): string {
  return unifiedDiff
    .split(/\r?\n/)
    .map((line) => {
      if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('===')) {
        return chalk.dim(line);
      }
      if (line.startsWith('@@')) {
        return chalk.cyan(line);
      }
      if (line.startsWith('+')) {
        return chalk.green(line);
      }
      if (line.startsWith('-')) {
        return chalk.red(line);
      }
      return chalk.gray(line);
    })
    .join('\n');
}

function safeRealpathSync(target: string): string {
  try {
    return realpathSync.native(target);
  } catch {
    return realpathSync(target);
  }
}

function getCanonicalRoot(cwd: string): string {
  const abs = path.resolve(cwd);
  try {
    return safeRealpathSync(abs);
  } catch {
    return abs;
  }
}

export function resolveSafePath(cwd: string, targetPath: string): string {
  const lexRoot = path.resolve(cwd);
  const lexResolved = path.resolve(lexRoot, targetPath);
  const lexRelative = path.relative(lexRoot, lexResolved);
  if (lexRelative.startsWith('..') || path.isAbsolute(lexRelative)) {
    throw new Error(
      `Percorso fuori dalla directory di lavoro non consentito: ${targetPath}`,
    );
  }

  const realRoot = getCanonicalRoot(cwd);
  let realTarget: string;
  try {
    realTarget = safeRealpathSync(lexResolved);
  } catch {
    let isBrokenSymlink = false;
    try {
      isBrokenSymlink = lstatSync(lexResolved).isSymbolicLink();
    } catch {
      isBrokenSymlink = false;
    }
    if (isBrokenSymlink) {
      throw new Error(`Symlink rotto o non valido: ${targetPath}`);
    }

    const missingSegments: string[] = [];
    let current = lexResolved;
    realTarget = lexResolved;
    while (true) {
      try {
        const ancestorReal = safeRealpathSync(current);
        if (current !== lexRoot) {
          const ancestorRel = path.relative(realRoot, ancestorReal);
          if (ancestorRel.startsWith('..') || path.isAbsolute(ancestorRel)) {
            throw new Error(
              `Percorso reale fuori dalla directory di lavoro non consentito: ${targetPath}`,
            );
          }
        }
        realTarget =
          missingSegments.length > 0
            ? path.join(ancestorReal, ...missingSegments.reverse())
            : ancestorReal;
        break;
      } catch (innerErr: unknown) {
        if (
          innerErr instanceof Error &&
          (innerErr.message.includes('Percorso reale fuori dalla directory') ||
            innerErr.message.includes('Symlink rotto o non valido'))
        ) {
          throw innerErr;
        }
        let parentIsBrokenSymlink = false;
        try {
          parentIsBrokenSymlink = lstatSync(current).isSymbolicLink();
        } catch {
          parentIsBrokenSymlink = false;
        }
        if (parentIsBrokenSymlink) {
          throw new Error(`Symlink rotto o non valido: ${targetPath}`);
        }
        const parent = path.dirname(current);
        if (parent === current) {
          realTarget = lexResolved;
          break;
        }
        missingSegments.push(path.basename(current));
        current = parent;
      }
    }
  }

  const realRelative = path.relative(realRoot, realTarget);
  if (realRelative.startsWith('..') || path.isAbsolute(realRelative)) {
    throw new Error(
      `Percorso reale fuori dalla directory di lavoro non consentito: ${targetPath}`,
    );
  }
  return realTarget;
}

export function toPosixRelative(cwd: string, absPath: string): string {
  const rel = path.relative(getCanonicalRoot(cwd), absPath);
  return (rel || '.').split(path.sep).join('/');
}

function isLikelyBinary(buffer: Buffer): boolean {
  const sampleLength = Math.min(buffer.length, 4096);
  for (let i = 0; i < sampleLength; i++) {
    if (buffer[i] === 0) {
      return true;
    }
  }
  return false;
}

export async function listFiles(
  cwd: string,
  args: { dir?: string; maxDepth?: number; maxEntries?: number } = {},
): Promise<ToolResult> {
  const maxDepth = typeof args.maxDepth === 'number' ? Math.max(1, args.maxDepth) : 4;
  const maxEntries =
    typeof args.maxEntries === 'number' ? Math.max(10, args.maxEntries) : 300;

  const lines: string[] = [];
  let truncated = false;

  async function walk(currentDir: string, prefix: string, depth: number): Promise<void> {
    if (lines.length >= maxEntries) {
      truncated = true;
      return;
    }

    const entries = await readdir(currentDir, { withFileTypes: true });
    const filtered = entries
      .filter((entry) => !(entry.isDirectory() && IGNORED_DIRS.has(entry.name)))
      .sort((a, b) => {
        if (a.isDirectory() !== b.isDirectory()) {
          return a.isDirectory() ? -1 : 1;
        }
        return a.name.localeCompare(b.name);
      });

    for (let i = 0; i < filtered.length; i++) {
      const entry = filtered[i];
      if (!entry) continue;
      if (lines.length >= maxEntries) {
        truncated = true;
        return;
      }

      const isLast = i === filtered.length - 1;
      const connector = isLast ? '└── ' : '├── ';
      const nextPrefix = prefix + (isLast ? '    ' : '│   ');
      const suffix = entry.isDirectory() ? '/' : '';
      lines.push(`${prefix}${connector}${entry.name}${suffix}`);

      if (entry.isDirectory() && depth < maxDepth) {
        await walk(path.join(currentDir, entry.name), nextPrefix, depth + 1);
      }
    }
  }

  try {
    const targetDir = args.dir ? resolveSafePath(cwd, args.dir) : getCanonicalRoot(cwd);
    const dirStat = await stat(targetDir);
    if (!dirStat.isDirectory()) {
      return {
        name: 'list_files',
        ok: false,
        output: `Non è una directory: ${toPosixRelative(cwd, targetDir)}`,
      };
    }

    const header = `${toPosixRelative(cwd, targetDir)}/`;
    await walk(targetDir, '', 1);
    const body = lines.length > 0 ? lines.join('\n') : '(directory vuota)';
    const footer = truncated
      ? `\n… (troncato a ${maxEntries} elementi)`
      : '';

    return {
      name: 'list_files',
      ok: true,
      output: `${header}\n${body}${footer}`,
    };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      name: 'list_files',
      ok: false,
      output: `Errore list_files: ${message}`,
    };
  }
}

export async function readFileTool(
  cwd: string,
  args: { path: string; startLine?: number; endLine?: number },
): Promise<ToolResult> {
  if (!args.path || typeof args.path !== 'string') {
    return {
      name: 'read_file',
      ok: false,
      output: 'Parametro "path" mancante per read_file.',
    };
  }

  try {
    const absPath = resolveSafePath(cwd, args.path);
    const relPath = toPosixRelative(cwd, absPath);
    if (isSensitiveFilePath(relPath) || isSensitiveFilePath(args.path)) {
      return {
        name: 'read_file',
        ok: false,
        filePath: relPath,
        output: `Lettura bloccata su file sensibile protetto: ${relPath}`,
      };
    }
    const info = await stat(absPath);
    if (!info.isFile()) {
      return {
        name: 'read_file',
        ok: false,
        filePath: relPath,
        output: `Il percorso non è un file: ${relPath}`,
      };
    }
    if (info.size > MAX_FILE_READ_BYTES) {
      return {
        name: 'read_file',
        ok: false,
        filePath: relPath,
        output: `File troppo grande (${info.size} byte). Limite: ${MAX_FILE_READ_BYTES} byte.`,
      };
    }

    const rawBuffer = await readFile(absPath);
    if (isLikelyBinary(rawBuffer)) {
      return {
        name: 'read_file',
        ok: false,
        filePath: relPath,
        output: `File binario non leggibile come testo: ${relPath}`,
      };
    }

    const allLines = rawBuffer.toString('utf8').split(/\r?\n/);
    const total = allLines.length;
    const start =
      typeof args.startLine === 'number'
        ? Math.max(1, Math.min(total, Math.floor(args.startLine)))
        : 1;
    const requestedEnd =
      typeof args.endLine === 'number'
        ? Math.max(start, Math.min(total, Math.floor(args.endLine)))
        : Math.min(total, start + MAX_LINE_OUTPUT - 1);
    const end = Math.min(requestedEnd, start + MAX_LINE_OUTPUT - 1);
    const width = String(end).length;

    const numbered = allLines
      .slice(start - 1, end)
      .map((line, idx) => `${String(start + idx).padStart(width, ' ')} | ${line}`)
      .join('\n');

    const footer =
      end < total ? `\n… (${total - end} righe rimanenti, usa startLine/endLine)` : '';

    return {
      name: 'read_file',
      ok: true,
      filePath: relPath,
      output: `${relPath} (${start}-${end} di ${total})\n${numbered}${footer}`,
    };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      name: 'read_file',
      ok: false,
      output: `Errore read_file: ${message}`,
    };
  }
}

export async function searchCode(
  cwd: string,
  args: { query: string; isRegex?: boolean; maxResults?: number },
): Promise<ToolResult> {
  if (!args.query || typeof args.query !== 'string') {
    return {
      name: 'search_code',
      ok: false,
      output: 'Parametro "query" mancante per search_code.',
    };
  }

  const maxResults =
    typeof args.maxResults === 'number' ? Math.max(1, args.maxResults) : 50;

  let matcher: RegExp;
  try {
    matcher = args.isRegex
      ? new RegExp(args.query, 'i')
      : new RegExp(args.query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      name: 'search_code',
      ok: false,
      output: `Regex non valida: ${message}`,
    };
  }

  const matches: string[] = [];
  let truncated = false;

  async function walk(currentDir: string): Promise<void> {
    if (matches.length >= maxResults) {
      truncated = true;
      return;
    }

    const entries = await readdir(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      if (matches.length >= maxResults) {
        truncated = true;
        return;
      }

      const fullPath = path.join(currentDir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (!IGNORED_DIRS.has(entry.name)) {
          await walk(fullPath);
        }
        continue;
      }
      if (!entry.isFile()) continue;

      try {
        const realFilePath = resolveSafePath(cwd, fullPath);
        const relPath = toPosixRelative(cwd, realFilePath);
        if (isSensitiveFilePath(relPath)) continue;
        const info = await stat(realFilePath);
        if (info.size > MAX_FILE_READ_BYTES) continue;
        const buf = await readFile(realFilePath);
        if (isLikelyBinary(buf)) continue;

        const lines = buf.toString('utf8').split(/\r?\n/);
        for (let i = 0; i < lines.length; i++) {
          const line = lines[i] ?? '';
          if (matcher.test(line)) {
            matches.push(`${relPath}:${i + 1}: ${line.trim()}`);
            if (matches.length >= maxResults) {
              truncated = true;
              return;
            }
          }
        }
      } catch {
        // Skip unreadable files.
      }
    }
  }

  try {
    await walk(getCanonicalRoot(cwd));
    if (matches.length === 0) {
      return {
        name: 'search_code',
        ok: true,
        output: `Nessuna corrispondenza trovata per "${args.query}".`,
      };
    }
    const footer = truncated ? `\n… (troncato a ${maxResults} risultati)` : '';
    return {
      name: 'search_code',
      ok: true,
      output: `${matches.join('\n')}${footer}`,
    };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      name: 'search_code',
      ok: false,
      output: `Errore search_code: ${message}`,
    };
  }
}

export async function applyEdit(
  ctx: ToolContext,
  args: { path: string; search: string; replace: string },
): Promise<ToolResult> {
  if (!args.path || typeof args.path !== 'string') {
    return {
      name: 'apply_edit',
      ok: false,
      output: 'Parametro "path" mancante per apply_edit.',
    };
  }
  if (typeof args.search !== 'string' || typeof args.replace !== 'string') {
    return {
      name: 'apply_edit',
      ok: false,
      output: 'Parametri "search" e "replace" devono essere stringhe.',
    };
  }
  if (args.search.length === 0) {
    return {
      name: 'apply_edit',
      ok: false,
      output: 'Il testo "search" non può essere vuoto.',
    };
  }

  try {
    const absPath = resolveSafePath(ctx.cwd, args.path);
    const relPath = toPosixRelative(ctx.cwd, absPath);
    const mode: PermissionMode =
      ctx.permissionMode ?? (ctx.autoApprove ? 'auto' : 'manual');
    const perm = evaluateToolPermission({
      mode,
      tool: 'apply_edit',
      args: { path: relPath, search: args.search, replace: args.replace },
      rules: ctx.permissionRules,
    });

    if (perm.decision === 'deny') {
      ctx.session.addAction(
        'tool',
        'apply_edit',
        `Negata modifica su ${relPath}: ${perm.reason ?? 'policy'}`,
        false,
      );
      await ctx.session.save();
      return {
        name: 'apply_edit',
        ok: false,
        filePath: relPath,
        output: `Modifica bloccata su ${relPath}: ${perm.reason ?? 'permesso negato'}.`,
      };
    }

    const previousContent = await readFile(absPath, 'utf8');

    const matchIndex = previousContent.indexOf(args.search);
    if (matchIndex === -1) {
      return {
        name: 'apply_edit',
        ok: false,
        filePath: relPath,
        output: `Blocco "search" non trovato in ${relPath}.`,
      };
    }

    const newContent =
      previousContent.slice(0, matchIndex) +
      args.replace +
      previousContent.slice(matchIndex + args.search.length);

    if (newContent === previousContent) {
      return {
        name: 'apply_edit',
        ok: true,
        filePath: relPath,
        output: `Nessuna modifica necessaria per ${relPath}.`,
      };
    }

    const unifiedDiff = createTwoFilesPatch(
      `a/${relPath}`,
      `b/${relPath}`,
      previousContent,
      newContent,
      'prima',
      'dopo',
      { context: 3 },
    );

    const summary = `Modifica su ${relPath}`;

    if (perm.decision === 'ask') {
      const approved = await ctx.requestApproval({
        kind: 'edit',
        filePath: relPath,
        diff: unifiedDiff,
        summary,
      });

      if (!approved) {
        ctx.session.addAction('tool', 'apply_edit', `Rifiutata modifica su ${relPath}`, false);
        await ctx.session.save();
        return {
          name: 'apply_edit',
          ok: false,
          filePath: relPath,
          diff: unifiedDiff,
          output: `Modifica annullata dall'utente su ${relPath}.`,
        };
      }
    }

    const snapshot: UndoSnapshot = {
      filePath: relPath,
      previousContent,
      newContent,
      diff: unifiedDiff,
      timestamp: new Date().toISOString(),
    };

    await ctx.checkpoints?.captureBeforeEdit(relPath, previousContent, unifiedDiff);
    await writeFile(absPath, newContent, 'utf8');
    await ctx.checkpoints?.recordAfterWrite(relPath, {
      sha256: createHash('sha256').update(newContent, 'utf8').digest('hex'),
    });
    defaultRepoAnalyzer.invalidate(ctx.cwd, 'apply_edit', ctx.events);
    ctx.session.setLastUndo(snapshot);
    ctx.session.recordTouchedFile(relPath);
    ctx.session.addAction('tool', 'apply_edit', summary, true);
    await ctx.session.save();

    return {
      name: 'apply_edit',
      ok: true,
      filePath: relPath,
      diff: unifiedDiff,
      output: `Modifica applicata a ${relPath}. Checkpoint salvato (usa /undo per ripristinare).`,
    };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      name: 'apply_edit',
      ok: false,
      output: `Errore apply_edit: ${message}`,
    };
  }
}

export async function runCommand(
  ctx: ToolContext,
  args: { command: string; timeoutMs?: number; maxOutputBytes?: number },
): Promise<ToolResult> {
  if (!args.command || typeof args.command !== 'string') {
    return {
      name: 'run_command',
      ok: false,
      output: 'Parametro "command" mancante per run_command.',
    };
  }

  const command = args.command.trim();
  const mode: PermissionMode =
    ctx.permissionMode ?? (ctx.autoApprove ? 'auto' : 'manual');
  const perm = evaluateToolPermission({
    mode,
    tool: 'run_command',
    args: { command },
    rules: ctx.permissionRules,
  });

  if (perm.decision === 'deny') {
    ctx.session.addAction(
      'tool',
      'run_command',
      `Bloccato: ${command} (${perm.reason ?? 'policy'})`,
      false,
    );
    await ctx.session.save();
    return {
      name: 'run_command',
      ok: false,
      exitCode: 126,
      stdout: '',
      stderr: perm.reason ?? 'Permesso negato.',
      output: `Comando bloccato "${command}": ${perm.reason ?? 'permesso negato'}.`,
    };
  }

  if (perm.decision === 'ask') {
    const approved = await ctx.requestApproval({
      kind: 'command',
      command,
      cwd: ctx.cwd,
    });
    if (!approved) {
      ctx.session.addAction('tool', 'run_command', `Rifiutato: ${command}`, false);
      await ctx.session.save();
      return {
        name: 'run_command',
        ok: false,
        exitCode: 130,
        stdout: '',
        stderr: 'Comando annullato dall\'utente.',
        output: `Comando annullato dall'utente: ${command}`,
      };
    }
  }

  const timeoutMs =
    typeof args.timeoutMs === 'number' && args.timeoutMs > 0
      ? args.timeoutMs
      : 60_000;
  const maxOutputBytes =
    typeof args.maxOutputBytes === 'number' && args.maxOutputBytes > 0
      ? Math.trunc(args.maxOutputBytes)
      : 128 * 1024;

  return new Promise<ToolResult>((resolve) => {
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let stdoutTruncated = false;
    let stderrTruncated = false;
    let extraStderr = '';
    let settled = false;
    let killTimer: NodeJS.Timeout | undefined;
    let timeoutTimer: NodeJS.Timeout | undefined;

    const child = spawn(command, {
      cwd: ctx.cwd,
      shell: true,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: process.env,
    });

    const cleanup = (): void => {
      if (killTimer) clearTimeout(killTimer);
      if (timeoutTimer) clearTimeout(timeoutTimer);
      ctx.signal?.removeEventListener('abort', onAbort);
    };

    const terminate = (reason: string): void => {
      if (settled) return;
      extraStderr += `${extraStderr.length > 0 ? '\n' : ''}${reason}`;
      try {
        child.kill('SIGTERM');
      } catch {
        // Ignore.
      }
      killTimer = setTimeout(() => {
        if (!settled && !child.killed) {
          try {
            child.kill('SIGKILL');
          } catch {
            // Ignore.
          }
        }
      }, 1500);
      killTimer.unref?.();
    };

    const onAbort = (): void => {
      terminate('Comando interrotto dall\'utente (AbortSignal).');
    };

    if (ctx.signal?.aborted) {
      terminate('Comando interrotto dall\'utente (AbortSignal).');
    } else {
      ctx.signal?.addEventListener('abort', onAbort, { once: true });
    }

    timeoutTimer = setTimeout(() => {
      terminate(`Timeout raggiunto (${Math.round(timeoutMs / 1000)}s).`);
    }, timeoutMs);
    timeoutTimer.unref?.();

    child.stdout.on('data', (chunk: Buffer) => {
      if (stdoutBytes >= maxOutputBytes) {
        stdoutTruncated = true;
        return;
      }
      const remaining = maxOutputBytes - stdoutBytes;
      if (chunk.length > remaining) {
        stdoutChunks.push(chunk.subarray(0, remaining));
        stdoutBytes = maxOutputBytes;
        stdoutTruncated = true;
      } else {
        stdoutChunks.push(chunk);
        stdoutBytes += chunk.length;
      }
    });

    child.stderr.on('data', (chunk: Buffer) => {
      if (stderrBytes >= maxOutputBytes) {
        stderrTruncated = true;
        return;
      }
      const remaining = maxOutputBytes - stderrBytes;
      if (chunk.length > remaining) {
        stderrChunks.push(chunk.subarray(0, remaining));
        stderrBytes = maxOutputBytes;
        stderrTruncated = true;
      } else {
        stderrChunks.push(chunk);
        stderrBytes += chunk.length;
      }
    });

    const collectStreams = (): { safeStdout: string; safeStderr: string } => {
      const rawStdout =
        Buffer.concat(stdoutChunks).toString('utf8') +
        (stdoutTruncated ? '\n[stdout troncato al limite massimo]' : '');
      const baseStderr =
        Buffer.concat(stderrChunks).toString('utf8') +
        (stderrTruncated ? '\n[stderr troncato al limite massimo]' : '');
      const rawStderr = extraStderr
        ? `${baseStderr}${baseStderr.length > 0 ? '\n' : ''}${extraStderr}`
        : baseStderr;
      return {
        safeStdout: redactSecrets(rawStdout),
        safeStderr: redactSecrets(rawStderr),
      };
    };

    child.on('error', async (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      const { safeStdout } = collectStreams();
      const safeErrMsg = redactSecrets(err.message);
      ctx.session.addAction('tool', 'run_command', `Errore: ${command}`, false);
      await ctx.session.save();
      resolve({
        name: 'run_command',
        ok: false,
        exitCode: 1,
        stdout: safeStdout,
        stderr: safeErrMsg,
        output: redactSecrets(`Errore esecuzione comando "${command}": ${safeErrMsg}`),
      });
    });

    child.on('close', async (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      const { safeStdout, safeStderr } = collectStreams();
      const exitCode = code ?? 1;
      const ok = exitCode === 0;
      const parts = [`$ ${command}`, `exit code: ${exitCode}`];
      if (safeStdout.trim().length > 0) {
        parts.push(`stdout:\n${safeStdout.trimEnd()}`);
      }
      if (safeStderr.trim().length > 0) {
        parts.push(`stderr:\n${safeStderr.trimEnd()}`);
      }

      ctx.session.addAction('tool', 'run_command', `${command} (exit ${exitCode})`, ok);
      await ctx.session.save();

      resolve({
        name: 'run_command',
        ok,
        exitCode,
        stdout: safeStdout,
        stderr: safeStderr,
        output: redactSecrets(parts.join('\n')),
      });
    });
  });
}

export async function undoLastEdit(
  ctx: ToolContext,
  checkpointId?: string,
): Promise<ToolResult> {
  if (ctx.checkpoints) {
    const existing = await ctx.checkpoints.listCheckpoints();
    if (existing.length > 0 || checkpointId) {
      const restored = await ctx.checkpoints.restoreCheckpoint(checkpointId);
      if (restored.ok) {
        ctx.session.setLastUndo(null);
        ctx.session.addAction('tool', 'undo_last_edit', restored.output, true);
        await ctx.session.save();
      }
      return {
        name: 'undo_last_edit',
        ok: restored.ok,
        filePath: restored.restoredFiles.join(', ') || undefined,
        output: restored.output,
      };
    }
  }

  const snapshot = ctx.session.getLastUndo();
  if (!snapshot) {
    return {
      name: 'undo_last_edit',
      ok: false,
      output: 'Nessuna modifica da annullare nello snapshot corrente.',
    };
  }

  try {
    const absPath = resolveSafePath(ctx.cwd, snapshot.filePath);
    await writeFile(absPath, snapshot.previousContent, 'utf8');
    defaultRepoAnalyzer.invalidate(ctx.cwd, 'undo_last_edit', ctx.events);
    ctx.session.setLastUndo(null);
    ctx.session.addAction(
      'tool',
      'undo_last_edit',
      `Ripristinato ${snapshot.filePath}`,
      true,
    );
    await ctx.session.save();

    return {
      name: 'undo_last_edit',
      ok: true,
      filePath: snapshot.filePath,
      diff: snapshot.diff,
      output: `Ripristinato ${snapshot.filePath} allo stato precedente.`,
    };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      name: 'undo_last_edit',
      ok: false,
      filePath: snapshot.filePath,
      output: `Errore undo_last_edit: ${message}`,
    };
  }
}

export async function executeTool(
  call: ToolCall,
  ctx: ToolContext,
): Promise<ToolResult> {
  switch (call.name) {
    case 'list_files':
      return listFiles(ctx.cwd, {
        dir: typeof call.args.dir === 'string' ? call.args.dir : undefined,
        maxDepth:
          typeof call.args.maxDepth === 'number' ? call.args.maxDepth : undefined,
        maxEntries:
          typeof call.args.maxEntries === 'number'
            ? call.args.maxEntries
            : undefined,
      });
    case 'read_file':
      return readFileTool(ctx.cwd, {
        path: String(call.args.path ?? ''),
        startLine:
          typeof call.args.startLine === 'number'
            ? call.args.startLine
            : undefined,
        endLine:
          typeof call.args.endLine === 'number' ? call.args.endLine : undefined,
      });
    case 'search_code':
      return searchCode(ctx.cwd, {
        query: String(call.args.query ?? ''),
        isRegex: call.args.isRegex === true,
        maxResults:
          typeof call.args.maxResults === 'number'
            ? call.args.maxResults
            : undefined,
      });
    case 'apply_edit':
      return applyEdit(ctx, {
        path: String(call.args.path ?? ''),
        search: String(call.args.search ?? ''),
        replace: String(call.args.replace ?? ''),
      });
    case 'create_file':
      return createFileTool(ctx, {
        path: String(call.args.path ?? ''),
        content: String(call.args.content ?? ''),
      });
    case 'edit_file':
      return editFileTool(ctx, {
        path: String(call.args.path ?? ''),
        hunks: Array.isArray(call.args.hunks)
          ? (call.args.hunks as EditHunk[])
          : [],
      });
    case 'delete_file':
      return deleteFileTool(ctx, {
        path: String(call.args.path ?? ''),
      });
    case 'rename_file':
      return renameFileTool(ctx, {
        from: String(call.args.from ?? ''),
        to: String(call.args.to ?? ''),
      });
    case 'apply_patch':
      return applyPatch(ctx, call.args.operations);
    case 'run_command':
      return runCommand(ctx, {
        command: String(call.args.command ?? ''),
        timeoutMs:
          typeof call.args.timeoutMs === 'number'
            ? call.args.timeoutMs
            : undefined,
      });
    case 'undo_last_edit':
      return undoLastEdit(ctx);
  }
}

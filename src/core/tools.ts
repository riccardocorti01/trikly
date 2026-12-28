import { spawn } from 'node:child_process';
import { readdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import chalk from 'chalk';
import { createTwoFilesPatch } from 'diff';
import type { CheckpointManager } from './checkpoint.js';
import {
  evaluateToolPermission,
  isSensitivePath,
  type PermissionMode,
  type PermissionRules,
} from './permissions.js';
import {
  resolveSafePathLexical,
  resolveSafeRealPath,
  sanitizeChildEnv,
  toCanonicalRelativePosix,
} from './security.js';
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
const MAX_COMMAND_OUTPUT_BYTES = 1024 * 1024;

export interface ToolContext {
  cwd: string;
  autoApprove: boolean;
  permissionMode?: PermissionMode;
  permissionRules?: PermissionRules;
  session: SessionManager;
  checkpoints?: CheckpointManager;
  requestApproval: (approval: PendingApprovalInput) => Promise<boolean>;
  signal?: AbortSignal;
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

export function resolveSafePath(cwd: string, targetPath: string): string {
  return resolveSafePathLexical(cwd, targetPath);
}

function toPosixRelative(cwd: string, absPath: string): string {
  return toCanonicalRelativePosix(cwd, absPath);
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
  permCtx?: Pick<ToolContext, 'autoApprove' | 'permissionMode' | 'permissionRules'>,
): Promise<ToolResult> {
  let targetDir: string;
  try {
    targetDir = args.dir
      ? await resolveSafeRealPath(cwd, args.dir)
      : path.resolve(cwd);
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      name: 'list_files',
      ok: false,
      output: `Errore list_files: ${message}`,
    };
  }
  const relDir = toPosixRelative(cwd, targetDir);
  if (permCtx) {
    const mode: PermissionMode =
      permCtx.permissionMode ?? (permCtx.autoApprove ? 'auto' : 'manual');
    const perm = evaluateToolPermission({
      mode,
      tool: 'list_files',
      args: { dir: relDir },
      rules: permCtx.permissionRules,
    });
    if (perm.decision === 'deny') {
      return {
        name: 'list_files',
        ok: false,
        output: `list_files bloccato su ${relDir}: ${perm.reason ?? 'permesso negato'}.`,
      };
    }
  }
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
  permCtx?: Pick<ToolContext, 'autoApprove' | 'permissionMode' | 'permissionRules'>,
): Promise<ToolResult> {
  if (!args.path || typeof args.path !== 'string') {
    return {
      name: 'read_file',
      ok: false,
      output: 'Parametro "path" mancante per read_file.',
    };
  }

  try {
    const absPath = await resolveSafeRealPath(cwd, args.path);
    const relPath = toPosixRelative(cwd, absPath);
    if (permCtx) {
      const mode: PermissionMode =
        permCtx.permissionMode ?? (permCtx.autoApprove ? 'auto' : 'manual');
      const perm = evaluateToolPermission({
        mode,
        tool: 'read_file',
        args: { path: relPath },
        rules: permCtx.permissionRules,
      });
      if (perm.decision === 'deny') {
        return {
          name: 'read_file',
          ok: false,
          filePath: relPath,
          output: `Lettura bloccata su ${relPath}: ${perm.reason ?? 'permesso negato'}.`,
        };
      }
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
  permCtx?: Pick<ToolContext, 'autoApprove' | 'permissionMode' | 'permissionRules'>,
): Promise<ToolResult> {
  if (!args.query || typeof args.query !== 'string') {
    return {
      name: 'search_code',
      ok: false,
      output: 'Parametro "query" mancante per search_code.',
    };
  }

  const mode: PermissionMode = permCtx
    ? (permCtx.permissionMode ?? (permCtx.autoApprove ? 'auto' : 'manual'))
    : 'auto';

  if (permCtx) {
    const perm = evaluateToolPermission({
      mode,
      tool: 'search_code',
      args: { query: args.query },
      rules: permCtx.permissionRules,
    });
    if (perm.decision === 'deny') {
      return {
        name: 'search_code',
        ok: false,
        output: `search_code bloccato: ${perm.reason ?? 'permesso negato'}.`,
      };
    }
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
      if (entry.isDirectory()) {
        if (!IGNORED_DIRS.has(entry.name)) {
          await walk(fullPath);
        }
        continue;
      }
      if (!entry.isFile()) continue;

      try {
        const relPath = toPosixRelative(cwd, fullPath);
        if (isSensitivePath(relPath)) continue;
        if (permCtx) {
          const filePerm = evaluateToolPermission({
            mode,
            tool: 'read_file',
            args: { path: relPath },
            rules: permCtx.permissionRules,
          });
          if (filePerm.decision === 'deny') continue;
        }
        const info = await stat(fullPath);
        if (info.size > MAX_FILE_READ_BYTES) continue;
        const buf = await readFile(fullPath);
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
    const canonicalRoot = await resolveSafeRealPath(cwd, '.');
    await walk(canonicalRoot);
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
    const absPath = await resolveSafeRealPath(ctx.cwd, args.path);
    const relPath = toPosixRelative(ctx.cwd, absPath);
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
        diff: unifiedDiff,
        output: `Modifica bloccata su ${relPath}: ${perm.reason ?? 'permesso negato'}.`,
      };
    }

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
  args: { command: string; timeoutMs?: number },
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

  return new Promise<ToolResult>((resolve) => {
    let stdout = '';
    let stderr = '';
    let stdoutTruncated = false;
    let stderrTruncated = false;
    let settled = false;
    let killTimer: NodeJS.Timeout | undefined;
    let timeoutTimer: NodeJS.Timeout | undefined;

    const child = spawn(command, {
      cwd: ctx.cwd,
      shell: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: sanitizeChildEnv(process.env),
    });

    const cleanup = (): void => {
      if (killTimer) clearTimeout(killTimer);
      if (timeoutTimer) clearTimeout(timeoutTimer);
      ctx.signal?.removeEventListener('abort', onAbort);
    };

    const terminate = (reason: string): void => {
      if (settled) return;
      stderr += `${stderr.length > 0 ? '\n' : ''}${reason}`;
      child.kill('SIGTERM');
      killTimer = setTimeout(() => {
        if (!child.killed) {
          child.kill('SIGKILL');
        }
      }, 1500);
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

    child.stdout.on('data', (chunk: Buffer) => {
      if (stdoutTruncated) return;
      const text = chunk.toString('utf8');
      if (stdout.length + text.length > MAX_COMMAND_OUTPUT_BYTES) {
        stdout += text.slice(0, Math.max(0, MAX_COMMAND_OUTPUT_BYTES - stdout.length));
        stdout += '\n… [stdout truncated at 1 MB]';
        stdoutTruncated = true;
      } else {
        stdout += text;
      }
    });

    child.stderr.on('data', (chunk: Buffer) => {
      if (stderrTruncated) return;
      const text = chunk.toString('utf8');
      if (stderr.length + text.length > MAX_COMMAND_OUTPUT_BYTES) {
        stderr += text.slice(0, Math.max(0, MAX_COMMAND_OUTPUT_BYTES - stderr.length));
        stderr += '\n… [stderr truncated at 1 MB]';
        stderrTruncated = true;
      } else {
        stderr += text;
      }
    });

    child.on('error', async (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      ctx.session.addAction('tool', 'run_command', `Errore: ${command}`, false);
      await ctx.session.save();
      resolve({
        name: 'run_command',
        ok: false,
        exitCode: 1,
        stdout,
        stderr: err.message,
        output: `Errore esecuzione comando "${command}": ${err.message}`,
      });
    });

    child.on('close', async (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      const exitCode = code ?? 1;
      const ok = exitCode === 0;
      const parts = [`$ ${command}`, `exit code: ${exitCode}`];
      if (stdout.trim().length > 0) {
        parts.push(`stdout:\n${stdout.trimEnd()}`);
      }
      if (stderr.trim().length > 0) {
        parts.push(`stderr:\n${stderr.trimEnd()}`);
      }

      ctx.session.addAction('tool', 'run_command', `${command} (exit ${exitCode})`, ok);
      await ctx.session.save();

      resolve({
        name: 'run_command',
        ok,
        exitCode,
        stdout,
        stderr,
        output: parts.join('\n'),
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
    const absPath = await resolveSafeRealPath(ctx.cwd, snapshot.filePath);
    await writeFile(absPath, snapshot.previousContent, 'utf8');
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
      return listFiles(
        ctx.cwd,
        {
          dir: typeof call.args.dir === 'string' ? call.args.dir : undefined,
          maxDepth:
            typeof call.args.maxDepth === 'number' ? call.args.maxDepth : undefined,
          maxEntries:
            typeof call.args.maxEntries === 'number'
              ? call.args.maxEntries
              : undefined,
        },
        ctx,
      );
    case 'read_file':
      return readFileTool(
        ctx.cwd,
        {
          path: String(call.args.path ?? ''),
          startLine:
            typeof call.args.startLine === 'number'
              ? call.args.startLine
              : undefined,
          endLine:
            typeof call.args.endLine === 'number' ? call.args.endLine : undefined,
        },
        ctx,
      );
    case 'search_code':
      return searchCode(
        ctx.cwd,
        {
          query: String(call.args.query ?? ''),
          isRegex: call.args.isRegex === true,
          maxResults:
            typeof call.args.maxResults === 'number'
              ? call.args.maxResults
              : undefined,
        },
        ctx,
      );
    case 'apply_edit':
      return applyEdit(ctx, {
        path: String(call.args.path ?? ''),
        search: String(call.args.search ?? ''),
        replace: String(call.args.replace ?? ''),
      });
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

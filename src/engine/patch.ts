import { createHash } from 'node:crypto';
import {
  lstat,
  mkdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { createTwoFilesPatch } from 'diff';
import {
  evaluateToolPermission,
  loadPermissionRules,
  type PermissionMode,
} from '../core/permissions.js';
import { isSensitiveFilePath } from '../core/secrets.js';
import {
  resolveSafePath,
  toPosixRelative,
  type ToolContext,
} from '../core/tools.js';
import type { ToolName, ToolResult } from '../core/types.js';
import { defaultRepoAnalyzer } from './repo-analyzer.js';

export interface EditHunk {
  search: string;
  replace: string;
  contextBefore?: string;
  contextAfter?: string;
}

export type PatchOperation =
  | {
      type: 'create_file';
      path: string;
      content: string;
      contentBuffer?: Buffer;
    }
  | {
      type: 'edit_file';
      path: string;
      hunks: EditHunk[];
    }
  | {
      type: 'replace_file';
      path: string;
      content?: string;
      contentBuffer?: Buffer;
    }
  | {
      type: 'delete_file';
      path: string;
    }
  | {
      type: 'rename_file';
      from: string;
      to: string;
    };

export interface ApplyPatchOptions {
  /**
   * Optional internal hook invoked right before each file write during Stage 4.
   * Useful for deterministic tests of concurrent external edits and mid-patch rollback.
   */
  beforeWriteHook?: (
    index: number,
    operation: PatchOperation,
  ) => Promise<void> | void;
  /**
   * Override case-insensitive collision checking (defaults to true on macOS/Windows).
   */
  caseInsensitive?: boolean;
}

export interface PatchExecutionResult extends ToolResult {
  appliedFiles: string[];
  rolledBack?: boolean;
  rollbackErrors?: string[];
}

type PreparedOp =
  | {
      type: 'create_file';
      raw: Extract<PatchOperation, { type: 'create_file' }>;
      absPath: string;
      relPath: string;
      content: string;
      contentBuffer: Buffer;
      contentSha256: string;
      diff: string;
    }
  | {
      type: 'edit_file';
      raw: Extract<PatchOperation, { type: 'edit_file' | 'replace_file' }>;
      absPath: string;
      relPath: string;
      originalBuffer: Buffer;
      originalSha256: string;
      newContent: string;
      newBuffer: Buffer;
      newSha256: string;
      diff: string;
    }
  | {
      type: 'delete_file';
      raw: Extract<PatchOperation, { type: 'delete_file' }>;
      absPath: string;
      relPath: string;
      originalBuffer: Buffer;
      originalSha256: string;
      diff: string;
    }
  | {
      type: 'rename_file';
      raw: Extract<PatchOperation, { type: 'rename_file' }>;
      fromAbs: string;
      fromRel: string;
      toAbs: string;
      toRel: string;
      originalBuffer: Buffer;
      originalSha256: string;
      diff: string;
    };

type JournalEntry =
  | { type: 'created'; absPath: string; relPath: string }
  | { type: 'modified'; absPath: string; relPath: string; originalBuffer: Buffer }
  | { type: 'deleted'; absPath: string; relPath: string; originalBuffer: Buffer }
  | {
      type: 'renamed';
      fromAbs: string;
      toAbs: string;
      fromRel: string;
      toRel: string;
      originalBuffer: Buffer;
    };

function sha256Buffer(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

function isBinaryBuffer(buf: Buffer): boolean {
  const sampleLength = Math.min(buf.length, 8192);
  for (let i = 0; i < sampleLength; i++) {
    if (buf[i] === 0) {
      return true;
    }
  }
  return false;
}

function normalizeTargetKey(relPath: string, caseInsensitive: boolean): string {
  const normalized = relPath.split(path.sep).join('/');
  return caseInsensitive ? normalized.toLowerCase() : normalized;
}

async function pathExists(absPath: string): Promise<boolean> {
  try {
    await lstat(absPath);
    return true;
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') return false;
    throw err;
  }
}

async function assertNotSymlink(cwd: string, rawPath: string): Promise<void> {
  const lexRoot = path.resolve(cwd);
  const lexResolved = path.resolve(lexRoot, rawPath);
  const rel = path.relative(lexRoot, lexResolved);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(
      `Percorso fuori dalla directory di lavoro non consentito: ${rawPath}`,
    );
  }
  try {
    const info = await lstat(lexResolved);
    if (info.isSymbolicLink()) {
      throw new Error(
        `Operazione bloccata su symlink (${rawPath}): i symlink non possono essere creati, modificati, rinominati o eliminati tramite PatchEngine.`,
      );
    }
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') return;
    throw err;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * C3: Strict runtime validation for every PatchOperation before any I/O.
 */
export function validatePatchOperations(
  raw: unknown,
): { ok: true; operations: PatchOperation[] } | { ok: false; error: string } {
  if (!Array.isArray(raw) || raw.length === 0) {
    return {
      ok: false,
      error: 'La patch deve essere un array non vuoto di operazioni.',
    };
  }

  const operations: PatchOperation[] = [];
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (!isPlainObject(item)) {
      return {
        ok: false,
        error: `Operazione #${i + 1} non valida: atteso oggetto.`,
      };
    }

    const opType = item.type;
    switch (opType) {
      case 'create_file': {
        if (typeof item.path !== 'string' || item.path.trim().length === 0) {
          return {
            ok: false,
            error: `Operazione #${i + 1} (create_file): "path" obbligatorio.`,
          };
        }
        const hasBuf = Buffer.isBuffer(item.contentBuffer);
        if (!hasBuf && typeof item.content !== 'string') {
          return {
            ok: false,
            error: `Operazione #${i + 1} (create_file): "content" deve essere una stringa.`,
          };
        }
        operations.push({
          type: 'create_file',
          path: item.path,
          content: typeof item.content === 'string' ? item.content : '',
          ...(hasBuf ? { contentBuffer: item.contentBuffer as Buffer } : {}),
        });
        break;
      }

      case 'replace_file': {
        if (typeof item.path !== 'string' || item.path.trim().length === 0) {
          return {
            ok: false,
            error: `Operazione #${i + 1} (replace_file): "path" obbligatorio.`,
          };
        }
        const hasBuf = Buffer.isBuffer(item.contentBuffer);
        if (!hasBuf && typeof item.content !== 'string') {
          return {
            ok: false,
            error: `Operazione #${i + 1} (replace_file): "content" o "contentBuffer" obbligatorio.`,
          };
        }
        operations.push({
          type: 'replace_file',
          path: item.path,
          ...(typeof item.content === 'string' ? { content: item.content } : {}),
          ...(hasBuf ? { contentBuffer: item.contentBuffer as Buffer } : {}),
        });
        break;
      }

      case 'edit_file': {
        if (typeof item.path !== 'string' || item.path.trim().length === 0) {
          return {
            ok: false,
            error: `Operazione #${i + 1} (edit_file): "path" obbligatorio.`,
          };
        }
        if (!Array.isArray(item.hunks) || item.hunks.length === 0) {
          return {
            ok: false,
            error: `Operazione #${i + 1} (edit_file): "hunks" deve essere un array non vuoto.`,
          };
        }
        const hunks: EditHunk[] = [];
        for (let h = 0; h < item.hunks.length; h++) {
          const rawHunk = item.hunks[h];
          if (!isPlainObject(rawHunk)) {
            return {
              ok: false,
              error: `Operazione #${i + 1} (edit_file), hunk #${h + 1}: atteso oggetto.`,
            };
          }
          if (typeof rawHunk.search !== 'string' || rawHunk.search.length === 0) {
            return {
              ok: false,
              error: `Operazione #${i + 1} (edit_file), hunk #${h + 1}: "search" non valido.`,
            };
          }
          if (typeof rawHunk.replace !== 'string') {
            return {
              ok: false,
              error: `Operazione #${i + 1} (edit_file), hunk #${h + 1}: "replace" deve essere una stringa.`,
            };
          }
          if (
            rawHunk.contextBefore !== undefined &&
            typeof rawHunk.contextBefore !== 'string'
          ) {
            return {
              ok: false,
              error: `Operazione #${i + 1} (edit_file), hunk #${h + 1}: "contextBefore" deve essere una stringa.`,
            };
          }
          if (
            rawHunk.contextAfter !== undefined &&
            typeof rawHunk.contextAfter !== 'string'
          ) {
            return {
              ok: false,
              error: `Operazione #${i + 1} (edit_file), hunk #${h + 1}: "contextAfter" deve essere una stringa.`,
            };
          }
          hunks.push({
            search: rawHunk.search,
            replace: rawHunk.replace,
            contextBefore: rawHunk.contextBefore as string | undefined,
            contextAfter: rawHunk.contextAfter as string | undefined,
          });
        }
        operations.push({
          type: 'edit_file',
          path: item.path,
          hunks,
        });
        break;
      }

      case 'delete_file': {
        if (typeof item.path !== 'string' || item.path.trim().length === 0) {
          return {
            ok: false,
            error: `Operazione #${i + 1} (delete_file): "path" obbligatorio.`,
          };
        }
        operations.push({
          type: 'delete_file',
          path: item.path,
        });
        break;
      }

      case 'rename_file': {
        if (typeof item.from !== 'string' || item.from.trim().length === 0) {
          return {
            ok: false,
            error: `Operazione #${i + 1} (rename_file): "from" obbligatorio.`,
          };
        }
        if (typeof item.to !== 'string' || item.to.trim().length === 0) {
          return {
            ok: false,
            error: `Operazione #${i + 1} (rename_file): "to" obbligatorio.`,
          };
        }
        operations.push({
          type: 'rename_file',
          from: item.from,
          to: item.to,
        });
        break;
      }

      default:
        return {
          ok: false,
          error: `Operazione #${i + 1}: tipo sconosciuto o non supportato (${String(opType)}).`,
        };
    }
  }

  return { ok: true, operations };
}

function findHunkMatches(content: string, hunk: EditHunk): number[] {
  if (!hunk.search) return [];

  const candidates: number[] = [];
  let cursor = 0;
  while (cursor <= content.length - hunk.search.length) {
    const idx = content.indexOf(hunk.search, cursor);
    if (idx === -1) break;
    candidates.push(idx);
    cursor = idx + 1;
  }

  return candidates.filter((idx) => {
    if (hunk.contextBefore && hunk.contextBefore.length > 0) {
      const lookbackStart = Math.max(0, idx - hunk.contextBefore.length - 128);
      const beforeSlice = content.slice(lookbackStart, idx);
      if (!beforeSlice.includes(hunk.contextBefore)) {
        return false;
      }
    }
    if (hunk.contextAfter && hunk.contextAfter.length > 0) {
      const lookaheadStart = idx + hunk.search.length;
      const lookaheadEnd = Math.min(
        content.length,
        lookaheadStart + hunk.contextAfter.length + 128,
      );
      const afterSlice = content.slice(lookaheadStart, lookaheadEnd);
      if (!afterSlice.includes(hunk.contextAfter)) {
        return false;
      }
    }
    return true;
  });
}

function toPermissionArgs(
  op: PatchOperation,
  relPrimary: string,
  relSecondary?: string,
): Record<string, unknown> {
  if (op.type === 'rename_file') {
    return {
      from: relPrimary,
      to: relSecondary ?? op.to,
    };
  }
  return {
    path: relPrimary,
  };
}

function makeDeniedResult(
  toolName: ToolName,
  affected: string[],
  reason: string,
): PatchExecutionResult {
  return {
    name: toolName,
    ok: false,
    filePath: affected.join(', ') || undefined,
    appliedFiles: [],
    output: `Operazione bloccata (${toolName}): ${reason}`,
  };
}

async function rollbackJournal(journal: JournalEntry[]): Promise<string[]> {
  const rollbackErrors: string[] = [];
  for (let i = journal.length - 1; i >= 0; i--) {
    const entry = journal[i];
    if (!entry) continue;
    try {
      switch (entry.type) {
        case 'created':
          await rm(entry.absPath, { force: true });
          break;
        case 'modified':
          await writeFile(entry.absPath, entry.originalBuffer);
          break;
        case 'deleted':
          await mkdir(path.dirname(entry.absPath), { recursive: true });
          await writeFile(entry.absPath, entry.originalBuffer);
          break;
        case 'renamed':
          await rm(entry.toAbs, { force: true });
          await mkdir(path.dirname(entry.fromAbs), { recursive: true });
          await writeFile(entry.fromAbs, entry.originalBuffer);
          break;
      }
    } catch (err: unknown) {
      const label =
        entry.type === 'renamed' ? `${entry.fromRel} -> ${entry.toRel}` : entry.relPath;
      rollbackErrors.push(
        `${label}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  return rollbackErrors;
}

export async function applyPatch(
  ctx: ToolContext,
  rawOperations: unknown,
  options?: ApplyPatchOptions,
): Promise<PatchExecutionResult> {
  // Stage 0: Strict runtime validation before any I/O or permission checks.
  const validated = validatePatchOperations(rawOperations);
  if (!validated.ok) {
    return {
      name: 'apply_patch',
      ok: false,
      appliedFiles: [],
      output: `Patch non valida: ${validated.error}`,
    };
  }
  const operations = validated.operations;
  const singleOp = operations.length === 1 ? operations[0] : undefined;
  const toolName: ToolName = !singleOp
    ? 'apply_patch'
    : singleOp.type === 'replace_file'
      ? 'edit_file'
      : singleOp.type;
  const caseInsensitive =
    options?.caseInsensitive ??
    (process.platform === 'darwin' || process.platform === 'win32');

  const mode: PermissionMode =
    ctx.permissionMode ?? (ctx.autoApprove ? 'auto' : 'manual');
  const rules = ctx.permissionRules ?? (await loadPermissionRules(ctx.cwd));

  // Stage 1: Symlink check, path safety, sensitive-file checks, conflict checks,
  // and permissions STRICTLY BEFORE reading any file content.
  const seenTargets = new Set<string>();
  const resolvedMeta: Array<{
    op: PatchOperation;
    absPrimary: string;
    relPrimary: string;
    absSecondary?: string;
    relSecondary?: string;
  }> = [];
  let needsApproval = false;

  if (operations.length > 1) {
    const batchPerm = evaluateToolPermission({
      mode,
      tool: 'apply_patch',
      args: {},
      rules,
    });
    if (batchPerm.decision === 'deny') {
      ctx.session.addAction(
        'tool',
        toolName,
        `Negata patch multi-file: ${batchPerm.reason ?? 'policy'}`,
        false,
      );
      await ctx.session.save();
      return makeDeniedResult(
        toolName,
        [],
        batchPerm.reason ?? 'permesso negato',
      );
    }
    if (batchPerm.decision === 'ask') {
      needsApproval = true;
    }
  }

  for (const op of operations) {
    try {
      if (op.type === 'rename_file') {
        // I4: Never follow a symlink for rename_file.
        await assertNotSymlink(ctx.cwd, op.from);
        await assertNotSymlink(ctx.cwd, op.to);

        const fromAbs = resolveSafePath(ctx.cwd, op.from);
        const fromRel = toPosixRelative(ctx.cwd, fromAbs);
        const toAbs = resolveSafePath(ctx.cwd, op.to);
        const toRel = toPosixRelative(ctx.cwd, toAbs);

        const fromKey = normalizeTargetKey(fromRel, caseInsensitive);
        const toKey = normalizeTargetKey(toRel, caseInsensitive);

        if (fromKey === toKey) {
          return {
            name: toolName,
            ok: false,
            appliedFiles: [],
            output: `Conflitto rename_file: sorgente e destinazione coincidono (${fromRel} / ${toRel}).`,
          };
        }
        if (seenTargets.has(fromKey) || seenTargets.has(toKey)) {
          return {
            name: toolName,
            ok: false,
            appliedFiles: [],
            output: `Conflitto nella patch: percorso duplicato (${fromRel} / ${toRel}).`,
          };
        }

        // I3: Deny sensitive file mutations across ALL permission modes (no diff preview).
        if (
          isSensitiveFilePath(op.from) ||
          isSensitiveFilePath(fromRel) ||
          isSensitiveFilePath(op.to) ||
          isSensitiveFilePath(toRel)
        ) {
          ctx.session.addAction(
            'tool',
            toolName,
            `Negato rename su file sensibile (${fromRel} -> ${toRel})`,
            false,
          );
          await ctx.session.save();
          return makeDeniedResult(
            toolName,
            [fromRel, toRel],
            'file sensibile protetto (negato in tutte le modalità).',
          );
        }

        const perm = evaluateToolPermission({
          mode,
          tool: 'rename_file',
          args: toPermissionArgs(op, fromRel, toRel),
          rules,
        });
        if (perm.decision === 'deny') {
          ctx.session.addAction(
            'tool',
            toolName,
            `Negato rename ${fromRel} -> ${toRel}: ${perm.reason ?? 'policy'}`,
            false,
          );
          await ctx.session.save();
          return makeDeniedResult(
            toolName,
            [fromRel, toRel],
            perm.reason ?? 'permesso negato',
          );
        }
        if (perm.decision === 'ask') {
          needsApproval = true;
        }

        seenTargets.add(fromKey);
        seenTargets.add(toKey);
        resolvedMeta.push({
          op,
          absPrimary: fromAbs,
          relPrimary: fromRel,
          absSecondary: toAbs,
          relSecondary: toRel,
        });
        continue;
      }

      // I4: Never follow a symlink for create_file, edit_file, or delete_file.
      await assertNotSymlink(ctx.cwd, op.path);

      const absPath = resolveSafePath(ctx.cwd, op.path);
      const relPath = toPosixRelative(ctx.cwd, absPath);
      const targetKey = normalizeTargetKey(relPath, caseInsensitive);

      if (seenTargets.has(targetKey)) {
        return {
          name: toolName,
          ok: false,
          appliedFiles: [],
          output: `Conflitto nella patch: più operazioni sullo stesso file (${relPath}).`,
        };
      }

      // I3: Deny sensitive file mutations across ALL permission modes (no diff preview).
      if (isSensitiveFilePath(op.path) || isSensitiveFilePath(relPath)) {
        ctx.session.addAction(
          'tool',
          toolName,
          `Negato ${op.type} su file sensibile (${relPath})`,
          false,
        );
        await ctx.session.save();
        return makeDeniedResult(
          toolName,
          [relPath],
          `file sensibile protetto (${relPath}, negato in tutte le modalità).`,
        );
      }

      const permTool: ToolName =
        op.type === 'replace_file' ? 'edit_file' : op.type;
      const perm = evaluateToolPermission({
        mode,
        tool: permTool,
        args: toPermissionArgs(op, relPath),
        rules,
      });
      if (perm.decision === 'deny') {
        ctx.session.addAction(
          'tool',
          toolName,
          `Negato ${op.type} su ${relPath}: ${perm.reason ?? 'policy'}`,
          false,
        );
        await ctx.session.save();
        return makeDeniedResult(
          toolName,
          [relPath],
          perm.reason ?? 'permesso negato',
        );
      }
      if (perm.decision === 'ask') {
        needsApproval = true;
      }

      seenTargets.add(targetKey);
      resolvedMeta.push({
        op,
        absPrimary: absPath,
        relPrimary: relPath,
      });
    } catch (err: unknown) {
      return {
        name: toolName,
        ok: false,
        appliedFiles: [],
        output: `Errore validazione percorso (${toolName}): ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  // Stage 2: Dry-run validation, binary checks, hunk matching, diff & SHA-256 fingerprinting.
  const prepared: PreparedOp[] = [];
  const affectedPaths: string[] = [];

  for (const item of resolvedMeta) {
    const { op, absPrimary, relPrimary, absSecondary, relSecondary } = item;
    try {
      switch (op.type) {
        case 'create_file': {
          if (await pathExists(absPrimary)) {
            return {
              name: toolName,
              ok: false,
              filePath: relPrimary,
              appliedFiles: [],
              output: `Impossibile creare ${relPrimary}: il file esiste già.`,
            };
          }
          const contentBuffer =
            op.contentBuffer ?? Buffer.from(op.content, 'utf8');
          const diff = isBinaryBuffer(contentBuffer)
            ? `--- /dev/null\n+++ b/${relPrimary}\n@@ binario (${contentBuffer.length} byte) @@`
            : createTwoFilesPatch(
                '/dev/null',
                `b/${relPrimary}`,
                '',
                op.content,
                '',
                'nuovo',
                { context: 3 },
              );
          prepared.push({
            type: 'create_file',
            raw: op,
            absPath: absPrimary,
            relPath: relPrimary,
            content: op.content,
            contentBuffer,
            contentSha256: sha256Buffer(contentBuffer),
            diff,
          });
          affectedPaths.push(relPrimary);
          break;
        }

        case 'replace_file': {
          const info = await stat(absPrimary);
          if (!info.isFile()) {
            return {
              name: toolName,
              ok: false,
              filePath: relPrimary,
              appliedFiles: [],
              output: `Il percorso non è un file regolare: ${relPrimary}`,
            };
          }
          const originalBuffer = await readFile(absPrimary);
          const originalSha256 = sha256Buffer(originalBuffer);
          const newBuffer =
            op.contentBuffer ?? Buffer.from(op.content ?? '', 'utf8');
          const newSha256 = sha256Buffer(newBuffer);
          const binary =
            isBinaryBuffer(originalBuffer) || isBinaryBuffer(newBuffer);
          const newContent = binary ? '' : newBuffer.toString('utf8');
          const diff = binary
            ? `--- a/${relPrimary}\n+++ b/${relPrimary}\n@@ file binario modificato (${originalBuffer.length} -> ${newBuffer.length} byte) @@`
            : createTwoFilesPatch(
                `a/${relPrimary}`,
                `b/${relPrimary}`,
                originalBuffer.toString('utf8'),
                newContent,
                'prima',
                'dopo',
                { context: 3 },
              );
          prepared.push({
            type: 'edit_file',
            raw: op,
            absPath: absPrimary,
            relPath: relPrimary,
            originalBuffer,
            originalSha256,
            newContent,
            newBuffer,
            newSha256,
            diff,
          });
          affectedPaths.push(relPrimary);
          break;
        }

        case 'edit_file': {
          const info = await stat(absPrimary);
          if (!info.isFile()) {
            return {
              name: toolName,
              ok: false,
              filePath: relPrimary,
              appliedFiles: [],
              output: `Il percorso non è un file regolare: ${relPrimary}`,
            };
          }
          const originalBuffer = await readFile(absPrimary);
          if (isBinaryBuffer(originalBuffer)) {
            return {
              name: toolName,
              ok: false,
              filePath: relPrimary,
              appliedFiles: [],
              output: `Impossibile modificare file binario con ${op.type}: ${relPrimary}`,
            };
          }
          const originalContent = originalBuffer.toString('utf8');
          const originalSha256 = sha256Buffer(originalBuffer);
          let working = originalContent;

          for (let hIdx = 0; hIdx < op.hunks.length; hIdx++) {
            const hunk = op.hunks[hIdx]!;
            const matches = findHunkMatches(working, hunk);
            if (matches.length === 0) {
              return {
                name: toolName,
                ok: false,
                filePath: relPrimary,
                appliedFiles: [],
                output: `Hunk #${hIdx + 1} non trovato in ${relPrimary}.`,
              };
            }
            if (matches.length > 1) {
              return {
                name: toolName,
                ok: false,
                filePath: relPrimary,
                appliedFiles: [],
                output: `Hunk #${hIdx + 1} ambiguo in ${relPrimary}: trovate ${matches.length} corrispondenze. Aggiungi più contesto (contextBefore/contextAfter).`,
              };
            }
            const matchIdx = matches[0]!;
            working =
              working.slice(0, matchIdx) +
              hunk.replace +
              working.slice(matchIdx + hunk.search.length);
          }

          const newBuffer = Buffer.from(working, 'utf8');
          const diff = createTwoFilesPatch(
            `a/${relPrimary}`,
            `b/${relPrimary}`,
            originalContent,
            working,
            'prima',
            'dopo',
            { context: 3 },
          );
          prepared.push({
            type: 'edit_file',
            raw: op,
            absPath: absPrimary,
            relPath: relPrimary,
            originalBuffer,
            originalSha256,
            newContent: working,
            newBuffer,
            newSha256: sha256Buffer(newBuffer),
            diff,
          });
          affectedPaths.push(relPrimary);
          break;
        }

        case 'delete_file': {
          const info = await stat(absPrimary);
          if (!info.isFile()) {
            return {
              name: toolName,
              ok: false,
              filePath: relPrimary,
              appliedFiles: [],
              output: `Il percorso non è un file regolare: ${relPrimary}`,
            };
          }
          const originalBuffer = await readFile(absPrimary);
          const originalSha256 = sha256Buffer(originalBuffer);
          const diff = isBinaryBuffer(originalBuffer)
            ? `delete file ${relPrimary} (binary, ${originalBuffer.length} bytes)`
            : createTwoFilesPatch(
                `a/${relPrimary}`,
                '/dev/null',
                originalBuffer.toString('utf8'),
                '',
                'prima',
                'eliminato',
                { context: 3 },
              );
          prepared.push({
            type: 'delete_file',
            raw: op,
            absPath: absPrimary,
            relPath: relPrimary,
            originalBuffer,
            originalSha256,
            diff,
          });
          affectedPaths.push(relPrimary);
          break;
        }

        case 'rename_file': {
          if (!absSecondary || !relSecondary) {
            throw new Error('Destinazione rename_file mancante.');
          }
          const info = await stat(absPrimary);
          if (!info.isFile()) {
            return {
              name: toolName,
              ok: false,
              filePath: relPrimary,
              appliedFiles: [],
              output: `Il percorso sorgente non è un file regolare: ${relPrimary}`,
            };
          }
          if (await pathExists(absSecondary)) {
            return {
              name: toolName,
              ok: false,
              filePath: relSecondary,
              appliedFiles: [],
              output: `Impossibile rinominare in ${relSecondary}: la destinazione esiste già.`,
            };
          }
          const originalBuffer = await readFile(absPrimary);
          const originalSha256 = sha256Buffer(originalBuffer);
          const binaryTag = isBinaryBuffer(originalBuffer)
            ? ` (binary, ${originalBuffer.length} bytes)`
            : '';
          const diff = `rename from ${relPrimary}\nrename to ${relSecondary}${binaryTag}`;
          prepared.push({
            type: 'rename_file',
            raw: op,
            fromAbs: absPrimary,
            fromRel: relPrimary,
            toAbs: absSecondary,
            toRel: relSecondary,
            originalBuffer,
            originalSha256,
            diff,
          });
          affectedPaths.push(`${relPrimary} -> ${relSecondary}`);
          break;
        }

        default: {
          const exhaustive: never = op;
          throw new Error(`Tipo operazione non gestito: ${String(exhaustive)}`);
        }
      }
    } catch (err: unknown) {
      return {
        name: toolName,
        ok: false,
        filePath: relPrimary,
        appliedFiles: [],
        output: `Validazione fallita (${op.type} su ${relPrimary}): ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  const combinedDiff = prepared.map((p) => p.diff).join('\n');
  const summary =
    prepared.length === 1
      ? `${prepared[0]!.type}: ${affectedPaths[0]}`
      : `apply_patch (${prepared.length} operazioni): ${affectedPaths.join(', ')}`;

  // Stage 3: User approval gate (when required by permission mode/rules)
  if (needsApproval) {
    const approved = await ctx.requestApproval({
      kind: 'edit',
      filePath: affectedPaths.join(', '),
      diff: combinedDiff,
      summary,
    });
    if (!approved) {
      ctx.session.addAction('tool', toolName, `Rifiutata: ${summary}`, false);
      await ctx.session.save();
      return {
        name: toolName,
        ok: false,
        filePath: affectedPaths.join(', '),
        diff: combinedDiff,
        appliedFiles: [],
        output: `Operazione annullata dall'utente: ${summary}.`,
      };
    }
  }

  // Stage 4: Optimistic concurrency check, checkpoint transaction, write & rollback
  const appliedJournal: JournalEntry[] = [];
  const appliedFiles: string[] = [];
  const cpMark = ctx.checkpoints?.beginTransaction() ?? 0;

  try {
    for (let i = 0; i < prepared.length; i++) {
      const p = prepared[i]!;
      if (options?.beforeWriteHook) {
        await options.beforeWriteHook(i, p.raw);
      }

      switch (p.type) {
        case 'create_file': {
          if (await pathExists(p.absPath)) {
            throw new Error(
              `Conflitto: ${p.relPath} è stato creato esternamente durante l'operazione.`,
            );
          }
          await ctx.checkpoints?.captureBeforeCreate(p.relPath, p.diff);
          await mkdir(path.dirname(p.absPath), { recursive: true });
          await writeFile(p.absPath, p.contentBuffer);
          await ctx.checkpoints?.recordAfterWrite(p.relPath, {
            sha256: p.contentSha256,
          });
          appliedJournal.push({
            type: 'created',
            absPath: p.absPath,
            relPath: p.relPath,
          });
          appliedFiles.push(p.relPath);
          break;
        }

        case 'edit_file': {
          const currentBuf = await readFile(p.absPath);
          if (sha256Buffer(currentBuf) !== p.originalSha256) {
            throw new Error(
              `Conflitto: ${p.relPath} è stato modificato esternamente durante l'operazione.`,
            );
          }
          await ctx.checkpoints?.captureBeforeEdit(
            p.relPath,
            p.originalBuffer,
            p.diff,
          );
          await writeFile(p.absPath, p.newBuffer);
          await ctx.checkpoints?.recordAfterWrite(p.relPath, {
            sha256: p.newSha256,
          });
          appliedJournal.push({
            type: 'modified',
            absPath: p.absPath,
            relPath: p.relPath,
            originalBuffer: p.originalBuffer,
          });
          appliedFiles.push(p.relPath);
          break;
        }

        case 'delete_file': {
          const currentBuf = await readFile(p.absPath);
          if (sha256Buffer(currentBuf) !== p.originalSha256) {
            throw new Error(
              `Conflitto: ${p.relPath} è stato modificato esternamente durante l'operazione.`,
            );
          }
          await ctx.checkpoints?.captureBeforeDelete(
            p.relPath,
            p.originalBuffer,
            p.diff,
          );
          await rm(p.absPath);
          await ctx.checkpoints?.recordAfterWrite(p.relPath, {
            missing: true,
          });
          appliedJournal.push({
            type: 'deleted',
            absPath: p.absPath,
            relPath: p.relPath,
            originalBuffer: p.originalBuffer,
          });
          appliedFiles.push(p.relPath);
          break;
        }

        case 'rename_file': {
          const currentBuf = await readFile(p.fromAbs);
          if (sha256Buffer(currentBuf) !== p.originalSha256) {
            throw new Error(
              `Conflitto: ${p.fromRel} è stato modificato esternamente durante l'operazione.`,
            );
          }
          if (await pathExists(p.toAbs)) {
            throw new Error(
              `Conflitto: ${p.toRel} è stato creato esternamente durante l'operazione.`,
            );
          }
          await ctx.checkpoints?.captureBeforeRename(
            p.fromRel,
            p.toRel,
            p.originalBuffer,
            p.diff,
          );
          await mkdir(path.dirname(p.toAbs), { recursive: true });
          await rename(p.fromAbs, p.toAbs);
          await ctx.checkpoints?.recordAfterWrite(p.fromRel, { missing: true });
          await ctx.checkpoints?.recordAfterWrite(p.toRel, {
            sha256: p.originalSha256,
          });
          appliedJournal.push({
            type: 'renamed',
            fromAbs: p.fromAbs,
            toAbs: p.toAbs,
            fromRel: p.fromRel,
            toRel: p.toRel,
            originalBuffer: p.originalBuffer,
          });
          appliedFiles.push(`${p.fromRel} -> ${p.toRel}`);
          break;
        }

        default: {
          const exhaustive: never = p;
          throw new Error(`Operazione non gestita: ${String(exhaustive)}`);
        }
      }
    }
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    const rollbackErrors = await rollbackJournal(appliedJournal);

    // I2: Clean up checkpoint entries ONLY when rollback succeeded cleanly;
    // preserve backups if rollback encountered any error.
    if (rollbackErrors.length === 0) {
      await ctx.checkpoints?.rollbackTransaction(cpMark);
    }

    ctx.session.addAction(
      'tool',
      toolName,
      `Fallita (${summary}): ${message}`,
      false,
    );
    await ctx.session.save();

    const rollbackNote =
      appliedJournal.length === 0
        ? 'Nessun file era ancora stato scritto.'
        : rollbackErrors.length === 0
          ? `Rollback eseguito per ${appliedJournal.length} operazioni già scritte (checkpoint ripulito).`
          : `ATTENZIONE: rollback parziale con errori (${rollbackErrors.join(' | ')}). Backup checkpoint conservati.`;

    return {
      name: toolName,
      ok: false,
      filePath: affectedPaths.join(', '),
      appliedFiles: [],
      rolledBack: rollbackErrors.length === 0,
      rollbackErrors: rollbackErrors.length > 0 ? rollbackErrors : undefined,
      output: `Errore durante ${summary}: ${message}\n${rollbackNote}`,
    };
  }

  // Stage 5: Update session metadata, emit file events & return result
  const checkpointId = ctx.checkpoints?.getActiveTurnId() ?? null;
  for (const p of prepared) {
    if (p.type === 'rename_file') {
      ctx.session.recordTouchedFile(p.fromRel);
      ctx.session.recordTouchedFile(p.toRel);
      ctx.events?.emit('file:renamed', {
        from: p.fromRel,
        to: p.toRel,
        checkpointId,
      });
    } else {
      ctx.session.recordTouchedFile(p.relPath);
      if (p.type === 'create_file') {
        ctx.events?.emit('file:created', { path: p.relPath, checkpointId });
      } else if (p.type === 'edit_file') {
        ctx.events?.emit('file:modified', { path: p.relPath, checkpointId });
      } else if (p.type === 'delete_file') {
        ctx.events?.emit('file:deleted', { path: p.relPath, checkpointId });
      }
    }
  }
  if (prepared.length > 1) {
    ctx.events?.emit('file:patch_applied', {
      operationsCount: prepared.length,
      appliedFiles,
      checkpointId,
    });
  }
  defaultRepoAnalyzer.invalidate(ctx.cwd, `patch:${toolName}`, ctx.events);
  ctx.session.addAction('tool', toolName, summary, true);
  await ctx.session.save();

  return {
    name: toolName,
    ok: true,
    filePath: affectedPaths.join(', '),
    diff: combinedDiff,
    appliedFiles,
    output: `Applicato con successo (${summary}). Checkpoint aggiornato (usa /undo per ripristinare).`,
  };
}

export async function createFileTool(
  ctx: ToolContext,
  args: { path: string; content: string },
): Promise<PatchExecutionResult> {
  return applyPatch(ctx, [
    { type: 'create_file', path: args.path, content: args.content },
  ]);
}

export async function editFileTool(
  ctx: ToolContext,
  args: { path: string; hunks: EditHunk[] },
): Promise<PatchExecutionResult> {
  return applyPatch(ctx, [
    { type: 'edit_file', path: args.path, hunks: args.hunks },
  ]);
}

export async function deleteFileTool(
  ctx: ToolContext,
  args: { path: string },
): Promise<PatchExecutionResult> {
  return applyPatch(ctx, [{ type: 'delete_file', path: args.path }]);
}

export async function renameFileTool(
  ctx: ToolContext,
  args: { from: string; to: string },
): Promise<PatchExecutionResult> {
  return applyPatch(ctx, [
    { type: 'rename_file', from: args.from, to: args.to },
  ]);
}

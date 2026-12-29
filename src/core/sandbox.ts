import { execFile } from 'node:child_process';
import { lstat, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { applyPatch, type PatchOperation } from '../engine/patch.js';
import type { CheckpointManager } from './checkpoint.js';
import { isSensitiveFilePath } from './secrets.js';
import { resolveSafePath, type ToolContext } from './tools.js';

const execFileAsync = promisify(execFile);

export interface SandboxMeta {
  id: string;
  branch: string;
  dirPath: string;
  task: string;
  createdAt: string;
  changedFiles: string[];
}

interface SandboxChangeEntry {
  kind: 'created' | 'modified' | 'deleted' | 'renamed';
  path: string;
  fromPath?: string;
}

function makeSandboxId(): string {
  const now = new Date();
  const pad = (n: number, len = 2) => String(n).padStart(len, '0');
  const stamp = [now.getHours(), now.getMinutes(), now.getSeconds()]
    .map((n) => pad(n))
    .join('');
  const rand = Math.random().toString(36).slice(2, 5);
  return `${stamp}-${rand}`;
}

function isInternalPath(relPath: string): boolean {
  const posix = relPath.split(path.sep).join('/');
  return (
    posix === '.trikly' ||
    posix.startsWith('.trikly/') ||
    posix === '.git' ||
    posix.startsWith('.git/')
  );
}

function isBinaryBuffer(buf: Buffer): boolean {
  const sample = Math.min(buf.length, 4096);
  for (let i = 0; i < sample; i += 1) {
    if (buf[i] === 0) return true;
  }
  return false;
}

async function fileExists(absPath: string): Promise<boolean> {
  try {
    await lstat(absPath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Parses `git status --porcelain=v1 -z` in the sandbox worktree so spaces,
 * special characters, deletions, and renames are captured losslessly.
 */
function parseSandboxPorcelainZ(stdout: string): SandboxChangeEntry[] {
  const entries: SandboxChangeEntry[] = [];
  if (!stdout) return entries;

  const tokens = stdout.split('\0');
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!token || token.length < 4) continue;
    const code = token.slice(0, 2);
    const primaryPath = token.slice(3);
    if (!primaryPath) continue;

    if (code[0] === 'R' || code[0] === 'C') {
      const sourcePath = tokens[i + 1] ?? '';
      i += 1;
      if (!isInternalPath(primaryPath) && (!sourcePath || !isInternalPath(sourcePath))) {
        if (code[0] === 'R' && sourcePath) {
          entries.push({ kind: 'renamed', fromPath: sourcePath, path: primaryPath });
        } else {
          entries.push({ kind: 'created', path: primaryPath });
        }
      }
      continue;
    }

    if (isInternalPath(primaryPath)) continue;

    if (code === '??' || code === 'A ' || code === ' A' || code === 'AM') {
      entries.push({ kind: 'created', path: primaryPath });
    } else if (code === ' D' || code === 'D ' || code === 'AD') {
      entries.push({ kind: 'deleted', path: primaryPath });
    } else {
      entries.push({ kind: 'modified', path: primaryPath });
    }
  }

  return entries;
}

export class SandboxManager {
  public readonly cwd: string;
  public readonly sandboxesDir: string;
  private readonly indexPath: string;

  constructor(cwd: string) {
    this.cwd = path.resolve(cwd);
    this.sandboxesDir = path.join(this.cwd, '.trikly', 'sandboxes');
    this.indexPath = path.join(this.sandboxesDir, 'index.json');
  }

  public async createSandbox(
    task: string,
  ): Promise<{ ok: boolean; sandbox: SandboxMeta | null; output: string }> {
    const id = makeSandboxId();
    const branch = `trikly-sandbox-${id}`;
    const dirPath = path.join(this.sandboxesDir, id);

    try {
      await mkdir(this.sandboxesDir, { recursive: true });
      await execFileAsync(
        'git',
        ['worktree', 'add', '-b', branch, dirPath, 'HEAD'],
        { cwd: this.cwd, windowsHide: true },
      );

      const meta: SandboxMeta = {
        id,
        branch,
        dirPath,
        task: task.trim().slice(0, 120),
        createdAt: new Date().toISOString(),
        changedFiles: [],
      };

      const index = await this.readIndex();
      index.push(meta);
      await this.writeIndex(index);

      return {
        ok: true,
        sandbox: meta,
        output: `Sandbox ${id} creata su branch ${branch} (${dirPath}).`,
      };
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        sandbox: null,
        output: `Impossibile creare sandbox git worktree: ${message}`,
      };
    }
  }

  private async scanSandboxEntries(dirPath: string): Promise<SandboxChangeEntry[]> {
    const { stdout } = await execFileAsync(
      'git',
      ['status', '--porcelain=v1', '-z', '--untracked-files=all'],
      { cwd: dirPath, windowsHide: true, maxBuffer: 2 * 1024 * 1024 },
    );
    return parseSandboxPorcelainZ(stdout);
  }

  public async refreshSandboxChanges(id: string): Promise<string[]> {
    const index = await this.readIndex();
    const entry = index.find((item) => item.id === id);
    if (!entry) return [];

    try {
      const changes = await this.scanSandboxEntries(entry.dirPath);
      const changed = changes.map((c) =>
        c.kind === 'renamed' && c.fromPath ? `${c.fromPath} -> ${c.path}` : c.path,
      );

      entry.changedFiles = changed;
      await this.writeIndex(index);
      return changed;
    } catch {
      return entry.changedFiles;
    }
  }

  public async listSandboxes(): Promise<SandboxMeta[]> {
    const index = await this.readIndex();
    return [...index].reverse();
  }

  /**
   * Applies changes from a sandbox worktree into the main workspace strictly
   * through `PatchEngine` (`applyPatch`), enforcing:
   * - sensitive-file blocking
   * - safe path & symlink checks
   * - permission mode & Workspace Trust
   * - binary Buffer integrity, create/edit/delete/rename
   * - CheckpointManager v2 snapshots & rollback
   * - RepoAnalyzer cache invalidation
   */
  public async applySandbox(
    id: string,
    toolCtx: ToolContext,
    checkpointsOverride?: CheckpointManager,
  ): Promise<{ ok: boolean; appliedFiles: string[]; output: string }> {
    const index = await this.readIndex();
    const entry = this.findEntry(index, id);
    if (!entry) {
      return {
        ok: false,
        appliedFiles: [],
        output: `Sandbox "${id}" non trovata. Usa /sandbox list.`,
      };
    }

    let changes: SandboxChangeEntry[];
    try {
      changes = await this.scanSandboxEntries(entry.dirPath);
    } catch (err: unknown) {
      return {
        ok: false,
        appliedFiles: [],
        output: `Impossibile leggere le modifiche della sandbox ${entry.id}: ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    if (changes.length === 0) {
      return {
        ok: false,
        appliedFiles: [],
        output: `Nessuna modifica rilevata nella sandbox ${entry.id}.`,
      };
    }

    const operations: PatchOperation[] = [];
    for (const change of changes) {
      // Early sensitive-file guard before reading any bytes from the sandbox.
      if (
        isSensitiveFilePath(change.path) ||
        (change.fromPath && isSensitiveFilePath(change.fromPath))
      ) {
        return {
          ok: false,
          appliedFiles: [],
          output: `Applicazione sandbox bloccata: file sensibile protetto (${change.fromPath ?? change.path}).`,
        };
      }

      if (change.kind === 'deleted') {
        operations.push({ type: 'delete_file', path: change.path });
        continue;
      }

      // Validate source file inside sandbox strictly (no symlinks, no traversal).
      let srcAbs: string;
      try {
        const rawSrc = path.resolve(entry.dirPath, change.path);
        const linfo = await lstat(rawSrc);
        if (linfo.isSymbolicLink()) {
          return {
            ok: false,
            appliedFiles: [],
            output: `Applicazione sandbox bloccata: symlink non consentito (${change.path}).`,
          };
        }
        srcAbs = resolveSafePath(entry.dirPath, change.path);
        const sinfo = await stat(srcAbs);
        if (!sinfo.isFile()) {
          return {
            ok: false,
            appliedFiles: [],
            output: `Applicazione sandbox bloccata: percorso non è un file regolare (${change.path}).`,
          };
        }
      } catch (err: unknown) {
        return {
          ok: false,
          appliedFiles: [],
          output: `Errore validazione file sandbox (${change.path}): ${err instanceof Error ? err.message : String(err)}`,
        };
      }

      const contentBuffer = await readFile(srcAbs);
      const binary = isBinaryBuffer(contentBuffer);
      const content = binary ? '' : contentBuffer.toString('utf8');

      if (change.kind === 'renamed' && change.fromPath) {
        // Check if renamed file is byte-identical to main workspace source.
        let identicalToMainSource = false;
        try {
          const mainFromAbs = resolveSafePath(this.cwd, change.fromPath);
          const mainFromBuf = await readFile(mainFromAbs);
          identicalToMainSource = mainFromBuf.equals(contentBuffer);
        } catch {
          identicalToMainSource = false;
        }

        if (identicalToMainSource) {
          operations.push({
            type: 'rename_file',
            from: change.fromPath,
            to: change.path,
          });
        } else {
          operations.push({ type: 'delete_file', path: change.fromPath });
          operations.push({
            type: 'create_file',
            path: change.path,
            content,
            contentBuffer,
          });
        }
        continue;
      }

      const mainDstAbs = path.resolve(this.cwd, change.path);
      if (await fileExists(mainDstAbs)) {
        operations.push({
          type: 'replace_file',
          path: change.path,
          content,
          contentBuffer,
        });
      } else {
        operations.push({
          type: 'create_file',
          path: change.path,
          content,
          contentBuffer,
        });
      }
    }

    const checkpoints = checkpointsOverride ?? toolCtx.checkpoints;
    const effectiveCtx: ToolContext = {
      ...toolCtx,
      cwd: this.cwd,
      checkpoints,
    };

    checkpoints?.beginTurn(`sandbox apply ${entry.id}`);
    const patchRes = await applyPatch(effectiveCtx, operations);
    const cp = checkpoints?.endTurn();

    if (!patchRes.ok) {
      return {
        ok: false,
        appliedFiles: [],
        output: `Sandbox ${entry.id} non applicata: ${patchRes.output}`,
      };
    }

    const cpNote = cp ? ` Checkpoint: ${cp.id} (usa /undo per annullare).` : '';
    return {
      ok: true,
      appliedFiles: patchRes.appliedFiles,
      output: `Applicate ${patchRes.appliedFiles.length} modifiche dalla sandbox ${entry.id}: ${patchRes.appliedFiles.join(', ')}.${cpNote}`,
    };
  }

  public async dropSandbox(
    id: string,
  ): Promise<{ ok: boolean; output: string }> {
    const index = await this.readIndex();
    const entry = this.findEntry(index, id);
    if (!entry) {
      return {
        ok: false,
        output: `Sandbox "${id}" non trovata. Usa /sandbox list.`,
      };
    }

    const errors: string[] = [];
    try {
      await execFileAsync(
        'git',
        ['worktree', 'remove', '--force', entry.dirPath],
        { cwd: this.cwd, windowsHide: true },
      );
    } catch (err: unknown) {
      errors.push(err instanceof Error ? err.message : String(err));
      await rm(entry.dirPath, { recursive: true, force: true }).catch(() => {});
    }

    try {
      await execFileAsync('git', ['branch', '-D', entry.branch], {
        cwd: this.cwd,
        windowsHide: true,
      });
    } catch (err: unknown) {
      errors.push(err instanceof Error ? err.message : String(err));
    }

    const remaining = index.filter((item) => item.id !== entry.id);
    await this.writeIndex(remaining);

    return {
      ok: true,
      output:
        errors.length === 0
          ? `Sandbox ${entry.id} e branch ${entry.branch} eliminati.`
          : `Sandbox ${entry.id} rimossa dall'indice (note: ${errors.join(' | ')}).`,
    };
  }

  private findEntry(
    index: SandboxMeta[],
    id: string,
  ): SandboxMeta | undefined {
    const needle = id.trim();
    const exact = index.find((item) => item.id === needle);
    if (exact) return exact;
    const prefix = index.filter((item) => item.id.startsWith(needle));
    return prefix.length === 1 ? prefix[0] : undefined;
  }

  private async readIndex(): Promise<SandboxMeta[]> {
    try {
      const raw = await readFile(this.indexPath, 'utf8');
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return parsed.filter(
          (item): item is SandboxMeta =>
            Boolean(item) &&
            typeof item === 'object' &&
            typeof (item as SandboxMeta).id === 'string' &&
            typeof (item as SandboxMeta).dirPath === 'string',
        );
      }
    } catch {
      // Missing index.
    }
    return [];
  }

  private async writeIndex(index: SandboxMeta[]): Promise<void> {
    await mkdir(this.sandboxesDir, { recursive: true });
    await writeFile(
      this.indexPath,
      `${JSON.stringify(index, null, 2)}\n`,
      'utf8',
    );
  }
}

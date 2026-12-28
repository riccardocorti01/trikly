import { execFile } from 'node:child_process';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import type { CheckpointManager } from './checkpoint.js';
import { resolveSafeRealPath } from './security.js';

const execFileAsync = promisify(execFile);

export interface SandboxMeta {
  id: string;
  branch: string;
  dirPath: string;
  task: string;
  createdAt: string;
  changedFiles: string[];
}

function makeSandboxId(): string {
  const now = new Date();
  const pad = (n: number, len = 2) => String(n).padStart(len, '0');
  const stamp = [
    now.getHours(),
    now.getMinutes(),
    now.getSeconds(),
  ]
    .map((n) => pad(n))
    .join('');
  const rand = Math.random().toString(36).slice(2, 5);
  return `${stamp}-${rand}`;
}

async function resolveInside(root: string, relPath: string): Promise<string> {
  return resolveSafeRealPath(root, relPath);
}

export function parsePorcelainChangedFiles(stdout: string): string[] {
  return stdout
    .split(/\r?\n/)
    .filter((line) => line.length >= 4)
    .filter((line) => {
      const statusCode = line.slice(0, 2);
      // Skip deleted entries that cannot be read as files on apply
      return !statusCode.includes('D');
    })
    .map((line) => {
      let rawPath = line.slice(3).trim();
      // Handle rename syntax: "old -> new"
      if (rawPath.includes(' -> ')) {
        rawPath = rawPath.split(' -> ').pop()?.trim() ?? rawPath;
      }
      // Strip surrounding quotes if git quoted a path with spaces
      if (rawPath.startsWith('"') && rawPath.endsWith('"')) {
        rawPath = rawPath.slice(1, -1);
      }
      return rawPath;
    })
    .filter(
      (file) =>
        file.length > 0 &&
        !file.startsWith('.trikly/') &&
        !file.startsWith('.git/'),
    );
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

  public async refreshSandboxChanges(id: string): Promise<string[]> {
    const index = await this.readIndex();
    const entry = index.find((item) => item.id === id);
    if (!entry) return [];

    try {
      const { stdout } = await execFileAsync(
        'git',
        ['status', '--porcelain'],
        { cwd: entry.dirPath, windowsHide: true },
      );
      const changed = parsePorcelainChangedFiles(stdout);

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

  public async applySandbox(
    id: string,
    checkpoints?: CheckpointManager,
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

    const changedFiles = await this.refreshSandboxChanges(entry.id);
    if (changedFiles.length === 0) {
      return {
        ok: false,
        appliedFiles: [],
        output: `Nessuna modifica rilevata nella sandbox ${entry.id}.`,
      };
    }

    const appliedFiles: string[] = [];
    checkpoints?.beginTurn(`sandbox apply ${entry.id}`);

    try {
      for (const relFile of changedFiles) {
        if (relFile.startsWith('.git/') || relFile.startsWith('.trikly/')) {
          continue;
        }
        const srcPath = await resolveInside(entry.dirPath, relFile);
        const dstPath = await resolveInside(this.cwd, relFile);
        const nextContent = await readFile(srcPath, 'utf8');

        try {
          const prevContent = await readFile(dstPath, 'utf8');
          await checkpoints?.captureBeforeEdit(relFile, prevContent);
        } catch {
          // New file created in sandbox: no previous content to snapshot.
        }

        await mkdir(path.dirname(dstPath), { recursive: true });
        await writeFile(dstPath, nextContent, 'utf8');
        appliedFiles.push(relFile);
      }

      const cp = checkpoints?.endTurn();
      const cpNote = cp ? ` Checkpoint: ${cp.id} (usa /undo per annullare).` : '';
      return {
        ok: true,
        appliedFiles,
        output: `Applicate ${appliedFiles.length} modifiche dalla sandbox ${entry.id}: ${appliedFiles.join(', ')}.${cpNote}`,
      };
    } catch (err: unknown) {
      checkpoints?.endTurn();
      const message = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        appliedFiles,
        output: `Errore durante apply sandbox ${entry.id}: ${message}`,
      };
    }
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

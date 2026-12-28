import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { resolveSafeRealPath } from './security.js';

export interface CheckpointFileEntry {
  filePath: string;
  backupFile: string;
  diff?: string;
}

export interface CheckpointMeta {
  id: string;
  label: string;
  createdAt: string;
  files: CheckpointFileEntry[];
}

export interface RestoreResult {
  ok: boolean;
  checkpoint: CheckpointMeta | null;
  restoredFiles: string[];
  output: string;
}

interface ActiveTurnState {
  id: string;
  label: string;
  createdAt: string;
  files: CheckpointFileEntry[];
  capturedPaths: Set<string>;
  persisted: boolean;
}

const MAX_CHECKPOINTS = 30;

function formatCheckpointId(): string {
  const now = new Date();
  const pad = (n: number, len = 2) => String(n).padStart(len, '0');
  const stamp = [
    now.getFullYear(),
    pad(now.getMonth() + 1),
    pad(now.getDate()),
    '-',
    pad(now.getHours()),
    pad(now.getMinutes()),
    pad(now.getSeconds()),
    '-',
    pad(now.getMilliseconds(), 3),
  ].join('');
  const suffix = Math.random().toString(36).slice(2, 5);
  return `${stamp}-${suffix}`;
}

function isGitPath(relPath: string): boolean {
  const normalized = relPath.split(path.sep).join('/');
  return (
    normalized === '.git' ||
    normalized.startsWith('.git/') ||
    normalized.includes('/.git/')
  );
}

async function resolveInsideCwd(cwd: string, targetPath: string): Promise<string> {
  return resolveSafeRealPath(cwd, targetPath);
}

export class CheckpointManager {
  public readonly cwd: string;
  public readonly checkpointsDir: string;
  private readonly indexPath: string;
  private activeTurn: ActiveTurnState | null = null;

  constructor(cwd: string) {
    this.cwd = path.resolve(cwd);
    this.checkpointsDir = path.join(this.cwd, '.trikly', 'checkpoints');
    this.indexPath = path.join(this.checkpointsDir, 'index.json');
  }

  public beginTurn(label: string): void {
    this.activeTurn = {
      id: formatCheckpointId(),
      label: label.trim().slice(0, 120) || 'turno agente',
      createdAt: new Date().toISOString(),
      files: [],
      capturedPaths: new Set<string>(),
      persisted: false,
    };
  }

  public async captureBeforeEdit(
    filePath: string,
    originalContent: string,
    diff?: string,
  ): Promise<string | null> {
    const normalized = filePath.split(path.sep).join('/');
    if (isGitPath(normalized) || normalized.startsWith('.trikly/')) {
      return null;
    }

    if (!this.activeTurn) {
      this.beginTurn(`edit ${normalized}`);
    }
    const turn = this.activeTurn;
    if (!turn) return null;

    // Preserve the very first pre-turn snapshot for this file so /undo is atomic
    if (turn.capturedPaths.has(normalized)) {
      return turn.id;
    }

    const turnDir = path.join(this.checkpointsDir, turn.id);
    await mkdir(turnDir, { recursive: true });

    const backupFile = `${turn.files.length}.bak`;
    await writeFile(path.join(turnDir, backupFile), originalContent, {
      encoding: 'utf8',
      mode: 0o600,
    });

    turn.capturedPaths.add(normalized);
    turn.files.push({
      filePath: normalized,
      backupFile,
      diff,
    });

    const meta: CheckpointMeta = {
      id: turn.id,
      label: turn.label,
      createdAt: turn.createdAt,
      files: turn.files,
    };

    await writeFile(
      path.join(turnDir, 'meta.json'),
      `${JSON.stringify(meta, null, 2)}\n`,
      'utf8',
    );

    const index = await this.readIndex();
    const existingIdx = index.findIndex((entry) => entry.id === meta.id);
    if (existingIdx >= 0) {
      index[existingIdx] = meta;
    } else {
      index.push(meta);
    }

    const trimmed =
      index.length > MAX_CHECKPOINTS ? index.slice(-MAX_CHECKPOINTS) : index;
    await this.writeIndex(trimmed);
    turn.persisted = true;

    return turn.id;
  }

  public endTurn(): CheckpointMeta | null {
    const turn = this.activeTurn;
    this.activeTurn = null;
    if (!turn || !turn.persisted || turn.files.length === 0) {
      return null;
    }
    return {
      id: turn.id,
      label: turn.label,
      createdAt: turn.createdAt,
      files: turn.files,
    };
  }

  public async listCheckpoints(): Promise<CheckpointMeta[]> {
    const index = await this.readIndex();
    return [...index].reverse();
  }

  public async restoreCheckpoint(id?: string): Promise<RestoreResult> {
    const index = await this.readIndex();
    if (index.length === 0) {
      return {
        ok: false,
        checkpoint: null,
        restoredFiles: [],
        output: 'Nessun checkpoint disponibile da ripristinare.',
      };
    }

    let targetIndex = -1;
    if (!id || id.trim().length === 0) {
      targetIndex = index.length - 1;
    } else {
      const needle = id.trim();
      targetIndex = index.findIndex((entry) => entry.id === needle);
      if (targetIndex === -1) {
        const matches = index
          .map((entry, idx) => ({ entry, idx }))
          .filter(({ entry }) => entry.id.startsWith(needle));
        if (matches.length === 1 && matches[0]) {
          targetIndex = matches[0].idx;
        } else if (matches.length > 1) {
          return {
            ok: false,
            checkpoint: null,
            restoredFiles: [],
            output: `ID checkpoint ambiguo "${needle}". Usa /checkpoints per vedere gli ID completi.`,
          };
        }
      }
    }

    const target = index[targetIndex];
    if (!target) {
      return {
        ok: false,
        checkpoint: null,
        restoredFiles: [],
        output: `Checkpoint "${id ?? ''}" non trovato. Usa /checkpoints per la lista.`,
      };
    }

    const turnDir = path.join(this.checkpointsDir, target.id);
    const restoredFiles: string[] = [];

    try {
      // Pre-validate all paths and load all backups before mutating workspace files
      const restorePlan: Array<{
        filePath: string;
        absTarget: string;
        content: string;
      }> = [];
      for (const fileEntry of target.files) {
        if (isGitPath(fileEntry.filePath)) continue;
        const absTarget = await resolveInsideCwd(this.cwd, fileEntry.filePath);
        const absBackup = await resolveSafeRealPath(turnDir, fileEntry.backupFile);
        const content = await readFile(absBackup, 'utf8');
        restorePlan.push({ filePath: fileEntry.filePath, absTarget, content });
      }

      for (const item of restorePlan) {
        await mkdir(path.dirname(item.absTarget), { recursive: true });
        await writeFile(item.absTarget, item.content, 'utf8');
        restoredFiles.push(item.filePath);
      }

      const remaining = index.filter((entry) => entry.id !== target.id);
      await this.writeIndex(remaining);
      await rm(turnDir, { recursive: true, force: true });

      return {
        ok: true,
        checkpoint: target,
        restoredFiles,
        output: `Ripristinato checkpoint ${target.id} (${restoredFiles.length} file): ${restoredFiles.join(', ')}`,
      };
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        checkpoint: target,
        restoredFiles,
        output: `Errore durante il ripristino del checkpoint ${target.id}: ${message}`,
      };
    }
  }

  private async readIndex(): Promise<CheckpointMeta[]> {
    try {
      const raw = await readFile(this.indexPath, 'utf8');
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return parsed.filter(
          (entry): entry is CheckpointMeta =>
            Boolean(entry) &&
            typeof entry === 'object' &&
            typeof (entry as CheckpointMeta).id === 'string' &&
            Array.isArray((entry as CheckpointMeta).files),
        );
      }
    } catch {
      // Missing or unreadable index.
    }
    return [];
  }

  private async writeIndex(index: CheckpointMeta[]): Promise<void> {
    await mkdir(this.checkpointsDir, { recursive: true });
    await writeFile(
      this.indexPath,
      `${JSON.stringify(index, null, 2)}\n`,
      'utf8',
    );
  }
}

import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { EngineEventBus } from '../engine/events.js';
import { defaultRepoAnalyzer } from '../engine/repo-analyzer.js';
import { resolveSafePath } from './tools.js';

export type CheckpointEntryKind = 'modified' | 'created' | 'deleted' | 'renamed';

export interface CheckpointFileEntry {
  filePath: string;
  kind?: CheckpointEntryKind;
  backupFile?: string;
  renamedTo?: string;
  afterSha256?: string | null;
  afterMissing?: boolean;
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
  conflicts?: string[];
  errors?: string[];
  output: string;
}

function sha256Buffer(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

async function readFileBufferIfExists(absPath: string): Promise<Buffer | null> {
  try {
    await lstat(absPath);
    return await readFile(absPath);
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') return null;
    throw err;
  }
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

function resolveInsideCwd(cwd: string, targetPath: string): string {
  const root = path.resolve(cwd);
  const resolved = path.resolve(root, targetPath);
  const relative = path.relative(root, resolved);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error(`Percorso checkpoint non valido: ${targetPath}`);
  }
  return resolved;
}

export class CheckpointManager {
  public readonly cwd: string;
  public readonly checkpointsDir: string;
  private readonly indexPath: string;
  private activeTurn: ActiveTurnState | null = null;
  private events?: EngineEventBus;

  constructor(cwd: string) {
    this.cwd = path.resolve(cwd);
    this.checkpointsDir = path.join(this.cwd, '.trikly', 'checkpoints');
    this.indexPath = path.join(this.checkpointsDir, 'index.json');
  }

  public setEventBus(events?: EngineEventBus): EngineEventBus | undefined {
    const previous = this.events;
    this.events = events;
    return previous;
  }

  public getActiveTurnId(): string | null {
    return this.activeTurn?.id ?? null;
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

  public beginTransaction(): number {
    if (!this.activeTurn) {
      this.beginTurn('transazione patch');
    }
    return this.activeTurn!.files.length;
  }

  public async rollbackTransaction(mark: number): Promise<void> {
    const turn = this.activeTurn;
    if (!turn) return;
    if (mark < 0 || mark >= turn.files.length) return;

    const removed = turn.files.splice(mark);
    const turnDir = path.join(this.checkpointsDir, turn.id);
    for (const entry of removed) {
      turn.capturedPaths.delete(entry.filePath);
      if (entry.backupFile) {
        await rm(path.join(turnDir, entry.backupFile), { force: true }).catch(() => {});
      }
    }

    const index = await this.readIndex();
    if (turn.files.length === 0) {
      const remaining = index.filter((entry) => entry.id !== turn.id);
      await this.writeIndex(remaining);
      await rm(turnDir, { recursive: true, force: true }).catch(() => {});
      turn.persisted = false;
      return;
    }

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
    const existingIdx = index.findIndex((entry) => entry.id === meta.id);
    if (existingIdx >= 0) {
      index[existingIdx] = meta;
      await this.writeIndex(index);
    }
  }

  public async captureBeforeEdit(
    filePath: string,
    originalContent: string | Buffer,
    diff?: string,
  ): Promise<string | null> {
    return this.recordEntry('modified', filePath, { originalContent, diff });
  }

  public async captureBeforeCreate(
    filePath: string,
    diff?: string,
  ): Promise<string | null> {
    return this.recordEntry('created', filePath, { diff });
  }

  public async captureBeforeDelete(
    filePath: string,
    originalContent: string | Buffer,
    diff?: string,
  ): Promise<string | null> {
    return this.recordEntry('deleted', filePath, { originalContent, diff });
  }

  public async captureBeforeRename(
    fromPath: string,
    toPath: string,
    originalFromContent: string | Buffer,
    diff?: string,
  ): Promise<string | null> {
    const normalizedTo = toPath.split(path.sep).join('/');
    if (isGitPath(normalizedTo) || normalizedTo.startsWith('.trikly/')) {
      return null;
    }

    const id = await this.recordEntry('renamed', fromPath, {
      originalContent: originalFromContent,
      renamedTo: normalizedTo,
      diff,
    });
    // Also mark destination as created so subsequent edits to destination in the
    // same turn still get removed cleanly on /undo.
    await this.recordEntry('created', normalizedTo, {});
    return id;
  }

  public async recordAfterWrite(
    filePath: string,
    state: { sha256?: string | null; missing?: boolean },
  ): Promise<void> {
    const turn = this.activeTurn;
    if (!turn) return;
    const normalized = filePath.split(path.sep).join('/');
    const entry = turn.files.find((f) => f.filePath === normalized);
    if (!entry) return;

    if (state.sha256 !== undefined) {
      entry.afterSha256 = state.sha256;
    }
    if (state.missing !== undefined) {
      entry.afterMissing = state.missing;
    }

    const turnDir = path.join(this.checkpointsDir, turn.id);
    const meta: CheckpointMeta = {
      id: turn.id,
      label: turn.label,
      createdAt: turn.createdAt,
      files: turn.files,
    };
    await mkdir(turnDir, { recursive: true });
    await writeFile(
      path.join(turnDir, 'meta.json'),
      `${JSON.stringify(meta, null, 2)}\n`,
      'utf8',
    );
    const index = await this.readIndex();
    const existingIdx = index.findIndex((item) => item.id === meta.id);
    if (existingIdx >= 0) {
      index[existingIdx] = meta;
    } else {
      index.push(meta);
    }
    await this.writeIndex(
      index.length > MAX_CHECKPOINTS ? index.slice(-MAX_CHECKPOINTS) : index,
    );
  }

  private async recordEntry(
    kind: CheckpointEntryKind,
    filePath: string,
    opts: {
      originalContent?: string | Buffer;
      renamedTo?: string;
      diff?: string;
    },
  ): Promise<string | null> {
    const normalized = filePath.split(path.sep).join('/');
    if (isGitPath(normalized) || normalized.startsWith('.trikly/')) {
      return null;
    }

    if (!this.activeTurn) {
      this.beginTurn(`${kind} ${normalized}`);
    }
    const turn = this.activeTurn;
    if (!turn) return null;

    // Preserve the very first pre-turn snapshot for this file so /undo restores exact pre-turn state.
    if (turn.capturedPaths.has(normalized)) {
      return turn.id;
    }

    const turnDir = path.join(this.checkpointsDir, turn.id);
    await mkdir(turnDir, { recursive: true });

    let backupFile: string | undefined;
    if (kind !== 'created' && opts.originalContent !== undefined) {
      backupFile = `${turn.files.length}.bak`;
      const rawBuf = Buffer.isBuffer(opts.originalContent)
        ? opts.originalContent
        : Buffer.from(opts.originalContent, 'utf8');
      await writeFile(path.join(turnDir, backupFile), rawBuf, { mode: 0o600 });
    }

    turn.capturedPaths.add(normalized);
    turn.files.push({
      filePath: normalized,
      kind,
      backupFile,
      renamedTo: opts.renamedTo,
      diff: opts.diff,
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
    this.events?.emit('checkpoint:created', {
      checkpointId: turn.id,
      fileCount: turn.files.length,
    });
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
    const conflicts: string[] = [];
    const errors: string[] = [];
    const conflictedPaths = new Set<string>();
    const reversed = [...target.files].reverse();

    for (const fileEntry of reversed) {
      if (isGitPath(fileEntry.filePath)) continue;
      const kind: CheckpointEntryKind = fileEntry.kind ?? 'modified';

      try {
        const absTarget = resolveSafePath(this.cwd, fileEntry.filePath);

        if (kind === 'created') {
          const currentBuf = await readFileBufferIfExists(absTarget);
          if (
            currentBuf !== null &&
            typeof fileEntry.afterSha256 === 'string' &&
            sha256Buffer(currentBuf) !== fileEntry.afterSha256
          ) {
            conflictedPaths.add(fileEntry.filePath);
            conflicts.push(
              `${fileEntry.filePath}: file creato da Trikly ma modificato esternamente dopo il turno (non eliminato).`,
            );
            continue;
          }
          await rm(absTarget, { force: true });
          restoredFiles.push(fileEntry.filePath);
          continue;
        }

        if (kind === 'modified' && typeof fileEntry.afterSha256 === 'string') {
          const currentBuf = await readFileBufferIfExists(absTarget);
          if (currentBuf === null) {
            conflictedPaths.add(fileEntry.filePath);
            conflicts.push(
              `${fileEntry.filePath}: file rimosso esternamente dopo il turno (non ripristinato).`,
            );
            continue;
          }
          if (sha256Buffer(currentBuf) !== fileEntry.afterSha256) {
            conflictedPaths.add(fileEntry.filePath);
            conflicts.push(
              `${fileEntry.filePath}: file modificato esternamente dopo il turno (non sovrascritto).`,
            );
            continue;
          }
        }

        if (kind === 'deleted' && fileEntry.afterMissing === true) {
          const currentBuf = await readFileBufferIfExists(absTarget);
          if (currentBuf !== null) {
            conflictedPaths.add(fileEntry.filePath);
            conflicts.push(
              `${fileEntry.filePath}: file ricreato esternamente dopo l'eliminazione (non sovrascritto).`,
            );
            continue;
          }
        }

        if (kind === 'renamed') {
          if (fileEntry.renamedTo && conflictedPaths.has(fileEntry.renamedTo)) {
            conflictedPaths.add(fileEntry.filePath);
            conflicts.push(
              `${fileEntry.filePath}: destinazione ${fileEntry.renamedTo} in conflitto (rinomina non annullata).`,
            );
            continue;
          }
          if (fileEntry.afterMissing === true) {
            const currentSourceBuf = await readFileBufferIfExists(absTarget);
            if (currentSourceBuf !== null) {
              conflictedPaths.add(fileEntry.filePath);
              conflicts.push(
                `${fileEntry.filePath}: percorso sorgente ricreato esternamente dopo la rinomina (non sovrascritto).`,
              );
              continue;
            }
          }
          if (fileEntry.renamedTo && !isGitPath(fileEntry.renamedTo)) {
            const absRenamedTo = resolveSafePath(this.cwd, fileEntry.renamedTo);
            await rm(absRenamedTo, { force: true });
          }
        }

        if (!fileEntry.backupFile) {
          errors.push(`${fileEntry.filePath}: file di backup mancante nel checkpoint.`);
          continue;
        }
        const backupPath = resolveInsideCwd(turnDir, fileEntry.backupFile);
        const rawBackup = await readFile(backupPath);
        await mkdir(path.dirname(absTarget), { recursive: true });
        await writeFile(absTarget, rawBackup);
        restoredFiles.push(fileEntry.filePath);
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        errors.push(`${fileEntry.filePath}: ${message}`);
      }
    }

    if (conflicts.length > 0 || errors.length > 0) {
      if (conflicts.length > 0) {
        this.events?.emit('checkpoint:conflict', {
          checkpointId: target.id,
          conflicts,
        });
      }
      if (errors.length > 0) {
        this.events?.emit('checkpoint:failed', {
          checkpointId: target.id,
          errors,
        });
      }
      return {
        ok: false,
        checkpoint: target,
        restoredFiles,
        conflicts: conflicts.length > 0 ? conflicts : undefined,
        errors: errors.length > 0 ? errors : undefined,
        output: [
          `Ripristino interrotto/parziale del checkpoint ${target.id} (backup conservati).`,
          restoredFiles.length > 0
            ? `Ripristinati (${restoredFiles.length}): ${restoredFiles.join(', ')}`
            : 'Nessun file ripristinato.',
          conflicts.length > 0
            ? `Conflitti (${conflicts.length}): ${conflicts.join(' | ')}`
            : '',
          errors.length > 0
            ? `Errori (${errors.length}): ${errors.join(' | ')}`
            : '',
        ]
          .filter(Boolean)
          .join('\n'),
      };
    }

    const remaining = index.filter((entry) => entry.id !== target.id);
    await this.writeIndex(remaining);
    await rm(turnDir, { recursive: true, force: true });

    this.events?.emit('checkpoint:restored', {
      checkpointId: target.id,
      restoredFiles,
    });
    defaultRepoAnalyzer.invalidate(this.cwd, 'checkpoint_restored', this.events);
    return {
      ok: true,
      checkpoint: target,
      restoredFiles,
      output: `Ripristinato checkpoint ${target.id} (${restoredFiles.length} file): ${restoredFiles.join(', ')}`,
    };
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

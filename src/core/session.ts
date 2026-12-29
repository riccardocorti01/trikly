import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { redactSecrets } from './secrets.js';
import type {
  ProviderId,
  ProviderSelection,
  SessionAction,
  SessionData,
  SessionMessage,
  UndoSnapshot,
} from './types.js';

const MAX_MESSAGES = 200;
const MAX_ACTIONS = 200;

export interface SavedSessionSummary {
  id: string;
  updatedAt: string;
  messageCount: number;
  preview: string;
}

function makeSessionId(): string {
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
  ].join('');
  return `${stamp}-${Math.random().toString(36).slice(2, 5)}`;
}

function createDefaultSession(cwd: string): SessionData {
  const now = new Date().toISOString();
  return {
    version: 1,
    sessionId: makeSessionId(),
    cwd,
    selectedProvider: 'auto',
    createdAt: now,
    updatedAt: now,
    messages: [],
    actions: [],
    lastUndo: null,
    activePlan: null,
    touchedFiles: [],
    activeSkills: [],
    pinnedFiles: [],
  };
}

function isValidProviderSelection(value: unknown): value is ProviderSelection {
  return (
    value === 'auto' ||
    value === 'agy' ||
    value === 'claude' ||
    value === 'codex'
  );
}

export class SessionManager {
  public readonly cwd: string;
  public readonly sessionDir: string;
  public readonly sessionsDir: string;
  public readonly sessionPath: string;
  private data: SessionData;

  constructor(cwd: string) {
    this.cwd = path.resolve(cwd);
    this.sessionDir = path.join(this.cwd, '.trikly');
    this.sessionsDir = path.join(this.sessionDir, 'sessions');
    this.sessionPath = path.join(this.sessionDir, 'session.json');
    this.data = createDefaultSession(this.cwd);
  }

  public async load(): Promise<SessionData> {
    try {
      const raw = await readFile(this.sessionPath, 'utf8');
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        const record = parsed as Partial<SessionData>;
        this.data = {
          version: 1,
          sessionId:
            typeof record.sessionId === 'string' && record.sessionId.trim()
              ? record.sessionId.trim()
              : makeSessionId(),
          cwd: this.cwd,
          selectedProvider: isValidProviderSelection(record.selectedProvider)
            ? record.selectedProvider
            : 'auto',
          createdAt:
            typeof record.createdAt === 'string'
              ? record.createdAt
              : new Date().toISOString(),
          updatedAt:
            typeof record.updatedAt === 'string'
              ? record.updatedAt
              : new Date().toISOString(),
          messages: Array.isArray(record.messages) ? record.messages : [],
          actions: Array.isArray(record.actions) ? record.actions : [],
          lastUndo:
            record.lastUndo && typeof record.lastUndo === 'object'
              ? record.lastUndo
              : null,
          activePlan:
            typeof record.activePlan === 'string' ? record.activePlan : null,
          touchedFiles: Array.isArray(record.touchedFiles)
            ? record.touchedFiles.filter((f): f is string => typeof f === 'string')
            : [],
          activeSkills: Array.isArray(record.activeSkills)
            ? record.activeSkills.filter((s): s is string => typeof s === 'string')
            : [],
          pinnedFiles: Array.isArray(record.pinnedFiles)
            ? record.pinnedFiles.filter((p): p is string => typeof p === 'string')
            : [],
        };
      }
    } catch {
      // Missing or invalid session file: start fresh cleanly.
      this.data = createDefaultSession(this.cwd);
    }

    return this.data;
  }

  public async save(): Promise<void> {
    this.data.updatedAt = new Date().toISOString();
    if (!this.data.sessionId) {
      this.data.sessionId = makeSessionId();
    }
    await mkdir(this.sessionDir, { recursive: true });
    const payload = `${JSON.stringify(this.data, null, 2)}\n`;
    await writeFile(this.sessionPath, payload, 'utf8');

    if (this.data.messages.length > 0) {
      await mkdir(this.sessionsDir, { recursive: true });
      await writeFile(
        path.join(this.sessionsDir, `${this.data.sessionId}.json`),
        payload,
        'utf8',
      );
    }
  }

  public getData(): SessionData {
    return this.data;
  }

  public getSelectedProvider(): ProviderSelection {
    return this.data.selectedProvider;
  }

  public setSelectedProvider(selection: ProviderSelection): void {
    this.data.selectedProvider = selection;
    this.data.updatedAt = new Date().toISOString();
  }

  public addMessage(
    role: SessionMessage['role'],
    content: string,
    provider?: ProviderId,
  ): void {
    const entry: SessionMessage = {
      role,
      content: redactSecrets(content),
      timestamp: new Date().toISOString(),
    };
    if (provider) {
      entry.provider = provider;
    }
    this.data.messages.push(entry);
    if (this.data.messages.length > MAX_MESSAGES) {
      this.data.messages = this.data.messages.slice(-MAX_MESSAGES);
    }
    this.data.updatedAt = entry.timestamp;
  }

  public getRecentMessages(limit = 10): SessionMessage[] {
    return this.data.messages.slice(-limit);
  }

  public addAction(
    type: SessionAction['type'],
    name: string,
    summary: string,
    ok: boolean,
  ): void {
    const entry: SessionAction = {
      type,
      name,
      summary: redactSecrets(summary),
      ok,
      timestamp: new Date().toISOString(),
    };
    this.data.actions.push(entry);
    if (this.data.actions.length > MAX_ACTIONS) {
      this.data.actions = this.data.actions.slice(-MAX_ACTIONS);
    }
    this.data.updatedAt = entry.timestamp;
  }

  public setLastUndo(snapshot: UndoSnapshot | null): void {
    this.data.lastUndo = snapshot;
    this.data.updatedAt = new Date().toISOString();
  }

  public getLastUndo(): UndoSnapshot | null {
    return this.data.lastUndo;
  }

  public clearHistory(): void {
    this.data.messages = [];
    this.data.actions = [];
    this.data.updatedAt = new Date().toISOString();
  }

  public setActivePlan(plan: string | null): void {
    this.data.activePlan = plan;
    this.data.updatedAt = new Date().toISOString();
  }

  public getActivePlan(): string | null {
    return this.data.activePlan;
  }

  public recordTouchedFile(filePath: string): void {
    const normalized = filePath.trim();
    if (!normalized) return;
    if (!this.data.touchedFiles.includes(normalized)) {
      this.data.touchedFiles.push(normalized);
      if (this.data.touchedFiles.length > 50) {
        this.data.touchedFiles = this.data.touchedFiles.slice(-50);
      }
      this.data.updatedAt = new Date().toISOString();
    }
  }

  public getTouchedFiles(): string[] {
    return [...this.data.touchedFiles];
  }

  public setActiveSkills(skills: string[]): void {
    this.data.activeSkills = Array.from(new Set(skills));
    this.data.updatedAt = new Date().toISOString();
  }

  public getActiveSkills(): string[] {
    return [...this.data.activeSkills];
  }

  public addPinnedFiles(paths: string[]): void {
    let changed = false;
    for (const raw of paths) {
      const normalized = raw.trim();
      if (normalized && !this.data.pinnedFiles.includes(normalized)) {
        this.data.pinnedFiles.push(normalized);
        changed = true;
      }
    }
    if (this.data.pinnedFiles.length > 30) {
      this.data.pinnedFiles = this.data.pinnedFiles.slice(-30);
    }
    if (changed) {
      this.data.updatedAt = new Date().toISOString();
    }
  }

  public getPinnedFiles(): string[] {
    return [...this.data.pinnedFiles];
  }

  public clearPinnedFiles(): void {
    this.data.pinnedFiles = [];
    this.data.updatedAt = new Date().toISOString();
  }

  public replaceMessagesWithSummary(summary: string): void {
    const now = new Date().toISOString();
    this.data.messages = [
      {
        role: 'assistant',
        content: `[COMPACTED_CONTEXT]\n${summary.trim()}`,
        timestamp: now,
      },
    ];
    this.data.updatedAt = now;
  }

  public async startFreshSession(): Promise<void> {
    if (this.data.messages.length > 0) {
      await this.save();
    }
    const preservedProvider = this.data.selectedProvider;
    const preservedSkills = [...this.data.activeSkills];
    this.data = createDefaultSession(this.cwd);
    this.data.selectedProvider = preservedProvider;
    this.data.activeSkills = preservedSkills;
    await this.save();
  }

  public async listSavedSessions(limit = 10): Promise<SavedSessionSummary[]> {
    try {
      const files = await readdir(this.sessionsDir);
      const summaries: SavedSessionSummary[] = [];
      for (const file of files) {
        if (!file.endsWith('.json')) continue;
        try {
          const raw = await readFile(path.join(this.sessionsDir, file), 'utf8');
          const parsed: unknown = JSON.parse(raw);
          if (!parsed || typeof parsed !== 'object') continue;
          const obj = parsed as Partial<SessionData>;
          const messages = Array.isArray(obj.messages) ? obj.messages : [];
          const firstUser =
            messages.find((m) => m.role === 'user')?.content ??
            messages[0]?.content ??
            '';
          const preview = firstUser.replace(/\s+/g, ' ').trim().slice(0, 60);
          summaries.push({
            id:
              typeof obj.sessionId === 'string' && obj.sessionId.trim()
                ? obj.sessionId
                : file.replace(/\.json$/, ''),
            updatedAt:
              typeof obj.updatedAt === 'string' ? obj.updatedAt : '',
            messageCount: messages.length,
            preview: preview || '(vuota)',
          });
        } catch {
          // Ignore malformed session archive.
        }
      }
      return summaries
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        .slice(0, limit);
    } catch {
      return [];
    }
  }

  public async resumeSession(
    id: string,
  ): Promise<{ ok: boolean; sessionId?: string; messageCount: number; output: string }> {
    const needle = id.trim();
    if (!needle) {
      return { ok: false, messageCount: 0, output: 'Specifica un ID sessione.' };
    }
    const list = await this.listSavedSessions(50);
    let match = list.find((s) => s.id === needle);
    if (!match) {
      const prefix = list.filter((s) => s.id.startsWith(needle));
      if (prefix.length === 1) {
        match = prefix[0];
      } else if (prefix.length > 1) {
        return {
          ok: false,
          messageCount: 0,
          output: `ID sessione ambiguo "${needle}". Usa /resume per vedere gli ID completi.`,
        };
      }
    }
    if (!match) {
      return {
        ok: false,
        messageCount: 0,
        output: `Sessione "${needle}" non trovata in .trikly/sessions/.`,
      };
    }

    try {
      const raw = await readFile(
        path.join(this.sessionsDir, `${match.id}.json`),
        'utf8',
      );
      const parsed = JSON.parse(raw) as Partial<SessionData>;
      this.data = {
        ...createDefaultSession(this.cwd),
        ...parsed,
        version: 1,
        cwd: this.cwd,
        sessionId: match.id,
        selectedProvider: isValidProviderSelection(parsed.selectedProvider)
          ? parsed.selectedProvider
          : this.data.selectedProvider,
        messages: Array.isArray(parsed.messages) ? parsed.messages : [],
        actions: Array.isArray(parsed.actions) ? parsed.actions : [],
        touchedFiles: Array.isArray(parsed.touchedFiles) ? parsed.touchedFiles : [],
        activeSkills: Array.isArray(parsed.activeSkills) ? parsed.activeSkills : [],
        pinnedFiles: Array.isArray(parsed.pinnedFiles) ? parsed.pinnedFiles : [],
      };
      await this.save();
      return {
        ok: true,
        sessionId: match.id,
        messageCount: this.data.messages.length,
        output: `Sessione ${match.id} ricaricata (${this.data.messages.length} messaggi).`,
      };
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        messageCount: 0,
        output: `Errore nel caricamento sessione ${match.id}: ${message}`,
      };
    }
  }

  public buildHandoffSummary(maxTurns = 8): string {
    const sections: string[] = [
      `Contesto handoff sessione (cwd: ${this.cwd})`,
    ];

    if (this.data.activePlan) {
      const planSnippet =
        this.data.activePlan.length > 1800
          ? `${this.data.activePlan.slice(0, 1800)}\n… (piano troncato)`
          : this.data.activePlan;
      sections.push(`Piano attivo:\n${planSnippet}`);
    }

    if (this.data.touchedFiles.length > 0) {
      sections.push(`File toccati:\n- ${this.data.touchedFiles.join('\n- ')}`);
    }

    if (this.data.activeSkills.length > 0) {
      sections.push(`Skill attive: ${this.data.activeSkills.join(', ')}`);
    }

    const recent = this.getRecentMessages(maxTurns);
    if (recent.length > 0) {
      const formatted = recent
        .map((m) => {
          const text =
            m.content.length > 450
              ? `${m.content.slice(0, 450)}…`
              : m.content;
          const label = m.provider ? `${m.role}:${m.provider}` : m.role;
          return `[${label.toUpperCase()}] ${text}`;
        })
        .join('\n');
      sections.push(`Ultimi turni:\n${formatted}`);
    }

    return sections.join('\n\n');
  }
}

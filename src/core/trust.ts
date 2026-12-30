import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export interface TrustedWorkspaceEntry {
  path: string;
  trustedAt: string;
  allowHooks: boolean;
  hooksSha256?: string | null;
  settingsSha256?: string | null;
}

export interface WorkspaceTrustStatus {
  trusted: boolean;
  reason?: 'untrusted' | 'hooks_changed' | 'settings_changed';
  entry?: TrustedWorkspaceEntry;
}

interface TrustStore {
  version: 1;
  workspaces: TrustedWorkspaceEntry[];
}

export function getTrustStorePath(): string {
  const override = process.env.TRIKLY_TRUST_FILE?.trim();
  if (override) {
    return path.resolve(override);
  }
  return path.join(os.homedir(), '.trikly', 'trusted-workspaces.json');
}

export function normalizeWorkspacePath(cwd: string): string {
  const resolved = path.resolve(cwd);
  try {
    return realpathSync.native(resolved);
  } catch {
    try {
      return realpathSync(resolved);
    } catch {
      return resolved;
    }
  }
}

async function readTrustStore(): Promise<TrustStore> {
  const storePath = getTrustStorePath();
  try {
    const raw = await readFile(storePath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      const obj = parsed as Partial<TrustStore>;
      if (Array.isArray(obj.workspaces)) {
        const valid = obj.workspaces.filter(
          (entry): entry is TrustedWorkspaceEntry =>
            Boolean(entry) &&
            typeof entry === 'object' &&
            typeof (entry as TrustedWorkspaceEntry).path === 'string' &&
            typeof (entry as TrustedWorkspaceEntry).allowHooks === 'boolean',
        );
        return { version: 1, workspaces: valid };
      }
    }
  } catch {
    // Missing or invalid trust store: default to empty (all workspaces untrusted).
  }
  return { version: 1, workspaces: [] };
}

async function writeTrustStore(store: TrustStore): Promise<void> {
  const storePath = getTrustStorePath();
  await mkdir(path.dirname(storePath), { recursive: true });
  await writeFile(storePath, `${JSON.stringify(store, null, 2)}\n`, 'utf8');
}

export async function computeHooksHash(cwd: string): Promise<string | null> {
  const hooksPath = path.join(normalizeWorkspacePath(cwd), '.trikly', 'hooks.json');
  try {
    const raw = await readFile(hooksPath, 'utf8');
    return createHash('sha256').update(raw, 'utf8').digest('hex');
  } catch {
    return null;
  }
}

export async function computeSettingsHash(cwd: string): Promise<string | null> {
  const settingsPath = path.join(normalizeWorkspacePath(cwd), '.trikly', 'settings.json');
  try {
    const raw = await readFile(settingsPath, 'utf8');
    return createHash('sha256').update(raw, 'utf8').digest('hex');
  } catch {
    return null;
  }
}

export async function getWorkspaceTrustStatus(
  cwd: string,
): Promise<WorkspaceTrustStatus> {
  const target = normalizeWorkspacePath(cwd);
  const store = await readTrustStore();
  const entry = store.workspaces.find(
    (item) => item.path === target && item.allowHooks === true,
  );
  if (!entry) {
    return { trusted: false, reason: 'untrusted' };
  }

  const currentHooksHash = await computeHooksHash(target);
  if (currentHooksHash !== null && entry.hooksSha256 !== currentHooksHash) {
    return { trusted: false, reason: 'hooks_changed', entry };
  }

  const currentSettingsHash = await computeSettingsHash(target);
  if (currentSettingsHash !== null && entry.settingsSha256 !== currentSettingsHash) {
    return { trusted: false, reason: 'settings_changed', entry };
  }

  return { trusted: true, entry };
}

export async function isWorkspaceTrusted(cwd: string): Promise<boolean> {
  return (await getWorkspaceTrustStatus(cwd)).trusted;
}

export async function trustWorkspace(
  cwd: string,
): Promise<TrustedWorkspaceEntry> {
  const target = normalizeWorkspacePath(cwd);
  const store = await readTrustStore();
  const hooksSha256 = await computeHooksHash(target);
  const settingsSha256 = await computeSettingsHash(target);
  const entry: TrustedWorkspaceEntry = {
    path: target,
    trustedAt: new Date().toISOString(),
    allowHooks: true,
    hooksSha256,
    settingsSha256,
  };

  const idx = store.workspaces.findIndex((item) => item.path === target);
  if (idx >= 0) {
    store.workspaces[idx] = entry;
  } else {
    store.workspaces.push(entry);
  }
  await writeTrustStore(store);
  return entry;
}

export async function revokeWorkspaceTrust(cwd: string): Promise<boolean> {
  const target = normalizeWorkspacePath(cwd);
  const store = await readTrustStore();
  const before = store.workspaces.length;
  store.workspaces = store.workspaces.filter((item) => item.path !== target);
  if (store.workspaces.length === before) {
    return false;
  }
  await writeTrustStore(store);
  return true;
}

export async function listTrustedWorkspaces(): Promise<TrustedWorkspaceEntry[]> {
  const store = await readTrustStore();
  return [...store.workspaces];
}

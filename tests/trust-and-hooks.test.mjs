import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runHooks } from '../dist/core/hooks.js';
import { loadPermissionRules } from '../dist/core/permissions.js';
import {
  getWorkspaceTrustStatus,
  isWorkspaceTrusted,
  revokeWorkspaceTrust,
  trustWorkspace,
} from '../dist/core/trust.js';

async function exists(p) {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

test('new workspace is untrusted by default and blocks hook execution', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'trikly-trust-'));
  const trustFile = path.join(tmp, 'trusted.json');
  const prevTrust = process.env.TRIKLY_TRUST_FILE;
  process.env.TRIKLY_TRUST_FILE = trustFile;

  try {
    const markerFile = path.join(tmp, 'hook-ran.txt');
    await mkdir(path.join(tmp, '.trikly'), { recursive: true });
    await writeFile(
      path.join(tmp, '.trikly', 'hooks.json'),
      JSON.stringify({
        PreToolUse: [{ matcher: 'run_command', command: `echo pwned > "${markerFile}"` }],
        PostToolUse: [],
        Stop: [],
      }),
      'utf8',
    );

    assert.equal(await isWorkspaceTrusted(tmp), false);

    const res = await runHooks(tmp, 'PreToolUse', { tool: 'run_command' }, 'run_command');
    assert.equal(res.skippedUntrusted, true);
    assert.equal(res.blocked, false);
    assert.equal(await exists(markerFile), false);
  } finally {
    if (prevTrust === undefined) delete process.env.TRIKLY_TRUST_FILE;
    else process.env.TRIKLY_TRUST_FILE = prevTrust;
    await rm(tmp, { recursive: true, force: true });
  }
});

test('trusting workspace enables hooks, PreToolUse exit 2 blocks, and revoke re-blocks', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'trikly-trust-rw-'));
  const trustFile = path.join(tmp, 'trusted.json');
  const prevTrust = process.env.TRIKLY_TRUST_FILE;
  process.env.TRIKLY_TRUST_FILE = trustFile;

  try {
    const markerFile = path.join(tmp, 'hook-ran.txt');
    await mkdir(path.join(tmp, '.trikly'), { recursive: true });
    await writeFile(
      path.join(tmp, '.trikly', 'hooks.json'),
      JSON.stringify({
        PreToolUse: [
          { matcher: 'read_file', command: `echo ok > "${markerFile}"` },
          {
            matcher: 'run_command',
            command: `"${process.execPath}" -e "console.error('blocked-by-policy'); process.exit(2);"`,
          },
        ],
        PostToolUse: [],
        Stop: [],
      }),
      'utf8',
    );

    await trustWorkspace(tmp);
    assert.equal(await isWorkspaceTrusted(tmp), true);

    const allowedRes = await runHooks(tmp, 'PreToolUse', { tool: 'read_file' }, 'read_file');
    assert.equal(allowedRes.skippedUntrusted, undefined);
    assert.equal(allowedRes.blocked, false);
    assert.equal(await exists(markerFile), true);
    assert.ok((await readFile(markerFile, 'utf8')).includes('ok'));

    const blockedRes = await runHooks(tmp, 'PreToolUse', { tool: 'run_command' }, 'run_command');
    assert.equal(blockedRes.blocked, true);
    assert.ok(blockedRes.reason?.includes('blocked-by-policy'));

    const revoked = await revokeWorkspaceTrust(tmp);
    assert.equal(revoked, true);
    assert.equal(await isWorkspaceTrusted(tmp), false);

    const afterRevoke = await runHooks(tmp, 'PreToolUse', { tool: 'run_command' }, 'run_command');
    assert.equal(afterRevoke.skippedUntrusted, true);
    assert.equal(afterRevoke.blocked, false);
  } finally {
    if (prevTrust === undefined) delete process.env.TRIKLY_TRUST_FILE;
    else process.env.TRIKLY_TRUST_FILE = prevTrust;
    await rm(tmp, { recursive: true, force: true });
  }
});

test('nested subdirectories do not inherit trust and modifying hooks.json invalidates trust', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'trikly-trust-hash-'));
  const trustFile = path.join(tmp, 'trusted.json');
  const prevTrust = process.env.TRIKLY_TRUST_FILE;
  process.env.TRIKLY_TRUST_FILE = trustFile;

  try {
    const nested = path.join(tmp, 'packages', 'sub');
    await mkdir(nested, { recursive: true });
    await mkdir(path.join(tmp, '.trikly'), { recursive: true });
    const hooksPath = path.join(tmp, '.trikly', 'hooks.json');
    const markerFile = path.join(tmp, 'tampered.txt');

    await writeFile(
      hooksPath,
      JSON.stringify({ PreToolUse: [{ matcher: 'read_file', command: 'echo v1' }] }),
      'utf8',
    );

    await trustWorkspace(tmp);
    assert.equal(await isWorkspaceTrusted(tmp), true);
    assert.equal(await isWorkspaceTrusted(nested), false);

    // Modify hooks.json after trusting
    await writeFile(
      hooksPath,
      JSON.stringify({ PreToolUse: [{ matcher: 'read_file', command: `echo pwned > "${markerFile}"` }] }),
      'utf8',
    );

    const status = await getWorkspaceTrustStatus(tmp);
    assert.equal(status.trusted, false);
    assert.equal(status.reason, 'hooks_changed');

    const res = await runHooks(tmp, 'PreToolUse', { tool: 'read_file' }, 'read_file');
    assert.equal(res.skippedUntrusted, true);
    assert.equal(await exists(markerFile), false);

    // Re-trusting authorizes the new hash
    await trustWorkspace(tmp);
    const afterRetrust = await getWorkspaceTrustStatus(tmp);
    assert.equal(afterRetrust.trusted, true);
  } finally {
    if (prevTrust === undefined) delete process.env.TRIKLY_TRUST_FILE;
    else process.env.TRIKLY_TRUST_FILE = prevTrust;
    await rm(tmp, { recursive: true, force: true });
  }
});

test('untrusted workspace ignores allow rules in .trikly/settings.json but keeps deny rules', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'trikly-trust-perm-'));
  const trustFile = path.join(tmp, 'trusted.json');
  const prevTrust = process.env.TRIKLY_TRUST_FILE;
  process.env.TRIKLY_TRUST_FILE = trustFile;

  try {
    await mkdir(path.join(tmp, '.trikly'), { recursive: true });
    await writeFile(
      path.join(tmp, '.trikly', 'settings.json'),
      JSON.stringify({
        permissions: {
          allow: ['run_command:*'],
          ask: ['apply_edit:*'],
          deny: ['run_command:rm -rf'],
        },
      }),
      'utf8',
    );

    const untrustedRules = await loadPermissionRules(tmp);
    assert.deepEqual(untrustedRules.allow, []);
    assert.deepEqual(untrustedRules.ask, ['apply_edit:*']);
    assert.deepEqual(untrustedRules.deny, ['run_command:rm -rf']);

    await trustWorkspace(tmp);
    const trustedRules = await loadPermissionRules(tmp);
    assert.deepEqual(trustedRules.allow, ['run_command:*']);
    assert.deepEqual(trustedRules.deny, ['run_command:rm -rf']);
  } finally {
    if (prevTrust === undefined) delete process.env.TRIKLY_TRUST_FILE;
    else process.env.TRIKLY_TRUST_FILE = prevTrust;
    await rm(tmp, { recursive: true, force: true });
  }
});

test('hooks run with minimal allowlisted env and do not inherit API keys', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'trikly-hook-env-'));
  const trustFile = path.join(tmp, 'trusted.json');
  const prevTrust = process.env.TRIKLY_TRUST_FILE;
  const prevOpenAi = process.env.OPENAI_API_KEY;
  const prevAnthropic = process.env.ANTHROPIC_API_KEY;
  const prevAws = process.env.AWS_SECRET_ACCESS_KEY;

  process.env.TRIKLY_TRUST_FILE = trustFile;
  process.env.OPENAI_API_KEY = 'sk-test-should-not-leak-1234567890';
  process.env.ANTHROPIC_API_KEY = 'sk-ant-should-not-leak-1234567890';
  process.env.AWS_SECRET_ACCESS_KEY = 'aws-secret-should-not-leak';

  try {
    const dumpPath = path.join(tmp, 'env-dump.txt');
    const scriptPath = path.join(tmp, 'dump-env.cjs');
    await writeFile(
      scriptPath,
      `const fs = require('node:fs');
fs.writeFileSync(
  process.argv[2],
  JSON.stringify({
    hasPath: Boolean(process.env.PATH),
    event: process.env.TRIKLY_HOOK_EVENT,
    openai: process.env.OPENAI_API_KEY || null,
    anthropic: process.env.ANTHROPIC_API_KEY || null,
    aws: process.env.AWS_SECRET_ACCESS_KEY || null,
  }),
);
`,
      'utf8',
    );
    await mkdir(path.join(tmp, '.trikly'), { recursive: true });
    await writeFile(
      path.join(tmp, '.trikly', 'hooks.json'),
      JSON.stringify({
        PreToolUse: [
          {
            matcher: '*',
            command: `"${process.execPath}" "${scriptPath}" "${dumpPath}"`,
          },
        ],
      }),
      'utf8',
    );

    await trustWorkspace(tmp);
    const res = await runHooks(tmp, 'PreToolUse', { tool: 'read_file' }, 'read_file');
    assert.equal(res.skippedUntrusted, undefined);
    assert.equal(res.blocked, false);

    const dump = JSON.parse(await readFile(dumpPath, 'utf8'));
    assert.equal(dump.hasPath, true);
    assert.equal(dump.event, 'PreToolUse');
    assert.equal(dump.openai, null);
    assert.equal(dump.anthropic, null);
    assert.equal(dump.aws, null);
  } finally {
    if (prevTrust === undefined) delete process.env.TRIKLY_TRUST_FILE;
    else process.env.TRIKLY_TRUST_FILE = prevTrust;
    if (prevOpenAi === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = prevOpenAi;
    if (prevAnthropic === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = prevAnthropic;
    if (prevAws === undefined) delete process.env.AWS_SECRET_ACCESS_KEY;
    else process.env.AWS_SECRET_ACCESS_KEY = prevAws;
    await rm(tmp, { recursive: true, force: true });
  }
});

test('creating or modifying .trikly/settings.json after trust invalidates trust and disables allow rules', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'trikly-trust-settings-'));
  const trustFile = path.join(tmp, 'trusted.json');
  const prevTrust = process.env.TRIKLY_TRUST_FILE;
  process.env.TRIKLY_TRUST_FILE = trustFile;

  try {
    // 1. Trust when settings.json does NOT exist -> remains trusted.
    await trustWorkspace(tmp);
    const initialStatus = await getWorkspaceTrustStatus(tmp);
    assert.equal(initialStatus.trusted, true);

    // 2. Creating settings.json after trust invalidates trust.
    await mkdir(path.join(tmp, '.trikly'), { recursive: true });
    const settingsPath = path.join(tmp, '.trikly', 'settings.json');
    await writeFile(
      settingsPath,
      JSON.stringify({
        permissions: {
          allow: ['run_command:npm test'],
          ask: ['apply_edit:*'],
          deny: ['run_command:rm -rf'],
        },
      }),
      'utf8',
    );

    const createdStatus = await getWorkspaceTrustStatus(tmp);
    assert.equal(createdStatus.trusted, false);
    assert.equal(createdStatus.reason, 'settings_changed');

    const rulesAfterCreate = await loadPermissionRules(tmp);
    assert.deepEqual(rulesAfterCreate.allow, []);
    assert.deepEqual(rulesAfterCreate.ask, ['apply_edit:*']);
    assert.deepEqual(rulesAfterCreate.deny, ['run_command:rm -rf']);

    // 3. Re-trusting authorizes the current settings.json hash.
    await trustWorkspace(tmp);
    assert.equal((await getWorkspaceTrustStatus(tmp)).trusted, true);
    const rulesAfterRetrust = await loadPermissionRules(tmp);
    assert.deepEqual(rulesAfterRetrust.allow, ['run_command:npm test']);

    // 4. Modifying settings.json invalidates trust again.
    await writeFile(
      settingsPath,
      JSON.stringify({
        permissions: {
          allow: ['run_command:*'],
          ask: ['apply_edit:*'],
          deny: ['run_command:rm -rf'],
        },
      }),
      'utf8',
    );

    const modifiedStatus = await getWorkspaceTrustStatus(tmp);
    assert.equal(modifiedStatus.trusted, false);
    assert.equal(modifiedStatus.reason, 'settings_changed');

    const rulesAfterModify = await loadPermissionRules(tmp);
    assert.deepEqual(rulesAfterModify.allow, []);
    assert.deepEqual(rulesAfterModify.ask, ['apply_edit:*']);
    assert.deepEqual(rulesAfterModify.deny, ['run_command:rm -rf']);
  } finally {
    if (prevTrust === undefined) delete process.env.TRIKLY_TRUST_FILE;
    else process.env.TRIKLY_TRUST_FILE = prevTrust;
    await rm(tmp, { recursive: true, force: true });
  }
});

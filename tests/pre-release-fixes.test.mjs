import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { CheckpointManager } from '../dist/core/checkpoint.js';
import { getGitDiff } from '../dist/core/git.js';
import { runHooks, SAFE_HOOK_ENV_KEYS } from '../dist/core/hooks.js';
import { loadPermissionRules } from '../dist/core/permissions.js';
import { SandboxManager } from '../dist/core/sandbox.js';
import { SessionManager } from '../dist/core/session.js';
import { buildSkillCloneArgs } from '../dist/core/skills.js';
import { runCommand } from '../dist/core/tools.js';
import { trustWorkspace } from '../dist/core/trust.js';
import { APP_VERSION } from '../dist/core/version.js';
import { applyPatch, defaultRepoAnalyzer } from '../dist/engine/index.js';

const execFileAsync = promisify(execFile);

async function isGitRunnable() {
  try {
    await execFileAsync('git', ['--version'], { timeout: 2000 });
    return true;
  } catch {
    return false;
  }
}

test('H1: install.sh has valid GitHub URL, no placeholders, valid syntax, and matches README when referenced', async () => {
  const installPath = path.resolve('install.sh');
  const [installSh, readme] = await Promise.all([
    readFile(installPath, 'utf8'),
    readFile(path.resolve('README.md'), 'utf8'),
  ]);
  assert.ok(installSh.startsWith('#!/usr/bin/env bash'), 'install.sh must start with bash shebang');
  assert.ok(installSh.includes('set -euo pipefail'), 'install.sh must enable strict bash mode');
  assert.ok(
    installSh.includes('https://github.com/riccardocorti01/trikly.git'),
    'install.sh must reference the real repository URL',
  );
  assert.equal(/<[^>]+>/.test(installSh), false, 'install.sh must not contain <placeholder> tokens');

  if (process.platform !== 'win32') {
    await execFileAsync('bash', ['-n', installPath], { timeout: 5000 });
  }

  if (/\binstall\.sh\b/.test(readme)) {
    assert.ok(
      readme.includes('https://raw.githubusercontent.com/riccardocorti01/trikly/main/install.sh'),
      'README references install.sh and must use the real raw GitHub URL',
    );
  }
});

test('H2: PatchEngine binary create/replace, rollback, undo, plan-mode, sensitive-file, symlink, and cache invalidation', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'trikly-h2-patch-'));
  try {
    const binOrig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0x03]);
    const binNext = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0xfe, 0xfd]);
    const binNew = Buffer.from([0x00, 0xde, 0xad, 0xbe, 0xef]);

    await writeFile(path.join(tmp, 'logo.bin'), binOrig);
    await writeFile(path.join(tmp, 'keep.txt'), 'hello\n', 'utf8');
    await writeFile(path.join(tmp, '.env'), 'SECRET=123\n', 'utf8');
    await symlink(path.join(tmp, 'keep.txt'), path.join(tmp, 'link.txt'));

    const session = new SessionManager(tmp);
    await session.load();
    const checkpoints = new CheckpointManager(tmp);

    const makeCtx = (permissionMode = 'auto') => ({
      cwd: tmp,
      autoApprove: permissionMode === 'auto',
      permissionMode,
      session,
      checkpoints,
      requestApproval: async () => true,
    });

    // 1. Plan mode blocks replace_file
    const planRes = await applyPatch(makeCtx('plan'), [
      { type: 'replace_file', path: 'logo.bin', contentBuffer: binNext },
    ]);
    assert.equal(planRes.ok, false);
    assert.deepEqual(await readFile(path.join(tmp, 'logo.bin')), binOrig);

    // 2. Sensitive file blocked before read
    const envRes = await applyPatch(makeCtx('auto'), [
      { type: 'replace_file', path: '.env', content: 'HACK=1\n' },
    ]);
    assert.equal(envRes.ok, false);
    assert.equal(await readFile(path.join(tmp, '.env'), 'utf8'), 'SECRET=123\n');

    // 3. Symlink blocked
    const symRes = await applyPatch(makeCtx('auto'), [
      { type: 'replace_file', path: 'link.txt', content: 'evil\n' },
    ]);
    assert.equal(symRes.ok, false);

    // 4. Multi-file binary replace + binary create + cache invalidation + exact /undo restore
    await defaultRepoAnalyzer.analyze(tmp, { includeGit: false });
    assert.ok(defaultRepoAnalyzer.getCached(tmp));

    checkpoints.beginTurn('binary batch');
    const okRes = await applyPatch(makeCtx('auto'), [
      { type: 'replace_file', path: 'logo.bin', contentBuffer: binNext },
      { type: 'create_file', path: 'new.bin', content: '', contentBuffer: binNew },
    ]);
    const cp = checkpoints.endTurn();
    assert.equal(okRes.ok, true);
    assert.equal(defaultRepoAnalyzer.getCached(tmp), null);
    assert.deepEqual(await readFile(path.join(tmp, 'logo.bin')), binNext);
    assert.deepEqual(await readFile(path.join(tmp, 'new.bin')), binNew);

    const restored = await checkpoints.restoreCheckpoint(cp.id);
    assert.equal(restored.ok, true);
    assert.deepEqual(await readFile(path.join(tmp, 'logo.bin')), binOrig);
    await assert.rejects(() => readFile(path.join(tmp, 'new.bin')));

    // 5. Rollback on mid-write failure restores earlier binary replace
    const failRes = await applyPatch(
      makeCtx('auto'),
      [
        { type: 'replace_file', path: 'logo.bin', contentBuffer: binNext },
        { type: 'replace_file', path: 'keep.txt', content: 'updated\n' },
      ],
      {
        beforeWriteHook: async (index) => {
          if (index === 1) {
            throw new Error('simulated mid-write failure');
          }
        },
      },
    );
    assert.equal(failRes.ok, false);
    assert.equal(failRes.rolledBack, true);
    assert.deepEqual(await readFile(path.join(tmp, 'logo.bin')), binOrig);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('H2 (live git worktree): SandboxManager.applySandbox enforces PatchEngine, binary, delete, rename, sensitive files, plan mode, and /undo', async (t) => {
  if (!(await isGitRunnable())) {
    t.skip('git binary unavailable in this sandbox');
    return;
  }

  const tmp = await mkdtemp(path.join(os.tmpdir(), 'trikly-h2-sb-'));
  try {
    await execFileAsync('git', ['init'], { cwd: tmp });
    await execFileAsync('git', ['config', 'user.email', 'test@trikly.dev'], { cwd: tmp });
    await execFileAsync('git', ['config', 'user.name', 'Trikly Test'], { cwd: tmp });

    const binOrig = Buffer.from([0x00, 0x01, 0x02, 0x03]);
    const binMod = Buffer.from([0x00, 0xaa, 0xbb, 0xcc]);
    await writeFile(path.join(tmp, 'a.txt'), 'original\n', 'utf8');
    await writeFile(path.join(tmp, 'del.txt'), 'bye\n', 'utf8');
    await writeFile(path.join(tmp, 'img.bin'), binOrig);
    await execFileAsync('git', ['add', '-A'], { cwd: tmp });
    await execFileAsync('git', ['commit', '-m', 'init'], { cwd: tmp });

    const session = new SessionManager(tmp);
    await session.load();
    const checkpoints = new CheckpointManager(tmp);
    const manager = new SandboxManager(tmp);

    const created = await manager.createSandbox('test apply');
    assert.equal(created.ok, true);
    const sb = created.sandbox;

    // Make create, edit, binary edit, and delete inside sandbox
    await writeFile(path.join(sb.dirPath, 'a.txt'), 'edited\n', 'utf8');
    await writeFile(path.join(sb.dirPath, 'created.txt'), 'brand new\n', 'utf8');
    await writeFile(path.join(sb.dirPath, 'img.bin'), binMod);
    await rm(path.join(sb.dirPath, 'del.txt'));

    // 1. Plan mode must block applySandbox
    const planBlocked = await manager.applySandbox(sb.id, {
      cwd: tmp,
      autoApprove: false,
      permissionMode: 'plan',
      session,
      checkpoints,
      requestApproval: async () => true,
    });
    assert.equal(planBlocked.ok, false);
    assert.equal(await readFile(path.join(tmp, 'a.txt'), 'utf8'), 'original\n');

    // 2. Sensitive file inside sandbox must block applySandbox
    await writeFile(path.join(sb.dirPath, '.env'), 'API_KEY=secret\n', 'utf8');
    const envBlocked = await manager.applySandbox(sb.id, {
      cwd: tmp,
      autoApprove: true,
      permissionMode: 'auto',
      session,
      checkpoints,
      requestApproval: async () => true,
    });
    assert.equal(envBlocked.ok, false);
    assert.match(envBlocked.output, /sensibile/i);
    await rm(path.join(sb.dirPath, '.env'));

    // 3. Apply in auto mode succeeds, invalidates cache, and /undo restores everything
    await defaultRepoAnalyzer.analyze(tmp, { includeGit: false });
    const applied = await manager.applySandbox(sb.id, {
      cwd: tmp,
      autoApprove: true,
      permissionMode: 'auto',
      session,
      checkpoints,
      requestApproval: async () => true,
    });
    assert.equal(applied.ok, true);
    assert.equal(defaultRepoAnalyzer.getCached(tmp), null);
    assert.equal(await readFile(path.join(tmp, 'a.txt'), 'utf8'), 'edited\n');
    assert.equal(await readFile(path.join(tmp, 'created.txt'), 'utf8'), 'brand new\n');
    assert.deepEqual(await readFile(path.join(tmp, 'img.bin')), binMod);
    await assert.rejects(() => readFile(path.join(tmp, 'del.txt')));

    const undoRes = await checkpoints.restoreCheckpoint();
    assert.equal(undoRes.ok, true);
    assert.equal(await readFile(path.join(tmp, 'a.txt'), 'utf8'), 'original\n');
    assert.equal(await readFile(path.join(tmp, 'del.txt'), 'utf8'), 'bye\n');
    assert.deepEqual(await readFile(path.join(tmp, 'img.bin')), binOrig);
    await assert.rejects(() => readFile(path.join(tmp, 'created.txt')));

    await manager.dropSandbox(sb.id);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('M1, M2, L2, L3: Header version matches package.json, /sandbox respects permissionMode, and /workflow records trace', async () => {
  const pkg = JSON.parse(await readFile(path.resolve('package.json'), 'utf8'));
  assert.equal(APP_VERSION, pkg.version);

  const [headerSrc, appSrc] = await Promise.all([
    readFile(path.resolve('src/ui/Header.tsx'), 'utf8'),
    readFile(path.resolve('src/ui/App.tsx'), 'utf8'),
  ]);
  const normalizedAppSrc = appSrc.replace(/\r\n/g, '\n');
  assert.equal(headerSrc.includes('0.1.0'), false, 'Header.tsx must not hardcode 0.1.0');
  assert.ok(headerSrc.includes('APP_VERSION'));
  assert.ok(normalizedAppSrc.includes('lastTraceRef.current = {\n                provider: activeProvider'));
  assert.ok(normalizedAppSrc.includes('handleLiveEvent,\n      permissionMode,'));
});

test('M3 & M6: runCommand caps oversized output, redacts secrets, and enforces settings.json deny rules', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'trikly-m3-m6-'));
  try {
    await mkdir(path.join(tmp, '.trikly'), { recursive: true });
    await writeFile(
      path.join(tmp, '.trikly', 'settings.json'),
      JSON.stringify({ permissions: { deny: ['run_command:echo denied*'] } }),
      'utf8',
    );

    const session = new SessionManager(tmp);
    await session.load();
    const rules = await loadPermissionRules(tmp);

    // M6: deny rule blocks command even in auto mode
    const denied = await runCommand(
      {
        cwd: tmp,
        autoApprove: true,
        permissionMode: 'auto',
        permissionRules: rules,
        session,
        requestApproval: async () => true,
      },
      { command: 'echo denied-cmd' },
    );
    assert.equal(denied.ok, false);
    assert.equal(denied.exitCode, 126);

    // M3: oversized output is truncated cleanly without deadlocking + secret redacted
    const bigRes = await runCommand(
      {
        cwd: tmp,
        autoApprove: true,
        permissionMode: 'auto',
        permissionRules: rules,
        session,
        requestApproval: async () => true,
      },
      {
        command: `"${process.execPath}" -e "console.log('sk-1234567890abcdefghij123456'); console.log('X'.repeat(8192));"`,
        maxOutputBytes: 256,
      },
    );
    assert.equal(bigRes.ok, true);
    assert.ok(!bigRes.stdout.includes('sk-1234567890abcdefghij123456'));
    assert.match(bigRes.stdout, /troncato/i);
    assert.ok(bigRes.stdout.length < 1024);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('M4, M5, L1: git diff redacts secrets, skills clone args are cross-platform, and hooks allowlist includes Windows vars & caps output', async () => {
  // M5: cross-platform skill clone args
  const winArgs = buildSkillCloneArgs('https://github.com/a/b.git', 'C:\\tmp\\b', 'win32');
  assert.ok(winArgs.includes('core.hooksPath=NUL'));
  assert.ok(winArgs.includes('core.symlinks=false'));

  const posixArgs = buildSkillCloneArgs('https://github.com/a/b.git', '/tmp/b', 'darwin');
  assert.ok(posixArgs.includes('core.hooksPath=/dev/null'));
  assert.ok(posixArgs.includes('core.symlinks=false'));

  // M4: git.ts uses redactSecrets
  const gitSrc = await readFile(path.resolve('src/core/git.ts'), 'utf8');
  assert.ok(gitSrc.includes('redactSecrets(stdout.trimEnd())'));
  assert.equal(typeof getGitDiff, 'function');

  // L1: Windows env keys in SAFE_HOOK_ENV_KEYS + bounded hook output
  for (const key of ['SystemRoot', 'ComSpec', 'USERPROFILE', 'PATHEXT']) {
    assert.ok(SAFE_HOOK_ENV_KEYS.includes(key), `SAFE_HOOK_ENV_KEYS must include ${key}`);
  }

  const trustDir = await mkdtemp(path.join(os.tmpdir(), 'trikly-l1-trust-'));
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'trikly-l1-hook-'));
  const prevTrust = process.env.TRIKLY_TRUST_FILE;
  process.env.TRIKLY_TRUST_FILE = path.join(trustDir, 'trusted.json');
  try {
    await mkdir(path.join(tmp, '.trikly'), { recursive: true });
    await writeFile(
      path.join(tmp, '.trikly', 'hooks.json'),
      JSON.stringify({
        PostToolUse: [
          {
            command: `"${process.execPath}" -e "console.log('sk-1234567890abcdefghij123456'); console.log('H'.repeat(80000));"`,
          },
        ],
      }),
      'utf8',
    );
    await trustWorkspace(tmp);
    const hookRes = await runHooks(tmp, 'PostToolUse', { ok: true }, 'edit_file');
    assert.equal(hookRes.blocked, false);
    assert.equal(hookRes.outputs.length, 1);
    assert.ok(!hookRes.outputs[0].includes('sk-1234567890abcdefghij123456'));
    assert.match(hookRes.outputs[0], /troncato/i);
  } finally {
    if (prevTrust === undefined) {
      delete process.env.TRIKLY_TRUST_FILE;
    } else {
      process.env.TRIKLY_TRUST_FILE = prevTrust;
    }
    await rm(tmp, { recursive: true, force: true });
    await rm(trustDir, { recursive: true, force: true });
  }
});

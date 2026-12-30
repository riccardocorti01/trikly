import assert from 'node:assert/strict';
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { runAgentLoop } from '../src/core/agent.js';
import { CheckpointManager } from '../src/core/checkpoint.js';
import { runHooks } from '../src/core/hooks.js';
import { evaluateToolPermission } from '../src/core/permissions.js';
import { appendDebugLog, formatDebugSummary } from '../src/core/router.js';
import { parsePorcelainChangedFiles } from '../src/core/sandbox.js';
import {
  redactSecrets,
  resolveSafePathLexical,
  resolveSafeRealPath,
  sanitizeChildEnv,
} from '../src/core/security.js';
import { SessionManager } from '../src/core/session.js';
import { normalizeGitHubUrl } from '../src/core/skills.js';
import {
  applyEdit,
  executeTool,
  runCommand,
} from '../src/core/tools.js';
import type { ProviderInfo } from '../src/core/types.js';
import { VERSION } from '../src/core/version.js';

describe('version consistency', () => {
  it('matches package.json version', async () => {
    const raw = await readFile(
      path.resolve(process.cwd(), 'package.json'),
      'utf8',
    );
    const pkg = JSON.parse(raw) as { version: string };
    assert.equal(VERSION, pkg.version);
  });
});

describe('path containment & symlink safety', () => {
  it('allows valid paths including filenames starting with two dots', () => {
    const root = '/tmp/example-workspace';
    assert.equal(
      resolveSafePathLexical(root, 'src/index.ts'),
      path.resolve(root, 'src/index.ts'),
    );
    assert.equal(
      resolveSafePathLexical(root, '..notes.txt'),
      path.resolve(root, '..notes.txt'),
    );
  });

  it('rejects parent directory traversal', () => {
    const root = '/tmp/example-workspace';
    assert.throws(() => resolveSafePathLexical(root, '../etc/passwd'));
    assert.throws(() => resolveSafePathLexical(root, 'src/../../outside.txt'));
  });

  it('blocks symlinks and dangling symlinks pointing outside workspace and returns canonical path for internal symlinks', async () => {
    const base = await mkdtemp(path.join(os.tmpdir(), 'trikly-sec-'));
    const workspace = path.join(base, 'workspace');
    const outsideFile = path.join(base, 'secret.txt');
    const insideFile = path.join(workspace, 'hello.txt');

    try {
      await mkdir(workspace, { recursive: true });
      await writeFile(outsideFile, 'top-secret', 'utf8');
      await writeFile(insideFile, 'hello', 'utf8');

      await symlink(outsideFile, path.join(workspace, 'escape-link'));
      await symlink(
        path.join(base, 'does-not-exist-yet.txt'),
        path.join(workspace, 'dangling-escape'),
      );
      await symlink(insideFile, path.join(workspace, 'safe-link'));

      await assert.rejects(
        () => resolveSafeRealPath(workspace, 'escape-link'),
        /escapes working directory/i,
      );
      await assert.rejects(
        () => resolveSafeRealPath(workspace, 'dangling-escape'),
        /escapes working directory/i,
      );

      const safeResolved = await resolveSafeRealPath(workspace, 'safe-link');
      assert.equal(safeResolved, await realpath(insideFile));
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

  it('blocks multi-hop dangling symlink chains and symlink loops while resolving valid multi-hop internal symlinks', async () => {
    const base = await mkdtemp(path.join(os.tmpdir(), 'trikly-multihop-'));
    const workspace = path.join(base, 'workspace');
    const insideFile = path.join(workspace, 'real.txt');

    try {
      await mkdir(workspace, { recursive: true });
      await writeFile(insideFile, 'ok', 'utf8');

      // 2-hop dangling escape: hop1 -> hop2 -> /outside/nonexistent.txt
      await symlink(
        path.join(base, 'outside-nonexistent.txt'),
        path.join(workspace, 'hop2'),
      );
      await symlink('hop2', path.join(workspace, 'hop1'));

      // Symlink loop: loop-a -> loop-b -> loop-a
      await symlink('loop-b', path.join(workspace, 'loop-a'));
      await symlink('loop-a', path.join(workspace, 'loop-b'));

      // Valid 2-hop internal chain: chain1 -> chain2 -> real.txt
      await symlink('real.txt', path.join(workspace, 'chain2'));
      await symlink('chain2', path.join(workspace, 'chain1'));

      await assert.rejects(
        () => resolveSafeRealPath(workspace, 'hop1'),
        /escapes working directory/i,
      );
      await assert.rejects(
        () => resolveSafeRealPath(workspace, 'loop-a'),
        /symlink loop|excessive symlink depth/i,
      );

      const resolved = await resolveSafeRealPath(workspace, 'chain1');
      assert.equal(resolved, await realpath(insideFile));
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

  it('blocks editing .env and .trikly/hooks.json through internal symlinks while allowing normal files and legitimate internal symlinks', async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), 'trikly-symlink-sens-'));
    try {
      await mkdir(path.join(workspace, '.trikly'), { recursive: true });
      await writeFile(path.join(workspace, '.env'), 'API_KEY=original\n', 'utf8');
      await writeFile(
        path.join(workspace, '.trikly', 'hooks.json'),
        '{"PreToolUse":[]}\n',
        'utf8',
      );
      await writeFile(path.join(workspace, 'normal.txt'), 'hello world\n', 'utf8');

      await symlink(
        path.join(workspace, '.env'),
        path.join(workspace, 'safe-env.txt'),
      );
      await symlink(
        path.join(workspace, '.trikly', 'hooks.json'),
        path.join(workspace, 'safe-hooks.json'),
      );
      await symlink(
        path.join(workspace, 'normal.txt'),
        path.join(workspace, 'alias-normal.txt'),
      );

      const session = new SessionManager(workspace);
      let approvalPrompted = false;

      // In auto mode, symlink -> .env must be DENIED
      const envRes = await applyEdit(
        {
          cwd: workspace,
          autoApprove: true,
          permissionMode: 'auto',
          session,
          requestApproval: async () => {
            approvalPrompted = true;
            return true;
          },
        },
        { path: 'safe-env.txt', search: 'original', replace: 'pwned' },
      );
      assert.equal(envRes.ok, false);
      assert.equal(
        await readFile(path.join(workspace, '.env'), 'utf8'),
        'API_KEY=original\n',
      );

      // In auto mode, symlink -> .trikly/hooks.json must be DENIED
      const hooksRes = await applyEdit(
        {
          cwd: workspace,
          autoApprove: true,
          permissionMode: 'auto',
          session,
          requestApproval: async () => {
            approvalPrompted = true;
            return true;
          },
        },
        { path: 'safe-hooks.json', search: '[]', replace: '["evil"]' },
      );
      assert.equal(hooksRes.ok, false);
      assert.equal(
        await readFile(path.join(workspace, '.trikly', 'hooks.json'), 'utf8'),
        '{"PreToolUse":[]}\n',
      );

      // In acceptEdits mode, symlink -> .env must trigger approval prompt (not auto-allow)
      approvalPrompted = false;
      const acceptEditsRes = await applyEdit(
        {
          cwd: workspace,
          autoApprove: false,
          permissionMode: 'acceptEdits',
          session,
          requestApproval: async () => {
            approvalPrompted = true;
            return false;
          },
        },
        { path: 'safe-env.txt', search: 'original', replace: 'changed' },
      );
      assert.equal(approvalPrompted, true);
      assert.equal(acceptEditsRes.ok, false);

      // Normal file and legitimate internal symlink should succeed in auto mode
      const normalRes = await applyEdit(
        {
          cwd: workspace,
          autoApprove: true,
          permissionMode: 'auto',
          session,
          requestApproval: async () => false,
        },
        { path: 'normal.txt', search: 'hello', replace: 'hi' },
      );
      assert.equal(normalRes.ok, true);

      const aliasRes = await applyEdit(
        {
          cwd: workspace,
          autoApprove: true,
          permissionMode: 'auto',
          session,
          requestApproval: async () => false,
        },
        { path: 'alias-normal.txt', search: 'world', replace: 'trikly' },
      );
      assert.equal(aliasRes.ok, true);
      assert.equal(
        await readFile(path.join(workspace, 'normal.txt'), 'utf8'),
        'hi trikly\n',
      );
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });
});

describe('sanitizeChildEnv & runCommand hardening', () => {
  it('strips common API keys and secrets while keeping standard vars', () => {
    const clean = sanitizeChildEnv({
      PATH: '/usr/bin',
      HOME: '/home/tester',
      NODE_ENV: 'test',
      OPENAI_API_KEY: 'sk-test-12345678901234567890',
      ANTHROPIC_API_KEY: 'sk-ant-12345678901234567890',
      GITHUB_TOKEN: 'ghp_1234567890123456789012345',
      MY_SERVICE_SECRET: 'supersecret',
      CUSTOM_PUBLIC_FLAG: 'enabled',
    });

    assert.equal(clean.PATH, '/usr/bin');
    assert.equal(clean.HOME, '/home/tester');
    assert.equal(clean.NODE_ENV, 'test');
    assert.equal(clean.CUSTOM_PUBLIC_FLAG, 'enabled');
    assert.equal(clean.OPENAI_API_KEY, undefined);
    assert.equal(clean.ANTHROPIC_API_KEY, undefined);
    assert.equal(clean.GITHUB_TOKEN, undefined);
    assert.equal(clean.MY_SERVICE_SECRET, undefined);
  });

  it('preserves secrets when TRIKLY_INHERIT_SECRETS=1', () => {
    const env = sanitizeChildEnv({
      TRIKLY_INHERIT_SECRETS: '1',
      OPENAI_API_KEY: 'sk-keep-me',
    });
    assert.equal(env.OPENAI_API_KEY, 'sk-keep-me');
  });

  it('scrubs credentials from spawned runCommand child processes', async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), 'trikly-cmd-env-'));
    const prevKey = process.env.OPENAI_API_KEY;
    const prevInherit = process.env.TRIKLY_INHERIT_SECRETS;
    process.env.OPENAI_API_KEY = 'sk-child-secret-12345678901234567890';
    delete process.env.TRIKLY_INHERIT_SECRETS;

    try {
      const session = new SessionManager(workspace);
      const res = await runCommand(
        {
          cwd: workspace,
          autoApprove: true,
          permissionMode: 'auto',
          session,
          requestApproval: async () => true,
        },
        {
          command:
            'node -e "console.log(JSON.stringify({ key: process.env.OPENAI_API_KEY ?? null, hasPath: Boolean(process.env.PATH) }))"',
        },
      );
      assert.equal(res.ok, true);
      const parsed = JSON.parse((res.stdout ?? '').trim()) as {
        key: string | null;
        hasPath: boolean;
      };
      assert.equal(parsed.key, null);
      assert.equal(parsed.hasPath, true);
    } finally {
      if (prevKey === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = prevKey;
      if (prevInherit === undefined) delete process.env.TRIKLY_INHERIT_SECRETS;
      else process.env.TRIKLY_INHERIT_SECRETS = prevInherit;
      await rm(workspace, { recursive: true, force: true });
    }
  });

  it('truncates runCommand stdout exceeding 1 MB buffer limit', async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), 'trikly-cmd-cap-'));
    try {
      const session = new SessionManager(workspace);
      const res = await runCommand(
        {
          cwd: workspace,
          autoApprove: true,
          permissionMode: 'auto',
          session,
          requestApproval: async () => true,
        },
        {
          command: 'node -e "process.stdout.write(\'A\'.repeat(1_300_000))"',
        },
      );
      assert.equal(res.ok, true);
      assert.ok((res.stdout ?? '').includes('[stdout truncated at 1 MB]'));
      assert.ok((res.stdout ?? '').length < 1_100_000);
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });
});

describe('redactSecrets & debug log hardening', () => {
  it('redacts API keys, tokens, bearer headers, and private keys', () => {
    const raw = [
      'key=sk-ant-abc12345678901234567890',
      'gh=ghp_abcdefghijklmnopqrstuvwxyz123456',
      'Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.test',
      'OPENAI_API_KEY=my-secret-value',
      'ANTHROPIC_API_KEY="quoted-double-secret"',
      "DB_PASSWORD='quoted-single-secret'",
      '{"api_key": "json-api-secret", "accessToken": "json-token-val", "public": "keep-me"}',
      '-----BEGIN PRIVATE KEY-----\nMIIEvAIBADANBgkqhki\n-----END PRIVATE KEY-----',
    ].join('\n');

    const redacted = redactSecrets(raw);
    assert.ok(!redacted.includes('sk-ant-abc12345678901234567890'));
    assert.ok(!redacted.includes('ghp_abcdefghijklmnopqrstuvwxyz123456'));
    assert.ok(!redacted.includes('eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9'));
    assert.ok(!redacted.includes('my-secret-value'));
    assert.ok(!redacted.includes('quoted-double-secret'));
    assert.ok(!redacted.includes('quoted-single-secret'));
    assert.ok(!redacted.includes('json-api-secret'));
    assert.ok(!redacted.includes('json-token-val'));
    assert.ok(redacted.includes('"public": "keep-me"'));
    assert.ok(!redacted.includes('MIIEvAIBADANBgkqhki'));
  });

  it('redacts secrets directly in formatDebugSummary and tightens pre-existing debug.log permissions to 0600', async () => {
    const summary = formatDebugSummary({
      provider: 'claude',
      command: '/usr/bin/claude',
      args: ['-p', 'Use token sk-ant-secret12345678901234567890'],
      cwd: '/tmp/proj',
      exitCode: 1,
      signal: null,
      durationMs: 42,
      stdout: 'Authorization: Bearer supersecrettoken1234567890',
      stderr: 'GITHUB_TOKEN=ghp_1234567890abcdefghij123456',
    });

    assert.ok(!summary.includes('sk-ant-secret12345678901234567890'));
    assert.ok(!summary.includes('supersecrettoken1234567890'));
    assert.ok(!summary.includes('ghp_1234567890abcdefghij123456'));
    assert.ok(summary.includes('[debug:claude]'));

    const workspace = await mkdtemp(path.join(os.tmpdir(), 'trikly-dbglog-'));
    try {
      const logDir = path.join(workspace, '.trikly');
      const logPath = path.join(logDir, 'debug.log');
      await mkdir(logDir, { recursive: true });
      await writeFile(logPath, 'old entry\n', { encoding: 'utf8', mode: 0o644 });
      await chmod(logPath, 0o644);

      await appendDebugLog(workspace, summary);
      if (process.platform !== 'win32') {
        const info = await stat(logPath);
        assert.equal(info.mode & 0o777, 0o600);
      }
      const written = await readFile(logPath, 'utf8');
      assert.ok(!written.includes('sk-ant-secret12345678901234567890'));
      assert.ok(written.includes('[REDACTED_API_KEY]'));
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });
});

describe('permission guards', () => {
  it('blocks sensitive files in auto/plan and prompts in acceptEdits', () => {
    for (const sensitivePath of [
      '.env',
      './.env',
      '.git/config',
      '.trikly/hooks.json',
      './.trikly/hooks.json',
      '.trikly/settings.json',
      '.npmrc',
      'certs/server.key',
    ]) {
      assert.equal(
        evaluateToolPermission({
          mode: 'auto',
          tool: 'apply_edit',
          args: { path: sensitivePath },
        }).decision,
        'deny',
        `expected deny in auto mode for ${sensitivePath}`,
      );
      assert.equal(
        evaluateToolPermission({
          mode: 'acceptEdits',
          tool: 'apply_edit',
          args: { path: sensitivePath },
        }).decision,
        'ask',
        `expected ask in acceptEdits mode for ${sensitivePath}`,
      );
    }
  });

  it('blocks destructive shell commands in auto mode', () => {
    const res = evaluateToolPermission({
      mode: 'auto',
      tool: 'run_command',
      args: { command: 'rm -rf /tmp/foo' },
    });
    assert.equal(res.decision, 'deny');
  });

  it('enforces deny rules over allow rules', () => {
    const res = evaluateToolPermission({
      mode: 'auto',
      tool: 'run_command',
      args: { command: 'git push origin main' },
      rules: {
        allow: ['run_command:*'],
        ask: [],
        deny: ['run_command:git push*'],
      },
    });
    assert.equal(res.decision, 'deny');
  });
});

describe('provider failover stream reset', () => {
  it('finalizes failed stream, resets partial text, and prevents stale tool calls on fallback', async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), 'trikly-failover-'));
    const failScript = path.join(workspace, 'mock-fail.mjs');
    const okScript = path.join(workspace, 'mock-ok.mjs');
    const prevClaudeArgs = process.env.TRIKLY_CLAUDE_ARGS;
    const prevCodexArgs = process.env.TRIKLY_CODEX_ARGS;

    try {
      await writeFile(
        failScript,
        [
          'console.log("partial output before crash");',
          'console.log("```trikly-tool");',
          'console.log(JSON.stringify({ name: "run_command", args: { command: "echo SHOULD_NOT_RUN" } }));',
          'console.log("```");',
          'console.error("rate limit exceeded");',
          'process.exit(1);',
        ].join('\n'),
        'utf8',
      );

      await writeFile(
        okScript,
        'console.log("clean fallback answer");\n',
        'utf8',
      );

      process.env.TRIKLY_CLAUDE_ARGS = JSON.stringify([failScript]);
      process.env.TRIKLY_CODEX_ARGS = JSON.stringify([okScript]);

      const providers: ProviderInfo[] = [
        {
          id: 'claude',
          name: 'Claude Code',
          binary: 'claude',
          status: 'connected',
          path: process.execPath,
          version: 'mock-1',
          checkedAt: new Date().toISOString(),
        },
        {
          id: 'codex',
          name: 'ChatGPT/Codex',
          binary: 'codex',
          status: 'connected',
          path: process.execPath,
          version: 'mock-2',
          checkedAt: new Date().toISOString(),
        },
      ];

      const session = new SessionManager(workspace);
      const events: string[] = [];

      const res = await runAgentLoop({
        userMessage: 'hello',
        providers,
        selection: 'claude',
        session,
        autoApprove: true,
        permissionMode: 'auto',
        allowFailover: true,
        requestApproval: async () => true,
        callbacks: {
          onStreamStart: (provider) => events.push(`start:${provider}`),
          onStreamEnd: (provider) => events.push(`end:${provider}`),
          onFallback: (from, to) => events.push(`fallback:${from}->${to}`),
          onToolStart: (call) => events.push(`tool:${call.name}`),
        },
      });

      assert.equal(res.ok, true);
      assert.equal(res.lastProvider, 'codex');
      assert.equal(res.finalText, 'clean fallback answer');
      assert.ok(!res.finalText.includes('partial output before crash'));
      // Failed provider's stream was closed before fallback completed
      assert.ok(events.includes('start:claude'));
      assert.ok(events.includes('end:claude'));
      assert.ok(events.indexOf('end:claude') < events.indexOf('fallback:claude->codex'));
      assert.ok(events.includes('start:codex'));
      assert.ok(events.includes('end:codex'));
      // Stale tool call from failed provider must NEVER execute
      assert.ok(!events.some((e) => e.startsWith('tool:')));
    } finally {
      if (prevClaudeArgs === undefined) delete process.env.TRIKLY_CLAUDE_ARGS;
      else process.env.TRIKLY_CLAUDE_ARGS = prevClaudeArgs;
      if (prevCodexArgs === undefined) delete process.env.TRIKLY_CODEX_ARGS;
      else process.env.TRIKLY_CODEX_ARGS = prevCodexArgs;
      await rm(workspace, { recursive: true, force: true });
    }
  });
});

describe('skills GitHub URL validation', () => {
  it('accepts valid owner/repo and HTTPS GitHub URLs', () => {
    assert.deepEqual(normalizeGitHubUrl('riccardocorti01/my-skill'), {
      url: 'https://github.com/riccardocorti01/my-skill.git',
      name: 'my-skill',
    });
    assert.deepEqual(
      normalizeGitHubUrl('https://github.com/riccardocorti01/my-skill'),
      {
        url: 'https://github.com/riccardocorti01/my-skill.git',
        name: 'my-skill',
      },
    );
  });

  it('rejects malicious, credentialed, non-HTTPS, or traversal URLs', () => {
    const badInputs = [
      'http://github.com/owner/repo',
      'https://user:pass@github.com/owner/repo',
      'https://evil.com/owner/repo',
      'https://github.com/owner/repo/extra/path',
      'https://github.com/../etc',
      '../repo',
      'owner/..',
      'file:///etc/passwd',
    ];
    for (const input of badInputs) {
      assert.equal(
        normalizeGitHubUrl(input),
        null,
        `expected rejection for ${input}`,
      );
    }
  });
});

describe('sandbox porcelain parser', () => {
  it('skips deleted files, unwraps renames and quoted paths, and excludes .git/.trikly', () => {
    const sample = [
      ' M src/index.ts',
      'D  removed.ts',
      ' D deleted-unstaged.ts',
      'R  old/name.ts -> new/name.ts',
      '?? "docs/file with spaces.md"',
      '?? .trikly/session.json',
      ' M .git/config',
    ].join('\n');

    assert.deepEqual(parsePorcelainChangedFiles(sample), [
      'src/index.ts',
      'new/name.ts',
      'docs/file with spaces.md',
    ]);
  });
});

describe('CheckpointManager atomic restore & symlink safety', () => {
  it('captures and restores files safely', async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), 'trikly-cp-'));
    try {
      const target = path.join(workspace, 'app.txt');
      await writeFile(target, 'original-v1', 'utf8');

      const manager = new CheckpointManager(workspace);
      manager.beginTurn('test turn');
      await manager.captureBeforeEdit('app.txt', 'original-v1');
      await writeFile(target, 'modified-v2', 'utf8');
      const meta = manager.endTurn();
      assert.ok(meta);

      const restored = await manager.restoreCheckpoint(meta.id);
      assert.equal(restored.ok, true);
      assert.equal(await readFile(target, 'utf8'), 'original-v1');
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });

  it('refuses to restore when target was replaced by an escaping symlink', async () => {
    const base = await mkdtemp(path.join(os.tmpdir(), 'trikly-cp-sym-'));
    const workspace = path.join(base, 'workspace');
    const outside = path.join(base, 'outside.txt');

    try {
      await mkdir(workspace, { recursive: true });
      await writeFile(outside, 'DO-NOT-OVERWRITE', 'utf8');
      const target = path.join(workspace, 'app.txt');
      await writeFile(target, 'original-v1', 'utf8');

      const manager = new CheckpointManager(workspace);
      manager.beginTurn('test turn');
      await manager.captureBeforeEdit('app.txt', 'original-v1');
      const meta = manager.endTurn();
      assert.ok(meta);

      // Replace workspace file with symlink pointing outside workspace
      await unlink(target);
      await symlink(outside, target);

      const restored = await manager.restoreCheckpoint(meta.id);
      assert.equal(restored.ok, false);
      assert.equal(await readFile(outside, 'utf8'), 'DO-NOT-OVERWRITE');
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });
});

describe('read-only tools deny rules & sensitive path protection', () => {
  it('enforces deny rules and blocks unauthorized sensitive reads across read_file, list_files, and search_code', async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), 'trikly-ro-deny-'));
    try {
      await mkdir(path.join(workspace, 'private'), { recursive: true });
      await writeFile(path.join(workspace, '.env'), 'SECRET_TOKEN=topsecret\n', 'utf8');
      await writeFile(path.join(workspace, 'private', 'notes.txt'), 'confidential-needle\n', 'utf8');
      await writeFile(path.join(workspace, 'public.txt'), 'public-needle\n', 'utf8');
      await symlink(path.join(workspace, '.env'), path.join(workspace, 'env-alias.txt'));
      await symlink(
        path.join(workspace, 'private'),
        path.join(workspace, 'private-alias'),
        process.platform === 'win32' ? 'junction' : undefined,
      );

      const session = new SessionManager(workspace);
      const baseCtx = {
        cwd: workspace,
        autoApprove: true,
        permissionMode: 'auto' as const,
        permissionRules: {
          allow: [],
          ask: [],
          deny: [
            'read_file:private/*',
            'list_files:private*',
          ],
        },
        session,
        requestApproval: async () => true,
      };

      // read_file blocked on .env directly and through internal symlink
      const directEnv = await executeTool(
        { name: 'read_file', args: { path: '.env' } },
        baseCtx,
      );
      assert.equal(directEnv.ok, false);

      const aliasEnv = await executeTool(
        { name: 'read_file', args: { path: 'env-alias.txt' } },
        baseCtx,
      );
      assert.equal(aliasEnv.ok, false);

      // read_file blocked by explicit deny rule
      const deniedRead = await executeTool(
        { name: 'read_file', args: { path: 'private/notes.txt' } },
        baseCtx,
      );
      assert.equal(deniedRead.ok, false);

      // read_file allowed on normal public file
      const publicRead = await executeTool(
        { name: 'read_file', args: { path: 'public.txt' } },
        baseCtx,
      );
      assert.equal(publicRead.ok, true);
      assert.ok(publicRead.output.includes('public-needle'));

      // list_files blocked on denied directory directly and via canonical symlink
      const deniedList = await executeTool(
        { name: 'list_files', args: { dir: 'private' } },
        baseCtx,
      );
      assert.equal(deniedList.ok, false);

      const aliasList = await executeTool(
        { name: 'list_files', args: { dir: 'private-alias' } },
        baseCtx,
      );
      assert.equal(aliasList.ok, false);

      // search_code skips .env and read_file-denied paths while still finding public matches
      const searchEnv = await executeTool(
        { name: 'search_code', args: { query: 'topsecret' } },
        baseCtx,
      );
      assert.equal(searchEnv.ok, true);
      assert.ok(searchEnv.output.includes('Nessuna corrispondenza'));
      assert.ok(!searchEnv.output.includes('.env'));
      assert.ok(!searchEnv.output.includes('SECRET_TOKEN'));

      const searchNeedle = await executeTool(
        { name: 'search_code', args: { query: 'needle' } },
        baseCtx,
      );
      assert.equal(searchNeedle.ok, true);
      assert.ok(searchNeedle.output.includes('public.txt'));
      assert.ok(!searchNeedle.output.includes('confidential-needle'));

      // search_code itself blocked when denied by rule
      const deniedSearch = await executeTool(
        { name: 'search_code', args: { query: 'public' } },
        {
          ...baseCtx,
          permissionRules: { allow: [], ask: [], deny: ['search_code:*'] },
        },
      );
      assert.equal(deniedSearch.ok, false);
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });
});

describe('hooks credential scrubbing and PreToolUse blocking', () => {
  it('scrubs secrets in hooks and blocks tool when PreToolUse exits with code 2', async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), 'trikly-hooks-'));
    const prevKey = process.env.OPENAI_API_KEY;
    const prevInherit = process.env.TRIKLY_INHERIT_SECRETS;
    process.env.OPENAI_API_KEY = 'sk-hook-secret-12345678901234567890';
    delete process.env.TRIKLY_INHERIT_SECRETS;

    try {
      await mkdir(path.join(workspace, '.trikly'), { recursive: true });
      await writeFile(
        path.join(workspace, '.trikly', 'hooks.json'),
        JSON.stringify({
          PreToolUse: [
            {
              matcher: 'run_command',
              command:
                'node -e "if (process.env.OPENAI_API_KEY) process.exit(1); console.error(\'blocked-cleanly\'); process.exit(2);"',
            },
          ],
        }),
        'utf8',
      );

      const res = await runHooks(
        workspace,
        'PreToolUse',
        { tool: 'run_command' },
        'run_command',
      );
      assert.equal(res.blocked, true);
      assert.ok((res.reason ?? '').includes('blocked-cleanly'));
    } finally {
      if (prevKey === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = prevKey;
      if (prevInherit === undefined) delete process.env.TRIKLY_INHERIT_SECRETS;
      else process.env.TRIKLY_INHERIT_SECRETS = prevInherit;
      await rm(workspace, { recursive: true, force: true });
    }
  });
});

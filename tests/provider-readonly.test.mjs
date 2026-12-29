import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runAgentLoop } from '../dist/core/agent.js';
import { runArena } from '../dist/core/arena.js';
import { detectProviders } from '../dist/core/detect.js';
import { buildProviderInvocation } from '../dist/core/router.js';
import { SessionManager } from '../dist/core/session.js';
import { isToolAllowedForRole } from '../dist/core/subagents.js';

test('providers receive native read-only flags when enforceReadOnly is enabled', () => {
  const agy = buildProviderInvocation(
    { id: 'agy', name: 'Antigravity', binary: 'agy', status: 'connected', path: '/usr/local/bin/agy', version: '1', checkedAt: '' },
    'plan this',
    { enforceReadOnly: true },
  );
  assert.equal(agy.readOnlyEnforced, true);
  assert.ok(agy.args.includes('--mode') && agy.args.includes('plan'));

  const claude = buildProviderInvocation(
    { id: 'claude', name: 'Claude Code', binary: 'claude', status: 'connected', path: '/usr/local/bin/claude', version: '1', checkedAt: '' },
    'review this',
    { enforceReadOnly: true },
  );
  assert.equal(claude.readOnlyEnforced, true);
  assert.ok(claude.args.includes('--permission-mode') && claude.args.includes('plan'));

  const codex = buildProviderInvocation(
    { id: 'codex', name: 'Codex', binary: 'codex', status: 'connected', path: '/usr/local/bin/codex', version: '1', checkedAt: '' },
    'review this',
    { enforceReadOnly: true },
  );
  assert.equal(codex.readOnlyEnforced, true);
  assert.ok(codex.args.includes('--sandbox') && codex.args.includes('read-only'));
});

test('custom TRIKLY_*_ARGS disables readOnlyEnforced claim', () => {
  const prev = process.env.TRIKLY_AGY_ARGS;
  process.env.TRIKLY_AGY_ARGS = JSON.stringify(['-p', '{{prompt}}']);
  try {
    const inv = buildProviderInvocation(
      { id: 'agy', name: 'Antigravity', binary: 'agy', status: 'connected', path: '/usr/local/bin/agy', version: '1', checkedAt: '' },
      'plan this',
      { enforceReadOnly: true },
    );
    assert.equal(inv.readOnlyEnforced, false);
  } finally {
    if (prev === undefined) delete process.env.TRIKLY_AGY_ARGS;
    else process.env.TRIKLY_AGY_ARGS = prev;
  }
});

test('planner and reviewer subagents enforce read-only tool allowlists', () => {
  assert.equal(isToolAllowedForRole('planner', 'read_file'), true);
  assert.equal(isToolAllowedForRole('planner', 'apply_edit'), false);
  assert.equal(isToolAllowedForRole('planner', 'run_command'), false);
  assert.equal(isToolAllowedForRole('reviewer', 'run_command'), true);
  assert.equal(isToolAllowedForRole('reviewer', 'apply_edit'), false);
  assert.equal(isToolAllowedForRole('coder', 'apply_edit'), true);
});

test('detectProviders returns all 3 providers cleanly without requiring API keys', async () => {
  const providers = await detectProviders();
  assert.equal(providers.length, 3);
  assert.deepEqual(
    providers.map((p) => p.id),
    ['agy', 'claude', 'codex'],
  );
  for (const p of providers) {
    assert.ok(p.status === 'connected' || p.status === 'missing');
  }
});

test('runArena blocks providers with TRIKLY_*_ARGS override when read-only is not guaranteed', async () => {
  const prev = process.env.TRIKLY_CLAUDE_ARGS;
  process.env.TRIKLY_CLAUDE_ARGS = JSON.stringify(['-e', 'console.log("should-not-run")']);
  try {
    const provider = {
      id: 'claude',
      name: 'Claude Code',
      binary: 'node',
      status: 'connected',
      path: process.execPath,
      version: 'test',
      checkedAt: '',
    };

    const resNoCallback = await runArena({
      task: 'compare approach',
      providers: [provider],
      cwd: process.cwd(),
    });
    assert.equal(resNoCallback.entries.length, 1);
    assert.equal(resNoCallback.entries[0].ok, false);
    assert.equal(resNoCallback.entries[0].readOnlyEnforced, false);
    assert.equal(resNoCallback.entries[0].output, '');

    const resDenied = await runArena({
      task: 'compare approach',
      providers: [provider],
      cwd: process.cwd(),
      requestApproval: async () => false,
    });
    assert.equal(resDenied.entries.length, 1);
    assert.equal(resDenied.entries[0].ok, false);
    assert.equal(resDenied.entries[0].readOnlyEnforced, false);
    assert.equal(resDenied.entries[0].output, '');
  } finally {
    if (prev === undefined) delete process.env.TRIKLY_CLAUDE_ARGS;
    else process.env.TRIKLY_CLAUDE_ARGS = prev;
  }
});

test('runArena handles approvals sequentially for multiple unguarded providers', async () => {
  const prevClaude = process.env.TRIKLY_CLAUDE_ARGS;
  const prevCodex = process.env.TRIKLY_CODEX_ARGS;
  process.env.TRIKLY_CLAUDE_ARGS = JSON.stringify(['-e', 'console.log("claude-approved-output")']);
  process.env.TRIKLY_CODEX_ARGS = JSON.stringify(['-e', 'console.log("codex-should-not-run")']);

  try {
    const providers = [
      {
        id: 'claude',
        name: 'Claude Code',
        binary: 'node',
        status: 'connected',
        path: process.execPath,
        version: 'test',
        checkedAt: '',
      },
      {
        id: 'codex',
        name: 'Codex',
        binary: 'node',
        status: 'connected',
        path: process.execPath,
        version: 'test',
        checkedAt: '',
      },
    ];

    let inFlight = 0;
    let maxConcurrent = 0;
    const seen = [];

    const result = await runArena({
      task: 'compare two providers',
      providers,
      cwd: process.cwd(),
      requestApproval: async (approval) => {
        inFlight += 1;
        maxConcurrent = Math.max(maxConcurrent, inFlight);
        seen.push(approval.kind === 'command' ? approval.command : approval.kind);
        await new Promise((r) => setTimeout(r, 20));
        inFlight -= 1;
        // Approve only claude, reject codex.
        return approval.kind === 'command' && approval.command.includes('claude');
      },
    });

    assert.equal(maxConcurrent, 1);
    assert.equal(inFlight, 0);
    assert.equal(seen.length, 2);
    assert.equal(result.entries.length, 2);

    const claudeEntry = result.entries.find((e) => e.provider === 'claude');
    const codexEntry = result.entries.find((e) => e.provider === 'codex');
    assert.ok(claudeEntry && claudeEntry.ok === true);
    assert.equal(claudeEntry.readOnlyEnforced, false);
    assert.ok(claudeEntry.output.includes('claude-approved-output'));

    assert.ok(codexEntry && codexEntry.ok === false);
    assert.equal(codexEntry.readOnlyEnforced, false);
    assert.equal(codexEntry.output, '');

    // Rejecting all unguarded providers settles cleanly without executing any of them.
    const allDenied = await runArena({
      task: 'deny both',
      providers,
      cwd: process.cwd(),
      requestApproval: async () => false,
    });
    assert.equal(allDenied.entries.length, 2);
    assert.ok(allDenied.entries.every((e) => e.ok === false && e.output === ''));
  } finally {
    if (prevClaude === undefined) delete process.env.TRIKLY_CLAUDE_ARGS;
    else process.env.TRIKLY_CLAUDE_ARGS = prevClaude;
    if (prevCodex === undefined) delete process.env.TRIKLY_CODEX_ARGS;
    else process.env.TRIKLY_CODEX_ARGS = prevCodex;
  }
});

test('C1: runAgentLoop enforces trikly-managed read-only mode even for default and coder roles', async () => {
  const prev = process.env.TRIKLY_CLAUDE_ARGS;
  process.env.TRIKLY_CLAUDE_ARGS = JSON.stringify(['-e', 'console.log("must-not-run")']);
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'trikly-c1-'));
  try {
    const session = new SessionManager(tmp);
    await session.load();
    const provider = {
      id: 'claude',
      name: 'Claude Code',
      binary: 'node',
      status: 'connected',
      path: process.execPath,
      version: 'test',
      checkedAt: '',
    };

    for (const role of ['default', 'coder', 'planner', 'reviewer']) {
      let approvalCalled = false;
      const res = await runAgentLoop({
        userMessage: 'edit a file',
        providers: [provider],
        selection: 'claude',
        session,
        autoApprove: true,
        permissionMode: 'auto',
        role,
        allowFailover: false,
        requestApproval: async () => {
          approvalCalled = true;
          return true;
        },
      });
      assert.equal(res.ok, false);
      assert.equal(approvalCalled, false);
      assert.ok(res.error?.includes('trikly-managed'));
    }
  } finally {
    if (prev === undefined) delete process.env.TRIKLY_CLAUDE_ARGS;
    else process.env.TRIKLY_CLAUDE_ARGS = prev;
    await rm(tmp, { recursive: true, force: true });
  }
});

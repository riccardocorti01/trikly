import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runAgentLoop } from '../dist/core/agent.js';
import { CheckpointManager } from '../dist/core/checkpoint.js';
import { SessionManager } from '../dist/core/session.js';
import { applyPatch } from '../dist/engine/patch.js';
import { EngineSession } from '../dist/engine/session.js';

test('PatchEngine and CheckpointManager emit real, secret-free events on EngineEventBus', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'trikly-eng-int-'));
  try {
    const convSession = new SessionManager(tmp);
    await convSession.load();
    const checkpoints = new CheckpointManager(tmp);
    const engineSession = new EngineSession({
      cwd: tmp,
      conversationSession: convSession,
      checkpoints,
    });
    checkpoints.setEventBus(engineSession.events);

    const emitted = [];
    engineSession.events.subscribe((ev) => emitted.push(ev));

    const ctx = {
      cwd: tmp,
      autoApprove: true,
      permissionMode: 'auto',
      session: convSession,
      checkpoints,
      requestApproval: async () => true,
      events: engineSession.events,
    };

    const secretMarker = 'DO_NOT_LEAK_CONTENT_XYZ_987';
    checkpoints.beginTurn('patch integration');
    await writeFile(path.join(tmp, 'edit.ts'), `${secretMarker}\nconst a = 1;\n`, 'utf8');
    await writeFile(path.join(tmp, 'del.ts'), 'remove me\n', 'utf8');
    await writeFile(path.join(tmp, 'old.ts'), 'rename me\n', 'utf8');

    const res = await applyPatch(ctx, [
      { type: 'create_file', path: 'new.ts', content: `${secretMarker}\n` },
      {
        type: 'edit_file',
        path: 'edit.ts',
        hunks: [{ search: 'const a = 1;', replace: 'const a = 2;' }],
      },
      { type: 'delete_file', path: 'del.ts' },
      { type: 'rename_file', from: 'old.ts', to: 'moved.ts' },
    ]);
    assert.equal(res.ok, true);
    const cp = checkpoints.endTurn();
    assert.ok(cp);

    const types = emitted.map((e) => e.type);
    assert.ok(types.includes('file:created'));
    assert.ok(types.includes('file:modified'));
    assert.ok(types.includes('file:deleted'));
    assert.ok(types.includes('file:renamed'));
    assert.ok(types.includes('file:patch_applied'));
    assert.ok(types.includes('checkpoint:created'));

    // Ensure no file content leaked into any event payload.
    const serialized = JSON.stringify(emitted);
    assert.equal(serialized.includes(secretMarker), false);

    // Restore cleanly emits checkpoint:restored.
    const restored = await checkpoints.restoreCheckpoint(cp.id);
    assert.equal(restored.ok, true);
    assert.ok(emitted.some((e) => e.type === 'checkpoint:restored'));

    // Trigger checkpoint:conflict on external modification after turn.
    checkpoints.beginTurn('conflict turn');
    await applyPatch(ctx, [
      {
        type: 'edit_file',
        path: 'edit.ts',
        hunks: [{ search: 'const a = 1;', replace: 'const a = 5;' }],
      },
    ]);
    const cp2 = checkpoints.endTurn();
    await writeFile(path.join(tmp, 'edit.ts'), 'external edit\n', 'utf8');
    const conflictRes = await checkpoints.restoreCheckpoint(cp2.id);
    assert.equal(conflictRes.ok, false);
    assert.ok(emitted.some((e) => e.type === 'checkpoint:conflict'));

    engineSession.dispose();
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('runAgentLoop integrates with EngineSession for failure and cancellation events', async () => {
  const prev = process.env.TRIKLY_CLAUDE_ARGS;
  process.env.TRIKLY_CLAUDE_ARGS = JSON.stringify(['-e', 'console.log("blocked")']);
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'trikly-eng-loop-'));
  try {
    const convSession = new SessionManager(tmp);
    await convSession.load();
    const checkpoints = new CheckpointManager(tmp);

    // 1. Unguarded provider fails in trikly-managed mode and emits agent:started + agent:failed.
    const esFail = new EngineSession({
      cwd: tmp,
      conversationSession: convSession,
      checkpoints,
    });
    const failEvents = [];
    esFail.events.subscribe((ev) => failEvents.push(ev.type));

    const resFail = await runAgentLoop({
      userMessage: 'hello',
      providers: [
        {
          id: 'claude',
          name: 'Claude Code',
          binary: 'node',
          status: 'connected',
          path: process.execPath,
          version: 'test',
          checkedAt: '',
        },
      ],
      selection: 'claude',
      session: convSession,
      autoApprove: true,
      permissionMode: 'auto',
      role: 'coder',
      checkpoints,
      allowFailover: false,
      engineSession: esFail,
      requestApproval: async () => true,
    });
    assert.equal(resFail.ok, false);
    assert.equal(esFail.getState(), 'failed');
    assert.ok(failEvents.includes('session:started'));
    assert.ok(failEvents.includes('agent:started'));
    assert.ok(failEvents.includes('provider:selected'));
    assert.ok(failEvents.includes('agent:failed'));
    assert.ok(failEvents.includes('session:failed'));
    esFail.dispose();

    // 2. Cancelled EngineSession aborts loop cleanly.
    const esCancel = new EngineSession({
      cwd: tmp,
      conversationSession: convSession,
      checkpoints,
    });
    const cancelEvents = [];
    esCancel.events.subscribe((ev) => cancelEvents.push(ev.type));
    esCancel.start('pre-cancelled');
    esCancel.cancel('user aborted');

    const resCancel = await runAgentLoop({
      userMessage: 'hello',
      providers: [],
      selection: 'auto',
      session: convSession,
      autoApprove: true,
      permissionMode: 'auto',
      checkpoints,
      engineSession: esCancel,
      requestApproval: async () => true,
    });
    assert.equal(resCancel.ok, false);
    assert.equal(resCancel.aborted, true);
    assert.equal(esCancel.getState(), 'cancelled');
    assert.ok(cancelEvents.includes('session:cancelled'));
    esCancel.dispose();
  } finally {
    if (prev === undefined) delete process.env.TRIKLY_CLAUDE_ARGS;
    else process.env.TRIKLY_CLAUDE_ARGS = prev;
    await rm(tmp, { recursive: true, force: true });
  }
});

test('src/engine modules have zero React/Ink/UI imports', async () => {
  for (const rel of ['src/engine/events.ts', 'src/engine/session.ts', 'src/engine/patch.ts']) {
    const src = await readFile(path.resolve(rel), 'utf8');
    assert.equal(/from\s+['"]react['"]/.test(src), false, `${rel} imports react`);
    assert.equal(/from\s+['"]ink['"]/.test(src), false, `${rel} imports ink`);
    assert.equal(/from\s+['"]\.\.\/ui\//.test(src), false, `${rel} imports ui`);
  }
});

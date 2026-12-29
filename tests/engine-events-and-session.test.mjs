import assert from 'node:assert/strict';
import test from 'node:test';
import { EngineEventBus } from '../dist/engine/events.js';
import {
  EngineSession,
  InvalidSessionTransitionError,
} from '../dist/engine/session.js';

test('EngineEventBus: registration, emit, payload, ordering, multiple listeners, unsubscribe, once, off, removeAllListeners', () => {
  const bus = new EngineEventBus('session-1');
  const received = [];
  const other = [];

  // Duplicate registration of the same function must be ignored (Set semantics).
  const listenerA = (ev) => received.push(ev);
  const unsubA1 = bus.on('task:progress', listenerA);
  bus.on('task:progress', listenerA);
  assert.equal(bus.listenerCount('task:progress'), 1);

  const unsubB = bus.on('task:progress', (ev) => other.push(ev.payload.message));

  let onceCount = 0;
  bus.once('task:started', () => {
    onceCount += 1;
  });

  const e1 = bus.emit('task:started', { taskId: 't1', label: 'start' });
  const e2 = bus.emit('task:started', { taskId: 't1', label: 'second' });
  const e3 = bus.emit('task:progress', { taskId: 't1', message: 'step 1', percent: 50 });
  const e4 = bus.emit('task:progress', { taskId: 't1', message: 'step 2', percent: 100 });

  assert.equal(onceCount, 1);
  assert.equal(received.length, 2);
  assert.deepEqual(other, ['step 1', 'step 2']);
  assert.equal(received[0].sessionId, 'session-1');
  assert.equal(received[0].payload.message, 'step 1');
  assert.equal(received[1].payload.percent, 100);

  // Monotonic ordering independent of timestamp resolution.
  assert.ok(e1 && e2 && e3 && e4);
  assert.equal(e1.sequence, 1);
  assert.equal(e2.sequence, 2);
  assert.equal(e3.sequence, 3);
  assert.equal(e4.sequence, 4);

  // Unsubscribe is idempotent.
  unsubA1();
  unsubA1();
  bus.emit('task:progress', { taskId: 't1', message: 'step 3' });
  assert.equal(received.length, 2);
  assert.equal(other.length, 3);

  // off removes listener cleanly.
  const listenerC = () => {};
  bus.on('task:completed', listenerC);
  assert.equal(bus.off('task:completed', listenerC), true);
  assert.equal(bus.off('task:completed', listenerC), false);

  // subscribe (wildcard) + removeAllListeners + dispose.
  const wildcard = [];
  bus.subscribe((ev) => wildcard.push(ev.type));
  bus.emit('engine:warning', { source: 'test', message: 'warn' });
  assert.deepEqual(wildcard, ['engine:warning']);

  unsubB();
  bus.removeAllListeners();
  assert.equal(bus.listenerCount(), 0);

  bus.dispose();
  assert.equal(bus.isDisposed(), true);
  assert.equal(bus.emit('engine:warning', { source: 'test', message: 'after' }), null);
  const noopUnsub = bus.on('engine:warning', () => {});
  assert.equal(bus.listenerCount(), 0);
  noopUnsub();
});

test('EngineEventBus: isolates sync and async listener errors without recursion', async () => {
  const diagErrors = [];
  const bus = new EngineEventBus('session-err', {
    onListenerError: (err, ev) => {
      diagErrors.push({ message: err instanceof Error ? err.message : String(err), type: ev.type });
    },
  });

  const emittedErrors = [];
  let goodCalls = 0;

  bus.on('task:started', () => {
    throw new Error('sync boom sk-ant-secret1234567890');
  });
  bus.on('task:started', async () => {
    throw new Error('async boom');
  });
  bus.on('task:started', () => {
    goodCalls += 1;
  });

  // Faulty listener on engine:error MUST NOT trigger infinite recursion.
  bus.on('engine:error', (ev) => {
    emittedErrors.push(ev);
    throw new Error('error listener failed too');
  });

  const emitRes = bus.emit('task:started', { taskId: 't1', label: 'run' });
  assert.ok(emitRes);
  assert.equal(goodCalls, 1);

  // Allow microtask for rejected async listener to settle.
  await new Promise((r) => setTimeout(r, 15));

  // Both sync and async errors were emitted as engine:error with secrets redacted.
  assert.equal(emittedErrors.length, 2);
  assert.equal(emittedErrors[0].payload.message.includes('sk-ant-secret1234567890'), false);
  assert.ok(emittedErrors[0].payload.message.includes('[REDACTED]'));
  assert.ok(diagErrors.some((d) => d.type === 'engine:error'));
  bus.dispose();
});

test('EngineEventBus: rejects empty sessionId and keeps different sessions isolated', () => {
  assert.throws(() => new EngineEventBus(''));
  const busA = new EngineEventBus('session-A');
  const busB = new EngineEventBus('session-B');
  const seenA = [];
  const seenB = [];
  busA.on('task:started', (ev) => seenA.push(ev.sessionId));
  busB.on('task:started', (ev) => seenB.push(ev.sessionId));

  busA.emit('task:started', { taskId: '1', label: 'A' });
  assert.deepEqual(seenA, ['session-A']);
  assert.deepEqual(seenB, []);
  busA.dispose();
  busB.dispose();
});

test('EngineSession: lifecycle, transitions, unique IDs, cancellation, disposal, and isolation', () => {
  const s1 = new EngineSession({ cwd: process.cwd() });
  const s2 = new EngineSession({ cwd: process.cwd() });

  assert.notEqual(s1.id, s2.id);
  assert.equal(s1.getState(), 'created');
  assert.equal(s2.getState(), 'created');

  const events1 = [];
  const events2 = [];
  s1.events.subscribe((ev) => events1.push(ev));
  s2.events.subscribe((ev) => events2.push(ev));

  // Valid transitions
  s1.markIdle();
  assert.equal(s1.getState(), 'idle');
  s1.start('demo task');
  assert.equal(s1.getState(), 'running');
  assert.ok(s1.getMetadata().startedAt);

  s1.waitForApproval('confirm edit');
  assert.equal(s1.getState(), 'waiting_approval');
  assert.throws(
    () => s1.complete('bad'),
    InvalidSessionTransitionError,
  );
  s1.resumeFromApproval();
  assert.equal(s1.getState(), 'running');

  s1.pause('user pause');
  assert.equal(s1.getState(), 'paused');
  s1.resume();
  assert.equal(s1.getState(), 'running');

  s1.complete('done');
  assert.equal(s1.getState(), 'completed');
  assert.equal(s1.isTerminal(), true);
  assert.equal(s1.cancel('too late'), false);
  assert.throws(() => s1.start('restart'), InvalidSessionTransitionError);

  // s2 remained untouched and isolated.
  assert.equal(s2.getState(), 'created');
  assert.equal(events2.length, 0);

  // Cancel flow + idempotency
  s2.start('cancellable');
  assert.equal(s2.signal.aborted, false);
  assert.equal(s2.cancel('esc'), true);
  assert.equal(s2.signal.aborted, true);
  assert.equal(s2.getState(), 'cancelled');
  assert.equal(s2.cancel('again'), true);
  assert.throws(() => s2.start('after cancel'), InvalidSessionTransitionError);

  // External AbortSignal linkage
  const extController = new AbortController();
  const s3 = new EngineSession({ cwd: process.cwd(), externalSignal: extController.signal });
  s3.start('linked');
  extController.abort('user pressed esc');
  assert.equal(s3.getState(), 'cancelled');
  assert.equal(s3.signal.aborted, true);

  // Fail flow with secret redaction
  const s4 = new EngineSession({ cwd: process.cwd() });
  const s4Errors = [];
  s4.events.on('session:failed', (ev) => s4Errors.push(ev.payload.error));
  s4.start('will fail');
  s4.fail('token leaked: ghp_1234567890abcdefghijklmnop');
  assert.equal(s4.getState(), 'failed');
  assert.equal(s4Errors[0].includes('ghp_1234567890abcdefghijklmnop'), false);
  assert.ok(s4Errors[0].includes('[REDACTED]'));

  // All emitted events are JSON-serializable and scoped to sessionId.
  for (const ev of events1) {
    assert.equal(ev.sessionId, s1.id);
    assert.doesNotThrow(() => JSON.stringify(ev));
  }

  // Disposal is idempotent and clears listeners.
  s1.dispose();
  assert.equal(s1.isDisposed(), true);
  assert.equal(s1.events.isDisposed(), true);
  assert.equal(s1.events.listenerCount(), 0);
  s1.dispose();

  s2.dispose();
  s3.dispose();
  s4.dispose();
});

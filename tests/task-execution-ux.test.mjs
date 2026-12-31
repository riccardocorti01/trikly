import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { getLocale, setLocale, t } from '../dist/core/i18n.js';
import { EngineEventBus } from '../dist/engine/events.js';
import { parseWorkPlanResponse } from '../dist/engine/task-planner.js';
import {
  describeApprovalAction,
  resolveApprovalKey,
} from '../dist/ui/ApprovalPrompt.js';
import {
  classifyWorkflowFinalStatus,
  formatVerificationFinalReport,
  formatWorkflowFinalReport,
} from '../dist/ui/executionReport.js';
import { selectVisibleItems } from '../dist/ui/TodoList.js';
import { TodoTracker } from '../dist/ui/todoTracker.js';

test('TodoTracker updates task and verification states strictly from real WorkPlan and EngineEventBus events', () => {
  const bus = new EngineEventBus('ux-todo-session');
  const tracker = new TodoTracker('Implement feature');
  const snapshots = [];
  const unsub = tracker.subscribe((s) => snapshots.push(s));
  const detach = tracker.attachToBus(bus);

  const plan = parseWorkPlanResponse(
    JSON.stringify({
      summary: 'Aggiungi validatore',
      tasks: [
        {
          id: 'T2',
          title: 'Scrivi test',
          description: 'Test unitari',
          dependencies: ['T1'],
          files: ['tests/val.test.mjs'],
          completionCriteria: ['test ok'],
        },
        {
          id: 'T1',
          title: 'Crea modulo',
          description: 'Implementa src/val.ts',
          dependencies: [],
          files: ['src/val.ts'],
          completionCriteria: ['compila'],
        },
      ],
    }),
    'Aggiungi validatore',
    'claude',
  );

  tracker.loadFromPlan(plan);
  let state = tracker.getState();
  assert.equal(state.title, 'Aggiungi validatore');
  assert.deepEqual(
    state.items.map((i) => i.id),
    ['task:T1', 'task:T2'],
  );
  assert.deepEqual(state.counts, {
    total: 2,
    pending: 2,
    inProgress: 0,
    completed: 0,
    failed: 0,
  });

  // Real EngineEventBus transitions
  bus.emit('workflow:stage_changed', { stage: 'execute' });
  bus.emit('task:started', { taskId: 'T1', label: 'Crea modulo' });
  state = tracker.getState();
  assert.equal(state.stage, 'execute');
  assert.equal(state.items[0].status, 'in_progress');
  assert.equal(state.counts.inProgress, 1);

  bus.emit('task:completed', { taskId: 'T1', durationMs: 1200 });
  bus.emit('task:started', { taskId: 'T2', label: 'Scrivi test' });
  bus.emit('task:failed', { taskId: 'T2', error: 'syntax error' });
  state = tracker.getState();
  assert.equal(state.items[0].status, 'completed');
  assert.equal(state.items[0].durationMs, 1200);
  assert.equal(state.items[1].status, 'failed');
  assert.equal(state.items[1].error, 'syntax error');
  assert.deepEqual(state.counts, {
    total: 2,
    pending: 0,
    inProgress: 0,
    completed: 1,
    failed: 1,
  });

  // Verification events
  bus.emit('workflow:stage_changed', { stage: 'verify' });
  bus.emit('verification:check_started', {
    verificationId: 'v1',
    checkId: 'typecheck:tsc',
    kind: 'typecheck',
    command: 'npm run typecheck',
  });
  assert.equal(tracker.getState().counts.inProgress, 1);

  bus.emit('verification:check_completed', {
    verificationId: 'v1',
    checkId: 'typecheck:tsc',
    kind: 'typecheck',
    status: 'passed',
    exitCode: 0,
    durationMs: 850,
  });
  state = tracker.getState();
  assert.equal(state.counts.total, 3);
  assert.equal(state.counts.completed, 2);
  assert.equal(state.counts.failed, 1);
  assert.ok(snapshots.length >= 6);

  unsub();
  detach();
  bus.dispose();
});

test('describeApprovalAction exposes exact action, affected targets, and bounded previews for all approval kinds', () => {
  const edit = describeApprovalAction({
    kind: 'edit',
    filePath: 'src/core/tools.ts',
    diff: '+line',
    summary: 'Aggiorna runCommand',
  });
  assert.equal(edit.actionLabel, 'Modifica file');
  assert.equal(edit.target, 'src/core/tools.ts');

  const cmd = describeApprovalAction({
    kind: 'command',
    command: 'npm test',
    cwd: '/repo',
  });
  assert.equal(cmd.actionLabel, 'Esecuzione comando shell');
  assert.equal(cmd.target, '$ npm test');
  assert.ok(cmd.detailLines.some((l) => l.includes('/repo')));

  const longPreview = Array.from({ length: 20 }, (_, i) => `Riga ${i + 1}`).join('\n');
  const plan = describeApprovalAction(
    {
      kind: 'plan',
      planId: 'p1',
      summary: 'Refactor parser',
      taskCount: 3,
      preview: longPreview,
    },
    5,
  );
  assert.match(plan.actionLabel, /3 task/);
  assert.equal(plan.target, 'Refactor parser');
  assert.equal(plan.detailLines.length, 6); // 5 lines + truncation notice
  assert.match(plan.detailLines[5], /\+15/);
});

test('M1: TodoTracker resets stale duration/error on repeated verification checks and marks in_progress items on cancel', () => {
  const bus = new EngineEventBus('ux-m1-session');
  const tracker = new TodoTracker('Fix cycle');
  const detach = tracker.attachToBus(bus);

  // First verify fails
  bus.emit('verification:check_started', {
    verificationId: 'v1',
    checkId: 'typecheck:tsc',
    kind: 'typecheck',
    command: 'npm run typecheck',
  });
  bus.emit('verification:check_completed', {
    verificationId: 'v1',
    checkId: 'typecheck:tsc',
    kind: 'typecheck',
    status: 'failed',
    exitCode: 2,
    durationMs: 900,
  });
  assert.equal(tracker.getState().items[0].status, 'failed');
  assert.equal(tracker.getState().items[0].durationMs, 900);

  // Re-run after FIX must clear stale durationMs/error while in_progress
  bus.emit('verification:check_started', {
    verificationId: 'v2',
    checkId: 'typecheck:tsc',
    kind: 'typecheck',
    command: 'npm run typecheck',
  });
  const restarted = tracker.getState().items[0];
  assert.equal(restarted.status, 'in_progress');
  assert.equal(restarted.durationMs, undefined);
  assert.equal(restarted.error, undefined);

  // Pass on second verify
  bus.emit('verification:check_completed', {
    verificationId: 'v2',
    checkId: 'typecheck:tsc',
    kind: 'typecheck',
    status: 'passed',
    exitCode: 0,
    durationMs: 400,
  });
  assert.equal(tracker.getState().items[0].status, 'completed');
  assert.equal(tracker.getState().items[0].durationMs, 400);

  // Cancellation closes active in_progress items cleanly
  bus.emit('task:started', { taskId: 'T9', label: 'Long task' });
  assert.equal(tracker.getState().counts.inProgress, 1);
  bus.emit('session:cancelled', { reason: 'User pressed Esc' });
  const afterCancel = tracker.getState();
  assert.equal(afterCancel.stage, 'cancelled');
  assert.equal(afterCancel.counts.inProgress, 0);
  const t9 = afterCancel.items.find((i) => i.id === 'task:T9');
  assert.equal(t9.status, 'failed');
  assert.match(t9.error, /User pressed Esc/);

  detach();
  bus.dispose();
});

test('M2: TodoTracker and describeApprovalAction redact secrets using redactSecrets', () => {
  const secret = 'sk-1234567890abcdefghij123456';
  const bus = new EngineEventBus('ux-m2-session');
  const tracker = new TodoTracker(`Fix key ${secret}`);
  const detach = tracker.attachToBus(bus);

  bus.emit('task:started', { taskId: 'T1', label: `Use ${secret}` });
  bus.emit('task:failed', { taskId: 'T1', error: `Bad key ${secret}` });
  bus.emit('verification:check_started', {
    verificationId: 'v1',
    checkId: 'test:run',
    kind: 'test',
    command: `TOKEN=${secret} npm test`,
  });

  const serializedTodo = JSON.stringify(tracker.getState());
  assert.equal(serializedTodo.includes(secret), false, 'TodoTracker must redact secrets');

  const cmdApproval = describeApprovalAction({
    kind: 'command',
    command: `curl -H "Authorization: Bearer ${secret}" https://example.com`,
    cwd: '/repo',
  });
  assert.equal(JSON.stringify(cmdApproval).includes(secret), false);

  const planApproval = describeApprovalAction({
    kind: 'plan',
    planId: 'p-sec',
    summary: `Rotate ${secret}`,
    taskCount: 1,
    preview: `step 1: replace ${secret}`,
  });
  assert.equal(JSON.stringify(planApproval).includes(secret), false);

  detach();
  bus.dispose();
});

test('M3, B1, B2, B3: 80x24 nowrap layout, i18n labels with Enter/Invio reject, and commit/trust/skill approval kinds', async () => {
  const prevLocale = getLocale();
  try {
    // B1 & B2: English & Italian i18n labels explicitly mention Enter / Invio
    setLocale('it');
    assert.match(t('approval.btnReject'), /Invio/i);
    assert.match(t('approval.btnReject'), /Esc/i);

    setLocale('en');
    assert.match(t('approval.btnReject'), /Enter/i);
    assert.match(t('approval.btnReject'), /Esc/i);

    const commit = describeApprovalAction({
      kind: 'commit',
      message: 'feat: add todo list',
      stageAll: true,
      statusSummary: 'M src/ui/App.tsx',
    });
    assert.equal(commit.actionLabel, 'Git commit');
    assert.equal(commit.target, 'feat: add todo list');
    assert.ok(commit.detailLines.some((l) => l.includes('M src/ui/App.tsx')));

    const trust = describeApprovalAction({
      kind: 'trust',
      cwd: '/workspace/demo',
      hooksCount: 2,
    });
    assert.equal(trust.actionLabel, 'Workspace Trust');
    assert.equal(trust.target, '/workspace/demo');

    const safeSkill = describeApprovalAction({
      kind: 'skill',
      skillName: 'lint-helper',
      summary: 'Audit OK',
      findingsCount: 0,
    });
    assert.equal(safeSkill.actionLabel, 'Skill installation');
    assert.equal(safeSkill.detailLines.length, 1);

    const riskySkill = describeApprovalAction({
      kind: 'skill',
      skillName: 'risky-skill',
      summary: '2 warnings',
      findingsCount: 2,
    });
    assert.equal(riskySkill.detailLines.length, 2);

    // M3: nowrap guards in ApprovalPrompt.tsx and TodoList.tsx for 80x24 terminals
    const [approvalSrc, todoSrc] = await Promise.all([
      readFile(path.resolve('src/ui/ApprovalPrompt.tsx'), 'utf8'),
      readFile(path.resolve('src/ui/TodoList.tsx'), 'utf8'),
    ]);
    assert.ok(approvalSrc.includes('flexWrap="nowrap"'));
    assert.ok(todoSrc.includes('flexWrap="nowrap"'));
    assert.ok(todoSrc.includes('minWidth={0}'));
  } finally {
    setLocale(prevLocale);
  }
});

test('formatWorkflowFinalReport and formatVerificationFinalReport cover completed, partial, failed, cancelled, and rejected states', () => {
  const basePlan = parseWorkPlanResponse(
    JSON.stringify({
      summary: 'Aggiorna modulo auth',
      tasks: [
        { id: 'T1', title: 'Edit auth', description: 'Fix token', dependencies: [], files: ['src/auth.ts'], completionCriteria: ['ok'] },
        { id: 'T2', title: 'Add test', description: 'Test auth', dependencies: ['T1'], files: ['tests/auth.test.mjs'], completionCriteria: ['ok'] },
      ],
    }),
    'Aggiorna auth',
    'claude',
  );

  // 1. Completed
  const completed = formatWorkflowFinalReport({
    ok: true,
    cancelled: false,
    rejected: false,
    finalStage: 'report',
    analysis: null,
    plan: basePlan,
    executedTasks: [
      { taskId: 'T1', title: 'Edit auth', ok: true, durationMs: 1200 },
      { taskId: 'T2', title: 'Add test', ok: true, durationMs: 800 },
    ],
    verificationReports: [
      {
        id: 'v1',
        cwd: '/repo',
        overallStatus: 'passed',
        ok: true,
        checks: [
          {
            id: 'typecheck:tsc',
            kind: 'typecheck',
            label: 'npm run typecheck',
            command: 'npm run typecheck',
            status: 'passed',
            exitCode: 0,
            signal: null,
            stdout: '',
            stderr: '',
            errors: [],
            durationMs: 1500,
            timedOut: false,
            cancelled: false,
            outputTruncated: false,
          },
        ],
        summary: { total: 1, passed: 1, failed: 0, unavailable: 0, skipped: 0 },
        durationMs: 1500,
        createdAt: new Date().toISOString(),
      },
    ],
    fixAttempts: 0,
    checkpoints: [{ id: 'cp-1', label: 'turn', createdAt: '', files: [] }],
    changedFiles: ['src/auth.ts', 'tests/auth.test.mjs'],
    review: { ok: true, text: 'Tutto ok.\nVERDETTO: APPROVATO' },
    summary: '',
  });
  assert.equal(completed.status, 'completed');
  assert.equal(completed.statusLabel, 'COMPLETATO');
  assert.match(completed.text, /RIEPILOGO FINALE — COMPLETATO/);
  assert.match(completed.text, /src\/auth\.ts/);
  assert.match(completed.text, /typecheck: passed/);
  assert.match(completed.text, /Review indipendente: approvato/);
  assert.match(completed.text, /cp-1/);

  // 2. Partial (T1 done & file edited, T2 not executed, error with secret redacted)
  const partial = formatWorkflowFinalReport({
    ok: false,
    cancelled: false,
    rejected: false,
    finalStage: 'verify',
    analysis: null,
    plan: basePlan,
    executedTasks: [{ taskId: 'T1', title: 'Edit auth', ok: true, durationMs: 500 }],
    verificationReports: [],
    fixAttempts: 1,
    checkpoints: [],
    changedFiles: ['src/auth.ts'],
    review: null,
    summary: '',
    error: 'Failed with token sk-1234567890abcdefghij123456',
  });
  assert.equal(partial.status, 'partial');
  assert.equal(partial.statusLabel, 'COMPLETATO PARZIALMENTE');
  assert.match(partial.text, /Attività non completate \(1\): T2/);
  assert.equal(partial.text.includes('sk-1234567890abcdefghij123456'), false);

  // 3. Failed, rejected, cancelled classifications
  assert.equal(
    classifyWorkflowFinalStatus({
      ok: false,
      cancelled: false,
      rejected: false,
      finalStage: 'plan',
      analysis: null,
      plan: null,
      executedTasks: [],
      verificationReports: [],
      fixAttempts: 0,
      checkpoints: [],
      changedFiles: [],
      review: null,
      summary: '',
      error: 'Piano non valido',
    }).status,
    'failed',
  );
  assert.equal(
    classifyWorkflowFinalStatus({
      ok: false,
      cancelled: false,
      rejected: true,
      finalStage: 'approval',
      analysis: null,
      plan: basePlan,
      executedTasks: [],
      verificationReports: [],
      fixAttempts: 0,
      checkpoints: [],
      changedFiles: [],
      review: null,
      summary: '',
    }).status,
    'rejected',
  );
  assert.equal(
    classifyWorkflowFinalStatus({
      ok: false,
      cancelled: true,
      rejected: false,
      finalStage: 'execute',
      analysis: null,
      plan: basePlan,
      executedTasks: [],
      verificationReports: [],
      fixAttempts: 0,
      checkpoints: [],
      changedFiles: [],
      review: null,
      summary: '',
    }).status,
    'cancelled',
  );

  // 4. Verification final report
  const verReport = formatVerificationFinalReport({
    id: 'v2',
    cwd: '/repo',
    overallStatus: 'failed',
    ok: false,
    checks: [
      {
        id: 'test:npm',
        kind: 'test',
        label: 'npm test',
        command: 'npm test',
        status: 'failed',
        exitCode: 1,
        signal: null,
        stdout: '',
        stderr: '',
        errors: ['AssertionError: 1 !== 2'],
        durationMs: 2100,
        timedOut: false,
        cancelled: false,
        outputTruncated: false,
        reason: 'Exit code 1',
      },
    ],
    summary: { total: 1, passed: 0, failed: 1, unavailable: 0, skipped: 0 },
    durationMs: 2100,
    createdAt: new Date().toISOString(),
  });
  assert.equal(verReport.status, 'failed');
  assert.match(verReport.text, /RIEPILOGO VERIFICA — FALLITO/);
  assert.match(verReport.text, /AssertionError: 1 !== 2/);
});

test('Normal conversation mode stays unaltered: TodoList renders only when todoState is active and no approval is pending', async () => {
  const appSrc = (await readFile(path.resolve('src/ui/App.tsx'), 'utf8')).replace(
    /\r\n/g,
    '\n',
  );
  assert.ok(
    appSrc.includes('{todoState && todoState.items.length > 0 && !pendingApproval ? ('),
    'TodoList must only appear during active task/workflow execution and hide during approvals',
  );
  assert.ok(
    appSrc.includes('maxLines={Math.max(4, Math.min(12, Math.floor(rows * 0.4)))}'),
    'ApprovalPrompt must cap its height dynamically based on terminal rows',
  );
});

test('B2 & B4: verification:cancelled closes active verification check and avoids redundant notifications', () => {
  const bus = new EngineEventBus('ux-verify-cancel-session');
  const tracker = new TodoTracker('Verify cancel test');
  let notifications = 0;
  const unsub = tracker.subscribe(() => {
    notifications += 1;
  });
  const detach = tracker.attachToBus(bus);

  bus.emit('verification:check_started', {
    verificationId: 'v1',
    checkId: 'test:unit',
    kind: 'test',
    command: 'npm test',
  });
  const beforeCancelCount = notifications;

  bus.emit('verification:cancelled', {
    verificationId: 'v1',
    reason: 'Cancelled with token sk-1234567890abcdefghij123456',
  });
  const state = tracker.getState();
  assert.equal(state.stage, 'cancelled');
  assert.equal(state.counts.inProgress, 0);
  assert.equal(state.items[0].status, 'failed');
  assert.equal(state.items[0].error.includes('sk-1234567890abcdefghij123456'), false);
  assert.equal(notifications, beforeCancelCount + 1);

  // Repeated cancellation when already cancelled and no in_progress items must not notify again
  bus.emit('session:cancelled', { reason: 'Duplicate cancel' });
  assert.equal(notifications, beforeCancelCount + 1);

  unsub();
  detach();
  bus.dispose();
});

test('B3 & B4: resolveApprovalKey accepts S only in Italian, Y universally, and N/Enter/Esc as fail-safe reject', () => {
  const locales = ['it', 'en', 'fr', 'de', 'zh'];
  for (const loc of locales) {
    assert.equal(resolveApprovalKey('y', {}, loc), true, `y must approve in ${loc}`);
    assert.equal(resolveApprovalKey('Y', {}, loc), true, `Y must approve in ${loc}`);
    assert.equal(resolveApprovalKey('n', {}, loc), false, `n must reject in ${loc}`);
    assert.equal(resolveApprovalKey('', { return: true }, loc), false, `Enter must reject in ${loc}`);
    assert.equal(resolveApprovalKey('', { escape: true }, loc), false, `Esc must reject in ${loc}`);
    assert.equal(resolveApprovalKey('x', {}, loc), null, `other keys must be ignored in ${loc}`);

    if (loc === 'it') {
      assert.equal(resolveApprovalKey('s', {}, loc), true, 's must approve in it');
      assert.equal(resolveApprovalKey('S', {}, loc), true, 'S must approve in it');
    } else {
      assert.equal(resolveApprovalKey('s', {}, loc), null, `s must NOT approve in ${loc}`);
      assert.equal(resolveApprovalKey('S', {}, loc), null, `S must NOT approve in ${loc}`);
    }
  }
});

test('B4: selectVisibleItems windows long TODO lists around the active in_progress item', () => {
  const makeItem = (n, status = 'pending') => ({
    id: `task:T${n}`,
    label: `T${n}: Step ${n}`,
    kind: 'task',
    status,
  });

  // Fits within maxVisible
  const shortList = [makeItem(1, 'completed'), makeItem(2, 'in_progress')];
  assert.deepEqual(selectVisibleItems(shortList, 5), {
    visible: shortList,
    hiddenCount: 0,
  });

  // Centers window starting 1 before active in_progress item
  const longList = [
    makeItem(1, 'completed'),
    makeItem(2, 'completed'),
    makeItem(3, 'completed'),
    makeItem(4, 'in_progress'),
    makeItem(5, 'pending'),
    makeItem(6, 'pending'),
    makeItem(7, 'pending'),
  ];
  const activeWindow = selectVisibleItems(longList, 4);
  assert.equal(activeWindow.hiddenCount, 3);
  assert.deepEqual(
    activeWindow.visible.map((i) => i.id),
    ['task:T3', 'task:T4', 'task:T5', 'task:T6'],
  );

  // When no item is in_progress, shows the tail window
  const allDone = [
    makeItem(1, 'completed'),
    makeItem(2, 'completed'),
    makeItem(3, 'completed'),
    makeItem(4, 'completed'),
    makeItem(5, 'completed'),
  ];
  const tailWindow = selectVisibleItems(allDone, 3);
  assert.equal(tailWindow.hiddenCount, 2);
  assert.deepEqual(
    tailWindow.visible.map((i) => i.id),
    ['task:T3', 'task:T4', 'task:T5'],
  );
});

test('B1 & B4: i18n coverage across all 5 locales (it, en, fr, de, zh) for ApprovalPrompt, TodoTracker, and final reports', () => {
  const prevLocale = getLocale();
  const expectations = {
    it: { rejectKey: /Invio/i, todoVerify: /Verifica typecheck/, workflowHeader: /RIEPILOGO FINALE — COMPLETATO/, verifyHeader: /RIEPILOGO VERIFICA — COMPLETATO/ },
    en: { rejectKey: /Enter/i, todoVerify: /Verify typecheck/, workflowHeader: /FINAL SUMMARY — COMPLETED/, verifyHeader: /VERIFICATION SUMMARY — COMPLETED/ },
    fr: { rejectKey: /Entrée/i, todoVerify: /Vérif typecheck/, workflowHeader: /RÉSUMÉ FINAL — TERMINÉ/, verifyHeader: /RÉSUMÉ DE VÉRIFICATION — TERMINÉ/ },
    de: { rejectKey: /Enter/i, todoVerify: /Prüfung typecheck/, workflowHeader: /ABSCHLUSSBERICHT — ABGESCHLOSSEN/, verifyHeader: /PRÜFBERICHT — ABGESCHLOSSEN/ },
    zh: { rejectKey: /Enter/i, todoVerify: /验证 typecheck/, workflowHeader: /最终汇总 — 已完成/, verifyHeader: /验证汇总 — 已完成/ },
  };

  try {
    for (const [loc, exp] of Object.entries(expectations)) {
      setLocale(loc);

      // Approval reject button includes Enter/Invio/Entrée and Esc
      assert.match(t('approval.btnReject'), exp.rejectKey, `reject key in ${loc}`);
      assert.match(t('approval.btnReject'), /Esc/i, `Esc in ${loc}`);

      // TodoTracker verification labels localized
      const bus = new EngineEventBus(`i18n-${loc}`);
      const tracker = new TodoTracker('Task');
      const detach = tracker.attachToBus(bus);
      bus.emit('verification:check_started', {
        verificationId: 'v1',
        checkId: 'typecheck:tsc',
        kind: 'typecheck',
        command: 'npm run typecheck',
      });
      assert.match(tracker.getState().items[0].label, exp.todoVerify, `todo verify label in ${loc}`);
      detach();
      bus.dispose();

      // Workflow & verification final reports localized
      const wf = formatWorkflowFinalReport({
        ok: true,
        cancelled: false,
        rejected: false,
        finalStage: 'report',
        analysis: null,
        plan: null,
        executedTasks: [],
        verificationReports: [],
        fixAttempts: 0,
        checkpoints: [],
        changedFiles: [],
        review: null,
        summary: '',
      });
      assert.match(wf.text, exp.workflowHeader, `workflow report header in ${loc}`);

      const vr = formatVerificationFinalReport({
        id: 'v1',
        cwd: '/repo',
        overallStatus: 'passed',
        ok: true,
        checks: [],
        summary: { total: 0, passed: 0, failed: 0, unavailable: 0, skipped: 0 },
        durationMs: 100,
        createdAt: new Date().toISOString(),
      });
      assert.match(vr.text, exp.verifyHeader, `verify report header in ${loc}`);
    }
  } finally {
    setLocale(prevLocale);
  }
});

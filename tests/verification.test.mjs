import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { CheckpointManager } from '../dist/core/checkpoint.js';
import { SessionManager } from '../dist/core/session.js';
import { applyPatch } from '../dist/engine/patch.js';
import { RepoAnalyzer } from '../dist/engine/repo-analyzer.js';
import { EngineSession } from '../dist/engine/session.js';
import {
  detectVerificationCommands,
  VerificationEngine,
} from '../dist/engine/verification.js';
import { runCodingWorkflow } from '../dist/engine/workflow.js';

async function withTempTrustFile(fn) {
  const trustDir = await mkdtemp(path.join(os.tmpdir(), 'trikly-trust-ver-'));
  const prev = process.env.TRIKLY_TRUST_FILE;
  process.env.TRIKLY_TRUST_FILE = path.join(trustDir, 'trusted.json');
  try {
    await fn();
  } finally {
    if (prev === undefined) {
      delete process.env.TRIKLY_TRUST_FILE;
    } else {
      process.env.TRIKLY_TRUST_FILE = prev;
    }
    await rm(trustDir, { recursive: true, force: true });
  }
}

test('detectVerificationCommands detects Node/TS, Rust, Go, Python and ignores npm placeholder', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'trikly-ver-detect-'));
  try {
    const analyzer = new RepoAnalyzer();

    // Node/TS with placeholder test script
    await writeFile(
      path.join(tmp, 'package.json'),
      JSON.stringify({
        name: 'demo',
        scripts: {
          typecheck: 'tsc --noEmit',
          test: 'echo "Error: no test specified" && exit 1',
          build: 'tsc',
        },
      }),
      'utf8',
    );
    await writeFile(path.join(tmp, 'tsconfig.json'), '{}', 'utf8');
    let analysis = await analyzer.analyze(tmp, { includeGit: false });
    let cmds = detectVerificationCommands(analysis);
    assert.deepEqual(
      cmds.map((c) => c.kind),
      ['typecheck', 'build'],
    );
    assert.equal(cmds[0].scriptBody, 'tsc --noEmit');

    // Rust
    const rustTmp = await mkdtemp(path.join(os.tmpdir(), 'trikly-ver-rust-'));
    try {
      await writeFile(path.join(rustTmp, 'Cargo.toml'), '[package]\nname = "rs"\n', 'utf8');
      analysis = await analyzer.analyze(rustTmp, { includeGit: false });
      cmds = detectVerificationCommands(analysis);
      assert.deepEqual(cmds.map((c) => c.command), ['cargo', 'cargo', 'cargo']);
    } finally {
      await rm(rustTmp, { recursive: true, force: true });
    }

    // Go
    const goTmp = await mkdtemp(path.join(os.tmpdir(), 'trikly-ver-go-'));
    try {
      await writeFile(path.join(goTmp, 'go.mod'), 'module example.com/demo\n', 'utf8');
      analysis = await analyzer.analyze(goTmp, { includeGit: false });
      cmds = detectVerificationCommands(analysis);
      assert.deepEqual(cmds.map((c) => c.label), ['go vet ./...', 'go test ./...', 'go build ./...']);
    } finally {
      await rm(goTmp, { recursive: true, force: true });
    }

    // Python
    const pyTmp = await mkdtemp(path.join(os.tmpdir(), 'trikly-ver-py-'));
    try {
      await writeFile(
        path.join(pyTmp, 'pyproject.toml'),
        '[project]\nname = "pydemo"\ndependencies = ["pytest", "mypy"]\n',
        'utf8',
      );
      analysis = await analyzer.analyze(pyTmp, { includeGit: false });
      cmds = detectVerificationCommands(analysis);
      assert.ok(cmds.some((c) => c.command === 'pytest'));
      assert.ok(cmds.some((c) => c.command === 'mypy'));
    } finally {
      await rm(pyTmp, { recursive: true, force: true });
    }
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('VerificationEngine reports passed, failed, unavailable, truncated output, timeout, and secret redaction', async () => {
  await withTempTrustFile(async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'trikly-ver-run-'));
    try {
      const engine = new VerificationEngine();
      const session = new EngineSession({ cwd: tmp });
      const eventsSeen = [];
      session.events.subscribe((e) => eventsSeen.push(e.type));

      // Passed + failed + secret redaction + output truncation
      const report = await engine.verify({
        cwd: tmp,
        permissionMode: 'auto',
        maxOutputBytes: 256,
        timeoutMs: 5000,
        events: session.events,
        requestApproval: async () => true,
        commands: [
          {
            id: 'custom:pass',
            kind: 'custom',
            label: 'node pass',
            command: process.execPath,
            args: ['-e', 'console.log("OK")'],
            displayCommand: 'node pass',
            source: 'test',
          },
          {
            id: 'custom:fail',
            kind: 'test',
            label: 'node fail',
            command: process.execPath,
            args: ['-e', 'console.error("Error: bad key sk-1234567890abcdefghij123456"); process.exit(2);'],
            displayCommand: 'node fail',
            source: 'test',
          },
          {
            id: 'custom:big',
            kind: 'build',
            label: 'node big output',
            command: process.execPath,
            args: ['-e', 'console.log("A".repeat(4096));'],
            displayCommand: 'node big output',
            source: 'test',
          },
        ],
      });

      assert.equal(report.overallStatus, 'failed');
      assert.equal(report.summary.passed, 2);
      assert.equal(report.summary.failed, 1);
      assert.equal(report.checks[1].exitCode, 2);
      assert.ok(!report.checks[1].stderr.includes('sk-1234567890abcdefghij123456'));
      assert.equal(report.checks[2].outputTruncated, true);
      assert.ok(eventsSeen.includes('verification:started'));
      assert.ok(eventsSeen.includes('verification:check_started'));
      assert.ok(eventsSeen.includes('verification:check_completed'));
      assert.ok(eventsSeen.includes('verification:completed'));

      // Timeout handling
      const timedOutReport = await engine.verify({
        cwd: tmp,
        permissionMode: 'auto',
        timeoutMs: 120,
        requestApproval: async () => true,
        commands: [
          {
            id: 'custom:slow',
            kind: 'test',
            label: 'slow',
            command: process.execPath,
            args: ['-e', 'setTimeout(() => {}, 10000);'],
            displayCommand: 'node slow',
            source: 'test',
          },
        ],
      });
      assert.equal(timedOutReport.overallStatus, 'failed');
      assert.equal(timedOutReport.checks[0].timedOut, true);
      assert.equal(timedOutReport.checks[0].status, 'failed');

      // Unavailable checks on empty directory
      const emptyTmp = await mkdtemp(path.join(os.tmpdir(), 'trikly-ver-empty-'));
      try {
        const unavailReport = await engine.verify({
          cwd: emptyTmp,
          permissionMode: 'auto',
          requestApproval: async () => true,
        });
        assert.equal(unavailReport.overallStatus, 'incomplete');
        assert.equal(unavailReport.summary.unavailable, 3);
      } finally {
        await rm(emptyTmp, { recursive: true, force: true });
      }

      session.dispose();
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});

test('VerificationEngine supports AbortSignal cancellation and enforces trust and destructive script blocks', async () => {
  await withTempTrustFile(async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'trikly-ver-sec-'));
    try {
      const engine = new VerificationEngine();

      // 1. Untrusted workspace without approval callback skips execution
      const untrustedReport = await engine.verify({
        cwd: tmp,
        permissionMode: 'auto',
        commands: [
          {
            id: 'custom:ok',
            kind: 'test',
            label: 'ok',
            command: process.execPath,
            args: ['-e', 'console.log("should not run")'],
            displayCommand: 'node ok',
            source: 'test',
          },
        ],
      });
      assert.equal(untrustedReport.summary.skipped, 1);
      assert.equal(untrustedReport.summary.passed, 0);
      assert.match(untrustedReport.checks[0].reason ?? '', /non fidato/i);

      // 2. Destructive package script body is blocked BEFORE spawning npm
      const destructiveReport = await engine.verify({
        cwd: tmp,
        permissionMode: 'auto',
        requestApproval: async () => true,
        commands: [
          {
            id: 'test:evil',
            kind: 'test',
            label: 'npm test',
            command: 'npm',
            args: ['test'],
            displayCommand: 'npm test',
            source: 'package.json#scripts.test',
            scriptBody: 'rm -rf /tmp/something',
          },
        ],
      });
      assert.equal(destructiveReport.summary.skipped, 1);
      assert.match(destructiveReport.checks[0].reason ?? '', /bloccato/i);

      // 3. Plan mode blocks verification execution
      const planModeReport = await engine.verify({
        cwd: tmp,
        permissionMode: 'plan',
        requestApproval: async () => true,
        commands: [
          {
            id: 'custom:plan',
            kind: 'test',
            label: 'node ok',
            command: process.execPath,
            args: ['-e', 'console.log("nope")'],
            displayCommand: 'node ok',
            source: 'test',
          },
        ],
      });
      assert.equal(planModeReport.summary.skipped, 1);
      assert.match(planModeReport.checks[0].reason ?? '', /plan/i);

      // 4. AbortSignal cancels running verification
      const ctrl = new AbortController();
      const cancelPromise = engine.verify({
        cwd: tmp,
        permissionMode: 'auto',
        timeoutMs: 5000,
        signal: ctrl.signal,
        requestApproval: async () => true,
        commands: [
          {
            id: 'custom:cancel',
            kind: 'test',
            label: 'long run',
            command: process.execPath,
            args: ['-e', 'setTimeout(() => console.log("late"), 5000);'],
            displayCommand: 'node long',
            source: 'test',
          },
        ],
      });
      setTimeout(() => ctrl.abort(), 80);
      const cancelledReport = await cancelPromise;
      assert.equal(cancelledReport.overallStatus, 'cancelled');
      assert.equal(cancelledReport.checks[0].cancelled, true);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});

test('runCodingWorkflow integrates ANALYZE -> PLAN -> APPROVAL -> EXECUTE -> VERIFY -> FIX -> VERIFY -> REPORT with bounded retries', async () => {
  await withTempTrustFile(async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'trikly-wf-'));
    try {
      await writeFile(path.join(tmp, 'package.json'), JSON.stringify({ name: 'wf-demo' }), 'utf8');
      await writeFile(path.join(tmp, 'value.txt'), 'broken', 'utf8');

      const session = new SessionManager(tmp);
      await session.load();
      const checkpoints = new CheckpointManager(tmp);
      const es = new EngineSession({ cwd: tmp, conversationSession: session, checkpoints });
      checkpoints.setEventBus(es.events);

      const stages = [];
      es.events.on('workflow:stage_changed', (e) => {
        stages.push(e.payload.stage);
      });

      const verifyCmds = [
        {
          id: 'custom:check-value',
          kind: 'test',
          label: 'check value.txt',
          command: process.execPath,
          args: ['-e', 'const fs=require("fs"); process.exit(fs.readFileSync("value.txt","utf8").trim()==="fixed"?0:1);'],
          displayCommand: 'node check-value',
          source: 'test',
        },
      ];

      // 1. Rejected plan stops before EXECUTE and leaves disk untouched
      const rejectedRes = await runCodingWorkflow({
        cwd: tmp,
        userRequest: 'Sistema value.txt',
        engineSession: es,
        session,
        checkpoints,
        permissionMode: 'auto',
        verificationCommands: verifyCmds,
        runPlannerPrompt: async () => ({
          ok: true,
          provider: 'claude',
          stdout: JSON.stringify({
            summary: 'Correggi value.txt',
            tasks: [{ id: 'T1', title: 'Update', description: 'Imposta value.txt', dependencies: [], files: ['value.txt'], completionCriteria: ['check ok'] }],
          }),
        }),
        requestPlanApproval: async () => ({ action: 'reject', reason: 'Non ora' }),
      });
      assert.equal(rejectedRes.ok, false);
      assert.equal(rejectedRes.rejected, true);
      assert.equal(rejectedRes.finalStage, 'approval');
      assert.equal(rejectedRes.executedTasks.length, 0);
      assert.equal(await readFile(path.join(tmp, 'value.txt'), 'utf8'), 'broken');

      // 2. Full cycle: EXECUTE writes intermediate value -> VERIFY fails -> FIX via PatchEngine+Checkpoint -> VERIFY passes -> REPORT
      es.dispose();
      const es2 = new EngineSession({ cwd: tmp, conversationSession: session, checkpoints });
      checkpoints.setEventBus(es2.events);
      const stages2 = [];
      es2.events.on('workflow:stage_changed', (e) => stages2.push(e.payload.stage));

      const toolCtx = {
        cwd: tmp,
        autoApprove: true,
        permissionMode: 'auto',
        session,
        checkpoints,
        requestApproval: async () => true,
        events: es2.events,
      };

      const fullRes = await runCodingWorkflow({
        cwd: tmp,
        userRequest: 'Sistema value.txt',
        engineSession: es2,
        session,
        checkpoints,
        permissionMode: 'auto',
        maxFixAttempts: 2,
        verificationCommands: verifyCmds,
        runPlannerPrompt: async () => ({
          ok: true,
          provider: 'claude',
          stdout: JSON.stringify({
            summary: 'Correggi value.txt',
            tasks: [{ id: 'T1', title: 'Update', description: 'Imposta value.txt', dependencies: [], files: ['value.txt'], completionCriteria: ['check ok'] }],
          }),
        }),
        requestPlanApproval: async () => ({ action: 'approve' }),
        requestToolApproval: async () => true,
        executeTask: async () => {
          checkpoints.beginTurn('initial edit');
          await applyPatch(toolCtx, [{ type: 'edit_file', path: 'value.txt', hunks: [{ search: 'broken', replace: 'almost' }] }]);
          const cp = checkpoints.endTurn();
          return { ok: true, checkpoint: cp };
        },
        executeFix: async () => {
          checkpoints.beginTurn('fix edit');
          await applyPatch(toolCtx, [{ type: 'edit_file', path: 'value.txt', hunks: [{ search: 'almost', replace: 'fixed' }] }]);
          const cp = checkpoints.endTurn();
          return { ok: true, checkpoint: cp };
        },
        executeReview: async (_plan, _report, changedFiles) => ({
          ok: true,
          text: `Revisionati ${changedFiles.join(', ')}.\nVERDETTO: APPROVATO`,
        }),
      });

      assert.equal(fullRes.ok, true);
      assert.equal(fullRes.fixAttempts, 1);
      assert.equal(fullRes.verificationReports.length, 2);
      assert.equal(fullRes.verificationReports[0].overallStatus, 'failed');
      assert.equal(fullRes.verificationReports[1].overallStatus, 'passed');
      assert.equal(fullRes.checkpoints.length, 2);
      assert.deepEqual(fullRes.changedFiles, ['value.txt']);
      assert.equal(fullRes.review?.ok, true);
      assert.match(fullRes.summary, /Review indipendente: approvato/i);
      assert.deepEqual(stages2, ['analyze', 'plan', 'approval', 'execute', 'verify', 'fix', 'verify', 'review', 'report']);
      assert.equal(await readFile(path.join(tmp, 'value.txt'), 'utf8'), 'fixed');

      // 3. Bounded FIX loop stops after maxFixAttempts even if verification keeps failing
      es2.dispose();
      const es3 = new EngineSession({ cwd: tmp, conversationSession: session, checkpoints });
      let fixCalls = 0;
      const boundedRes = await runCodingWorkflow({
        cwd: tmp,
        userRequest: 'Verifica fallimento continuo',
        engineSession: es3,
        session,
        checkpoints,
        permissionMode: 'auto',
        maxFixAttempts: 2,
        verificationCommands: [
          {
            id: 'custom:always-fail',
            kind: 'test',
            label: 'always fail',
            command: process.execPath,
            args: ['-e', 'process.exit(1);'],
            displayCommand: 'node fail',
            source: 'test',
          },
        ],
        runPlannerPrompt: async () => ({
          ok: true,
          provider: 'agy',
          stdout: JSON.stringify({
            summary: 'Test bounded loop',
            tasks: [{ id: 'T1', title: 'Noop', description: 'noop', dependencies: [], files: [], completionCriteria: ['ok'] }],
          }),
        }),
        requestPlanApproval: async () => ({ action: 'approve' }),
        requestToolApproval: async () => true,
        review: false,
        executeTask: async () => ({ ok: true }),
        executeFix: async () => {
          fixCalls += 1;
          return { ok: true };
        },
      });
      assert.equal(boundedRes.ok, false);
      assert.equal(fixCalls, 2);
      assert.equal(boundedRes.fixAttempts, 2);
      assert.equal(boundedRes.verificationReports.length, 3);

      es3.dispose();
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});

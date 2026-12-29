import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { EngineSession } from '../dist/engine/session.js';
import { RepoAnalyzer } from '../dist/engine/repo-analyzer.js';
import {
  buildPlannerPrompt,
  formatWorkPlanForPrompt,
  parseWorkPlanResponse,
  TaskPlanner,
  validateAndOrderPlanTasks,
} from '../dist/engine/task-planner.js';

async function makeTempAnalysis() {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'trikly-tp-'));
  await writeFile(
    path.join(tmp, 'package.json'),
    JSON.stringify({
      name: 'planner-demo',
      scripts: { typecheck: 'tsc --noEmit', test: 'node --test' },
    }),
    'utf8',
  );
  await writeFile(path.join(tmp, 'index.ts'), 'export const x = 1;\n', 'utf8');
  const analyzer = new RepoAnalyzer();
  const analysis = await analyzer.analyze(tmp, { includeGit: false });
  return { tmp, analysis };
}

test('TaskPlanner generates and validates a structured WorkPlan from raw and fenced JSON', async () => {
  const { tmp, analysis } = await makeTempAnalysis();
  try {
    const planner = new TaskPlanner();
    const session = new EngineSession({ cwd: tmp });
    const seenEvents = [];
    session.events.subscribe((e) => seenEvents.push(e.type));

    const validJson = {
      summary: 'Aggiungere helper di validazione',
      tasks: [
        {
          id: 'T2',
          title: 'Aggiungi test',
          description: 'Scrivi test unitari',
          dependencies: ['T1'],
          files: ['tests/validate.test.mjs'],
          completionCriteria: ['Tutti i test passano'],
        },
        {
          id: 'T1',
          title: 'Crea helper',
          description: 'Implementa src/validate.ts',
          dependencies: [],
          files: ['src/validate.ts'],
          completionCriteria: ['Compila senza errori'],
        },
      ],
      risks: [{ description: 'Edge case input vuoti', severity: 'low', mitigation: 'Aggiungere test' }],
      ambiguities: ['Formato errore preferito?'],
      missingInformation: ['Eventuale libreria schema'],
      verificationHints: ['typecheck', 'test'],
    };

    const fenced = `Ecco il piano:\n\`\`\`json\n${JSON.stringify(validJson, null, 2)}\n\`\`\``;
    let sawEnforceReadOnly = false;
    const plan = await planner.createPlan({
      userRequest: 'Aggiungi validazione input',
      analysis,
      cwd: tmp,
      events: session.events,
      runPrompt: async (prompt, opts) => {
        sawEnforceReadOnly = opts.enforceReadOnly === true;
        assert.ok(prompt.includes('SOLA LETTURA') || prompt.includes('sola lettura'));
        return { ok: true, stdout: fenced, provider: 'claude' };
      },
    });

    assert.equal(sawEnforceReadOnly, true);
    assert.equal(plan.status, 'draft');
    assert.equal(plan.provider, 'claude');
    assert.deepEqual(plan.orderedTaskIds, ['T1', 'T2']);
    assert.equal(plan.risks.length, 1);
    assert.equal(plan.ambiguities.length, 1);
    assert.equal(plan.missingInformation.length, 1);
    assert.deepEqual(plan.validationErrors, []);
    assert.ok(seenEvents.includes('plan:started'));
    assert.ok(seenEvents.includes('plan:created'));
    assert.ok(!seenEvents.includes('plan:invalid'));

    const rawParsed = parseWorkPlanResponse(JSON.stringify(validJson), 'req', 'agy');
    assert.equal(rawParsed.status, 'draft');
    assert.deepEqual(rawParsed.orderedTaskIds, ['T1', 'T2']);

    const promptText = buildPlannerPrompt('test req', analysis);
    assert.ok(promptText.includes('planner-demo'));
    assert.ok(formatWorkPlanForPrompt(plan).includes('T1: Crea helper'));

    session.dispose();
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('TaskPlanner detects cycles, self-dependencies, unknown deps, and duplicate IDs', () => {
  const cycleRes = validateAndOrderPlanTasks([
    { id: 'A', title: 'A', description: 'A', dependencies: ['B'], files: ['a.ts'], completionCriteria: ['ok'], status: 'pending' },
    { id: 'B', title: 'B', description: 'B', dependencies: ['A'], files: ['b.ts'], completionCriteria: ['ok'], status: 'pending' },
  ]);
  assert.equal(cycleRes.valid, false);
  assert.ok(cycleRes.errors.some((e) => /Ciclo/i.test(e)));

  const selfDep = validateAndOrderPlanTasks([
    { id: 'A', title: 'A', description: 'A', dependencies: ['A'], files: ['a.ts'], completionCriteria: ['ok'], status: 'pending' },
  ]);
  assert.equal(selfDep.valid, false);
  assert.ok(selfDep.errors.some((e) => /auto-dipendenza/i.test(e)));

  const unknownDep = validateAndOrderPlanTasks([
    { id: 'A', title: 'A', description: 'A', dependencies: ['NOPE'], files: ['a.ts'], completionCriteria: ['ok'], status: 'pending' },
  ]);
  assert.equal(unknownDep.valid, false);
  assert.ok(unknownDep.errors.some((e) => /inesistente/i.test(e)));

  const dupIds = validateAndOrderPlanTasks([
    { id: 'A', title: 'A', description: 'A', dependencies: [], files: ['a.ts'], completionCriteria: ['ok'], status: 'pending' },
    { id: 'A', title: 'A2', description: 'A2', dependencies: [], files: ['b.ts'], completionCriteria: ['ok'], status: 'pending' },
  ]);
  assert.equal(dupIds.valid, false);
  assert.ok(dupIds.errors.some((e) => /duplicato/i.test(e)));
});

test('TaskPlanner rejects malformed plans, path traversal, and sensitive files', async () => {
  const { tmp, analysis } = await makeTempAnalysis();
  try {
    const planner = new TaskPlanner();
    const session = new EngineSession({ cwd: tmp });
    let invalidCount = 0;
    session.events.on('plan:invalid', () => { invalidCount += 1; });

    const badJson = await planner.createPlan({
      userRequest: 'fai cose',
      analysis,
      cwd: tmp,
      events: session.events,
      runPrompt: async () => ({ ok: true, stdout: 'non è json valido', provider: 'codex' }),
    });
    assert.equal(badJson.status, 'invalid');
    assert.throws(() => planner.approvePlan(badJson), /Impossibile approvare/);

    const unsafePlan = await planner.createPlan({
      userRequest: 'leggi segreti',
      analysis,
      cwd: tmp,
      events: session.events,
      runPrompt: async () => ({
        ok: true,
        provider: 'agy',
        stdout: JSON.stringify({
          summary: 'Piano pericoloso',
          tasks: [
            {
              id: 'T1',
              title: 'Tocca env',
              description: 'Modifica .env',
              dependencies: [],
              files: ['.env', '../escape.ts', '/etc/passwd'],
              completionCriteria: ['fatto'],
            },
          ],
        }),
      }),
    });
    assert.equal(unsafePlan.status, 'invalid');
    assert.ok(unsafePlan.validationErrors.some((e) => /sensibile/i.test(e)));
    assert.ok(unsafePlan.validationErrors.some((e) => /traversal/i.test(e)));
    assert.ok(unsafePlan.validationErrors.some((e) => /assoluto/i.test(e)));
    assert.equal(invalidCount, 2);

    session.dispose();
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('TaskPlanner supports approve, modify (with revalidation), and reject transitions', () => {
  const planner = new TaskPlanner();
  const base = parseWorkPlanResponse(
    JSON.stringify({
      summary: 'Piano iniziale',
      tasks: [
        { id: 'T1', title: 'Uno', description: 'Step 1', dependencies: [], files: ['a.ts'], completionCriteria: ['ok'] },
      ],
    }),
    'req',
    'claude',
  );
  assert.equal(base.status, 'draft');

  // Modify with valid tasks increments revision and reorders
  const modified = planner.modifyPlan(base, {
    summary: 'Piano aggiornato',
    tasks: [
      { id: 'T2', title: 'Due', description: 'Step 2', dependencies: ['T1'], files: ['b.ts'], completionCriteria: ['ok'] },
      { id: 'T1', title: 'Uno', description: 'Step 1', dependencies: [], files: ['a.ts'], completionCriteria: ['ok'] },
    ],
  });
  assert.equal(modified.status, 'modified');
  assert.equal(modified.revision, 2);
  assert.deepEqual(modified.orderedTaskIds, ['T1', 'T2']);

  // Invalid modification marks plan invalid and blocks approval
  const invalidMod = planner.modifyPlan(modified, {
    tasks: [
      { id: 'T1', title: 'Ciclo', description: 'x', dependencies: ['T1'], files: ['a.ts'], completionCriteria: ['ok'] },
    ],
  });
  assert.equal(invalidMod.status, 'invalid');
  assert.throws(() => planner.approvePlan(invalidMod), /Impossibile approvare/);

  // Approve valid modified plan
  const approved = planner.approvePlan(modified);
  assert.equal(approved.status, 'approved');

  // Reject plan blocks approval
  const rejected = planner.rejectPlan(base, 'Troppo rischioso');
  assert.equal(rejected.status, 'rejected');
  assert.equal(rejected.rejectionReason, 'Troppo rischioso');
  assert.throws(() => planner.approvePlan(rejected), /Impossibile approvare/);
});

test('TaskPlanner enforces read-only CLI guarantees and has zero filesystem write imports', async () => {
  const source = await readFile(
    path.resolve('src/engine/task-planner.ts'),
    'utf8',
  );
  const forbidden = /\b(writeFile|writeFileSync|rmSync|unlink|unlinkSync|rename|renameSync|mkdir|mkdirSync|appendFile)\b/;
  assert.equal(forbidden.test(source), false, 'task-planner.ts must not use filesystem write APIs');
  assert.equal(/from\s+['"]node:fs/.test(source), false, 'task-planner.ts must not import node:fs');

  const { tmp, analysis } = await makeTempAnalysis();
  const prevOverride = process.env.TRIKLY_AGY_ARGS;
  try {
    process.env.TRIKLY_AGY_ARGS = '--custom-flag';
    const planner = new TaskPlanner();
    const plan = await planner.createPlan({
      userRequest: 'Pianifica con override non sicuro',
      analysis,
      cwd: tmp,
      providers: [
        {
          id: 'agy',
          name: 'Antigravity',
          binary: 'agy',
          status: 'connected',
          path: '/fake/agy',
          version: '1.0.0',
          checkedAt: new Date().toISOString(),
        },
      ],
      selection: 'agy',
      allowFailover: false,
    });
    assert.equal(plan.status, 'invalid');
    assert.ok(plan.validationErrors.some((e) => /TRIKLY_\*_ARGS|sola lettura non garantita/i.test(e)));
  } finally {
    if (prevOverride === undefined) {
      delete process.env.TRIKLY_AGY_ARGS;
    } else {
      process.env.TRIKLY_AGY_ARGS = prevOverride;
    }
    await rm(tmp, { recursive: true, force: true });
  }
});

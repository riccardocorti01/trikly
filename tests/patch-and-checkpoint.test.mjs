import assert from 'node:assert/strict';
import {
  access,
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
import { parseToolCalls } from '../dist/core/agent.js';
import { CheckpointManager } from '../dist/core/checkpoint.js';
import { SessionManager } from '../dist/core/session.js';
import { executeTool } from '../dist/core/tools.js';
import {
  applyPatch,
  createFileTool,
  deleteFileTool,
  editFileTool,
  renameFileTool,
  validatePatchOperations,
} from '../dist/engine/patch.js';

async function exists(p) {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

async function makeCtx(cwd, opts = {}) {
  const session = new SessionManager(cwd);
  await session.load();
  const checkpoints = new CheckpointManager(cwd);
  return {
    ctx: {
      cwd,
      autoApprove: opts.mode === 'auto',
      permissionMode: opts.mode ?? 'auto',
      permissionRules: opts.rules,
      session,
      checkpoints,
      requestApproval: opts.requestApproval ?? (async () => true),
    },
    session,
    checkpoints,
  };
}

test('create_file creates a new file and /undo removes it', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'trikly-patch-create-'));
  try {
    const { ctx, checkpoints } = await makeCtx(tmp);
    checkpoints.beginTurn('create test');
    const res = await createFileTool(ctx, {
      path: 'src/hello.ts',
      content: 'export const msg = "hi";\n',
    });
    assert.equal(res.ok, true);
    assert.deepEqual(res.appliedFiles, ['src/hello.ts']);
    assert.equal(
      await readFile(path.join(tmp, 'src/hello.ts'), 'utf8'),
      'export const msg = "hi";\n',
    );

    const cp = checkpoints.endTurn();
    assert.ok(cp);
    const restored = await checkpoints.restoreCheckpoint(cp.id);
    assert.equal(restored.ok, true);
    assert.equal(await exists(path.join(tmp, 'src/hello.ts')), false);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('edit_file supports single hunk and multi-hunk edits', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'trikly-patch-edit-'));
  try {
    const filePath = path.join(tmp, 'app.ts');
    await writeFile(
      filePath,
      'const a = 1;\nconst b = 2;\nconst c = 3;\n',
      'utf8',
    );

    const { ctx, checkpoints } = await makeCtx(tmp);

    // Single hunk
    const r1 = await editFileTool(ctx, {
      path: 'app.ts',
      hunks: [{ search: 'const a = 1;', replace: 'const a = 10;' }],
    });
    assert.equal(r1.ok, true);
    assert.equal(
      await readFile(filePath, 'utf8'),
      'const a = 10;\nconst b = 2;\nconst c = 3;\n',
    );

    // Multi-hunk
    checkpoints.beginTurn('multi-hunk');
    const r2 = await editFileTool(ctx, {
      path: 'app.ts',
      hunks: [
        { search: 'const b = 2;', replace: 'const b = 20;' },
        { search: 'const c = 3;', replace: 'const c = 30;' },
      ],
    });
    assert.equal(r2.ok, true);
    assert.equal(
      await readFile(filePath, 'utf8'),
      'const a = 10;\nconst b = 20;\nconst c = 30;\n',
    );
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('edit_file rejects ambiguous hunks and accepts disambiguated context', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'trikly-patch-ambig-'));
  try {
    const filePath = path.join(tmp, 'dup.ts');
    const original = [
      'function one() {',
      '  return 0;',
      '}',
      'function two() {',
      '  return 0;',
      '}',
      '',
    ].join('\n');
    await writeFile(filePath, original, 'utf8');

    const { ctx } = await makeCtx(tmp);

    const ambig = await editFileTool(ctx, {
      path: 'dup.ts',
      hunks: [{ search: 'return 0;', replace: 'return 1;' }],
    });
    assert.equal(ambig.ok, false);
    assert.ok(ambig.output.includes('ambiguo'));
    assert.equal(await readFile(filePath, 'utf8'), original);

    const disambig = await editFileTool(ctx, {
      path: 'dup.ts',
      hunks: [
        {
          search: 'return 0;',
          replace: 'return 2;',
          contextBefore: 'function two() {',
        },
      ],
    });
    assert.equal(disambig.ok, true);
    const updated = await readFile(filePath, 'utf8');
    assert.ok(updated.includes('function one() {\n  return 0;'));
    assert.ok(updated.includes('function two() {\n  return 2;'));
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('delete_file and /undo restore deleted file exactly', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'trikly-patch-del-'));
  try {
    const filePath = path.join(tmp, 'gone.txt');
    await writeFile(filePath, 'precious data\n', 'utf8');

    const { ctx, checkpoints } = await makeCtx(tmp);
    checkpoints.beginTurn('delete test');
    const res = await deleteFileTool(ctx, { path: 'gone.txt' });
    assert.equal(res.ok, true);
    assert.equal(await exists(filePath), false);

    const cp = checkpoints.endTurn();
    assert.ok(cp);
    const restored = await checkpoints.restoreCheckpoint(cp.id);
    assert.equal(restored.ok, true);
    assert.equal(await readFile(filePath, 'utf8'), 'precious data\n');
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('rename_file and /undo restore original file and remove destination', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'trikly-patch-ren-'));
  try {
    const src = path.join(tmp, 'old.ts');
    const dst = path.join(tmp, 'nested', 'new.ts');
    await writeFile(src, 'export const v = 42;\n', 'utf8');

    const { ctx, checkpoints } = await makeCtx(tmp);
    checkpoints.beginTurn('rename test');
    const res = await renameFileTool(ctx, { from: 'old.ts', to: 'nested/new.ts' });
    assert.equal(res.ok, true);
    assert.equal(await exists(src), false);
    assert.equal(await readFile(dst, 'utf8'), 'export const v = 42;\n');

    const cp = checkpoints.endTurn();
    assert.ok(cp);
    const restored = await checkpoints.restoreCheckpoint(cp.id);
    assert.equal(restored.ok, true);
    assert.equal(await exists(dst), false);
    assert.equal(await readFile(src, 'utf8'), 'export const v = 42;\n');
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('multi-file apply_patch executes all ops and /undo reverts everything', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'trikly-patch-multi-'));
  try {
    await writeFile(path.join(tmp, 'edit.ts'), 'const x = 1;\n', 'utf8');
    await writeFile(path.join(tmp, 'drop.ts'), 'old file\n', 'utf8');
    await writeFile(path.join(tmp, 'move.ts'), 'moved content\n', 'utf8');

    const { ctx, checkpoints } = await makeCtx(tmp);
    checkpoints.beginTurn('multi-file batch');
    const res = await applyPatch(ctx, [
      { type: 'create_file', path: 'added.ts', content: 'new content\n' },
      {
        type: 'edit_file',
        path: 'edit.ts',
        hunks: [{ search: 'const x = 1;', replace: 'const x = 99;' }],
      },
      { type: 'delete_file', path: 'drop.ts' },
      { type: 'rename_file', from: 'move.ts', to: 'moved.ts' },
    ]);

    assert.equal(res.ok, true);
    assert.equal(res.appliedFiles.length, 4);
    assert.equal(await exists(path.join(tmp, 'added.ts')), true);
    assert.equal(await readFile(path.join(tmp, 'edit.ts'), 'utf8'), 'const x = 99;\n');
    assert.equal(await exists(path.join(tmp, 'drop.ts')), false);
    assert.equal(await exists(path.join(tmp, 'move.ts')), false);
    assert.equal(await readFile(path.join(tmp, 'moved.ts'), 'utf8'), 'moved content\n');

    const cp = checkpoints.endTurn();
    assert.ok(cp);
    const restored = await checkpoints.restoreCheckpoint(cp.id);
    assert.equal(restored.ok, true);
    assert.equal(await exists(path.join(tmp, 'added.ts')), false);
    assert.equal(await readFile(path.join(tmp, 'edit.ts'), 'utf8'), 'const x = 1;\n');
    assert.equal(await readFile(path.join(tmp, 'drop.ts'), 'utf8'), 'old file\n');
    assert.equal(await readFile(path.join(tmp, 'move.ts'), 'utf8'), 'moved content\n');
    assert.equal(await exists(path.join(tmp, 'moved.ts')), false);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('apply_patch rejects invalid second hunk without writing and rolls back mid-write failures', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'trikly-patch-rb-'));
  try {
    await writeFile(path.join(tmp, 'a.ts'), 'const a = 1;\n', 'utf8');
    await writeFile(path.join(tmp, 'b.ts'), 'const b = 1;\n', 'utf8');

    const { ctx } = await makeCtx(tmp);

    // Dry-run failure on second op: nothing written.
    const dryFail = await applyPatch(ctx, [
      {
        type: 'edit_file',
        path: 'a.ts',
        hunks: [{ search: 'const a = 1;', replace: 'const a = 2;' }],
      },
      {
        type: 'edit_file',
        path: 'b.ts',
        hunks: [{ search: 'DOES NOT EXIST', replace: 'x' }],
      },
    ]);
    assert.equal(dryFail.ok, false);
    assert.equal(await readFile(path.join(tmp, 'a.ts'), 'utf8'), 'const a = 1;\n');
    assert.equal(await readFile(path.join(tmp, 'b.ts'), 'utf8'), 'const b = 1;\n');

    // Duplicate target conflict in same patch: rejected.
    const dupTarget = await applyPatch(ctx, [
      { type: 'create_file', path: 'c.ts', content: '1' },
      { type: 'delete_file', path: 'c.ts' },
    ]);
    assert.equal(dupTarget.ok, false);
    assert.ok(dupTarget.output.includes('Conflitto'));

    // Mid-write failure via beforeWriteHook on op #2 rolls back op #1 and op #0.
    const midFail = await applyPatch(
      ctx,
      [
        { type: 'create_file', path: 'new1.ts', content: 'temp\n' },
        {
          type: 'edit_file',
          path: 'a.ts',
          hunks: [{ search: 'const a = 1;', replace: 'const a = 999;' }],
        },
        {
          type: 'edit_file',
          path: 'b.ts',
          hunks: [{ search: 'const b = 1;', replace: 'const b = 999;' }],
        },
      ],
      {
        beforeWriteHook: async (idx) => {
          if (idx === 2) {
            throw new Error('simulated disk error');
          }
        },
      },
    );
    assert.equal(midFail.ok, false);
    assert.equal(midFail.rolledBack, true);
    assert.equal(await exists(path.join(tmp, 'new1.ts')), false);
    assert.equal(await readFile(path.join(tmp, 'a.ts'), 'utf8'), 'const a = 1;\n');
    assert.equal(await readFile(path.join(tmp, 'b.ts'), 'utf8'), 'const b = 1;\n');
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('external concurrent modification triggers conflict error and rolls back earlier writes', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'trikly-patch-conflict-'));
  try {
    await writeFile(path.join(tmp, 'first.ts'), 'const f = 1;\n', 'utf8');
    await writeFile(path.join(tmp, 'second.ts'), 'const s = 1;\n', 'utf8');

    const { ctx } = await makeCtx(tmp);

    const res = await applyPatch(
      ctx,
      [
        {
          type: 'edit_file',
          path: 'first.ts',
          hunks: [{ search: 'const f = 1;', replace: 'const f = 2;' }],
        },
        {
          type: 'edit_file',
          path: 'second.ts',
          hunks: [{ search: 'const s = 1;', replace: 'const s = 2;' }],
        },
      ],
      {
        beforeWriteHook: async (idx) => {
          if (idx === 1) {
            // Simulate another process editing second.ts concurrently.
            await writeFile(
              path.join(tmp, 'second.ts'),
              'const s = 12345; // external edit\n',
              'utf8',
            );
          }
        },
      },
    );

    assert.equal(res.ok, false);
    assert.equal(res.rolledBack, true);
    assert.ok(res.output.includes('modificato esternamente'));
    // first.ts must be rolled back to original content
    assert.equal(await readFile(path.join(tmp, 'first.ts'), 'utf8'), 'const f = 1;\n');
    // external edit on second.ts must be preserved untouched
    assert.equal(
      await readFile(path.join(tmp, 'second.ts'), 'utf8'),
      'const s = 12345; // external edit\n',
    );
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('symlinks, external paths, and sensitive files are blocked before reading content', async () => {
  const base = await mkdtemp(path.join(os.tmpdir(), 'trikly-patch-sec-'));
  const workspace = path.join(base, 'repo');
  const outside = path.join(base, 'outside');
  try {
    await mkdir(workspace, { recursive: true });
    await mkdir(outside, { recursive: true });

    const envSecret = 'sk-proj-patch-secret-never-leak-999';
    await writeFile(path.join(workspace, '.env'), `API_KEY=${envSecret}\n`, 'utf8');
    await writeFile(path.join(outside, 'ext.txt'), 'outside data\n', 'utf8');
    await symlink(path.join(workspace, '.env'), path.join(workspace, 'alias.txt'));
    await symlink(path.join(outside, 'ext.txt'), path.join(workspace, 'escape.txt'));

    const { ctx } = await makeCtx(workspace, { mode: 'auto' });

    // External relative path
    const extRel = await createFileTool(ctx, { path: '../evil.txt', content: 'x' });
    assert.equal(extRel.ok, false);

    // Symlink pointing outside workspace
    const esc = await editFileTool(ctx, {
      path: 'escape.txt',
      hunks: [{ search: 'outside', replace: 'pwned' }],
    });
    assert.equal(esc.ok, false);

    // Symlink pointing to .env
    const alias = await deleteFileTool(ctx, { path: 'alias.txt' });
    assert.equal(alias.ok, false);
    assert.equal(alias.diff, undefined);
    assert.equal(await exists(path.join(workspace, '.env')), true);

    // Direct .env edit/create/rename/delete
    const directEnv = await editFileTool(ctx, {
      path: '.env',
      hunks: [{ search: envSecret, replace: 'x' }],
    });
    assert.equal(directEnv.ok, false);
    assert.equal(directEnv.diff, undefined);
    assert.equal(directEnv.output.includes(envSecret), false);

    const renameToEnv = await renameFileTool(ctx, { from: 'a.txt', to: '.env' });
    assert.equal(renameToEnv.ok, false);

    const createSecrets = await createFileTool(ctx, {
      path: 'secrets.json',
      content: '{}',
    });
    assert.equal(createSecrets.ok, false);
    assert.equal(createSecrets.diff, undefined);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('rejected approval and plan mode block all mutations with zero disk changes', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'trikly-patch-perm-'));
  try {
    const filePath = path.join(tmp, 'keep.ts');
    await writeFile(filePath, 'original\n', 'utf8');

    // Manual mode where user rejects approval
    let asked = 0;
    const { ctx: manualCtx } = await makeCtx(tmp, {
      mode: 'manual',
      requestApproval: async () => {
        asked += 1;
        return false;
      },
    });
    const rejected = await applyPatch(manualCtx, [
      { type: 'create_file', path: 'nope.ts', content: 'x' },
      {
        type: 'edit_file',
        path: 'keep.ts',
        hunks: [{ search: 'original', replace: 'changed' }],
      },
    ]);
    assert.equal(rejected.ok, false);
    assert.equal(asked, 1);
    assert.equal(await exists(path.join(tmp, 'nope.ts')), false);
    assert.equal(await readFile(filePath, 'utf8'), 'original\n');

    // Plan mode denies immediately without even asking
    let askedPlan = 0;
    const { ctx: planCtx } = await makeCtx(tmp, {
      mode: 'plan',
      requestApproval: async () => {
        askedPlan += 1;
        return true;
      },
    });
    const planRes = await deleteFileTool(planCtx, { path: 'keep.ts' });
    assert.equal(planRes.ok, false);
    assert.equal(askedPlan, 0);
    assert.equal(planRes.diff, undefined);
    assert.equal(await exists(filePath), true);

    // acceptEdits mode still asks for delete_file
    let askedDel = 0;
    const { ctx: acceptCtx } = await makeCtx(tmp, {
      mode: 'acceptEdits',
      requestApproval: async () => {
        askedDel += 1;
        return false;
      },
    });
    const delRes = await deleteFileTool(acceptCtx, { path: 'keep.ts' });
    assert.equal(delRes.ok, false);
    assert.equal(askedDel, 1);
    assert.equal(await exists(filePath), true);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('C2: /undo refuses to overwrite external edits and preserves backups, legacy checkpoints still work', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'trikly-c2-'));
  try {
    const editedPath = path.join(tmp, 'edited.ts');
    await writeFile(editedPath, 'v1\n', 'utf8');

    const { ctx, checkpoints } = await makeCtx(tmp);
    checkpoints.beginTurn('edit and create');
    await editFileTool(ctx, {
      path: 'edited.ts',
      hunks: [{ search: 'v1', replace: 'v2' }],
    });
    await createFileTool(ctx, { path: 'created.ts', content: 'from trikly\n' });
    const cp = checkpoints.endTurn();
    assert.ok(cp);

    // User externally modifies both files AFTER the turn.
    await writeFile(editedPath, 'v3-user-edit\n', 'utf8');
    await writeFile(path.join(tmp, 'created.ts'), 'user-edited-new-file\n', 'utf8');

    const res = await checkpoints.restoreCheckpoint(cp.id);
    assert.equal(res.ok, false);
    assert.ok(res.conflicts && res.conflicts.length === 2);
    // Neither file destroyed!
    assert.equal(await readFile(editedPath, 'utf8'), 'v3-user-edit\n');
    assert.equal(await readFile(path.join(tmp, 'created.ts'), 'utf8'), 'user-edited-new-file\n');
    // Backup checkpoint is preserved!
    const remaining = await checkpoints.listCheckpoints();
    assert.ok(remaining.some((c) => c.id === cp.id));

    // Legacy checkpoint (without kind or afterSha256) still restores cleanly.
    const legacyDir = path.join(tmp, '.trikly', 'checkpoints', 'legacy-001');
    await mkdir(legacyDir, { recursive: true });
    await writeFile(path.join(tmp, 'legacy.txt'), 'new\n', 'utf8');
    await writeFile(path.join(legacyDir, '0.bak'), 'legacy-original\n', 'utf8');
    const legacyMeta = {
      id: 'legacy-001',
      label: 'legacy',
      createdAt: new Date().toISOString(),
      files: [{ filePath: 'legacy.txt', backupFile: '0.bak' }],
    };
    const indexPath = path.join(tmp, '.trikly', 'checkpoints', 'index.json');
    const index = JSON.parse(await readFile(indexPath, 'utf8'));
    index.push(legacyMeta);
    await writeFile(indexPath, JSON.stringify(index, null, 2), 'utf8');

    const legacyRes = await checkpoints.restoreCheckpoint('legacy-001');
    assert.equal(legacyRes.ok, true);
    assert.equal(await readFile(path.join(tmp, 'legacy.txt'), 'utf8'), 'legacy-original\n');
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('C3: strict runtime validation rejects null, unknown types, and malformed ops', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'trikly-c3-'));
  try {
    const { ctx } = await makeCtx(tmp);

    for (const bad of [
      null,
      [],
      [null],
      [{ type: 'chmod', path: 'a.ts' }],
      [{ type: 'create_file', path: 'a.ts' }],
      [{ type: 'edit_file', path: 'a.ts', hunks: [] }],
      [{ type: 'edit_file', path: 'a.ts', hunks: [{ search: '', replace: 'x' }] }],
      [{ type: 'rename_file', from: 'a.ts' }],
      [{ type: 'delete_file', path: '' }],
    ]) {
      assert.equal(validatePatchOperations(bad).ok, false);
      const res = await applyPatch(ctx, bad);
      assert.equal(res.ok, false);
      assert.ok(res.output.includes('Patch non valida'));
    }

    // End-to-end parseToolCalls -> executeTool with unknown op type fails cleanly.
    const calls = parseToolCalls(
      '```trikly-tool\n{"name":"apply_patch","args":{"operations":[{"type":"unknown_op","path":"x.ts"}]}}\n```',
    );
    assert.equal(calls.length, 1);
    const execRes = await executeTool(calls[0], ctx);
    assert.equal(execRes.ok, false);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('I1: binary files are rejected by edit_file and preserved byte-for-byte on delete/rename/undo', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'trikly-i1-bin-'));
  try {
    const rawBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0xfe, 0x80]);
    const binPath = path.join(tmp, 'image.png');
    await writeFile(binPath, rawBytes);

    const { ctx, checkpoints } = await makeCtx(tmp);

    // edit_file must reject binary files
    const editRes = await editFileTool(ctx, {
      path: 'image.png',
      hunks: [{ search: 'PNG', replace: 'JPG' }],
    });
    assert.equal(editRes.ok, false);
    assert.ok(editRes.output.includes('binario'));

    // delete_file + /undo preserves exact bytes
    checkpoints.beginTurn('delete binary');
    const delRes = await deleteFileTool(ctx, { path: 'image.png' });
    assert.equal(delRes.ok, true);
    const delCp = checkpoints.endTurn();
    const undoDel = await checkpoints.restoreCheckpoint(delCp.id);
    assert.equal(undoDel.ok, true);
    assert.equal(Buffer.compare(await readFile(binPath), rawBytes), 0);

    // rename_file + /undo preserves exact bytes
    checkpoints.beginTurn('rename binary');
    const renRes = await renameFileTool(ctx, { from: 'image.png', to: 'moved.png' });
    assert.equal(renRes.ok, true);
    assert.equal(Buffer.compare(await readFile(path.join(tmp, 'moved.png')), rawBytes), 0);
    const renCp = checkpoints.endTurn();
    const undoRen = await checkpoints.restoreCheckpoint(renCp.id);
    assert.equal(undoRen.ok, true);
    assert.equal(await exists(path.join(tmp, 'moved.png')), false);
    assert.equal(Buffer.compare(await readFile(binPath), rawBytes), 0);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('I2: clean rollback removes transaction checkpoint entries; failed rollback preserves backups', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'trikly-i2-rb-'));
  try {
    await writeFile(path.join(tmp, 'a.ts'), 'const a = 1;\n', 'utf8');
    await writeFile(path.join(tmp, 'b.ts'), 'const b = 1;\n', 'utf8');

    const { ctx, checkpoints } = await makeCtx(tmp);
    checkpoints.beginTurn('clean rollback');
    const cleanFail = await applyPatch(
      ctx,
      [
        {
          type: 'edit_file',
          path: 'a.ts',
          hunks: [{ search: 'const a = 1;', replace: 'const a = 2;' }],
        },
        {
          type: 'edit_file',
          path: 'b.ts',
          hunks: [{ search: 'const b = 1;', replace: 'const b = 2;' }],
        },
      ],
      {
        beforeWriteHook: async (idx) => {
          if (idx === 1) throw new Error('boom mid-write');
        },
      },
    );
    assert.equal(cleanFail.ok, false);
    assert.equal(cleanFail.rolledBack, true);
    assert.equal(checkpoints.endTurn(), null);
    assert.equal((await checkpoints.listCheckpoints()).length, 0);

    // Simulate rollback failure by replacing a.ts with a directory before failure on b.ts
    checkpoints.beginTurn('failed rollback');
    const hardFail = await applyPatch(
      ctx,
      [
        {
          type: 'edit_file',
          path: 'a.ts',
          hunks: [{ search: 'const a = 1;', replace: 'const a = 9;' }],
        },
        {
          type: 'edit_file',
          path: 'b.ts',
          hunks: [{ search: 'const b = 1;', replace: 'const b = 9;' }],
        },
      ],
      {
        beforeWriteHook: async (idx) => {
          if (idx === 1) {
            await rm(path.join(tmp, 'a.ts'));
            await mkdir(path.join(tmp, 'a.ts'));
            throw new Error('force rollback error');
          }
        },
      },
    );
    assert.equal(hardFail.ok, false);
    assert.equal(hardFail.rolledBack, false);
    assert.ok(hardFail.rollbackErrors && hardFail.rollbackErrors.length > 0);
    // Checkpoint backup MUST still be preserved!
    const kept = checkpoints.endTurn();
    assert.ok(kept);
    assert.ok((await checkpoints.listCheckpoints()).some((c) => c.id === kept.id));
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('I3, I4, I5: sensitive files denied in manual/acceptEdits, internal symlinks blocked, case-insensitive collisions rejected', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'trikly-i345-'));
  try {
    const secretVal = 'sk-proj-manual-mode-secret-12345';
    await writeFile(path.join(tmp, '.env'), `KEY=${secretVal}\n`, 'utf8');
    await writeFile(path.join(tmp, 'real.ts'), 'export const r = 1;\n', 'utf8');
    await symlink(path.join(tmp, 'real.ts'), path.join(tmp, 'link.ts'));

    // I3: manual and acceptEdits must deny .env without reading or generating diff
    for (const mode of ['manual', 'acceptEdits']) {
      let prompted = 0;
      const { ctx } = await makeCtx(tmp, {
        mode,
        requestApproval: async () => {
          prompted += 1;
          return true;
        },
      });
      const res = await editFileTool(ctx, {
        path: '.env',
        hunks: [{ search: secretVal, replace: 'x' }],
      });
      assert.equal(res.ok, false);
      assert.equal(res.diff, undefined);
      assert.equal(prompted, 0);
      assert.equal(res.output.includes(secretVal), false);
    }

    const { ctx } = await makeCtx(tmp, { mode: 'auto' });

    // I4: internal symlink cannot be deleted, renamed, or edited (real.ts untouched)
    const delLink = await deleteFileTool(ctx, { path: 'link.ts' });
    assert.equal(delLink.ok, false);
    assert.ok(delLink.output.includes('symlink'));
    assert.equal(await exists(path.join(tmp, 'real.ts')), true);

    const renLink = await renameFileTool(ctx, { from: 'link.ts', to: 'other.ts' });
    assert.equal(renLink.ok, false);
    assert.ok(renLink.output.includes('symlink'));
    assert.equal(await exists(path.join(tmp, 'real.ts')), true);

    const editLink = await editFileTool(ctx, {
      path: 'link.ts',
      hunks: [{ search: '1', replace: '2' }],
    });
    assert.equal(editLink.ok, false);
    assert.equal(await readFile(path.join(tmp, 'real.ts'), 'utf8'), 'export const r = 1;\n');

    // I5: case-insensitive collision rejected
    const collision = await applyPatch(
      ctx,
      [
        { type: 'create_file', path: 'src/App.ts', content: 'A' },
        { type: 'create_file', path: 'src/app.ts', content: 'B' },
      ],
      { caseInsensitive: true },
    );
    assert.equal(collision.ok, false);
    assert.ok(collision.output.includes('Conflitto'));

    const renameCollision = await applyPatch(
      ctx,
      [{ type: 'rename_file', from: 'real.ts', to: 'REAL.ts' }],
      { caseInsensitive: true },
    );
    assert.equal(renameCollision.ok, false);
    assert.ok(renameCollision.output.includes('Conflitto'));
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('E2E: parseToolCalls -> executeTool executes all 5 patch tools accurately', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'trikly-e2e-tools-'));
  try {
    const { ctx } = await makeCtx(tmp, { mode: 'auto' });
    const responseText = [
      '```trikly-tool',
      '{"name":"create_file","args":{"path":"demo.ts","content":"const a = 1;\\nconst b = 2;\\n"}}',
      '```',
      '```trikly-tool',
      '{"name":"edit_file","args":{"path":"demo.ts","hunks":[{"search":"const a = 1;","replace":"const a = 10;"}]}}',
      '```',
      '```trikly-tool',
      '{"name":"rename_file","args":{"from":"demo.ts","to":"demo2.ts"}}',
      '```',
      '```trikly-tool',
      '{"name":"delete_file","args":{"path":"demo2.ts"}}',
      '```',
      '```trikly-tool',
      '{"name":"apply_patch","args":{"operations":[{"type":"create_file","path":"final.ts","content":"ok\\n"}]}}',
      '```',
    ].join('\n');

    const calls = parseToolCalls(responseText);
    assert.equal(calls.length, 5);
    for (const call of calls) {
      const res = await executeTool(call, ctx);
      assert.equal(res.ok, true, `Tool ${call.name} failed: ${res.output}`);
    }
    assert.equal(await exists(path.join(tmp, 'demo.ts')), false);
    assert.equal(await exists(path.join(tmp, 'demo2.ts')), false);
    assert.equal(await readFile(path.join(tmp, 'final.ts'), 'utf8'), 'ok\n');
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

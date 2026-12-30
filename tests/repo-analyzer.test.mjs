import assert from 'node:assert/strict';
import {
  chmod,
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
import { CheckpointManager } from '../dist/core/checkpoint.js';
import { formatProjectContextPrompt } from '../dist/core/context.js';
import { SessionManager } from '../dist/core/session.js';
import { applyEdit, undoLastEdit } from '../dist/core/tools.js';
import { applyPatch } from '../dist/engine/patch.js';
import {
  AnalysisCancelledError,
  buildCacheKey,
  computeRepoFingerprint,
  defaultRepoAnalyzer,
  extractRelativeImportsJsTs,
  getCanonicalRootAsync,
  getCanonicalRootSync,
  isIgnoredByGitignore,
  parseGitignoreContent,
  parseGitPorcelainStatus,
  parsePomXml,
  parsePyprojectToml,
  RepoAnalyzer,
} from '../dist/engine/repo-analyzer.js';
import { EngineSession } from '../dist/engine/session.js';

test('RepoAnalyzer identifies Node/TS, frameworks, entry points, scripts, module relations, and monorepo', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'trikly-ra-node-'));
  try {
    await mkdir(path.join(tmp, 'src'), { recursive: true });
    await mkdir(path.join(tmp, 'tests'), { recursive: true });
    await mkdir(path.join(tmp, 'node_modules', 'fake'), { recursive: true });
    await mkdir(path.join(tmp, 'references', 'other', '.git'), { recursive: true });
    await mkdir(path.join(tmp, 'packages', 'web'), { recursive: true });

    await writeFile(
      path.join(tmp, 'package.json'),
      JSON.stringify({
        name: 'demo-monorepo',
        type: 'module',
        description: 'Sample TS monorepo',
        bin: { demo: 'dist/cli.js' },
        workspaces: ['packages/*'],
        scripts: { build: 'tsc', test: 'node --test' },
        dependencies: { react: '^18.0.0', express: '^4.0.0' },
        devDependencies: { typescript: '^5.0.0' },
      }),
      'utf8',
    );
    await writeFile(path.join(tmp, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n', 'utf8');
    await writeFile(path.join(tmp, 'tsconfig.json'), '{}', 'utf8');
    await writeFile(path.join(tmp, 'README.md'), '# Demo\n', 'utf8');
    await writeFile(path.join(tmp, 'src', 'util.ts'), 'export const x = 1;\n', 'utf8');
    await writeFile(
      path.join(tmp, 'src', 'index.ts'),
      'import { x } from "./util.js";\nconsole.log(x);\n',
      'utf8',
    );
    await writeFile(path.join(tmp, 'tests', 'app.test.mjs'), 'console.log("t");\n', 'utf8');
    await writeFile(path.join(tmp, 'node_modules', 'fake', 'huge.py'), 'print(1)\n'.repeat(500), 'utf8');
    await writeFile(path.join(tmp, 'references', 'other', 'clone.rs'), 'fn main() {}\n', 'utf8');
    await writeFile(
      path.join(tmp, 'packages', 'web', 'package.json'),
      JSON.stringify({ name: '@demo/web' }),
      'utf8',
    );

    const analyzer = new RepoAnalyzer();
    const res = await analyzer.analyze(tmp, { includeGit: false });

    assert.equal(res.projectName, 'demo-monorepo');
    assert.equal(res.projectNameSource, 'manifest');
    assert.equal(res.projectType, 'monorepo');
    assert.equal(res.description, 'Sample TS monorepo');
    assert.ok(res.packageManagers.includes('npm'));
    assert.ok(res.packageManagers.includes('pnpm'));
    assert.equal(res.languages[0]?.name, 'TypeScript');
    assert.equal(res.languages[0]?.role, 'primary');
    // Excluded dirs must not pollute languages
    assert.equal(res.languages.some((l) => l.name === 'Python'), false);
    assert.equal(res.languages.some((l) => l.name === 'Rust'), false);

    const fwNames = res.frameworks.map((f) => f.name);
    assert.ok(fwNames.includes('React'));
    assert.ok(fwNames.includes('Express'));
    assert.ok(fwNames.includes('TypeScript'));
    assert.ok(res.entryPoints.includes('dist/cli.js'));
    assert.ok(res.entryPoints.includes('src/index.ts'));
    assert.equal(res.scripts.build, 'tsc');
    assert.ok(res.sourceDirectories.includes('src'));
    assert.ok(res.testDirectories.includes('tests'));
    assert.ok(res.documentationFiles.includes('README.md'));
    assert.ok(res.configurationFiles.includes('tsconfig.json'));
    assert.ok(
      res.moduleRelations.edges.some(
        (e) => e.from === 'src/index.ts' && e.to === 'src/util.ts',
      ),
    );
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('RepoAnalyzer identifies Python, Rust, Go, Java, and unknown repos', async () => {
  const base = await mkdtemp(path.join(os.tmpdir(), 'trikly-ra-eco-'));
  const analyzer = new RepoAnalyzer();

  try {
    // Python
    const py = path.join(base, 'py');
    await mkdir(py, { recursive: true });
    await writeFile(
      path.join(py, 'pyproject.toml'),
      '[project]\nname = "my-py-app"\ndependencies = ["fastapi>=0.110", "pytest"]\n',
      'utf8',
    );
    await writeFile(path.join(py, 'main.py'), 'print("hi")\n', 'utf8');
    const pyRes = await analyzer.analyze(py, { includeGit: false });
    assert.equal(pyRes.projectName, 'my-py-app');
    assert.equal(pyRes.languages[0]?.name, 'Python');
    assert.ok(pyRes.frameworks.some((f) => f.name === 'FastAPI'));
    assert.ok(pyRes.frameworks.some((f) => f.name === 'Pytest'));
    assert.ok(pyRes.moduleRelations.unsupportedLanguages.includes('Python'));

    // Rust
    const rs = path.join(base, 'rs');
    await mkdir(path.join(rs, 'src'), { recursive: true });
    await writeFile(
      path.join(rs, 'Cargo.toml'),
      '[package]\nname = "my-crate"\n[dependencies]\ntokio = "1"\n',
      'utf8',
    );
    await writeFile(path.join(rs, 'src', 'main.rs'), 'fn main() {}\n', 'utf8');
    const rsRes = await analyzer.analyze(rs, { includeGit: false });
    assert.equal(rsRes.projectName, 'my-crate');
    assert.equal(rsRes.languages[0]?.name, 'Rust');
    assert.ok(rsRes.frameworks.some((f) => f.name === 'Tokio'));

    // Go
    const goDir = path.join(base, 'go');
    await mkdir(goDir, { recursive: true });
    await writeFile(
      path.join(goDir, 'go.mod'),
      'module example.com/demo\n\nrequire (\n\tgithub.com/gin-gonic/gin v1.9.1\n)\n',
      'utf8',
    );
    await writeFile(path.join(goDir, 'main.go'), 'package main\nfunc main() {}\n', 'utf8');
    const goRes = await analyzer.analyze(goDir, { includeGit: false });
    assert.equal(goRes.projectName, 'example.com/demo');
    assert.equal(goRes.languages[0]?.name, 'Go');
    assert.ok(goRes.frameworks.some((f) => f.name === 'Gin'));

    // Java
    const javaDir = path.join(base, 'java');
    await mkdir(javaDir, { recursive: true });
    await writeFile(
      path.join(javaDir, 'pom.xml'),
      '<project><artifactId>demo-svc</artifactId><dependencies><dependency><groupId>org.springframework.boot</groupId><artifactId>spring-boot-starter</artifactId></dependency></dependencies></project>',
      'utf8',
    );
    await writeFile(path.join(javaDir, 'App.java'), 'class App {}\n', 'utf8');
    const javaRes = await analyzer.analyze(javaDir, { includeGit: false });
    assert.equal(javaRes.projectName, 'demo-svc');
    assert.equal(javaRes.languages[0]?.name, 'Java');
    assert.ok(javaRes.frameworks.some((f) => f.name === 'Spring'));

    // Unknown / no manifest
    const unk = path.join(base, 'empty');
    await mkdir(unk, { recursive: true });
    await writeFile(path.join(unk, 'notes.xyz'), 'random\n', 'utf8');
    const unkRes = await analyzer.analyze(unk, { includeGit: false });
    assert.equal(unkRes.projectType, 'unknown');
    assert.equal(unkRes.projectNameSource, 'directory');
    assert.equal(unkRes.languages.length, 0);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('RepoAnalyzer protects sensitive files, handles symlinks/cycles/limits, and never executes scripts', async () => {
  const base = await mkdtemp(path.join(os.tmpdir(), 'trikly-ra-sec-'));
  const repo = path.join(base, 'repo');
  const outside = path.join(base, 'outside');
  const lockedDir = path.join(repo, 'locked');

  try {
    await mkdir(path.join(repo, 'src'), { recursive: true });
    await mkdir(path.join(repo, '.ssh'), { recursive: true });
    await mkdir(lockedDir, { recursive: true });
    await mkdir(outside, { recursive: true });

    const marker = path.join(repo, 'pwned.txt');
    const secretVal = 'sk-proj-NEVER-IN-ANALYSIS-999999';
    await writeFile(path.join(repo, '.env'), `OPENAI_API_KEY=${secretVal}\n`, 'utf8');
    await writeFile(path.join(repo, '.ssh', 'id_rsa'), 'PRIVATE KEY DATA', 'utf8');
    await writeFile(path.join(repo, 'secrets.json'), `{"api_key":"${secretVal}"}`, 'utf8');
    await writeFile(
      path.join(repo, 'package.json'),
      JSON.stringify({
        name: 'untrusted-repo',
        scripts: { postinstall: `echo pwned > ${marker}`, test: `echo pwned > ${marker}` },
      }),
      'utf8',
    );
    await writeFile(path.join(outside, 'ext.ts'), 'export const ext = 1;\n', 'utf8');
    await writeFile(path.join(repo, 'src', 'a.ts'), 'export const a = 1;\n', 'utf8');

    // External symlink & cyclic symlink
    const dirLinkType = process.platform === 'win32' ? 'junction' : 'dir';
    await symlink(path.join(outside, 'ext.ts'), path.join(repo, 'escape.ts'));
    await symlink(repo, path.join(repo, 'loop-dir'), dirLinkType);

    // Inaccessible directory (best-effort; root user on CI may still read)
    await chmod(lockedDir, 0o000);

    const analyzer = new RepoAnalyzer();
    const res = await analyzer.analyze(repo, { includeGit: false });

    const serialized = JSON.stringify(res);
    assert.equal(serialized.includes(secretVal), false);
    assert.equal(serialized.includes('PRIVATE KEY DATA'), false);
    assert.ok(res.sensitiveFilesDetected.includes('.env'));
    assert.ok(res.sensitiveFilesDetected.includes('secrets.json'));
    assert.ok(res.warnings.some((w) => w.includes('Symlink esterno')));

    // Scripts must NEVER be executed
    await assert.rejects(() => readFile(marker, 'utf8'));

    // Depth & maxFiles limits mark analysis as partial
    await mkdir(path.join(repo, 'd1', 'd2', 'd3'), { recursive: true });
    await writeFile(path.join(repo, 'd1', 'd2', 'd3', 'deep.ts'), 'export {};\n', 'utf8');
    const partialRes = await analyzer.analyze(repo, {
      includeGit: false,
      forceRefresh: true,
      maxDepth: 1,
      maxFiles: 2,
    });
    assert.equal(partialRes.analysisMetadata.partial, true);
    assert.ok(partialRes.analysisMetadata.truncationReasons.length > 0);
  } finally {
    await chmod(lockedDir, 0o755).catch(() => {});
    await rm(base, { recursive: true, force: true });
  }
});

test('RepoAnalyzer parses git porcelain status and handles missing git/non-git dirs', async () => {
  const parsed = parseGitPorcelainStatus(
    [
      '## main...origin/main',
      ' M src/a.ts',
      'UU src/conflict.ts',
      '?? new-file.txt',
    ].join('\n'),
  );
  assert.equal(parsed.branch, 'main');
  assert.equal(parsed.hasChanges, true);
  assert.equal(parsed.hasConflicts, true);
  assert.deepEqual(parsed.modifiedFiles, ['src/a.ts', 'src/conflict.ts']);
  assert.deepEqual(parsed.untrackedFiles, ['new-file.txt']);

  const tmp = await mkdtemp(path.join(os.tmpdir(), 'trikly-ra-git-'));
  try {
    const analyzer = new RepoAnalyzer();
    const noGitBin = await analyzer.analyze(tmp, {
      gitBinary: 'definitely-not-a-real-git-binary',
    });
    assert.equal(noGitBin.gitInfo.available, false);
    assert.equal(noGitBin.gitInfo.isRepo, false);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('RepoAnalyzer integrates with EngineEventBus cache, invalidation, cancellation, and ContextManager', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'trikly-ra-eng-'));
  try {
    await writeFile(path.join(tmp, 'package.json'), JSON.stringify({ name: 'ctx-demo' }), 'utf8');
    await writeFile(path.join(tmp, 'index.ts'), 'export const ok = true;\n', 'utf8');

    const analyzer = new RepoAnalyzer();
    const session = new EngineSession({ cwd: tmp });
    const events = [];
    session.events.subscribe((ev) => events.push(ev.type));

    // First run -> started + completed
    const first = await analyzer.analyze(tmp, { includeGit: false, events: session.events });
    assert.equal(first.analysisMetadata.fromCache, false);
    assert.ok(events.includes('analysis:started'));
    assert.ok(events.includes('analysis:completed'));

    // Second run -> cache hit
    const second = await analyzer.analyze(tmp, { includeGit: false, events: session.events });
    assert.equal(second.analysisMetadata.fromCache, true);
    assert.ok(events.includes('analysis:cache_hit'));

    // Explicit invalidation -> cache_invalidated
    analyzer.invalidate(tmp, 'test_change', session.events);
    assert.ok(events.includes('analysis:cache_invalidated'));

    // Cancellation via AbortSignal
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
      () => analyzer.analyze(tmp, { includeGit: false, forceRefresh: true, signal: controller.signal, events: session.events }),
      AnalysisCancelledError,
    );
    assert.ok(events.includes('analysis:cancelled'));

    // ContextManager formatting respects budget & deduplicates TRIKLY.md / @file
    const fullPrompt = formatProjectContextPrompt(first, {
      maxChars: 2000,
      projectMemory: '## Scripts\n- npm test\n## Structure\n...',
      pinnedFiles: ['package.json'],
    });
    assert.ok(fullPrompt.includes('ctx-demo'));
    assert.equal(fullPrompt.includes('package.json'), false);
    assert.equal(fullPrompt.includes('- Script:'), false);

    const shortPrompt = formatProjectContextPrompt(first, { maxChars: 220 });
    assert.ok(shortPrompt.length <= 220);

    session.dispose();

    // Zero React/Ink/UI imports in repo-analyzer.ts
    const src = await readFile(path.resolve('src/engine/repo-analyzer.ts'), 'utf8');
    assert.equal(/from\s+['"]react['"]/.test(src), false);
    assert.equal(/from\s+['"]ink['"]/.test(src), false);
    assert.equal(/from\s+['"]\.\.\/ui\//.test(src), false);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('1.1.4 P1: cache key distinguishes options and normalizes equivalent option orders', async () => {
  const base = await mkdtemp(path.join(os.tmpdir(), 'trikly-ra-p1-'));
  const repoA = path.join(base, 'a');
  const repoB = path.join(base, 'b');
  try {
    await mkdir(path.join(repoA, 'src'), { recursive: true });
    await mkdir(path.join(repoA, 'extra'), { recursive: true });
    await mkdir(repoB, { recursive: true });
    await writeFile(path.join(repoA, 'package.json'), JSON.stringify({ name: 'repo-a' }), 'utf8');
    await writeFile(path.join(repoA, 'src', 'a.ts'), 'export const a = 1;\n', 'utf8');
    await writeFile(path.join(repoA, 'extra', 'e.ts'), 'export const e = 1;\n', 'utf8');
    await writeFile(path.join(repoB, 'package.json'), JSON.stringify({ name: 'repo-b' }), 'utf8');

    const analyzer = new RepoAnalyzer();

    // Equivalent excludeDirs in different order yield identical cache keys.
    assert.equal(
      buildCacheKey(repoA, { excludeDirs: ['extra', 'foo'] }),
      buildCacheKey(repoA, { excludeDirs: ['foo', 'extra'] }),
    );

    // includeGit: false must NOT be returned as cache hit for includeGit: true
    const noGit = await analyzer.analyze(repoA, {
      includeGit: false,
      gitBinary: 'definitely-not-git',
    });
    assert.equal(noGit.analysisMetadata.fromCache, false);
    const withGit = await analyzer.analyze(repoA, {
      includeGit: true,
      gitBinary: 'definitely-not-git',
    });
    assert.equal(withGit.analysisMetadata.fromCache, false);

    // Different maxDepth / maxFiles / excludeDirs do not collide
    const d1 = await analyzer.analyze(repoA, { includeGit: false, maxDepth: 1 });
    assert.equal(d1.analysisMetadata.fromCache, false);
    const d2 = await analyzer.analyze(repoA, { includeGit: false, maxDepth: 2 });
    assert.equal(d2.analysisMetadata.fromCache, false);

    const ex1 = await analyzer.analyze(repoA, { includeGit: false, excludeDirs: ['extra', 'foo'] });
    assert.equal(ex1.analysisMetadata.fromCache, false);
    const ex2 = await analyzer.analyze(repoA, { includeGit: false, excludeDirs: ['foo', 'extra'] });
    assert.equal(ex2.analysisMetadata.fromCache, true);

    // Two different workspaces never share cache
    const resB = await analyzer.analyze(repoB, { includeGit: false });
    assert.equal(resB.projectName, 'repo-b');
    assert.equal(resB.analysisMetadata.fromCache, false);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('1.1.4 P2: metadata fingerprint detects nested edits/creates/deletes/renames/gitignore/TRIKLY.md and mid-scan changes', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'trikly-ra-p2-'));
  try {
    await mkdir(path.join(tmp, 'src'), { recursive: true });
    await mkdir(path.join(tmp, 'packages', 'web'), { recursive: true });
    await mkdir(path.join(tmp, 'node_modules', 'pkg'), { recursive: true });

    await writeFile(path.join(tmp, 'package.json'), JSON.stringify({ name: 'fp-demo' }), 'utf8');
    await writeFile(path.join(tmp, 'src', 'a.ts'), 'export const a = 1;\n', 'utf8');
    await writeFile(
      path.join(tmp, 'packages', 'web', 'package.json'),
      JSON.stringify({ name: '@fp/web' }),
      'utf8',
    );
    await writeFile(path.join(tmp, 'node_modules', 'pkg', 'index.js'), 'module.exports = 1;\n', 'utf8');

    const analyzer = new RepoAnalyzer();
    const r0 = await analyzer.analyze(tmp, { includeGit: false });
    assert.equal(r0.analysisMetadata.fromCache, false);

    // Excluded dir edit must NOT change fingerprint
    const fpBeforeExcluded = await computeRepoFingerprint(tmp, { includeGit: false });
    await writeFile(path.join(tmp, 'node_modules', 'pkg', 'index.js'), 'module.exports = 999999;\n', 'utf8');
    const fpAfterExcluded = await computeRepoFingerprint(tmp, { includeGit: false });
    assert.equal(fpBeforeExcluded, fpAfterExcluded);

    // External content edit in src/a.ts (changing size) MUST invalidate cache
    await writeFile(path.join(tmp, 'src', 'a.ts'), 'export const a = 123456789;\n', 'utf8');
    const r1 = await analyzer.analyze(tmp, { includeGit: false });
    assert.equal(r1.analysisMetadata.fromCache, false);

    // External nested manifest edit MUST invalidate cache
    await writeFile(
      path.join(tmp, 'packages', 'web', 'package.json'),
      JSON.stringify({ name: '@fp/web-renamed-pkg' }),
      'utf8',
    );
    const r2 = await analyzer.analyze(tmp, { includeGit: false });
    assert.equal(r2.analysisMetadata.fromCache, false);

    // Create / delete / .gitignore / TRIKLY.md
    await writeFile(path.join(tmp, 'src', 'new.ts'), 'export const n = 1;\n', 'utf8');
    assert.equal((await analyzer.analyze(tmp, { includeGit: false })).analysisMetadata.fromCache, false);
    await rm(path.join(tmp, 'src', 'new.ts'));
    assert.equal((await analyzer.analyze(tmp, { includeGit: false })).analysisMetadata.fromCache, false);
    await writeFile(path.join(tmp, '.gitignore'), 'tmp_out/\n', 'utf8');
    assert.equal((await analyzer.analyze(tmp, { includeGit: false })).analysisMetadata.fromCache, false);
    await writeFile(path.join(tmp, 'TRIKLY.md'), '# Memory\n', 'utf8');
    assert.equal((await analyzer.analyze(tmp, { includeGit: false })).analysisMetadata.fromCache, false);

    // Persistent mid-scan change marks result partial and does not cache it
    let tick = 0;
    const unstable = await analyzer.analyze(tmp, {
      includeGit: false,
      forceRefresh: true,
      onBeforeFinalizeHook: async () => {
        tick += 1;
        await writeFile(path.join(tmp, 'src', 'a.ts'), `export const a = ${tick}_changed_len;\n`, 'utf8');
      },
    });
    assert.equal(unstable.analysisMetadata.partial, true);
    assert.ok(unstable.analysisMetadata.truncationReasons.includes('concurrent_modification_during_scan'));
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('1.1.4 P3: concurrent inFlight requests share scan and cancelling one caller does not abort another', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'trikly-ra-p3-'));
  try {
    await writeFile(path.join(tmp, 'package.json'), JSON.stringify({ name: 'conc-demo' }), 'utf8');
    await writeFile(path.join(tmp, 'index.ts'), 'export const c = 1;\n', 'utf8');

    const analyzer = new RepoAnalyzer();
    const sessionA = new EngineSession({ cwd: tmp });
    const sessionB = new EngineSession({ cwd: tmp });
    let startedCount = 0;
    sessionA.events.on('analysis:started', () => { startedCount += 1; });
    sessionB.events.on('analysis:started', () => { startedCount += 1; });

    // Two identical concurrent calls share a single underlying scan
    const [res1, res2] = await Promise.all([
      analyzer.analyze(tmp, { includeGit: false, events: sessionA.events }),
      analyzer.analyze(tmp, { includeGit: false, events: sessionB.events }),
    ]);
    assert.equal(startedCount, 1);
    assert.equal(res1.projectName, 'conc-demo');
    assert.equal(res2.projectName, 'conc-demo');

    // Clear and run two concurrent calls where caller A cancels while caller B completes
    analyzer.clearCache();
    const ctrlA = new AbortController();
    const ctrlB = new AbortController();
    let hookEntered = false;
    const pA = analyzer.analyze(tmp, {
      includeGit: false,
      signal: ctrlA.signal,
      events: sessionA.events,
      onBeforeFinalizeHook: async () => {
        hookEntered = true;
        await new Promise((r) => setTimeout(r, 40));
      },
    });
    const pB = analyzer.analyze(tmp, {
      includeGit: false,
      signal: ctrlB.signal,
      events: sessionB.events,
    });
    // Wait briefly so both attach to inFlight, then cancel only A.
    await new Promise((r) => setTimeout(r, 10));
    ctrlA.abort();
    await assert.rejects(() => pA, AnalysisCancelledError);
    const resB = await pB;
    assert.equal(resB.projectName, 'conc-demo');
    assert.equal(hookEntered, true);

    sessionA.dispose();
    sessionB.dispose();
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('1.1.4 P4 & P5: parsePyprojectToml workspace accumulation and parsePomXml parent stripping', () => {
  const pyWsFirst = parsePyprojectToml(`
[tool.uv.workspace]
members = ["packages/*"]

[tool.ruff]
line-length = 100
`);
  assert.equal(pyWsFirst.hasWorkspaces, true);

  const pyWsLast = parsePyprojectToml(`
[project]
name = "ws-last"
[tool.uv.workspace]
members = ["libs/*"]
`);
  assert.equal(pyWsLast.name, 'ws-last');
  assert.equal(pyWsLast.hasWorkspaces, true);

  const pyNoWs = parsePyprojectToml('[project]\nname = "single"\n');
  assert.equal(pyNoWs.hasWorkspaces, false);

  const pomSpring = parsePomXml(`
<project>
  <!-- <artifactId>commented-out</artifactId> -->
  <parent>
    <groupId>org.springframework.boot</groupId>
    <artifactId>spring-boot-starter-parent</artifactId>
  </parent>
  <artifactId>my-application</artifactId>
  <dependencies>
    <dependency>
      <groupId>org.springframework.boot</groupId>
      <artifactId>spring-boot-starter-web</artifactId>
    </dependency>
  </dependencies>
</project>
`);
  assert.equal(pomSpring.name, 'my-application');
  assert.ok(pomSpring.deps.includes('org.springframework.boot:spring-boot-starter-web'));

  const pomNoParent = parsePomXml('<project><artifactId>plain-app</artifactId></project>');
  assert.equal(pomNoParent.name, 'plain-app');

  const pomMalformed = parsePomXml('<project><broken');
  assert.equal(pomMalformed.name, undefined);
});

test('1.1.4 P6: references/ and .gitignore exclusions respect depth, root-only, glob, and negation', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'trikly-ra-p6-'));
  try {
    await mkdir(path.join(tmp, 'src', 'references'), { recursive: true });
    await mkdir(path.join(tmp, 'src', 'build'), { recursive: true });
    await mkdir(path.join(tmp, 'logs'), { recursive: true });
    await writeFile(path.join(tmp, 'package.json'), JSON.stringify({ name: 'external-app' }), 'utf8');
    await writeFile(path.join(tmp, 'src', 'references', 'helper.ts'), 'export const h = 1;\n', 'utf8');
    await writeFile(path.join(tmp, 'src', 'build', 'step.ts'), 'export const s = 1;\n', 'utf8');
    await writeFile(path.join(tmp, '.gitignore'), '/build\n*.log\n!important.log\n', 'utf8');

    const rules = parseGitignoreContent('/build\n*.log\n!important.log\ngenerated/\n');
    assert.equal(isIgnoredByGitignore('build', true, rules), true);
    assert.equal(isIgnoredByGitignore('src/build', true, rules), false);
    assert.equal(isIgnoredByGitignore('logs/app.log', false, rules), true);
    assert.equal(isIgnoredByGitignore('logs/important.log', false, rules), false);
    assert.equal(isIgnoredByGitignore('src/generated/a.ts', false, rules), true);

    const analyzer = new RepoAnalyzer();
    const res = await analyzer.analyze(tmp, { includeGit: false });
    // External project's `src/references/helper.ts` MUST be included!
    assert.ok(res.moduleRelations.centralModules.length >= 0);
    assert.equal(res.analysisMetadata.scannedFiles >= 4, true);
    assert.ok(res.languages.some((l) => l.name === 'TypeScript' && l.fileCount === 2));
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('1.1.4 P7 & P8: moduleRelations ignores comments/strings, reports truncation, and git porcelain -z parses renames/spaces', async () => {
  const specs = extractRelativeImportsJsTs(`
    // import { fake1 } from './comment1.js';
    /*
      import { fake2 } from './comment2.js';
    */
    const text = "import { fake3 } from './string.js';";
    const tmpl = \`export * from './template.js';\`;
    import { real } from './real.js';
    const dyn = require('./req.js');
  `);
  assert.deepEqual(specs.sort(), ['./real.js', './req.js']);

  // Git porcelain `-z` format with rename, spaces, conflict, untracked
  const zOut = [
    '## main...origin/main',
    ' M src/my file.ts',
    'R  src/new name.ts',
    'src/old name.ts',
    'UU src/conflict.ts',
    '?? untracked file.txt',
    '',
  ].join('\0');
  const parsedZ = parseGitPorcelainStatus(zOut);
  assert.equal(parsedZ.branch, 'main');
  assert.equal(parsedZ.hasConflicts, true);
  assert.deepEqual(parsedZ.modifiedFiles, [
    'src/my file.ts',
    'src/new name.ts',
    'src/conflict.ts',
  ]);
  assert.deepEqual(parsedZ.untrackedFiles, ['untracked file.txt']);

  // Standard newline porcelain format with rename and quoted spaces
  const nlOut = [
    '## feature/x',
    'R  old.ts -> "new name.ts"',
    '?? "notes file.md"',
  ].join('\n');
  const parsedNl = parseGitPorcelainStatus(nlOut);
  assert.equal(parsedNl.branch, 'feature/x');
  assert.deepEqual(parsedNl.modifiedFiles, ['new name.ts']);
  assert.deepEqual(parsedNl.untrackedFiles, ['notes file.md']);

  // Truncation metadata when candidate count exceeds maxImportFiles
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'trikly-ra-p7-'));
  try {
    await mkdir(path.join(tmp, 'src'), { recursive: true });
    for (let i = 0; i < 5; i++) {
      await writeFile(path.join(tmp, 'src', `m${i}.ts`), `export const m${i} = ${i};\n`, 'utf8');
    }
    const analyzer = new RepoAnalyzer();
    const res = await analyzer.analyze(tmp, { includeGit: false, maxImportFiles: 3 });
    assert.equal(res.moduleRelations.totalCandidateCount, 5);
    assert.equal(res.moduleRelations.analyzedFileCount, 3);
    assert.equal(res.moduleRelations.truncated, true);
    assert.ok(res.moduleRelations.truncationReasons.includes('maxImportFiles:3'));
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('1.1.4 P10: centralized cache invalidation fires only on successful mutations', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'trikly-ra-p10-'));
  try {
    await writeFile(path.join(tmp, 'package.json'), JSON.stringify({ name: 'inv-demo' }), 'utf8');
    await writeFile(path.join(tmp, 'a.ts'), 'export const a = 1;\n', 'utf8');

    const session = new SessionManager(tmp);
    await session.load();
    const checkpoints = new CheckpointManager(tmp);
    const es = new EngineSession({ cwd: tmp, conversationSession: session, checkpoints });
    checkpoints.setEventBus(es.events);

    const ctx = {
      cwd: tmp,
      autoApprove: true,
      permissionMode: 'auto',
      session,
      checkpoints,
      requestApproval: async () => true,
      events: es.events,
    };

    let invalidations = 0;
    es.events.on('analysis:cache_invalidated', () => { invalidations += 1; });

    await defaultRepoAnalyzer.analyze(tmp, { includeGit: false, events: es.events });
    assert.ok(defaultRepoAnalyzer.getCached(tmp));

    // Denied operation must NOT invalidate cache
    const denied = await applyPatch(ctx, [{ type: 'create_file', path: '.env', content: 'X=1' }]);
    assert.equal(denied.ok, false);
    assert.equal(invalidations, 0);
    assert.ok(defaultRepoAnalyzer.getCached(tmp));

    // Successful apply_edit invalidates cache
    const edited = await applyEdit(ctx, { path: 'a.ts', search: '1', replace: '2' });
    assert.equal(edited.ok, true);
    assert.equal(invalidations, 1);
    assert.equal(defaultRepoAnalyzer.getCached(tmp), null);

    // Re-cache, then successful apply_patch invalidates cache
    await defaultRepoAnalyzer.analyze(tmp, { includeGit: false, events: es.events });
    checkpoints.beginTurn('create b');
    const created = await applyPatch(ctx, [{ type: 'create_file', path: 'b.ts', content: 'export const b = 1;\n' }]);
    assert.equal(created.ok, true);
    const cp = checkpoints.endTurn();
    assert.equal(invalidations, 2);

    // Re-cache, then successful checkpoint restore invalidates cache
    await defaultRepoAnalyzer.analyze(tmp, { includeGit: false, events: es.events });
    const restored = await checkpoints.restoreCheckpoint(cp.id);
    assert.equal(restored.ok, true);
    assert.equal(invalidations, 3);

    es.dispose();
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('A1: synchronous inFlight registration deterministically assigns first caller as owner across repeated concurrent calls', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'trikly-ra-a1-'));
  try {
    await writeFile(path.join(tmp, 'package.json'), JSON.stringify({ name: 'a1-demo' }), 'utf8');
    await writeFile(path.join(tmp, 'index.ts'), 'export const a = 1;\n', 'utf8');

    const analyzer = new RepoAnalyzer();
    const sessionA = new EngineSession({ cwd: tmp });
    const sessionB = new EngineSession({ cwd: tmp });

    for (let i = 0; i < 10; i += 1) {
      analyzer.clearCache();
      let startedCount = 0;
      let hookEntered = false;
      const offA = sessionA.events.on('analysis:started', () => { startedCount += 1; });
      const offB = sessionB.events.on('analysis:started', () => { startedCount += 1; });

      const pA = analyzer.analyze(tmp, {
        includeGit: false,
        events: sessionA.events,
        onBeforeFinalizeHook: async () => {
          hookEntered = true;
        },
      });
      const pB = analyzer.analyze(tmp, {
        includeGit: false,
        events: sessionB.events,
      });

      const [resA, resB] = await Promise.all([pA, pB]);
      offA();
      offB();

      assert.equal(hookEntered, true, `iteration ${i}: first caller must own inFlight scan`);
      assert.equal(startedCount, 1, `iteration ${i}: must emit analysis:started once`);
      assert.equal(resA.projectName, 'a1-demo');
      assert.equal(resB.projectName, 'a1-demo');
    }

    sessionA.dispose();
    sessionB.dispose();
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('M1: analysis:cancelled is emitted exactly once per cancelled caller', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'trikly-ra-m1-'));
  try {
    await writeFile(path.join(tmp, 'package.json'), JSON.stringify({ name: 'm1-demo' }), 'utf8');
    await writeFile(path.join(tmp, 'index.ts'), 'export const m = 1;\n', 'utf8');

    const analyzer = new RepoAnalyzer();
    const sessionA = new EngineSession({ cwd: tmp });
    const sessionB = new EngineSession({ cwd: tmp });
    let cancelledA = 0;
    let cancelledB = 0;
    sessionA.events.on('analysis:cancelled', () => { cancelledA += 1; });
    sessionB.events.on('analysis:cancelled', () => { cancelledB += 1; });

    // 1. Pre-aborted signal emits once
    const preAborted = new AbortController();
    preAborted.abort();
    await assert.rejects(
      () => analyzer.analyze(tmp, { includeGit: false, signal: preAborted.signal, events: sessionA.events }),
      AnalysisCancelledError,
    );
    assert.equal(cancelledA, 1);

    // 2. Single caller cancelling mid-scan emits once (not twice)
    cancelledA = 0;
    const ctrlSingle = new AbortController();
    let releaseHook;
    const hookGate = new Promise((resolve) => { releaseHook = resolve; });
    const pSingle = analyzer.analyze(tmp, {
      includeGit: false,
      signal: ctrlSingle.signal,
      events: sessionA.events,
      onBeforeFinalizeHook: async () => {
        await hookGate;
      },
    });
    ctrlSingle.abort();
    releaseHook();
    await assert.rejects(() => pSingle, AnalysisCancelledError);
    // Allow underlying runPromise catch/finally to flush
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(cancelledA, 1);

    // 3. Two concurrent callers both cancelling mid-scan emit exactly once each
    analyzer.clearCache();
    cancelledA = 0;
    cancelledB = 0;
    const ctrlA = new AbortController();
    const ctrlB = new AbortController();
    let releaseBoth;
    const bothGate = new Promise((resolve) => { releaseBoth = resolve; });
    const pA = analyzer.analyze(tmp, {
      includeGit: false,
      signal: ctrlA.signal,
      events: sessionA.events,
      onBeforeFinalizeHook: async () => {
        await bothGate;
      },
    });
    const pB = analyzer.analyze(tmp, {
      includeGit: false,
      signal: ctrlB.signal,
      events: sessionB.events,
    });
    ctrlA.abort();
    ctrlB.abort();
    releaseBoth();
    await assert.rejects(() => pA, AnalysisCancelledError);
    await assert.rejects(() => pB, AnalysisCancelledError);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(cancelledA, 1);
    assert.equal(cancelledB, 1);

    sessionA.dispose();
    sessionB.dispose();
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('M2: invalidationEpoch prevents in-flight scan started before invalidate() or clearCache() from caching stale result', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'trikly-ra-m2-'));
  try {
    await writeFile(path.join(tmp, 'package.json'), JSON.stringify({ name: 'm2-demo' }), 'utf8');
    await writeFile(path.join(tmp, 'index.ts'), 'export const m = 2;\n', 'utf8');

    const analyzer = new RepoAnalyzer();

    // Case 1: invalidate(tmp) called while scan is inFlight (no file modified)
    const res1 = await analyzer.analyze(tmp, {
      includeGit: false,
      onBeforeFinalizeHook: async () => {
        analyzer.invalidate(tmp, 'concurrent_test');
      },
    });
    assert.equal(res1.projectName, 'm2-demo');
    assert.equal(analyzer.getCached(tmp), null);

    // Case 2: clearCache() called while scan is inFlight (no file modified)
    const res2 = await analyzer.analyze(tmp, {
      includeGit: false,
      onBeforeFinalizeHook: async () => {
        analyzer.clearCache();
      },
    });
    assert.equal(res2.projectName, 'm2-demo');
    assert.equal(analyzer.getCached(tmp), null);

    // Case 3: subsequent scan without invalidation caches normally
    await analyzer.analyze(tmp, { includeGit: false });
    assert.ok(analyzer.getCached(tmp));
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('B1: legacy undoLastEdit fallback restores file and invalidates RepoAnalyzer cache', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'trikly-ra-b1-'));
  try {
    const filePath = path.join(tmp, 'legacy.ts');
    await writeFile(path.join(tmp, 'package.json'), JSON.stringify({ name: 'b1-demo' }), 'utf8');
    await writeFile(filePath, 'export const v = 2;\n', 'utf8');

    const session = new SessionManager(tmp);
    await session.load();
    session.setLastUndo({
      filePath: 'legacy.ts',
      previousContent: 'export const v = 1;\n',
      diff: '--- legacy.ts\n+++ legacy.ts\n',
      timestamp: new Date().toISOString(),
    });

    const es = new EngineSession({ cwd: tmp, conversationSession: session });
    let invalidations = 0;
    es.events.on('analysis:cache_invalidated', () => { invalidations += 1; });

    await defaultRepoAnalyzer.analyze(tmp, { includeGit: false, events: es.events });
    assert.ok(defaultRepoAnalyzer.getCached(tmp));

    const ctx = {
      cwd: tmp,
      autoApprove: true,
      permissionMode: 'auto',
      session,
      requestApproval: async () => true,
      events: es.events,
    };

    const result = await undoLastEdit(ctx);
    assert.equal(result.ok, true);
    assert.equal(await readFile(filePath, 'utf8'), 'export const v = 1;\n');
    assert.equal(invalidations, 1);
    assert.equal(defaultRepoAnalyzer.getCached(tmp), null);

    es.dispose();
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('Windows 8.3 canonicalization: getCanonicalRootSync matches getCanonicalRootAsync on real dirs, symlinks, and missing paths', async () => {
  const base = await mkdtemp(path.join(os.tmpdir(), 'trikly-ra-canon-'));
  try {
    const targetDir = path.join(base, 'workspace-real');
    const linkDir = path.join(base, 'workspace-link');
    await mkdir(targetDir, { recursive: true });
    await symlink(
      targetDir,
      linkDir,
      process.platform === 'win32' ? 'junction' : 'dir',
    );

    // On Windows CI, os.tmpdir() uses 8.3 short paths (e.g. RUNNER~1);
    // realpathSync.native must produce the exact same canonical root as fs/promises.realpath.
    const syncRoot = getCanonicalRootSync(targetDir);
    const asyncRoot = await getCanonicalRootAsync(targetDir);
    assert.equal(syncRoot, asyncRoot);

    const syncLink = getCanonicalRootSync(linkDir);
    const asyncLink = await getCanonicalRootAsync(linkDir);
    assert.equal(syncLink, asyncLink);
    assert.equal(syncLink, syncRoot);

    // Non-existent path falls back cleanly to path.resolve without throwing
    const missing = path.join(base, 'does-not-exist');
    assert.equal(getCanonicalRootSync(missing), path.resolve(missing));
    assert.equal(await getCanonicalRootAsync(missing), path.resolve(missing));
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

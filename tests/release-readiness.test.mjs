import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { filterSlashCommands, getSlashCommands } from '../dist/core/commands.js';
import {
  isWindowsBatchShim,
  planSafeSpawn,
  quoteForCmd,
} from '../dist/core/platform.js';
import * as engine from '../dist/engine/index.js';

const execFileAsync = promisify(execFile);

test('platform helpers validate and quote Windows .cmd shims safely while keeping POSIX shell-free', () => {
  assert.equal(isWindowsBatchShim('C:\\Program Files\\npm.cmd', 'win32'), true);
  assert.equal(isWindowsBatchShim('C:\\tools\\tool.BAT', 'win32'), true);
  assert.equal(isWindowsBatchShim('C:\\tools\\node.exe', 'win32'), false);
  assert.equal(isWindowsBatchShim('/usr/local/bin/npm.cmd', 'darwin'), false);

  // POSIX stays shell: false
  const posix = planSafeSpawn('/usr/bin/npm', ['run', 'test'], 'linux');
  assert.equal(posix.shell, false);
  assert.equal(posix.command, '/usr/bin/npm');
  assert.deepEqual(posix.args, ['run', 'test']);

  // Windows .exe stays shell: false
  const winExe = planSafeSpawn('C:\\node\\node.exe', ['-e', 'console.log(1)'], 'win32');
  assert.equal(winExe.shell, false);

  // Windows .cmd quotes spaces and uses shell: true
  const winCmd = planSafeSpawn('C:\\Program Files\\npm.cmd', ['run', 'test'], 'win32');
  assert.equal(winCmd.shell, true);
  assert.equal(winCmd.command, '"C:\\Program Files\\npm.cmd" run test');
  assert.deepEqual(winCmd.args, []);

  // cmd.exe metacharacters are rejected
  for (const bad of ['foo&bar', 'a|b', '%PATH%', '^evil', 'a"b', 'line1\nline2', 'a>out']) {
    assert.throws(() => quoteForCmd(bad), /metacaratteri/i);
  }
});

test('public trikly/engine barrel exports all core engine primitives', () => {
  assert.equal(typeof engine.EngineEventBus, 'function');
  assert.equal(typeof engine.EngineSession, 'function');
  assert.equal(typeof engine.RepoAnalyzer, 'function');
  assert.equal(typeof engine.TaskPlanner, 'function');
  assert.equal(typeof engine.VerificationEngine, 'function');
  assert.equal(typeof engine.applyPatch, 'function');
  assert.equal(typeof engine.runCodingWorkflow, 'function');
});

test('/workflow and /verify slash commands are registered and discoverable', () => {
  const all = getSlashCommands().map((c) => c.name);
  assert.ok(all.includes('/workflow'));
  assert.ok(all.includes('/verify'));
  assert.ok(filterSlashCommands('/work').some((c) => c.name === '/workflow'));
  assert.ok(filterSlashCommands('/ver').some((c) => c.name === '/verify'));
});

test('CLI --version and --help match package.json and Apache-2.0 release metadata', async () => {
  const pkg = JSON.parse(await readFile(path.resolve('package.json'), 'utf8'));
  assert.equal(pkg.license, 'Apache-2.0');
  assert.equal(pkg.exports?.['./engine'], './dist/engine/index.js');

  const { stdout: verOut } = await execFileAsync(process.execPath, [
    path.resolve('dist/cli.js'),
    '--version',
  ]);
  assert.equal(verOut.trim(), `trikly ${pkg.version}`);

  const { stdout: helpOut } = await execFileAsync(process.execPath, [
    path.resolve('dist/cli.js'),
    '--help',
  ]);
  assert.match(helpOut, /\/workflow/);
  assert.match(helpOut, /\/verify/);
  assert.match(helpOut, /\/trust/);
});

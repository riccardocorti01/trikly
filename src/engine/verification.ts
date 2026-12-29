import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import {
  evaluateToolPermission,
  loadPermissionRules,
  type PermissionMode,
  type PermissionRules,
} from '../core/permissions.js';
import { redactSecrets } from '../core/secrets.js';
import { isWorkspaceTrusted } from '../core/trust.js';
import { planSafeSpawn } from '../core/platform.js';
import type { PendingApprovalInput } from '../core/types.js';
import type { EngineEventBus } from './events.js';
import {
  defaultRepoAnalyzer,
  type RepoAnalysisResult,
  type RepoAnalyzer,
} from './repo-analyzer.js';

export type VerificationCheckKind =
  | 'typecheck'
  | 'test'
  | 'build'
  | 'lint'
  | 'custom';

export type VerificationCheckStatus =
  | 'passed'
  | 'failed'
  | 'unavailable'
  | 'skipped';

export type VerificationOverallStatus =
  | 'passed'
  | 'failed'
  | 'incomplete'
  | 'cancelled';

export interface DetectedVerificationCommand {
  id: string;
  kind: VerificationCheckKind;
  label: string;
  command: string;
  args: string[];
  displayCommand: string;
  source: string;
  /**
   * Underlying script body (e.g., from `package.json#scripts`) used strictly
   * for static safety checks before spawning the package manager.
   */
  scriptBody?: string;
}

export interface VerificationCheckResult {
  id: string;
  kind: VerificationCheckKind;
  label: string;
  command: string;
  status: VerificationCheckStatus;
  exitCode: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  errors: string[];
  durationMs: number;
  timedOut: boolean;
  cancelled: boolean;
  outputTruncated: boolean;
  reason?: string;
}

export interface VerificationReport {
  id: string;
  cwd: string;
  overallStatus: VerificationOverallStatus;
  ok: boolean;
  checks: VerificationCheckResult[];
  summary: {
    total: number;
    passed: number;
    failed: number;
    unavailable: number;
    skipped: number;
  };
  durationMs: number;
  createdAt: string;
}

export interface VerifyProjectOptions {
  cwd: string;
  analysis?: RepoAnalysisResult;
  repoAnalyzer?: RepoAnalyzer;
  kinds?: readonly VerificationCheckKind[];
  commands?: readonly DetectedVerificationCommand[];
  timeoutMs?: number;
  maxOutputBytes?: number;
  permissionMode?: PermissionMode;
  permissionRules?: PermissionRules;
  signal?: AbortSignal;
  events?: EngineEventBus;
  requestApproval?: (approval: PendingApprovalInput) => Promise<boolean>;
}

const DEFAULT_KINDS: readonly VerificationCheckKind[] = [
  'typecheck',
  'test',
  'build',
];
const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_OUTPUT_BYTES = 64 * 1024;
const KILL_GRACE_MS = 500;

const NPM_DEFAULT_TEST_PLACEHOLDER = /echo\s+["']?Error:\s*no test specified/i;

const WIN32_CMD_SHIMS = new Set(['npm', 'pnpm', 'yarn', 'npx', 'mvn', 'gradle']);

function resolveExecutable(command: string): string {
  if (
    process.platform === 'win32' &&
    WIN32_CMD_SHIMS.has(command.toLowerCase()) &&
    !command.toLowerCase().endsWith('.cmd')
  ) {
    return `${command}.cmd`;
  }
  return command;
}

function detectNodePackageManager(analysis: RepoAnalysisResult): 'pnpm' | 'yarn' | 'bun' | 'npm' {
  const configs = new Set(
    analysis.configurationFiles.map((f) => path.posix.basename(f).toLowerCase()),
  );
  const fwNames = new Set(analysis.frameworks.map((f) => f.name.toLowerCase()));
  if (configs.has('pnpm-lock.yaml') || fwNames.has('pnpm')) return 'pnpm';
  if (configs.has('yarn.lock') || fwNames.has('yarn')) return 'yarn';
  if (configs.has('bun.lockb') || configs.has('bun.lock') || fwNames.has('bun')) {
    return 'bun';
  }
  return 'npm';
}

function makeNodeScriptCommand(
  pm: 'pnpm' | 'yarn' | 'bun' | 'npm',
  kind: VerificationCheckKind,
  scriptName: string,
  scriptBody: string,
): DetectedVerificationCommand {
  const args =
    pm === 'yarn'
      ? [scriptName]
      : pm === 'npm' && (scriptName === 'test')
        ? ['test']
        : ['run', scriptName];
  return {
    id: `${kind}:${scriptName}`,
    kind,
    label: `${pm} ${args.join(' ')}`,
    command: pm,
    args,
    displayCommand: `${pm} ${args.join(' ')}`,
    source: `package.json#scripts.${scriptName}`,
    scriptBody,
  };
}

/**
 * Detects available verification commands from a `RepoAnalysisResult` without
 * executing anything. Preserves underlying script bodies for safety checks.
 */
export function detectVerificationCommands(
  analysis: RepoAnalysisResult,
  requestedKinds: readonly VerificationCheckKind[] = DEFAULT_KINDS,
): DetectedVerificationCommand[] {
  const wanted = new Set<VerificationCheckKind>(requestedKinds);
  const found: DetectedVerificationCommand[] = [];
  const addedKinds = new Set<VerificationCheckKind>();

  const pushIfWanted = (cmd: DetectedVerificationCommand): void => {
    if (!wanted.has(cmd.kind)) return;
    if (addedKinds.has(cmd.kind)) return;
    found.push(cmd);
    addedKinds.add(cmd.kind);
  };

  const hasNodeManifest = analysis.manifests.some((m) => m.ecosystem === 'node');
  if (hasNodeManifest) {
    const pm = detectNodePackageManager(analysis);
    const scripts = analysis.scripts ?? {};
    const hasTypeScript =
      analysis.languages.some((l) => l.name.toLowerCase() === 'typescript') ||
      analysis.dependencySummary.development.includes('typescript') ||
      analysis.configurationFiles.some((f) => path.posix.basename(f) === 'tsconfig.json');

    if (scripts.typecheck) {
      pushIfWanted(makeNodeScriptCommand(pm, 'typecheck', 'typecheck', scripts.typecheck));
    } else if (scripts['type-check']) {
      pushIfWanted(makeNodeScriptCommand(pm, 'typecheck', 'type-check', scripts['type-check']));
    } else if (scripts.check && hasTypeScript) {
      pushIfWanted(makeNodeScriptCommand(pm, 'typecheck', 'check', scripts.check));
    }

    if (scripts.lint) {
      pushIfWanted(makeNodeScriptCommand(pm, 'lint', 'lint', scripts.lint));
    }

    if (scripts.test && !NPM_DEFAULT_TEST_PLACEHOLDER.test(scripts.test)) {
      pushIfWanted(makeNodeScriptCommand(pm, 'test', 'test', scripts.test));
    }

    if (scripts.build) {
      pushIfWanted(makeNodeScriptCommand(pm, 'build', 'build', scripts.build));
    }
  }

  // Rust
  if (analysis.manifests.some((m) => m.ecosystem === 'rust')) {
    pushIfWanted({
      id: 'typecheck:cargo-check',
      kind: 'typecheck',
      label: 'cargo check',
      command: 'cargo',
      args: ['check'],
      displayCommand: 'cargo check',
      source: 'Cargo.toml',
    });
    pushIfWanted({
      id: 'test:cargo-test',
      kind: 'test',
      label: 'cargo test',
      command: 'cargo',
      args: ['test'],
      displayCommand: 'cargo test',
      source: 'Cargo.toml',
    });
    pushIfWanted({
      id: 'build:cargo-build',
      kind: 'build',
      label: 'cargo build',
      command: 'cargo',
      args: ['build'],
      displayCommand: 'cargo build',
      source: 'Cargo.toml',
    });
  }

  // Go
  if (analysis.manifests.some((m) => m.ecosystem === 'go')) {
    pushIfWanted({
      id: 'typecheck:go-vet',
      kind: 'typecheck',
      label: 'go vet ./...',
      command: 'go',
      args: ['vet', './...'],
      displayCommand: 'go vet ./...',
      source: 'go.mod',
    });
    pushIfWanted({
      id: 'test:go-test',
      kind: 'test',
      label: 'go test ./...',
      command: 'go',
      args: ['test', './...'],
      displayCommand: 'go test ./...',
      source: 'go.mod',
    });
    pushIfWanted({
      id: 'build:go-build',
      kind: 'build',
      label: 'go build ./...',
      command: 'go',
      args: ['build', './...'],
      displayCommand: 'go build ./...',
      source: 'go.mod',
    });
  }

  // Python
  if (analysis.manifests.some((m) => m.ecosystem === 'python')) {
    const allDeps = new Set([
      ...analysis.dependencySummary.runtime.map((d) => d.toLowerCase()),
      ...analysis.dependencySummary.development.map((d) => d.toLowerCase()),
    ]);
    const fwNames = new Set(analysis.frameworks.map((f) => f.name.toLowerCase()));
    if (allDeps.has('mypy')) {
      pushIfWanted({
        id: 'typecheck:mypy',
        kind: 'typecheck',
        label: 'mypy .',
        command: 'mypy',
        args: ['.'],
        displayCommand: 'mypy .',
        source: 'pyproject.toml',
      });
    }
    if (allDeps.has('ruff')) {
      pushIfWanted({
        id: 'lint:ruff',
        kind: 'lint',
        label: 'ruff check .',
        command: 'ruff',
        args: ['check', '.'],
        displayCommand: 'ruff check .',
        source: 'pyproject.toml',
      });
    }
    if (allDeps.has('pytest') || fwNames.has('pytest') || analysis.testDirectories.length > 0) {
      pushIfWanted({
        id: 'test:pytest',
        kind: 'test',
        label: 'pytest',
        command: 'pytest',
        args: [],
        displayCommand: 'pytest',
        source: 'pyproject.toml',
      });
    }
  }

  // Java (Maven / Gradle)
  if (analysis.manifests.some((m) => m.ecosystem === 'java')) {
    const hasPom = analysis.manifests.some((m) =>
      path.posix.basename(m.path).toLowerCase() === 'pom.xml',
    );
    if (hasPom) {
      pushIfWanted({
        id: 'typecheck:mvn-test-compile',
        kind: 'typecheck',
        label: 'mvn test-compile',
        command: 'mvn',
        args: ['test-compile'],
        displayCommand: 'mvn test-compile',
        source: 'pom.xml',
      });
      pushIfWanted({
        id: 'test:mvn-test',
        kind: 'test',
        label: 'mvn test',
        command: 'mvn',
        args: ['test'],
        displayCommand: 'mvn test',
        source: 'pom.xml',
      });
      pushIfWanted({
        id: 'build:mvn-package',
        kind: 'build',
        label: 'mvn package -DskipTests',
        command: 'mvn',
        args: ['package', '-DskipTests'],
        displayCommand: 'mvn package -DskipTests',
        source: 'pom.xml',
      });
    } else {
      pushIfWanted({
        id: 'test:gradle-test',
        kind: 'test',
        label: 'gradle test',
        command: 'gradle',
        args: ['test'],
        displayCommand: 'gradle test',
        source: 'build.gradle',
      });
      pushIfWanted({
        id: 'build:gradle-build',
        kind: 'build',
        label: 'gradle build',
        command: 'gradle',
        args: ['build'],
        displayCommand: 'gradle build',
        source: 'build.gradle',
      });
    }
  }

  return found;
}

const ERROR_LINE_PATTERN =
  /(error\s+TS\d+:|^\s*✖\s+|AssertionError|\bFAIL\b|\bFAILED\b|SyntaxError|TypeError|ReferenceError|\bError:|error\[E\d+\]:)/i;

export function extractVerificationErrors(
  stdout: string,
  stderr: string,
  maxErrors = 20,
): string[] {
  const combined = `${stderr}\n${stdout}`;
  const seen = new Set<string>();
  const errors: string[] = [];

  for (const rawLine of combined.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (ERROR_LINE_PATTERN.test(line)) {
      const safe = redactSecrets(line);
      if (!seen.has(safe)) {
        seen.add(safe);
        errors.push(safe);
        if (errors.length >= maxErrors) break;
      }
    }
  }

  return errors;
}

interface BoundedCommandOutput {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  cancelled: boolean;
  outputTruncated: boolean;
  spawnError?: string;
}

function runBoundedCommand(
  cmd: DetectedVerificationCommand,
  cwd: string,
  timeoutMs: number,
  maxOutputBytes: number,
  signal?: AbortSignal,
): Promise<BoundedCommandOutput> {
  return new Promise<BoundedCommandOutput>((resolve) => {
    const execPath = resolveExecutable(cmd.command);
    let child;
    try {
      const plan = planSafeSpawn(execPath, cmd.args);
      child = spawn(plan.command, plan.args, {
        cwd,
        shell: plan.shell,
        windowsHide: true,
        env: process.env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err: unknown) {
      resolve({
        stdout: '',
        stderr: '',
        exitCode: null,
        signal: null,
        timedOut: false,
        cancelled: false,
        outputTruncated: false,
        spawnError: redactSecrets(err instanceof Error ? err.message : String(err)),
      });
      return;
    }

    let stdoutBytes = 0;
    let stderrBytes = 0;
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let outputTruncated = false;
    let timedOut = false;
    let cancelled = false;
    let settled = false;
    let killTimer: NodeJS.Timeout | null = null;

    const terminateChild = (): void => {
      try {
        child.kill('SIGTERM');
      } catch {
        // Process may already have exited.
      }
      if (!killTimer) {
        killTimer = setTimeout(() => {
          try {
            child.kill('SIGKILL');
          } catch {
            // Ignore.
          }
        }, KILL_GRACE_MS);
        killTimer.unref?.();
      }
    };

    const onAbort = (): void => {
      if (settled) return;
      cancelled = true;
      terminateChild();
    };

    const timeoutTimer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      terminateChild();
    }, timeoutMs);
    timeoutTimer.unref?.();

    if (signal) {
      if (signal.aborted) {
        onAbort();
      } else {
        signal.addEventListener('abort', onAbort, { once: true });
      }
    }

    const cleanup = (): void => {
      clearTimeout(timeoutTimer);
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = null;
      }
      signal?.removeEventListener('abort', onAbort);
    };

    const appendChunk = (
      chunk: Buffer,
      target: Buffer[],
      currentBytes: number,
    ): number => {
      if (currentBytes >= maxOutputBytes) {
        outputTruncated = true;
        return currentBytes;
      }
      const remaining = maxOutputBytes - currentBytes;
      if (chunk.length > remaining) {
        target.push(chunk.subarray(0, remaining));
        outputTruncated = true;
        return maxOutputBytes;
      }
      target.push(chunk);
      return currentBytes + chunk.length;
    };

    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutBytes = appendChunk(chunk, stdoutChunks, stdoutBytes);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderrBytes = appendChunk(chunk, stderrChunks, stderrBytes);
    });

    child.on('error', (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({
        stdout: redactSecrets(Buffer.concat(stdoutChunks).toString('utf8')),
        stderr: redactSecrets(Buffer.concat(stderrChunks).toString('utf8')),
        exitCode: null,
        signal: null,
        timedOut,
        cancelled,
        outputTruncated,
        spawnError: redactSecrets(err.message),
      });
    });

    child.on('close', (code, closeSignal) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({
        stdout: redactSecrets(Buffer.concat(stdoutChunks).toString('utf8')),
        stderr: redactSecrets(Buffer.concat(stderrChunks).toString('utf8')),
        exitCode: code,
        signal: closeSignal,
        timedOut,
        cancelled,
        outputTruncated,
      });
    });
  });
}

export function formatVerificationReportForPrompt(
  report: VerificationReport,
): string {
  const lines: string[] = [
    `Report verifica (${report.id}) — stato: ${report.overallStatus}`,
    `Riepilogo: ${report.summary.passed} superati, ${report.summary.failed} falliti, ${report.summary.unavailable} non disponibili, ${report.summary.skipped} saltati (${report.durationMs}ms).`,
  ];

  for (const check of report.checks) {
    lines.push(
      `- [${check.status}] ${check.kind} (${check.command})${check.exitCode !== null ? ` exit=${check.exitCode}` : ''}${check.reason ? ` — ${check.reason}` : ''}`,
    );
    if (check.status === 'failed') {
      if (check.errors.length > 0) {
        for (const err of check.errors.slice(0, 10)) {
          lines.push(`  • ${err}`);
        }
      } else {
        const snippet = `${check.stderr}\n${check.stdout}`.trim().slice(0, 1000);
        if (snippet) {
          lines.push(`  ${snippet}`);
        }
      }
    }
  }

  return redactSecrets(lines.join('\n'));
}

/**
 * Security-aware, bounded verification engine for Trikly.
 * Enforces Workspace Trust, PermissionEngine rules (including static checks on
 * package script bodies), AbortSignal cancellation, timeouts, output caps, and
 * secret redaction across macOS, Linux, and Windows.
 */
export class VerificationEngine {
  public async verify(
    options: VerifyProjectOptions,
  ): Promise<VerificationReport> {
    const verificationId = `verify-${randomUUID()}`;
    const cwd = path.resolve(options.cwd);
    const requestedKinds = options.kinds ?? DEFAULT_KINDS;
    const timeoutMs =
      options.timeoutMs && options.timeoutMs > 0
        ? options.timeoutMs
        : DEFAULT_TIMEOUT_MS;
    const maxOutputBytes =
      options.maxOutputBytes && options.maxOutputBytes > 0
        ? options.maxOutputBytes
        : DEFAULT_MAX_OUTPUT_BYTES;
    const permissionMode: PermissionMode = options.permissionMode ?? 'manual';
    const events = options.events;
    const signal = options.signal;
    const startedAt = Date.now();

    const rules = options.permissionRules ?? (await loadPermissionRules(cwd));
    const trusted = await isWorkspaceTrusted(cwd);

    let commands: DetectedVerificationCommand[];
    if (options.commands) {
      commands = Array.from(options.commands);
    } else {
      const analysis =
        options.analysis ??
        (await (options.repoAnalyzer ?? defaultRepoAnalyzer).analyze(cwd, {
          includeGit: false,
          signal,
          events,
        }));
      commands = detectVerificationCommands(analysis, requestedKinds);
    }

    const checks: VerificationCheckResult[] = [];
    const availableKinds = new Set(commands.map((c) => c.kind));
    const totalPlanned =
      commands.length +
      (options.commands
        ? 0
        : requestedKinds.filter((k) => !availableKinds.has(k)).length);

    events?.emit('verification:started', {
      verificationId,
      checkCount: totalPlanned,
    });

    // Record unavailable requested checks when using auto-detection
    if (!options.commands) {
      for (const kind of requestedKinds) {
        if (!availableKinds.has(kind)) {
          const unavailable: VerificationCheckResult = {
            id: `${kind}:unavailable`,
            kind,
            label: `${kind} (non disponibile)`,
            command: '',
            status: 'unavailable',
            exitCode: null,
            signal: null,
            stdout: '',
            stderr: '',
            errors: [],
            durationMs: 0,
            timedOut: false,
            cancelled: false,
            outputTruncated: false,
            reason: `Nessun comando di ${kind} rilevato nel progetto.`,
          };
          checks.push(unavailable);
          events?.emit('verification:check_completed', {
            verificationId,
            checkId: unavailable.id,
            kind: unavailable.kind,
            status: unavailable.status,
            exitCode: null,
            durationMs: 0,
          });
        }
      }
    }

    let wasCancelled = false;

    for (const cmd of commands) {
      if (signal?.aborted) {
        wasCancelled = true;
        events?.emit('verification:cancelled', {
          verificationId,
          reason: 'Cancellazione richiesta tramite AbortSignal.',
        });
        const skippedCancelled: VerificationCheckResult = {
          id: cmd.id,
          kind: cmd.kind,
          label: cmd.label,
          command: cmd.displayCommand,
          status: 'skipped',
          exitCode: null,
          signal: null,
          stdout: '',
          stderr: '',
          errors: [],
          durationMs: 0,
          timedOut: false,
          cancelled: true,
          outputTruncated: false,
          reason: 'Verifica annullata prima dell\'avvio.',
        };
        checks.push(skippedCancelled);
        events?.emit('verification:check_completed', {
          verificationId,
          checkId: skippedCancelled.id,
          kind: skippedCancelled.kind,
          status: skippedCancelled.status,
          exitCode: null,
          durationMs: 0,
        });
        continue;
      }

      // 1. Static permission check on both invocation and underlying script body
      const cmdDecision = evaluateToolPermission({
        mode: permissionMode,
        tool: 'run_command',
        args: { command: cmd.displayCommand },
        rules,
      });
      const bodyDecision = cmd.scriptBody
        ? evaluateToolPermission({
            mode: permissionMode,
            tool: 'run_command',
            args: { command: cmd.scriptBody },
            rules,
          })
        : null;

      const deniedReason =
        cmdDecision.decision === 'deny'
          ? cmdDecision.reason ?? 'bloccato dalle regole di permesso'
          : bodyDecision?.decision === 'deny'
            ? `script ${cmd.source} bloccato: ${bodyDecision.reason ?? 'comando pericoloso o non autorizzato'}`
            : null;

      if (deniedReason) {
        const skipped: VerificationCheckResult = {
          id: cmd.id,
          kind: cmd.kind,
          label: cmd.label,
          command: cmd.displayCommand,
          status: 'skipped',
          exitCode: null,
          signal: null,
          stdout: '',
          stderr: '',
          errors: [],
          durationMs: 0,
          timedOut: false,
          cancelled: false,
          outputTruncated: false,
          reason: redactSecrets(deniedReason),
        };
        checks.push(skipped);
        events?.emit('verification:check_completed', {
          verificationId,
          checkId: skipped.id,
          kind: skipped.kind,
          status: skipped.status,
          exitCode: null,
          durationMs: 0,
        });
        continue;
      }

      // 2. Workspace Trust gate & ask-approval gate
      const needsApproval =
        !trusted ||
        cmdDecision.decision === 'ask' ||
        bodyDecision?.decision === 'ask';

      if (needsApproval) {
        const approvalReason = !trusted
          ? 'workspace non fidato'
          : bodyDecision?.decision === 'ask'
            ? bodyDecision.reason ?? `conferma richiesta per ${cmd.source}`
            : cmdDecision.reason ?? 'conferma richiesta dalla modalità permessi';

        if (!options.requestApproval) {
          const skipped: VerificationCheckResult = {
            id: cmd.id,
            kind: cmd.kind,
            label: cmd.label,
            command: cmd.displayCommand,
            status: 'skipped',
            exitCode: null,
            signal: null,
            stdout: '',
            stderr: '',
            errors: [],
            durationMs: 0,
            timedOut: false,
            cancelled: false,
            outputTruncated: false,
            reason: redactSecrets(`Verifica non eseguita: ${approvalReason}.`),
          };
          checks.push(skipped);
          events?.emit('verification:check_completed', {
            verificationId,
            checkId: skipped.id,
            kind: skipped.kind,
            status: skipped.status,
            exitCode: null,
            durationMs: 0,
          });
          continue;
        }

        const approved = await options.requestApproval({
          kind: 'command',
          command: cmd.displayCommand,
          cwd,
        });
        if (!approved) {
          const skipped: VerificationCheckResult = {
            id: cmd.id,
            kind: cmd.kind,
            label: cmd.label,
            command: cmd.displayCommand,
            status: 'skipped',
            exitCode: null,
            signal: null,
            stdout: '',
            stderr: '',
            errors: [],
            durationMs: 0,
            timedOut: false,
            cancelled: false,
            outputTruncated: false,
            reason: 'Verifica rifiutata dall\'utente.',
          };
          checks.push(skipped);
          events?.emit('verification:check_completed', {
            verificationId,
            checkId: skipped.id,
            kind: skipped.kind,
            status: skipped.status,
            exitCode: null,
            durationMs: 0,
          });
          continue;
        }
      }

      events?.emit('verification:check_started', {
        verificationId,
        checkId: cmd.id,
        kind: cmd.kind,
        command: cmd.displayCommand,
      });

      const checkStart = Date.now();
      const execRes = await runBoundedCommand(
        cmd,
        cwd,
        timeoutMs,
        maxOutputBytes,
        signal,
      );
      const checkDuration = Date.now() - checkStart;

      if (execRes.cancelled) {
        wasCancelled = true;
        events?.emit('verification:cancelled', {
          verificationId,
          reason: 'Verifica interrotta tramite AbortSignal durante l\'esecuzione.',
        });
        const cancelledCheck: VerificationCheckResult = {
          id: cmd.id,
          kind: cmd.kind,
          label: cmd.label,
          command: cmd.displayCommand,
          status: 'skipped',
          exitCode: execRes.exitCode,
          signal: execRes.signal,
          stdout: execRes.stdout,
          stderr: execRes.stderr,
          errors: [],
          durationMs: checkDuration,
          timedOut: false,
          cancelled: true,
          outputTruncated: execRes.outputTruncated,
          reason: 'Verifica annullata durante l\'esecuzione.',
        };
        checks.push(cancelledCheck);
        events?.emit('verification:check_completed', {
          verificationId,
          checkId: cancelledCheck.id,
          kind: cancelledCheck.kind,
          status: cancelledCheck.status,
          exitCode: cancelledCheck.exitCode,
          durationMs: checkDuration,
        });
        continue;
      }

      if (execRes.spawnError) {
        const isNotFound = /ENOENT/i.test(execRes.spawnError);
        const result: VerificationCheckResult = {
          id: cmd.id,
          kind: cmd.kind,
          label: cmd.label,
          command: cmd.displayCommand,
          status: isNotFound ? 'unavailable' : 'failed',
          exitCode: null,
          signal: null,
          stdout: execRes.stdout,
          stderr: execRes.stderr,
          errors: isNotFound ? [] : [execRes.spawnError],
          durationMs: checkDuration,
          timedOut: false,
          cancelled: false,
          outputTruncated: execRes.outputTruncated,
          reason: isNotFound
            ? `Comando "${cmd.command}" non trovato nel PATH.`
            : execRes.spawnError,
        };
        checks.push(result);
        events?.emit('verification:check_completed', {
          verificationId,
          checkId: result.id,
          kind: result.kind,
          status: result.status,
          exitCode: null,
          durationMs: checkDuration,
        });
        continue;
      }

      const passed = !execRes.timedOut && execRes.exitCode === 0 && execRes.signal === null;
      const errors = passed
        ? []
        : execRes.timedOut
          ? [`Timeout superato (${timeoutMs}ms) per "${cmd.displayCommand}".`]
          : extractVerificationErrors(execRes.stdout, execRes.stderr);

      const checkResult: VerificationCheckResult = {
        id: cmd.id,
        kind: cmd.kind,
        label: cmd.label,
        command: cmd.displayCommand,
        status: passed ? 'passed' : 'failed',
        exitCode: execRes.exitCode,
        signal: execRes.signal,
        stdout: execRes.stdout,
        stderr: execRes.stderr,
        errors,
        durationMs: checkDuration,
        timedOut: execRes.timedOut,
        cancelled: false,
        outputTruncated: execRes.outputTruncated,
        reason: execRes.timedOut
          ? `Timeout (${timeoutMs}ms)`
          : passed
            ? undefined
            : `Exit code ${execRes.exitCode ?? 'null'}${execRes.signal ? ` (${execRes.signal})` : ''}`,
      };
      checks.push(checkResult);
      events?.emit('verification:check_completed', {
        verificationId,
        checkId: checkResult.id,
        kind: checkResult.kind,
        status: checkResult.status,
        exitCode: checkResult.exitCode,
        durationMs: checkDuration,
      });
    }

    const summary = {
      total: checks.length,
      passed: checks.filter((c) => c.status === 'passed').length,
      failed: checks.filter((c) => c.status === 'failed').length,
      unavailable: checks.filter((c) => c.status === 'unavailable').length,
      skipped: checks.filter((c) => c.status === 'skipped').length,
    };

    const overallStatus: VerificationOverallStatus = wasCancelled
      ? 'cancelled'
      : summary.failed > 0
        ? 'failed'
        : summary.passed > 0
          ? 'passed'
          : 'incomplete';

    const totalDuration = Date.now() - startedAt;
    const report: VerificationReport = {
      id: verificationId,
      cwd,
      overallStatus,
      ok: overallStatus === 'passed',
      checks,
      summary,
      durationMs: totalDuration,
      createdAt: new Date().toISOString(),
    };

    events?.emit('verification:completed', {
      verificationId,
      overallStatus,
      passed: summary.passed,
      failed: summary.failed,
      unavailable: summary.unavailable,
      skipped: summary.skipped,
      durationMs: totalDuration,
    });

    return report;
  }
}

export const defaultVerificationEngine = new VerificationEngine();

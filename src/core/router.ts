import { spawn } from 'node:child_process';
import { appendFile, chmod, mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { inspectBinaryPath, PROVIDER_ORDER } from './detect.js';
import { redactSecrets } from './security.js';
import type { ProviderId, ProviderInfo, ProviderSelection } from './types.js';

const DEFAULT_MAX_ARGV_BYTES = 32 * 1024;
const DEFAULT_INACTIVITY_TIMEOUT_MS = 300_000;
const STDIN_PROMPT_INSTRUCTION =
  'Follow the complete instructions provided via stdin.';

export interface ProviderInvocation {
  command: string;
  args: string[];
  transport: 'argv' | 'stdin' | 'tempfile';
  stdinPayload?: string;
  tempFilePath?: string;
}

function getMaxArgvBytes(): number {
  const raw = process.env.TRIKLY_MAX_ARGV_BYTES;
  if (!raw) return DEFAULT_MAX_ARGV_BYTES;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_MAX_ARGV_BYTES;
}

function getDefaultTimeoutMs(): number {
  const raw = process.env.TRIKLY_TIMEOUT_MS;
  if (!raw) return DEFAULT_INACTIVITY_TIMEOUT_MS;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0
    ? parsed
    : DEFAULT_INACTIVITY_TIMEOUT_MS;
}

function parseEnvArgs(envVarName: string): string[] | null {
  const raw = process.env[envVarName];
  if (!raw || raw.trim().length === 0) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.every((item) => typeof item === 'string')) {
      return parsed;
    }
  } catch {
    return raw.trim().split(/\s+/);
  }
  return null;
}

export function buildProviderInvocation(
  provider: ProviderInfo,
  prompt: string,
): ProviderInvocation {
  if (!provider.path) {
    throw new Error(`Provider ${provider.id} non disponibile nel PATH.`);
  }

  const envMap: Record<ProviderId, string> = {
    agy: 'TRIKLY_AGY_ARGS',
    claude: 'TRIKLY_CLAUDE_ARGS',
    codex: 'TRIKLY_CODEX_ARGS',
  };

  const overrideArgs = parseEnvArgs(envMap[provider.id]);
  if (overrideArgs) {
    const expanded = overrideArgs.map((arg) =>
      arg.includes('{{prompt}}') ? arg.replaceAll('{{prompt}}', prompt) : arg,
    );
    const hasPromptPlaceholder = overrideArgs.some((arg) =>
      arg.includes('{{prompt}}'),
    );
    return {
      command: provider.path,
      args: hasPromptPlaceholder ? expanded : [...expanded, prompt],
      transport: 'argv',
    };
  }

  const promptBytes = Buffer.byteLength(prompt, 'utf8');
  const useStdin = promptBytes > getMaxArgvBytes();

  switch (provider.id) {
    case 'claude':
      return useStdin
        ? {
            command: provider.path,
            args: ['-p', '--output-format', 'text'],
            transport: 'stdin',
            stdinPayload: prompt,
          }
        : {
            command: provider.path,
            args: ['-p', prompt, '--output-format', 'text'],
            transport: 'argv',
          };
    case 'codex':
      return useStdin
        ? {
            command: provider.path,
            args: ['exec', '--skip-git-repo-check', '--color', 'never', '-'],
            transport: 'stdin',
            stdinPayload: prompt,
          }
        : {
            command: provider.path,
            args: ['exec', '--skip-git-repo-check', '--color', 'never', prompt],
            transport: 'argv',
          };
    case 'agy':
      return useStdin
        ? {
            command: provider.path,
            args: ['-p', STDIN_PROMPT_INSTRUCTION],
            transport: 'tempfile',
            stdinPayload: prompt,
          }
        : {
            command: provider.path,
            args: ['-p', prompt],
            transport: 'argv',
          };
  }
}

async function prepareLargePromptFile(
  cwd: string,
  prompt: string,
): Promise<{ absPath: string; relPath: string }> {
  const tmpDir = path.join(path.resolve(cwd), '.trikly', 'tmp');
  await mkdir(tmpDir, { recursive: true });
  const fileName = `prompt-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.txt`;
  const absPath = path.join(tmpDir, fileName);
  await writeFile(absPath, prompt, { encoding: 'utf8', mode: 0o600 });
  return {
    absPath,
    relPath: path.posix.join('.trikly', 'tmp', fileName),
  };
}

export interface StreamRunOptions {
  provider: ProviderInfo;
  prompt: string;
  cwd: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  onChunk?: (line: string, stream: 'stdout' | 'stderr') => void;
}

export interface FailedAttempt {
  provider: ProviderId;
  reason: string;
  debugSummary?: string;
}

export interface StreamRunResult {
  provider: ProviderId;
  ok: boolean;
  stdout: string;
  stderr: string;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  aborted: boolean;
  timedOut: boolean;
  durationMs?: number;
  command?: string;
  args?: string[];
  cwd?: string;
  debugSummary?: string;
  failedAttempts?: FailedAttempt[];
  error?: string;
}

function truncatePreview(text: string, maxLen = 300): string {
  const clean = text.replace(/\r/g, '').trim();
  if (!clean) return '(vuoto)';
  return clean.length > maxLen ? `${clean.slice(0, maxLen)}…` : clean;
}

function truncateTail(text: string, maxLen = 300): string {
  const clean = text.replace(/\r/g, '').trim();
  if (!clean) return '(vuoto)';
  return clean.length > maxLen ? `…${clean.slice(-maxLen)}` : clean;
}

function formatArgsForLog(args: readonly string[]): string {
  return args
    .map((arg) => {
      const compact = arg.replace(/\s+/g, ' ').trim();
      return compact.length > 120
        ? JSON.stringify(`${compact.slice(0, 120)}…`)
        : JSON.stringify(compact);
    })
    .join(' ');
}

export function formatDebugSummary(params: {
  provider: ProviderId;
  command: string;
  args: string[];
  cwd: string;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  durationMs: number;
  stdout: string;
  stderr: string;
  transport?: 'argv' | 'stdin' | 'tempfile';
  promptBytes?: number;
  timedOut?: boolean;
  note?: string;
}): string {
  const metaParts = [
    `cwd=${params.cwd}`,
    `exit=${params.exitCode ?? 'null'}`,
    `signal=${params.signal ?? 'none'}`,
    `duration=${params.durationMs}ms`,
  ];
  if (params.transport) {
    metaParts.push(`transport=${params.transport}`);
  }
  if (typeof params.promptBytes === 'number') {
    metaParts.push(`promptBytes=${params.promptBytes}`);
  }

  const lines = [
    `[debug:${params.provider}] cmd=${params.command} args=[${formatArgsForLog(params.args)}]`,
    `  ${metaParts.join(' ')}`,
    `  stdout: ${truncatePreview(params.stdout, 300)}`,
    `  stderr: ${truncatePreview(params.stderr, 300)}`,
  ];
  if (params.timedOut || params.stdout.trim().length > 300) {
    lines.push(`  stdout_tail: ${truncateTail(params.stdout, 300)}`);
  }
  if (params.timedOut || params.stderr.trim().length > 300) {
    lines.push(`  stderr_tail: ${truncateTail(params.stderr, 300)}`);
  }
  if (params.note) {
    lines.push(`  note: ${params.note}`);
  }
  return redactSecrets(lines.join('\n'));
}

export async function appendDebugLog(cwd: string, summary: string): Promise<void> {
  const stamp = new Date().toISOString();
  const safeSummary = redactSecrets(summary);
  const entry = `--- ${stamp} ---\n${safeSummary}\n`;
  if (process.env.TRIKLY_DEBUG === '1') {
    process.stderr.write(entry);
  }
  try {
    const dir = path.join(path.resolve(cwd), '.trikly');
    const logPath = path.join(dir, 'debug.log');
    await mkdir(dir, { recursive: true });
    await appendFile(logPath, entry, {
      encoding: 'utf8',
      mode: 0o600,
    });
    // Tighten permissions on pre-existing debug.log files as well
    await chmod(logPath, 0o600).catch(() => {});
  } catch {
    // Debug logging must never break execution.
  }
}

export async function runProviderStream(
  options: StreamRunOptions,
): Promise<StreamRunResult> {
  const { provider, prompt, cwd, signal, onChunk } = options;
  const timeoutMs = options.timeoutMs ?? getDefaultTimeoutMs();
  const promptBytes = Buffer.byteLength(prompt, 'utf8');
  const startedAt = Date.now();

  let invocation: ProviderInvocation;
  try {
    invocation = buildProviderInvocation(provider, prompt);
  } catch (err: unknown) {
    const error = err instanceof Error ? err.message : String(err);
    const debugSummary = formatDebugSummary({
      provider: provider.id,
      command: provider.path ?? '(missing)',
      args: [],
      cwd,
      exitCode: null,
      signal: null,
      durationMs: Date.now() - startedAt,
      stdout: '',
      stderr: '',
      note: error,
    });
    await appendDebugLog(cwd, debugSummary);
    return {
      provider: provider.id,
      ok: false,
      stdout: '',
      stderr: '',
      exitCode: null,
      signal: null,
      aborted: false,
      timedOut: false,
      durationMs: Date.now() - startedAt,
      cwd,
      debugSummary,
      error,
    };
  }

  // Guard against launching the Antigravity GUI IDE instead of the headless CLI
  const hasCustomAgyArgs = Boolean(process.env.TRIKLY_AGY_ARGS?.trim());
  const allowGuiAgy = process.env.TRIKLY_ALLOW_GUI_AGY === '1';
  if (provider.id === 'agy' && !hasCustomAgyArgs && !allowGuiAgy) {
    const inspection = await inspectBinaryPath(invocation.command);
    if (inspection.isGuiIde) {
      const error =
        `Il binario "agy" (${invocation.command} → ${inspection.resolvedPath}) sembra essere il launcher GUI di Antigravity IDE, non la CLI headless.\n` +
        'Per evitare di aprire e richiudere l\'IDE, trikly non lo ha avviato.\n' +
        'Usa /use claude o /use codex, installa la CLI headless `agy` nel PATH, oppure imposta TRIKLY_AGY_ARGS (o TRIKLY_ALLOW_GUI_AGY=1 per forzare).';
      const debugSummary = formatDebugSummary({
        provider: provider.id,
        command: invocation.command,
        args: invocation.args,
        cwd,
        exitCode: null,
        signal: null,
        durationMs: Date.now() - startedAt,
        stdout: '',
        stderr: '',
        note: inspection.reason ?? 'GUI IDE launcher detected',
      });
      await appendDebugLog(cwd, debugSummary);
      return {
        provider: provider.id,
        ok: false,
        stdout: '',
        stderr: '',
        exitCode: null,
        signal: null,
        aborted: false,
        timedOut: false,
        durationMs: Date.now() - startedAt,
        command: invocation.command,
        args: invocation.args,
        cwd,
        debugSummary,
        error,
      };
    }
  }

  // For agy large prompts, materialize to .trikly/tmp/ and pass file instruction
  // (agy -p ignores piped stdin when a prompt argument is provided).
  if (invocation.transport === 'tempfile' && invocation.stdinPayload !== undefined) {
    const tempFile = await prepareLargePromptFile(cwd, invocation.stdinPayload);
    invocation = {
      ...invocation,
      args: [
        '-p',
        `Read the complete prompt and instructions from ${tempFile.relPath} and follow them completely.`,
      ],
      stdinPayload: undefined,
      tempFilePath: tempFile.absPath,
    };
  }

  return new Promise<StreamRunResult>((resolve) => {
    let stdout = '';
    let stderr = '';
    let stdoutBuffer = '';
    let stderrBuffer = '';
    let aborted = false;
    let timedOut = false;
    let settled = false;
    let killTimer: NodeJS.Timeout | undefined;
    let timeoutTimer: NodeJS.Timeout | undefined;

    const useStdinPipe = invocation.stdinPayload !== undefined;
    const child = spawn(invocation.command, invocation.args, {
      cwd,
      stdio: useStdinPipe ? ['pipe', 'pipe', 'pipe'] : ['ignore', 'pipe', 'pipe'],
      env: process.env,
    });

    if (useStdinPipe && child.stdin) {
      child.stdin.on('error', () => {
        // Ignore EPIPE if child exits before consuming stdin.
      });
      child.stdin.end(invocation.stdinPayload, 'utf8');
    }

    const flushLineBuffer = (
      buffer: string,
      stream: 'stdout' | 'stderr',
    ): string => {
      const parts = buffer.split(/\r?\n/);
      const remainder = parts.pop() ?? '';
      for (const line of parts) {
        onChunk?.(`${line}\n`, stream);
      }
      return remainder;
    };

    const cleanup = (): void => {
      if (killTimer) clearTimeout(killTimer);
      if (timeoutTimer) clearTimeout(timeoutTimer);
      signal?.removeEventListener('abort', onAbort);
      if (invocation.tempFilePath) {
        void rm(invocation.tempFilePath, { force: true }).catch(() => {});
      }
    };

    const stopChild = (): void => {
      if (!child.killed) {
        child.kill('SIGTERM');
        killTimer = setTimeout(() => {
          if (!child.killed) {
            child.kill('SIGKILL');
          }
        }, 1500);
      }
    };

    const resetInactivityTimer = (): void => {
      if (settled) return;
      if (timeoutTimer) clearTimeout(timeoutTimer);
      timeoutTimer = setTimeout(() => {
        timedOut = true;
        stopChild();
      }, timeoutMs);
    };

    const onAbort = (): void => {
      aborted = true;
      stopChild();
    };

    if (signal?.aborted) {
      aborted = true;
      stopChild();
    } else {
      signal?.addEventListener('abort', onAbort, { once: true });
    }

    resetInactivityTimer();

    child.stdout?.on('data', (chunk: Buffer) => {
      resetInactivityTimer();
      const text = chunk.toString('utf8');
      stdout += text;
      stdoutBuffer = flushLineBuffer(stdoutBuffer + text, 'stdout');
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      resetInactivityTimer();
      const text = chunk.toString('utf8');
      stderr += text;
      stderrBuffer = flushLineBuffer(stderrBuffer + text, 'stderr');
    });

    child.on('error', async (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      const durationMs = Date.now() - startedAt;
      const debugSummary = formatDebugSummary({
        provider: provider.id,
        command: invocation.command,
        args: invocation.args,
        cwd,
        exitCode: null,
        signal: null,
        durationMs,
        stdout,
        stderr,
        note: `spawn error: ${err.message}`,
      });
      await appendDebugLog(cwd, debugSummary);
      resolve({
        provider: provider.id,
        ok: false,
        stdout,
        stderr,
        exitCode: null,
        signal: null,
        aborted,
        timedOut,
        durationMs,
        command: invocation.command,
        args: invocation.args,
        cwd,
        debugSummary,
        error: `Errore avvio ${provider.id}: ${err.message}`,
      });
    });

    child.on('close', async (code, closeSignal) => {
      if (settled) return;
      settled = true;
      cleanup();

      if (stdoutBuffer.length > 0) {
        onChunk?.(stdoutBuffer, 'stdout');
      }
      if (stderrBuffer.length > 0) {
        onChunk?.(stderrBuffer, 'stderr');
      }

      const durationMs = Date.now() - startedAt;
      const emptyStdout = stdout.trim().length === 0;
      const ok = !aborted && !timedOut && code === 0 && closeSignal === null && !emptyStdout;

      const stderrHead = stderr.trim().split(/\r?\n/)[0]?.trim() ?? '';
      const error = aborted
        ? 'Operazione interrotta dall\'utente.'
        : timedOut
          ? `Timeout provider ${provider.id} (${Math.round(timeoutMs / 1000)}s)${emptyStdout ? ' senza output' : ''}.`
          : code !== 0 || closeSignal !== null
            ? `Provider ${provider.id} terminato con exit=${code ?? 'null'} signal=${closeSignal ?? 'none'}${stderrHead ? ` — ${stderrHead}` : ''}.`
            : emptyStdout
              ? `Provider ${provider.id} terminato con exit=0 senza alcun output su stdout (verifica che non apra la GUI/IDE o che sia autenticato).`
              : undefined;

      const debugSummary = formatDebugSummary({
        provider: provider.id,
        command: invocation.command,
        args: invocation.args,
        cwd,
        exitCode: code,
        signal: closeSignal,
        durationMs,
        stdout,
        stderr,
        transport: invocation.transport,
        promptBytes,
        timedOut,
        note: error,
      });
      await appendDebugLog(cwd, debugSummary);

      resolve({
        provider: provider.id,
        ok,
        stdout,
        stderr,
        exitCode: code,
        signal: closeSignal,
        aborted,
        timedOut,
        durationMs,
        command: invocation.command,
        args: invocation.args,
        cwd,
        debugSummary,
        error,
      });
    });
  });
}

export interface RoutePromptOptions {
  providers: ProviderInfo[];
  selection: ProviderSelection;
  prompt: string;
  cwd: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  allowFailover?: boolean;
  onProviderStart?: (providerId: ProviderId) => void;
  onChunk?: (line: string, stream: 'stdout' | 'stderr', providerId: ProviderId) => void;
  onFallback?: (from: ProviderId, to: ProviderId, reason: string) => void;
}

const RATE_LIMIT_REGEX =
  /429|rate[\s-]?limit|quota|too many requests|overloaded|capacity|limit reached/i;

export function classifyFailure(result: StreamRunResult): string {
  if (result.timedOut) {
    return 'timeout';
  }
  if (RATE_LIMIT_REGEX.test(result.stderr) || RATE_LIMIT_REGEX.test(result.stdout)) {
    return 'rate-limit/quota';
  }
  return result.error ?? 'errore provider';
}

export function resolveCandidateProviders(
  providers: ProviderInfo[],
  selection: ProviderSelection,
  allowFailover = true,
): ProviderInfo[] {
  const byId = new Map<ProviderId, ProviderInfo>(
    providers.map((provider) => [provider.id, provider]),
  );

  if (selection === 'auto') {
    const candidates: ProviderInfo[] = [];
    for (const id of PROVIDER_ORDER) {
      const info = byId.get(id);
      if (info && info.status === 'connected') {
        candidates.push(info);
      }
    }
    return candidates;
  }

  const candidates: ProviderInfo[] = [];
  const chosen = byId.get(selection);
  if (chosen && chosen.status === 'connected') {
    candidates.push(chosen);
  }

  if (allowFailover) {
    for (const id of PROVIDER_ORDER) {
      if (id === selection) continue;
      const fallback = byId.get(id);
      if (fallback && fallback.status === 'connected') {
        candidates.push(fallback);
      }
    }
  }

  return candidates;
}

export async function routePrompt(
  options: RoutePromptOptions,
): Promise<StreamRunResult> {
  const noFallbackEnv =
    process.env.TRIKLY_NO_FALLBACK === '1' ||
    process.env.TRIKLY_NO_FALLBACK === 'true';
  const allowFailover = noFallbackEnv ? false : (options.allowFailover ?? true);
  const candidates = resolveCandidateProviders(
    options.providers,
    options.selection,
    allowFailover,
  );

  if (candidates.length === 0) {
    const message =
      options.selection === 'auto'
        ? 'Nessun provider CLI disponibile (agy, claude, codex non trovati nel PATH). Usa /providers per i dettagli.'
        : `Provider "${options.selection}" non disponibile nel PATH. Usa /providers o /use auto.`;

    return {
      provider: options.selection === 'auto' ? 'agy' : options.selection,
      ok: false,
      stdout: '',
      stderr: '',
      exitCode: null,
      signal: null,
      aborted: false,
      timedOut: false,
      error: message,
    };
  }

  let lastResult: StreamRunResult | null = null;
  const failedAttempts: FailedAttempt[] = [];

  for (let i = 0; i < candidates.length; i++) {
    const candidate = candidates[i];
    if (!candidate) continue;

    options.onProviderStart?.(candidate.id);
    const result = await runProviderStream({
      provider: candidate,
      prompt: options.prompt,
      cwd: options.cwd,
      signal: options.signal,
      timeoutMs: options.timeoutMs,
      onChunk: (line, stream) => options.onChunk?.(line, stream, candidate.id),
    });

    if (result.ok || result.aborted) {
      return failedAttempts.length > 0
        ? { ...result, failedAttempts }
        : result;
    }

    const reason = classifyFailure(result);
    failedAttempts.push({
      provider: candidate.id,
      reason,
      debugSummary: result.debugSummary,
    });
    lastResult = result;

    const nextCandidate = candidates[i + 1];
    if (nextCandidate) {
      const detail =
        result.error && result.error !== reason
          ? `${reason} — ${result.error.split('\n')[0]}`
          : reason;
      options.onFallback?.(candidate.id, nextCandidate.id, detail);
    }
  }

  if (lastResult) {
    return { ...lastResult, failedAttempts };
  }

  return {
    provider: 'agy',
    ok: false,
    stdout: '',
    stderr: '',
    exitCode: null,
    signal: null,
    aborted: false,
    timedOut: false,
    failedAttempts,
    error: 'Tutti i provider disponibili hanno fallito.',
  };
}

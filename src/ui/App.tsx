import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Box, useApp, useInput, useStdout } from 'ink';
import { runAgentLoop, type LiveEventPayload } from '../core/agent.js';
import { EngineSession } from '../engine/session.js';
import {
  formatArenaComparison,
  pickArenaEntry,
  runArena,
  type ArenaResult,
} from '../core/arena.js';
import { CheckpointManager } from '../core/checkpoint.js';
import { formatHelpText } from '../core/commands.js';
import {
  buildContextReport,
  buildPinnedFilesPrompt,
  extractFileMentions,
} from '../core/context.js';
import { detectProviders, PROVIDERS_META } from '../core/detect.js';
import { runDoctor } from '../core/doctor.js';
import {
  commitChanges,
  extractConventionalCommit,
  getGitDiff,
  getGitStatus,
} from '../core/git.js';
import {
  countConfiguredHooks,
  formatHooksSummary,
  loadHooksConfig,
} from '../core/hooks.js';
import {
  getWorkspaceTrustStatus,
  normalizeWorkspacePath,
  revokeWorkspaceTrust,
  trustWorkspace,
} from '../core/trust.js';
import {
  getLocale,
  getLocaleDisplayName,
  isLocale,
  saveLocale,
  t,
  type Locale,
} from '../core/i18n.js';
import {
  detectProjectCheckCommand,
  generateProjectMemory,
  loadProjectMemory,
} from '../core/memory.js';
import {
  describePermissionMode,
  isPermissionMode,
  loadPermissionRules,
  nextPermissionMode,
  type PermissionMode,
} from '../core/permissions.js';
import { routePrompt } from '../core/router.js';
import { SandboxManager } from '../core/sandbox.js';
import { SessionManager } from '../core/session.js';
import {
  buildActiveSkillsPrompt,
  installSkillFromGitHub,
  listSkills,
  loadSkill,
} from '../core/skills.js';
import { runCommand, undoLastEdit } from '../core/tools.js';
import type {
  AgentRole,
  FeedItem,
  LiveActivity,
  LiveStep,
  PendingApproval,
  PendingApprovalInput,
  ProviderId,
  ProviderInfo,
  ProviderSelection,
  SystemTone,
  ToolName,
  TurnTrace,
} from '../core/types.js';
import { ApprovalPrompt } from './ApprovalPrompt.js';
import { Feed } from './Feed.js';
import { Header } from './Header.js';
import { LanguagePicker } from './LanguagePicker.js';
import { LiveStatus } from './LiveStatus.js';
import type { MascotMood } from './Mascot.js';
import { PromptInput } from './PromptInput.js';
import { StatusBar } from './StatusBar.js';
import { TodoList } from './TodoList.js';
import type { TodoListState } from './todoTracker.js';
import { runTuiVerification, runTuiWorkflow } from './workflowRunner.js';

export interface AppProps {
  cwd: string;
  autoApprove: boolean;
  initialProvider?: ProviderSelection;
  onRequestRestart?: () => void;
}

const INITIAL_PROVIDERS: ProviderInfo[] = (['agy', 'claude', 'codex'] as const).map(
  (id) => ({
    id,
    name: PROVIDERS_META[id].name,
    binary: PROVIDERS_META[id].binary,
    status: 'missing',
    path: null,
    version: null,
    checkedAt: new Date().toISOString(),
  }),
);

function createId(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
}

function isProviderSelection(value: string): value is ProviderSelection {
  return (
    value === 'auto' ||
    value === 'agy' ||
    value === 'claude' ||
    value === 'codex'
  );
}

function isProviderId(value: string): value is ProviderId {
  return value === 'agy' || value === 'claude' || value === 'codex';
}

function toolToActivity(toolName: ToolName): LiveActivity {
  switch (toolName) {
    case 'list_files':
    case 'read_file':
    case 'search_code':
      return 'reading';
    case 'apply_edit':
    case 'create_file':
    case 'edit_file':
    case 'delete_file':
    case 'rename_file':
    case 'apply_patch':
    case 'undo_last_edit':
      return 'editing';
    case 'run_command':
      return 'testing';
  }
}

export function App({
  cwd,
  autoApprove,
  initialProvider,
  onRequestRestart,
}: AppProps) {
  const { exit } = useApp();
  const { stdout } = useStdout();
  const session = useMemo(() => new SessionManager(cwd), [cwd]);
  const checkpoints = useMemo(() => new CheckpointManager(cwd), [cwd]);
  const sandboxes = useMemo(() => new SandboxManager(cwd), [cwd]);

  const [rows, setRows] = useState<number>(stdout.rows ?? 24);
  const [providers, setProviders] = useState<ProviderInfo[]>(INITIAL_PROVIDERS);
  const [selectedProvider, setSelectedProvider] = useState<ProviderSelection>(
    initialProvider ?? 'auto',
  );
  const [activeProvider, setActiveProvider] = useState<ProviderId | null>(null);
  const [activeRole, setActiveRole] = useState<AgentRole>('default');
  const [permissionMode, setPermissionMode] = useState<PermissionMode>(
    autoApprove ? 'auto' : 'manual',
  );
  const [feed, setFeed] = useState<FeedItem[]>([]);
  const [promptHistory, setPromptHistory] = useState<string[]>([]);
  const [isBusy, setIsBusy] = useState(true);
  const [hasError, setHasError] = useState(false);
  const [showSuccess, setShowSuccess] = useState(false);
  const [hasInteracted, setHasInteracted] = useState(false);
  const [showLanguagePicker, setShowLanguagePicker] = useState(false);
  const [statusText, setStatusText] = useState(() => t('status.detecting'));
  const [elapsedMs, setElapsedMs] = useState(0);
  const [liveSteps, setLiveSteps] = useState<LiveStep[]>([]);
  const [liveActivity, setLiveActivity] = useState<LiveActivity>('thinking');
  const [todoState, setTodoState] = useState<TodoListState | null>(null);
  const [pendingApproval, setPendingApproval] =
    useState<PendingApproval | null>(null);

  const abortControllerRef = useRef<AbortController | null>(null);
  const busyStartRef = useRef<number | null>(Date.now());
  const streamItemIdRef = useRef<string | null>(null);
  const successTimerRef = useRef<NodeJS.Timeout | null>(null);
  const lastArenaRef = useRef<ArenaResult | null>(null);
  const lastTraceRef = useRef<TurnTrace | null>(null);
  const liveStepsRef = useRef<LiveStep[]>([]);

  const handleLiveEvent = useCallback((event: LiveEventPayload) => {
    const now = Date.now();
    if (event.kind === 'thought') {
      setLiveActivity('thinking');
      const step: LiveStep = {
        id: createId('step'),
        kind: 'thought',
        label: event.label,
        target: event.target,
        status: 'ok',
        startedAt: now,
      };
      liveStepsRef.current = [...liveStepsRef.current, step];
      setLiveSteps(liveStepsRef.current);
      return;
    }

    if (event.kind === 'provider_switch') {
      setLiveActivity('thinking');
      const step: LiveStep = {
        id: createId('step'),
        kind: 'provider_switch',
        label: event.label,
        target: event.target,
        status: 'error',
        startedAt: now,
      };
      liveStepsRef.current = [...liveStepsRef.current, step];
      setLiveSteps(liveStepsRef.current);
      return;
    }

    if (event.kind === 'tool_start') {
      if (event.toolName) {
        setLiveActivity(toolToActivity(event.toolName));
      }
      const step: LiveStep = {
        id: createId('step'),
        kind: 'tool_start',
        label: event.label,
        target: event.target,
        toolName: event.toolName,
        status: 'running',
        startedAt: now,
      };
      liveStepsRef.current = [...liveStepsRef.current, step];
      setLiveSteps(liveStepsRef.current);
      return;
    }

    if (event.kind === 'tool_end') {
      const steps = [...liveStepsRef.current];
      for (let i = steps.length - 1; i >= 0; i--) {
        const s = steps[i];
        if (s && s.kind === 'tool_start' && s.status === 'running' && s.label === event.label) {
          steps[i] = {
            ...s,
            status: event.ok ? 'ok' : 'error',
            durationMs: event.durationMs ?? now - s.startedAt,
            target: event.target ?? s.target,
          };
          break;
        }
      }
      liveStepsRef.current = steps;
      setLiveSteps(steps);
      setLiveActivity(event.ok ? 'thinking' : 'error');
      return;
    }

    if (event.kind === 'done' || event.kind === 'error') {
      setLiveActivity(event.kind === 'done' ? 'success' : 'error');
    }
  }, []);

  const triggerSuccess = useCallback(() => {
    if (successTimerRef.current) {
      clearTimeout(successTimerRef.current);
    }
    setShowSuccess(true);
    successTimerRef.current = setTimeout(() => {
      setShowSuccess(false);
      successTimerRef.current = null;
    }, 1800);
  }, []);

  useEffect(() => {
    return () => {
      if (successTimerRef.current) {
        clearTimeout(successTimerRef.current);
      }
    };
  }, []);

  const appendSystem = useCallback(
    (tone: SystemTone, text: string, diff?: string) => {
      setFeed((prev) => [
        ...prev,
        {
          id: createId('sys'),
          kind: 'system',
          tone,
          text,
          diff,
          timestamp: new Date().toISOString(),
        },
      ]);
    },
    [],
  );

  const applyLanguageSwitch = useCallback(
    async (nextLocale: Locale) => {
      setShowLanguagePicker(false);
      await saveLocale(nextLocale);
      await session.save();
      const name = getLocaleDisplayName(nextLocale);
      appendSystem('success', t('lang.changed', { name }, nextLocale));
      setStatusText(t('lang.changed', { name }, nextLocale));
      setTimeout(() => {
        onRequestRestart?.();
        exit();
      }, 350);
    },
    [appendSystem, exit, onRequestRestart, session],
  );

  const refreshProviders = useCallback(
    async (announce = false) => {
      setIsBusy(true);
      busyStartRef.current = Date.now();
      setStatusText(t('status.detecting'));
      const detected = await detectProviders();
      setProviders(detected);

      const firstConnected =
        detected.find((p) => p.status === 'connected')?.id ?? null;
      setActiveProvider((prev) => {
        if (prev && detected.some((p) => p.id === prev && p.status === 'connected')) {
          return prev;
        }
        return firstConnected;
      });

      if (announce) {
        const lines = detected.map((info) => {
          const badge =
            info.status === 'connected'
              ? `● ${t('sys.connected')}`
              : `○ ${t('sys.missing')}`;
          const details =
            info.status === 'connected'
              ? `${info.path ?? ''}${info.version ? ` (${info.version})` : ''}`
              : t('sys.notInPath');
          return `  ${info.id.padEnd(7)} ${badge.padEnd(13)} ${details}`;
        });
        appendSystem(
          firstConnected ? 'info' : 'warning',
          `${t('sys.providerStatusTitle')}\n${lines.join('\n')}`,
        );
      }

      setIsBusy(false);
      busyStartRef.current = null;
      setElapsedMs(0);
      setStatusText(t('status.ready'));
      return detected;
    },
    [appendSystem],
  );

  // Track terminal height for fullscreen layout
  useEffect(() => {
    const handleResize = () => {
      setRows(stdout.rows ?? 24);
    };
    handleResize();
    stdout.on('resize', handleResize);
    return () => {
      stdout.off('resize', handleResize);
    };
  }, [stdout]);

  // Elapsed timer while busy
  useEffect(() => {
    if (!isBusy) return;
    const timer = setInterval(() => {
      if (busyStartRef.current !== null) {
        setElapsedMs(Date.now() - busyStartRef.current);
      }
    }, 100);
    return () => clearInterval(timer);
  }, [isBusy]);

  // Initial session load & provider detection
  useEffect(() => {
    let mounted = true;
    (async () => {
      const loaded = await session.load();
      if (!mounted) return;
      if (initialProvider) {
        session.setSelectedProvider(initialProvider);
        setSelectedProvider(initialProvider);
        await session.save();
      } else {
        setSelectedProvider(loaded.selectedProvider);
      }

      const detected = await refreshProviders(false);
      if (!mounted) return;

      const connectedNames = detected
        .filter((p) => p.status === 'connected')
        .map((p) => p.id);

      if (connectedNames.length > 0) {
        appendSystem(
          'success',
          t('sys.clisFound', { clis: connectedNames.join(', ') }),
        );
      } else {
        appendSystem('warning', t('sys.noClis'));
      }

      const hooksCfg = await loadHooksConfig(cwd);
      const hooksCount = countConfiguredHooks(hooksCfg);
      if (hooksCount > 0) {
        const trustStatus = await getWorkspaceTrustStatus(cwd);
        if (!trustStatus.trusted) {
          appendSystem(
            'warning',
            trustStatus.reason === 'hooks_changed'
              ? t('trust.hooksChanged', { count: hooksCount })
              : t('trust.hooksBlocked', { count: hooksCount }),
          );
        }
      }
    })();

    return () => {
      mounted = false;
    };
  }, [session, cwd, initialProvider, refreshProviders, appendSystem]);

  const requestApproval = useCallback(
    (approval: PendingApprovalInput): Promise<boolean> => {
      setStatusText(t('status.awaitingApproval'));
      return new Promise<boolean>((resolve) => {
        setPendingApproval({
          ...approval,
          resolve: (approved: boolean) => {
            setPendingApproval(null);
            setStatusText(
              approved ? t('status.confirmed') : t('status.cancelled'),
            );
            resolve(approved);
          },
        });
      });
    },
    [],
  );

  const handleExit = useCallback(async () => {
    try {
      await session.save();
    } catch {
      // Ignore save error on shutdown.
    }
    exit();
  }, [session, exit]);

  // Global keyboard shortcuts: Ctrl+C, Esc (cancel active turn), Shift+Tab (cycle permissions)
  useInput((input, key) => {
    if (key.ctrl && input === 'c') {
      if (pendingApproval) {
        pendingApproval.resolve(false);
        return;
      }
      if (showLanguagePicker) {
        setShowLanguagePicker(false);
        return;
      }
      if (abortControllerRef.current) {
        abortControllerRef.current.abort();
        return;
      }
      void handleExit();
      return;
    }

    if (
      key.escape &&
      !pendingApproval &&
      !showLanguagePicker &&
      abortControllerRef.current
    ) {
      abortControllerRef.current.abort();
      return;
    }

    if (key.shift && key.tab && !pendingApproval && !showLanguagePicker) {
      setPermissionMode((prev) => {
        const next = nextPermissionMode(prev);
        appendSystem(
          'info',
          t('sys.permSet', { mode: describePermissionMode(next) }),
        );
        return next;
      });
    }
  });

  const executeAgentTurn = useCallback(
    async (
      userMessage: string,
      opts?: {
        role?: AgentRole;
        selectionOverride?: ProviderSelection;
        handoffContext?: string;
        displayUserText?: string;
      },
    ) => {
      const role = opts?.role ?? 'default';
      const targetSelection = opts?.selectionOverride ?? selectedProvider;
      const roleTag = role !== 'default' ? `[${role}] ` : '';

      setFeed((prev) => [
        ...prev,
        {
          id: createId('user'),
          kind: 'user',
          text: opts?.displayUserText ?? userMessage,
          timestamp: new Date().toISOString(),
        },
      ]);

      session.addMessage('user', userMessage);
      await session.save();

      const activeSkillsPrompt = await buildActiveSkillsPrompt(
        cwd,
        session.getActiveSkills(),
      );

      const controller = new AbortController();
      abortControllerRef.current = controller;
      const turnStartedAt = Date.now();
      liveStepsRef.current = [];
      setLiveSteps([]);
      setLiveActivity('thinking');
      setActiveRole(role);
      setHasError(false);
      setShowSuccess(false);
      setIsBusy(true);
      busyStartRef.current = turnStartedAt;
      setElapsedMs(0);
      setStatusText(
        targetSelection === 'auto'
          ? `${roleTag}${t('status.routing')}`
          : `${roleTag}${t('status.starting', { provider: targetSelection })}`,
      );

      const engineSession = new EngineSession({
        cwd,
        conversationSession: session,
        checkpoints,
        externalSignal: controller.signal,
      });

      try {
        const result = await runAgentLoop({
          userMessage,
          providers,
          selection: targetSelection,
          session,
          autoApprove: permissionMode === 'auto',
          permissionMode,
          role,
          activeSkillsPrompt,
          handoffContext: opts?.handoffContext,
          checkpoints,
          allowFailover: true,
          signal: controller.signal,
          engineSession,
          requestApproval,
          callbacks: {
            onStatusChange: (nextStatus) => {
              setStatusText(nextStatus);
            },
            onProviderStart: (providerId) => {
              setActiveProvider(providerId);
            },
            onFallback: (from, to, reason) => {
              appendSystem(
                'warning',
                t('sys.failoverNotice', { from, to, reason }),
              );
            },
            onStreamStart: (providerId, streamRole) => {
              const id = createId('asst');
              streamItemIdRef.current = id;
              setFeed((prev) => [
                ...prev,
                {
                  id,
                  kind: 'assistant',
                  provider: providerId,
                  role: streamRole,
                  text: '',
                  streaming: true,
                  timestamp: new Date().toISOString(),
                },
              ]);
            },
            onStreamChunk: (chunk) => {
              const id = streamItemIdRef.current;
              if (!id) return;
              setFeed((prev) =>
                prev.map((item) =>
                  item.id === id && item.kind === 'assistant'
                    ? { ...item, text: item.text + chunk }
                    : item,
                ),
              );
            },
            onStreamEnd: (_providerId, fullText) => {
              const id = streamItemIdRef.current;
              streamItemIdRef.current = null;
              if (!id) return;
              setFeed((prev) =>
                prev.map((item) =>
                  item.id === id && item.kind === 'assistant'
                    ? { ...item, text: fullText, streaming: false }
                    : item,
                ),
              );
            },
            onToolStart: (call) => {
              setStatusText(
                `${roleTag}${t('status.runningTool', { tool: call.name })}`,
              );
            },
            onLiveEvent: handleLiveEvent,
            onToolResult: (call, toolResult) => {
              setFeed((prev) => [
                ...prev,
                {
                  id: createId('tool'),
                  kind: 'tool',
                  name: call.name,
                  ok: toolResult.ok,
                  summary:
                    toolResult.filePath ??
                    (typeof call.args.command === 'string'
                      ? call.args.command
                      : typeof call.args.query === 'string'
                        ? call.args.query
                        : ''),
                  output: toolResult.output,
                  diff: toolResult.diff,
                  filePath: toolResult.filePath,
                  timestamp: new Date().toISOString(),
                },
              ]);
            },
          },
        });

        const totalDurationMs = Date.now() - turnStartedAt;
        const recordedSteps = [...liveStepsRef.current];
        if (recordedSteps.length > 0) {
          lastTraceRef.current = {
            provider: result.lastProvider,
            role,
            ok: result.ok && !result.aborted,
            totalDurationMs,
            steps: recordedSteps,
            createdAt: new Date().toISOString(),
          };
          setFeed((prev) => [
            ...prev,
            {
              id: createId('trace'),
              kind: 'trace_summary',
              ok: result.ok && !result.aborted,
              durationMs: totalDurationMs,
              stepCount: recordedSteps.length,
              timestamp: new Date().toISOString(),
            },
          ]);
        }

        if (result.aborted) {
          setHasError(false);
          appendSystem('warning', t('sys.aborted'));
        } else if (!result.ok && result.error) {
          setHasError(true);
          appendSystem('error', result.error);
        } else {
          setHasError(false);
          if (role === 'planner' && result.finalText.trim().length > 0) {
            session.setActivePlan(result.finalText.trim());
            await session.save();
            appendSystem('success', t('sys.planSaved'));
          }
          if (result.checkpoint) {
            appendSystem(
              'info',
              t('sys.checkpointCreated', {
                id: result.checkpoint.id,
                count: result.checkpoint.files.length,
              }),
            );
          }
          triggerSuccess();
        }
      } catch (err: unknown) {
        setHasError(true);
        const message = err instanceof Error ? err.message : String(err);
        appendSystem('error', t('sys.unexpectedError', { error: message }));
      } finally {
        engineSession.dispose();
        abortControllerRef.current = null;
        streamItemIdRef.current = null;
        liveStepsRef.current = [];
        setLiveSteps([]);
        setPendingApproval(null);
        setActiveRole('default');
        setIsBusy(false);
        busyStartRef.current = null;
        setElapsedMs(0);
        setStatusText(t('status.ready'));
      }
    },
    [
      appendSystem,
      checkpoints,
      cwd,
      handleLiveEvent,
      permissionMode,
      providers,
      requestApproval,
      selectedProvider,
      session,
      triggerSuccess,
    ],
  );

  const handleSlashCommand = useCallback(
    async (raw: string) => {
      const [cmdRaw = '', ...rest] = raw.trim().split(/\s+/);
      const cmd = cmdRaw.toLowerCase();
      const arg = rest.join(' ').trim();

      switch (cmd) {
        case '/language': {
          if (!arg) {
            setShowLanguagePicker(true);
            return;
          }
          const code = arg.toLowerCase();
          if (!isLocale(code)) {
            appendSystem('warning', t('lang.invalid'));
            return;
          }
          await applyLanguageSwitch(code);
          return;
        }

        case '/providers':
          await refreshProviders(true);
          return;

        case '/doctor': {
          setIsBusy(true);
          busyStartRef.current = Date.now();
          setStatusText(t('status.diagnosing'));
          try {
            const diag = await runDoctor(cwd, session, checkpoints);
            appendSystem(diag.ok ? 'info' : 'warning', diag.report);
          } finally {
            setIsBusy(false);
            busyStartRef.current = null;
            setElapsedMs(0);
            setStatusText(t('status.ready'));
          }
          return;
        }

        case '/permissions': {
          const target = arg.trim();
          if (!target) {
            appendSystem(
              'info',
              t('sys.permCurrent', {
                mode: describePermissionMode(permissionMode),
              }),
            );
            return;
          }
          if (!isPermissionMode(target)) {
            appendSystem('warning', t('sys.permUsage'));
            return;
          }
          setPermissionMode(target);
          appendSystem(
            'success',
            t('sys.permSet', { mode: describePermissionMode(target) }),
          );
          triggerSuccess();
          return;
        }

        case '/hooks': {
          const config = await loadHooksConfig(cwd);
          const count = countConfiguredHooks(config);
          const trustStatus = await getWorkspaceTrustStatus(cwd);
          const summary = formatHooksSummary(config);
          appendSystem(
            count > 0 && !trustStatus.trusted ? 'warning' : 'info',
            count > 0 && !trustStatus.trusted
              ? `${summary}\n${
                  trustStatus.reason === 'hooks_changed'
                    ? t('trust.hooksChanged', { count })
                    : t('trust.hooksBlocked', { count })
                }`
              : summary,
          );
          return;
        }

        case '/trust': {
          const sub = arg.toLowerCase();
          const normPath = normalizeWorkspacePath(cwd);
          if (sub === 'revoke' || sub === 'off') {
            const revoked = await revokeWorkspaceTrust(cwd);
            appendSystem(
              revoked ? 'info' : 'warning',
              revoked
                ? t('trust.revoked', { path: normPath })
                : t('trust.notTrustedYet', { path: normPath }),
            );
            return;
          }
          if (sub === 'status') {
            const trustStatus = await getWorkspaceTrustStatus(cwd);
            const hooksCfg = await loadHooksConfig(cwd);
            const hooksCount = countConfiguredHooks(hooksCfg);
            appendSystem(
              trustStatus.trusted ? 'success' : 'warning',
              trustStatus.trusted
                ? t('trust.trusted', { path: normPath })
                : trustStatus.reason === 'hooks_changed'
                  ? t('trust.hooksChanged', { count: hooksCount })
                  : trustStatus.reason === 'settings_changed'
                    ? t('trust.settingsChanged', { path: normPath })
                    : t('trust.untrusted', { path: normPath }),
            );
            return;
          }
          if (sub === 'grant' || sub === 'on') {
            await trustWorkspace(cwd);
            appendSystem('success', t('trust.granted', { path: normPath }));
            triggerSuccess();
            return;
          }

          const trustStatus = await getWorkspaceTrustStatus(cwd);
          if (trustStatus.trusted) {
            appendSystem('success', t('trust.trusted', { path: normPath }));
            return;
          }
          const hooksCfg = await loadHooksConfig(cwd);
          const hooksCount = countConfiguredHooks(hooksCfg);
          const approved = await requestApproval({
            kind: 'trust',
            cwd: normPath,
            hooksCount,
          });
          if (approved) {
            await trustWorkspace(cwd);
            appendSystem('success', t('trust.granted', { path: normPath }));
            triggerSuccess();
          } else {
            appendSystem('info', t('trust.untrusted', { path: normPath }));
          }
          return;
        }

        case '/compact': {
          const messages = session.getData().messages;
          if (messages.length < 2) {
            appendSystem('info', t('sys.compactTooShort'));
            return;
          }
          const beforeChars = messages.reduce(
            (sum, m) => sum + m.content.length,
            0,
          );
          setIsBusy(true);
          busyStartRef.current = Date.now();
          setStatusText(t('status.compacting'));
          const controller = new AbortController();
          abortControllerRef.current = controller;

          try {
            const transcript = messages
              .map((m) => `[${m.role.toUpperCase()}] ${m.content.slice(0, 500)}`)
              .join('\n');
            const compactPrompt = [
              'Summarize concisely (max 10 bullets) the key facts, decisions, modified files, and next steps from this conversation:',
              transcript,
            ].join('\n\n');

            let summary = '';
            const res = await routePrompt({
              providers,
              selection: selectedProvider,
              prompt: compactPrompt,
              cwd,
              signal: controller.signal,
              allowFailover: true,
              timeoutMs: 45_000,
            });
            if (res.ok && res.stdout.trim().length > 0) {
              summary = res.stdout.trim();
            } else {
              summary = session.buildHandoffSummary(6);
            }

            session.replaceMessagesWithSummary(summary);
            await session.save();
            const afterChars = summary.length;
            appendSystem(
              'success',
              t('sys.compactDone', {
                before: beforeChars,
                after: afterChars,
                tokens: Math.max(0, Math.round((beforeChars - afterChars) / 4)),
              }),
            );
            triggerSuccess();
          } finally {
            abortControllerRef.current = null;
            setIsBusy(false);
            busyStartRef.current = null;
            setElapsedMs(0);
            setStatusText(t('status.ready'));
          }
          return;
        }

        case '/resume': {
          if (!arg) {
            const saved = await session.listSavedSessions(10);
            if (saved.length === 0) {
              appendSystem('info', t('sys.noSavedSessions'));
              return;
            }
            const lines = saved.map(
              (s) => `  ${s.id}  [${s.messageCount}]  ${s.preview}`,
            );
            appendSystem(
              'info',
              `${t('sys.savedSessionsHeader')}\n${lines.join('\n')}`,
            );
            return;
          }
          const restored = await session.resumeSession(arg);
          appendSystem(restored.ok ? 'success' : 'warning', restored.output);
          if (restored.ok) {
            setSelectedProvider(session.getSelectedProvider());
            triggerSuccess();
          }
          return;
        }

        case '/use': {
          const target = arg.toLowerCase();
          if (!isProviderSelection(target)) {
            appendSystem('warning', '/use <agy|claude|codex|auto>');
            return;
          }
          setSelectedProvider(target);
          session.setSelectedProvider(target);
          session.addAction('command', '/use', target, true);
          await session.save();
          if (target !== 'auto') {
            setActiveProvider(target);
          } else {
            const firstConnected =
              providers.find((p) => p.status === 'connected')?.id ?? null;
            setActiveProvider(firstConnected);
          }
          appendSystem('success', t('sys.providerSet', { provider: target }));
          triggerSuccess();
          return;
        }

        case '/handoff': {
          const [targetRaw = '', ...taskParts] = rest;
          const target = targetRaw.toLowerCase();
          if (!isProviderId(target)) {
            appendSystem('warning', '/handoff <agy|claude|codex> [note]');
            return;
          }
          const summary = session.buildHandoffSummary(8);
          setSelectedProvider(target);
          setActiveProvider(target);
          session.setSelectedProvider(target);
          session.addAction('command', '/handoff', target, true);
          await session.save();

          const task =
            taskParts.join(' ').trim() ||
            'Continue the task in progress from the handoff context.';

          appendSystem('info', t('sys.handoffActive', { provider: target }));
          await executeAgentTurn(task, {
            role: 'default',
            selectionOverride: target,
            handoffContext: summary,
            displayUserText: `/handoff ${target}${taskParts.length > 0 ? ` ${task}` : ''}`,
          });
          return;
        }

        case '/checkpoints': {
          const list = await checkpoints.listCheckpoints();
          if (list.length === 0) {
            appendSystem('info', t('sys.noCheckpoints'));
            return;
          }
          const lines = list.map((cp) => {
            const files = cp.files.map((f) => f.filePath).join(', ');
            return `  ${cp.id}  [${cp.files.length}]  ${files}`;
          });
          appendSystem(
            'info',
            `${t('sys.checkpointsHeader')}\n${lines.join('\n')}`,
          );
          return;
        }

        case '/trace': {
          const trace = lastTraceRef.current;
          if (!trace || trace.steps.length === 0) {
            appendSystem('info', t('trace.empty'));
            return;
          }
          const totalTime = (trace.totalDurationMs / 1000).toFixed(1);
          const header = t('trace.header', {
            time: totalTime,
            count: trace.steps.length,
          });
          const lines = trace.steps.map((step, idx) => {
            const branch = idx === trace.steps.length - 1 ? '└─' : '├─';
            const glyph =
              step.status === 'ok'
                ? '✓'
                : step.status === 'error'
                  ? '✗'
                  : '•';
            const dur =
              typeof step.durationMs === 'number'
                ? ` (${(step.durationMs / 1000).toFixed(1)}s)`
                : '';
            const target = step.target ? ` ${step.target}` : '';
            return `  ${branch} ${glyph} ${step.label}${target}${dur}`;
          });
          appendSystem('info', `${header}\n${lines.join('\n')}`);
          return;
        }

        case '/diff': {
          const working = await getGitDiff(cwd, false);
          if (working.ok && working.diff.length > 0) {
            appendSystem('info', t('sys.diffWorking'), working.diff);
            return;
          }
          const staged = await getGitDiff(cwd, true);
          if (staged.ok && staged.diff.length > 0) {
            appendSystem('info', t('sys.diffStaged'), staged.diff);
            return;
          }
          const lastUndo = session.getLastUndo();
          if (lastUndo) {
            appendSystem(
              'info',
              t('sys.diffLastEdit', {
                file: lastUndo.filePath,
                time: lastUndo.timestamp,
              }),
              lastUndo.diff,
            );
            return;
          }
          appendSystem(
            'info',
            working.ok ? t('sys.diffEmpty') : t('sys.diffNoGit'),
          );
          return;
        }

        case '/init': {
          setIsBusy(true);
          busyStartRef.current = Date.now();
          setStatusText(t('status.generatingMemory'));
          try {
            const generated = await generateProjectMemory(cwd);
            session.addAction('command', '/init', 'TRIKLY.md', true);
            await session.save();
            appendSystem('success', t('sys.initDone', { file: generated.filePath }));
            triggerSuccess();
          } catch (err: unknown) {
            setHasError(true);
            const message = err instanceof Error ? err.message : String(err);
            appendSystem('error', t('sys.initError', { error: message }));
          } finally {
            setIsBusy(false);
            busyStartRef.current = null;
            setElapsedMs(0);
            setStatusText(t('status.ready'));
          }
          return;
        }

        case '/fix': {
          const cmdToRun = arg || (await detectProjectCheckCommand(cwd));
          if (!cmdToRun) {
            appendSystem('warning', t('sys.fixNoCmd'));
            return;
          }

          const maxAttempts = 3;
          const controller = new AbortController();
          abortControllerRef.current = controller;
          setActiveRole('coder');
          setHasError(false);
          setShowSuccess(false);
          setIsBusy(true);
          busyStartRef.current = Date.now();
          setElapsedMs(0);

          try {
            const activeSkillsPrompt = await buildActiveSkillsPrompt(
              cwd,
              session.getActiveSkills(),
            );

            for (let attempt = 1; attempt <= maxAttempts; attempt++) {
              if (controller.signal.aborted) {
                appendSystem('warning', t('sys.fixAborted'));
                return;
              }

              setStatusText(
                t('status.fixCheck', {
                  attempt,
                  max: maxAttempts,
                  cmd: cmdToRun,
                }),
              );
              const checkRes = await runCommand(
                {
                  cwd,
                  autoApprove: true,
                  permissionMode: 'auto',
                  session,
                  checkpoints,
                  signal: controller.signal,
                  requestApproval,
                },
                { command: cmdToRun },
              );

              if (checkRes.ok) {
                setHasError(false);
                appendSystem(
                  'success',
                  t('sys.fixOk', {
                    cmd: cmdToRun,
                    attempt,
                    max: maxAttempts,
                  }),
                );
                triggerSuccess();
                return;
              }

              const errTail = `${checkRes.stdout ?? ''}\n${checkRes.stderr ?? ''}`
                .trim()
                .slice(-2500);
              appendSystem(
                'warning',
                t('sys.fixAttemptFailed', {
                  attempt,
                  max: maxAttempts,
                  code: checkRes.exitCode ?? 1,
                  cmd: cmdToRun,
                }),
              );

              if (attempt === maxAttempts) {
                setHasError(true);
                appendSystem(
                  'error',
                  t('sys.fixMaxReached', { max: maxAttempts, cmd: cmdToRun }),
                );
                return;
              }

              const fixPrompt = [
                `Verification command "${cmdToRun}" failed (attempt ${attempt}/${maxAttempts}, exit ${checkRes.exitCode ?? 1}).`,
                errTail || checkRes.output,
                'Apply the minimal fix needed using apply_edit so the command passes.',
              ].join('\n\n');

              const loopRes = await runAgentLoop({
                userMessage: fixPrompt,
                providers,
                selection: selectedProvider,
                session,
                autoApprove: permissionMode === 'auto',
                permissionMode,
                role: 'coder',
                activeSkillsPrompt,
                checkpoints,
                allowFailover: true,
                signal: controller.signal,
                requestApproval,
                callbacks: {
                  onStatusChange: (nextStatus) => setStatusText(nextStatus),
                  onProviderStart: (providerId) => setActiveProvider(providerId),
                  onFallback: (from, to, reason) => {
                    appendSystem(
                      'warning',
                      t('sys.failoverNotice', { from, to, reason }),
                    );
                  },
                  onStreamStart: (providerId, streamRole) => {
                    const id = createId('asst');
                    streamItemIdRef.current = id;
                    setFeed((prev) => [
                      ...prev,
                      {
                        id,
                        kind: 'assistant',
                        provider: providerId,
                        role: streamRole,
                        text: '',
                        streaming: true,
                        timestamp: new Date().toISOString(),
                      },
                    ]);
                  },
                  onStreamChunk: (chunk) => {
                    const id = streamItemIdRef.current;
                    if (!id) return;
                    setFeed((prev) =>
                      prev.map((item) =>
                        item.id === id && item.kind === 'assistant'
                          ? { ...item, text: item.text + chunk }
                          : item,
                      ),
                    );
                  },
                  onStreamEnd: (_providerId, fullText) => {
                    const id = streamItemIdRef.current;
                    streamItemIdRef.current = null;
                    if (!id) return;
                    setFeed((prev) =>
                      prev.map((item) =>
                        item.id === id && item.kind === 'assistant'
                          ? { ...item, text: fullText, streaming: false }
                          : item,
                      ),
                    );
                  },
                  onToolResult: (call, toolResult) => {
                    setFeed((prev) => [
                      ...prev,
                      {
                        id: createId('tool'),
                        kind: 'tool',
                        name: call.name,
                        ok: toolResult.ok,
                        summary: toolResult.filePath ?? '',
                        output: toolResult.output,
                        diff: toolResult.diff,
                        filePath: toolResult.filePath,
                        timestamp: new Date().toISOString(),
                      },
                    ]);
                  },
                },
              });

              if (loopRes.aborted) {
                appendSystem('warning', t('sys.fixAborted'));
                return;
              }
              if (!loopRes.ok) {
                setHasError(true);
                appendSystem('error', loopRes.error ?? 'Error during /fix.');
                return;
              }
            }
          } finally {
            abortControllerRef.current = null;
            streamItemIdRef.current = null;
            setPendingApproval(null);
            setActiveRole('default');
            setIsBusy(false);
            busyStartRef.current = null;
            setElapsedMs(0);
            setStatusText(t('status.ready'));
          }
          return;
        }

        case '/commit': {
          const status = await getGitStatus(cwd);
          if (!status.ok) {
            appendSystem(
              'warning',
              t('sys.commitNoGit', { error: status.error ?? 'git error' }),
            );
            return;
          }
          if (!status.hasChanges) {
            appendSystem('info', t('sys.commitClean'));
            return;
          }

          const diffRes = status.hasStaged
            ? await getGitDiff(cwd, true)
            : await getGitDiff(cwd, false);
          const diffSnippet = (diffRes.diff || '').slice(0, 6000);
          const stageAll = !status.hasStaged;

          const controller = new AbortController();
          abortControllerRef.current = controller;
          setIsBusy(true);
          busyStartRef.current = Date.now();
          setStatusText(t('status.commitGenerating'));

          try {
            const prompt = [
              'Generate ONE concise Conventional Commit message (e.g. feat: ..., fix: ...), in English, no quotes, no backticks, no extra text.',
              `git status --short:\n${status.status}`,
              diffSnippet ? `diff:\n${diffSnippet}` : '',
            ]
              .filter(Boolean)
              .join('\n\n');

            const res = await routePrompt({
              providers,
              selection: selectedProvider,
              prompt,
              cwd,
              signal: controller.signal,
              allowFailover: true,
              onProviderStart: (providerId) => {
                setActiveProvider(providerId);
                setStatusText(t('status.commitWith', { provider: providerId }));
              },
              onFallback: (from, to, reason) => {
                appendSystem(
                  'warning',
                  t('sys.failoverNotice', { from, to, reason }),
                );
              },
            });

            if (res.aborted) {
              appendSystem('warning', t('sys.commitCancelled'));
              return;
            }
            if (!res.ok) {
              setHasError(true);
              appendSystem('error', res.error ?? 'Commit message error.');
              return;
            }

            const commitMsg = extractConventionalCommit(res.stdout);
            if (!commitMsg) {
              setHasError(true);
              appendSystem('error', t('sys.commitEmpty'));
              return;
            }

            const approved =
              permissionMode === 'auto'
                ? true
                : await requestApproval({
                    kind: 'commit',
                    message: commitMsg,
                    stageAll,
                    statusSummary: status.status
                      .split(/\r?\n/)
                      .slice(0, 8)
                      .join('\n'),
                  });

            if (!approved) {
              appendSystem('info', t('sys.commitCancelled'));
              return;
            }

            const commitResult = await commitChanges(cwd, commitMsg, stageAll);
            if (commitResult.ok) {
              appendSystem('success', commitResult.output);
              triggerSuccess();
            } else {
              setHasError(true);
              appendSystem('error', commitResult.output);
            }
          } finally {
            abortControllerRef.current = null;
            setPendingApproval(null);
            setIsBusy(false);
            busyStartRef.current = null;
            setElapsedMs(0);
            setStatusText(t('status.ready'));
          }
          return;
        }

        case '/undo': {
          const result = await undoLastEdit(
            {
              cwd,
              autoApprove: true,
              permissionMode: 'auto',
              session,
              checkpoints,
              requestApproval: async () => true,
            },
            arg || undefined,
          );
          appendSystem(
            result.ok ? 'success' : 'warning',
            result.output,
            result.diff,
          );
          if (result.ok) {
            triggerSuccess();
          }
          return;
        }

        case '/plan': {
          if (!arg) {
            appendSystem('warning', '/plan <goal>');
            return;
          }
          await executeAgentTurn(arg, {
            role: 'planner',
            displayUserText: `/plan ${arg}`,
          });
          return;
        }

        case '/workflow': {
          if (!arg) {
            appendSystem('warning', '/workflow <goal>');
            return;
          }
          setFeed((prev) => [
            ...prev,
            {
              id: createId('user'),
              kind: 'user',
              text: `/workflow ${arg}`,
              timestamp: new Date().toISOString(),
            },
          ]);
          const controller = new AbortController();
          abortControllerRef.current = controller;
          const wfStartedAt = Date.now();
          liveStepsRef.current = [];
          setLiveSteps([]);
          setLiveActivity('thinking');
          setHasError(false);
          setShowSuccess(false);
          setIsBusy(true);
          busyStartRef.current = wfStartedAt;
          setElapsedMs(0);
          const activeSkillsPrompt = await buildActiveSkillsPrompt(
            cwd,
            session.getActiveSkills(),
          );
          try {
            const wfRes = await runTuiWorkflow(arg, {
              cwd,
              session,
              checkpoints,
              providers,
              selection: selectedProvider,
              permissionMode,
              activeSkillsPrompt,
              signal: controller.signal,
              appendSystem,
              setStatusText,
              setActiveProvider,
              setActiveRole,
              setLiveActivity,
              onLiveEvent: handleLiveEvent,
              onTodoChange: setTodoState,
              onStreamStart: (providerId, streamRole) => {
                const id = createId('asst');
                streamItemIdRef.current = id;
                setFeed((prev) => [
                  ...prev,
                  {
                    id,
                    kind: 'assistant',
                    provider: providerId,
                    role: streamRole,
                    text: '',
                    streaming: true,
                    timestamp: new Date().toISOString(),
                  },
                ]);
              },
              onStreamChunk: (chunk) => {
                const id = streamItemIdRef.current;
                if (!id) return;
                setFeed((prev) =>
                  prev.map((item) =>
                    item.id === id && item.kind === 'assistant'
                      ? { ...item, text: item.text + chunk }
                      : item,
                  ),
                );
              },
              onStreamEnd: (_providerId, fullText) => {
                const id = streamItemIdRef.current;
                streamItemIdRef.current = null;
                if (!id) return;
                setFeed((prev) =>
                  prev.map((item) =>
                    item.id === id && item.kind === 'assistant'
                      ? { ...item, text: fullText, streaming: false }
                      : item,
                  ),
                );
              },
              onToolResult: (call, toolResult) => {
                setFeed((prev) => [
                  ...prev,
                  {
                    id: createId('tool'),
                    kind: 'tool',
                    name: call.name,
                    ok: toolResult.ok,
                    summary: toolResult.filePath ?? '',
                    output: toolResult.output,
                    diff: toolResult.diff,
                    filePath: toolResult.filePath,
                    timestamp: new Date().toISOString(),
                  },
                ]);
              },
              requestApproval,
            });
            const wfDurationMs = Date.now() - wfStartedAt;
            const wfSteps = [...liveStepsRef.current];
            if (wfSteps.length > 0) {
              lastTraceRef.current = {
                provider: activeProvider,
                role: 'default',
                ok: wfRes.ok && !wfRes.cancelled,
                totalDurationMs: wfDurationMs,
                steps: wfSteps,
                createdAt: new Date().toISOString(),
              };
              setFeed((prev) => [
                ...prev,
                {
                  id: createId('trace'),
                  kind: 'trace_summary',
                  ok: wfRes.ok && !wfRes.cancelled,
                  durationMs: wfDurationMs,
                  stepCount: wfSteps.length,
                  timestamp: new Date().toISOString(),
                },
              ]);
            }
            if (wfRes.ok) {
              triggerSuccess();
            } else if (!wfRes.cancelled && !wfRes.rejected) {
              setHasError(true);
            }
          } finally {
            abortControllerRef.current = null;
            streamItemIdRef.current = null;
            liveStepsRef.current = [];
            setLiveSteps([]);
            setTodoState(null);
            setPendingApproval(null);
            setActiveRole('default');
            setIsBusy(false);
            busyStartRef.current = null;
            setElapsedMs(0);
            setStatusText(t('status.ready'));
          }
          return;
        }

        case '/verify': {
          const controller = new AbortController();
          abortControllerRef.current = controller;
          liveStepsRef.current = [];
          setLiveSteps([]);
          setLiveActivity('testing');
          setHasError(false);
          setShowSuccess(false);
          setIsBusy(true);
          busyStartRef.current = Date.now();
          setElapsedMs(0);
          try {
            const report = await runTuiVerification(arg, {
              cwd,
              permissionMode,
              signal: controller.signal,
              appendSystem,
              setStatusText,
              setActiveRole,
              setLiveActivity,
              onLiveEvent: handleLiveEvent,
              onTodoChange: setTodoState,
              requestApproval,
            });
            if (report.ok) {
              triggerSuccess();
            } else if (report.overallStatus === 'failed') {
              setHasError(true);
            }
          } finally {
            abortControllerRef.current = null;
            liveStepsRef.current = [];
            setLiveSteps([]);
            setTodoState(null);
            setPendingApproval(null);
            setActiveRole('default');
            setIsBusy(false);
            busyStartRef.current = null;
            setElapsedMs(0);
            setStatusText(t('status.ready'));
          }
          return;
        }

        case '/code': {
          const activePlan = session.getActivePlan();
          if (!arg && !activePlan) {
            appendSystem('warning', '/code <instruction>');
            return;
          }
          const instruction =
            arg || 'Execute the active plan saved in session step-by-step.';
          await executeAgentTurn(instruction, {
            role: 'coder',
            displayUserText: arg ? `/code ${arg}` : '/code',
          });
          return;
        }

        case '/review': {
          const instruction =
            arg ||
            'Review current changes / diff for bugs, edge cases, or regressions.';
          await executeAgentTurn(instruction, {
            role: 'reviewer',
            displayUserText: arg ? `/review ${arg}` : '/review',
          });
          return;
        }

        case '/arena': {
          if (!arg) {
            appendSystem('warning', '/arena <task> | /arena pick <cli|1|2|3>');
            return;
          }

          const [first = '', ...afterFirst] = rest;
          if (first.toLowerCase() === 'pick') {
            const selector = afterFirst.join(' ').trim();
            const lastArena = lastArenaRef.current;
            if (!lastArena) {
              appendSystem('warning', t('sys.arenaNoResult'));
              return;
            }
            const winner = pickArenaEntry(lastArena, selector);
            if (!winner) {
              appendSystem('warning', t('sys.arenaInvalidPick', { sel: selector }));
              return;
            }
            if (!winner.ok || !winner.output) {
              appendSystem(
                'warning',
                t('sys.arenaWinnerFailed', { provider: winner.provider }),
              );
              return;
            }
            session.setActivePlan(winner.output);
            session.setSelectedProvider(winner.provider);
            session.addMessage('assistant', winner.output, winner.provider);
            await session.save();
            setSelectedProvider(winner.provider);
            setActiveProvider(winner.provider);
            appendSystem(
              'success',
              t('sys.arenaPromoted', { provider: winner.provider }),
            );
            triggerSuccess();
            return;
          }

          const controller = new AbortController();
          abortControllerRef.current = controller;
          setIsBusy(true);
          busyStartRef.current = Date.now();
          setStatusText(t('status.arenaRunning'));

          try {
            const mentions = extractFileMentions(arg);
            if (mentions.length > 0) {
              session.addPinnedFiles(mentions);
              await session.save();
            }
            const [projectMemory, activeSkillsPrompt, pinnedBundle] =
              await Promise.all([
                loadProjectMemory(cwd),
                buildActiveSkillsPrompt(cwd, session.getActiveSkills()),
                buildPinnedFilesPrompt(cwd, session.getPinnedFiles()),
              ]);

            const arenaResult = await runArena({
              task: arg,
              providers,
              cwd,
              projectMemory,
              activeSkillsPrompt,
              pinnedFilesPrompt: pinnedBundle.prompt,
              signal: controller.signal,
              requestApproval,
            });
            lastArenaRef.current = arenaResult;
            const formatted = formatArenaComparison(arenaResult);
            appendSystem(
              arenaResult.entries.some((e) => e.ok) ? 'info' : 'warning',
              formatted,
            );
            if (arenaResult.entries.some((e) => e.ok)) {
              triggerSuccess();
            }
          } finally {
            abortControllerRef.current = null;
            setIsBusy(false);
            busyStartRef.current = null;
            setElapsedMs(0);
            setStatusText(t('status.ready'));
          }
          return;
        }

        case '/sandbox': {
          const [subRaw = 'list', ...sbArgs] = rest;
          const sub = subRaw.toLowerCase();
          const sbTarget = sbArgs.join(' ').trim();

          if (sub === 'list') {
            const list = await sandboxes.listSandboxes();
            if (list.length === 0) {
              appendSystem('info', t('sys.sandboxEmpty'));
              return;
            }
            const lines = list.map(
              (sb) =>
                `  ${sb.id}  branch=${sb.branch}  files=${sb.changedFiles.length}  "${sb.task}"`,
            );
            appendSystem('info', `${t('sys.sandboxHeader')}\n${lines.join('\n')}`);
            return;
          }

          if (sub === 'apply') {
            if (!sbTarget) {
              appendSystem('warning', '/sandbox apply <id>');
              return;
            }
            const permissionRules = await loadPermissionRules(cwd);
            const res = await sandboxes.applySandbox(
              sbTarget,
              {
                cwd,
                autoApprove: permissionMode === 'auto',
                permissionMode,
                permissionRules,
                session,
                checkpoints,
                requestApproval,
              },
              checkpoints,
            );
            appendSystem(res.ok ? 'success' : 'warning', res.output);
            if (res.ok) triggerSuccess();
            return;
          }

          if (sub === 'drop') {
            if (!sbTarget) {
              appendSystem('warning', '/sandbox drop <id>');
              return;
            }
            const res = await sandboxes.dropSandbox(sbTarget);
            appendSystem(res.ok ? 'success' : 'warning', res.output);
            return;
          }

          setIsBusy(true);
          busyStartRef.current = Date.now();
          setActiveRole('coder');
          setStatusText(t('status.sandboxCreating'));
          const controller = new AbortController();
          abortControllerRef.current = controller;

          try {
            const created = await sandboxes.createSandbox(arg);
            if (!created.ok || !created.sandbox) {
              setHasError(true);
              appendSystem('warning', created.output);
              return;
            }
            const sb = created.sandbox;
            appendSystem('info', created.output);

            const sandboxSession = new SessionManager(sb.dirPath);
            await sandboxSession.load();
            sandboxSession.setSelectedProvider(selectedProvider);
            sandboxSession.setActivePlan(session.getActivePlan());
            const activeSkillsPrompt = await buildActiveSkillsPrompt(
              cwd,
              session.getActiveSkills(),
            );

            const loopRes = await runAgentLoop({
              userMessage: arg,
              providers,
              selection: selectedProvider,
              session: sandboxSession,
              autoApprove: permissionMode === 'auto',
              permissionMode,
              role: 'coder',
              activeSkillsPrompt,
              allowFailover: true,
              signal: controller.signal,
              requestApproval,
              callbacks: {
                onStatusChange: (nextStatus) =>
                  setStatusText(`[sandbox:${sb.id}] ${nextStatus}`),
                onProviderStart: (providerId) => setActiveProvider(providerId),
                onFallback: (from, to, reason) => {
                  appendSystem(
                    'warning',
                    t('sys.failoverNotice', { from, to, reason }),
                  );
                },
                onStreamStart: (providerId, streamRole) => {
                  const id = createId('asst');
                  streamItemIdRef.current = id;
                  setFeed((prev) => [
                    ...prev,
                    {
                      id,
                      kind: 'assistant',
                      provider: providerId,
                      role: streamRole,
                      text: '',
                      streaming: true,
                      timestamp: new Date().toISOString(),
                    },
                  ]);
                },
                onStreamChunk: (chunk) => {
                  const id = streamItemIdRef.current;
                  if (!id) return;
                  setFeed((prev) =>
                    prev.map((item) =>
                      item.id === id && item.kind === 'assistant'
                        ? { ...item, text: item.text + chunk }
                        : item,
                    ),
                  );
                },
                onStreamEnd: (_providerId, fullText) => {
                  const id = streamItemIdRef.current;
                  streamItemIdRef.current = null;
                  if (!id) return;
                  setFeed((prev) =>
                    prev.map((item) =>
                      item.id === id && item.kind === 'assistant'
                        ? { ...item, text: fullText, streaming: false }
                        : item,
                    ),
                  );
                },
                onToolResult: (call, toolResult) => {
                  setFeed((prev) => [
                    ...prev,
                    {
                      id: createId('tool'),
                      kind: 'tool',
                      name: call.name,
                      ok: toolResult.ok,
                      summary: toolResult.filePath ?? '',
                      output: toolResult.output,
                      diff: toolResult.diff,
                      filePath: toolResult.filePath,
                      timestamp: new Date().toISOString(),
                    },
                  ]);
                },
              },
            });

            const changed = await sandboxes.refreshSandboxChanges(sb.id);
            if (loopRes.ok) {
              appendSystem(
                'success',
                t('sys.sandboxDone', {
                  id: sb.id,
                  count: changed.length,
                  files: changed.join(', ') || '-',
                }),
              );
              triggerSuccess();
            } else if (loopRes.aborted) {
              appendSystem('warning', t('sys.sandboxAborted', { id: sb.id }));
            } else {
              setHasError(true);
              appendSystem('error', loopRes.error ?? `Sandbox ${sb.id} error.`);
            }
          } finally {
            abortControllerRef.current = null;
            streamItemIdRef.current = null;
            setActiveRole('default');
            setIsBusy(false);
            busyStartRef.current = null;
            setElapsedMs(0);
            setStatusText(t('status.ready'));
          }
          return;
        }

        case '/context': {
          if (arg.toLowerCase() === 'clear') {
            session.clearPinnedFiles();
            await session.save();
            appendSystem('info', t('sys.contextCleared'));
            return;
          }
          const report = await buildContextReport(cwd, session);
          appendSystem('info', report);
          return;
        }

        case '/skill': {
          const [subRaw = 'list', ...skillArgs] = rest;
          const sub = subRaw.toLowerCase();
          const skillTarget = skillArgs.join(' ').trim();

          if (sub === 'list') {
            const installed = await listSkills(cwd);
            const active = new Set(session.getActiveSkills());
            if (installed.length === 0) {
              appendSystem('info', t('sys.skillsEmpty'));
              return;
            }
            const lines = installed.map((s) => {
              const badge = active.has(s.name)
                ? `● ${t('sys.skillActiveBadge')}`
                : '○ off';
              const desc = s.description ? ` — ${s.description}` : '';
              return `  ${s.name}  [${badge}]${desc}`;
            });
            appendSystem('info', `${t('sys.skillsHeader')}\n${lines.join('\n')}`);
            return;
          }

          if (sub === 'use') {
            if (!skillTarget) {
              appendSystem('warning', '/skill use <name>');
              return;
            }
            const skill = await loadSkill(cwd, skillTarget);
            if (!skill) {
              appendSystem('warning', t('sys.skillNotFound', { name: skillTarget }));
              return;
            }
            const next = Array.from(
              new Set([...session.getActiveSkills(), skill.name]),
            );
            session.setActiveSkills(next);
            await session.save();
            appendSystem('success', t('sys.skillEnabled', { name: skill.name }));
            triggerSuccess();
            return;
          }

          if (sub === 'off') {
            if (!skillTarget) {
              appendSystem('warning', '/skill off <name>');
              return;
            }
            const next = session
              .getActiveSkills()
              .filter((name) => name.toLowerCase() !== skillTarget.toLowerCase());
            session.setActiveSkills(next);
            await session.save();
            appendSystem('info', t('sys.skillDisabled', { name: skillTarget }));
            return;
          }

          if (sub === 'add') {
            if (!skillTarget) {
              appendSystem('warning', '/skill add <owner/repo|url>');
              return;
            }
            setIsBusy(true);
            busyStartRef.current = Date.now();
            setStatusText(t('status.downloadingSkill'));
            try {
              const installed = await installSkillFromGitHub(cwd, skillTarget);
              setIsBusy(false);
              busyStartRef.current = null;
              setElapsedMs(0);
              setStatusText(t('status.ready'));

              if (installed.audit && installed.audit.findings.length > 0) {
                const detailLines = installed.audit.findings
                  .slice(0, 10)
                  .map(
                    (f) =>
                      `  [${f.severity.toUpperCase()}] ${f.category} — ${f.file}:${f.line}: ${f.snippet}`,
                  );
                appendSystem(
                  'warning',
                  `${installed.audit.summary}\n${detailLines.join('\n')}`,
                );
              }

              if (!installed.ok || !installed.skill) {
                appendSystem('warning', installed.output);
                return;
              }

              appendSystem('info', installed.output);

              const shouldActivate =
                permissionMode === 'auto'
                  ? true
                  : await requestApproval({
                      kind: 'skill',
                      skillName: installed.skill.name,
                      summary: installed.audit?.summary ?? 'Audit OK',
                      findingsCount: installed.audit?.findings.length ?? 0,
                    });

              if (shouldActivate) {
                const next = Array.from(
                  new Set([...session.getActiveSkills(), installed.skill.name]),
                );
                session.setActiveSkills(next);
                await session.save();
                appendSystem(
                  'success',
                  t('sys.skillEnabled', { name: installed.skill.name }),
                );
                triggerSuccess();
              } else {
                appendSystem(
                  'info',
                  t('sys.skillNotEnabled', { name: installed.skill.name }),
                );
              }
            } finally {
              setIsBusy(false);
              busyStartRef.current = null;
              setElapsedMs(0);
              setStatusText(t('status.ready'));
            }
            return;
          }

          appendSystem('warning', '/skill <list|use|off|add>');
          return;
        }

        case '/clear':
        case '/new':
          setFeed([]);
          setHasError(false);
          setShowSuccess(false);
          setHasInteracted(false);
          setActiveRole('default');
          if (successTimerRef.current) {
            clearTimeout(successTimerRef.current);
            successTimerRef.current = null;
          }
          await session.startFreshSession();
          appendSystem('info', t('sys.newSession'));
          return;

        case '/help':
          appendSystem('info', formatHelpText());
          return;

        case '/exit':
        case '/quit':
          await handleExit();
          return;

        default:
          appendSystem('warning', t('sys.unknownCommand', { cmd }));
      }
    },
    [
      activeProvider,
      appendSystem,
      applyLanguageSwitch,
      checkpoints,
      cwd,
      executeAgentTurn,
      handleExit,
      handleLiveEvent,
      permissionMode,
      providers,
      refreshProviders,
      requestApproval,
      sandboxes,
      selectedProvider,
      session,
      triggerSuccess,
    ],
  );

  const handleSubmit = useCallback(
    async (text: string) => {
      setHasInteracted(true);
      setPromptHistory((prev) => [...prev.slice(-49), text]);

      if (text.startsWith('!')) {
        const shellCmd = text.slice(1).trim();
        if (!shellCmd) {
          appendSystem('warning', t('sys.shellUsage'));
          return;
        }
        setFeed((prev) => [
          ...prev,
          {
            id: createId('user'),
            kind: 'user',
            text,
            timestamp: new Date().toISOString(),
          },
        ]);
        const controller = new AbortController();
        abortControllerRef.current = controller;
        setIsBusy(true);
        busyStartRef.current = Date.now();
        setElapsedMs(0);
        setStatusText(t('status.shellRunning', { cmd: shellCmd }));
        try {
          const permissionRules = await loadPermissionRules(cwd);
          const result = await runCommand(
            {
              cwd,
              autoApprove: permissionMode === 'auto',
              permissionMode,
              permissionRules,
              session,
              signal: controller.signal,
              requestApproval,
            },
            { command: shellCmd },
          );
          setFeed((prev) => [
            ...prev,
            {
              id: createId('tool'),
              kind: 'tool',
              name: 'run_command',
              ok: result.ok,
              summary: shellCmd,
              output: result.output,
              timestamp: new Date().toISOString(),
            },
          ]);
          if (result.ok) {
            setHasError(false);
            triggerSuccess();
          } else {
            setHasError(true);
          }
        } finally {
          abortControllerRef.current = null;
          setIsBusy(false);
          busyStartRef.current = null;
          setElapsedMs(0);
          setStatusText(t('status.ready'));
        }
        return;
      }

      if (text.startsWith('/')) {
        await handleSlashCommand(text);
        return;
      }

      await executeAgentTurn(text, { role: 'default' });
    },
    [
      appendSystem,
      cwd,
      executeAgentTurn,
      handleSlashCommand,
      requestApproval,
      session,
      triggerSuccess,
    ],
  );

  const mood: MascotMood = pendingApproval
    ? 'approval'
    : isBusy
      ? 'thinking'
      : hasError
        ? 'error'
        : showSuccess
          ? 'success'
          : 'idle';

  const displayStatusText =
    activeRole !== 'default' && !statusText.startsWith(`[${activeRole}]`)
      ? `[${activeRole}] ${statusText}`
      : statusText;

  return (
    <Box flexDirection="column" height={rows}>
      <Box flexShrink={0}>
        <Header
          cwd={cwd}
          providers={providers}
          selectedProvider={selectedProvider}
          activeProvider={activeProvider}
          autoApprove={permissionMode === 'auto'}
          permissionMode={permissionMode}
          mood={mood}
          compact={hasInteracted}
          statusText={displayStatusText}
        />
      </Box>

      <Box flexDirection="column" flexGrow={1} overflowY="hidden" marginY={1}>
        <Feed items={feed} />
      </Box>

      <Box flexDirection="column" flexShrink={0}>
        {todoState && todoState.items.length > 0 && !pendingApproval ? (
          <TodoList state={todoState} maxVisible={rows <= 24 ? 4 : 6} />
        ) : null}

        {isBusy && liveSteps.length > 0 && !pendingApproval ? (
          <LiveStatus
            mood={mood}
            activity={liveActivity}
            role={activeRole}
            provider={activeProvider}
            elapsedMs={elapsedMs}
            steps={liveSteps}
            maxSteps={todoState && todoState.items.length > 0 ? 3 : 5}
          />
        ) : null}

        {pendingApproval ? (
          <ApprovalPrompt
            approval={pendingApproval}
            maxLines={Math.max(4, Math.min(12, Math.floor(rows * 0.4)))}
          />
        ) : showLanguagePicker ? (
          <LanguagePicker
            currentLocale={getLocale()}
            onSelect={(locale) => void applyLanguageSwitch(locale)}
            onCancel={() => setShowLanguagePicker(false)}
          />
        ) : (
          <PromptInput
            disabled={isBusy}
            history={promptHistory}
            onSubmit={(val) => void handleSubmit(val)}
          />
        )}

        <StatusBar
          busy={isBusy}
          statusText={displayStatusText}
          elapsedMs={elapsedMs}
          waitingApproval={pendingApproval !== null}
          hasError={hasError}
          permissionMode={permissionMode}
        />
      </Box>
    </Box>
  );
}

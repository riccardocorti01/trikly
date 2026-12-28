import type { CheckpointManager, CheckpointMeta } from './checkpoint.js';
import { buildPinnedFilesPrompt, extractFileMentions } from './context.js';
import { runHooks } from './hooks.js';
import { getLanguageSystemInstruction, t } from './i18n.js';
import { loadProjectMemory } from './memory.js';
import {
  loadPermissionRules,
  type PermissionMode,
} from './permissions.js';
import { routePrompt } from './router.js';
import type { SessionManager } from './session.js';
import { getSubagentConfig, isToolAllowedForRole } from './subagents.js';
import { executeTool, type ToolContext } from './tools.js';
import type {
  AgentRole,
  LiveEventKind,
  PendingApprovalInput,
  ProviderId,
  ProviderInfo,
  ProviderSelection,
  ToolCall,
  ToolName,
  ToolResult,
} from './types.js';

const VALID_TOOL_NAMES = new Set<ToolName>([
  'list_files',
  'read_file',
  'search_code',
  'apply_edit',
  'run_command',
  'undo_last_edit',
]);

const TOOL_BLOCK_REGEX = /```trikly-tool\s*([\s\S]*?)```/gi;

export function parseToolCalls(text: string): ToolCall[] {
  const calls: ToolCall[] = [];
  TOOL_BLOCK_REGEX.lastIndex = 0;

  let match: RegExpExecArray | null;
  while ((match = TOOL_BLOCK_REGEX.exec(text)) !== null) {
    const rawJson = match[1]?.trim();
    if (!rawJson) continue;
    try {
      const parsed: unknown = JSON.parse(rawJson);
      if (!parsed || typeof parsed !== 'object') continue;
      const obj = parsed as { name?: unknown; args?: unknown };
      if (
        typeof obj.name === 'string' &&
        VALID_TOOL_NAMES.has(obj.name as ToolName)
      ) {
        const args =
          obj.args && typeof obj.args === 'object' && !Array.isArray(obj.args)
            ? (obj.args as Record<string, unknown>)
            : {};
        calls.push({
          name: obj.name as ToolName,
          args,
        });
      }
    } catch {
      // Ignore malformed tool blocks cleanly.
    }
  }

  return calls;
}

function buildSystemPrompt(cwd: string, role: AgentRole): string {
  const subagent = getSubagentConfig(role);
  const lines = [
    'Sei trikly, un agente di coding da terminale professionale e conciso.',
    `Directory di lavoro: ${cwd}`,
    getLanguageSystemInstruction(),
    'Quando hai bisogno di ispezionare o modificare il repository locale, emetti uno o più blocchi tool nel formato esatto:',
    '```trikly-tool',
    '{"name":"list_files","args":{"dir":"."}}',
    '```',
    'Tool disponibili per questo turno:',
  ];

  const descriptions: Record<ToolName, string> = {
    list_files: '- list_files: { dir?: string, maxDepth?: number, maxEntries?: number }',
    read_file: '- read_file: { path: string, startLine?: number, endLine?: number }',
    search_code: '- search_code: { query: string, isRegex?: boolean, maxResults?: number }',
    apply_edit: '- apply_edit: { path: string, search: string, replace: string }',
    run_command: '- run_command: { command: string, timeoutMs?: number }',
    undo_last_edit: '- undo_last_edit: {}',
  };

  for (const toolName of subagent.allowedTools) {
    lines.push(descriptions[toolName]);
  }

  lines.push('Se non servono tool, rispondi direttamente in testo chiaro.');

  if (subagent.systemPromptSuffix) {
    lines.push('', subagent.systemPromptSuffix);
  }

  return lines.join('\n');
}

function buildConversationPrompt(
  cwd: string,
  session: SessionManager,
  role: AgentRole,
  scratchMessages: Array<{ role: 'tool'; content: string }>,
  userMessage: string,
  projectMemory?: string | null,
  activeSkillsPrompt?: string,
  pinnedFilesPrompt?: string,
  handoffContext?: string,
): string {
  const sections: string[] = [buildSystemPrompt(cwd, role)];

  if (projectMemory && projectMemory.trim().length > 0) {
    sections.push(`Memoria di progetto (TRIKLY.md):\n${projectMemory.trim()}`);
  }

  if (activeSkillsPrompt && activeSkillsPrompt.trim().length > 0) {
    sections.push(`Skill attive:\n${activeSkillsPrompt.trim()}`);
  }

  if (pinnedFilesPrompt && pinnedFilesPrompt.trim().length > 0) {
    sections.push(pinnedFilesPrompt.trim());
  }

  if (handoffContext && handoffContext.trim().length > 0) {
    sections.push(handoffContext.trim());
  }

  if (role === 'coder') {
    const activePlan = session.getActivePlan();
    if (activePlan) {
      sections.push(`Piano attivo salvato da /plan:\n${activePlan}`);
    }
  }

  if (role === 'reviewer') {
    const touched = session.getTouchedFiles();
    const lastUndo = session.getLastUndo();
    if (touched.length > 0) {
      sections.push(`File modificati nella sessione:\n- ${touched.join('\n- ')}`);
    }
    if (lastUndo?.diff) {
      sections.push(`Ultimo diff disponibile:\n${lastUndo.diff}`);
    }
  }

  const recent = session.getRecentMessages(10);
  if (recent.length > 0) {
    const historyText = recent
      .map((m) => `[${m.role.toUpperCase()}]\n${m.content}`)
      .join('\n\n');
    sections.push(`Storico recente:\n${historyText}`);
  }

  sections.push(`[USER]\n${userMessage}`);

  if (scratchMessages.length > 0) {
    const toolText = scratchMessages.map((m) => m.content).join('\n\n');
    sections.push(`Risultati dei tool appena eseguiti:\n${toolText}`);
    sections.push(
      'Usa questi risultati per continuare o fornire la risposta finale all\'utente.',
    );
  }

  return sections.join('\n\n---\n\n');
}

export interface LiveEventPayload {
  kind: LiveEventKind;
  label: string;
  target?: string;
  toolName?: ToolName;
  ok?: boolean;
  durationMs?: number;
}

export interface AgentLoopCallbacks {
  onStatusChange?: (status: string) => void;
  onProviderStart?: (provider: ProviderId) => void;
  onFallback?: (from: ProviderId, to: ProviderId, reason: string) => void;
  onStreamStart?: (provider: ProviderId, role: AgentRole) => void;
  onStreamChunk?: (chunk: string, provider: ProviderId) => void;
  onStreamEnd?: (provider: ProviderId, fullText: string) => void;
  onToolStart?: (call: ToolCall) => void;
  onToolResult?: (call: ToolCall, result: ToolResult) => void;
  onLiveEvent?: (event: LiveEventPayload) => void;
}

export interface RunAgentLoopOptions {
  userMessage: string;
  providers: ProviderInfo[];
  selection: ProviderSelection;
  session: SessionManager;
  autoApprove: boolean;
  permissionMode?: PermissionMode;
  role?: AgentRole;
  activeSkillsPrompt?: string;
  handoffContext?: string;
  checkpoints?: CheckpointManager;
  allowFailover?: boolean;
  signal?: AbortSignal;
  maxIterations?: number;
  requestApproval: (approval: PendingApprovalInput) => Promise<boolean>;
  callbacks?: AgentLoopCallbacks;
}

export interface RunAgentLoopResult {
  ok: boolean;
  aborted: boolean;
  lastProvider: ProviderId | null;
  finalText: string;
  checkpoint: CheckpointMeta | null;
  error?: string;
}

export async function runAgentLoop(
  options: RunAgentLoopOptions,
): Promise<RunAgentLoopResult> {
  const {
    userMessage,
    providers,
    selection,
    session,
    autoApprove,
    permissionMode,
    role = 'default',
    activeSkillsPrompt,
    handoffContext,
    checkpoints,
    allowFailover = true,
    signal,
    requestApproval,
    callbacks,
  } = options;

  const rolePrefix = role !== 'default' ? `[${role}] ` : '';
  const maxIterations = options.maxIterations ?? 6;
  const scratchMessages: Array<{ role: 'tool'; content: string }> = [];
  let lastProvider: ProviderId | null = null;
  let lastText = '';

  const permissionRules = await loadPermissionRules(session.cwd);
  const resolvedMode: PermissionMode =
    permissionMode ?? (autoApprove ? 'auto' : 'manual');

  const toolCtx: ToolContext = {
    cwd: session.cwd,
    autoApprove,
    permissionMode: resolvedMode,
    permissionRules,
    session,
    checkpoints,
    requestApproval,
    signal,
  };

  checkpoints?.beginTurn(`${rolePrefix}${userMessage}`);
  const projectMemory = await loadProjectMemory(session.cwd);
  const loopStartedAt = Date.now();

  const mentionedFiles = extractFileMentions(userMessage);
  if (mentionedFiles.length > 0) {
    session.addPinnedFiles(mentionedFiles);
    await session.save();
  }
  const pinnedBundle = await buildPinnedFilesPrompt(
    session.cwd,
    session.getPinnedFiles(),
  );

  try {
    for (let iteration = 0; iteration < maxIterations; iteration++) {
      if (signal?.aborted) {
        return {
          ok: false,
          aborted: true,
          lastProvider,
          finalText: lastText,
          checkpoint: checkpoints?.endTurn() ?? null,
          error: 'Operazione interrotta dall\'utente.',
        };
      }

      const prompt = buildConversationPrompt(
        session.cwd,
        session,
        role,
        scratchMessages,
        userMessage,
        projectMemory,
        activeSkillsPrompt,
        pinnedBundle.prompt,
        handoffContext,
      );

      let streamedText = '';
      let activeProvider: ProviderId | null = null;
      let streamStarted = false;

      const result = await routePrompt({
        providers,
        selection,
        prompt,
        cwd: session.cwd,
        signal,
        allowFailover,
        onProviderStart: (providerId) => {
          activeProvider = providerId;
          lastProvider = providerId;
          callbacks?.onProviderStart?.(providerId);
          callbacks?.onLiveEvent?.({
            kind: 'thought',
            label: t('live.thought'),
            target: providerId,
          });
          callbacks?.onStatusChange?.(
            `${rolePrefix}${t('status.working', { provider: providerId })}`,
          );
        },
        onFallback: (from, to, reason) => {
          // Finalize any active stream item from the failed provider and discard
          // its partial text so it cannot contaminate or duplicate tool calls.
          if (streamStarted) {
            callbacks?.onStreamEnd?.(from, streamedText);
          }
          streamedText = '';
          streamStarted = false;
          callbacks?.onFallback?.(from, to, reason);
          callbacks?.onLiveEvent?.({
            kind: 'provider_switch',
            label: `${from} → ${to}`,
            target: reason,
            ok: false,
          });
          callbacks?.onStatusChange?.(
            `${rolePrefix}${t('status.failover', { from, to, reason })}`,
          );
        },
        onChunk: (line, stream, providerId) => {
          if (stream === 'stdout') {
            if (!streamStarted) {
              streamStarted = true;
              callbacks?.onStreamStart?.(providerId, role);
            }
            streamedText += line;
            callbacks?.onStreamChunk?.(line, providerId);
          }
        },
      });

      if (result.aborted) {
        callbacks?.onLiveEvent?.({
          kind: 'error',
          label: t('sys.aborted'),
          ok: false,
          durationMs: Date.now() - loopStartedAt,
        });
        return {
          ok: false,
          aborted: true,
          lastProvider: result.provider,
          finalText: lastText,
          checkpoint: checkpoints?.endTurn() ?? null,
          error: result.error,
        };
      }

      if (!result.ok) {
        const parts: string[] = [
          result.error ?? `Errore provider ${result.provider}.`,
        ];
        if (result.debugSummary) {
          parts.push(result.debugSummary);
        }
        if (result.failedAttempts && result.failedAttempts.length > 1) {
          const breakdown = result.failedAttempts
            .map((a) => `  - ${a.provider}: ${a.reason}`)
            .join('\n');
          parts.push(`Tentativi falliti:\n${breakdown}`);
        }
        parts.push('Log dettagliato salvato in .trikly/debug.log');
        const errorMessage = parts.join('\n');
        callbacks?.onLiveEvent?.({
          kind: 'error',
          label: result.error ?? 'provider error',
          ok: false,
          durationMs: Date.now() - loopStartedAt,
        });
        return {
          ok: false,
          aborted: false,
          lastProvider: result.provider,
          finalText: lastText,
          checkpoint: checkpoints?.endTurn() ?? null,
          error: errorMessage,
        };
      }

      const finalText = (streamedText || result.stdout).trimEnd();
      if (finalText.trim().length === 0) {
        const emptyErr = [
          `Provider ${result.provider} non ha restituito alcun testo.`,
          result.debugSummary ?? '',
          'Log dettagliato salvato in .trikly/debug.log',
        ]
          .filter(Boolean)
          .join('\n');
        callbacks?.onLiveEvent?.({
          kind: 'error',
          label: 'output vuoto',
          ok: false,
          durationMs: Date.now() - loopStartedAt,
        });
        return {
          ok: false,
          aborted: false,
          lastProvider: result.provider,
          finalText: '',
          checkpoint: checkpoints?.endTurn() ?? null,
          error: emptyErr,
        };
      }
      lastText = finalText;
      const resolvedProvider = activeProvider ?? result.provider;
      lastProvider = resolvedProvider;

      if (streamStarted) {
        callbacks?.onStreamEnd?.(resolvedProvider, finalText);
      } else if (finalText.length > 0) {
        callbacks?.onStreamStart?.(resolvedProvider, role);
        callbacks?.onStreamChunk?.(finalText, resolvedProvider);
        callbacks?.onStreamEnd?.(resolvedProvider, finalText);
      }

      if (finalText.length > 0) {
        session.addMessage('assistant', finalText, resolvedProvider);
        await session.save();
      }

      const toolCalls = parseToolCalls(finalText);
      if (toolCalls.length === 0) {
        callbacks?.onLiveEvent?.({
          kind: 'done',
          label: resolvedProvider,
          ok: true,
          durationMs: Date.now() - loopStartedAt,
        });
        return {
          ok: true,
          aborted: false,
          lastProvider: resolvedProvider,
          finalText,
          checkpoint: checkpoints?.endTurn() ?? null,
        };
      }

      for (const call of toolCalls) {
        if (signal?.aborted) {
          callbacks?.onLiveEvent?.({
            kind: 'error',
            label: t('sys.aborted'),
            ok: false,
            durationMs: Date.now() - loopStartedAt,
          });
          return {
            ok: false,
            aborted: true,
            lastProvider: resolvedProvider,
            finalText,
            checkpoint: checkpoints?.endTurn() ?? null,
            error: 'Operazione interrotta dall\'utente.',
          };
        }

        const toolTarget =
          typeof call.args.path === 'string'
            ? call.args.path
            : typeof call.args.command === 'string'
              ? call.args.command
              : typeof call.args.query === 'string'
                ? call.args.query
                : typeof call.args.dir === 'string'
                  ? call.args.dir
                  : undefined;

        const toolStartMs = Date.now();
        callbacks?.onToolStart?.(call);
        callbacks?.onLiveEvent?.({
          kind: 'tool_start',
          label: call.name,
          target: toolTarget,
          toolName: call.name,
        });

        let toolResult: ToolResult;
        if (!isToolAllowedForRole(role, call.name)) {
          toolResult = {
            name: call.name,
            ok: false,
            output: `Tool "${call.name}" bloccato in modalità [${role}] (sola lettura/verifica).`,
          };
        } else {
          const preHook = await runHooks(
            session.cwd,
            'PreToolUse',
            { tool: call.name, args: call.args, role, mode: resolvedMode },
            call.name,
          );
          if (preHook.blocked) {
            toolResult = {
              name: call.name,
              ok: false,
              output: `Bloccato da hook PreToolUse: ${preHook.reason ?? 'exit code 2'}`,
            };
          } else {
            callbacks?.onStatusChange?.(
              call.name === 'apply_edit' || call.name === 'run_command'
                ? resolvedMode === 'auto' ||
                  (resolvedMode === 'acceptEdits' && call.name === 'apply_edit')
                  ? `${rolePrefix}${t('status.runningTool', { tool: call.name })}`
                  : `${rolePrefix}${t('status.awaitingApproval')}`
                : `${rolePrefix}${t('status.runningTool', { tool: call.name })}`,
            );
            toolResult = await executeTool(call, toolCtx);
            await runHooks(
              session.cwd,
              'PostToolUse',
              { tool: call.name, ok: toolResult.ok, role },
              call.name,
            );
          }
        }

        callbacks?.onLiveEvent?.({
          kind: 'tool_end',
          label: call.name,
          target: toolResult.filePath ?? toolTarget,
          toolName: call.name,
          ok: toolResult.ok,
          durationMs: Date.now() - toolStartMs,
        });
        callbacks?.onToolResult?.(call, toolResult);

        const formatted = [
          `[TOOL_RESULT name=${call.name} ok=${String(toolResult.ok)}]`,
          toolResult.output,
        ].join('\n');

        scratchMessages.push({ role: 'tool', content: formatted });
        session.addMessage('tool', formatted);
        await session.save();
      }
    }

    return {
      ok: true,
      aborted: false,
      lastProvider,
      finalText: lastText,
      checkpoint: checkpoints?.endTurn() ?? null,
    };
  } finally {
    checkpoints?.endTurn();
    await runHooks(session.cwd, 'Stop', { role, lastProvider });
  }
}

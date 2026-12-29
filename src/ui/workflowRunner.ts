import type { LiveEventPayload } from '../core/agent.js';
import type { CheckpointManager } from '../core/checkpoint.js';
import type { PermissionMode } from '../core/permissions.js';
import type { SessionManager } from '../core/session.js';
import type {
  AgentRole,
  LiveActivity,
  PendingApprovalInput,
  ProviderId,
  ProviderInfo,
  ProviderSelection,
  SystemTone,
  ToolCall,
  ToolResult,
} from '../core/types.js';
import {
  defaultVerificationEngine,
  EngineSession,
  formatVerificationReportForPrompt,
  formatWorkPlanForPrompt,
  runCodingWorkflow,
  type CodingWorkflowResult,
  type VerificationCheckKind,
  type VerificationReport,
} from '../engine/index.js';

export interface TuiWorkflowBridge {
  cwd: string;
  session: SessionManager;
  checkpoints: CheckpointManager;
  providers: ProviderInfo[];
  selection: ProviderSelection;
  permissionMode: PermissionMode;
  activeSkillsPrompt?: string;
  signal: AbortSignal;
  appendSystem: (tone: SystemTone, text: string, diff?: string) => void;
  setStatusText: (text: string) => void;
  setActiveProvider: (provider: ProviderId | null) => void;
  setActiveRole: (role: AgentRole) => void;
  setLiveActivity: (activity: LiveActivity) => void;
  onLiveEvent: (event: LiveEventPayload) => void;
  onStreamStart: (provider: ProviderId, role: AgentRole) => void;
  onStreamChunk: (chunk: string) => void;
  onStreamEnd: (provider: ProviderId, fullText: string) => void;
  onToolResult: (call: ToolCall, result: ToolResult) => void;
  requestApproval: (approval: PendingApprovalInput) => Promise<boolean>;
}

const VALID_VERIFY_KINDS = new Set<VerificationCheckKind>([
  'typecheck',
  'test',
  'build',
  'lint',
]);

export function parseVerifyKindsArg(arg: string): VerificationCheckKind[] | undefined {
  const tokens = arg
    .split(/[\s,]+/)
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s.length > 0);
  if (tokens.length === 0) return undefined;
  const matched = tokens.filter((t): t is VerificationCheckKind =>
    VALID_VERIFY_KINDS.has(t as VerificationCheckKind),
  );
  return matched.length > 0 ? matched : undefined;
}

function attachEngineEventsToTui(
  engineSession: EngineSession,
  bridge: Pick<
    TuiWorkflowBridge,
    'setStatusText' | 'setActiveRole' | 'setLiveActivity' | 'onLiveEvent'
  >,
): void {
  engineSession.events.on('workflow:stage_changed', (e) => {
    const stage = e.payload.stage;
    const suffix = e.payload.fixAttempt ? ` #${e.payload.fixAttempt}` : '';
    bridge.setStatusText(`[workflow:${stage}${suffix}]`);
    if (stage === 'analyze') {
      bridge.setActiveRole('default');
      bridge.setLiveActivity('reading');
    } else if (stage === 'plan') {
      bridge.setActiveRole('planner');
      bridge.setLiveActivity('thinking');
    } else if (stage === 'approval') {
      bridge.setLiveActivity('approval');
    } else if (stage === 'execute' || stage === 'fix') {
      bridge.setActiveRole('coder');
      bridge.setLiveActivity('editing');
    } else if (stage === 'verify') {
      bridge.setActiveRole('reviewer');
      bridge.setLiveActivity('testing');
    } else if (stage === 'review') {
      bridge.setActiveRole('reviewer');
      bridge.setLiveActivity('reading');
    }
    bridge.onLiveEvent({
      kind: 'thought',
      label: `workflow:${stage}${suffix}`,
    });
  });

  engineSession.events.on('task:started', (e) => {
    bridge.onLiveEvent({
      kind: 'tool_start',
      label: `task ${e.payload.taskId}`,
      target: e.payload.label,
    });
  });

  engineSession.events.on('task:completed', (e) => {
    bridge.onLiveEvent({
      kind: 'tool_end',
      label: `task ${e.payload.taskId}`,
      ok: true,
      durationMs: e.payload.durationMs,
    });
  });

  engineSession.events.on('task:failed', (e) => {
    bridge.onLiveEvent({
      kind: 'tool_end',
      label: `task ${e.payload.taskId}`,
      ok: false,
    });
  });

  engineSession.events.on('verification:check_started', (e) => {
    bridge.setLiveActivity('testing');
    bridge.onLiveEvent({
      kind: 'tool_start',
      label: `verify:${e.payload.kind}`,
      target: e.payload.command,
    });
  });

  engineSession.events.on('verification:check_completed', (e) => {
    bridge.onLiveEvent({
      kind: 'tool_end',
      label: `verify:${e.payload.kind}`,
      ok: e.payload.status === 'passed',
      durationMs: e.payload.durationMs,
    });
  });
}

export async function runTuiWorkflow(
  goal: string,
  bridge: TuiWorkflowBridge,
): Promise<CodingWorkflowResult> {
  const engineSession = new EngineSession({
    cwd: bridge.cwd,
    conversationSession: bridge.session,
    checkpoints: bridge.checkpoints,
    externalSignal: bridge.signal,
  });

  attachEngineEventsToTui(engineSession, bridge);

  try {
    const result = await runCodingWorkflow({
      cwd: bridge.cwd,
      userRequest: goal,
      engineSession,
      session: bridge.session,
      checkpoints: bridge.checkpoints,
      providers: bridge.providers,
      selection: bridge.selection,
      permissionMode: bridge.permissionMode,
      autoApprove: bridge.permissionMode === 'auto',
      activeSkillsPrompt: bridge.activeSkillsPrompt,
      requestToolApproval: bridge.requestApproval,
      requestPlanApproval: async (plan) => {
        const previewLines = formatWorkPlanForPrompt(plan)
          .split('\n')
          .slice(0, 14)
          .join('\n');
        bridge.appendSystem('info', formatWorkPlanForPrompt(plan));
        const approved = await bridge.requestApproval({
          kind: 'plan',
          planId: plan.id,
          summary: plan.summary,
          taskCount: plan.tasks.length,
          preview: previewLines,
        });
        return approved
          ? { action: 'approve' }
          : { action: 'reject', reason: 'Piano rifiutato dall\'utente.' };
      },
      agentCallbacks: {
        onStatusChange: bridge.setStatusText,
        onProviderStart: bridge.setActiveProvider,
        onStreamStart: bridge.onStreamStart,
        onStreamChunk: bridge.onStreamChunk,
        onStreamEnd: bridge.onStreamEnd,
        onLiveEvent: bridge.onLiveEvent,
        onToolResult: bridge.onToolResult,
      },
    });

    if (result.cancelled) {
      bridge.appendSystem('warning', result.summary);
    } else if (result.rejected) {
      bridge.appendSystem('warning', result.summary);
    } else if (result.ok) {
      bridge.appendSystem('success', result.summary);
    } else {
      bridge.appendSystem('error', result.summary);
    }

    return result;
  } finally {
    engineSession.dispose();
  }
}

export async function runTuiVerification(
  arg: string,
  bridge: Pick<
    TuiWorkflowBridge,
    | 'cwd'
    | 'permissionMode'
    | 'signal'
    | 'appendSystem'
    | 'setStatusText'
    | 'setActiveRole'
    | 'setLiveActivity'
    | 'onLiveEvent'
    | 'requestApproval'
  >,
): Promise<VerificationReport> {
  const engineSession = new EngineSession({
    cwd: bridge.cwd,
    externalSignal: bridge.signal,
  });
  engineSession.start('verify');
  attachEngineEventsToTui(engineSession, bridge);

  try {
    const kinds = parseVerifyKindsArg(arg);
    const report = await defaultVerificationEngine.verify({
      cwd: bridge.cwd,
      kinds,
      permissionMode: bridge.permissionMode,
      signal: engineSession.signal,
      events: engineSession.events,
      requestApproval: bridge.requestApproval,
    });
    const tone: SystemTone =
      report.overallStatus === 'passed'
        ? 'success'
        : report.overallStatus === 'failed'
          ? 'error'
          : 'warning';
    bridge.appendSystem(tone, formatVerificationReportForPrompt(report));
    if (!engineSession.isTerminal()) {
      if (report.overallStatus === 'cancelled') {
        engineSession.cancel('Verifica annullata.');
      } else {
        engineSession.complete(report.overallStatus);
      }
    }
    return report;
  } finally {
    engineSession.dispose();
  }
}

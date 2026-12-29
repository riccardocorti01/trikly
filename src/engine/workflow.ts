import { runAgentLoop, type AgentLoopCallbacks } from '../core/agent.js';
import type { CheckpointManager, CheckpointMeta } from '../core/checkpoint.js';
import type { PermissionMode } from '../core/permissions.js';
import { redactSecrets } from '../core/secrets.js';
import type { SessionManager } from '../core/session.js';
import type {
  PendingApprovalInput,
  ProviderInfo,
  ProviderSelection,
} from '../core/types.js';
import type { EngineEventBus } from './events.js';
import {
  defaultRepoAnalyzer,
  type RepoAnalysisResult,
  type RepoAnalyzer,
} from './repo-analyzer.js';
import type { EngineSession } from './session.js';
import {
  defaultTaskPlanner,
  formatWorkPlanForPrompt,
  formatWorkPlanSummary,
  type PlanTask,
  type TaskPlanner,
  type TaskPlannerPromptRunner,
  type WorkPlan,
  type WorkPlanModification,
} from './task-planner.js';
import {
  defaultVerificationEngine,
  formatVerificationReportForPrompt,
  type DetectedVerificationCommand,
  type VerificationCheckKind,
  type VerificationEngine,
  type VerificationReport,
} from './verification.js';

export type WorkflowStage =
  | 'analyze'
  | 'plan'
  | 'approval'
  | 'execute'
  | 'verify'
  | 'fix'
  | 'review'
  | 'report';

export type PlanApprovalDecision =
  | { action: 'approve' }
  | { action: 'reject'; reason?: string }
  | { action: 'modify'; modification: WorkPlanModification };

export interface TaskExecutionResult {
  ok: boolean;
  output?: string;
  checkpoint?: CheckpointMeta | null;
  error?: string;
}

export interface ExecutedTaskRecord {
  taskId: string;
  title: string;
  ok: boolean;
  durationMs: number;
  error?: string;
}

export interface WorkflowReviewResult {
  ok: boolean;
  text: string;
  error?: string;
}

export function collectChangedFiles(checkpoints: readonly CheckpointMeta[]): string[] {
  const files = new Set<string>();
  for (const cp of checkpoints) {
    for (const entry of cp.files) {
      files.add(entry.filePath);
      if (entry.renamedTo) files.add(entry.renamedTo);
    }
  }
  return Array.from(files).sort();
}

export function buildReviewPrompt(
  plan: WorkPlan,
  report: VerificationReport | null,
  changedFiles: readonly string[],
): string {
  return [
    'Esegui una revisione indipendente (SOLA LETTURA) del lavoro appena completato.',
    'Controlla che le modifiche soddisfino i criteri di completamento del piano e segnala bug, regressioni, rischi di sicurezza o test mancanti con riferimenti a file e righe.',
    'Concludi con una riga finale esatta: "VERDETTO: APPROVATO" oppure "VERDETTO: DA CORREGGERE".',
    '',
    formatWorkPlanForPrompt(plan),
    '',
    `File modificati: ${changedFiles.length > 0 ? changedFiles.join(', ') : 'nessuno registrato nei checkpoint'}`,
    report ? formatVerificationReportForPrompt(report) : 'Nessun report di verifica disponibile.',
  ].join('\n');
}

export interface CodingWorkflowOptions {
  cwd: string;
  userRequest: string;
  engineSession?: EngineSession;
  events?: EngineEventBus;
  session?: SessionManager;
  checkpoints?: CheckpointManager;
  providers?: ProviderInfo[];
  selection?: ProviderSelection;
  permissionMode?: PermissionMode;
  autoApprove?: boolean;
  maxFixAttempts?: number;
  signal?: AbortSignal;
  repoAnalyzer?: RepoAnalyzer;
  taskPlanner?: TaskPlanner;
  verificationEngine?: VerificationEngine;
  verificationKinds?: readonly VerificationCheckKind[];
  verificationCommands?: readonly DetectedVerificationCommand[];
  verificationTimeoutMs?: number;
  verificationMaxOutputBytes?: number;
  runPlannerPrompt?: TaskPlannerPromptRunner;
  /** Streaming/tool callbacks forwarded to every runAgentLoop invocation (UI-agnostic). */
  agentCallbacks?: AgentLoopCallbacks;
  activeSkillsPrompt?: string;
  /** Run the read-only reviewer stage after verification (default true). */
  review?: boolean;
  executeReview?: (
    plan: WorkPlan,
    report: VerificationReport | null,
    changedFiles: readonly string[],
    context: { signal?: AbortSignal },
  ) => Promise<WorkflowReviewResult>;
  requestPlanApproval: (plan: WorkPlan) => Promise<PlanApprovalDecision>;
  requestToolApproval?: (approval: PendingApprovalInput) => Promise<boolean>;
  executeTask?: (
    task: PlanTask,
    plan: WorkPlan,
    context: { signal?: AbortSignal; analysis: RepoAnalysisResult },
  ) => Promise<TaskExecutionResult>;
  executeFix?: (
    report: VerificationReport,
    attempt: number,
    plan: WorkPlan,
    context: { signal?: AbortSignal; analysis: RepoAnalysisResult },
  ) => Promise<TaskExecutionResult>;
}

export interface CodingWorkflowResult {
  ok: boolean;
  cancelled: boolean;
  rejected: boolean;
  finalStage: WorkflowStage;
  analysis: RepoAnalysisResult | null;
  plan: WorkPlan | null;
  executedTasks: ExecutedTaskRecord[];
  verificationReports: VerificationReport[];
  fixAttempts: number;
  checkpoints: CheckpointMeta[];
  changedFiles: string[];
  review: WorkflowReviewResult | null;
  summary: string;
  error?: string;
}

const DEFAULT_MAX_FIX_ATTEMPTS = 2;
const HARD_MAX_FIX_ATTEMPTS = 10;
const MAX_PLAN_REVISIONS = 5;

function clampMaxFixAttempts(value?: number): number {
  if (value === undefined || !Number.isFinite(value)) {
    return DEFAULT_MAX_FIX_ATTEMPTS;
  }
  return Math.min(HARD_MAX_FIX_ATTEMPTS, Math.max(0, Math.trunc(value)));
}

function buildWorkflowSummary(result: {
  ok: boolean;
  cancelled: boolean;
  rejected: boolean;
  finalStage: WorkflowStage;
  plan: WorkPlan | null;
  executedTasks: ExecutedTaskRecord[];
  verificationReports: VerificationReport[];
  fixAttempts: number;
  checkpoints: CheckpointMeta[];
  review?: WorkflowReviewResult | null;
  error?: string;
}): string {
  const lines: string[] = [];
  if (result.cancelled) {
    lines.push(`Workflow annullato alla fase "${result.finalStage}".`);
  } else if (result.rejected) {
    lines.push(`Piano rifiutato dall'utente: nessuna modifica eseguita.`);
  } else if (result.ok) {
    lines.push(`Workflow completato con successo.`);
  } else {
    lines.push(`Workflow terminato con errore alla fase "${result.finalStage}".`);
  }

  if (result.plan) {
    lines.push(formatWorkPlanSummary(result.plan));
  }
  if (result.executedTasks.length > 0) {
    const passed = result.executedTasks.filter((t) => t.ok).length;
    lines.push(`Task eseguiti: ${passed}/${result.executedTasks.length} riusciti.`);
  }
  if (result.verificationReports.length > 0) {
    const last = result.verificationReports[result.verificationReports.length - 1]!;
    lines.push(
      `Ultima verifica: ${last.overallStatus} (${last.summary.passed} passed, ${last.summary.failed} failed, ${last.summary.unavailable} unavailable, ${last.summary.skipped} skipped).`,
    );
  }
  if (result.fixAttempts > 0) {
    lines.push(`Tentativi di fix automatici eseguiti: ${result.fixAttempts}.`);
  }
  if (result.checkpoints.length > 0) {
    lines.push(`Checkpoint creati: ${result.checkpoints.map((c) => c.id).join(', ')}.`);
    const changed = collectChangedFiles(result.checkpoints);
    if (changed.length > 0) {
      lines.push(`File modificati: ${changed.join(', ')}.`);
    }
  }
  if (result.review) {
    const verdict = /VERDETTO:\s*DA CORREGGERE/i.test(result.review.text)
      ? 'da correggere'
      : /VERDETTO:\s*APPROVATO/i.test(result.review.text)
        ? 'approvato'
        : result.review.ok
          ? 'completata'
          : 'non riuscita';
    lines.push(`Review indipendente: ${verdict}.`);
  }
  if (result.error) {
    lines.push(`Errore: ${redactSecrets(result.error)}`);
  }
  return lines.join('\n');
}

/**
 * Executes the full Trikly coding workflow:
 * ANALYZE -> PLAN -> APPROVAL -> EXECUTE -> VERIFY -> FIX (bounded) -> VERIFY -> REVIEW -> REPORT.
 *
 * The caller-provided EngineSession lifecycle is owned by this function: inner
 * runAgentLoop calls use `manageSessionLifecycle: false` so they never complete
 * or fail the session between stages.
 * Guarantees:
 * - TaskPlanner never mutates files directly.
 * - Default execution/fix passes through `runAgentLoop` (`PatchEngine` + `CheckpointManager`).
 * - VerificationEngine enforces Workspace Trust, PermissionEngine, timeouts, and output caps.
 * - The FIX loop is strictly bounded by `maxFixAttempts` (clamped to [0, 10]).
 */
export async function runCodingWorkflow(
  options: CodingWorkflowOptions,
): Promise<CodingWorkflowResult> {
  const {
    cwd,
    userRequest,
    engineSession,
    session,
    checkpoints = engineSession?.checkpoints,
    providers = [],
    selection = 'auto',
    permissionMode = 'manual',
    autoApprove = false,
  } = options;

  const bus = engineSession?.events ?? options.events;
  const effectiveSignal = engineSession?.signal ?? options.signal;
  const repoAnalyzer = options.repoAnalyzer ?? defaultRepoAnalyzer;
  const taskPlanner = options.taskPlanner ?? defaultTaskPlanner;
  const verificationEngine =
    options.verificationEngine ?? defaultVerificationEngine;
  const maxFixAttempts = clampMaxFixAttempts(options.maxFixAttempts);
  const requestToolApproval =
    options.requestToolApproval ?? (async () => false);

  const executedTasks: ExecutedTaskRecord[] = [];
  const verificationReports: VerificationReport[] = [];
  const recordedCheckpoints: CheckpointMeta[] = [];
  let analysis: RepoAnalysisResult | null = null;
  let plan: WorkPlan | null = null;
  let fixAttempts = 0;
  let finalStage: WorkflowStage = 'analyze';
  let review: WorkflowReviewResult | null = null;

  const emitStage = (stage: WorkflowStage, fixAttempt?: number): void => {
    finalStage = stage;
    bus?.emit('workflow:stage_changed', {
      stage,
      ...(fixAttempt !== undefined ? { fixAttempt } : {}),
    });
  };

  let startedSession = false;
  if (
    engineSession &&
    (engineSession.getState() === 'created' || engineSession.getState() === 'idle')
  ) {
    engineSession.start(userRequest);
    startedSession = true;
  }

  const finalize = (payload: {
    ok: boolean;
    cancelled: boolean;
    rejected: boolean;
    error?: string;
  }): CodingWorkflowResult => {
    const safeError = payload.error ? redactSecrets(payload.error) : undefined;
    const stageBeforeReport = finalStage;
    const reportedFinalStage: WorkflowStage = payload.ok
      ? 'report'
      : stageBeforeReport;
    emitStage('report');
    const summary = buildWorkflowSummary({
      ok: payload.ok,
      cancelled: payload.cancelled,
      rejected: payload.rejected,
      finalStage: reportedFinalStage,
      plan,
      executedTasks,
      verificationReports,
      fixAttempts,
      checkpoints: recordedCheckpoints,
      review,
      error: safeError,
    });

    if (startedSession && engineSession && !engineSession.isTerminal()) {
      if (payload.cancelled) {
        engineSession.cancel(safeError ?? 'Workflow annullato.');
      } else if (payload.ok || payload.rejected) {
        engineSession.complete(summary);
      } else {
        engineSession.fail(safeError ?? 'Workflow fallito.');
      }
    }

    return {
      ok: payload.ok,
      cancelled: payload.cancelled,
      rejected: payload.rejected,
      finalStage: reportedFinalStage,
      analysis,
      plan,
      executedTasks,
      verificationReports,
      fixAttempts,
      checkpoints: recordedCheckpoints,
      changedFiles: collectChangedFiles(recordedCheckpoints),
      review,
      summary,
      ...(safeError ? { error: safeError } : {}),
    };
  };

  try {
    // 1. ANALYZE
    emitStage('analyze');
    if (effectiveSignal?.aborted) {
      return finalize({ ok: false, cancelled: true, rejected: false });
    }
    analysis = await repoAnalyzer.analyze(cwd, {
      includeGit: true,
      signal: effectiveSignal,
      events: bus,
    });

    // 2. PLAN (read-only)
    emitStage('plan');
    if (effectiveSignal?.aborted) {
      return finalize({ ok: false, cancelled: true, rejected: false });
    }
    plan = await taskPlanner.createPlan({
      userRequest,
      analysis,
      cwd,
      providers,
      selection,
      signal: effectiveSignal,
      events: bus,
      runPrompt: options.runPlannerPrompt,
    });

    if (effectiveSignal?.aborted) {
      return finalize({ ok: false, cancelled: true, rejected: false });
    }

    if (plan.status === 'invalid') {
      return finalize({
        ok: false,
        cancelled: false,
        rejected: false,
        error: `Piano non valido: ${plan.validationErrors.join('; ')}`,
      });
    }

    // 3. APPROVAL (supports approve, modify, reject)
    emitStage('approval');
    let revisionCount = 0;
    while (plan.status === 'draft' || plan.status === 'modified') {
      if (effectiveSignal?.aborted) {
        return finalize({ ok: false, cancelled: true, rejected: false });
      }

      const enteredWaiting = engineSession?.getState() === 'running';
      if (enteredWaiting) {
        engineSession?.waitForApproval(`Approvazione piano ${plan.id}`);
      }
      let decision: PlanApprovalDecision;
      try {
        decision = await options.requestPlanApproval(plan);
      } finally {
        if (enteredWaiting && engineSession?.getState() === 'waiting_approval') {
          engineSession.resumeFromApproval();
        }
      }

      if (effectiveSignal?.aborted) {
        return finalize({ ok: false, cancelled: true, rejected: false });
      }

      if (decision.action === 'reject') {
        plan = taskPlanner.rejectPlan(plan, decision.reason, bus);
        return finalize({
          ok: false,
          cancelled: false,
          rejected: true,
          error: decision.reason,
        });
      }

      if (decision.action === 'modify') {
        revisionCount += 1;
        plan = taskPlanner.modifyPlan(plan, decision.modification, bus);
        if (plan.status === 'invalid') {
          return finalize({
            ok: false,
            cancelled: false,
            rejected: false,
            error: `Piano modificato non valido: ${plan.validationErrors.join('; ')}`,
          });
        }
        if (revisionCount >= MAX_PLAN_REVISIONS) {
          return finalize({
            ok: false,
            cancelled: false,
            rejected: false,
            error: `Limite revisioni del piano raggiunto (${MAX_PLAN_REVISIONS}).`,
          });
        }
        continue;
      }

      // Approve
      plan = taskPlanner.approvePlan(plan, bus);
      session?.setActivePlan(formatWorkPlanForPrompt(plan));
      break;
    }

    if (plan.status !== 'approved') {
      return finalize({
        ok: false,
        cancelled: false,
        rejected: plan.status === 'rejected',
        error: `Piano non approvato (stato: ${plan.status}).`,
      });
    }

    // 4. EXECUTE (tasks in topological order via PatchEngine / runAgentLoop)
    emitStage('execute');
    const taskById = new Map(plan.tasks.map((t) => [t.id, t]));
    const orderedTasks = plan.orderedTaskIds
      .map((id) => taskById.get(id))
      .filter((t): t is PlanTask => Boolean(t));

    for (const task of orderedTasks) {
      if (effectiveSignal?.aborted) {
        return finalize({ ok: false, cancelled: true, rejected: false });
      }

      task.status = 'in_progress';
      bus?.emit('task:started', { taskId: task.id, label: task.title });
      const taskStart = Date.now();

      let taskRes: TaskExecutionResult;
      if (options.executeTask) {
        taskRes = await options.executeTask(task, plan, {
          signal: effectiveSignal,
          analysis,
        });
      } else {
        if (!session) {
          const durationMs = Date.now() - taskStart;
          task.status = 'failed';
          bus?.emit('task:failed', {
            taskId: task.id,
            error: 'SessionManager richiesto per l\'esecuzione predefinita tramite runAgentLoop.',
          });
          executedTasks.push({
            taskId: task.id,
            title: task.title,
            ok: false,
            durationMs,
            error: 'SessionManager mancante.',
          });
          return finalize({
            ok: false,
            cancelled: false,
            rejected: false,
            error: 'SessionManager mancante per l\'esecuzione dei task.',
          });
        }
        const loopRes = await runAgentLoop({
          userMessage: [
            `Esegui il task ${task.id}: ${task.title}`,
            `Descrizione: ${task.description}`,
            `File coinvolti: ${task.files.join(', ') || 'nessuno specificato'}`,
            `Criteri di completamento: ${task.completionCriteria.join('; ')}`,
          ].join('\n'),
          providers,
          selection,
          session,
          autoApprove,
          permissionMode,
          role: 'coder',
          checkpoints,
          engineSession,
          events: bus,
          signal: effectiveSignal,
          requestApproval: requestToolApproval,
          manageSessionLifecycle: false,
          activeSkillsPrompt: options.activeSkillsPrompt,
          callbacks: options.agentCallbacks,
        });
        if (loopRes.aborted) {
          return finalize({ ok: false, cancelled: true, rejected: false });
        }
        taskRes = {
          ok: loopRes.ok,
          output: loopRes.finalText,
          checkpoint: loopRes.checkpoint,
          error: loopRes.error,
        };
      }

      const taskDuration = Date.now() - taskStart;
      if (taskRes.checkpoint) {
        recordedCheckpoints.push(taskRes.checkpoint);
      }

      if (!taskRes.ok) {
        task.status = 'failed';
        const errText = redactSecrets(taskRes.error ?? 'Esecuzione task fallita.');
        bus?.emit('task:failed', { taskId: task.id, error: errText });
        executedTasks.push({
          taskId: task.id,
          title: task.title,
          ok: false,
          durationMs: taskDuration,
          error: errText,
        });
        return finalize({
          ok: false,
          cancelled: Boolean(effectiveSignal?.aborted),
          rejected: false,
          error: `Task ${task.id} fallito: ${errText}`,
        });
      }

      task.status = 'completed';
      bus?.emit('task:completed', { taskId: task.id, durationMs: taskDuration });
      executedTasks.push({
        taskId: task.id,
        title: task.title,
        ok: true,
        durationMs: taskDuration,
      });
    }

    // 5. VERIFY
    const runVerify = async (): Promise<VerificationReport> => {
      emitStage('verify', fixAttempts > 0 ? fixAttempts : undefined);
      const report = await verificationEngine.verify({
        cwd,
        analysis: analysis ?? undefined,
        repoAnalyzer,
        kinds: options.verificationKinds,
        commands: options.verificationCommands,
        timeoutMs: options.verificationTimeoutMs,
        maxOutputBytes: options.verificationMaxOutputBytes,
        permissionMode,
        signal: effectiveSignal,
        events: bus,
        requestApproval: requestToolApproval,
      });
      verificationReports.push(report);
      return report;
    };

    let lastReport = await runVerify();
    if (lastReport.overallStatus === 'cancelled' || effectiveSignal?.aborted) {
      return finalize({ ok: false, cancelled: true, rejected: false });
    }

    // 6. FIX -> VERIFY (strictly bounded)
    while (
      lastReport.overallStatus === 'failed' &&
      fixAttempts < maxFixAttempts &&
      !effectiveSignal?.aborted
    ) {
      fixAttempts += 1;
      emitStage('fix', fixAttempts);

      let fixRes: TaskExecutionResult;
      if (options.executeFix) {
        fixRes = await options.executeFix(lastReport, fixAttempts, plan, {
          signal: effectiveSignal,
          analysis,
        });
      } else {
        if (!session) {
          return finalize({
            ok: false,
            cancelled: false,
            rejected: false,
            error: 'SessionManager mancante per il ciclo FIX.',
          });
        }
        const loopRes = await runAgentLoop({
          userMessage: [
            `Correggi gli errori rilevati dalla verifica (tentativo ${fixAttempts}/${maxFixAttempts}).`,
            formatVerificationReportForPrompt(lastReport),
          ].join('\n\n'),
          providers,
          selection,
          session,
          autoApprove,
          permissionMode,
          role: 'coder',
          checkpoints,
          engineSession,
          events: bus,
          signal: effectiveSignal,
          requestApproval: requestToolApproval,
          manageSessionLifecycle: false,
          activeSkillsPrompt: options.activeSkillsPrompt,
          callbacks: options.agentCallbacks,
        });
        if (loopRes.aborted) {
          return finalize({ ok: false, cancelled: true, rejected: false });
        }
        fixRes = {
          ok: loopRes.ok,
          output: loopRes.finalText,
          checkpoint: loopRes.checkpoint,
          error: loopRes.error,
        };
      }

      if (fixRes.checkpoint) {
        recordedCheckpoints.push(fixRes.checkpoint);
      }

      if (!fixRes.ok) {
        return finalize({
          ok: false,
          cancelled: Boolean(effectiveSignal?.aborted),
          rejected: false,
          error: `Tentativo di fix ${fixAttempts} fallito: ${fixRes.error ?? 'errore sconosciuto'}`,
        });
      }

      lastReport = await runVerify();
      if (lastReport.overallStatus === 'cancelled' || effectiveSignal?.aborted) {
        return finalize({ ok: false, cancelled: true, rejected: false });
      }
    }

    // 7. REVIEW (independent, read-only reviewer role)
    const shouldReview = options.review !== false && !effectiveSignal?.aborted;
    if (shouldReview) {
      emitStage('review');
      const changedFiles = collectChangedFiles(recordedCheckpoints);
      try {
        if (options.executeReview) {
          review = await options.executeReview(plan, lastReport, changedFiles, {
            signal: effectiveSignal,
          });
        } else if (session) {
          const reviewRes = await runAgentLoop({
            userMessage: buildReviewPrompt(plan, lastReport, changedFiles),
            providers,
            selection,
            session,
            autoApprove: false,
            // Reviewer is read-only: plan mode denies every mutating/shell tool.
            permissionMode: 'plan',
            role: 'reviewer',
            engineSession,
            events: bus,
            signal: effectiveSignal,
            requestApproval: async () => false,
            manageSessionLifecycle: false,
            callbacks: options.agentCallbacks,
          });
          if (reviewRes.aborted) {
            return finalize({ ok: false, cancelled: true, rejected: false });
          }
          review = {
            ok: reviewRes.ok,
            text: redactSecrets(reviewRes.finalText),
            ...(reviewRes.error ? { error: redactSecrets(reviewRes.error) } : {}),
          };
        }
      } catch (err: unknown) {
        review = {
          ok: false,
          text: '',
          error: redactSecrets(err instanceof Error ? err.message : String(err)),
        };
      }
      if (effectiveSignal?.aborted) {
        return finalize({ ok: false, cancelled: true, rejected: false });
      }
    }

    // 8. REPORT
    const ok = lastReport.overallStatus === 'passed';
    return finalize({
      ok,
      cancelled: false,
      rejected: false,
      error: ok
        ? undefined
        : lastReport.overallStatus === 'failed'
          ? `Verifica ancora fallita dopo ${fixAttempts} tentativi di fix.`
          : `Verifica incompleta (nessun controllo eseguito con successo).`,
    });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    return finalize({
      ok: false,
      cancelled: Boolean(effectiveSignal?.aborted),
      rejected: false,
      error: message,
    });
  }
}

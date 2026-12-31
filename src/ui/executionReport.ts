import { t } from '../core/i18n.js';
import { redactSecrets } from '../core/secrets.js';
import type {
  CodingWorkflowResult,
  VerificationReport,
} from '../engine/index.js';

export type FinalExecutionStatus =
  | 'completed'
  | 'partial'
  | 'failed'
  | 'cancelled'
  | 'rejected';

export interface StructuredFinalReport {
  status: FinalExecutionStatus;
  statusLabel: string;
  text: string;
}

export function classifyWorkflowFinalStatus(
  result: CodingWorkflowResult,
): { status: FinalExecutionStatus; label: string } {
  if (result.cancelled) {
    return { status: 'cancelled', label: t('report.status.cancelled') };
  }
  if (result.rejected) {
    return { status: 'rejected', label: t('report.status.rejected') };
  }
  if (result.ok) {
    return { status: 'completed', label: t('report.status.completed') };
  }
  const hadProgress =
    result.executedTasks.some((t) => t.ok) || result.changedFiles.length > 0;
  if (hadProgress) {
    return { status: 'partial', label: t('report.status.partial') };
  }
  return { status: 'failed', label: t('report.status.failed') };
}

/**
 * Formats a mandatory, human-readable final report at the end of a workflow
 * execution so the user immediately knows Trikly has finished, what was done,
 * which files changed, which checks ran, and any remaining errors.
 */
export function formatWorkflowFinalReport(
  result: CodingWorkflowResult,
): StructuredFinalReport {
  const { status, label } = classifyWorkflowFinalStatus(result);
  const lines: string[] = [
    t('report.workflowHeader', { status: label }),
  ];

  // 1. What was done
  if (result.plan) {
    lines.push(t('report.goal', { summary: result.plan.summary }));
  }
  if (result.executedTasks.length > 0) {
    const done = result.executedTasks.filter((task) => task.ok).length;
    lines.push(
      t('report.tasksExecuted', {
        done,
        total: result.executedTasks.length,
      }),
    );
    for (const task of result.executedTasks) {
      const icon = task.ok ? '✓' : '✗';
      const dur = `${(task.durationMs / 1000).toFixed(1)}s`;
      lines.push(
        `  ${icon} ${task.taskId}: ${task.title} (${dur})${task.error ? ` — ${task.error}` : ''}`,
      );
    }
  } else if (result.rejected) {
    lines.push(t('report.tasksRejected'));
  } else if (result.cancelled) {
    lines.push(t('report.tasksCancelled', { stage: result.finalStage }));
  }

  // Pending/unexecuted tasks from plan
  if (result.plan && result.plan.tasks.length > result.executedTasks.length) {
    const executedIds = new Set(result.executedTasks.map((task) => task.taskId));
    const remaining = result.plan.tasks.filter((task) => !executedIds.has(task.id));
    if (remaining.length > 0) {
      lines.push(
        t('report.tasksRemaining', {
          count: remaining.length,
          list: remaining.map((task) => `${task.id} (${task.title})`).join(', '),
        }),
      );
    }
  }

  // 2. Modified/created files
  if (result.changedFiles.length > 0) {
    lines.push(t('report.filesChanged', { count: result.changedFiles.length }));
    for (const file of result.changedFiles) {
      lines.push(`  • ${file}`);
    }
  } else {
    lines.push(t('report.filesNone'));
  }

  // 3. Verification checks
  if (result.verificationReports.length > 0) {
    const last = result.verificationReports[result.verificationReports.length - 1]!;
    lines.push(
      t('report.checksSummary', {
        overall: last.overallStatus,
        passed: last.summary.passed,
        failed: last.summary.failed,
        skipped: last.summary.skipped,
        unavailable: last.summary.unavailable,
      }),
    );
    for (const check of last.checks) {
      const icon =
        check.status === 'passed'
          ? '✓'
          : check.status === 'failed'
            ? '✗'
            : check.status === 'skipped'
              ? '⊘'
              : '○';
      const dur = check.durationMs > 0 ? ` (${(check.durationMs / 1000).toFixed(1)}s)` : '';
      lines.push(
        `  ${icon} ${check.kind}: ${check.status}${dur}${check.reason ? ` — ${check.reason}` : ''}`,
      );
    }
  } else {
    lines.push(t('report.checksNone'));
  }

  if (result.fixAttempts > 0) {
    lines.push(t('report.fixAttempts', { count: result.fixAttempts }));
  }

  if (result.review) {
    const verdict = /VERDETTO:\s*DA CORREGGERE/i.test(result.review.text)
      ? t('report.review.needsFix')
      : /VERDETTO:\s*APPROVATO/i.test(result.review.text)
        ? t('report.review.approved')
        : result.review.ok
          ? t('report.review.done')
          : t('report.review.failed');
    lines.push(t('report.review', { verdict }));
  }

  if (result.checkpoints.length > 0) {
    lines.push(
      t('report.checkpoints', {
        ids: result.checkpoints.map((c) => c.id).join(', '),
      }),
    );
  }

  // 4. Errors
  if (result.error) {
    lines.push(t('report.error', { error: result.error }));
  }

  lines.push(t('report.finalStatus', { status: label }));

  return {
    status,
    statusLabel: label,
    text: redactSecrets(lines.join('\n')),
  };
}

export function formatVerificationFinalReport(
  report: VerificationReport,
): StructuredFinalReport {
  const status: FinalExecutionStatus =
    report.overallStatus === 'passed'
      ? 'completed'
      : report.overallStatus === 'cancelled'
        ? 'cancelled'
        : report.overallStatus === 'incomplete'
          ? 'partial'
          : 'failed';
  const statusLabel =
    status === 'completed'
      ? t('report.status.completed')
      : status === 'cancelled'
        ? t('report.status.cancelled')
        : status === 'partial'
          ? t('report.status.partial')
          : t('report.status.failed');

  const lines: string[] = [
    t('report.verifyHeader', { status: statusLabel }),
    t('report.verifyResults', {
      passed: report.summary.passed,
      failed: report.summary.failed,
      skipped: report.summary.skipped,
      unavailable: report.summary.unavailable,
      duration: (report.durationMs / 1000).toFixed(1),
    }),
  ];

  for (const check of report.checks) {
    const icon =
      check.status === 'passed'
        ? '✓'
        : check.status === 'failed'
          ? '✗'
          : check.status === 'skipped'
            ? '⊘'
            : '○';
    lines.push(
      `  ${icon} ${check.kind}${check.command ? ` (${check.command})` : ''}: ${check.status}${check.reason ? ` — ${check.reason}` : ''}`,
    );
    if (check.status === 'failed' && check.errors.length > 0) {
      for (const err of check.errors.slice(0, 5)) {
        lines.push(`      • ${err}`);
      }
    }
  }

  lines.push(t('report.finalStatus', { status: statusLabel }));

  return {
    status,
    statusLabel,
    text: redactSecrets(lines.join('\n')),
  };
}

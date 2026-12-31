import { t } from '../core/i18n.js';
import { redactSecrets } from '../core/secrets.js';
import type { EngineEventBus, Unsubscribe } from '../engine/events.js';
import type { WorkPlan } from '../engine/task-planner.js';

export type TodoItemStatus = 'pending' | 'in_progress' | 'completed' | 'failed';

export type TodoItemKind = 'task' | 'verify';

export interface TodoItem {
  id: string;
  label: string;
  detail?: string;
  kind: TodoItemKind;
  status: TodoItemStatus;
  durationMs?: number;
  error?: string;
}

export interface TodoCounts {
  total: number;
  pending: number;
  inProgress: number;
  completed: number;
  failed: number;
}

export interface TodoListState {
  title: string;
  stage: string;
  items: TodoItem[];
  counts: TodoCounts;
}

export type TodoChangeListener = (state: TodoListState) => void;

function computeCounts(items: readonly TodoItem[]): TodoCounts {
  let pending = 0;
  let inProgress = 0;
  let completed = 0;
  let failed = 0;
  for (const item of items) {
    if (item.status === 'pending') pending += 1;
    else if (item.status === 'in_progress') inProgress += 1;
    else if (item.status === 'completed') completed += 1;
    else if (item.status === 'failed') failed += 1;
  }
  return {
    total: items.length,
    pending,
    inProgress,
    completed,
    failed,
  };
}

/**
 * Pure, event-driven TODO state tracker for task and workflow execution.
 * Every state transition is triggered strictly by real WorkPlan data or
 * EngineEventBus events — never fabricated or simulated.
 */
export class TodoTracker {
  private title: string;
  private stage = 'analyze';
  private items: TodoItem[] = [];
  private readonly listeners = new Set<TodoChangeListener>();

  constructor(title: string) {
    this.title = redactSecrets(title.trim()) || 'Workflow';
  }

  public getState(): TodoListState {
    const snapshot = this.items.map((item) => ({ ...item }));
    return {
      title: this.title,
      stage: this.stage,
      items: snapshot,
      counts: computeCounts(snapshot),
    };
  }

  public subscribe(listener: TodoChangeListener): Unsubscribe {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  public setStage(stage: string): void {
    this.stage = stage;
    this.notify();
  }

  /**
   * Populates the TODO list from a validated WorkPlan in topological order.
   */
  public loadFromPlan(plan: WorkPlan): void {
    const byId = new Map(plan.tasks.map((t) => [t.id, t]));
    const orderedIds =
      plan.orderedTaskIds.length > 0
        ? plan.orderedTaskIds
        : plan.tasks.map((t) => t.id);

    const nextItems: TodoItem[] = [];
    for (const id of orderedIds) {
      const task = byId.get(id);
      if (!task) continue;
      nextItems.push({
        id: `task:${task.id}`,
        label: redactSecrets(`${task.id}: ${task.title}`),
        detail:
          task.files.length > 0
            ? redactSecrets(task.files.join(', '))
            : undefined,
        kind: 'task',
        status:
          task.status === 'completed'
            ? 'completed'
            : task.status === 'failed'
              ? 'failed'
              : task.status === 'in_progress'
                ? 'in_progress'
                : 'pending',
      });
    }

    this.title = redactSecrets(plan.summary) || this.title;
    this.items = nextItems;
    this.notify();
  }

  /**
   * Attaches to a real EngineEventBus and updates TODO items strictly from
   * emitted workflow, task, and verification events.
   */
  public attachToBus(bus: EngineEventBus): Unsubscribe {
    const markInProgressCancelled = (reason?: string): void => {
      let changed = false;
      const safeReason = redactSecrets(reason ?? t('todo.cancelled'));
      this.items = this.items.map((item) => {
        if (item.status !== 'in_progress') return item;
        changed = true;
        return {
          ...item,
          status: 'failed',
          error: safeReason,
          durationMs: undefined,
        };
      });
      const prevStage = this.stage;
      this.stage = 'cancelled';
      if (changed || prevStage !== 'cancelled') {
        this.notify();
      }
    };

    const unsubs: Unsubscribe[] = [
      bus.on('workflow:stage_changed', (e) => {
        const suffix = e.payload.fixAttempt ? ` #${e.payload.fixAttempt}` : '';
        this.stage = `${e.payload.stage}${suffix}`;
        this.notify();
      }),
      bus.on('task:started', (e) => {
        this.upsertItem({
          id: `task:${e.payload.taskId}`,
          label: `${e.payload.taskId}: ${e.payload.label}`,
          kind: 'task',
          status: 'in_progress',
        });
      }),
      bus.on('task:completed', (e) => {
        this.upsertItem({
          id: `task:${e.payload.taskId}`,
          label: `task ${e.payload.taskId}`,
          kind: 'task',
          status: 'completed',
          durationMs: e.payload.durationMs,
        });
      }),
      bus.on('task:failed', (e) => {
        this.upsertItem({
          id: `task:${e.payload.taskId}`,
          label: `task ${e.payload.taskId}`,
          kind: 'task',
          status: 'failed',
          error: e.payload.error,
        });
      }),
      bus.on('verification:check_started', (e) => {
        this.upsertItem({
          id: `verify:${e.payload.checkId}`,
          label: t('todo.verifyLabel', { kind: e.payload.kind }),
          detail: e.payload.command,
          kind: 'verify',
          status: 'in_progress',
        });
      }),
      bus.on('verification:check_completed', (e) => {
        const status: TodoItemStatus =
          e.payload.status === 'passed'
            ? 'completed'
            : e.payload.status === 'failed'
              ? 'failed'
              : 'pending';
        const suffix =
          e.payload.status === 'skipped'
            ? t('todo.verifySkipped')
            : e.payload.status === 'unavailable'
              ? t('todo.verifyUnavailable')
              : '';
        this.upsertItem({
          id: `verify:${e.payload.checkId}`,
          label: `${t('todo.verifyLabel', { kind: e.payload.kind })}${suffix}`,
          kind: 'verify',
          status,
          durationMs: e.payload.durationMs,
        });
      }),
      bus.on('verification:cancelled', (e) => {
        markInProgressCancelled(e.payload.reason);
      }),
      bus.on('session:cancelled', (e) => {
        markInProgressCancelled(e.payload.reason);
      }),
    ];

    return () => {
      for (const unsub of unsubs) {
        unsub();
      }
    };
  }

  private upsertItem(patch: {
    id: string;
    label: string;
    detail?: string;
    kind: TodoItemKind;
    status: TodoItemStatus;
    durationMs?: number;
    error?: string;
  }): void {
    const safeLabel = redactSecrets(patch.label);
    const safeDetail =
      patch.detail !== undefined ? redactSecrets(patch.detail) : undefined;
    const safeError =
      patch.error !== undefined ? redactSecrets(patch.error) : undefined;

    const idx = this.items.findIndex((item) => item.id === patch.id);
    if (idx >= 0) {
      const prev = this.items[idx]!;
      const restarting = patch.status === 'in_progress';
      this.items[idx] = {
        ...prev,
        label:
          patch.kind === 'verify'
            ? safeLabel
            : prev.label || safeLabel,
        detail: safeDetail ?? prev.detail,
        status: patch.status,
        // Clear stale duration/error when a repeated check/task restarts.
        durationMs: restarting ? undefined : (patch.durationMs ?? prev.durationMs),
        error: restarting ? undefined : (safeError ?? (patch.status === 'completed' ? undefined : prev.error)),
      };
    } else {
      this.items.push({
        id: patch.id,
        label: safeLabel,
        detail: safeDetail,
        kind: patch.kind,
        status: patch.status,
        durationMs: patch.durationMs,
        error: safeError,
      });
    }
    this.notify();
  }

  private notify(): void {
    const state = this.getState();
    for (const listener of this.listeners) {
      listener(state);
    }
  }
}

import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { CheckpointManager } from '../core/checkpoint.js';
import { redactSecrets } from '../core/secrets.js';
import type { SessionManager } from '../core/session.js';
import {
  EngineEventBus,
  type EngineEventBusOptions,
  type EngineSessionState,
} from './events.js';

export class InvalidSessionTransitionError extends Error {
  public readonly from: EngineSessionState;
  public readonly to: EngineSessionState;

  constructor(from: EngineSessionState, to: EngineSessionState) {
    super(`Transizione di stato EngineSession non consentita: ${from} -> ${to}`);
    this.name = 'InvalidSessionTransitionError';
    this.from = from;
    this.to = to;
  }
}

const ALLOWED_TRANSITIONS: Readonly<
  Record<EngineSessionState, ReadonlySet<EngineSessionState>>
> = {
  created: new Set<EngineSessionState>(['idle', 'running', 'cancelled', 'disposed']),
  idle: new Set<EngineSessionState>(['running', 'cancelled', 'disposed']),
  running: new Set<EngineSessionState>([
    'waiting_approval',
    'paused',
    'cancelling',
    'completed',
    'failed',
    'idle',
  ]),
  waiting_approval: new Set<EngineSessionState>([
    'running',
    'cancelling',
    'failed',
  ]),
  paused: new Set<EngineSessionState>(['running', 'cancelling', 'disposed']),
  cancelling: new Set<EngineSessionState>(['cancelled', 'failed', 'disposed']),
  cancelled: new Set<EngineSessionState>(['disposed']),
  completed: new Set<EngineSessionState>(['disposed']),
  failed: new Set<EngineSessionState>(['disposed']),
  disposed: new Set<EngineSessionState>(),
};

export interface EngineSessionOptions {
  cwd: string;
  id?: string;
  /**
   * Optional reference to the existing persistent conversation store (`src/core/session.ts`).
   * EngineSession does not duplicate conversation persistence.
   */
  conversationSession?: SessionManager;
  /**
   * Optional reference to the existing checkpoint manager (`src/core/checkpoint.ts`).
   */
  checkpoints?: CheckpointManager;
  /**
   * Optional external AbortSignal (e.g., bound to Esc in the CLI TUI).
   * Aborting it cancels this EngineSession without mutating external listeners.
   */
  externalSignal?: AbortSignal;
  eventBusOptions?: EngineEventBusOptions;
}

export interface EngineSessionMetadata {
  readonly id: string;
  readonly cwd: string;
  readonly state: EngineSessionState;
  readonly createdAt: string;
  readonly startedAt: string | null;
  readonly endedAt: string | null;
}

/**
 * UI-independent execution session for the Trikly engine.
 *
 * Distinction of responsibilities:
 * - `SessionManager` (`src/core/session.ts`) owns persistent conversation history.
 * - `EngineSession` (`src/engine/session.ts`) owns live execution lifecycle,
 *   state transitions, cancellation (`AbortController`), and scoped `EngineEventBus`.
 */
export class EngineSession {
  public readonly id: string;
  public readonly cwd: string;
  public readonly createdAt: string;
  public readonly events: EngineEventBus;
  public readonly conversationSession?: SessionManager;
  public readonly checkpoints?: CheckpointManager;

  private state: EngineSessionState = 'created';
  private startedAt: string | null = null;
  private endedAt: string | null = null;
  private readonly abortController = new AbortController();
  private readonly externalSignal?: AbortSignal;
  private readonly onExternalAbort?: () => void;

  constructor(options: EngineSessionOptions) {
    this.id =
      options.id && options.id.trim().length > 0
        ? options.id.trim()
        : randomUUID();
    this.cwd = path.resolve(options.cwd);
    this.createdAt = new Date().toISOString();
    this.conversationSession = options.conversationSession;
    this.checkpoints = options.checkpoints;
    this.events = new EngineEventBus(this.id, options.eventBusOptions);

    this.events.emit('session:created', { cwd: this.cwd });

    if (options.externalSignal) {
      this.externalSignal = options.externalSignal;
      this.onExternalAbort = () => {
        this.cancel('Cancellazione richiesta dal segnale esterno.');
      };
      if (this.externalSignal.aborted) {
        this.cancel('Cancellazione richiesta dal segnale esterno.');
      } else {
        this.externalSignal.addEventListener('abort', this.onExternalAbort, {
          once: true,
        });
      }
    }
  }

  public get signal(): AbortSignal {
    return this.abortController.signal;
  }

  public getState(): EngineSessionState {
    return this.state;
  }

  public isDisposed(): boolean {
    return this.state === 'disposed';
  }

  public isTerminal(): boolean {
    return (
      this.state === 'cancelled' ||
      this.state === 'completed' ||
      this.state === 'failed' ||
      this.state === 'disposed'
    );
  }

  public getMetadata(): EngineSessionMetadata {
    return {
      id: this.id,
      cwd: this.cwd,
      state: this.state,
      createdAt: this.createdAt,
      startedAt: this.startedAt,
      endedAt: this.endedAt,
    };
  }

  public markIdle(reason?: string): void {
    this.transitionTo('idle', reason);
  }

  public start(taskLabel?: string): void {
    this.transitionTo('running', taskLabel);
    if (!this.startedAt) {
      this.startedAt = new Date().toISOString();
    }
    this.events.emit('session:started', { taskLabel });
  }

  public waitForApproval(reason?: string): void {
    this.transitionTo('waiting_approval', reason);
    this.events.emit('agent:waiting', {
      reason: reason ?? 'In attesa di approvazione utente.',
    });
  }

  public resumeFromApproval(): void {
    this.transitionTo('running', 'approval_resolved');
  }

  public pause(reason?: string): void {
    this.transitionTo('paused', reason);
    this.events.emit('session:paused', { reason });
  }

  public resume(reason?: string): void {
    this.transitionTo('running', reason ?? 'resumed');
    this.events.emit('session:resumed', { reason });
  }

  public complete(summary?: string): void {
    this.transitionTo('completed', summary);
    this.endedAt = new Date().toISOString();
    this.events.emit('session:completed', { summary });
  }

  public fail(error: string): void {
    const safeError = redactSecrets(error);
    this.transitionTo('failed', safeError);
    this.endedAt = new Date().toISOString();
    this.events.emit('session:failed', { error: safeError });
  }

  /**
   * Idempotent cancellation.
   * Returns `false` if the session is already completed, failed, or disposed.
   * Returns `true` if cancellation was initiated or was already in progress/completed.
   */
  public cancel(reason?: string): boolean {
    if (
      this.state === 'completed' ||
      this.state === 'failed' ||
      this.state === 'disposed'
    ) {
      return false;
    }
    if (this.state === 'cancelled' || this.state === 'cancelling') {
      return true;
    }

    if (ALLOWED_TRANSITIONS[this.state].has('cancelling')) {
      this.transitionTo('cancelling', reason);
    }
    if (!this.abortController.signal.aborted) {
      this.abortController.abort(reason);
    }
    this.transitionTo('cancelled', reason);
    this.endedAt = new Date().toISOString();
    this.events.emit('session:cancelled', { reason });
    return true;
  }

  /**
   * Idempotent disposal. Detaches external AbortSignal listeners, emits
   * `session:disposed`, and disposes the scoped EventBus.
   */
  public dispose(): void {
    if (this.state === 'disposed') {
      return;
    }

    const previousState = this.state;
    if (this.externalSignal && this.onExternalAbort) {
      this.externalSignal.removeEventListener('abort', this.onExternalAbort);
    }
    if (!this.abortController.signal.aborted && !this.isTerminal()) {
      this.abortController.abort('Session disposed.');
    }
    if (!this.endedAt) {
      this.endedAt = new Date().toISOString();
    }

    this.state = 'disposed';
    this.events.emit('engine:state_changed', {
      from: previousState,
      to: 'disposed',
      reason: 'dispose',
    });
    this.events.emit('session:disposed', { previousState });
    this.events.dispose();
  }

  private transitionTo(next: EngineSessionState, reason?: string): void {
    const allowed = ALLOWED_TRANSITIONS[this.state];
    if (!allowed.has(next)) {
      throw new InvalidSessionTransitionError(this.state, next);
    }
    const from = this.state;
    this.state = next;
    this.events.emit('engine:state_changed', { from, to: next, reason });
  }
}

import { redactSecrets } from '../core/secrets.js';
import type {
  AgentRole,
  ProviderId,
  ProviderSelection,
  ToolName,
} from '../core/types.js';

export type EngineSessionState =
  | 'created'
  | 'idle'
  | 'running'
  | 'waiting_approval'
  | 'paused'
  | 'cancelling'
  | 'cancelled'
  | 'completed'
  | 'failed'
  | 'disposed';

export type Unsubscribe = () => void;

export interface EngineEventPayloadMap {
  // Session lifecycle
  'session:created': { cwd: string };
  'session:started': { taskLabel?: string };
  'session:paused': { reason?: string };
  'session:resumed': { reason?: string };
  'session:cancelled': { reason?: string };
  'session:completed': { summary?: string };
  'session:failed': { error: string };
  'session:disposed': { previousState: EngineSessionState };

  // Agent lifecycle
  'agent:started': { role: AgentRole; providerSelection: ProviderSelection };
  'agent:thinking': { provider: ProviderId; role: AgentRole };
  'agent:waiting': { reason: string };
  'agent:completed': { provider: ProviderId | null; role: AgentRole; durationMs: number };
  'agent:failed': { error: string; role: AgentRole; durationMs: number };

  // Provider lifecycle
  'provider:detected': { providers: ReadonlyArray<{ id: ProviderId; status: 'connected' | 'missing' }> };
  'provider:selected': { selection: ProviderSelection };
  'provider:started': { provider: ProviderId };
  'provider:output': { provider: ProviderId; stream: 'stdout' | 'stderr'; text: string };
  'provider:completed': { provider: ProviderId; durationMs?: number };
  'provider:failed': { provider: ProviderId; error: string };
  'provider:timeout': { provider: ProviderId; durationMs?: number };
  'provider:failover': { from: ProviderId; to: ProviderId; reason: string };

  // Tool lifecycle
  'tool:requested': { tool: ToolName; target?: string };
  'tool:started': { tool: ToolName; target?: string };
  'tool:approval_required': { kind: string; summary: string };
  'tool:approved': { kind: string; summary: string };
  'tool:rejected': { kind: string; summary: string };
  'tool:completed': { tool: ToolName; target?: string; durationMs: number; ok: boolean };
  'tool:failed': { tool: ToolName; target?: string; durationMs: number; error: string };

  // File operations (relative paths only; never file contents or secrets)
  'file:created': { path: string; checkpointId: string | null };
  'file:modified': { path: string; checkpointId: string | null };
  'file:deleted': { path: string; checkpointId: string | null };
  'file:renamed': { from: string; to: string; checkpointId: string | null };
  'file:patch_applied': {
    operationsCount: number;
    appliedFiles: readonly string[];
    checkpointId: string | null;
  };

  // Checkpoint lifecycle
  'checkpoint:created': { checkpointId: string; fileCount: number };
  'checkpoint:restored': { checkpointId: string; restoredFiles: readonly string[] };
  'checkpoint:conflict': { checkpointId: string; conflicts: readonly string[] };
  'checkpoint:failed': { checkpointId: string; errors: readonly string[] };

  // Task execution
  'task:started': { taskId: string; label: string };
  'task:progress': { taskId: string; message: string; percent?: number };
  'task:completed': { taskId: string; durationMs: number };
  'task:failed': { taskId: string; error: string };

  // Analysis lifecycle (RepoAnalyzer)
  'analysis:started': { rootPath: string };
  'analysis:progress': {
    rootPath: string;
    scannedFiles: number;
    scannedDirectories: number;
    stage: string;
  };
  'analysis:completed': {
    rootPath: string;
    projectName: string;
    fileCount: number;
    partial: boolean;
    durationMs: number;
  };
  'analysis:failed': { rootPath: string; error: string };
  'analysis:cancelled': { rootPath: string; scannedFiles: number };
  'analysis:cache_hit': { rootPath: string; ageMs: number };
  'analysis:cache_invalidated': { rootPath: string; reason: string };

  // Plan lifecycle (TaskPlanner)
  'plan:started': { userRequest: string };
  'plan:created': { planId: string; taskCount: number; valid: boolean; riskCount: number };
  'plan:approved': { planId: string; revision: number };
  'plan:modified': { planId: string; revision: number; valid: boolean };
  'plan:rejected': { planId: string; reason?: string };
  'plan:invalid': { planId: string; errors: readonly string[] };

  // Verification lifecycle (VerificationEngine)
  'verification:started': { verificationId: string; checkCount: number };
  'verification:check_started': { verificationId: string; checkId: string; kind: string; command: string };
  'verification:check_completed': {
    verificationId: string;
    checkId: string;
    kind: string;
    status: string;
    exitCode: number | null;
    durationMs: number;
  };
  'verification:completed': {
    verificationId: string;
    overallStatus: string;
    passed: number;
    failed: number;
    unavailable: number;
    skipped: number;
    durationMs: number;
  };
  'verification:cancelled': { verificationId: string; reason?: string };

  // Workflow lifecycle
  'workflow:stage_changed': { stage: string; fixAttempt?: number };

  // Engine diagnostics
  'engine:state_changed': {
    from: EngineSessionState;
    to: EngineSessionState;
    reason?: string;
  };
  'engine:error': { source: string; message: string; eventType?: string };
  'engine:warning': { source: string; message: string };
}

export type EngineEventType = keyof EngineEventPayloadMap;

export interface EngineEvent<K extends EngineEventType = EngineEventType> {
  readonly type: K;
  readonly sessionId: string;
  readonly timestamp: string;
  readonly sequence: number;
  readonly payload: EngineEventPayloadMap[K];
}

export type EngineEventListener<K extends EngineEventType = EngineEventType> = (
  event: EngineEvent<K>,
) => void | Promise<void>;

export type AnyEngineEventListener = (event: EngineEvent) => void | Promise<void>;

export interface EngineEventBusOptions {
  /**
   * Optional diagnostic callback invoked when a listener throws synchronously
   * or returns a rejected Promise.
   */
  onListenerError?: (error: unknown, event: EngineEvent) => void;
}

/**
 * Typed, synchronous, UI-independent event bus scoped to a single EngineSession.
 *
 * Dispatch contract:
 * - `emit()` delivers events synchronously in monotonic `sequence` order.
 * - If a listener returns a Promise, `emit()` does NOT await it, but attaches
 *   a rejection handler so unhandled rejections never crash or stall the engine.
 * - Errors thrown by listeners are isolated and never prevent other listeners
 *   from receiving the event.
 * - Errors thrown while handling `engine:error` never re-emit `engine:error`
 *   (prevents infinite recursion loops).
 */
export class EngineEventBus {
  public readonly sessionId: string;
  private sequence = 0;
  private disposed = false;
  private readonly listeners = new Map<EngineEventType, Set<AnyEngineEventListener>>();
  private readonly wildcardListeners = new Set<AnyEngineEventListener>();
  private readonly onListenerError?: (error: unknown, event: EngineEvent) => void;

  constructor(sessionId: string, options?: EngineEventBusOptions) {
    if (!sessionId || sessionId.trim().length === 0) {
      throw new Error('EngineEventBus requires a non-empty sessionId.');
    }
    this.sessionId = sessionId;
    this.onListenerError = options?.onListenerError;
  }

  public isDisposed(): boolean {
    return this.disposed;
  }

  public on<K extends EngineEventType>(
    type: K,
    listener: EngineEventListener<K>,
  ): Unsubscribe {
    if (this.disposed) {
      return () => {};
    }
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set<AnyEngineEventListener>();
      this.listeners.set(type, set);
    }
    const wrapped = listener as AnyEngineEventListener;
    set.add(wrapped);

    let removed = false;
    return () => {
      if (removed) return;
      removed = true;
      set?.delete(wrapped);
      if (set && set.size === 0) {
        this.listeners.delete(type);
      }
    };
  }

  public once<K extends EngineEventType>(
    type: K,
    listener: EngineEventListener<K>,
  ): Unsubscribe {
    if (this.disposed) {
      return () => {};
    }
    let unsubscribe: Unsubscribe = () => {};
    const onceWrapper: EngineEventListener<K> = (event) => {
      unsubscribe();
      return listener(event);
    };
    unsubscribe = this.on(type, onceWrapper);
    return unsubscribe;
  }

  public off<K extends EngineEventType>(
    type: K,
    listener: EngineEventListener<K>,
  ): boolean {
    const set = this.listeners.get(type);
    if (!set) return false;
    const deleted = set.delete(listener as AnyEngineEventListener);
    if (set.size === 0) {
      this.listeners.delete(type);
    }
    return deleted;
  }

  public subscribe(listener: AnyEngineEventListener): Unsubscribe {
    if (this.disposed) {
      return () => {};
    }
    this.wildcardListeners.add(listener);
    let removed = false;
    return () => {
      if (removed) return;
      removed = true;
      this.wildcardListeners.delete(listener);
    };
  }

  public listenerCount(type?: EngineEventType): number {
    if (type) {
      return this.listeners.get(type)?.size ?? 0;
    }
    let total = this.wildcardListeners.size;
    for (const set of this.listeners.values()) {
      total += set.size;
    }
    return total;
  }

  public removeAllListeners(type?: EngineEventType): void {
    if (type) {
      this.listeners.delete(type);
      return;
    }
    this.listeners.clear();
    this.wildcardListeners.clear();
  }

  public emit<K extends EngineEventType>(
    type: K,
    payload: EngineEventPayloadMap[K],
  ): EngineEvent<K> | null {
    if (this.disposed) {
      return null;
    }

    this.sequence += 1;
    const event: EngineEvent<K> = {
      type,
      sessionId: this.sessionId,
      timestamp: new Date().toISOString(),
      sequence: this.sequence,
      payload,
    };

    const typedSet = this.listeners.get(type);
    const typedSnapshot = typedSet ? Array.from(typedSet) : [];
    const wildcardSnapshot =
      this.wildcardListeners.size > 0 ? Array.from(this.wildcardListeners) : [];

    for (const listener of typedSnapshot) {
      this.invokeSafely(listener, event);
    }
    for (const listener of wildcardSnapshot) {
      this.invokeSafely(listener, event);
    }

    return event;
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.removeAllListeners();
  }

  private invokeSafely(
    listener: AnyEngineEventListener,
    event: EngineEvent,
  ): void {
    try {
      const maybePromise = listener(event);
      if (
        maybePromise &&
        typeof (maybePromise as PromiseLike<void>).then === 'function'
      ) {
        Promise.resolve(maybePromise).catch((err: unknown) => {
          this.handleListenerFailure(err, event);
        });
      }
    } catch (err: unknown) {
      this.handleListenerFailure(err, event);
    }
  }

  private handleListenerFailure(error: unknown, event: EngineEvent): void {
    if (this.onListenerError) {
      try {
        this.onListenerError(error, event);
      } catch {
        // Never allow diagnostic handler errors to propagate or recurse.
      }
    }

    // Prevent infinite recursion when a listener for `engine:error` fails.
    if (event.type === 'engine:error' || this.disposed) {
      return;
    }

    const rawMessage = error instanceof Error ? error.message : String(error);
    this.emit('engine:error', {
      source: 'event_bus_listener',
      eventType: event.type,
      message: redactSecrets(rawMessage),
    });
  }
}

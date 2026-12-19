/**
 * Cooperative cancellation cleanup coordinator for long-running operations (#588).
 *
 * Provides:
 *  - `CancellationScope`: composes manual cancellation, an optional parent
 *    `AbortSignal`, and an optional deadline timer with a LIFO cleanup stack.
 *    Guarantees at-most-once execution of every registered cleanup hook even
 *    under concurrent `cancel()` / `dispose()` races, with per-hook timeout
 *    isolation and redacted error reporting.
 *  - `OperationCancellationRegistry`: bounded `Map`-backed registry tracking
 *    in-flight long operations (`O(1)` register/lookup/unregister), enforcing
 *    role/owner authorization on cancellation, idempotent repeat cancel, and
 *    graceful `cancelAll()` shutdown.
 *
 * Complexity:
 *  - Scope register/abort check: O(1) time, O(1) per hook space.
 *  - LIFO cleanup drain: O(C) time & space for C registered cleanup hooks.
 *  - Registry operations: O(1) amortized; memory strictly bounded by
 *    `maxActive` + `maxHistory`.
 */
import { randomUUID } from 'node:crypto';
import { redactSecrets } from '../domain/partial-failures';

export const AUTHORIZED_CANCEL_ROLES = new Set(['OWNER', 'ADMIN', 'MAINTAINER', 'OPERATOR']);

export interface CancellationActor {
  id: string;
  role: string;
}

export class OperationCancelledError extends Error {
  readonly code = 'OPERATION_CANCELLED';
  readonly httpStatus = 499;

  constructor(
    public readonly operationId: string,
    public readonly reason: string
  ) {
    super(`Operation ${operationId} cancelled: ${reason}`);
    this.name = 'OperationCancelledError';
  }
}

export class CancellationAuthorizationError extends Error {
  readonly code = 'CANCELLATION_FORBIDDEN';
  readonly httpStatus = 403;

  constructor(message = 'Actor is not authorized to cancel this operation') {
    super(message);
    this.name = 'CancellationAuthorizationError';
  }
}

export class OperationNotFoundError extends Error {
  readonly code = 'OPERATION_NOT_FOUND';
  readonly httpStatus = 404;

  constructor(operationId: string) {
    super(`Operation "${operationId}" was not found`);
    this.name = 'OperationNotFoundError';
  }
}

export class OperationCapacityError extends Error {
  readonly code = 'OPERATION_REGISTRY_FULL';
  readonly httpStatus = 503;

  constructor(maxActive: number) {
    super(`Active operation registry reached capacity (${maxActive}); retry later`);
    this.name = 'OperationCapacityError';
  }
}

export type CleanupFn = () => Promise<void> | void;

interface CleanupEntry {
  name: string;
  fn: CleanupFn;
}

export interface CleanupHookError {
  name: string;
  error: string;
  timedOut: boolean;
}

export interface CleanupReport {
  operationId: string;
  kind: string;
  cancelled: boolean;
  reason: string | null;
  executed: number;
  succeeded: number;
  failed: number;
  timedOut: number;
  durationMs: number;
  errors: CleanupHookError[];
}

export interface CancellationScopeOptions {
  operationId?: string;
  kind?: string;
  ownerId?: string;
  /** Optional parent AbortSignal to propagate cancellation from HTTP/caller. */
  signal?: AbortSignal;
  /** Optional overall operation deadline in ms. */
  timeoutMs?: number;
  /** Per-cleanup hook timeout in ms (default 5000). Prevents wedged cleanups. */
  cleanupTimeoutMs?: number;
  now?: () => Date;
}

const DEFAULT_CLEANUP_TIMEOUT_MS = 5_000;

function extractReason(value: unknown, fallback: string): string {
  if (typeof value === 'string' && value.trim().length > 0) return value.trim();
  if (value instanceof Error && value.message.trim().length > 0) return value.message.trim();
  return fallback;
}

async function runWithTimeout(fn: CleanupFn, timeoutMs: number): Promise<void> {
  if (timeoutMs <= 0 || !Number.isFinite(timeoutMs)) {
    await fn();
    return;
  }
  let timer: NodeJS.Timeout | null = null;
  try {
    await Promise.race([
      Promise.resolve().then(fn),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          const err = new Error(`Cleanup hook timed out after ${timeoutMs}ms`);
          (err as Error & { timedOut?: boolean }).timedOut = true;
          reject(err);
        }, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Per-operation cooperative cancellation + deterministic LIFO cleanup scope.
 */
export class CancellationScope {
  readonly operationId: string;
  readonly kind: string;
  readonly ownerId: string | null;
  readonly startedAt: string;

  private readonly controller = new AbortController();
  private readonly cleanups: CleanupEntry[] = [];
  private readonly cleanupTimeoutMs: number;
  private readonly now: () => Date;
  private readonly parentSignal?: AbortSignal;
  private readonly onParentAbort?: () => void;
  private deadlineTimer: NodeJS.Timeout | null = null;

  private cancelled = false;
  private cancelReason: string | null = null;
  private drainPromise: Promise<CleanupReport> | null = null;
  private lastReport: CleanupReport | null = null;
  private disposed = false;

  constructor(options: CancellationScopeOptions = {}) {
    this.operationId = options.operationId ?? randomUUID();
    this.kind = options.kind ?? 'long_operation';
    this.ownerId = options.ownerId ?? null;
    this.cleanupTimeoutMs = options.cleanupTimeoutMs ?? DEFAULT_CLEANUP_TIMEOUT_MS;
    this.now = options.now ?? (() => new Date());
    this.startedAt = this.now().toISOString();

    if (options.signal) {
      this.parentSignal = options.signal;
      if (options.signal.aborted) {
        this.markAborted(extractReason(options.signal.reason, 'Parent signal aborted'));
      } else {
        this.onParentAbort = () => {
          this.markAborted(extractReason(options.signal?.reason, 'Parent signal aborted'));
        };
        options.signal.addEventListener('abort', this.onParentAbort, { once: true });
      }
    }

    if (options.timeoutMs !== undefined && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0) {
      this.deadlineTimer = setTimeout(() => {
        this.markAborted(`Operation exceeded deadline of ${options.timeoutMs}ms`);
      }, options.timeoutMs);
      this.deadlineTimer.unref?.();
    }
  }

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  get isCancelled(): boolean {
    return this.cancelled || this.controller.signal.aborted;
  }

  get reason(): string | null {
    return this.cancelReason;
  }

  /** Cooperative checkpoint for loops/async boundaries. O(1). */
  throwIfCancelled(): void {
    if (this.isCancelled) {
      throw new OperationCancelledError(this.operationId, this.cancelReason ?? 'Operation cancelled');
    }
  }

  /**
   * Registers a resource cleanup callback to run in strict LIFO order. O(1).
   * If registered after cleanup has already finished, executes immediately so
   * late-acquired resources are never leaked.
   */
  onCleanup(fnOrName: CleanupFn | string, maybeFn?: CleanupFn): void {
    const entry: CleanupEntry =
      typeof fnOrName === 'string'
        ? { name: fnOrName, fn: maybeFn! }
        : { name: `cleanup-${this.cleanups.length + 1}`, fn: fnOrName };
    if (typeof entry.fn !== 'function') {
      throw new TypeError('Cleanup handler must be a function');
    }
    if (this.disposed) {
      void runWithTimeout(entry.fn, this.cleanupTimeoutMs).catch(() => undefined);
      return;
    }
    this.cleanups.push(entry);
  }

  /**
   * Requests cooperative cancellation and drains LIFO cleanups at most once.
   * Safe to invoke concurrently or repeatedly.
   */
  async cancel(reason = 'Cancelled by operator'): Promise<CleanupReport> {
    this.markAborted(reason);
    return this.drainCleanups();
  }

  /**
   * Finalizes the scope on normal completion or error. Detaches parent abort
   * listeners and deadline timers and drains any remaining LIFO cleanups once.
   */
  async dispose(): Promise<CleanupReport> {
    return this.drainCleanups();
  }

  private markAborted(reason: string): void {
    if (!this.cancelled) {
      this.cancelled = true;
      this.cancelReason = reason;
    }
    if (!this.controller.signal.aborted) {
      this.controller.abort(new OperationCancelledError(this.operationId, this.cancelReason ?? reason));
    }
  }

  private detachTriggers(): void {
    if (this.deadlineTimer) {
      clearTimeout(this.deadlineTimer);
      this.deadlineTimer = null;
    }
    if (this.parentSignal && this.onParentAbort) {
      this.parentSignal.removeEventListener('abort', this.onParentAbort);
    }
  }

  private drainCleanups(): Promise<CleanupReport> {
    if (this.drainPromise) return this.drainPromise;

    this.drainPromise = (async () => {
      this.detachTriggers();
      const startMs = this.now().getTime();
      let executed = 0;
      let succeeded = 0;
      let failed = 0;
      let timedOut = 0;
      const errors: CleanupHookError[] = [];

      // Strict LIFO drain: pop() also guarantees each hook executes at most once
      // even if new hooks are pushed while an earlier async hook is running.
      while (this.cleanups.length > 0) {
        const entry = this.cleanups.pop()!;
        executed += 1;
        try {
          await runWithTimeout(entry.fn, this.cleanupTimeoutMs);
          succeeded += 1;
        } catch (err) {
          failed += 1;
          const isTimeout = Boolean((err as Error & { timedOut?: boolean })?.timedOut);
          if (isTimeout) timedOut += 1;
          const rawMsg = err instanceof Error ? err.message : String(err);
          errors.push({
            name: entry.name,
            error: redactSecrets(rawMsg).slice(0, 300),
            timedOut: isTimeout,
          });
        }
      }

      this.disposed = true;
      const durationMs = Math.max(0, this.now().getTime() - startMs);
      const report: CleanupReport = {
        operationId: this.operationId,
        kind: this.kind,
        cancelled: this.isCancelled,
        reason: this.cancelReason,
        executed,
        succeeded,
        failed,
        timedOut,
        durationMs,
        errors,
      };
      this.lastReport = report;
      return report;
    })();

    return this.drainPromise;
  }

  getReport(): CleanupReport | null {
    return this.lastReport;
  }
}

export interface ActiveOperationSummary {
  operationId: string;
  kind: string;
  ownerId: string | null;
  startedAt: string;
  cancelled: boolean;
}

export interface OperationRegistryOptions {
  maxActive?: number;
  maxHistory?: number;
  defaultCleanupTimeoutMs?: number;
  now?: () => Date;
}

/**
 * Bounded registry of active long-running operations with authorized
 * cooperative cancellation and deterministic shutdown cleanup.
 */
export class OperationCancellationRegistry {
  private readonly active = new Map<string, CancellationScope>();
  private readonly history = new Map<string, CleanupReport>();
  private readonly maxActive: number;
  private readonly maxHistory: number;
  private readonly defaultCleanupTimeoutMs: number;
  private readonly now: () => Date;

  constructor(options: OperationRegistryOptions = {}) {
    this.maxActive = options.maxActive ?? 1_000;
    this.maxHistory = options.maxHistory ?? 500;
    this.defaultCleanupTimeoutMs = options.defaultCleanupTimeoutMs ?? DEFAULT_CLEANUP_TIMEOUT_MS;
    this.now = options.now ?? (() => new Date());
  }

  /** O(1). Fails closed with OperationCapacityError when maxActive is reached. */
  register(options: CancellationScopeOptions = {}): CancellationScope {
    if (this.active.size >= this.maxActive) {
      throw new OperationCapacityError(this.maxActive);
    }
    const scope = new CancellationScope({
      cleanupTimeoutMs: this.defaultCleanupTimeoutMs,
      now: this.now,
      ...options,
    });
    this.active.set(scope.operationId, scope);
    return scope;
  }

  /**
   * Executes a long-running operation within a tracked `CancellationScope`.
   * Always runs LIFO cleanup in `finally` and releases the active registry slot.
   */
  async run<T>(
    options: CancellationScopeOptions,
    fn: (scope: CancellationScope) => Promise<T>
  ): Promise<{ result: T; cleanup: CleanupReport }> {
    const scope = this.register(options);
    try {
      scope.throwIfCancelled();
      const result = await fn(scope);
      const cleanup = await scope.dispose();
      this.archive(cleanup);
      return { result, cleanup };
    } catch (err) {
      const cleanup = await scope.dispose();
      this.archive(cleanup);
      throw err;
    } finally {
      this.active.delete(scope.operationId);
    }
  }

  /**
   * Cancels a tracked operation after verifying role or owner authorization.
   * Idempotent for operations whose cancellation report is already archived.
   */
  async cancel(
    operationId: string,
    actor: CancellationActor | undefined,
    reason = 'Cancelled by operator'
  ): Promise<CleanupReport> {
    const scope = this.active.get(operationId);
    if (!scope) {
      const archived = this.history.get(operationId);
      if (archived) {
        this.assertAuthorized(actor, null);
        return archived;
      }
      this.assertAuthorized(actor, null);
      throw new OperationNotFoundError(operationId);
    }

    this.assertAuthorized(actor, scope.ownerId);
    const report = await scope.cancel(reason);
    this.archive(report);
    this.active.delete(operationId);
    return report;
  }

  /**
   * Gracefully cancels every active operation concurrently and awaits LIFO
   * cleanup completion. O(A + C_total) time.
   */
  async cancelAll(actor: CancellationActor | undefined, reason = 'Service shutdown'): Promise<CleanupReport[]> {
    this.assertAuthorized(actor, null);
    const scopes = [...this.active.values()];
    const reports = await Promise.all(
      scopes.map(async (scope) => {
        const report = await scope.cancel(reason);
        this.archive(report);
        this.active.delete(scope.operationId);
        return report;
      })
    );
    return reports;
  }

  activeCount(): number {
    return this.active.size;
  }

  listActive(): ActiveOperationSummary[] {
    return [...this.active.values()].map((s) => ({
      operationId: s.operationId,
      kind: s.kind,
      ownerId: s.ownerId,
      startedAt: s.startedAt,
      cancelled: s.isCancelled,
    }));
  }

  getReport(operationId: string): CleanupReport | null {
    return this.history.get(operationId) ?? this.active.get(operationId)?.getReport() ?? null;
  }

  private assertAuthorized(actor: CancellationActor | undefined, ownerId: string | null): void {
    if (!actor || !actor.id?.trim()) {
      throw new CancellationAuthorizationError('Authentication is required to cancel operations');
    }
    const role = String(actor.role ?? '').toUpperCase();
    if (AUTHORIZED_CANCEL_ROLES.has(role)) return;
    if (ownerId && actor.id === ownerId) return;
    throw new CancellationAuthorizationError(`Role "${actor.role}" is not permitted to cancel this operation`);
  }

  private archive(report: CleanupReport): void {
    this.history.set(report.operationId, report);
    if (this.history.size > this.maxHistory) {
      const oldestKey = this.history.keys().next().value;
      if (oldestKey !== undefined) this.history.delete(oldestKey);
    }
  }
}

export const defaultOperationRegistry = new OperationCancellationRegistry();

import { v4 as uuidv4 } from 'uuid';
import {
  generateCorrelationId,
  getCorrelationId,
  runWithCorrelationContext,
} from '../observability/correlation';
import {
  DEFAULT_RETRY_POLICY,
  EnqueueOptions,
  Job,
  JobError,
  JobStore,
  NonRetryableJobError,
  JobCancelledError,
  RetryPolicy,
  computeBackoffMs,
} from './job-types';
import type { BackpressureController, BackpressureState } from './backpressure';
import {
  WorkerConcurrencyGovernor,
  type ConcurrencyLimitPatch,
  type WorkerConcurrencyConfig,
  type WorkerConcurrencyMetrics,
  type WorkerControlActor,
} from './bounded-concurrency';
import { CancellationScope, type CleanupReport } from '../ops/cancellation-cleanup';

export interface JobContext {
  job: Job;
  /** 1-based attempt number for this run. */
  attempt: number;
  /** Stable across retries; use it to make side effects idempotent. */
  idempotencyKey: string;
  /** Cooperative cancellation signal for long-running jobs. */
  signal: AbortSignal;
  /** Register a cleanup handler invoked when the job completes, fails, or is cancelled. */
  onCleanup: (cleanupFn: () => Promise<void> | void) => void;
}

export type JobHandler = (payload: Job['payload'], ctx: JobContext) => Promise<unknown>;

export class JobQueue {
  constructor(
    private readonly store: JobStore,
    private readonly defaults: RetryPolicy = DEFAULT_RETRY_POLICY,
    private readonly now: () => Date = () => new Date()
  ) { }

  async enqueue(type: string, data: Record<string, unknown> = {}, options: EnqueueOptions = {}) {
    const now = this.now();
    const job: Job = {
      id: uuidv4(),
      type,
      payload: { version: options.payloadVersion ?? 1, data },
      status: 'queued',
      attempts: 0,
      retryPolicy: { ...this.defaults, ...options.retryPolicy },
      runAt: (options.runAt ?? now).toISOString(),
      lockedUntil: null,
      lockedBy: null,
      idempotencyKey: options.idempotencyKey ?? null,
      correlationId: options.correlationId ?? getCorrelationId() ?? null,
      errors: [],
      result: null,
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
      completedAt: null,
      cancelledAt: null,
      cancellationReason: null,
    };
    return this.store.enqueue(job);
  }
}

export interface JobWorkerOptions {
  store: JobStore;
  workerId?: string;
  /** How long a claimed job is held before another worker may reclaim it. */
  leaseMs?: number;
  pollIntervalMs?: number;
  now?: () => Date;
  log?: (message: string, meta?: Record<string, unknown>) => void;
  /**
   * Job types for which this returns false are not claimed and stay queued
   * without consuming an attempt (public-status pause/maintenance, #254).
   */
  gate?: (type: string) => boolean;
  /** Maximum simultaneous in-flight jobs on this worker (default 1, #459). */
  maxConcurrency?: number;
  /** Optional bounded concurrency configuration (#459). */
  concurrency?: Partial<WorkerConcurrencyConfig>;
  /** Optional queue backpressure controller for cost release & throttling (#459). */
  backpressure?: BackpressureController;
  /** Optional pre-built concurrency governor (#459). */
  governor?: WorkerConcurrencyGovernor;
  /** Per-cleanup hook timeout in ms (default 5000, #588). */
  cleanupTimeoutMs?: number;
}

export class JobWorker {
  private readonly store: JobStore;
  private readonly handlers = new Map<string, JobHandler>();
  private readonly workerId: string;
  private readonly leaseMs: number;
  private readonly pollIntervalMs: number;
  private readonly cleanupTimeoutMs: number;
  private readonly now: () => Date;
  private readonly log: (message: string, meta?: Record<string, unknown>) => void;
  private readonly gate: (type: string) => boolean;
  private readonly backpressure?: BackpressureController;
  private readonly governor: WorkerConcurrencyGovernor;
  private readonly activeExecutions = new Map<string, CancellationScope>();
  private timer: NodeJS.Timeout | null = null;
  private ticking = false;

  constructor(options: JobWorkerOptions) {
    this.store = options.store;
    this.workerId = options.workerId ?? `worker-${uuidv4()}`;
    this.leaseMs = options.leaseMs ?? 60_000;
    this.pollIntervalMs = options.pollIntervalMs ?? 1_000;
    this.cleanupTimeoutMs = options.cleanupTimeoutMs ?? 5_000;
    this.now = options.now ?? (() => new Date());
    this.log = options.log ?? ((message, meta) => console.log(`[jobs] ${message}`, meta ?? ''));
    this.gate = options.gate ?? (() => true);
    this.backpressure = options.backpressure;
    this.governor =
      options.governor ??
      new WorkerConcurrencyGovernor(
        {
          ...(options.concurrency ?? {}),
          ...(options.maxConcurrency !== undefined ? { maxConcurrency: options.maxConcurrency } : {}),
        },
        options.backpressure
      );
  }

  getConcurrencyMetrics(): WorkerConcurrencyMetrics {
    return this.governor.getMetrics();
  }

  updateConcurrencyLimits(
    patch: ConcurrencyLimitPatch,
    actor: WorkerControlActor | undefined
  ): WorkerConcurrencyMetrics {
    const metrics = this.governor.updateLimits(patch, actor);
    this.log('worker concurrency limits updated', {
      actorId: actor?.actorId,
      role: actor?.role,
      maxConcurrency: metrics.maxConcurrency,
      maxInFlightCost: metrics.maxInFlightCost,
    });
    return metrics;
  }

  register(type: string, handler: JobHandler): this {
    this.handlers.set(type, handler);
    return this;
  }

  private logCleanupErrors(report: CleanupReport): void {
    for (const err of report.errors) {
      this.log('job cleanup failed', {
        jobId: report.operationId,
        hook: err.name,
        timedOut: err.timedOut,
        error: err.error,
      });
    }
  }

  /**
   * Request cooperative cancellation of a running or queued job.
   * If running locally, signals the CancellationScope and drains registered
   * LIFO cleanups at most once with timeout isolation (#588).
   */
  async cancelRunningJob(id: string, reason = 'Cancelled by administrator'): Promise<Job | null> {
    const scope = this.activeExecutions.get(id);
    if (scope) {
      const report = await scope.cancel(reason);
      this.logCleanupErrors(report);
      this.activeExecutions.delete(id);
    }
    return this.store.cancel(id, reason, this.now());
  }

  private async currentQueueBackpressureState(): Promise<BackpressureState | undefined> {
    if (!this.backpressure) return undefined;
    const counts = await this.store.counts();
    return this.backpressure.updateState((counts.queued ?? 0) + (counts.running ?? 0));
  }

  private async executeClaimedJob(claimed: Job, releaseSlot: () => void): Promise<Job> {
    const handler = this.handlers.get(claimed.type)!;
    const scope = new CancellationScope({
      operationId: claimed.id,
      kind: `job:${claimed.type}`,
      cleanupTimeoutMs: this.cleanupTimeoutMs,
      now: this.now,
    });
    this.activeExecutions.set(claimed.id, scope);

    const jobCorrelationId = claimed.correlationId ?? generateCorrelationId('job');
    return runWithCorrelationContext(
      {
        correlationId: jobCorrelationId,
        source: 'job',
        jobId: claimed.id,
        attempt: claimed.attempts,
      },
      async () => {
        try {
          const result = await handler(claimed.payload, {
            job: claimed,
            attempt: claimed.attempts,
            idempotencyKey: claimed.idempotencyKey ?? claimed.id,
            signal: scope.signal,
            onCleanup: (cleanupFn) => scope.onCleanup(cleanupFn),
          });

          if (scope.isCancelled) {
            const report = await scope.dispose();
            this.logCleanupErrors(report);
            const reason = scope.reason ?? 'Job cancelled during execution';
            const cancelled = await this.store.cancel(claimed.id, reason, this.now());
            this.log('job cancelled cooperatively during execution', {
              jobId: claimed.id,
              correlationId: jobCorrelationId,
            });
            return cancelled ?? claimed;
          }

          const report = await scope.dispose();
          this.logCleanupErrors(report);
          const done = await this.store.markSucceeded(claimed.id, this.workerId, result, this.now());
          if (!done) {
            this.log('lease lost or job cancelled before completion; result discarded', {
              jobId: claimed.id,
              correlationId: jobCorrelationId,
            });
          }
          return done ?? claimed;
        } catch (err) {
          const report = await scope.dispose();
          this.logCleanupErrors(report);
          if (err instanceof JobCancelledError || scope.isCancelled) {
            const reason = scope.reason ?? (err instanceof Error ? err.message : 'Job cancelled during execution');
            const cancelled = await this.store.cancel(claimed.id, reason, this.now());
            this.log('job cancelled during execution', {
              jobId: claimed.id,
              reason,
              correlationId: jobCorrelationId,
            });
            return cancelled ?? claimed;
          }
          return this.handleFailure(claimed, err);
        } finally {
          this.activeExecutions.delete(claimed.id);
          releaseSlot();
        }
      }
    );
  }

  /** Claims and runs at most one job. Returns the processed job, or null when idle or saturated. */
  async runOnce(): Promise<Job | null> {
    const gatedTypes = [...this.handlers.keys()].filter((type) => this.gate(type));
    if (gatedTypes.length === 0) return null;

    const queueState = await this.currentQueueBackpressureState();
    const eligibleTypes = this.governor.filterEligibleTypes(gatedTypes, queueState);
    if (eligibleTypes.length === 0) return null;

    const claimed = await this.store.claimNext(this.workerId, this.now(), this.leaseMs, eligibleTypes);
    if (!claimed) return null;

    const releaseSlot = this.governor.acquire(claimed.type);
    return this.executeClaimedJob(claimed, releaseSlot);
  }

  /**
   * Drains up to `maxJobs` due jobs with bounded worker concurrency (`O(C)` active
   * promises where `C = maxConcurrency`) and backpressure coordination (#459).
   */
  async drain(maxJobs = 1_000): Promise<number> {
    if (this.governor.limit <= 1) {
      let processed = 0;
      while (processed < maxJobs && (await this.runOnce())) processed += 1;
      return processed;
    }

    const inFlight = new Set<Promise<void>>();
    let processed = 0;

    while (processed < maxJobs) {
      const gatedTypes = [...this.handlers.keys()].filter((type) => this.gate(type));
      if (gatedTypes.length === 0) break;

      const queueState = await this.currentQueueBackpressureState();
      const eligibleTypes = this.governor.filterEligibleTypes(gatedTypes, queueState);

      if (eligibleTypes.length === 0) {
        if (inFlight.size === 0) break;
        await Promise.race(inFlight);
        continue;
      }

      const claimed = await this.store.claimNext(this.workerId, this.now(), this.leaseMs, eligibleTypes);
      if (!claimed) {
        if (inFlight.size === 0) break;
        // If some registered types were gated by per-type/cost caps, wait for a
        // slot to free up before checking again; if all types were eligible and
        // none were due, drain remaining in-flight work and exit.
        if (eligibleTypes.length < gatedTypes.length) {
          await Promise.race(inFlight);
          continue;
        }
        break;
      }

      const releaseSlot = this.governor.acquire(claimed.type);
      processed += 1;

      const task = this.executeClaimedJob(claimed, releaseSlot)
        .then(() => undefined)
        .finally(() => {
          inFlight.delete(task);
        });
      inFlight.add(task);

      if (this.governor.availableSlots === 0) {
        await Promise.race(inFlight);
      }
    }

    if (inFlight.size > 0) {
      await Promise.all(inFlight);
    }
    return processed;
  }

  start(): void {
    if (this.timer) return;
    const scheduleNext = () => {
      const delay = this.governor.computePollDelayMs(this.pollIntervalMs);
      this.timer = setTimeout(() => {
        if (!this.timer) return;
        if (this.ticking) {
          scheduleNext();
          return;
        }
        this.ticking = true;
        this.drain()
          .catch((err) => this.log('worker tick failed', { error: err instanceof Error ? err.message : String(err) }))
          .finally(() => {
            this.ticking = false;
            if (this.timer) scheduleNext();
          });
      }, delay);
      this.timer.unref?.();
    };
    scheduleNext();
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    for (const [id, scope] of this.activeExecutions.entries()) {
      void scope.cancel('Worker stopped').then((report) => this.logCleanupErrors(report));
      this.activeExecutions.delete(id);
    }
  }

  /**
   * Stops polling, cooperatively cancels every in-flight job, and awaits
   * deterministic LIFO cleanup completion before returning (#588).
   */
  async stopGracefully(reason = 'Worker stopped gracefully'): Promise<CleanupReport[]> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const active = [...this.activeExecutions.entries()];
    this.activeExecutions.clear();
    const reports = await Promise.all(
      active.map(async ([id, scope]) => {
        const report = await scope.cancel(reason);
        this.logCleanupErrors(report);
        await this.store.cancel(id, reason, this.now());
        return report;
      })
    );
    return reports;
  }

  private async handleFailure(job: Job, err: unknown): Promise<Job> {
    const error = err instanceof Error ? err : new Error(String(err));
    const record: JobError = {
      attempt: job.attempts,
      at: this.now().toISOString(),
      message: error.message,
      stack: error.stack,
    };
    const exhausted = job.attempts >= job.retryPolicy.maxAttempts;
    const retryable = !(error instanceof NonRetryableJobError) && !exhausted;
    const retryAt = retryable ? new Date(this.now().getTime() + computeBackoffMs(job.retryPolicy, job.attempts)) : null;

    const updated = await this.store.markFailed(job.id, this.workerId, record, retryAt, this.now());
    this.log(retryAt ? 'job failed, will retry' : 'job dead-lettered', {
      jobId: job.id,
      type: job.type,
      attempt: job.attempts,
      correlationId: job.correlationId ?? getCorrelationId() ?? null,
      error: error.message,
    });
    return updated ?? job;
  }
}

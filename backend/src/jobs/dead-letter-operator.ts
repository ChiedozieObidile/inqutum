/**
 * Dead-letter inspection and retry tooling (Issue #519).
 *
 * Dead jobs are jobs whose retry budget is exhausted (status `dead`) or that
 * were killed by a `NonRetryableJobError`. They stay in the store indefinitely
 * with their full error history so a maintainer can decide whether and how to
 * retry them.
 *
 * This module provides two safe, authorized, auditable operations:
 *
 *  - `inspect` — read-only listing with optional type/cursor filters. Never
 *    changes state.
 *  - `inspectOne` — read-only fetch of one dead (or any) job by id. Returns
 *    null when not found.
 *  - `retry` — requeues a list of dead jobs with a fresh attempt budget.
 *    Authorization is enforced before anything is touched. Each job is checked
 *    again at the moment it is requeued, so a concurrent change is reported as
 *    skipped rather than producing a double-enqueue.
 *  - `retryAll` — convenience wrapper that pages through all dead jobs of an
 *    optional type and retries them in bounded batches. Reports every outcome.
 *
 * Authorization
 *  - `canRetry(actorId)` is the only gate on write operations. The caller
 *    provides it; there is no default-allow.
 *  - `canInspect(actorId)` is the gate on read operations. If not provided it
 *    defaults to the same function as `canRetry` so read + write are granted
 *    together, but callers can restrict them independently (read-only role).
 *
 * Dry-run
 *  - `retry({ dryRun: true })` and `retryAll({ dryRun: true })` report what
 *    would be requeued without changing anything. Dry-run still enforces
 *    authorization (a viewer cannot see whether an actor would succeed).
 *
 * Rollback / recovery
 *  - There is no one-step undo for a requeue. The requeued job runs with its
 *    original payload; if it fails again it returns to `dead`. To prevent
 *    further processing after a bad requeue, cancel the job via
 *    `store.cancel(id, reason, now)` before the worker claims it.
 *  - A dry-run before a live retry is the recommended pre-check.
 *
 * Edge cases
 *  - A job that changes from `dead` to any other status between `inspect` and
 *    `retry` (e.g. another operator acted first) is reported in `skipped` with
 *    `reason: 'changed concurrently'`. No error is thrown.
 *  - Duplicate ids in a retry call are deduplicated before processing.
 *  - An empty id list throws synchronously to surface the caller mistake
 *    before any I/O.
 *  - `retryAll` with zero dead jobs returns a completed result with empty
 *    arrays. It does not throw.
 */

import type { Job, JobStore } from './job-types';

/** Hard upper bound on a single `retry` call to keep it time-bounded. */
export const MAX_DEAD_LETTER_RETRY_BATCH = 100;

/** Hard upper bound on the internal page size used by `retryAll`. */
const RETRY_ALL_PAGE_SIZE = 100;

// ── Error classes ────────────────────────────────────────────────────────────

export class DeadLetterForbiddenError extends Error {
  readonly code = 'DEAD_LETTER_FORBIDDEN' as const;
  readonly httpStatus = 403;

  constructor(actorId: string, action: 'inspect' | 'retry' = 'retry') {
    super(`Actor ${actorId} is not permitted to ${action} dead-letter jobs`);
    this.name = 'DeadLetterForbiddenError';
  }
}

export class DeadLetterBatchSizeError extends Error {
  readonly code = 'DEAD_LETTER_BATCH_TOO_LARGE' as const;
  readonly httpStatus = 400;

  constructor(given: number) {
    super(
      `Refusing to retry ${given} jobs in one call; maximum is ${MAX_DEAD_LETTER_RETRY_BATCH}`
    );
    this.name = 'DeadLetterBatchSizeError';
  }
}

export class DeadLetterEmptyBatchError extends Error {
  readonly code = 'DEAD_LETTER_EMPTY_BATCH' as const;
  readonly httpStatus = 400;

  constructor() {
    super('No job ids given');
    this.name = 'DeadLetterEmptyBatchError';
  }
}

// ── Option and result types ──────────────────────────────────────────────────

export interface DeadLetterOperatorOptions {
  store: JobStore;
  /**
   * Decides whether an actor may requeue dead jobs. Required; there is no
   * default-allow so an unconfigured operator fails closed.
   */
  canRetry: (actorId: string) => boolean;
  /**
   * Decides whether an actor may read dead-letter jobs. Defaults to
   * `canRetry` when not provided, giving the same actor read + write access.
   * Pass a less restrictive function to allow a read-only role.
   */
  canInspect?: (actorId: string) => boolean;
  now?: () => Date;
}

export interface DeadLetterInspectOptions {
  /** Filter by job type. */
  type?: string;
  /** Maximum number of jobs to return (clamped to 1-200). */
  limit?: number;
  /** Zero-based offset for pagination. */
  offset?: number;
  /** Actor id — required when `canInspect` is set. */
  actorId?: string;
}

export interface DeadLetterRetryOptions {
  actorId: string;
  /**
   * When true: validate, authorize and report what would be requeued without
   * actually changing any job status.
   */
  dryRun?: boolean;
}

export interface DeadLetterRetryAllOptions {
  actorId: string;
  /** Filter to only dead jobs of this type. */
  type?: string;
  /** When true: dry-run all pages without changing state. */
  dryRun?: boolean;
  /**
   * Maximum total jobs to process across all pages. Protects against
   * accidentally requeuing an unbounded queue of dead jobs.
   */
  maxTotal?: number;
}

export interface SkippedJob {
  id: string;
  /**
   * Human-readable reason. Stable codes appear in parens:
   *   not found        — id does not exist in the store
   *   status is X, not dead — job is in state X, nothing was done
   *   changed concurrently  — was dead at read, but requeueDead returned null
   */
  reason: string;
}

export interface DeadLetterRetryResult {
  dryRun: boolean;
  /** Job ids that were requeued (or would be, in dry-run). */
  requeued: string[];
  /** Jobs that were not touched, with the reason. */
  skipped: SkippedJob[];
}

export interface DeadLetterRetryAllResult extends DeadLetterRetryResult {
  /** Total dead jobs evaluated across all pages. */
  evaluated: number;
  /** Number of pages fetched from the store. */
  pages: number;
  /** True when evaluation stopped because `maxTotal` was reached. */
  truncated: boolean;
}

// ── Operator ─────────────────────────────────────────────────────────────────

/**
 * Operator tooling for dead-lettered jobs.
 *
 * Dead jobs are jobs whose retry budget is exhausted. They are never
 * automatically requeued; a maintainer must explicitly authorize a retry.
 */
export class DeadLetterOperator {
  private readonly store: JobStore;
  private readonly canRetry: (actorId: string) => boolean;
  private readonly canInspect: (actorId: string) => boolean;
  private readonly now: () => Date;

  constructor(options: DeadLetterOperatorOptions) {
    this.store = options.store;
    this.canRetry = options.canRetry;
    this.canInspect = options.canInspect ?? options.canRetry;
    this.now = options.now ?? (() => new Date());
  }

  /**
   * Lists dead jobs. Read-only. Applies authorization when `actorId` is
   * provided. Callers should always pass `actorId` in production; omitting it
   * is only safe in tests that do not configure `canInspect`.
   */
  async inspect(options: DeadLetterInspectOptions = {}): Promise<{ jobs: Job[]; total: number }> {
    if (options.actorId !== undefined && !this.canInspect(options.actorId)) {
      throw new DeadLetterForbiddenError(options.actorId, 'inspect');
    }
    const limit = Math.min(Math.max(options.limit ?? 50, 1), 200);
    const offset = Math.max(options.offset ?? 0, 0);
    return this.store.list({
      status: 'dead',
      type: options.type,
      limit,
      offset,
    });
  }

  /**
   * Fetches one job by id regardless of status. Returns null when not found.
   * Useful for inspecting the full error history of a known dead job.
   */
  async inspectOne(id: string, actorId?: string): Promise<Job | null> {
    if (actorId !== undefined && !this.canInspect(actorId)) {
      throw new DeadLetterForbiddenError(actorId, 'inspect');
    }
    return this.store.get(id);
  }

  /**
   * Requeues the given dead jobs with a fresh attempt budget.
   *
   * - Throws `DeadLetterForbiddenError` when the actor is not authorized.
   * - Throws `DeadLetterEmptyBatchError` when the id list is empty.
   * - Throws `DeadLetterBatchSizeError` when the unique id count exceeds
   *   `MAX_DEAD_LETTER_RETRY_BATCH`.
   * - Per-job problems (not found, not dead, changed concurrently) are
   *   collected in the returned `skipped` array, not thrown.
   */
  async retry(
    ids: readonly string[],
    options: DeadLetterRetryOptions
  ): Promise<DeadLetterRetryResult> {
    if (!options.actorId) {
      throw new DeadLetterForbiddenError('(anonymous)');
    }
    if (!this.canRetry(options.actorId)) {
      throw new DeadLetterForbiddenError(options.actorId);
    }

    const unique = [...new Set(ids)];
    if (unique.length === 0) {
      throw new DeadLetterEmptyBatchError();
    }
    if (unique.length > MAX_DEAD_LETTER_RETRY_BATCH) {
      throw new DeadLetterBatchSizeError(unique.length);
    }

    const dryRun = options.dryRun === true;
    const result: DeadLetterRetryResult = { dryRun, requeued: [], skipped: [] };

    for (const id of unique) {
      const job = await this.store.get(id);

      if (!job) {
        result.skipped.push({ id, reason: 'not found' });
        continue;
      }
      if (job.status !== 'dead') {
        result.skipped.push({ id, reason: `status is ${job.status}, not dead` });
        continue;
      }
      if (dryRun) {
        result.requeued.push(id);
        continue;
      }
      // requeueDead re-checks status atomically in the store. If another actor
      // already acted it returns null and we report the job as skipped.
      const requeued = await this.store.requeueDead(id, this.now());
      if (requeued) {
        result.requeued.push(id);
      } else {
        result.skipped.push({ id, reason: 'changed concurrently' });
      }
    }

    return result;
  }

  /**
   * Pages through all dead jobs of an optional type and retries them in
   * bounded batches. Never throws for per-job problems; they are collected in
   * `skipped`. Always terminates: the loop exits when a page returns fewer
   * jobs than the page size, or when `maxTotal` is reached.
   *
   * Rollback / recovery: if a requeue turns out to be a mistake, cancel the
   * job while it is still in `queued` state before the worker claims it.
   *
   * - Throws `DeadLetterForbiddenError` when the actor is not authorized before
   *   any page is fetched.
   */
  async retryAll(options: DeadLetterRetryAllOptions): Promise<DeadLetterRetryAllResult> {
    if (!options.actorId) {
      throw new DeadLetterForbiddenError('(anonymous)');
    }
    if (!this.canRetry(options.actorId)) {
      throw new DeadLetterForbiddenError(options.actorId);
    }

    const dryRun = options.dryRun === true;
    const maxTotal = options.maxTotal ?? Infinity;
    const result: DeadLetterRetryAllResult = {
      dryRun,
      requeued: [],
      skipped: [],
      evaluated: 0,
      pages: 0,
      truncated: false,
    };

    let offset = 0;

    while (true) {
      const remaining = maxTotal - result.evaluated;
      if (remaining <= 0) {
        result.truncated = true;
        break;
      }

      const pageSize = Math.min(RETRY_ALL_PAGE_SIZE, remaining);
      const { jobs } = await this.store.list({
        status: 'dead',
        type: options.type,
        limit: pageSize,
        offset,
      });
      result.pages += 1;

      if (jobs.length === 0) break;

      for (const job of jobs) {
        result.evaluated += 1;
        if (dryRun) {
          result.requeued.push(job.id);
          continue;
        }
        const requeued = await this.store.requeueDead(job.id, this.now());
        if (requeued) {
          result.requeued.push(job.id);
        } else {
          result.skipped.push({ id: job.id, reason: 'changed concurrently' });
        }
      }

      if (jobs.length < pageSize) break;

      // When not dry-run we requeued every job in this page, so the next page
      // at the same offset will return the next batch of still-dead jobs. When
      // dry-run jobs are not moved, so we advance the offset.
      if (dryRun) offset += pageSize;
    }

    return result;
  }
}

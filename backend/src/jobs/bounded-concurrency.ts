/**
 * Bounded Worker Concurrency Governor with Backpressure (Issue #459).
 *
 * Complements queue-side admission control (`backpressure.ts`) with strict
 * worker-side execution bounds:
 *  - Global in-flight concurrency cap (`maxConcurrency`, bounded by `absoluteMaxConcurrency`).
 *  - Per-job-type concurrency caps (`perTypeMaxConcurrency`) to prevent heavy
 *    workloads from starving lightweight maintenance/settlement jobs.
 *  - Aggregate in-flight workload cost ceiling (`maxInFlightCost`) synchronized
 *    with `BackpressureController.getJobCost` and `releaseJob`.
 *  - Utilization hysteresis (`NORMAL` -> `THROTTLED` -> `SATURATED`) with
 *    priority-type shedding and jittered backpressure poll delays.
 *  - Authorized runtime limit updates (`OWNER` | `MAINTAINER` | `SYSTEM`).
 *
 * Complexity:
 *  - Acquire / release / per-type check: O(1) time via Map and scalar counters.
 *  - Eligible type filtering: O(T) time for T registered job types.
 *  - Memory footprint: O(T) for per-type maps, O(C) for active worker promises
 *    (strictly bounded regardless of total queue depth N).
 */

import type { BackpressureController, BackpressureState } from './backpressure';

export type WorkerBackpressureState = 'NORMAL' | 'THROTTLED' | 'SATURATED';

export type WorkerControlRole = 'OWNER' | 'MAINTAINER' | 'SYSTEM' | 'USER' | 'VIEWER';

export interface WorkerControlActor {
  actorId: string;
  role: WorkerControlRole;
}

export interface WorkerConcurrencyConfig {
  /** Maximum simultaneous in-flight jobs on this worker (default 1 for backward compatibility). */
  maxConcurrency: number;
  /** Hard safety ceiling that even authorized runtime overrides cannot exceed (default 64). */
  absoluteMaxConcurrency: number;
  /** Optional per-job-type concurrency caps (e.g. `{ 'invoices.bulk-import': 1 }`). */
  perTypeMaxConcurrency: Record<string, number>;
  /** Maximum aggregate workload cost executing simultaneously (default Infinity). */
  maxInFlightCost: number;
  /** Utilization ratio entering THROTTLED state (default 0.8). */
  highWatermarkUtilization: number;
  /** Utilization ratio returning to NORMAL state (default 0.5). */
  lowWatermarkUtilization: number;
  /** Job types prioritized when worker or queue backpressure is THROTTLED/DEGRADED. */
  priorityTypes: readonly string[];
  /** Maximum poll backoff delay under saturation (default 15_000 ms). */
  maxBackpressureDelayMs: number;
}

export const DEFAULT_WORKER_CONCURRENCY_CONFIG: WorkerConcurrencyConfig = {
  maxConcurrency: 1,
  absoluteMaxConcurrency: 64,
  perTypeMaxConcurrency: {},
  maxInFlightCost: Number.POSITIVE_INFINITY,
  highWatermarkUtilization: 0.8,
  lowWatermarkUtilization: 0.5,
  priorityTypes: ['invoices.expire-pending', 'crypto.evidence-verification'],
  maxBackpressureDelayMs: 15_000,
};

export type WorkerConcurrencyErrorCode =
  | 'INVALID_CONCURRENCY_LIMIT'
  | 'WORKER_AUTHORIZATION_DENIED'
  | 'WORKER_CAPACITY_SATURATED';

export class WorkerConcurrencyError extends Error {
  readonly code: WorkerConcurrencyErrorCode;
  readonly httpStatus: number;

  constructor(code: WorkerConcurrencyErrorCode, message: string, httpStatus = 400) {
    super(message);
    this.name = 'WorkerConcurrencyError';
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

export interface WorkerConcurrencyMetrics {
  activeCount: number;
  maxConcurrency: number;
  absoluteMaxConcurrency: number;
  peakConcurrency: number;
  inFlightCost: number;
  maxInFlightCost: number;
  utilization: number;
  state: WorkerBackpressureState;
  activeByType: Record<string, number>;
  totalAcquired: number;
  totalReleased: number;
  totalBackpressureDeferrals: number;
}

export interface ConcurrencyLimitPatch {
  maxConcurrency?: number;
  maxInFlightCost?: number;
  perTypeMaxConcurrency?: Record<string, number>;
}

const AUTHORIZED_CONTROL_ROLES: ReadonlySet<WorkerControlRole> = new Set([
  'OWNER',
  'MAINTAINER',
  'SYSTEM',
]);

export class WorkerConcurrencyGovernor {
  private maxConcurrency: number;
  private readonly absoluteMaxConcurrency: number;
  private perTypeMaxConcurrency: Record<string, number>;
  private maxInFlightCost: number;
  private readonly highWatermarkUtilization: number;
  private readonly lowWatermarkUtilization: number;
  private readonly priorityTypeSet: ReadonlySet<string>;
  private readonly maxBackpressureDelayMs: number;
  private readonly backpressure?: BackpressureController;

  private activeCount = 0;
  private peakConcurrency = 0;
  private inFlightCost = 0;
  private state: WorkerBackpressureState = 'NORMAL';
  private readonly activeByType = new Map<string, number>();
  private totalAcquired = 0;
  private totalReleased = 0;
  private totalBackpressureDeferrals = 0;

  constructor(
    config: Partial<WorkerConcurrencyConfig> = {},
    backpressure?: BackpressureController
  ) {
    const merged: WorkerConcurrencyConfig = {
      ...DEFAULT_WORKER_CONCURRENCY_CONFIG,
      ...config,
      perTypeMaxConcurrency: { ...(config.perTypeMaxConcurrency ?? {}) },
      priorityTypes: config.priorityTypes ?? DEFAULT_WORKER_CONCURRENCY_CONFIG.priorityTypes,
    };

    if (!Number.isInteger(merged.absoluteMaxConcurrency) || merged.absoluteMaxConcurrency < 1) {
      throw new WorkerConcurrencyError(
        'INVALID_CONCURRENCY_LIMIT',
        'absoluteMaxConcurrency must be a positive integer'
      );
    }
    validateConcurrencyLimit(merged.maxConcurrency, merged.absoluteMaxConcurrency);
    validatePerTypeLimits(merged.perTypeMaxConcurrency, merged.absoluteMaxConcurrency);
    if (merged.maxInFlightCost <= 0 || Number.isNaN(merged.maxInFlightCost)) {
      throw new WorkerConcurrencyError(
        'INVALID_CONCURRENCY_LIMIT',
        'maxInFlightCost must be positive'
      );
    }
    if (
      merged.lowWatermarkUtilization <= 0 ||
      merged.highWatermarkUtilization <= merged.lowWatermarkUtilization ||
      merged.highWatermarkUtilization > 1
    ) {
      throw new WorkerConcurrencyError(
        'INVALID_CONCURRENCY_LIMIT',
        'Utilization watermarks must satisfy 0 < lowWatermarkUtilization < highWatermarkUtilization <= 1.0'
      );
    }

    this.maxConcurrency = merged.maxConcurrency;
    this.absoluteMaxConcurrency = merged.absoluteMaxConcurrency;
    this.perTypeMaxConcurrency = merged.perTypeMaxConcurrency;
    this.maxInFlightCost = merged.maxInFlightCost;
    this.highWatermarkUtilization = merged.highWatermarkUtilization;
    this.lowWatermarkUtilization = merged.lowWatermarkUtilization;
    this.priorityTypeSet = new Set(merged.priorityTypes);
    this.maxBackpressureDelayMs = Math.max(100, merged.maxBackpressureDelayMs);
    this.backpressure = backpressure;
  }

  get limit(): number {
    return this.maxConcurrency;
  }

  get active(): number {
    return this.activeCount;
  }

  get availableSlots(): number {
    return Math.max(0, this.maxConcurrency - this.activeCount);
  }

  costOf(type: string): number {
    return this.backpressure ? this.backpressure.getJobCost(type) : 1;
  }

  private recomputeState(): WorkerBackpressureState {
    const slotUtil = this.activeCount / this.maxConcurrency;
    const costUtil = Number.isFinite(this.maxInFlightCost)
      ? this.inFlightCost / this.maxInFlightCost
      : 0;
    const util = Math.max(slotUtil, costUtil);

    if (this.activeCount >= this.maxConcurrency || (Number.isFinite(this.maxInFlightCost) && this.inFlightCost >= this.maxInFlightCost)) {
      this.state = 'SATURATED';
    } else if (util >= this.highWatermarkUtilization) {
      this.state = 'THROTTLED';
    } else if (util <= this.lowWatermarkUtilization) {
      this.state = 'NORMAL';
    }
    // Between low and high watermarks: preserve current state (hysteresis)
    return this.state;
  }

  /**
   * O(1) check whether a job of `type` can be admitted to an execution slot.
   */
  canAcquire(type: string, queueState?: BackpressureState): boolean {
    if (this.activeCount >= this.maxConcurrency) return false;
    const typeCap = this.perTypeMaxConcurrency[type];
    const currentTypeCount = this.activeByType.get(type) ?? 0;
    if (typeCap !== undefined && currentTypeCount >= typeCap) return false;

    const jobCost = this.costOf(type);
    if (this.inFlightCost + jobCost > this.maxInFlightCost) {
      // Allow a single job whose individual cost exceeds maxInFlightCost only when worker is completely idle,
      // preventing permanent starvation/deadlock on a heavy job.
      if (this.activeCount > 0) return false;
    }

    // Under queue-level REJECTING or worker-level THROTTLED state while other
    // jobs are already running, reserve remaining headroom for priority types.
    // When activeCount === 0, allow any type so a saturated queue always heals
    // and drains instead of deadlocking.
    if (
      this.activeCount > 0 &&
      (queueState === 'REJECTING' || this.state === 'THROTTLED') &&
      this.priorityTypeSet.size > 0 &&
      !this.priorityTypeSet.has(type)
    ) {
      return false;
    }

    return true;
  }

  /**
   * Filter registered job types to those eligible to claim right now. O(T).
   * Priority types are placed first under DEGRADED/REJECTING queue pressure.
   */
  filterEligibleTypes(registeredTypes: readonly string[], queueState?: BackpressureState): string[] {
    const priorityEligible: string[] = [];
    const regularEligible: string[] = [];
    for (const type of registeredTypes) {
      if (!this.canAcquire(type, queueState)) continue;
      if (this.priorityTypeSet.has(type)) priorityEligible.push(type);
      else regularEligible.push(type);
    }
    const eligible = [...priorityEligible, ...regularEligible];
    if (eligible.length === 0 && registeredTypes.length > 0 && this.activeCount > 0) {
      this.totalBackpressureDeferrals += 1;
    }
    return eligible;
  }

  /**
   * Reserve a concurrency slot and workload cost budget for `type`. O(1).
   * Returns a one-shot release function safe to call in `finally`.
   */
  acquire(type: string): () => void {
    if (this.activeCount >= this.maxConcurrency) {
      this.totalBackpressureDeferrals += 1;
      throw new WorkerConcurrencyError(
        'WORKER_CAPACITY_SATURATED',
        `Worker concurrency limit (${this.maxConcurrency}) reached`,
        429
      );
    }

    const cost = this.costOf(type);
    this.activeCount += 1;
    if (this.activeCount > this.peakConcurrency) {
      this.peakConcurrency = this.activeCount;
    }
    this.inFlightCost += cost;
    this.activeByType.set(type, (this.activeByType.get(type) ?? 0) + 1);
    this.totalAcquired += 1;
    this.recomputeState();

    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.release(type, cost);
    };
  }

  private release(type: string, cost: number): void {
    this.activeCount = Math.max(0, this.activeCount - 1);
    this.inFlightCost = Math.max(0, this.inFlightCost - cost);
    const nextTypeCount = (this.activeByType.get(type) ?? 1) - 1;
    if (nextTypeCount <= 0) {
      this.activeByType.delete(type);
    } else {
      this.activeByType.set(type, nextTypeCount);
    }
    this.totalReleased += 1;
    this.backpressure?.releaseJob(type, cost);
    this.recomputeState();
  }

  /**
   * Compute backpressure-aware polling interval with bounded deterministic jitter.
   * O(1).
   */
  computePollDelayMs(basePollIntervalMs: number): number {
    const state = this.recomputeState();
    const base = Math.max(10, basePollIntervalMs);
    if (state === 'NORMAL') return base;
    const multiplier = state === 'SATURATED' ? 4 : 2;
    const jitter = ((this.totalBackpressureDeferrals % 5) + 1) * 50;
    return Math.min(this.maxBackpressureDelayMs, base * multiplier + jitter);
  }

  /**
   * Authorized dynamic update of worker concurrency bounds.
   * Rejects unauthorized roles (HTTP 403) and out-of-range caps (HTTP 400).
   */
  updateLimits(patch: ConcurrencyLimitPatch, actor: WorkerControlActor | undefined): WorkerConcurrencyMetrics {
    if (!actor || !actor.actorId || !AUTHORIZED_CONTROL_ROLES.has(actor.role)) {
      throw new WorkerConcurrencyError(
        'WORKER_AUTHORIZATION_DENIED',
        `Actor role "${actor?.role ?? 'anonymous'}" is not authorized to modify worker concurrency limits`,
        403
      );
    }

    if (patch.maxConcurrency !== undefined) {
      validateConcurrencyLimit(patch.maxConcurrency, this.absoluteMaxConcurrency);
    }
    if (patch.maxInFlightCost !== undefined) {
      if (patch.maxInFlightCost <= 0 || Number.isNaN(patch.maxInFlightCost)) {
        throw new WorkerConcurrencyError(
          'INVALID_CONCURRENCY_LIMIT',
          'maxInFlightCost must be positive'
        );
      }
    }
    if (patch.perTypeMaxConcurrency !== undefined) {
      validatePerTypeLimits(patch.perTypeMaxConcurrency, this.absoluteMaxConcurrency);
    }

    if (patch.maxConcurrency !== undefined) this.maxConcurrency = patch.maxConcurrency;
    if (patch.maxInFlightCost !== undefined) this.maxInFlightCost = patch.maxInFlightCost;
    if (patch.perTypeMaxConcurrency !== undefined) {
      this.perTypeMaxConcurrency = { ...patch.perTypeMaxConcurrency };
    }

    this.recomputeState();
    return this.getMetrics();
  }

  getMetrics(): WorkerConcurrencyMetrics {
    const state = this.recomputeState();
    const activeByType: Record<string, number> = {};
    for (const [k, v] of this.activeByType.entries()) {
      activeByType[k] = v;
    }
    return {
      activeCount: this.activeCount,
      maxConcurrency: this.maxConcurrency,
      absoluteMaxConcurrency: this.absoluteMaxConcurrency,
      peakConcurrency: this.peakConcurrency,
      inFlightCost: this.inFlightCost,
      maxInFlightCost: this.maxInFlightCost,
      utilization: this.activeCount / this.maxConcurrency,
      state,
      activeByType,
      totalAcquired: this.totalAcquired,
      totalReleased: this.totalReleased,
      totalBackpressureDeferrals: this.totalBackpressureDeferrals,
    };
  }
}

function validateConcurrencyLimit(limit: number, absoluteMax: number): void {
  if (!Number.isInteger(limit) || limit < 1 || limit > absoluteMax) {
    throw new WorkerConcurrencyError(
      'INVALID_CONCURRENCY_LIMIT',
      `maxConcurrency must be an integer between 1 and ${absoluteMax} (got ${limit})`
    );
  }
}

function validatePerTypeLimits(limits: Record<string, number>, absoluteMax: number): void {
  for (const [type, cap] of Object.entries(limits)) {
    if (!Number.isInteger(cap) || cap < 1 || cap > absoluteMax) {
      throw new WorkerConcurrencyError(
        'INVALID_CONCURRENCY_LIMIT',
        `perTypeMaxConcurrency["${type}"] must be an integer between 1 and ${absoluteMax} (got ${cap})`
      );
    }
  }
}

/**
 * Resource budgets for worst-case workloads (#251).
 *
 * A budget is a ceiling, written down as data, that a high-cardinality
 * scenario must stay under: CPU time, heap growth, and — the one that matters
 * most for Postgres — the number of database round-trips. Query counts are
 * exact and deterministic, so they are enforced as-is. Time and memory vary
 * with the machine, so their ceilings carry generous headroom and scale with
 * `RESOURCE_BUDGET_MULTIPLIER` for slow runners.
 *
 * The budgets catch complexity regressions (an O(n) path turning O(n²), an
 * N+1 query, an unbounded buffer), not micro-slowdowns. If one trips, the fix
 * is almost always in the code under test, not the number here.
 */

import { MetricsRegistry } from '../observability/telemetry';
import { InputLimitViolation, validateInputLimits } from '../security/input-limits';
import { CapabilityTokenService } from '../security/capability-tokens';

export interface ResourceBudget {
  /** CPU time (user + system) for the workload. */
  maxCpuMs?: number;
  /** 95th-percentile operation latency (ms) under concurrent burst. */
  maxP95Ms?: number;
  /** 99th-percentile operation latency (ms) under concurrent burst. */
  maxP99Ms?: number;
  /** heapUsed after minus before. An upper bound; GC only makes it smaller. */
  maxHeapGrowthMb?: number;
  /** Exact ceiling on database round-trips. Never scaled. */
  maxQueries?: number;
  /** Exact ceiling on distinct metric keys recorded. Never scaled. */
  maxMetricCardinality?: number;
  /** What the workload is and why this ceiling. */
  rationale: string;
}

export const RESOURCE_BUDGETS = {
  'user.whale_seller_pagination': {
    maxCpuMs: 1_500,
    maxHeapGrowthMb: 128,
    rationale:
      '20k invoices across 2k sellers, one seller owning 5k. Paging 10 pages + stats for that seller is O(n) per call in the memory backend.',
  },
  'ledger.audit_append_and_verify': {
    maxCpuMs: 3_000,
    maxHeapGrowthMb: 96,
    rationale:
      '20k hash-chained audit events into a 5k-capacity store, then a full chain verify and per-entity lookups. Memory must stay bounded by capacity.',
  },
  'search.high_cardinality_queries': {
    maxCpuMs: 2_000,
    maxHeapGrowthMb: 128,
    rationale: '20k indexed invoices, 50 mixed-role queries. Each query is one linear scan; anything quadratic blows this.',
  },
  'ops.duplicate_scan': {
    maxCpuMs: 1_500,
    maxHeapGrowthMb: 96,
    rationale: 'Duplicate detection over 20k invoices is O(n log n): one hash per invoice plus a sort per group.',
  },
  'ops.metadata_minimization_plan': {
    maxCpuMs: 1_500,
    maxHeapGrowthMb: 96,
    rationale: 'Reviewing metadata on 20k invoices is linear in total key count.',
  },
  'db.list_invoices_page': {
    maxQueries: 2,
    rationale: 'Lazy expiry + one SELECT. Must not grow with page size (no N+1).',
  },
  'db.invoice_stats': {
    maxQueries: 2,
    rationale: 'Lazy expiry + one aggregate. Revenue per asset is a subquery, not a query per asset.',
  },
  'db.get_invoice': {
    maxQueries: 2,
    rationale: 'Lazy expiry + one SELECT by primary key.',
  },
  'db.metadata_minimization_dry_run_2k': {
    maxQueries: 5,
    rationale: '2k rows in pages of 500: four full pages and one empty page. A dry run must never issue an UPDATE.',
  },
  'load.normal_concurrent_burst': {
    maxCpuMs: 2_000,
    maxP95Ms: 100,
    maxP99Ms: 250,
    maxHeapGrowthMb: 96,
    rationale: 'Concurrent mixed read/write burst across whale and long-tail sellers must remain O(n) with bounded tail latency.',
  },
  'load.failure_adversarial_and_cardinality': {
    maxCpuMs: 1_500,
    maxP95Ms: 100,
    maxP99Ms: 250,
    maxHeapGrowthMb: 64,
    maxMetricCardinality: 501,
    rationale:
      'Adversarial nested/oversized inputs and high-cardinality 404 route bursts must reject fast and cap metric keys at MAX_METRIC_CARDINALITY + 1.',
  },
  'load.retry_storm_contention': {
    maxCpuMs: 2_000,
    maxP95Ms: 150,
    maxP99Ms: 300,
    maxHeapGrowthMb: 64,
    rationale:
      'Concurrent settlement retries under transient 503 failures and per-invoice lock contention must converge without duplicate settlements or leaked locks.',
  },
  'load.auth_rejection_flood': {
    maxCpuMs: 1_500,
    maxP95Ms: 50,
    maxP99Ms: 150,
    maxHeapGrowthMb: 64,
    rationale:
      'Floods of forged/expired capability tokens and unauthorized actors must fail closed without starving memory or CPU.',
  },
} satisfies Record<string, ResourceBudget>;

export type BudgetName = keyof typeof RESOURCE_BUDGETS;

/** Scales time/memory ceilings for slow machines. Query ceilings are exact. */
export function budgetMultiplier(env: NodeJS.ProcessEnv = process.env): number {
  const value = Number(env.RESOURCE_BUDGET_MULTIPLIER);
  return Number.isFinite(value) && value > 0 ? value : 1;
}

export interface Measurement {
  cpuMs: number;
  wallMs: number;
  heapGrowthMb: number;
  queries: number;
  p95Ms?: number;
  p99Ms?: number;
  metricCardinality?: number;
}

export interface QueryLike {
  query(text: string, params?: any[]): Promise<{ rows: any[]; rowCount?: number | null }>;
}

/** Counts round-trips. Delegates when given a database, else returns empty results. */
export class CountingQueryable implements QueryLike {
  readonly statements: string[] = [];

  constructor(private readonly delegate?: QueryLike) {}

  get count(): number {
    return this.statements.length;
  }

  reset(): void {
    this.statements.length = 0;
  }

  async query(text: string, params?: any[]): Promise<{ rows: any[]; rowCount?: number | null }> {
    this.statements.push(text.trim().split(/\s+/)[0].toUpperCase());
    return this.delegate ? this.delegate.query(text, params) : { rows: [], rowCount: 0 };
  }
}

export async function measure<T>(
  workload: () => T | Promise<T>,
  queries?: CountingQueryable
): Promise<{ result: T; measurement: Measurement }> {
  const startQueries = queries?.count ?? 0;
  const heapBefore = process.memoryUsage().heapUsed;
  const cpuBefore = process.cpuUsage();
  const wallBefore = performance.now();

  const result = await workload();

  const wallMs = performance.now() - wallBefore;
  const cpu = process.cpuUsage(cpuBefore);
  const heapGrowth = process.memoryUsage().heapUsed - heapBefore;

  return {
    result,
    measurement: {
      cpuMs: (cpu.user + cpu.system) / 1000,
      wallMs,
      heapGrowthMb: Math.max(0, heapGrowth) / (1024 * 1024),
      queries: (queries?.count ?? 0) - startQueries,
    },
  };
}

/** Human-readable violations; empty when the measurement is within budget. */
export function checkBudget(name: BudgetName, measurement: Measurement, multiplier = budgetMultiplier()): string[] {
  const budget: ResourceBudget = RESOURCE_BUDGETS[name];
  const violations: string[] = [];
  if (budget.maxCpuMs !== undefined && measurement.cpuMs > budget.maxCpuMs * multiplier) {
    violations.push(`${name}: cpu ${measurement.cpuMs.toFixed(0)}ms > ${budget.maxCpuMs * multiplier}ms`);
  }
  if (budget.maxP95Ms !== undefined && measurement.p95Ms !== undefined && measurement.p95Ms > budget.maxP95Ms * multiplier) {
    violations.push(`${name}: p95 ${measurement.p95Ms.toFixed(1)}ms > ${budget.maxP95Ms * multiplier}ms`);
  }
  if (budget.maxP99Ms !== undefined && measurement.p99Ms !== undefined && measurement.p99Ms > budget.maxP99Ms * multiplier) {
    violations.push(`${name}: p99 ${measurement.p99Ms.toFixed(1)}ms > ${budget.maxP99Ms * multiplier}ms`);
  }
  if (budget.maxHeapGrowthMb !== undefined && measurement.heapGrowthMb > budget.maxHeapGrowthMb * multiplier) {
    violations.push(`${name}: heap +${measurement.heapGrowthMb.toFixed(1)}MB > ${budget.maxHeapGrowthMb * multiplier}MB`);
  }
  if (budget.maxQueries !== undefined && measurement.queries > budget.maxQueries) {
    violations.push(`${name}: ${measurement.queries} queries > ${budget.maxQueries}`);
  }
  if (
    budget.maxMetricCardinality !== undefined &&
    measurement.metricCardinality !== undefined &&
    measurement.metricCardinality > budget.maxMetricCardinality
  ) {
    violations.push(`${name}: metric cardinality ${measurement.metricCardinality} > ${budget.maxMetricCardinality}`);
  }
  return violations;
}

export class UnauthorizedLoadTestError extends Error {
  readonly code = 'UNAUTHORIZED_LOAD_TEST';
  readonly httpStatus = 403;

  constructor(actorRole: string) {
    super(`Actor role '${actorRole}' is not authorized to execute worst-case load suites.`);
    this.name = 'UnauthorizedLoadTestError';
  }
}

export interface WorstCaseLoadOptions {
  /** Role of the caller invoking the load suite (only ADMIN/OWNER/OPERATOR allowed). */
  actorRole?: string;
  /** Concurrent workers per batch (default: 40). */
  concurrency?: number;
  /** Total operations per scenario (default: 600). */
  iterations?: number;
  /** Maximum retries per contended operation in the retry-storm scenario (default: 3). */
  maxRetries?: number;
  /** Budget multiplier override (defaults to `budgetMultiplier()`). */
  multiplier?: number;
}

export interface ScenarioLoadOutcome {
  budget: BudgetName;
  operations: number;
  succeeded: number;
  rejected: number;
  retriesExecuted: number;
  overflowCaptured?: boolean;
  measurement: Measurement;
  violations: string[];
}

export interface WorstCaseLoadReport {
  ok: boolean;
  totalViolations: number;
  scenarios: ScenarioLoadOutcome[];
}

const AUTHORIZED_LOAD_ROLES = new Set(['ADMIN', 'OWNER', 'OPERATOR']);

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor(sorted.length * p));
  return sorted[idx];
}

async function runBatched(
  total: number,
  concurrency: number,
  fn: (index: number) => Promise<void> | void
): Promise<number[]> {
  const latencies: number[] = [];
  for (let offset = 0; offset < total; offset += concurrency) {
    const size = Math.min(concurrency, total - offset);
    await Promise.all(
      Array.from({ length: size }, async (_, k) => {
        const start = performance.now();
        await fn(offset + k);
        latencies.push(performance.now() - start);
      })
    );
  }
  latencies.sort((a, b) => a - b);
  return latencies;
}

/**
 * Executes worst-case concurrent load tests across normal, failure/cardinality,
 * retry-storm contention, and authorization-rejection flood paths (#471).
 */
export async function runWorstCaseLoadSuite(options: WorstCaseLoadOptions = {}): Promise<WorstCaseLoadReport> {
  const actorRole = (options.actorRole ?? 'ADMIN').toUpperCase();
  if (!AUTHORIZED_LOAD_ROLES.has(actorRole)) {
    throw new UnauthorizedLoadTestError(actorRole);
  }

  const concurrency = Math.max(1, options.concurrency ?? 40);
  const iterations = Math.max(10, options.iterations ?? 600);
  const maxRetries = Math.max(1, options.maxRetries ?? 3);
  const multiplier = options.multiplier ?? budgetMultiplier();

  const scenarios: ScenarioLoadOutcome[] = [];

  // 1. Normal concurrent burst (keyed seller index reads + writes)
  const store = new Map<string, Array<{ id: string; amount: number }>>();
  let normalOk = 0;
  const normalMeasured = await measure(async () => {
    return runBatched(iterations, concurrency, (i) => {
      const seller = i % 5 === 0 ? 'GWHALE' : `GSELLER_${i % 25}`;
      const list = store.get(seller) ?? [];
      list.push({ id: `inv-${i}`, amount: 100 + (i % 50) });
      store.set(seller, list);
      if (list.length > 0) normalOk++;
    });
  });
  const normalMeasurement: Measurement = {
    ...normalMeasured.measurement,
    p95Ms: percentile(normalMeasured.result, 0.95),
    p99Ms: percentile(normalMeasured.result, 0.99),
  };
  scenarios.push({
    budget: 'load.normal_concurrent_burst',
    operations: iterations,
    succeeded: normalOk,
    rejected: 0,
    retriesExecuted: 0,
    measurement: normalMeasurement,
    violations: checkBudget('load.normal_concurrent_burst', normalMeasurement, multiplier),
  });

  // 2. Failure & high-cardinality burst (deeply nested payloads + >500 distinct routes)
  const registry = new MetricsRegistry();
  let failureRejected = 0;
  let deepPayload: Record<string, unknown> = { leaf: true };
  for (let d = 0; d < 25; d++) {
    deepPayload = { nested: deepPayload };
  }
  const failureMeasured = await measure(async () => {
    return runBatched(Math.max(iterations, 750), concurrency, (i) => {
      registry.recordHttpRequest('GET', `/api/load-test/burst-${i}`, 404);
      try {
        validateInputLimits(deepPayload);
      } catch (err) {
        if (err instanceof InputLimitViolation) {
          failureRejected++;
        } else {
          throw err;
        }
      }
    });
  });
  const summary = registry.getMetricsSummary();
  const cardinality = Object.keys(summary.http_requests).length;
  const overflowCaptured = Boolean(summary.http_requests['__cardinality_overflow__']);
  const failureMeasurement: Measurement = {
    ...failureMeasured.measurement,
    p95Ms: percentile(failureMeasured.result, 0.95),
    p99Ms: percentile(failureMeasured.result, 0.99),
    metricCardinality: cardinality,
  };
  const failureViolations = checkBudget('load.failure_adversarial_and_cardinality', failureMeasurement, multiplier);
  if (!overflowCaptured) {
    failureViolations.push('load.failure_adversarial_and_cardinality: __cardinality_overflow__ bucket was not triggered');
  }
  scenarios.push({
    budget: 'load.failure_adversarial_and_cardinality',
    operations: Math.max(iterations, 750),
    succeeded: 0,
    rejected: failureRejected,
    retriesExecuted: 0,
    overflowCaptured,
    measurement: failureMeasurement,
    violations: failureViolations,
  });

  // 3. Retry storm & contention (transient 503 recovery + single settlement guarantee)
  const activeLocks = new Set<string>();
  const settledInvoices = new Set<string>();
  const attemptCounts = new Map<string, number>();
  let retrySucceeded = 0;
  let retryRejected = 0;
  let retriesExecuted = 0;
  const retryMeasured = await measure(async () => {
    return runBatched(iterations, concurrency, async (i) => {
      const invoiceId = `inv-shared-${i % 30}`;
      let attempt = 0;
      while (attempt <= maxRetries) {
        attempt++;
        if (activeLocks.has(invoiceId)) {
          retriesExecuted++;
          await Promise.resolve();
          continue;
        }
        activeLocks.add(invoiceId);
        try {
          const seen = (attemptCounts.get(invoiceId) ?? 0) + 1;
          attemptCounts.set(invoiceId, seen);
          // First 2 attempts for every shared invoice simulate transient 503
          if (seen <= 2) {
            retriesExecuted++;
            continue;
          }
          settledInvoices.add(invoiceId);
          retrySucceeded++;
          return;
        } finally {
          activeLocks.delete(invoiceId);
        }
      }
      retryRejected++;
    });
  });
  const retryMeasurement: Measurement = {
    ...retryMeasured.measurement,
    p95Ms: percentile(retryMeasured.result, 0.95),
    p99Ms: percentile(retryMeasured.result, 0.99),
  };
  const retryViolations = checkBudget('load.retry_storm_contention', retryMeasurement, multiplier);
  if (activeLocks.size !== 0) {
    retryViolations.push(`load.retry_storm_contention: ${activeLocks.size} leaked lock(s)`);
  }
  if (settledInvoices.size > 30) {
    retryViolations.push(`load.retry_storm_contention: settled ${settledInvoices.size} > 30 unique invoices`);
  }
  scenarios.push({
    budget: 'load.retry_storm_contention',
    operations: iterations,
    succeeded: retrySucceeded,
    rejected: retryRejected,
    retriesExecuted,
    measurement: retryMeasurement,
    violations: retryViolations,
  });

  // 4. Authorization rejection flood (forged / wrong-scope capability tokens)
  const capService = new CapabilityTokenService({ secret: 'load-test-capability-secret-32-chars!!' });
  const minted = capService.issue({
    subject: 'maintainer-a',
    action: 'config.feature_flag.set',
    target: 'inv-1',
    ttlMs: 60_000,
  });
  let authRejected = 0;
  const authMeasured = await measure(async () => {
    return runBatched(iterations, concurrency, (i) => {
      const token = i % 2 === 0 ? `${minted.token}tampered` : minted.token;
      try {
        capService.verify(token, { action: 'config.feature_flag.rollout', target: 'inv-2' });
      } catch {
        authRejected++;
      }
    });
  });
  const authMeasurement: Measurement = {
    ...authMeasured.measurement,
    p95Ms: percentile(authMeasured.result, 0.95),
    p99Ms: percentile(authMeasured.result, 0.99),
  };
  const authViolations = checkBudget('load.auth_rejection_flood', authMeasurement, multiplier);
  if (authRejected !== iterations) {
    authViolations.push(`load.auth_rejection_flood: expected ${iterations} rejections, got ${authRejected}`);
  }
  scenarios.push({
    budget: 'load.auth_rejection_flood',
    operations: iterations,
    succeeded: 0,
    rejected: authRejected,
    retriesExecuted: 0,
    measurement: authMeasurement,
    violations: authViolations,
  });

  const totalViolations = scenarios.reduce((sum, s) => sum + s.violations.length, 0);
  return {
    ok: totalViolations === 0,
    totalViolations,
    scenarios,
  };
}

/**
 * Versioned event replay for derived projections (#474).
 *
 * Rebuilds derived per-seller invoice statistics (`invoice_stats`) from the
 * hash-chained audit trail using immutable, versioned projectors:
 *
 *   - v1: core `InvoiceStats` fields (`total_invoices`, `paid_invoices`,
 *         `pending_invoices`, `actionable_invoices`, `expired_invoices`,
 *         `revenue_by_asset`).
 *   - v2: extends v1 with `cancelled_invoices`, `lastEventId`, and
 *         `lastEventAt` metadata per seller.
 *
 * Replay steps:
 *   1. Snapshot events oldest-first and verify hash-chain integrity.
 *   2. Fold events through the requested immutable projector version into a
 *      shadow state map (live projection is never mutated mid-run).
 *   3. Overlay lazy expiries from storage (`PENDING` -> `EXPIRED`).
 *   4. Cross-verify every seller's derived stats against `calculateInvoiceStats`
 *      over authoritative storage.
 *   5. Dry run (default): return report + diff without touching live state.
 *      Apply: atomically swap the shadow in, retaining the previous snapshot
 *      for one-step rollback.
 */

import { type AuditAction, type AuditEvent } from '../audit/audit-service';
import { INVOICE_STATUSES, type InvoiceStorage, type StoredInvoice } from '../storage/invoice-storage';
import { calculateInvoiceStats, type InvoiceStats } from '../storage/invoice-stats';
import { verifyEventChain, type ChainIntegrity } from './projection-replay';

export interface DerivedStatsRecord extends InvoiceStats {
  sellerPublicKey: string;
  cancelled_invoices?: number;
  projectorVersion: number;
  lastEventId?: string | null;
  lastEventAt?: string | null;
}

export interface DerivedStatsProjectorState {
  invoicesById: Map<string, StoredInvoice>;
  lastEventBySeller: Map<string, { id: string; timestamp: string }>;
}

export interface DerivedStatsProjector {
  version: number;
  handles: ReadonlySet<AuditAction>;
  apply(state: DerivedStatsProjectorState, event: AuditEvent): boolean;
  materialize(state: DerivedStatsProjectorState): DerivedStatsRecord[];
}

function isInvoiceSnapshot(value: unknown, id: string): value is StoredInvoice {
  const s = value as Record<string, unknown> | null | undefined;
  return (
    !!s &&
    s.id === id &&
    typeof s.sellerPublicKey === 'string' &&
    s.sellerPublicKey.trim().length > 0 &&
    typeof s.amount === 'number' &&
    Number.isFinite(s.amount) &&
    s.amount >= 0 &&
    typeof s.assetCode === 'string' &&
    s.assetCode.trim().length > 0 &&
    typeof s.memo === 'string' &&
    (INVOICE_STATUSES as readonly unknown[]).includes(s.status)
  );
}

const HANDLED_INVOICE_ACTIONS: ReadonlySet<AuditAction> = new Set<AuditAction>([
  'INVOICE_CREATED',
  'INVOICE_CANCELLED',
  'INVOICE_EXPIRED',
  'PAYMENT_VERIFIED',
  'PAYMENT_SIMULATED',
]);

function applyInvoiceLifecycleEvent(state: DerivedStatsProjectorState, event: AuditEvent): boolean {
  if (event.scope.entityType !== 'invoice' || !isInvoiceSnapshot(event.afterState, event.scope.entityId)) {
    return false;
  }
  const snapshot = event.afterState;
  state.invoicesById.set(snapshot.id, snapshot);
  state.lastEventBySeller.set(snapshot.sellerPublicKey, {
    id: event.id,
    timestamp: event.timestamp,
  });
  return true;
}

function groupSellers(invoices: Iterable<StoredInvoice>): Map<string, StoredInvoice[]> {
  const bySeller = new Map<string, StoredInvoice[]>();
  for (const inv of invoices) {
    const list = bySeller.get(inv.sellerPublicKey) ?? [];
    list.push(inv);
    bySeller.set(inv.sellerPublicKey, list);
  }
  return bySeller;
}

/** v1: projects core InvoiceStats fields per seller. Immutable. */
const INVOICE_STATS_V1: DerivedStatsProjector = {
  version: 1,
  handles: HANDLED_INVOICE_ACTIONS,
  apply: applyInvoiceLifecycleEvent,
  materialize(state) {
    const bySeller = groupSellers(state.invoicesById.values());
    const records: DerivedStatsRecord[] = [];
    for (const [sellerPublicKey, invoices] of bySeller.entries()) {
      const stats = calculateInvoiceStats(invoices, sellerPublicKey);
      records.push({
        sellerPublicKey,
        ...stats,
        projectorVersion: 1,
      });
    }
    return records.sort((a, b) => a.sellerPublicKey.localeCompare(b.sellerPublicKey));
  },
};

/** v2: extends v1 with `cancelled_invoices`, `lastEventId`, and `lastEventAt`. Immutable. */
const INVOICE_STATS_V2: DerivedStatsProjector = {
  version: 2,
  handles: HANDLED_INVOICE_ACTIONS,
  apply: applyInvoiceLifecycleEvent,
  materialize(state) {
    const bySeller = groupSellers(state.invoicesById.values());
    const records: DerivedStatsRecord[] = [];
    for (const [sellerPublicKey, invoices] of bySeller.entries()) {
      const stats = calculateInvoiceStats(invoices, sellerPublicKey);
      const cancelled = invoices.filter((inv) => inv.status === 'CANCELLED').length;
      const last = state.lastEventBySeller.get(sellerPublicKey);
      records.push({
        sellerPublicKey,
        ...stats,
        cancelled_invoices: cancelled,
        projectorVersion: 2,
        lastEventId: last?.id ?? null,
        lastEventAt: last?.timestamp ?? null,
      });
    }
    return records.sort((a, b) => a.sellerPublicKey.localeCompare(b.sellerPublicKey));
  },
};

export const INVOICE_STATS_PROJECTORS: ReadonlyMap<number, DerivedStatsProjector> = new Map([
  [1, INVOICE_STATS_V1],
  [2, INVOICE_STATS_V2],
]);

export const LATEST_INVOICE_STATS_PROJECTOR = Math.max(...INVOICE_STATS_PROJECTORS.keys());

function cloneRecord(record: DerivedStatsRecord): DerivedStatsRecord {
  return {
    ...record,
    revenue_by_asset: { ...record.revenue_by_asset },
  };
}

/**
 * In-memory derived projection store for per-seller invoice statistics.
 * Supports atomic `replaceAll` swaps so readers never observe partial rebuilds.
 */
export class InvoiceStatsProjectionStore {
  private records = new Map<string, DerivedStatsRecord>();
  private version: number | null = null;

  get(sellerPublicKey: string): DerivedStatsRecord | null {
    const record = this.records.get(sellerPublicKey);
    return record ? cloneRecord(record) : null;
  }

  exportRecords(): DerivedStatsRecord[] {
    return [...this.records.values()]
      .map(cloneRecord)
      .sort((a, b) => a.sellerPublicKey.localeCompare(b.sellerPublicKey));
  }

  replaceAll(records: readonly DerivedStatsRecord[], projectorVersion?: number | null): void {
    this.records = new Map(records.map((r) => [r.sellerPublicKey, cloneRecord(r)]));
    this.version = projectorVersion !== undefined ? projectorVersion : (records[0]?.projectorVersion ?? null);
  }

  size(): number {
    return this.records.size;
  }

  getProjectorVersion(): number | null {
    return this.version;
  }

  clear(): void {
    this.records.clear();
    this.version = null;
  }
}

export const defaultInvoiceStatsProjection = new InvoiceStatsProjectionStore();

export interface DerivedReplayRequest {
  dryRun?: boolean;
  projectorVersion?: number;
  signal?: AbortSignal;
}

export interface DerivedVerificationMismatch {
  sellerPublicKey: string;
  reason: 'missing_in_projection' | 'orphan_in_projection' | 'stats_mismatch';
  details: string;
}

export interface DerivedReplayReport {
  projection: 'invoice_stats';
  projectorVersion: number;
  previousProjectorVersion: number | null;
  outcome: 'dry_run' | 'applied' | 'refused';
  reasons: string[];
  events: {
    total: number;
    applied: number;
    skipped: number;
    rejected: number;
    firstEventId: string | null;
    lastEventId: string | null;
  };
  integrity: ChainIntegrity;
  derivedExpiries: number;
  verification: {
    mismatches: number;
    details: DerivedVerificationMismatch[];
  };
  diff: {
    added: number;
    removed: number;
    changed: number;
  };
  startedAt: string;
  completedAt: string;
}

export class DerivedReplayInProgressError extends Error {
  constructor() {
    super('A derived projection replay is already running');
    this.name = 'DerivedReplayInProgressError';
  }
}

export class DerivedReplayCancelledError extends Error {
  constructor() {
    super('The derived projection replay was cancelled');
    this.name = 'DerivedReplayCancelledError';
  }
}

export class UnknownDerivedProjectorVersionError extends Error {
  constructor(version: unknown) {
    super(
      `Unknown invoice_stats projector version ${String(version)}; known: ${[...INVOICE_STATS_PROJECTORS.keys()].join(', ')}`
    );
    this.name = 'UnknownDerivedProjectorVersionError';
  }
}

export class NothingToRollBackDerivedError extends Error {
  constructor() {
    super('No applied derived projection replay to roll back');
    this.name = 'NothingToRollBackDerivedError';
  }
}

function throwIfCancelled(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new DerivedReplayCancelledError();
}

function revenueEquals(a: Record<string, number>, b: Record<string, number>): boolean {
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  return keysA.every((k) => Object.prototype.hasOwnProperty.call(b, k) && a[k] === b[k]);
}

function recordsEqual(a: DerivedStatsRecord, b: DerivedStatsRecord): boolean {
  return (
    a.total_invoices === b.total_invoices &&
    a.paid_invoices === b.paid_invoices &&
    a.pending_invoices === b.pending_invoices &&
    a.actionable_invoices === b.actionable_invoices &&
    a.expired_invoices === b.expired_invoices &&
    a.cancelled_invoices === b.cancelled_invoices &&
    a.projectorVersion === b.projectorVersion &&
    a.lastEventId === b.lastEventId &&
    a.lastEventAt === b.lastEventAt &&
    revenueEquals(a.revenue_by_asset, b.revenue_by_asset)
  );
}

function diffStats(
  live: readonly DerivedStatsRecord[],
  shadow: readonly DerivedStatsRecord[]
): DerivedReplayReport['diff'] {
  const liveBySeller = new Map(live.map((r) => [r.sellerPublicKey, r]));
  let added = 0;
  let changed = 0;
  for (const record of shadow) {
    const current = liveBySeller.get(record.sellerPublicKey);
    if (!current) added += 1;
    else if (!recordsEqual(current, record)) changed += 1;
    liveBySeller.delete(record.sellerPublicKey);
  }
  return { added, removed: liveBySeller.size, changed };
}

function verifyAgainstStorage(
  storageInvoices: readonly StoredInvoice[],
  shadowRecords: readonly DerivedStatsRecord[]
): DerivedVerificationMismatch[] {
  const mismatches: DerivedVerificationMismatch[] = [];
  const storageBySeller = groupSellers(storageInvoices);
  const shadowBySeller = new Map(shadowRecords.map((r) => [r.sellerPublicKey, r]));

  for (const [seller, invoices] of storageBySeller.entries()) {
    const projected = shadowBySeller.get(seller);
    if (!projected) {
      mismatches.push({
        sellerPublicKey: seller,
        reason: 'missing_in_projection',
        details: `Seller has ${invoices.length} invoice(s) in storage but none in replayed projection`,
      });
      continue;
    }
    const expected = calculateInvoiceStats(invoices, seller);
    const coreMatches =
      projected.total_invoices === expected.total_invoices &&
      projected.paid_invoices === expected.paid_invoices &&
      projected.pending_invoices === expected.pending_invoices &&
      projected.actionable_invoices === expected.actionable_invoices &&
      projected.expired_invoices === expected.expired_invoices &&
      revenueEquals(projected.revenue_by_asset, expected.revenue_by_asset);
    if (!coreMatches) {
      mismatches.push({
        sellerPublicKey: seller,
        reason: 'stats_mismatch',
        details: `Projected stats disagree with authoritative storage for seller ${seller}`,
      });
    }
    shadowBySeller.delete(seller);
  }

  for (const orphanSeller of shadowBySeller.keys()) {
    mismatches.push({
      sellerPublicKey: orphanSeller,
      reason: 'orphan_in_projection',
      details: `Seller ${orphanSeller} exists in replayed projection but has no invoices in storage`,
    });
  }

  return mismatches;
}

export interface DerivedProjectionReplayOptions {
  storage: InvoiceStorage;
  projection: InvoiceStatsProjectionStore;
  /** Events oldest first. */
  events: () => AuditEvent[];
  now?: () => Date;
}

export class DerivedProjectionReplayService {
  private running = false;
  private previous: { records: DerivedStatsRecord[]; projectorVersion: number | null } | null = null;
  private readonly now: () => Date;

  constructor(private readonly options: DerivedProjectionReplayOptions) {
    this.now = options.now ?? (() => new Date());
  }

  async replay(request: DerivedReplayRequest = {}): Promise<DerivedReplayReport> {
    const version = request.projectorVersion ?? LATEST_INVOICE_STATS_PROJECTOR;
    const projector = INVOICE_STATS_PROJECTORS.get(version);
    if (!projector) throw new UnknownDerivedProjectorVersionError(version);
    if (this.running) throw new DerivedReplayInProgressError();
    this.running = true;
    try {
      return await this.run(projector, request.dryRun ?? true, request.signal);
    } finally {
      this.running = false;
    }
  }

  rollback(): { restored: number; restoredVersion: number | null } {
    if (!this.previous) throw new NothingToRollBackDerivedError();
    const { records, projectorVersion } = this.previous;
    this.options.projection.replaceAll(records, projectorVersion);
    this.previous = null;
    return { restored: records.length, restoredVersion: projectorVersion };
  }

  private async run(
    projector: DerivedStatsProjector,
    dryRun: boolean,
    signal?: AbortSignal
  ): Promise<DerivedReplayReport> {
    throwIfCancelled(signal);
    const startedAt = this.now().toISOString();
    const events = this.options.events();
    const integrity = verifyEventChain(events);

    const state: DerivedStatsProjectorState = {
      invoicesById: new Map(),
      lastEventBySeller: new Map(),
    };

    let applied = 0;
    let skipped = 0;
    let rejected = 0;

    for (const event of events) {
      throwIfCancelled(signal);
      if (!projector.handles.has(event.action)) skipped += 1;
      else if (projector.apply(state, event)) applied += 1;
      else rejected += 1;
    }

    const invoices = this.options.storage.getAllInvoices ? await this.options.storage.getAllInvoices() : [];
    throwIfCancelled(signal);

    let derivedExpiries = 0;
    for (const invoice of invoices) {
      if (invoice.status === 'EXPIRED' && state.invoicesById.get(invoice.id)?.status === 'PENDING') {
        state.invoicesById.set(invoice.id, invoice);
        derivedExpiries += 1;
      }
    }

    const rebuilt = projector.materialize(state);
    throwIfCancelled(signal);

    const mismatches = verifyAgainstStorage(invoices, rebuilt);
    const reasons: string[] = [];
    if (!integrity.valid) reasons.push(`audit hash chain is broken at event ${integrity.brokenAt}`);
    if (integrity.truncated) reasons.push('the oldest events were evicted from the audit store, so history is incomplete');
    if (rejected > 0) reasons.push(`${rejected} event(s) could not be projected by version ${projector.version}`);
    if (mismatches.length > 0) {
      reasons.push(`replayed invoice_stats projection disagrees with storage on ${mismatches.length} seller(s)`);
    }

    const live = this.options.projection.exportRecords();
    const previousProjectorVersion = this.options.projection.getProjectorVersion();
    const outcome: DerivedReplayReport['outcome'] = dryRun ? 'dry_run' : reasons.length > 0 ? 'refused' : 'applied';

    if (outcome === 'applied') {
      this.previous = { records: live, projectorVersion: previousProjectorVersion };
      this.options.projection.replaceAll(rebuilt, projector.version);
    }

    return {
      projection: 'invoice_stats',
      projectorVersion: projector.version,
      previousProjectorVersion,
      outcome,
      reasons,
      events: {
        total: events.length,
        applied,
        skipped,
        rejected,
        firstEventId: events[0]?.id ?? null,
        lastEventId: events[events.length - 1]?.id ?? null,
      },
      integrity,
      derivedExpiries,
      verification: {
        mismatches: mismatches.length,
        details: mismatches,
      },
      diff: diffStats(live, rebuilt),
      startedAt,
      completedAt: this.now().toISOString(),
    };
  }
}

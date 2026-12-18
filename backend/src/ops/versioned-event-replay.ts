/**
 * Versioned Event Replay Tooling (#590).
 *
 * Replays hash-chained audit/domain events through an immutable, step-wise
 * schema upcaster pipeline (`v1 -> v2 -> v3`) into a shadow materialized state,
 * with:
 *  - Pure deterministic upcasters aligned with Stellar protocol precision
 *    (1 XLM = 10,000,000 stroops via exact BigInt decimal parsing; canonical
 *    native/credit asset normalization; network context & reconciliation keys).
 *  - Hash-chain integrity verification via `verifyEventChain` (fail-closed on
 *    tampering or unexpected truncation).
 *  - Windowed & batch-checkpointed replay (`fromSequence`, `toSequence`,
 *    `batchSize`, `resumeFromCheckpointId`) with idempotent event-id
 *    deduplication so interrupted runs can resume/retry without double-apply.
 *  - Cooperative cancellation cleanup via `CancellationScope` (#588).
 *  - Strict role authorization (`OWNER`, `ADMIN`, `MAINTAINER`).
 *  - Atomic shadow swap + one-step rollback + deterministic SHA-256 digest.
 *
 * Complexity:
 *  - Upcast per event: O(V) where V is schema version hops (<= 3, constant).
 *  - Replay run: O(E * V + N log N) time for E replayed events and N entities;
 *    O(E_window + N) space bounded by checkpoint history capacity.
 *  - Rollback: O(N) time and space.
 */
import { createHash, randomUUID } from 'node:crypto';
import type { AuditAction, AuditEvent } from '../audit/audit-service';
import { INVOICE_STATUSES } from '../storage/invoice-storage';
import { canonicalize } from '../security/canonical-serialization';
import { verifyEventChain, type ChainIntegrity } from './projection-replay';
import { CancellationScope, OperationCancelledError } from './cancellation-cleanup';

export const AUTHORIZED_REPLAY_ROLES = new Set(['OWNER', 'ADMIN', 'MAINTAINER']);
export const MIN_EVENT_SCHEMA_VERSION = 1;
export const LATEST_EVENT_SCHEMA_VERSION = 3;

const STROOP_SCALE = 7;
/** Stellar stores asset amounts as signed 64-bit integers (int64 max = 2^63 - 1 stroops). */
export const MAX_STELLAR_STROOPS = 9_223_372_036_854_775_807n;
const STELLAR_ASSET_CODE_RE = /^[A-Za-z0-9]{1,12}$/;
const STELLAR_ISSUER_RE = /^G[A-Z2-7]{55}$/;

export interface ReplayActor {
  id: string;
  role: string;
}

export interface VersionedEventEnvelope {
  id: string;
  sequence: number;
  timestamp: string;
  action: AuditAction;
  schemaVersion: number;
  entityType: AuditEvent['scope']['entityType'];
  entityId: string;
  payload: Record<string, unknown>;
}

export type EventUpcaster = (event: VersionedEventEnvelope) => VersionedEventEnvelope;

export class VersionedReplayAuthorizationError extends Error {
  readonly code = 'REPLAY_FORBIDDEN';
  readonly httpStatus = 403;

  constructor(message = 'Actor is not authorized to run event replay') {
    super(message);
    this.name = 'VersionedReplayAuthorizationError';
  }
}

export class VersionedReplayValidationError extends Error {
  readonly code = 'INVALID_REPLAY_REQUEST';
  readonly httpStatus = 400;

  constructor(message: string) {
    super(message);
    this.name = 'VersionedReplayValidationError';
  }
}

export class VersionedReplayInProgressError extends Error {
  readonly code = 'REPLAY_IN_PROGRESS';
  readonly httpStatus = 409;

  constructor() {
    super('A versioned event replay is already running');
    this.name = 'VersionedReplayInProgressError';
  }
}

export class VersionedReplayNothingToRollBackError extends Error {
  readonly code = 'NOTHING_TO_ROLL_BACK';
  readonly httpStatus = 409;

  constructor() {
    super('No applied versioned event replay to roll back');
    this.name = 'VersionedReplayNothingToRollBackError';
  }
}

export class UpcasterRegistrationError extends Error {
  readonly code = 'INVALID_UPCASTER_REGISTRATION';

  constructor(message: string) {
    super(message);
    this.name = 'UpcasterRegistrationError';
  }
}

export class EventUpcastError extends Error {
  readonly code = 'EVENT_UPCAST_FAILED';

  constructor(
    public readonly eventId: string,
    public readonly fromVersion: number,
    public readonly toVersion: number,
    message: string
  ) {
    super(`Failed to upcast event ${eventId} (v${fromVersion}->v${toVersion}): ${message}`);
    this.name = 'EventUpcastError';
  }
}

/**
 * Parses a Stellar decimal amount (number or string) into exact integer stroops
 * (1 unit = 10^7 stroops) without binary floating-point rounding drift.
 * O(L) in string length.
 */
export function parseAmountToStroops(amount: unknown): string {
  let raw: string;
  if (typeof amount === 'number') {
    if (!Number.isFinite(amount) || amount < 0) {
      throw new Error('amount must be a non-negative finite number');
    }
    raw = amount.toFixed(STROOP_SCALE);
  } else if (typeof amount === 'string') {
    raw = amount.trim();
  } else {
    throw new Error('amount must be a number or decimal string');
  }

  const match = /^(\d+)(?:\.(\d+))?$/.exec(raw);
  if (!match) {
    throw new Error(`invalid Stellar decimal amount "${raw}"`);
  }
  const whole = match[1]!;
  const fracRaw = match[2] ?? '';
  if (fracRaw.length > STROOP_SCALE) {
    const extra = fracRaw.slice(STROOP_SCALE);
    if (!/^0+$/.test(extra)) {
      throw new Error(`amount "${raw}" exceeds Stellar 7-decimal stroop precision`);
    }
  }
  const frac = fracRaw.slice(0, STROOP_SCALE).padEnd(STROOP_SCALE, '0');
  const stroops = BigInt(whole) * 10_000_000n + BigInt(frac);
  if (stroops > MAX_STELLAR_STROOPS) {
    throw new Error(`amount "${raw}" exceeds Stellar int64 maximum (922337203685.4775807)`);
  }
  return stroops.toString();
}

/**
 * Registry of pure, immutable, step-wise event upcasters (`v -> v + 1`).
 * Lookup per hop is O(1) via nested Maps.
 */
export class EventUpcasterRegistry {
  private readonly upcasters = new Map<string, Map<number, EventUpcaster>>();

  register(action: string, fromVersion: number, upcaster: EventUpcaster): this {
    if (!action || typeof action !== 'string') {
      throw new UpcasterRegistrationError('action is required');
    }
    if (!Number.isSafeInteger(fromVersion) || fromVersion < 1) {
      throw new UpcasterRegistrationError(`fromVersion must be a positive integer, got ${fromVersion}`);
    }
    const perAction = this.upcasters.get(action) ?? new Map<number, EventUpcaster>();
    if (perAction.has(fromVersion)) {
      throw new UpcasterRegistrationError(`Upcaster for ${action} v${fromVersion}->v${fromVersion + 1} already registered`);
    }
    perAction.set(fromVersion, upcaster);
    this.upcasters.set(action, perAction);
    return this;
  }

  /**
   * Chains pure upcasters from `event.schemaVersion` up to `targetVersion`.
   * Returns the upgraded event and the list of version hops performed. O(V).
   */
  upcast(
    event: VersionedEventEnvelope,
    targetVersion: number
  ): { event: VersionedEventEnvelope; hops: string[] } {
    if (!Number.isSafeInteger(targetVersion) || targetVersion < 1) {
      throw new EventUpcastError(event.id, event.schemaVersion, targetVersion, 'targetVersion must be a positive integer');
    }
    if (event.schemaVersion > targetVersion) {
      throw new EventUpcastError(
        event.id,
        event.schemaVersion,
        targetVersion,
        `cannot downgrade event from v${event.schemaVersion} to v${targetVersion}`
      );
    }

    let current: VersionedEventEnvelope = {
      ...event,
      payload: { ...event.payload },
    };
    const hops: string[] = [];

    while (current.schemaVersion < targetVersion) {
      const from = current.schemaVersion;
      const step = this.upcasters.get(current.action)?.get(from);
      if (!step) {
        throw new EventUpcastError(
          event.id,
          from,
          from + 1,
          `no upcaster registered for ${current.action} v${from}->v${from + 1}`
        );
      }
      try {
        current = step(current);
      } catch (err) {
        throw new EventUpcastError(
          event.id,
          from,
          from + 1,
          err instanceof Error ? err.message : String(err)
        );
      }
      if (current.schemaVersion !== from + 1) {
        throw new EventUpcastError(
          event.id,
          from,
          from + 1,
          `upcaster returned schemaVersion ${current.schemaVersion} instead of ${from + 1}`
        );
      }
      hops.push(`${from}->${from + 1}`);
    }

    return { event: current, hops };
  }

  listSupportedActions(): string[] {
    return [...this.upcasters.keys()].sort();
  }
}

export const INVOICE_REPLAY_ACTIONS: readonly AuditAction[] = [
  'INVOICE_CREATED',
  'INVOICE_UPDATED',
  'INVOICE_CANCELLED',
  'INVOICE_EXPIRED',
  'PAYMENT_VERIFIED',
  'PAYMENT_SIMULATED',
] as const;

function validateInvoicePayload(payload: Record<string, unknown>, entityId: string): void {
  if (payload.id !== entityId) {
    throw new Error(`payload.id "${String(payload.id)}" does not match entityId "${entityId}"`);
  }
  if (typeof payload.sellerPublicKey !== 'string' || payload.sellerPublicKey.trim().length === 0) {
    throw new Error('payload.sellerPublicKey is required');
  }
  if (typeof payload.assetCode !== 'string' || payload.assetCode.trim().length === 0) {
    throw new Error('payload.assetCode is required');
  }
  if (typeof payload.memo !== 'string') {
    throw new Error('payload.memo must be a string');
  }
  if (!(INVOICE_STATUSES as readonly unknown[]).includes(payload.status)) {
    throw new Error(`payload.status "${String(payload.status)}" is invalid`);
  }
}

/**
 * Default Stellar/Quittance upcaster pipeline:
 *  - v1 -> v2: normalizes Stellar asset code/issuer and adds exact `amountStroops` (BigInt 7-decimal math).
 *  - v2 -> v3: normalizes Stellar `network` ('TESTNET' | 'PUBLIC') and deterministic `reconciliationKey`.
 */
export function createDefaultInvoiceUpcasters(): EventUpcasterRegistry {
  const registry = new EventUpcasterRegistry();

  const v1ToV2: EventUpcaster = (evt) => {
    validateInvoicePayload(evt.payload, evt.entityId);
    const assetCode = String(evt.payload.assetCode).trim().toUpperCase();
    if (!STELLAR_ASSET_CODE_RE.test(assetCode)) {
      throw new Error(`invalid Stellar assetCode "${assetCode}" (expected 1-12 alphanumeric characters)`);
    }
    let assetIssuer: string | null = null;
    if (assetCode !== 'XLM') {
      const rawIssuer = typeof evt.payload.assetIssuer === 'string' ? evt.payload.assetIssuer.trim() : '';
      if (!STELLAR_ISSUER_RE.test(rawIssuer)) {
        throw new Error(`credit asset "${assetCode}" requires a valid Stellar issuer public key`);
      }
      assetIssuer = rawIssuer;
    }
    const amountStroops = parseAmountToStroops(evt.payload.amount);

    return {
      ...evt,
      schemaVersion: 2,
      payload: {
        ...evt.payload,
        assetCode,
        assetIssuer,
        amountStroops,
      },
    };
  };

  const v2ToV3: EventUpcaster = (evt) => {
    validateInvoicePayload(evt.payload, evt.entityId);
    const rawNetwork = evt.payload.network;
    let network: 'TESTNET' | 'PUBLIC' = 'TESTNET';
    if (rawNetwork !== undefined && rawNetwork !== null) {
      const upper = String(rawNetwork).trim().toUpperCase();
      if (upper !== 'TESTNET' && upper !== 'PUBLIC') {
        throw new Error(`invalid Stellar network "${String(rawNetwork)}"`);
      }
      network = upper;
    }
    const reconciliationKey = `${String(evt.payload.sellerPublicKey)}:${String(evt.payload.memo)}`;
    return {
      ...evt,
      schemaVersion: 3,
      payload: {
        ...evt.payload,
        network,
        reconciliationKey,
      },
    };
  };

  for (const action of INVOICE_REPLAY_ACTIONS) {
    registry.register(action, 1, v1ToV2);
    registry.register(action, 2, v2ToV3);
  }

  return registry;
}

export interface MaterializedEntityRecord {
  entityId: string;
  schemaVersion: number;
  lastAction: AuditAction;
  lastEventId: string;
  lastSequence: number;
  lastTimestamp: string;
  state: Record<string, unknown>;
}

export interface ReplayCheckpoint {
  checkpointId: string;
  targetVersion: number;
  fromSequence: number;
  toSequence: number;
  lastProcessedSequence: number;
  lastEventId: string | null;
  status: 'in_progress' | 'cancelled' | 'completed' | 'failed';
  seenEventIds: string[];
  records: MaterializedEntityRecord[];
  updatedAt: string;
}

export interface VersionedReplayRequest {
  actor: ReplayActor | undefined;
  /** Target schema version to upcast events into (1..LATEST_EVENT_SCHEMA_VERSION). */
  targetVersion?: number;
  /** Dry run by default (fail-safe). Set false to atomically swap live state. */
  dryRun?: boolean;
  /** 0-based inclusive start index into chronological events. */
  fromSequence?: number;
  /** 0-based inclusive end index into chronological events. */
  toSequence?: number;
  /** Batch size between checkpoint saves and cancellation checks (default 500). */
  batchSize?: number;
  /** Resume from an interrupted/cancelled checkpoint without re-applying seen events. */
  resumeFromCheckpointId?: string;
  /** Allow applying even if audit history prefix was truncated (default false). */
  allowTruncated?: boolean;
  /** Cooperative cancellation signal (#588). */
  signal?: AbortSignal;
  /** Optional operation deadline in ms. */
  timeoutMs?: number;
  /** Optional cleanup hook run on completion, failure, or cancellation. */
  onCleanup?: () => Promise<void> | void;
}

export interface VersionedReplayReport {
  replayId: string;
  checkpointId: string;
  targetVersion: number;
  previousVersion: number | null;
  outcome: 'dry_run' | 'applied' | 'refused';
  replayMode: true;
  reasons: string[];
  window: {
    fromSequence: number;
    toSequence: number;
    resumedFromCheckpointId: string | null;
  };
  events: {
    total: number;
    applied: number;
    skipped: number;
    deduped: number;
    rejected: number;
    upcastHops: Record<string, number>;
    firstEventId: string | null;
    lastEventId: string | null;
  };
  integrity: ChainIntegrity;
  diff: {
    added: number;
    removed: number;
    changed: number;
  };
  stateDigest: string;
  recordCount: number;
  rollbackAvailable: boolean;
  startedAt: string;
  completedAt: string;
}

export interface VersionedReplayRollbackResult {
  restoredRecords: number;
  restoredVersion: number | null;
  stateDigest: string;
}

export interface VersionedReplayToolOptions {
  /** Chronological audit events provider (oldest first). */
  events: () => readonly AuditEvent[];
  upcasters?: EventUpcasterRegistry;
  handledActions?: ReadonlySet<AuditAction>;
  maxCheckpoints?: number;
  now?: () => Date;
}

function computeStateDigest(records: readonly MaterializedEntityRecord[]): string {
  const sorted = [...records].sort((a, b) => a.entityId.localeCompare(b.entityId));
  return createHash('sha256').update(canonicalize(sorted)).digest('hex');
}

function extractSchemaVersion(event: AuditEvent): number {
  const metaVersion = event.metadata?.eventSchemaVersion ?? event.metadata?.schemaVersion;
  if (typeof metaVersion === 'number' && Number.isSafeInteger(metaVersion) && metaVersion >= 1) {
    return metaVersion;
  }
  if (typeof metaVersion === 'string') {
    const parsed = Number.parseInt(metaVersion, 10);
    if (Number.isSafeInteger(parsed) && parsed >= 1) return parsed;
  }
  return 1;
}

function diffMaterialized(
  live: ReadonlyMap<string, MaterializedEntityRecord>,
  shadow: ReadonlyMap<string, MaterializedEntityRecord>
): VersionedReplayReport['diff'] {
  let added = 0;
  let changed = 0;
  let remaining = live.size;

  for (const [id, next] of shadow.entries()) {
    const prev = live.get(id);
    if (!prev) {
      added += 1;
    } else {
      remaining -= 1;
      if (canonicalize(prev.state) !== canonicalize(next.state) || prev.schemaVersion !== next.schemaVersion) {
        changed += 1;
      }
    }
  }
  return { added, removed: remaining, changed };
}

function cloneRecord(rec: MaterializedEntityRecord): MaterializedEntityRecord {
  return {
    ...rec,
    state: JSON.parse(JSON.stringify(rec.state)),
  };
}

/**
 * Production versioned event replay runner with immutable schema upcasting,
 * checkpoint resumption, cooperative cancellation cleanup, and atomic rollback.
 */
export class VersionedEventReplayTool {
  private readonly upcasters: EventUpcasterRegistry;
  private readonly handledActions: ReadonlySet<AuditAction>;
  private readonly maxCheckpoints: number;
  private readonly now: () => Date;

  private running = false;
  private liveRecords = new Map<string, MaterializedEntityRecord>();
  private liveVersion: number | null = null;
  private previousSnapshot: {
    records: Map<string, MaterializedEntityRecord>;
    version: number | null;
  } | null = null;
  private readonly checkpoints = new Map<string, ReplayCheckpoint>();

  constructor(private readonly options: VersionedReplayToolOptions) {
    this.upcasters = options.upcasters ?? createDefaultInvoiceUpcasters();
    this.handledActions = options.handledActions ?? new Set<AuditAction>(INVOICE_REPLAY_ACTIONS);
    this.maxCheckpoints = options.maxCheckpoints ?? 100;
    this.now = options.now ?? (() => new Date());
  }

  private assertAuthorized(actor: ReplayActor | undefined): void {
    if (!actor || !actor.id?.trim()) {
      throw new VersionedReplayAuthorizationError('Authentication is required to execute versioned event replay');
    }
    const role = String(actor.role ?? '').toUpperCase();
    if (!AUTHORIZED_REPLAY_ROLES.has(role)) {
      throw new VersionedReplayAuthorizationError(`Role "${actor.role}" is not permitted to execute versioned event replay`);
    }
  }

  getLiveSnapshot(): { version: number | null; records: MaterializedEntityRecord[]; stateDigest: string } {
    const records = [...this.liveRecords.values()]
      .map(cloneRecord)
      .sort((a, b) => a.entityId.localeCompare(b.entityId));
    return {
      version: this.liveVersion,
      records,
      stateDigest: computeStateDigest(records),
    };
  }

  getCheckpoint(checkpointId: string): ReplayCheckpoint | null {
    const cp = this.checkpoints.get(checkpointId);
    if (!cp) return null;
    return {
      ...cp,
      seenEventIds: [...cp.seenEventIds],
      records: cp.records.map(cloneRecord),
    };
  }

  async replay(request: VersionedReplayRequest): Promise<VersionedReplayReport> {
    this.assertAuthorized(request.actor);

    const targetVersion = request.targetVersion ?? LATEST_EVENT_SCHEMA_VERSION;
    if (
      !Number.isSafeInteger(targetVersion) ||
      targetVersion < MIN_EVENT_SCHEMA_VERSION ||
      targetVersion > LATEST_EVENT_SCHEMA_VERSION
    ) {
      throw new VersionedReplayValidationError(
        `targetVersion must be an integer between ${MIN_EVENT_SCHEMA_VERSION} and ${LATEST_EVENT_SCHEMA_VERSION}`
      );
    }

    const batchSize = request.batchSize ?? 500;
    if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 10_000) {
      throw new VersionedReplayValidationError('batchSize must be an integer between 1 and 10000');
    }

    const allEvents = this.options.events();
    const fromSequence = request.fromSequence ?? 0;
    const toSequence = request.toSequence ?? Math.max(0, allEvents.length - 1);

    if (!Number.isSafeInteger(fromSequence) || fromSequence < 0) {
      throw new VersionedReplayValidationError('fromSequence must be a non-negative integer');
    }
    if (!Number.isSafeInteger(toSequence) || toSequence < 0 || (allEvents.length > 0 && toSequence < fromSequence)) {
      throw new VersionedReplayValidationError('toSequence must be >= fromSequence');
    }

    let resumedCheckpoint: ReplayCheckpoint | null = null;
    if (request.resumeFromCheckpointId) {
      resumedCheckpoint = this.checkpoints.get(request.resumeFromCheckpointId) ?? null;
      if (!resumedCheckpoint) {
        throw new VersionedReplayValidationError(`Checkpoint "${request.resumeFromCheckpointId}" not found`);
      }
      if (resumedCheckpoint.targetVersion !== targetVersion) {
        throw new VersionedReplayValidationError(
          `Checkpoint targetVersion (${resumedCheckpoint.targetVersion}) does not match requested targetVersion (${targetVersion})`
        );
      }
    }

    if (this.running) throw new VersionedReplayInProgressError();
    this.running = true;

    const replayId = randomUUID();
    const checkpointId = resumedCheckpoint?.checkpointId ?? randomUUID();
    const scope = new CancellationScope({
      operationId: replayId,
      kind: 'versioned_event_replay',
      ownerId: request.actor?.id,
      signal: request.signal,
      timeoutMs: request.timeoutMs,
      now: this.now,
    });
    if (request.onCleanup) {
      scope.onCleanup('caller-cleanup', request.onCleanup);
    }

    const startedAt = this.now().toISOString();
    const shadow = new Map<string, MaterializedEntityRecord>();
    const seenEventIds = new Set<string>();

    if (resumedCheckpoint) {
      for (const rec of resumedCheckpoint.records) {
        shadow.set(rec.entityId, cloneRecord(rec));
      }
      for (const id of resumedCheckpoint.seenEventIds) {
        seenEventIds.add(id);
      }
    }

    const effectiveStart = resumedCheckpoint
      ? Math.max(fromSequence, resumedCheckpoint.lastProcessedSequence + 1)
      : fromSequence;
    const effectiveEnd = allEvents.length === 0 ? -1 : Math.min(toSequence, allEvents.length - 1);

    let lastProcessedSequence = resumedCheckpoint?.lastProcessedSequence ?? fromSequence - 1;
    let lastEventId: string | null = resumedCheckpoint?.lastEventId ?? null;

    const persistCheckpoint = (status: ReplayCheckpoint['status']) => {
      const cp: ReplayCheckpoint = {
        checkpointId,
        targetVersion,
        fromSequence,
        toSequence: Math.max(fromSequence, effectiveEnd),
        lastProcessedSequence,
        lastEventId,
        status,
        seenEventIds: [...seenEventIds],
        records: [...shadow.values()].map(cloneRecord),
        updatedAt: this.now().toISOString(),
      };
      this.checkpoints.set(checkpointId, cp);
      if (this.checkpoints.size > this.maxCheckpoints) {
        const oldest = this.checkpoints.keys().next().value;
        if (oldest !== undefined) this.checkpoints.delete(oldest);
      }
    };

    try {
      scope.throwIfCancelled();

      // Verify hash-chain integrity across the full snapshot before slicing.
      const integrity = verifyEventChain(allEvents);
      const reasons: string[] = [];
      if (!integrity.valid) {
        reasons.push(`audit hash chain is broken at event ${integrity.brokenAt}`);
      }
      if (integrity.truncated && !request.allowTruncated) {
        reasons.push('audit history is truncated; pass allowTruncated=true only after external archive verification');
      }

      const upcastHops: Record<string, number> = {};
      let applied = 0;
      let skipped = 0;
      let deduped = 0;
      let rejected = 0;
      let firstEventId: string | null = null;
      let windowTotal = 0;

      for (let seq = effectiveStart; seq <= effectiveEnd; seq += 1) {
        if ((seq - effectiveStart) % batchSize === 0) {
          scope.throwIfCancelled();
        }
        const event = allEvents[seq]!;
        windowTotal += 1;
        if (firstEventId === null) firstEventId = event.id;
        lastEventId = event.id;

        if (seenEventIds.has(event.id)) {
          deduped += 1;
          lastProcessedSequence = seq;
          continue;
        }

        if (!this.handledActions.has(event.action)) {
          skipped += 1;
          seenEventIds.add(event.id);
          lastProcessedSequence = seq;
          continue;
        }

        if (!event.afterState || typeof event.afterState !== 'object') {
          rejected += 1;
          lastProcessedSequence = seq;
          continue;
        }

        const envelope: VersionedEventEnvelope = {
          id: event.id,
          sequence: seq,
          timestamp: event.timestamp,
          action: event.action,
          schemaVersion: extractSchemaVersion(event),
          entityType: event.scope.entityType,
          entityId: event.scope.entityId,
          payload: event.afterState as Record<string, unknown>,
        };

        try {
          if (envelope.schemaVersion === 1) {
            // Even when targeting v1, validate core snapshot invariants.
            validateInvoicePayload(envelope.payload, envelope.entityId);
          }
          const { event: upgraded, hops } = this.upcasters.upcast(envelope, targetVersion);
          for (const hop of hops) {
            upcastHops[hop] = (upcastHops[hop] ?? 0) + 1;
          }
          shadow.set(upgraded.entityId, {
            entityId: upgraded.entityId,
            schemaVersion: upgraded.schemaVersion,
            lastAction: upgraded.action,
            lastEventId: upgraded.id,
            lastSequence: seq,
            lastTimestamp: upgraded.timestamp,
            state: upgraded.payload,
          });
          seenEventIds.add(event.id);
          applied += 1;
        } catch {
          rejected += 1;
        }

        lastProcessedSequence = seq;
        if ((seq - effectiveStart + 1) % batchSize === 0) {
          persistCheckpoint('in_progress');
          // Yield to event loop so external AbortSignal / cancel triggers run cleanly.
          await Promise.resolve();
          scope.throwIfCancelled();
        }
      }

      if (rejected > 0) {
        reasons.push(`${rejected} event(s) failed schema validation or upcasting to v${targetVersion}`);
      }

      scope.throwIfCancelled();

      const dryRun = request.dryRun !== false;
      const outcome: VersionedReplayReport['outcome'] = dryRun
        ? 'dry_run'
        : reasons.length > 0
          ? 'refused'
          : 'applied';

      const diff = diffMaterialized(this.liveRecords, shadow);
      const shadowRecords = [...shadow.values()];
      const stateDigest = computeStateDigest(shadowRecords);
      const previousVersion = this.liveVersion;

      if (outcome === 'applied') {
        this.previousSnapshot = {
          records: new Map([...this.liveRecords.entries()].map(([k, v]) => [k, cloneRecord(v)])),
          version: this.liveVersion,
        };
        this.liveRecords = new Map([...shadow.entries()].map(([k, v]) => [k, cloneRecord(v)]));
        this.liveVersion = targetVersion;
      }

      persistCheckpoint('completed');

      return {
        replayId,
        checkpointId,
        targetVersion,
        previousVersion,
        outcome,
        replayMode: true,
        reasons,
        window: {
          fromSequence,
          toSequence: Math.max(fromSequence, effectiveEnd),
          resumedFromCheckpointId: request.resumeFromCheckpointId ?? null,
        },
        events: {
          total: windowTotal,
          applied,
          skipped,
          deduped,
          rejected,
          upcastHops,
          firstEventId,
          lastEventId,
        },
        integrity,
        diff,
        stateDigest,
        recordCount: shadowRecords.length,
        rollbackAvailable: this.previousSnapshot !== null,
        startedAt,
        completedAt: this.now().toISOString(),
      };
    } catch (err) {
      persistCheckpoint(err instanceof OperationCancelledError || scope.isCancelled ? 'cancelled' : 'failed');
      throw err;
    } finally {
      await scope.dispose();
      this.running = false;
    }
  }

  /** Atomically restores the pre-replay snapshot and schema version. O(N). */
  rollback(actor: ReplayActor | undefined): VersionedReplayRollbackResult {
    this.assertAuthorized(actor);
    if (!this.previousSnapshot) {
      throw new VersionedReplayNothingToRollBackError();
    }
    this.liveRecords = this.previousSnapshot.records;
    this.liveVersion = this.previousSnapshot.version;
    this.previousSnapshot = null;

    const records = [...this.liveRecords.values()];
    return {
      restoredRecords: records.length,
      restoredVersion: this.liveVersion,
      stateDigest: computeStateDigest(records),
    };
  }
}

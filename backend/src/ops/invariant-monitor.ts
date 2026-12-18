/**
 * Continuous & On-Demand Invariant Monitoring for Balances and Ownership (#464).
 *
 * Complements synchronous transition checks in `domain/state-invariants.ts` by
 * auditing persisted state across invoices, aggregated stats, optional Stellar
 * account reserve snapshots, and `OwnershipTransferService` records.
 *
 * Stellar Protocol Alignment:
 *  - 1 XLM = 10,000,000 stroops (7 decimal places; exact BigInt stroop math).
 *  - Minimum native XLM balance (CAP-27 / Sponsored Reserves):
 *    (2 + numSubEntries + numSponsoring - numSponsored) * baseReserveStroops
 *    (default protocol base reserve = 0.5 XLM = 5,000,000 stroops), accounting for
 *    selling liabilities when present.
 *  - Seller ownership keys must be valid Stellar Ed25519 StrKey addresses (G... 56 chars / M... 69 chars per SEP-0023).
 *
 * Complexity:
 *  - Time:  O(N + S + T + A) per sweep where N = invoices, S = distinct sellers,
 *           T = ownership transfers, A = account snapshots.
 *  - Space: O(N + T + H) where H is the bounded report history capacity (default 50).
 */

import { randomUUID } from 'node:crypto';
import type { InvoiceStorage, StoredInvoice } from '../storage/invoice-storage';
import type { OwnershipTransferRecord } from '../domain/ownership-transfer';
import { STROOPS_PER_XLM } from '../domain/state-invariants';
import { auditStore, type MemoryAuditStore } from '../audit/audit-service';
import { metrics } from '../observability/telemetry';
import { getCorrelationId } from '../observability/correlation';

export const STROOPS_PER_XLM_BIGINT = BigInt(STROOPS_PER_XLM); // 10_000_000n
/** Stellar default protocol base reserve: 0.5 XLM = 5,000,000 stroops. */
export const DEFAULT_BASE_RESERVE_STROOPS = 5_000_000n;
const STELLAR_KEY_RE = /^(?:G[A-Z2-7]{55}|M[A-Z2-7]{68})$/;
const TX_HASH_RE = /^[0-9a-f]{64}$/i;
const AUTHORIZED_ROLES = new Set(['ADMIN', 'SUPER_ADMIN', 'MAINTAINER']);

export type InvariantDomain = 'BALANCE' | 'OWNERSHIP';
export type InvariantSeverity = 'warning' | 'critical';
export type InvariantMonitorStatus = 'healthy' | 'warning' | 'critical';

export interface InvariantViolation {
  id: string;
  domain: InvariantDomain;
  severity: InvariantSeverity;
  code: string;
  entityId: string;
  message: string;
  details: Record<string, unknown>;
}

export interface AccountBalanceSnapshot {
  accountId: string;
  nativeBalanceStroops: bigint;
  subentryCount: number;
  /** Number of ledger entries this account sponsors for others (`num_sponsoring` on Horizon). */
  numSponsoring?: number;
  /** Number of entries sponsored for this account by others (`num_sponsored` on Horizon). */
  numSponsored?: number;
  /** Native XLM selling liabilities locked in open DEX offers (`selling_liabilities` on Horizon). */
  sellingLiabilitiesStroops?: bigint;
  baseReserveStroops?: bigint;
}

export interface OwnershipSnapshot {
  resourceOwners: ReadonlyMap<string, string>;
  transfers: readonly OwnershipTransferRecord[];
}

export interface InvariantMonitorActor {
  id: string;
  role: string;
}

export interface InvariantSweepOptions {
  actor?: InvariantMonitorActor;
  domains?: InvariantDomain[];
  now?: Date;
}

export interface InvariantRetryOptions extends InvariantSweepOptions {
  maxRetries?: number;
  baseDelayMs?: number;
}

export interface InvariantSweepReport {
  sweepId: string;
  timestamp: string;
  status: InvariantMonitorStatus;
  durationMs: number;
  attempts: number;
  correlationId?: string;
  domainsChecked: InvariantDomain[];
  scanned: {
    invoices: number;
    sellers: number;
    transfers: number;
    accounts: number;
  };
  counts: {
    total: number;
    critical: number;
    warning: number;
    balance: number;
    ownership: number;
  };
  violations: InvariantViolation[];
}

export class UnauthorizedInvariantMonitorError extends Error {
  readonly code = 'UNAUTHORIZED_INVARIANT_MONITOR';
  readonly httpStatus = 403;
  constructor(message = 'Admin or maintainer role is required to run or inspect invariant monitoring.') {
    super(message);
    this.name = 'UnauthorizedInvariantMonitorError';
  }
}

export class InvariantMonitorUnavailableError extends Error {
  readonly code = 'INVARIANT_MONITOR_UNAVAILABLE';
  readonly httpStatus = 503;
  constructor(message: string) {
    super(message);
    this.name = 'InvariantMonitorUnavailableError';
  }
}

/**
 * Parses a numeric or decimal string Stellar amount into exact integer stroops.
 * Returns `null` if non-finite, malformed, or exceeds 7 decimal places (sub-stroop drift).
 * Time: O(L) where L is string length; Space: O(1).
 */
export function parseExactStroops(value: number | string): bigint | null {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null;
  }
  const raw = typeof value === 'string' ? value.trim() : String(value);
  if (!raw) return null;

  // Reject scientific notation with negative exponents beyond 7 decimals safely via exact string normalization.
  let normalized = raw;
  if (/[eE]/.test(raw)) {
    const num = Number(raw);
    if (!Number.isFinite(num)) return null;
    // Check if round-trip at 7 decimals is exact
    const fixed = num.toFixed(7);
    if (Number(fixed) !== num) return null;
    normalized = fixed;
  }

  const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(normalized);
  if (!match) return null;

  const sign = match[1] === '-' ? -1n : 1n;
  const whole = match[2]!;
  const fracRaw = match[3] ?? '';
  const fracTrimmed = fracRaw.replace(/0+$/, '');
  if (fracTrimmed.length > 7) return null;

  const fracPadded = fracTrimmed.padEnd(7, '0');
  return sign * (BigInt(whole) * STROOPS_PER_XLM_BIGINT + BigInt(fracPadded));
}

/**
 * Computes Stellar protocol minimum account reserve in stroops (CAP-27 / Sponsored Reserves):
 * `max(0, 2 + numSubEntries + numSponsoring - numSponsored) * baseReserveStroops`.
 */
export function computeMinimumReserveStroops(
  subentryCount: number,
  baseReserveStroops: bigint = DEFAULT_BASE_RESERVE_STROOPS,
  options: { numSponsoring?: number; numSponsored?: number } = {}
): bigint {
  const safeSubentries = Math.max(0, Math.floor(Number.isFinite(subentryCount) ? subentryCount : 0));
  const safeSponsoring = Math.max(
    0,
    Math.floor(Number.isFinite(options.numSponsoring ?? 0) ? (options.numSponsoring ?? 0) : 0)
  );
  const safeSponsored = Math.max(
    0,
    Math.floor(Number.isFinite(options.numSponsored ?? 0) ? (options.numSponsored ?? 0) : 0)
  );
  const reserveUnits = Math.max(0, 2 + safeSubentries + safeSponsoring - safeSponsored);
  return BigInt(reserveUnits) * baseReserveStroops;
}

export function assertInvariantMonitorAccess(actor?: InvariantMonitorActor): void {
  const role = actor?.role ? actor.role.trim().toUpperCase() : '';
  if (!actor?.id || !AUTHORIZED_ROLES.has(role)) {
    throw new UnauthorizedInvariantMonitorError();
  }
}

export interface InvariantMonitorDeps {
  storage: InvoiceStorage;
  ownershipSnapshotProvider?: () => Promise<OwnershipSnapshot> | OwnershipSnapshot;
  accountBalanceProvider?: () => Promise<AccountBalanceSnapshot[]> | AccountBalanceSnapshot[];
  audit?: Pick<MemoryAuditStore, 'recordEvent'>;
  maxHistory?: number;
  sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export class InvariantMonitorService {
  private readonly storage: InvoiceStorage;
  private readonly ownershipSnapshotProvider?: () => Promise<OwnershipSnapshot> | OwnershipSnapshot;
  private readonly accountBalanceProvider?: () => Promise<AccountBalanceSnapshot[]> | AccountBalanceSnapshot[];
  private readonly audit: Pick<MemoryAuditStore, 'recordEvent'>;
  private readonly maxHistory: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private history: InvariantSweepReport[] = [];

  constructor(deps: InvariantMonitorDeps) {
    this.storage = deps.storage;
    this.ownershipSnapshotProvider = deps.ownershipSnapshotProvider;
    this.accountBalanceProvider = deps.accountBalanceProvider;
    this.audit = deps.audit ?? auditStore;
    this.maxHistory = Math.max(1, deps.maxHistory ?? 50);
    this.sleep = deps.sleep ?? defaultSleep;
  }

  /**
   * Executes a single balance and ownership invariant monitoring sweep.
   * Time: O(N + S + T + A); Space: O(N + T).
   */
  public async runSweep(options: InvariantSweepOptions = {}, attemptNumber = 1): Promise<InvariantSweepReport> {
    if (options.actor) {
      assertInvariantMonitorAccess(options.actor);
    }

    const started = Date.now();
    const now = options.now ?? new Date();
    const domainsChecked: InvariantDomain[] =
      options.domains && options.domains.length > 0 ? [...new Set(options.domains)] : ['BALANCE', 'OWNERSHIP'];
    const checkBalance = domainsChecked.includes('BALANCE');
    const checkOwnership = domainsChecked.includes('OWNERSHIP');
    const correlationId = getCorrelationId();

    if (!this.storage.getAllInvoices) {
      throw new InvariantMonitorUnavailableError(
        'Storage adapter does not support full invoice enumeration required for invariant monitoring.'
      );
    }

    const invoices: StoredInvoice[] = await this.storage.getAllInvoices();
    const violations: InvariantViolation[] = [];
    const sellers = new Set<string>();
    const paidByTxHash = new Map<string, string>();
    // Key: `${sellerPublicKey}|${assetCode}` -> exact BigInt stroops
    const expectedPaidStroopsBySellerAsset = new Map<string, bigint>();
    const invoiceById = new Map<string, StoredInvoice>();

    const recordViolation = (v: Omit<InvariantViolation, 'id'>) => {
      violations.push({ id: `invio_${randomUUID().slice(0, 12)}`, ...v });
    };

    // Single O(N) pass over invoices for both balance and ownership checks.
    for (const inv of invoices) {
      invoiceById.set(inv.id, inv);

      if (inv.sellerPublicKey) {
        sellers.add(inv.sellerPublicKey);
      }

      if (checkOwnership) {
        if (!inv.sellerPublicKey || !STELLAR_KEY_RE.test(inv.sellerPublicKey)) {
          recordViolation({
            domain: 'OWNERSHIP',
            severity: 'critical',
            code: 'OWNERSHIP_INVALID_SELLER_KEY',
            entityId: inv.id,
            message: `Invoice ${inv.id} has missing or malformed Stellar seller public key.`,
            details: { invoiceId: inv.id },
          });
        }
      }

      if (checkBalance) {
        const stroops = parseExactStroops(inv.amount);
        if (stroops === null) {
          recordViolation({
            domain: 'BALANCE',
            severity: 'critical',
            code: 'BALANCE_STROOP_PRECISION_VIOLATION',
            entityId: inv.id,
            message: `Invoice ${inv.id} amount (${String(inv.amount)}) violates Stellar 7-decimal stroop precision.`,
            details: { invoiceId: inv.id, amount: inv.amount, assetCode: inv.assetCode },
          });
        } else if (stroops <= 0n) {
          recordViolation({
            domain: 'BALANCE',
            severity: 'critical',
            code: 'BALANCE_NON_POSITIVE_AMOUNT',
            entityId: inv.id,
            message: `Invoice ${inv.id} has non-positive amount (${inv.amount}).`,
            details: { invoiceId: inv.id, amount: inv.amount, assetCode: inv.assetCode },
          });
        }

        if (inv.status === 'PAID') {
          if (!inv.paymentTxHash || !TX_HASH_RE.test(inv.paymentTxHash)) {
            recordViolation({
              domain: 'BALANCE',
              severity: 'critical',
              code: 'BALANCE_PAID_MISSING_TX_HASH',
              entityId: inv.id,
              message: `PAID invoice ${inv.id} lacks a valid 64-hex Stellar settlement transaction hash.`,
              details: { invoiceId: inv.id, paymentTxHash: inv.paymentTxHash ?? null },
            });
          } else {
            const normalizedHash = inv.paymentTxHash.toLowerCase();
            const existingInvoiceId = paidByTxHash.get(normalizedHash);
            if (existingInvoiceId && existingInvoiceId !== inv.id) {
              recordViolation({
                domain: 'BALANCE',
                severity: 'critical',
                code: 'BALANCE_DUPLICATE_SETTLEMENT_TX',
                entityId: inv.id,
                message: `Transaction hash ${normalizedHash} is recorded as settlement for multiple invoices (${existingInvoiceId} and ${inv.id}).`,
                details: {
                  txHash: normalizedHash,
                  firstInvoiceId: existingInvoiceId,
                  duplicateInvoiceId: inv.id,
                },
              });
            } else {
              paidByTxHash.set(normalizedHash, inv.id);
            }
          }

          if (stroops !== null && stroops > 0n && inv.sellerPublicKey) {
            const key = `${inv.sellerPublicKey}|${inv.assetCode}`;
            expectedPaidStroopsBySellerAsset.set(
              key,
              (expectedPaidStroopsBySellerAsset.get(key) ?? 0n) + stroops
            );
          }
        }
      }
    }

    // Balance conservation check against storage.getInvoiceStats(seller) — O(S).
    if (checkBalance) {
      for (const seller of sellers) {
        const statsRows = await this.storage.getInvoiceStats(seller);
        const observedByAsset = new Map<string, bigint | null>();

        for (const stat of statsRows) {
          const revMap = stat.revenue_by_asset ?? {};
          for (const [assetCode, revenue] of Object.entries(revMap)) {
            const parsed = parseExactStroops(revenue);
            const prev = observedByAsset.get(assetCode);
            if (parsed === null || prev === null) {
              observedByAsset.set(assetCode, null);
            } else {
              observedByAsset.set(assetCode, (prev ?? 0n) + parsed);
            }
          }
        }

        // Check all assets seen in either stats or PAID invoices for this seller.
        const sellerAssets = new Set<string>(observedByAsset.keys());
        for (const key of expectedPaidStroopsBySellerAsset.keys()) {
          if (key.startsWith(`${seller}|`)) {
            sellerAssets.add(key.slice(seller.length + 1));
          }
        }

        for (const assetCode of sellerAssets) {
          const expectedStroops = expectedPaidStroopsBySellerAsset.get(`${seller}|${assetCode}`) ?? 0n;
          const observedStroops = observedByAsset.has(assetCode) ? observedByAsset.get(assetCode)! : 0n;
          if (observedStroops === null || observedStroops !== expectedStroops) {
            recordViolation({
              domain: 'BALANCE',
              severity: 'critical',
              code: 'BALANCE_STATS_CONSERVATION_DRIFT',
              entityId: seller,
              message: `Aggregated revenue for seller ${seller.slice(0, 6)}… (${assetCode}) does not match sum of PAID invoices.`,
              details: {
                assetCode,
                expectedStroops: expectedStroops.toString(),
                observedStroops: observedStroops?.toString() ?? 'INVALID',
              },
            });
          }
        }
      }
    }

    // Optional Stellar account minimum-reserve solvency check — O(A).
    let accountsScanned = 0;
    if (checkBalance && this.accountBalanceProvider) {
      const accounts = await this.accountBalanceProvider();
      accountsScanned = accounts.length;
      for (const acct of accounts) {
        const minReserve = computeMinimumReserveStroops(acct.subentryCount, acct.baseReserveStroops, {
          numSponsoring: acct.numSponsoring,
          numSponsored: acct.numSponsored,
        });
        const sellingLiabilities = acct.sellingLiabilitiesStroops ?? 0n;
        const effectiveBalance = acct.nativeBalanceStroops - sellingLiabilities;
        if (effectiveBalance < minReserve) {
          recordViolation({
            domain: 'BALANCE',
            severity: 'critical',
            code: 'BALANCE_ACCOUNT_RESERVE_BREACH',
            entityId: acct.accountId,
            message: `Stellar account ${acct.accountId.slice(0, 6)}… effective balance (${effectiveBalance} stroops) is below minimum reserve (${minReserve} stroops).`,
            details: {
              nativeBalanceStroops: acct.nativeBalanceStroops.toString(),
              sellingLiabilitiesStroops: sellingLiabilities.toString(),
              effectiveBalanceStroops: effectiveBalance.toString(),
              minimumReserveStroops: minReserve.toString(),
              subentryCount: acct.subentryCount,
              numSponsoring: acct.numSponsoring ?? 0,
              numSponsored: acct.numSponsored ?? 0,
            },
          });
        }
      }
    }

    // Ownership transfer consistency checks — O(T).
    let transfersScanned = 0;
    if (checkOwnership && this.ownershipSnapshotProvider) {
      const snapshot = await this.ownershipSnapshotProvider();
      transfersScanned = snapshot.transfers.length;
      const pendingByResource = new Map<string, OwnershipTransferRecord[]>();
      const latestAcceptedByResource = new Map<string, OwnershipTransferRecord>();

      for (const tr of snapshot.transfers) {
        if (tr.currentOwnerId === tr.targetOwnerId) {
          recordViolation({
            domain: 'OWNERSHIP',
            severity: 'critical',
            code: 'OWNERSHIP_SELF_TRANSFER_RECORD',
            entityId: tr.resourceId,
            message: `Ownership transfer ${tr.id} has identical source and target owner.`,
            details: { transferId: tr.id, resourceId: tr.resourceId },
          });
        }

        if (tr.status === 'PENDING_ACCEPTANCE') {
          const list = pendingByResource.get(tr.resourceId) ?? [];
          list.push(tr);
          pendingByResource.set(tr.resourceId, list);

          if (tr.expiresAt.getTime() <= now.getTime()) {
            recordViolation({
              domain: 'OWNERSHIP',
              severity: 'warning',
              code: 'OWNERSHIP_EXPIRED_TRANSFER_UNRESOLVED',
              entityId: tr.resourceId,
              message: `Ownership transfer ${tr.id} passed expiresAt (${tr.expiresAt.toISOString()}) while still PENDING_ACCEPTANCE.`,
              details: { transferId: tr.id, expiresAt: tr.expiresAt.toISOString() },
            });
          }
        }

        if (tr.status === 'ACCEPTED') {
          const prev = latestAcceptedByResource.get(tr.resourceId);
          const curTs = (tr.acceptedAt ?? tr.createdAt).getTime();
          const prevTs = prev ? (prev.acceptedAt ?? prev.createdAt).getTime() : -1;
          if (!prev || curTs >= prevTs) {
            latestAcceptedByResource.set(tr.resourceId, tr);
          }
        }
      }

      for (const [resourceId, pendingList] of pendingByResource.entries()) {
        if (pendingList.length > 1) {
          recordViolation({
            domain: 'OWNERSHIP',
            severity: 'critical',
            code: 'OWNERSHIP_CONFLICTING_PENDING_TRANSFERS',
            entityId: resourceId,
            message: `Resource ${resourceId} has ${pendingList.length} concurrent PENDING_ACCEPTANCE transfers.`,
            details: {
              resourceId,
              transferIds: pendingList.map((t) => t.id),
            },
          });
        }
      }

      for (const [resourceId, accepted] of latestAcceptedByResource.entries()) {
        const registeredOwner = snapshot.resourceOwners.get(resourceId);
        if (registeredOwner && registeredOwner !== accepted.targetOwnerId) {
          recordViolation({
            domain: 'OWNERSHIP',
            severity: 'critical',
            code: 'OWNERSHIP_OWNER_DRIFT',
            entityId: resourceId,
            message: `Registered owner for ${resourceId} disagrees with latest ACCEPTED transfer ${accepted.id}.`,
            details: {
              resourceId,
              transferId: accepted.id,
            },
          });
        }
      }

      for (const [resourceId, ownerId] of snapshot.resourceOwners.entries()) {
        const invoice = invoiceById.get(resourceId);
        if (invoice && invoice.sellerPublicKey !== ownerId) {
          recordViolation({
            domain: 'OWNERSHIP',
            severity: 'critical',
            code: 'OWNERSHIP_INVOICE_OWNER_MISMATCH',
            entityId: resourceId,
            message: `Invoice ${resourceId} sellerPublicKey does not match registered resource owner.`,
            details: { invoiceId: resourceId },
          });
        }
      }
    }

    const critical = violations.filter((v) => v.severity === 'critical').length;
    const warning = violations.filter((v) => v.severity === 'warning').length;
    const balance = violations.filter((v) => v.domain === 'BALANCE').length;
    const ownership = violations.filter((v) => v.domain === 'OWNERSHIP').length;
    const status: InvariantMonitorStatus =
      critical > 0 ? 'critical' : warning > 0 ? 'warning' : 'healthy';

    const report: InvariantSweepReport = {
      sweepId: `invsweep_${randomUUID().slice(0, 12)}`,
      timestamp: now.toISOString(),
      status,
      durationMs: Math.max(0, Date.now() - started),
      attempts: attemptNumber,
      correlationId,
      domainsChecked,
      scanned: {
        invoices: invoices.length,
        sellers: sellers.size,
        transfers: transfersScanned,
        accounts: accountsScanned,
      },
      counts: {
        total: violations.length,
        critical,
        warning,
        balance,
        ownership,
      },
      violations,
    };

    this.recordHistory(report);

    metrics.recordOperation({
      operation: 'ops.invariant_monitor.sweep',
      actor_type: options.actor ? 'maintainer' : 'system',
      result: status === 'critical' ? 'failure' : 'success',
      latency_ms: report.durationMs,
      correlation_id: correlationId ?? report.sweepId,
      error_code: status === 'critical' ? 'INVARIANT_VIOLATION_DETECTED' : undefined,
      metadata: {
        sweepId: report.sweepId,
        status: report.status,
        counts: report.counts,
        scanned: report.scanned,
      },
    });

    if (violations.length > 0) {
      this.audit.recordEvent({
        action: 'MAINTAINER_ACTION',
        actor: { type: options.actor ? 'maintainer' : 'system', id: options.actor?.id ?? 'invariant-monitor' },
        scope: { entityType: 'system', entityId: report.sweepId },
        reason: `Invariant monitor detected ${violations.length} violation(s) (${critical} critical, ${warning} warning)`,
        metadata: {
          sweepId: report.sweepId,
          status: report.status,
          counts: report.counts,
          codes: [...new Set(violations.map((v) => v.code))],
        },
        correlationId,
      });
    }

    return report;
  }

  /**
   * Executes a monitoring sweep with bounded exponential backoff retries on
   * transient storage or provider errors. Authorization errors fail immediately.
   */
  public async runSweepWithRetry(options: InvariantRetryOptions = {}): Promise<InvariantSweepReport> {
    if (options.actor) {
      assertInvariantMonitorAccess(options.actor);
    }

    const maxRetries = Math.max(0, Math.min(5, options.maxRetries ?? 2));
    const baseDelayMs = Math.max(0, Math.min(10_000, options.baseDelayMs ?? 100));
    let attempt = 0;
    let lastError: unknown;

    while (attempt <= maxRetries) {
      attempt++;
      try {
        return await this.runSweep(options, attempt);
      } catch (err) {
        if (
          err instanceof UnauthorizedInvariantMonitorError ||
          err instanceof InvariantMonitorUnavailableError
        ) {
          throw err;
        }
        lastError = err;
        if (attempt <= maxRetries) {
          const delay = baseDelayMs * 2 ** (attempt - 1);
          if (delay > 0) await this.sleep(delay);
        }
      }
    }

    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }

  /** Returns the bounded ring buffer of recent sweep reports (newest first). */
  public getRecentReports(limit = 20): InvariantSweepReport[] {
    const safeLimit = Math.max(1, Math.min(this.maxHistory, Math.floor(limit) || 20));
    return this.history.slice(-safeLimit).reverse();
  }

  public getLatestReport(): InvariantSweepReport | null {
    return this.history.length > 0 ? this.history[this.history.length - 1]! : null;
  }

  private recordHistory(report: InvariantSweepReport): void {
    if (this.history.length >= this.maxHistory) {
      this.history.shift();
    }
    this.history.push(report);
  }
}

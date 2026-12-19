/**
 * Invariant Checks for Balance, Ownership, and Entitlement Transitions (Issue #280).
 *
 * Provides a rigorous mathematical and domain invariant verification engine
 * that enforces safety rules across all financial, authority, and permission
 * state transitions in Inqutum.
 *
 * Core Invariant Domains:
 *  1. Balance Invariants:
 *     - Conservation of Value: debits equal credits plus fees (zero-sum ledger closure).
 *     - Stroop Precision: strictly integral stroops (1 XLM = 10,000,000 stroops); reject float rounding drift.
 *     - Solvency Guard: account balances must never drop below minimum reserve limits.
 *     - Settlement Completeness: invoices cannot mark PAID with insufficient verified amount.
 *
 *  2. Ownership Invariants:
 *     - Single Primary Owner: exactly one active owner per entity; no orphaned accounts.
 *     - Two-Step Handoff: initiator must be current owner; target must accept; self-nomination rejected.
 *     - Automatic Demotion: former owner stripped of sole ownership; demoted safely.
 *
 *  3. Entitlement Invariants:
 *     - Privilege Ceiling: callers cannot grant permissions exceeding their own tier.
 *     - Tenant Isolation: entitlement scopes strictly confined within entity boundary.
 *     - Monotonic Terminal States: terminal lifecycle states (PAID, CANCELLED, EXPIRED) are strictly immutable.
 */

import crypto from 'crypto';

export const STROOPS_PER_XLM = 10_000_000;
export const MAX_STELLAR_STROOPS = 9_223_372_036_854_775_807n;

/**
 * Strictly parses a decimal XLM/asset amount string (or integer stroop bigint)
 * into integral stroops (1 unit = 10_000_000 stroops) without float rounding drift.
 * Rejects sub-stroop (>7 decimals), negative/zero/non-numeric, and int64 overflow.
 */
export function parseExactStroops(amount: string | bigint): bigint {
  if (typeof amount === 'bigint') {
    if (amount <= 0n) {
      throw new InvariantViolationError({
        code: 'INVALID_TRANSFER_AMOUNT',
        message: 'Amount in stroops must be strictly positive.',
        domain: 'BALANCE',
      });
    }
    if (amount > MAX_STELLAR_STROOPS) {
      throw new InvariantViolationError({
        code: 'STROOP_OVERFLOW_REJECTED',
        message: `Amount exceeds Stellar signed 64-bit stroop maximum (${MAX_STELLAR_STROOPS}).`,
        domain: 'BALANCE',
      });
    }
    return amount;
  }

  const trimmed = typeof amount === 'string' ? amount.trim() : '';
  const match = /^(\d+)(?:\.(\d+))?$/.exec(trimmed);
  if (!match) {
    throw new InvariantViolationError({
      code: 'INVALID_TRANSFER_AMOUNT',
      message: `Invalid decimal amount '${String(amount)}'.`,
      domain: 'BALANCE',
    });
  }

  const whole = match[1];
  const frac = match[2] ?? '';
  if (frac.length > 7) {
    throw new InvariantViolationError({
      code: 'SUB_STROOP_PRECISION_REJECTED',
      message: `Amount '${trimmed}' exceeds 7 decimal places (sub-stroop precision rejected).`,
      domain: 'BALANCE',
      details: { decimals: frac.length },
    });
  }

  const stroops = BigInt(whole) * BigInt(STROOPS_PER_XLM) + BigInt(frac.padEnd(7, '0'));
  if (stroops <= 0n) {
    throw new InvariantViolationError({
      code: 'INVALID_TRANSFER_AMOUNT',
      message: 'Amount must be strictly greater than zero.',
      domain: 'BALANCE',
    });
  }
  if (stroops > MAX_STELLAR_STROOPS) {
    throw new InvariantViolationError({
      code: 'STROOP_OVERFLOW_REJECTED',
      message: `Amount exceeds Stellar signed 64-bit stroop maximum (${MAX_STELLAR_STROOPS}).`,
      domain: 'BALANCE',
    });
  }
  return stroops;
}

export type EntityLifecycleStatus = 'DRAFT' | 'PENDING' | 'PAID' | 'EXPIRED' | 'CANCELLED';

export type UserRoleTier = 'SUPER_ADMIN' | 'OWNER' | 'ADMIN' | 'COLLABORATOR' | 'VIEWER';

export const ROLE_HIERARCHY: Record<UserRoleTier, number> = {
  SUPER_ADMIN: 5,
  OWNER: 4,
  ADMIN: 3,
  COLLABORATOR: 2,
  VIEWER: 1,
};

export class InvariantViolationError extends Error {
  readonly code: string;
  readonly httpStatus: number;
  readonly domain: 'BALANCE' | 'OWNERSHIP' | 'ENTITLEMENT' | 'LIFECYCLE';
  readonly details: Record<string, unknown>;

  constructor(options: {
    code: string;
    message: string;
    domain: 'BALANCE' | 'OWNERSHIP' | 'ENTITLEMENT' | 'LIFECYCLE';
    httpStatus?: number;
    details?: Record<string, unknown>;
  }) {
    super(options.message);
    this.name = 'InvariantViolationError';
    this.code = options.code;
    this.domain = options.domain;
    this.httpStatus = options.httpStatus ?? 400;
    this.details = options.details ?? {};
  }
}

export interface BalanceTransitionInput {
  sourceAccountId: string;
  destinationAccountId: string;
  sourceBalanceStroops: bigint;
  destinationBalanceStroops: bigint;
  transferAmountStroops: bigint;
  feeStroops?: bigint;
  minimumReserveStroops?: bigint;
}

export interface BalanceTransitionResult {
  newSourceBalanceStroops: bigint;
  newDestinationBalanceStroops: bigint;
  feeCollectedStroops: bigint;
  netTransferStroops: bigint;
}

export interface OwnershipTransitionInput {
  entityId: string;
  currentOwnerId: string;
  targetOwnerId: string;
  actorId: string;
  actorRole: UserRoleTier;
  action: 'INITIATE' | 'ACCEPT' | 'CANCEL' | 'REJECT';
  transferStatus?: 'PENDING_ACCEPTANCE' | 'ACCEPTED' | 'CANCELLED' | 'REJECTED' | 'EXPIRED';
  expiresAt?: Date;
  now?: Date;
}

export interface EntitlementTransitionInput {
  actorId: string;
  actorRole: UserRoleTier;
  targetUserId: string;
  grantedRole: UserRoleTier;
  actorTenantId: string;
  targetTenantId: string;
}

export interface LifecycleTransitionInput {
  entityId: string;
  currentStatus: EntityLifecycleStatus;
  targetStatus: EntityLifecycleStatus;
  requiredAmountStroops?: bigint;
  settledAmountStroops?: bigint;
  actorRole?: UserRoleTier;
}

export class InvariantValidator {
  /**
   * Validates and executes a balance transition verifying conservation of funds,
   * non-negative bounds, and minimum reserve constraints.
   */
  static validateBalanceTransition(input: BalanceTransitionInput): BalanceTransitionResult {
    const fee = input.feeStroops ?? 0n;
    const minReserve = input.minimumReserveStroops ?? 0n;

    // 1. Validate positive amounts
    if (input.transferAmountStroops <= 0n) {
      throw new InvariantViolationError({
        code: 'INVALID_TRANSFER_AMOUNT',
        message: 'Transfer amount must be strictly positive in stroops.',
        domain: 'BALANCE',
        details: { amount: input.transferAmountStroops.toString() },
      });
    }

    if (fee < 0n) {
      throw new InvariantViolationError({
        code: 'INVALID_FEE_AMOUNT',
        message: 'Fee amount cannot be negative.',
        domain: 'BALANCE',
      });
    }

    // 2. Solvency and minimum reserve check
    const totalDeduction = input.transferAmountStroops + fee;
    if (input.sourceBalanceStroops < totalDeduction + minReserve) {
      throw new InvariantViolationError({
        code: 'INSUFFICIENT_FUNDS_OR_RESERVE_BREACH',
        message: 'Source balance cannot support transfer amount and reserve requirements.',
        domain: 'BALANCE',
        details: {
          current: input.sourceBalanceStroops.toString(),
          requiredDeduction: totalDeduction.toString(),
          minReserve: minReserve.toString(),
        },
      });
    }

    // 3. Prevent self-transfer loop corruptions and int64 destination overflow
    if (input.sourceAccountId === input.destinationAccountId) {
      throw new InvariantViolationError({
        code: 'SELF_TRANSFER_DISALLOWED',
        message: 'Source and destination accounts must be distinct.',
        domain: 'BALANCE',
      });
    }

    if (input.destinationBalanceStroops + input.transferAmountStroops > MAX_STELLAR_STROOPS) {
      throw new InvariantViolationError({
        code: 'STROOP_OVERFLOW_REJECTED',
        message: 'Destination balance would exceed signed 64-bit stroop maximum.',
        domain: 'BALANCE',
      });
    }

    const newSource = input.sourceBalanceStroops - totalDeduction;
    const newDest = input.destinationBalanceStroops + input.transferAmountStroops;

    // 4. Mathematical Invariant Check: Conservation of Value
    const netBefore = input.sourceBalanceStroops + input.destinationBalanceStroops;
    const netAfter = newSource + newDest + fee;
    if (netBefore !== netAfter) {
      throw new InvariantViolationError({
        code: 'CONSERVATION_OF_VALUE_VIOLATED',
        message: 'Total ledger value conservation check failed across transition.',
        domain: 'BALANCE',
      });
    }

    return {
      newSourceBalanceStroops: newSource,
      newDestinationBalanceStroops: newDest,
      feeCollectedStroops: fee,
      netTransferStroops: input.transferAmountStroops,
    };
  }

  /**
   * Validates ownership state transition invariants.
   */
  static validateOwnershipTransition(input: OwnershipTransitionInput): void {
    const now = input.now ?? new Date();

    if (!input.currentOwnerId || !input.targetOwnerId) {
      throw new InvariantViolationError({
        code: 'MISSING_OWNERSHIP_PARTIES',
        message: 'Both current owner and target owner identifiers are required.',
        domain: 'OWNERSHIP',
      });
    }

    if (input.currentOwnerId === input.targetOwnerId) {
      throw new InvariantViolationError({
        code: 'SELF_OWNERSHIP_TRANSFER_FORBIDDEN',
        message: 'Target owner cannot be identical to current owner.',
        domain: 'OWNERSHIP',
      });
    }

    switch (input.action) {
      case 'INITIATE': {
        // Initiator must be the verified current owner or SUPER_ADMIN
        const isCurrentOwner = input.actorId === input.currentOwnerId;
        const isSuperAdmin = input.actorRole === 'SUPER_ADMIN';
        if (!isCurrentOwner && !isSuperAdmin) {
          throw new InvariantViolationError({
            code: 'UNAUTHORIZED_OWNERSHIP_INITIATION',
            message: 'Only current owner or super admin can initiate ownership transfer.',
            domain: 'OWNERSHIP',
            httpStatus: 403,
          });
        }
        break;
      }

      case 'ACCEPT': {
        // Acceptor must strictly be the target owner
        if (input.actorId !== input.targetOwnerId) {
          throw new InvariantViolationError({
            code: 'UNAUTHORIZED_OWNERSHIP_ACCEPTOR',
            message: 'Only the nominated target owner can accept ownership transfer.',
            domain: 'OWNERSHIP',
            httpStatus: 403,
          });
        }

        // Must be in pending state
        if (input.transferStatus !== 'PENDING_ACCEPTANCE') {
          throw new InvariantViolationError({
            code: 'INVALID_TRANSFER_STATE',
            message: `Cannot accept transfer in status '${input.transferStatus}'.`,
            domain: 'OWNERSHIP',
          });
        }

        // Must not be expired
        if (input.expiresAt && input.expiresAt.getTime() <= now.getTime()) {
          throw new InvariantViolationError({
            code: 'OWNERSHIP_TRANSFER_EXPIRED',
            message: 'Ownership transfer request has expired.',
            domain: 'OWNERSHIP',
          });
        }
        break;
      }

      case 'CANCEL': {
        // Only current owner or super admin can cancel
        const isCurrentOwner = input.actorId === input.currentOwnerId;
        const isSuperAdmin = input.actorRole === 'SUPER_ADMIN';
        if (!isCurrentOwner && !isSuperAdmin) {
          throw new InvariantViolationError({
            code: 'UNAUTHORIZED_TRANSFER_CANCELLATION',
            message: 'Only the current owner or super admin can cancel transfer.',
            domain: 'OWNERSHIP',
            httpStatus: 403,
          });
        }
        break;
      }

      case 'REJECT': {
        // Only nominated target can reject
        if (input.actorId !== input.targetOwnerId) {
          throw new InvariantViolationError({
            code: 'UNAUTHORIZED_TRANSFER_REJECTION',
            message: 'Only the nominated target owner can decline the transfer.',
            domain: 'OWNERSHIP',
            httpStatus: 403,
          });
        }
        break;
      }
    }
  }

  /**
   * Validates entitlement and role delegation invariants.
   */
  static validateEntitlementTransition(input: EntitlementTransitionInput): void {
    // 1. Cross-tenant boundary invariant
    if (input.actorTenantId !== input.targetTenantId) {
      throw new InvariantViolationError({
        code: 'TENANT_BOUNDARY_BREACH',
        message: 'Entitlements cannot be granted across distinct tenant boundaries.',
        domain: 'ENTITLEMENT',
        httpStatus: 403,
      });
    }

    // 2. Privilege ceiling invariant
    const actorRank = ROLE_HIERARCHY[input.actorRole] ?? 0;
    const targetRank = ROLE_HIERARCHY[input.grantedRole] ?? 0;

    if (actorRank < targetRank) {
      throw new InvariantViolationError({
        code: 'PRIVILEGE_ESCALATION_FORBIDDEN',
        message: `Actor with role '${input.actorRole}' cannot grant higher role '${input.grantedRole}'.`,
        domain: 'ENTITLEMENT',
        httpStatus: 403,
      });
    }

    // Cannot self-promote
    if (input.actorId === input.targetUserId && targetRank > actorRank) {
      throw new InvariantViolationError({
        code: 'SELF_PROMOTION_FORBIDDEN',
        message: 'Users cannot self-elevate permissions.',
        domain: 'ENTITLEMENT',
        httpStatus: 403,
      });
    }
  }

  /**
   * Validates invoice lifecycle state transitions and terminal monotonicity.
   */
  static validateLifecycleTransition(input: LifecycleTransitionInput): void {
    const ALLOWED_TRANSITIONS: Record<EntityLifecycleStatus, EntityLifecycleStatus[]> = {
      DRAFT: ['DRAFT', 'PENDING', 'CANCELLED'],
      PENDING: ['PENDING', 'PAID', 'EXPIRED', 'CANCELLED'],
      PAID: ['PAID'],           // Terminal
      EXPIRED: ['EXPIRED'],     // Terminal
      CANCELLED: ['CANCELLED'], // Terminal
    };

    const allowed = ALLOWED_TRANSITIONS[input.currentStatus];
    if (!allowed || !allowed.includes(input.targetStatus)) {
      throw new InvariantViolationError({
        code: 'ILLEGAL_STATE_TRANSITION',
        message: `Illegal lifecycle transition from '${input.currentStatus}' to '${input.targetStatus}'. Terminal states cannot be reverted.`,
        domain: 'LIFECYCLE',
      });
    }

    // A settlement into PAID must be fully paid. Re-applying PAID to an invoice
    // that is already PAID settles nothing, so there is no balance to check.
    if (input.targetStatus === 'PAID' && input.currentStatus !== 'PAID') {
      const required = input.requiredAmountStroops ?? 0n;
      const settled = input.settledAmountStroops ?? 0n;
      if (settled < required || required <= 0n) {
        throw new InvariantViolationError({
          code: 'UNDERPAYMENT_SETTLEMENT_REJECTED',
          message: `Cannot transition invoice to PAID: settled stroops (${settled}) is less than required stroops (${required}).`,
          domain: 'BALANCE',
        });
      }
    }
  }
}

export interface LedgerTransferInput {
  idempotencyKey?: string;
  actorId: string;
  actorRole: UserRoleTier;
  sourceAccountId: string;
  destinationAccountId: string;
  transferAmountStroops: bigint;
  feeStroops?: bigint;
  /** Test/fault-injection hook invoked after mutation before commit to verify atomic rollback. */
  afterMutateHook?: () => void;
}

export interface LedgerTransferOutcome extends BalanceTransitionResult {
  replayed: boolean;
  totalSupplyStroops: bigint;
}

export interface AuditInvoiceRecord {
  id: string;
  status: EntityLifecycleStatus;
  amount: string;
  sellerPublicKey: string;
  paymentTxHash?: string;
  paidAt?: string;
}

export interface AuditPendingTransfer {
  resourceId: string;
  transferId: string;
  status: 'PENDING_ACCEPTANCE' | 'ACCEPTED' | 'CANCELLED' | 'REJECTED' | 'EXPIRED';
}

export interface BalanceOwnershipAuditReport {
  ok: boolean;
  attempts: number;
  checkedInvoices: number;
  violations: Array<{ code: string; domain: 'BALANCE' | 'OWNERSHIP'; message: string; entityId?: string }>;
}

/**
 * Stateful balance & ownership invariant ledger with atomic rollback,
 * idempotent retry deduplication, and role authorization (#518).
 */
export class BalanceOwnershipInvariantLedger {
  private readonly balances = new Map<string, bigint>();
  private readonly owners = new Map<string, string>();
  private readonly pendingTransfers = new Map<
    string,
    { currentOwnerId: string; targetOwnerId: string; expiresAt: Date }
  >();
  private readonly idempotencyStore = new Map<
    string,
    { fingerprint: string; outcome: LedgerTransferOutcome }
  >();
  private feePoolStroops = 0n;
  private totalSupplyStroops = 0n;

  constructor(private readonly minimumReserveStroops: bigint = 0n) {}

  seedAccount(accountId: string, initialBalanceStroops: bigint): void {
    if (!accountId) {
      throw new InvariantViolationError({
        code: 'MISSING_ACCOUNT_ID',
        message: 'Account ID is required.',
        domain: 'BALANCE',
      });
    }
    if (initialBalanceStroops < this.minimumReserveStroops) {
      throw new InvariantViolationError({
        code: 'INSUFFICIENT_FUNDS_OR_RESERVE_BREACH',
        message: 'Initial balance cannot be below minimum reserve.',
        domain: 'BALANCE',
      });
    }
    const prev = this.balances.get(accountId) ?? 0n;
    this.balances.set(accountId, initialBalanceStroops);
    this.totalSupplyStroops = this.totalSupplyStroops - prev + initialBalanceStroops;
  }

  getBalance(accountId: string): bigint {
    return this.balances.get(accountId) ?? 0n;
  }

  getTotalSupply(): bigint {
    return this.totalSupplyStroops;
  }

  getFeePool(): bigint {
    return this.feePoolStroops;
  }

  registerOwner(entityId: string, ownerId: string): void {
    if (!entityId || !ownerId) {
      throw new InvariantViolationError({
        code: 'MISSING_OWNERSHIP_PARTIES',
        message: 'Entity ID and owner ID are required.',
        domain: 'OWNERSHIP',
      });
    }
    this.owners.set(entityId, ownerId);
  }

  getOwner(entityId: string): string | undefined {
    return this.owners.get(entityId);
  }

  private assertGlobalConservation(): void {
    let sum = this.feePoolStroops;
    for (const bal of this.balances.values()) {
      if (bal < this.minimumReserveStroops) {
        throw new InvariantViolationError({
          code: 'INSUFFICIENT_FUNDS_OR_RESERVE_BREACH',
          message: 'Post-state account balance violated minimum reserve.',
          domain: 'BALANCE',
        });
      }
      sum += bal;
    }
    if (sum !== this.totalSupplyStroops) {
      throw new InvariantViolationError({
        code: 'CONSERVATION_OF_VALUE_VIOLATED',
        message: `Conservation invariant failed: expected ${this.totalSupplyStroops}, got ${sum}.`,
        domain: 'BALANCE',
      });
    }
  }

  executeTransfer(input: LedgerTransferInput): LedgerTransferOutcome {
    const isAuthorized =
      input.actorId === input.sourceAccountId ||
      input.actorRole === 'SUPER_ADMIN' ||
      input.actorRole === 'OWNER';
    if (!isAuthorized) {
      throw new InvariantViolationError({
        code: 'UNAUTHORIZED_BALANCE_ACTOR',
        message: `Actor '${input.actorId}' (${input.actorRole}) cannot debit '${input.sourceAccountId}'.`,
        domain: 'BALANCE',
        httpStatus: 403,
      });
    }

    const fee = input.feeStroops ?? 0n;
    const fingerprint = crypto
      .createHash('sha256')
      .update(`${input.sourceAccountId}|${input.destinationAccountId}|${input.transferAmountStroops}|${fee}`)
      .digest('hex');

    if (input.idempotencyKey) {
      const existing = this.idempotencyStore.get(input.idempotencyKey);
      if (existing) {
        if (existing.fingerprint !== fingerprint) {
          throw new InvariantViolationError({
            code: 'INVARIANT_IDEMPOTENCY_CONFLICT',
            message: `Idempotency key '${input.idempotencyKey}' reused with different transfer payload.`,
            domain: 'BALANCE',
            httpStatus: 409,
          });
        }
        return { ...existing.outcome, replayed: true };
      }
    }

    const snapshotBalances = new Map(this.balances);
    const snapshotFeePool = this.feePoolStroops;

    try {
      const srcBal = this.balances.get(input.sourceAccountId) ?? 0n;
      const dstBal = this.balances.get(input.destinationAccountId) ?? 0n;
      const result = InvariantValidator.validateBalanceTransition({
        sourceAccountId: input.sourceAccountId,
        destinationAccountId: input.destinationAccountId,
        sourceBalanceStroops: srcBal,
        destinationBalanceStroops: dstBal,
        transferAmountStroops: input.transferAmountStroops,
        feeStroops: fee,
        minimumReserveStroops: this.minimumReserveStroops,
      });

      this.balances.set(input.sourceAccountId, result.newSourceBalanceStroops);
      this.balances.set(input.destinationAccountId, result.newDestinationBalanceStroops);
      this.feePoolStroops += result.feeCollectedStroops;

      input.afterMutateHook?.();
      this.assertGlobalConservation();

      const outcome: LedgerTransferOutcome = {
        ...result,
        replayed: false,
        totalSupplyStroops: this.totalSupplyStroops,
      };
      if (input.idempotencyKey) {
        this.idempotencyStore.set(input.idempotencyKey, { fingerprint, outcome });
      }
      return outcome;
    } catch (error) {
      // Atomic rollback on any post-transition invariant violation
      this.balances.clear();
      for (const [k, v] of snapshotBalances) {
        this.balances.set(k, v);
      }
      this.feePoolStroops = snapshotFeePool;
      throw error;
    }
  }

  initiateOwnershipHandoff(params: {
    entityId: string;
    targetOwnerId: string;
    actorId: string;
    actorRole: UserRoleTier;
    ttlMs?: number;
    now?: Date;
  }): void {
    const currentOwnerId = this.owners.get(params.entityId);
    if (!currentOwnerId) {
      throw new InvariantViolationError({
        code: 'ORPHANED_ENTITY_OWNER',
        message: `Entity '${params.entityId}' has no registered primary owner.`,
        domain: 'OWNERSHIP',
      });
    }
    const existingPending = this.pendingTransfers.get(params.entityId);
    const now = params.now ?? new Date();
    if (existingPending && existingPending.expiresAt.getTime() > now.getTime()) {
      throw new InvariantViolationError({
        code: 'DUPLICATE_PENDING_OWNERSHIP_TRANSFER',
        message: `Entity '${params.entityId}' already has an active pending transfer.`,
        domain: 'OWNERSHIP',
        httpStatus: 409,
      });
    }

    InvariantValidator.validateOwnershipTransition({
      entityId: params.entityId,
      currentOwnerId,
      targetOwnerId: params.targetOwnerId,
      actorId: params.actorId,
      actorRole: params.actorRole,
      action: 'INITIATE',
      now,
    });

    this.pendingTransfers.set(params.entityId, {
      currentOwnerId,
      targetOwnerId: params.targetOwnerId,
      expiresAt: new Date(now.getTime() + (params.ttlMs ?? 3_600_000)),
    });
  }

  acceptOwnershipHandoff(params: {
    entityId: string;
    actorId: string;
    actorRole: UserRoleTier;
    now?: Date;
  }): string {
    const pending = this.pendingTransfers.get(params.entityId);
    const currentOwnerId = this.owners.get(params.entityId) ?? '';
    const now = params.now ?? new Date();
    if (!pending) {
      throw new InvariantViolationError({
        code: 'INVALID_TRANSFER_STATE',
        message: `No pending ownership transfer exists for '${params.entityId}'.`,
        domain: 'OWNERSHIP',
      });
    }

    InvariantValidator.validateOwnershipTransition({
      entityId: params.entityId,
      currentOwnerId,
      targetOwnerId: pending.targetOwnerId,
      actorId: params.actorId,
      actorRole: params.actorRole,
      action: 'ACCEPT',
      transferStatus: 'PENDING_ACCEPTANCE',
      expiresAt: pending.expiresAt,
      now,
    });

    this.owners.set(params.entityId, pending.targetOwnerId);
    this.pendingTransfers.delete(params.entityId);
    return pending.targetOwnerId;
  }
}

/**
 * Audits persisted invoice balances and ownership records with bounded transient
 * read retry (#518).
 */
export async function auditStorageBalanceAndOwnership(
  fetchSnapshot: () => Promise<{
    invoices: AuditInvoiceRecord[];
    pendingTransfers?: AuditPendingTransfer[];
  }>,
  options: { actorRole: UserRoleTier; maxRetries?: number }
): Promise<BalanceOwnershipAuditReport> {
  if (!['SUPER_ADMIN', 'OWNER', 'ADMIN'].includes(options.actorRole)) {
    throw new InvariantViolationError({
      code: 'UNAUTHORIZED_INVARIANT_AUDIT',
      message: `Role '${options.actorRole}' is not authorized to run invariant audits.`,
      domain: 'OWNERSHIP',
      httpStatus: 403,
    });
  }

  const maxRetries = Math.max(0, options.maxRetries ?? 2);
  let snapshot: { invoices: AuditInvoiceRecord[]; pendingTransfers?: AuditPendingTransfer[] } | undefined;
  let attempts = 0;
  while (attempts <= maxRetries) {
    attempts++;
    try {
      snapshot = await fetchSnapshot();
      break;
    } catch (err) {
      if (attempts > maxRetries) throw err;
    }
  }

  const invoices = snapshot?.invoices ?? [];
  const pendingTransfers = snapshot?.pendingTransfers ?? [];
  const violations: BalanceOwnershipAuditReport['violations'] = [];
  const seenTxHashes = new Set<string>();

  for (const inv of invoices) {
    if (!inv.sellerPublicKey || inv.sellerPublicKey.trim().length === 0) {
      violations.push({
        code: 'MISSING_OWNERSHIP_PARTIES',
        domain: 'OWNERSHIP',
        entityId: inv.id,
        message: `Invoice '${inv.id}' is missing a valid sellerPublicKey owner.`,
      });
    }

    try {
      parseExactStroops(inv.amount);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const code = err instanceof InvariantViolationError ? err.code : 'INVALID_TRANSFER_AMOUNT';
      violations.push({ code, domain: 'BALANCE', entityId: inv.id, message: msg });
    }

    if (inv.status === 'PAID') {
      if (!inv.paymentTxHash || !inv.paidAt) {
        violations.push({
          code: 'INCOMPLETE_SETTLEMENT_RECORD',
          domain: 'BALANCE',
          entityId: inv.id,
          message: `PAID invoice '${inv.id}' is missing paymentTxHash or paidAt.`,
        });
      } else if (seenTxHashes.has(inv.paymentTxHash)) {
        violations.push({
          code: 'DUPLICATE_SETTLEMENT_TX_HASH',
          domain: 'BALANCE',
          entityId: inv.id,
          message: `Duplicate settlement txHash '${inv.paymentTxHash}' on invoice '${inv.id}'.`,
        });
      } else {
        seenTxHashes.add(inv.paymentTxHash);
      }
    }
  }

  const pendingPerResource = new Map<string, number>();
  for (const tr of pendingTransfers) {
    if (tr.status === 'PENDING_ACCEPTANCE') {
      pendingPerResource.set(tr.resourceId, (pendingPerResource.get(tr.resourceId) ?? 0) + 1);
    }
  }
  for (const [resourceId, count] of pendingPerResource) {
    if (count > 1) {
      violations.push({
        code: 'DUPLICATE_PENDING_OWNERSHIP_TRANSFER',
        domain: 'OWNERSHIP',
        entityId: resourceId,
        message: `Resource '${resourceId}' has ${count} concurrent PENDING_ACCEPTANCE transfers.`,
      });
    }
  }

  return {
    ok: violations.length === 0,
    attempts,
    checkedInvoices: invoices.length,
    violations,
  };
}

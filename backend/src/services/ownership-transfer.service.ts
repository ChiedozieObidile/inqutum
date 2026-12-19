/**
 * Safe Ownership Transfer Service (Issue #300).
 *
 * Coordinates the multi-step lifecycle of ownership reassignment:
 *  1. Initiation with TTL and secret token.
 *  2. Verification and authorization gating.
 *  3. Pending state management with automatic/lazy expiration.
 *  4. Secure acceptance and atomic owner transition.
 *  5. Cancellation, rejection, and recovery paths.
 *
 * Time Complexity:
 *  - O(1) for initiate, accept, cancel, reject, and lookup operations.
 * Space Complexity:
 *  - O(T) where T is the number of active/historical transfer records.
 */

import crypto from 'crypto';
import {
  OwnershipTransferRecord,
  InitiateTransferInput,
  OwnershipTransferNotFoundError,
  UnauthorizedTransferError,
  UnauthorizedAcceptorError,
  SelfTransferForbiddenError,
  PendingTransferExistsError,
  OwnershipTransferExpiredError,
  InvalidTransferStateError,
  InvalidTargetOwnerError,
} from '../domain/ownership-transfer';
import { InvariantValidator } from '../domain/state-invariants';

export interface OwnershipTransferAuditEntry {
  id: string;
  timestamp: string;
  type: string;
  transferId: string;
  resourceType: string;
  resourceId: string;
  actorId: string;
  details: Record<string, unknown>;
}

export interface OwnershipTransferAuditCallback {
  (event: {
    type: string;
    transferId: string;
    resourceType: string;
    resourceId: string;
    actorId: string;
    details: Record<string, unknown>;
  }): void;
}

export class OwnershipTransferService {
  private transfers = new Map<string, OwnershipTransferRecord>();
  private activePendingByResource = new Map<string, string>(); // resourceId -> transferId
  private tokenIndex = new Map<string, string>(); // transferToken -> transferId
  private resourceOwners = new Map<string, string>(); // resourceId -> currentOwnerId
  private auditHistory: OwnershipTransferAuditEntry[] = [];
  private acceptIdempotency = new Map<
    string,
    { transferId: string; acceptorId: string; record: OwnershipTransferRecord }
  >();
  private readonly now: () => Date;

  constructor(
    private readonly auditCallback?: OwnershipTransferAuditCallback,
    private readonly defaultTtlMs = 48 * 60 * 60 * 1000, // 48 hours
    now?: () => Date
  ) {
    this.now = now ?? (() => new Date());
  }

  /**
   * Set or seed the known owner of a resource for authorization testing and runtime verification.
   */
  public registerResourceOwner(resourceId: string, ownerId: string): void {
    this.resourceOwners.set(resourceId, ownerId);
  }

  /**
   * Retrieve the current registered owner of a resource.
   */
  public getResourceOwner(resourceId: string): string | undefined {
    return this.resourceOwners.get(resourceId);
  }

  /**
   * Initiates a safe ownership transfer with pending acceptance and expiry.
   *
   * Time Complexity: O(1)
   */
  public initiateTransfer(input: InitiateTransferInput): OwnershipTransferRecord {
    // 1. Authorization: verify initiator is the current owner
    const registeredOwner = this.resourceOwners.get(input.resourceId);
    if (registeredOwner && registeredOwner !== input.currentOwnerId) {
      throw new UnauthorizedTransferError(
        `Actor '${input.currentOwnerId}' is not the current owner of ${input.resourceType} '${input.resourceId}'.`
      );
    }

    // 2. Self-transfer guard
    if (input.currentOwnerId === input.targetOwnerId) {
      throw new SelfTransferForbiddenError();
    }

    // 3. Target owner validation
    if (!input.targetOwnerId || input.targetOwnerId.trim().length === 0) {
      throw new InvalidTargetOwnerError('Target owner ID or Stellar public key is required.');
    }

    // Defense-in-depth invariant validation (#518)
    InvariantValidator.validateOwnershipTransition({
      entityId: input.resourceId,
      currentOwnerId: input.currentOwnerId,
      targetOwnerId: input.targetOwnerId,
      actorId: input.currentOwnerId,
      actorRole: 'OWNER',
      action: 'INITIATE',
    });

    // 4. Check for existing pending transfer for this resource
    const nowDate = this.now();
    const existingTransferId = this.activePendingByResource.get(input.resourceId);
    if (existingTransferId) {
      const existing = this.transfers.get(existingTransferId);
      if (existing && existing.status === 'PENDING_ACCEPTANCE') {
        // Evaluate expiry lazily (boundary-inclusive: now >= expiresAt)
        if (nowDate.getTime() >= existing.expiresAt.getTime()) {
          existing.status = 'EXPIRED';
          this.activePendingByResource.delete(input.resourceId);
          this.emitAudit('OWNERSHIP_TRANSFER_EXPIRED', existing, 'system', {});
        } else {
          throw new PendingTransferExistsError(existingTransferId);
        }
      }
    }

    // 5. Generate record with cryptographically secure token
    const id = crypto.randomUUID();
    const transferToken = crypto.randomBytes(32).toString('hex');
    const ttlMs = input.ttlMs && input.ttlMs > 0 ? input.ttlMs : this.defaultTtlMs;
    const expiresAt = new Date(nowDate.getTime() + ttlMs);

    const record: OwnershipTransferRecord = {
      id,
      resourceType: input.resourceType,
      resourceId: input.resourceId,
      currentOwnerId: input.currentOwnerId,
      targetOwnerId: input.targetOwnerId,
      targetOwnerEmail: input.targetOwnerEmail?.toLowerCase().trim(),
      transferToken,
      status: 'PENDING_ACCEPTANCE',
      reason: input.reason || 'Ownership transfer requested by owner.',
      createdAt: nowDate,
      expiresAt,
      previousOwnerRolePostTransfer: input.previousOwnerRolePostTransfer || 'ADMIN',
    };

    // Store records and indexes
    this.transfers.set(id, record);
    this.activePendingByResource.set(input.resourceId, id);
    this.tokenIndex.set(transferToken, id);
    if (!this.resourceOwners.has(input.resourceId)) {
      this.resourceOwners.set(input.resourceId, input.currentOwnerId);
    }

    this.emitAudit('OWNERSHIP_TRANSFER_INITIATED', record, input.currentOwnerId, {
      targetOwnerId: input.targetOwnerId,
      expiresAt: expiresAt.toISOString(),
    });

    return record;
  }

  /**
   * Accepts a pending ownership transfer using the transfer ID or secret token.
   * Atomically reassigns ownership to the nominated target owner.
   *
   * Time Complexity: O(1)
   */
  public acceptTransfer(
    transferIdOrToken: string,
    acceptorId: string,
    options?: { idempotencyKey?: string }
  ): OwnershipTransferRecord {
    const transfer = this.findTransferByIdOrToken(transferIdOrToken);
    if (!transfer) {
      throw new OwnershipTransferNotFoundError(transferIdOrToken);
    }

    const idempotencyKey =
      typeof options?.idempotencyKey === 'string' && options.idempotencyKey.trim().length > 0
        ? options.idempotencyKey.trim()
        : undefined;
    if (idempotencyKey) {
      const cached = this.acceptIdempotency.get(idempotencyKey);
      if (cached) {
        if (cached.transferId === transfer.id && cached.acceptorId === acceptorId) {
          return cached.record;
        }
        throw new InvalidTransferStateError(transfer.status);
      }
    }

    // 1. Authorization: Only the nominated target owner can accept
    if (transfer.targetOwnerId !== acceptorId) {
      throw new UnauthorizedAcceptorError(
        `Actor '${acceptorId}' is not the nominated target owner for this transfer.`
      );
    }

    // 2. Status validation
    if (transfer.status !== 'PENDING_ACCEPTANCE') {
      throw new InvalidTransferStateError(transfer.status);
    }

    // 3. Expiry check (boundary-inclusive)
    const nowDate = this.now();
    if (nowDate.getTime() >= transfer.expiresAt.getTime()) {
      transfer.status = 'EXPIRED';
      this.activePendingByResource.delete(transfer.resourceId);
      this.emitAudit('OWNERSHIP_TRANSFER_EXPIRED', transfer, acceptorId, {});
      throw new OwnershipTransferExpiredError();
    }

    // 4. Stale-owner guard: verify resource owner has not changed out-of-band
    const currentRegisteredOwner = this.resourceOwners.get(transfer.resourceId);
    if (currentRegisteredOwner && currentRegisteredOwner !== transfer.currentOwnerId) {
      throw new UnauthorizedTransferError(
        `Initiator '${transfer.currentOwnerId}' is no longer the current owner of ${transfer.resourceType} '${transfer.resourceId}'.`
      );
    }

    // 5. Atomic execution: reassign owner
    const previousOwnerId = transfer.currentOwnerId;
    transfer.status = 'ACCEPTED';
    transfer.acceptedAt = nowDate;
    this.resourceOwners.set(transfer.resourceId, transfer.targetOwnerId);
    this.activePendingByResource.delete(transfer.resourceId);

    this.emitAudit('OWNERSHIP_TRANSFER_ACCEPTED', transfer, acceptorId, {
      previousOwnerId,
      newOwnerId: transfer.targetOwnerId,
      previousOwnerRole: transfer.previousOwnerRolePostTransfer,
    });

    if (idempotencyKey) {
      this.acceptIdempotency.set(idempotencyKey, {
        transferId: transfer.id,
        acceptorId,
        record: transfer,
      });
    }

    return transfer;
  }

  /**
   * Cancels a pending ownership transfer. Can only be performed by the current owner.
   *
   * Time Complexity: O(1)
   */
  public cancelTransfer(transferId: string, actorId: string, reason?: string): OwnershipTransferRecord {
    const transfer = this.transfers.get(transferId);
    if (!transfer) {
      throw new OwnershipTransferNotFoundError(transferId);
    }

    // Authorization: Only the current owner can cancel
    if (transfer.currentOwnerId !== actorId) {
      throw new UnauthorizedTransferError(
        `Only the current owner ('${transfer.currentOwnerId}') can cancel this ownership transfer.`
      );
    }

    if (transfer.status !== 'PENDING_ACCEPTANCE') {
      throw new InvalidTransferStateError(transfer.status);
    }

    const nowDate = this.now();
    if (nowDate.getTime() >= transfer.expiresAt.getTime()) {
      transfer.status = 'EXPIRED';
      this.activePendingByResource.delete(transfer.resourceId);
      this.emitAudit('OWNERSHIP_TRANSFER_EXPIRED', transfer, actorId, {});
      throw new OwnershipTransferExpiredError();
    }

    transfer.status = 'CANCELLED';
    transfer.cancelledAt = nowDate;
    this.activePendingByResource.delete(transfer.resourceId);

    this.emitAudit('OWNERSHIP_TRANSFER_CANCELLED', transfer, actorId, {
      reason: reason || 'Cancelled by current owner',
    });

    return transfer;
  }

  /**
   * Declines a pending ownership transfer. Can only be performed by the nominated target owner.
   *
   * Time Complexity: O(1)
   */
  public rejectTransfer(transferId: string, actorId: string, reason?: string): OwnershipTransferRecord {
    const transfer = this.transfers.get(transferId);
    if (!transfer) {
      throw new OwnershipTransferNotFoundError(transferId);
    }

    // Authorization: Only the nominated target owner can decline
    if (transfer.targetOwnerId !== actorId) {
      throw new UnauthorizedAcceptorError(
        `Only the nominated target owner ('${transfer.targetOwnerId}') can decline this transfer.`
      );
    }

    if (transfer.status !== 'PENDING_ACCEPTANCE') {
      throw new InvalidTransferStateError(transfer.status);
    }

    const nowDate = this.now();
    if (nowDate.getTime() >= transfer.expiresAt.getTime()) {
      transfer.status = 'EXPIRED';
      this.activePendingByResource.delete(transfer.resourceId);
      this.emitAudit('OWNERSHIP_TRANSFER_EXPIRED', transfer, actorId, {});
      throw new OwnershipTransferExpiredError();
    }

    transfer.status = 'REJECTED';
    transfer.rejectedAt = nowDate;
    this.activePendingByResource.delete(transfer.resourceId);

    this.emitAudit('OWNERSHIP_TRANSFER_REJECTED', transfer, actorId, {
      reason: reason || 'Declined by nominee',
    });

    return transfer;
  }

  /**
   * Retries an expired, cancelled, or rejected ownership transfer by issuing a
   * fresh transfer record and token while preserving audit linkage.
   *
   * Time Complexity: O(1)
   */
  public retryTransfer(
    transferId: string,
    actorId: string,
    options: { ttlMs?: number; reason?: string } = {}
  ): OwnershipTransferRecord {
    const previous = this.getTransfer(transferId);
    if (!previous) {
      throw new OwnershipTransferNotFoundError(transferId);
    }

    const currentOwner = this.resourceOwners.get(previous.resourceId) ?? previous.currentOwnerId;
    if (currentOwner !== actorId) {
      throw new UnauthorizedTransferError(
        `Actor '${actorId}' is not the current owner of ${previous.resourceType} '${previous.resourceId}'.`
      );
    }

    if (previous.status === 'PENDING_ACCEPTANCE' || previous.status === 'ACCEPTED') {
      throw new InvalidTransferStateError(previous.status);
    }

    const retried = this.initiateTransfer({
      resourceType: previous.resourceType,
      resourceId: previous.resourceId,
      currentOwnerId: actorId,
      targetOwnerId: previous.targetOwnerId,
      targetOwnerEmail: previous.targetOwnerEmail,
      reason: options.reason || `Retry of transfer ${previous.id}: ${previous.reason}`,
      ttlMs: options.ttlMs,
      previousOwnerRolePostTransfer: previous.previousOwnerRolePostTransfer,
    });

    retried.retryOfTransferId = previous.id;

    this.emitAudit('OWNERSHIP_TRANSFER_RETRIED', retried, actorId, {
      previousTransferId: previous.id,
      previousStatus: previous.status,
      expiresAt: retried.expiresAt.toISOString(),
    });

    return retried;
  }

  /**
   * Queries the recorded ownership transfer audit history.
   */
  public getAuditHistory(filter?: {
    resourceId?: string;
    transferId?: string;
    actorId?: string;
  }): OwnershipTransferAuditEntry[] {
    return this.auditHistory.filter((entry) => {
      if (filter?.resourceId && entry.resourceId !== filter.resourceId) return false;
      if (filter?.transferId && entry.transferId !== filter.transferId) return false;
      if (filter?.actorId && entry.actorId !== filter.actorId) return false;
      return true;
    });
  }

  /**
   * Fetches an ownership transfer record by ID with lazy expiry resolution.
   *
   * Time Complexity: O(1)
   */
  public getTransfer(transferId: string): OwnershipTransferRecord | undefined {
    const transfer = this.transfers.get(transferId);
    if (!transfer) return undefined;

    if (transfer.status === 'PENDING_ACCEPTANCE' && this.now().getTime() >= transfer.expiresAt.getTime()) {
      transfer.status = 'EXPIRED';
      this.activePendingByResource.delete(transfer.resourceId);
      this.emitAudit('OWNERSHIP_TRANSFER_EXPIRED', transfer, 'system', {});
    }

    return transfer;
  }

  /**
   * Returns a read-only point-in-time snapshot of registered resource owners and
   * all transfer records for invariant monitoring (#464).
   *
   * Time Complexity: O(R + T)
   */
  public getOwnershipSnapshot(): {
    resourceOwners: Map<string, string>;
    transfers: OwnershipTransferRecord[];
  } {
    return {
      resourceOwners: new Map(this.resourceOwners),
      transfers: Array.from(this.transfers.values()),
    };
  }

  /**
   * Sweeps all active pending transfers and transitions any overdue records to
   * `EXPIRED`, releasing their resource locks.
   */
  public expirePendingTransfers(): OwnershipTransferRecord[] {
    const expired: OwnershipTransferRecord[] = [];
    const nowMs = this.now().getTime();

    for (const [resourceId, transferId] of Array.from(this.activePendingByResource.entries())) {
      const record = this.transfers.get(transferId);
      if (!record) {
        this.activePendingByResource.delete(resourceId);
        continue;
      }
      if (record.status === 'PENDING_ACCEPTANCE' && nowMs >= record.expiresAt.getTime()) {
        record.status = 'EXPIRED';
        this.activePendingByResource.delete(resourceId);
        this.emitAudit('OWNERSHIP_TRANSFER_EXPIRED', record, 'system', {});
        expired.push(record);
      }
    }

    return expired;
  }

  /**
   * Lists all transfer history for a given resource.
   *
   * Time Complexity: O(T)
   */
  public listTransfers(resourceId: string): OwnershipTransferRecord[] {
    const results: OwnershipTransferRecord[] = [];
    const nowMs = this.now().getTime();

    for (const record of this.transfers.values()) {
      if (record.resourceId === resourceId) {
        if (record.status === 'PENDING_ACCEPTANCE' && nowMs >= record.expiresAt.getTime()) {
          record.status = 'EXPIRED';
          this.activePendingByResource.delete(resourceId);
        }
        results.push(record);
      }
    }

    return results.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  }

  private findTransferByIdOrToken(idOrToken: string): OwnershipTransferRecord | undefined {
    if (this.transfers.has(idOrToken)) {
      return this.transfers.get(idOrToken);
    }
    const idFromToken = this.tokenIndex.get(idOrToken);
    if (idFromToken) {
      return this.transfers.get(idFromToken);
    }
    return undefined;
  }

  private emitAudit(
    type: string,
    record: OwnershipTransferRecord,
    actorId: string,
    details: Record<string, unknown>
  ): void {
    const entry: OwnershipTransferAuditEntry = {
      id: crypto.randomUUID(),
      timestamp: this.now().toISOString(),
      type,
      transferId: record.id,
      resourceType: record.resourceType,
      resourceId: record.resourceId,
      actorId,
      details,
    };
    this.auditHistory.push(entry);

    if (this.auditCallback) {
      this.auditCallback({
        type,
        transferId: record.id,
        resourceType: record.resourceType,
        resourceId: record.resourceId,
        actorId,
        details,
      });
    }
  }
}

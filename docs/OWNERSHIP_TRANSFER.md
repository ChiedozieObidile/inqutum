# Safe Ownership Transfer with Pending Acceptance and Expiry (#300)

## Overview & Goal
Instantaneous single-step ownership reassignment exposes accounts and organizations to severe risks: typographical destination errors, lost key access, or social engineering immediately lead to permanent account lockout. The Safe Ownership Transfer module implements an industry-standard two-step transfer pattern with cryptographic token gating, pending acceptance, and automated time-based expiry.

---

## Transfer Handshake Lifecycle

```
[Current Owner] -- initiateTransfer() --> [Status: PENDING_ACCEPTANCE]
                                                  |
                 +--------------------------------+-------------------------------+
                 |                                |                               |
                 v (TTL Exceeded)                 v (Owner Cancels)               v (Nominee Rejects)
        [Status: EXPIRED]                [Status: CANCELLED]             [Status: REJECTED]
                 |                                |                               |
                 +--------------------------------+-------------------------------+
                                                  |
                                                  v (Nominee Accepts within TTL)
                                         [Status: ACCEPTED]
                                                  |
                                         (Atomic Role Swap:
                                          Nominee -> OWNER
                                          Original Owner -> ADMIN)
```

---

## Security Guarantees & Invariants

1. **Two-Step Authorization**:
   - Only the verified current `OWNER` can initiate or cancel an ownership transfer.
   - Only the nominated `targetOwnerId` can accept or decline the transfer.
2. **Self-Transfer Guard**:
   - Initiators cannot nominate their own address.
3. **Time-Bounded Expiration**:
   - Transfers carry an explicit `expiresAt` timestamp (default: 48 hours).
   - Once expired, acceptance calls are rejected with `OwnershipTransferExpiredError` (HTTP 410).
4. **Single Active Pending Transfer**:
   - Resources can have at most one active `PENDING_ACCEPTANCE` transfer at a time.
5. **Atomic Role Reassignment & Demotion**:
   - Upon acceptance, the nominee is promoted to `OWNER`.
   - The original owner is atomically reassigned to `ADMIN` (or configured post-transfer role), preventing orphaned accounts.

---

## Operational Edge Cases & Recovery / Rollback Behavior

| Operational Scenario | Impact / System Behavior | Recovery & Rollback Path |
|---|---|---|
| **Owner accidentally nominates wrong wallet address** | Transfer is in `PENDING_ACCEPTANCE` state. Nominee does not possess key to accept. | Current owner executes `cancelTransfer(transferId)`. State transitions to `CANCELLED`. Ownership remains uninterrupted with current owner. |
| **Nominee is unresponsive / abandons invitation** | Transfer remains pending until TTL expires. | Service evaluates expiry lazily. After 48h, transfer transitions to `EXPIRED`. Active pending slot clears, allowing owner to re-initiate. |
| **Nominee declines transfer** | Nominee calls `rejectTransfer(transferId)`. | State transitions to `REJECTED`. Owner is notified via audit trail, ownership remains unchanged. |
| **Unauthorized actor attempts acceptance** | Attacker intercepts transfer ID and attempts `acceptTransfer()`. | Rejected with `UnauthorizedAcceptorError` (HTTP 403). Transfer remains pending for genuine nominee. |
| **Database or network failure during acceptance** | Acceptance transaction fails mid-flight. | Handshake is atomic in-transaction; rolls back completely to `PENDING_ACCEPTANCE`. Nominee can safely retry acceptance. |
| **Expired, cancelled, or rejected transfer needs re-issuance** | Prior transfer is in terminal `EXPIRED`, `CANCELLED`, or `REJECTED` state. | Current owner calls `retryTransfer(transferId, actorId)` (or `POST /api/ops/ownership-transfers/:id/retry`) to issue a fresh transfer with a new token and TTL linked via `retryOfTransferId`. |

---

## Audit History & Ops API
- `OwnershipTransferService.getAuditHistory({ resourceId?, transferId?, actorId? })` returns chronological audit entries for `OWNERSHIP_TRANSFER_INITIATED`, `OWNERSHIP_TRANSFER_ACCEPTED`, `OWNERSHIP_TRANSFER_CANCELLED`, `OWNERSHIP_TRANSFER_REJECTED`, `OWNERSHIP_TRANSFER_EXPIRED`, and `OWNERSHIP_TRANSFER_RETRIED`.
- Admin-authenticated HTTP endpoints under `/api/ops/ownership-transfers`:
  - `POST /api/ops/ownership-transfers`
  - `POST /api/ops/ownership-transfers/:id/accept`
  - `POST /api/ops/ownership-transfers/:id/cancel`
  - `POST /api/ops/ownership-transfers/:id/reject`
  - `POST /api/ops/ownership-transfers/:id/retry`
  - `GET /api/ops/ownership-transfers/:resourceId/history`

---

## Complexity Analysis & Hardening Semantics (#538)
- **Boundary-Inclusive Expiry**: A transfer expires whenever `now >= expiresAt` across `acceptTransfer`, `cancelTransfer`, `rejectTransfer`, `getTransfer`, `listTransfers`, and `expirePendingTransfers()`. Expired transfers cannot be cancelled or rejected (`OwnershipTransferExpiredError`, HTTP `410`).
- **Stale-Owner Guard**: Before committing acceptance, `acceptTransfer` verifies the registered resource owner still matches `transfer.currentOwnerId`, failing closed (`403 UnauthorizedTransferError`) if ownership changed out-of-band.
- **Idempotent Acceptance**: Passing `idempotencyKey` (or `Idempotency-Key` header on `POST /api/ops/ownership-transfers/:id/accept`) safely replays the accepted transfer record without duplicating audit entries; reusing the key for a different transfer or acceptor fails with `409 InvalidTransferStateError`.
- **Bulk Expiry Sweep**: `OwnershipTransferService.expirePendingTransfers()` transitions all overdue pending transfers to `EXPIRED` and releases their resource locks.
- **Rollback / Re-Transfer**: Because role reassignment is atomic, rolling back an accepted transfer requires initiating a new two-step transfer from the new owner back to the prior owner (who retains `ADMIN` access by default).
- **Time Complexity**: $O(1)$ for initiate, accept, cancel, reject, and lookup operations; $O(P)$ for bulk sweep over pending locks.
- **Space Complexity**: $O(T)$ where $T$ is the number of transfer records.

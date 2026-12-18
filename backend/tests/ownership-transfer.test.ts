import { after, before, describe, it, beforeEach } from 'node:test';
import assert from 'node:assert';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import express from 'express';
import { OwnershipTransferService } from '../src/services/ownership-transfer.service';
import { createOpsRouter } from '../src/routes/ops.routes';
import {
  SelfTransferForbiddenError,
  UnauthorizedTransferError,
  UnauthorizedAcceptorError,
  PendingTransferExistsError,
  OwnershipTransferExpiredError,
  InvalidTransferStateError,
  InvalidTargetOwnerError,
  OwnershipTransferNotFoundError,
} from '../src/domain/ownership-transfer';

describe('Safe Ownership Transfer (#300)', () => {
  let service: OwnershipTransferService;
  let auditLogs: Array<{ type: string; actorId: string; details: any }> = [];

  const OWNER_ALICE = 'G_ALICE_111111111111111111111111111111111111111111111111111';
  const NOMINEE_BOB = 'G_BOB_222222222222222222222222222222222222222222222222222';
  const ATTACKER_EVE = 'G_EVE_333333333333333333333333333333333333333333333333333';
  const ORG_ID = 'org-quittance-main';

  beforeEach(() => {
    auditLogs = [];
    service = new OwnershipTransferService((event) => {
      auditLogs.push(event);
    });
    service.registerResourceOwner(ORG_ID, OWNER_ALICE);
  });

  it('normal path: two-step transfer initiation and acceptance transfers ownership cleanly', () => {
    // 1. Alice initiates transfer to Bob
    const transfer = service.initiateTransfer({
      resourceType: 'ORGANIZATION',
      resourceId: ORG_ID,
      currentOwnerId: OWNER_ALICE,
      targetOwnerId: NOMINEE_BOB,
      targetOwnerEmail: 'bob@example.com',
      reason: 'Company restructuring',
    });

    assert.strictEqual(transfer.status, 'PENDING_ACCEPTANCE');
    assert.strictEqual(transfer.currentOwnerId, OWNER_ALICE);
    assert.strictEqual(transfer.targetOwnerId, NOMINEE_BOB);
    assert.ok(transfer.transferToken.length >= 32);
    // Resource owner is still Alice while pending
    assert.strictEqual(service.getResourceOwner(ORG_ID), OWNER_ALICE);

    // 2. Bob accepts transfer
    const accepted = service.acceptTransfer(transfer.id, NOMINEE_BOB);
    assert.strictEqual(accepted.status, 'ACCEPTED');
    assert.ok(accepted.acceptedAt);

    // 3. Ownership is now transferred to Bob
    assert.strictEqual(service.getResourceOwner(ORG_ID), NOMINEE_BOB);

    // Audit logs verify lifecycle
    assert.strictEqual(auditLogs.length, 2);
    assert.strictEqual(auditLogs[0].type, 'OWNERSHIP_TRANSFER_INITIATED');
    assert.strictEqual(auditLogs[1].type, 'OWNERSHIP_TRANSFER_ACCEPTED');
    assert.strictEqual(auditLogs[1].details.newOwnerId, NOMINEE_BOB);
  });

  it('acceptance via secret transfer token succeeds', () => {
    const transfer = service.initiateTransfer({
      resourceType: 'ORGANIZATION',
      resourceId: ORG_ID,
      currentOwnerId: OWNER_ALICE,
      targetOwnerId: NOMINEE_BOB,
      reason: 'Token based invite',
    });

    // Accept via token string
    const accepted = service.acceptTransfer(transfer.transferToken, NOMINEE_BOB);
    assert.strictEqual(accepted.id, transfer.id);
    assert.strictEqual(accepted.status, 'ACCEPTED');
    assert.strictEqual(service.getResourceOwner(ORG_ID), NOMINEE_BOB);
  });

  it('self-transfer guard: rejects transfer when target is identical to current owner', () => {
    assert.throws(
      () =>
        service.initiateTransfer({
          resourceType: 'ORGANIZATION',
          resourceId: ORG_ID,
          currentOwnerId: OWNER_ALICE,
          targetOwnerId: OWNER_ALICE,
          reason: 'Invalid self transfer',
        }),
      (err: any) => {
        assert.ok(err instanceof SelfTransferForbiddenError);
        assert.strictEqual(err.code, 'SELF_TRANSFER_FORBIDDEN');
        return true;
      }
    );
  });

  it('authorization path: non-owner cannot initiate ownership transfer', () => {
    assert.throws(
      () =>
        service.initiateTransfer({
          resourceType: 'ORGANIZATION',
          resourceId: ORG_ID,
          currentOwnerId: ATTACKER_EVE, // Eve is not registered owner
          targetOwnerId: NOMINEE_BOB,
          reason: 'Unauthorized attempt',
        }),
      (err: any) => {
        assert.ok(err instanceof UnauthorizedTransferError);
        assert.strictEqual(err.code, 'UNAUTHORIZED_OWNERSHIP_OPERATION');
        assert.strictEqual(err.httpStatus, 403);
        return true;
      }
    );
  });

  it('authorization path: unauthorized third party cannot accept transfer', () => {
    const transfer = service.initiateTransfer({
      resourceType: 'ORGANIZATION',
      resourceId: ORG_ID,
      currentOwnerId: OWNER_ALICE,
      targetOwnerId: NOMINEE_BOB,
      reason: 'Valid nomination',
    });

    // Eve attempts to accept
    assert.throws(
      () => service.acceptTransfer(transfer.id, ATTACKER_EVE),
      (err: any) => {
        assert.ok(err instanceof UnauthorizedAcceptorError);
        assert.strictEqual(err.code, 'UNAUTHORIZED_ACCEPTOR');
        assert.strictEqual(err.httpStatus, 403);
        return true;
      }
    );

    // Organization owner remains Alice
    assert.strictEqual(service.getResourceOwner(ORG_ID), OWNER_ALICE);
  });

  it('expiry path: transfer past TTL automatically expires and rejects acceptance', async () => {
    // 10ms short TTL
    const transfer = service.initiateTransfer({
      resourceType: 'ORGANIZATION',
      resourceId: ORG_ID,
      currentOwnerId: OWNER_ALICE,
      targetOwnerId: NOMINEE_BOB,
      reason: 'Expiring transfer',
      ttlMs: 15,
    });

    // Wait for TTL to expire
    await new Promise((r) => setTimeout(r, 25));

    assert.throws(
      () => service.acceptTransfer(transfer.id, NOMINEE_BOB),
      (err: any) => {
        assert.ok(err instanceof OwnershipTransferExpiredError);
        assert.strictEqual(err.code, 'TRANSFER_EXPIRED');
        assert.strictEqual(err.httpStatus, 410);
        return true;
      }
    );

    const record = service.getTransfer(transfer.id);
    assert.strictEqual(record?.status, 'EXPIRED');
    assert.strictEqual(service.getResourceOwner(ORG_ID), OWNER_ALICE);
  });

  it('cancellation path: owner can cancel pending transfer before acceptance', () => {
    const transfer = service.initiateTransfer({
      resourceType: 'ORGANIZATION',
      resourceId: ORG_ID,
      currentOwnerId: OWNER_ALICE,
      targetOwnerId: NOMINEE_BOB,
      reason: 'Change of mind',
    });

    const cancelled = service.cancelTransfer(transfer.id, OWNER_ALICE, 'Mistaken nomination');
    assert.strictEqual(cancelled.status, 'CANCELLED');
    assert.ok(cancelled.cancelledAt);

    // Bob can no longer accept
    assert.throws(
      () => service.acceptTransfer(transfer.id, NOMINEE_BOB),
      (err: any) => {
        assert.ok(err instanceof InvalidTransferStateError);
        assert.strictEqual(err.code, 'INVALID_TRANSFER_STATE');
        return true;
      }
    );
  });

  it('rejection path: nominee can decline pending transfer', () => {
    const transfer = service.initiateTransfer({
      resourceType: 'ORGANIZATION',
      resourceId: ORG_ID,
      currentOwnerId: OWNER_ALICE,
      targetOwnerId: NOMINEE_BOB,
      reason: 'Offered position',
    });

    const rejected = service.rejectTransfer(transfer.id, NOMINEE_BOB, 'Cannot take responsibility');
    assert.strictEqual(rejected.status, 'REJECTED');
    assert.ok(rejected.rejectedAt);

    // Resource remains with Alice
    assert.strictEqual(service.getResourceOwner(ORG_ID), OWNER_ALICE);
  });

  it('prevents multiple concurrent pending transfers on the same resource', () => {
    service.initiateTransfer({
      resourceType: 'ORGANIZATION',
      resourceId: ORG_ID,
      currentOwnerId: OWNER_ALICE,
      targetOwnerId: NOMINEE_BOB,
      reason: 'First nomination',
    });

    // Second transfer before first is resolved
    assert.throws(
      () =>
        service.initiateTransfer({
          resourceType: 'ORGANIZATION',
          resourceId: ORG_ID,
          currentOwnerId: OWNER_ALICE,
          targetOwnerId: ATTACKER_EVE,
          reason: 'Second nomination',
        }),
      (err: any) => {
        assert.ok(err instanceof PendingTransferExistsError);
        assert.strictEqual(err.code, 'PENDING_TRANSFER_EXISTS');
        return true;
      }
    );
  });

  it('input validation: rejects blank or empty target owner ID', () => {
    assert.throws(
      () =>
        service.initiateTransfer({
          resourceType: 'ORGANIZATION',
          resourceId: ORG_ID,
          currentOwnerId: OWNER_ALICE,
          targetOwnerId: '   ',
          reason: 'Blank target',
        }),
      (err: any) => {
        assert.ok(err instanceof InvalidTargetOwnerError);
        return true;
      }
    );
  });

  it('retry path & audit history: owner can retry expired/cancelled transfer and query audit history', async () => {
    const expired = service.initiateTransfer({
      resourceType: 'ORGANIZATION',
      resourceId: ORG_ID,
      currentOwnerId: OWNER_ALICE,
      targetOwnerId: NOMINEE_BOB,
      reason: 'Initial attempt',
      ttlMs: 10,
    });

    await new Promise((r) => setTimeout(r, 20));

    // Non-owner cannot retry
    assert.throws(
      () => service.retryTransfer(expired.id, ATTACKER_EVE),
      (err: any) => err instanceof UnauthorizedTransferError
    );

    // Owner retries expired transfer
    const retried = service.retryTransfer(expired.id, OWNER_ALICE, { ttlMs: 60_000 });
    assert.strictEqual(retried.status, 'PENDING_ACCEPTANCE');
    assert.strictEqual(retried.retryOfTransferId, expired.id);
    assert.notStrictEqual(retried.id, expired.id);

    // Cannot retry while still PENDING_ACCEPTANCE
    assert.throws(
      () => service.retryTransfer(retried.id, OWNER_ALICE),
      (err: any) => err instanceof InvalidTransferStateError
    );

    // Accept and verify audit history
    service.acceptTransfer(retried.id, NOMINEE_BOB);
    const history = service.getAuditHistory({ resourceId: ORG_ID });
    const types = history.map((h) => h.type);
    assert.ok(types.includes('OWNERSHIP_TRANSFER_INITIATED'));
    assert.ok(types.includes('OWNERSHIP_TRANSFER_EXPIRED'));
    assert.ok(types.includes('OWNERSHIP_TRANSFER_RETRIED'));
    assert.ok(types.includes('OWNERSHIP_TRANSFER_ACCEPTED'));
  });

  it('enforces boundary expiry (now === expiresAt) across accept, cancel, reject, and bulk sweep (#538)', () => {
    let nowMs = Date.parse('2026-10-01T00:00:00.000Z');
    const clockAudit: Array<{ type: string; actorId: string }> = [];
    const svc = new OwnershipTransferService(
      (evt) => clockAudit.push({ type: evt.type, actorId: evt.actorId }),
      10_000,
      () => new Date(nowMs)
    );
    svc.registerResourceOwner('org-boundary', OWNER_ALICE);

    const t1 = svc.initiateTransfer({
      resourceType: 'ORGANIZATION',
      resourceId: 'org-boundary',
      currentOwnerId: OWNER_ALICE,
      targetOwnerId: NOMINEE_BOB,
      reason: 'Boundary test 1',
    });

    // Advance exactly to expiresAt (now === expiresAt -> expired!)
    nowMs += 10_000;
    assert.throws(
      () => svc.cancelTransfer(t1.id, OWNER_ALICE),
      (err: any) => err instanceof OwnershipTransferExpiredError
    );

    const t2 = svc.initiateTransfer({
      resourceType: 'ORGANIZATION',
      resourceId: 'org-boundary',
      currentOwnerId: OWNER_ALICE,
      targetOwnerId: NOMINEE_BOB,
      reason: 'Boundary test 2',
    });
    nowMs += 10_000;
    assert.throws(
      () => svc.rejectTransfer(t2.id, NOMINEE_BOB),
      (err: any) => err instanceof OwnershipTransferExpiredError
    );

    // Bulk sweep expires pending transfers across resources
    svc.registerResourceOwner('org-sweep-1', OWNER_ALICE);
    svc.registerResourceOwner('org-sweep-2', OWNER_ALICE);
    const s1 = svc.initiateTransfer({
      resourceType: 'ORGANIZATION',
      resourceId: 'org-sweep-1',
      currentOwnerId: OWNER_ALICE,
      targetOwnerId: NOMINEE_BOB,
      reason: 'Sweep 1',
      ttlMs: 5_000,
    });
    const s2 = svc.initiateTransfer({
      resourceType: 'ORGANIZATION',
      resourceId: 'org-sweep-2',
      currentOwnerId: OWNER_ALICE,
      targetOwnerId: NOMINEE_BOB,
      reason: 'Sweep 2',
      ttlMs: 20_000,
    });
    nowMs += 5_000;
    const swept = svc.expirePendingTransfers();
    assert.strictEqual(swept.length, 1);
    assert.strictEqual(swept[0].id, s1.id);
    assert.strictEqual(svc.getTransfer(s1.id)?.status, 'EXPIRED');
    assert.strictEqual(svc.getTransfer(s2.id)?.status, 'PENDING_ACCEPTANCE');
  });

  it('guards against stale owner changes and supports idempotent accept retries (#538)', () => {
    const staleTransfer = service.initiateTransfer({
      resourceType: 'ORGANIZATION',
      resourceId: ORG_ID,
      currentOwnerId: OWNER_ALICE,
      targetOwnerId: NOMINEE_BOB,
      reason: 'Before out-of-band owner swap',
    });

    // Out-of-band owner change makes initiator stale
    service.registerResourceOwner(ORG_ID, ATTACKER_EVE);
    assert.throws(
      () => service.acceptTransfer(staleTransfer.id, NOMINEE_BOB),
      (err: any) => err instanceof UnauthorizedTransferError && err.httpStatus === 403
    );

    // Fresh transfer with idempotent acceptance
    const org2 = 'org-idempotent';
    service.registerResourceOwner(org2, OWNER_ALICE);
    const t = service.initiateTransfer({
      resourceType: 'ORGANIZATION',
      resourceId: org2,
      currentOwnerId: OWNER_ALICE,
      targetOwnerId: NOMINEE_BOB,
      reason: 'Idempotent accept test',
    });

    const a1 = service.acceptTransfer(t.id, NOMINEE_BOB, { idempotencyKey: 'accept-idem-1' });
    const auditCountAfterAccept = service.getAuditHistory({ transferId: t.id }).length;
    const a2 = service.acceptTransfer(t.id, NOMINEE_BOB, { idempotencyKey: 'accept-idem-1' });
    assert.strictEqual(a2.id, a1.id);
    assert.strictEqual(a2.status, 'ACCEPTED');
    assert.strictEqual(service.getAuditHistory({ transferId: t.id }).length, auditCountAfterAccept);

    // Reusing key for different transfer or acceptor fails with InvalidTransferStateError (409)
    assert.throws(
      () => service.acceptTransfer(staleTransfer.id, NOMINEE_BOB, { idempotencyKey: 'accept-idem-1' }),
      (err: any) => err instanceof InvalidTransferStateError && err.httpStatus === 409
    );

    assert.throws(
      () => service.acceptTransfer('missing-id', NOMINEE_BOB),
      (err: any) => err instanceof OwnershipTransferNotFoundError
    );
  });
});

describe('Ownership Transfer HTTP routes (#538)', () => {
  const ADMIN = 'ownership-admin-token';
  const OWNER_A = 'G_HTTP_OWNER_A';
  const TARGET_B = 'G_HTTP_TARGET_B';
  let server: Server;
  let base: string;
  let transfers: OwnershipTransferService;

  before(async () => {
    transfers = new OwnershipTransferService();
    transfers.registerResourceOwner('org-http-1', OWNER_A);
    const app = express();
    app.use(express.json());
    app.use('/api', (req, res, next) =>
      createOpsRouter({
        storage: {} as any,
        adminToken: ADMIN,
        approvals: null,
        capabilities: null,
        recoveryRunner: { runChecks: async () => ({ ok: true }) } as any,
        ownershipTransfers: transfers,
      })(req, res, next)
    );
    server = app.listen(0);
    await new Promise((resolve) => server.once('listening', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/ops/ownership-transfers`;
  });

  after(() => new Promise((resolve) => server.close(resolve)));

  it('supports initiate, idempotent accept, cancel, reject, retry, and history endpoints', async () => {
    const initRes = await fetch(base, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${ADMIN}` },
      body: JSON.stringify({
        resourceType: 'ORGANIZATION',
        resourceId: 'org-http-1',
        currentOwnerId: OWNER_A,
        targetOwnerId: TARGET_B,
        reason: 'HTTP lifecycle',
      }),
    });
    assert.strictEqual(initRes.status, 201);
    const initJson = (await initRes.json()) as any;
    const id1 = initJson.data.id;

    // Cancel and retry
    const cancelRes = await fetch(`${base}/${id1}/cancel`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${ADMIN}` },
      body: JSON.stringify({ actorId: OWNER_A, reason: 'Testing cancel' }),
    });
    assert.strictEqual(cancelRes.status, 200);

    const retryRes = await fetch(`${base}/${id1}/retry`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${ADMIN}` },
      body: JSON.stringify({ actorId: OWNER_A, ttlMs: 60_000 }),
    });
    assert.strictEqual(retryRes.status, 201);
    const id2 = ((await retryRes.json()) as any).data.id;

    // Idempotent accept via Idempotency-Key header
    const acc1 = await fetch(`${base}/${id2}/accept`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${ADMIN}`,
        'idempotency-key': 'http-own-idem-1',
      },
      body: JSON.stringify({ acceptorId: TARGET_B }),
    });
    assert.strictEqual(acc1.status, 200);

    const acc2 = await fetch(`${base}/${id2}/accept`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${ADMIN}`,
        'idempotency-key': 'http-own-idem-1',
      },
      body: JSON.stringify({ acceptorId: TARGET_B }),
    });
    assert.strictEqual(acc2.status, 200);

    // History
    const histRes = await fetch(`${base}/org-http-1/history`, {
      headers: { authorization: `Bearer ${ADMIN}` },
    });
    assert.strictEqual(histRes.status, 200);
    const histJson = (await histRes.json()) as any;
    assert.strictEqual(histJson.data.transfers.length, 2);
    assert.ok(histJson.data.auditHistory.length >= 4);

    // Error mapping (403 on unauthorized reject)
    transfers.registerResourceOwner('org-http-2', OWNER_A);
    const init2 = await fetch(base, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${ADMIN}` },
      body: JSON.stringify({
        resourceType: 'ORGANIZATION',
        resourceId: 'org-http-2',
        currentOwnerId: OWNER_A,
        targetOwnerId: TARGET_B,
        reason: 'Reject test',
      }),
    });
    const id3 = ((await init2.json()) as any).data.id;
    const badReject = await fetch(`${base}/${id3}/reject`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${ADMIN}` },
      body: JSON.stringify({ actorId: OWNER_A }),
    });
    assert.strictEqual(badReject.status, 403);
    const okReject = await fetch(`${base}/${id3}/reject`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${ADMIN}` },
      body: JSON.stringify({ actorId: TARGET_B, reason: 'No thanks' }),
    });
    assert.strictEqual(okReject.status, 200);
  });
});

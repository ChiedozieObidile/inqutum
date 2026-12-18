import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  auditStorageBalanceAndOwnership,
  BalanceOwnershipInvariantLedger,
  InvariantViolationError,
  MAX_STELLAR_STROOPS,
  parseExactStroops,
} from '../src/domain/state-invariants.ts';

describe('Balance and ownership invariant ledger & storage audit (#518)', () => {
  it('parses exact stroop amounts and rejects sub-stroop precision or int64 overflow', () => {
    assert.equal(parseExactStroops('1.5'), 15_000_000n);
    assert.equal(parseExactStroops('0.0000001'), 1n);
    assert.equal(parseExactStroops(MAX_STELLAR_STROOPS), MAX_STELLAR_STROOPS);

    assert.throws(() => parseExactStroops('1.12345678'), (err: unknown) => {
      assert.ok(err instanceof InvariantViolationError);
      assert.equal(err.code, 'SUB_STROOP_PRECISION_REJECTED');
      return true;
    });
    assert.throws(() => parseExactStroops('0'), (err: unknown) => {
      assert.ok(err instanceof InvariantViolationError);
      assert.equal(err.code, 'INVALID_TRANSFER_AMOUNT');
      return true;
    });
    assert.throws(() => parseExactStroops('-5'), (err: unknown) => {
      assert.ok(err instanceof InvariantViolationError);
      assert.equal(err.code, 'INVALID_TRANSFER_AMOUNT');
      return true;
    });
    assert.throws(() => parseExactStroops(MAX_STELLAR_STROOPS + 1n), (err: unknown) => {
      assert.ok(err instanceof InvariantViolationError);
      assert.equal(err.code, 'STROOP_OVERFLOW_REJECTED');
      return true;
    });
  });

  it('enforces conservation of value, atomic rollback on fault, idempotent retry, and actor authorization', () => {
    const ledger = new BalanceOwnershipInvariantLedger(10_000_000n);
    ledger.seedAccount('alice', 100_000_000n);
    ledger.seedAccount('bob', 20_000_000n);

    // Normal path
    const first = ledger.executeTransfer({
      idempotencyKey: 'tx-1',
      actorId: 'alice',
      actorRole: 'OWNER',
      sourceAccountId: 'alice',
      destinationAccountId: 'bob',
      transferAmountStroops: 30_000_000n,
      feeStroops: 100n,
    });
    assert.equal(first.replayed, false);
    assert.equal(ledger.getBalance('alice'), 69_999_900n);
    assert.equal(ledger.getBalance('bob'), 50_000_000n);
    assert.equal(ledger.getFeePool(), 100n);
    assert.equal(ledger.getTotalSupply(), 120_000_000n);

    // Retry path (idempotent replay returns cached outcome without double-debiting)
    const replay = ledger.executeTransfer({
      idempotencyKey: 'tx-1',
      actorId: 'alice',
      actorRole: 'OWNER',
      sourceAccountId: 'alice',
      destinationAccountId: 'bob',
      transferAmountStroops: 30_000_000n,
      feeStroops: 100n,
    });
    assert.equal(replay.replayed, true);
    assert.equal(ledger.getBalance('alice'), 69_999_900n);

    // Conflicting idempotency key -> 409
    assert.throws(
      () =>
        ledger.executeTransfer({
          idempotencyKey: 'tx-1',
          actorId: 'alice',
          actorRole: 'OWNER',
          sourceAccountId: 'alice',
          destinationAccountId: 'bob',
          transferAmountStroops: 10_000_000n,
        }),
      (err: unknown) => err instanceof InvariantViolationError && err.code === 'INVARIANT_IDEMPOTENCY_CONFLICT' && err.httpStatus === 409
    );

    // Authorization path -> 403
    assert.throws(
      () =>
        ledger.executeTransfer({
          actorId: 'mallory',
          actorRole: 'VIEWER',
          sourceAccountId: 'alice',
          destinationAccountId: 'bob',
          transferAmountStroops: 10_000_000n,
        }),
      (err: unknown) => err instanceof InvariantViolationError && err.code === 'UNAUTHORIZED_BALANCE_ACTOR' && err.httpStatus === 403
    );

    // Failure + atomic rollback on post-mutation fault
    assert.throws(
      () =>
        ledger.executeTransfer({
          actorId: 'alice',
          actorRole: 'OWNER',
          sourceAccountId: 'alice',
          destinationAccountId: 'bob',
          transferAmountStroops: 10_000_000n,
          afterMutateHook: () => {
            throw new Error('simulated downstream ledger failure');
          },
        }),
      /simulated downstream ledger failure/
    );
    assert.equal(ledger.getBalance('alice'), 69_999_900n);
    assert.equal(ledger.getBalance('bob'), 50_000_000n);
  });

  it('enforces single-owner, non-duplicate pending transfer, and two-step ownership handoff', () => {
    const ledger = new BalanceOwnershipInvariantLedger();
    ledger.registerOwner('inv-1', 'owner-a');

    ledger.initiateOwnershipHandoff({
      entityId: 'inv-1',
      targetOwnerId: 'owner-b',
      actorId: 'owner-a',
      actorRole: 'OWNER',
    });

    // Duplicate pending transfer rejected
    assert.throws(
      () =>
        ledger.initiateOwnershipHandoff({
          entityId: 'inv-1',
          targetOwnerId: 'owner-c',
          actorId: 'owner-a',
          actorRole: 'OWNER',
        }),
      (err: unknown) => err instanceof InvariantViolationError && err.code === 'DUPLICATE_PENDING_OWNERSHIP_TRANSFER'
    );

    // Wrong acceptor rejected (403)
    assert.throws(
      () =>
        ledger.acceptOwnershipHandoff({
          entityId: 'inv-1',
          actorId: 'owner-c',
          actorRole: 'OWNER',
        }),
      (err: unknown) => err instanceof InvariantViolationError && err.code === 'UNAUTHORIZED_OWNERSHIP_ACCEPTOR' && err.httpStatus === 403
    );

    const newOwner = ledger.acceptOwnershipHandoff({
      entityId: 'inv-1',
      actorId: 'owner-b',
      actorRole: 'OWNER',
    });
    assert.equal(newOwner, 'owner-b');
    assert.equal(ledger.getOwner('inv-1'), 'owner-b');
  });

  it('audits invoice balances and ownership with transient retry and authorization guard', async () => {
    await assert.rejects(
      () => auditStorageBalanceAndOwnership(async () => ({ invoices: [] }), { actorRole: 'VIEWER' }),
      (err: unknown) => err instanceof InvariantViolationError && err.code === 'UNAUTHORIZED_INVARIANT_AUDIT' && err.httpStatus === 403
    );

    let calls = 0;
    const report = await auditStorageBalanceAndOwnership(
      async () => {
        calls++;
        if (calls === 1) throw new Error('transient ECONNRESET');
        return {
          invoices: [
            {
              id: 'ok-1',
              status: 'PAID',
              amount: '25.5',
              sellerPublicKey: 'GSELLER1',
              paymentTxHash: 'hash-1',
              paidAt: '2026-12-01T00:00:00Z',
            },
            {
              id: 'bad-1',
              status: 'PAID',
              amount: '1.12345678',
              sellerPublicKey: '',
              paymentTxHash: 'hash-1',
              paidAt: '2026-12-01T00:00:00Z',
            },
          ],
          pendingTransfers: [
            { resourceId: 'res-1', transferId: 't1', status: 'PENDING_ACCEPTANCE' },
            { resourceId: 'res-1', transferId: 't2', status: 'PENDING_ACCEPTANCE' },
          ],
        };
      },
      { actorRole: 'ADMIN', maxRetries: 2 }
    );

    assert.equal(report.attempts, 2);
    assert.equal(report.ok, false);
    const codes = report.violations.map((v) => v.code);
    assert.ok(codes.includes('MISSING_OWNERSHIP_PARTIES'));
    assert.ok(codes.includes('SUB_STROOP_PRECISION_REJECTED'));
    assert.ok(codes.includes('DUPLICATE_SETTLEMENT_TX_HASH'));
    assert.ok(codes.includes('DUPLICATE_PENDING_OWNERSHIP_TRANSFER'));
  });

  it('covers edge-case validation, missing-owner, and transient audit exhaustion', async () => {
    assert.throws(() => parseExactStroops(0n), (e: unknown) => e instanceof InvariantViolationError && e.code === 'INVALID_TRANSFER_AMOUNT');
    assert.throws(() => parseExactStroops('9223372036854775808'), (e: unknown) => e instanceof InvariantViolationError && e.code === 'STROOP_OVERFLOW_REJECTED');

    const ledger = new BalanceOwnershipInvariantLedger(100n);
    assert.throws(() => ledger.seedAccount('', 100n), /Account ID is required/);
    assert.throws(() => ledger.seedAccount('a', 50n), /below minimum reserve/);
    assert.throws(() => ledger.registerOwner('', 'o'), /Entity ID and owner ID/);
    assert.throws(
      () => ledger.initiateOwnershipHandoff({ entityId: 'missing', targetOwnerId: 'b', actorId: 'a', actorRole: 'OWNER' }),
      (e: unknown) => e instanceof InvariantViolationError && e.code === 'ORPHANED_ENTITY_OWNER'
    );
    assert.throws(
      () => ledger.acceptOwnershipHandoff({ entityId: 'missing', actorId: 'b', actorRole: 'OWNER' }),
      (e: unknown) => e instanceof InvariantViolationError && e.code === 'INVALID_TRANSFER_STATE'
    );

    ledger.seedAccount('src', MAX_STELLAR_STROOPS);
    ledger.seedAccount('dst', 200n);
    assert.throws(
      () =>
        ledger.executeTransfer({
          actorId: 'src',
          actorRole: 'OWNER',
          sourceAccountId: 'src',
          destinationAccountId: 'dst',
          transferAmountStroops: MAX_STELLAR_STROOPS - 100n,
        }),
      (e: unknown) => e instanceof InvariantViolationError && e.code === 'STROOP_OVERFLOW_REJECTED'
    );

    await assert.rejects(
      () =>
        auditStorageBalanceAndOwnership(
          async () => {
            throw new Error('persistent db failure');
          },
          { actorRole: 'ADMIN', maxRetries: 1 }
        ),
      /persistent db failure/
    );

    const incomplete = await auditStorageBalanceAndOwnership(
      async () => ({
        invoices: [{ id: 'inc-1', status: 'PAID', amount: '10', sellerPublicKey: 'G1' }],
      }),
      { actorRole: 'ADMIN' }
    );
    assert.equal(incomplete.ok, false);
    assert.equal(incomplete.violations[0].code, 'INCOMPLETE_SETTLEMENT_RECORD');
  });
});

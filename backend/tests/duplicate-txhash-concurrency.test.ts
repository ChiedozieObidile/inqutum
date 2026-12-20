/**
 * Duplicate-submission concurrency: one on-chain payment settles at most one
 * invoice, even under a race (Issue #607).
 *
 * Memo uniqueness already stops a single payment from matching two invoices, so
 * the payment_tx_hash uniqueness check in markAsPaid is the defence in depth
 * behind it. The existing suite (concurrency-duplicate-stale.test.ts) proves
 * that guard only *sequentially* — settle invoice 1, then attempt invoice 2.
 *
 * The verify route locks per invoice ID, so two different invoices take
 * different locks and their markAsPaid critical sections are NOT serialised by
 * that lock. This suite fires them concurrently and pins the invariant: exactly
 * one settles and the other is rejected as a duplicate — never both, never
 * neither — with the loser free to retry against its own transaction.
 */
import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { MemoryInvoiceStorage } from '../src/storage/memory-invoice-storage';
import memoryStorage from '../src/storage/memory-storage';
import type { StoredInvoice } from '../src/storage/invoice-storage';

const SELLER = 'G' + 'A'.repeat(55);
const PAYER = 'G' + 'C'.repeat(55);
const SHARED_TX = 'e'.repeat(64);

function hash(seed: number): string {
  return String(seed).padStart(64, 'd');
}

describe('Duplicate payment_tx_hash under concurrency (Issue #607)', () => {
  let storage: MemoryInvoiceStorage;

  beforeEach(() => {
    (memoryStorage as any).invoices.clear();
    (memoryStorage as any).invoicesByMemo.clear();
    storage = new MemoryInvoiceStorage();
  });

  const create = () =>
    storage.createInvoice({ amount: 10, assetCode: 'XLM', sellerPublicKey: SELLER, expiresInDays: 7 } as any);

  it('normal path: concurrent settlements with distinct tx hashes all succeed', async () => {
    const invoices = await Promise.all(Array.from({ length: 10 }, create));
    const results = await Promise.allSettled(
      invoices.map((inv, i) => storage.markAsPaid(inv.id, hash(i), PAYER))
    );
    assert.ok(results.every((r) => r.status === 'fulfilled'), 'every distinct-hash settlement should succeed');
    for (const inv of invoices) {
      assert.equal((await storage.getInvoiceById(inv.id))?.status, 'PAID');
    }
  });

  it('failure path: two invoices racing to claim one tx hash — exactly one settles', async () => {
    const [a, b] = await Promise.all([create(), create()]);

    const results = await Promise.allSettled([
      storage.markAsPaid(a.id, SHARED_TX, PAYER),
      storage.markAsPaid(b.id, SHARED_TX, PAYER),
    ]);

    const settled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
    assert.equal(settled.length, 1, 'exactly one invoice may claim the transaction');
    assert.equal(rejected.length, 1, 'the duplicate claim must be rejected');
    assert.match(String(rejected[0].reason?.message ?? rejected[0].reason), /duplicate/i);

    // State is consistent: one PAID with the shared hash, the other still PENDING.
    const states = await Promise.all([storage.getInvoiceById(a.id), storage.getInvoiceById(b.id)]);
    const paid = states.filter((s) => s?.status === 'PAID');
    const pending = states.filter((s) => s?.status === 'PENDING');
    assert.equal(paid.length, 1);
    assert.equal(pending.length, 1);
    assert.equal(paid[0]?.paymentTxHash, SHARED_TX);
    assert.equal(pending[0]?.paymentTxHash ?? null, null, 'the rejected invoice must not keep the duplicate hash');
  });

  it('retry path: the invoice that lost the race settles with its own transaction', async () => {
    const [a, b] = await Promise.all([create(), create()]);
    const results = await Promise.allSettled([
      storage.markAsPaid(a.id, SHARED_TX, PAYER),
      storage.markAsPaid(b.id, SHARED_TX, PAYER),
    ]);
    const loserId = results[0].status === 'rejected' ? a.id : b.id;

    const retried = await storage.markAsPaid(loserId, hash(999), PAYER);
    assert.equal(retried.status, 'PAID');
    assert.equal(retried.paymentTxHash, hash(999));
  });

  it('no double-settle: re-marking the winner is refused, so side effects never fire twice', async () => {
    const inv = await create();
    const first = await storage.markAsPaid(inv.id, SHARED_TX, PAYER);
    assert.equal(first.status, 'PAID');

    // A second submission for the same (already PAID) invoice is a no-op transition.
    await assert.rejects(
      () => storage.markAsPaid(inv.id, SHARED_TX, PAYER),
      /already processed|not found/i
    );
    const latest = (await storage.getInvoiceById(inv.id)) as StoredInvoice;
    assert.equal(latest.status, 'PAID');
    assert.equal(latest.paymentTxHash, SHARED_TX);
  });
});

/**
 * Fraud-rejection integrity journey (Issue #605).
 *
 * The existing synthetic monitor (#264) only watches the happy path, and its
 * verify step is a simulated length check — so a regression that let the real
 * guard accept a mismatched payment would not surface. This second critical
 * journey drives the real `verifyHorizonPayment` contract and asserts the
 * seller-protection invariant: a non-matching payment is rejected and the
 * invoice stays PENDING (fail closed).
 *
 * Paths: normal (guard rejects), failure (guard regression is blamed), and the
 * recovery/rollback guarantee (a rejected payment never transitions the
 * invoice). The authorization path for the monitor's ops endpoints is covered
 * by synthetic-journey-monitor.test.ts and is unchanged here.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { SyntheticJourneyMonitor } from '../src/ops/synthetic-journey-monitor';
import { MemoryInvoiceStorage } from '../src/storage/memory-invoice-storage';

describe('Synthetic fraud-rejection journey (Issue #605)', () => {
  it('normal path: the real verification contract rejects a mismatched payment and the invoice stays PENDING', async () => {
    const monitor = new SyntheticJourneyMonitor({ storage: new MemoryInvoiceStorage() });

    const report = await monitor.runRejectionJourney();

    assert.equal(report.success, true);
    assert.deepEqual(
      report.steps.map((s) => s.step),
      ['CREATE_INVOICE', 'PROBE_FRAUD_GUARD', 'CONFIRM_FAIL_CLOSED']
    );
    for (const step of report.steps) {
      assert.equal(step.status, 'PASS', `${step.step} should pass`);
      assert.ok(step.latencyMs >= 0);
    }

    // The guard must have rejected with the amount check — the sole differentiator in the probe.
    const probe = report.steps.find((s) => s.step === 'PROBE_FRAUD_GUARD');
    assert.equal(probe?.details?.rejectedWith, 'AMOUNT_MISMATCH');

    const failClosed = report.steps.find((s) => s.step === 'CONFIRM_FAIL_CLOSED');
    assert.equal(failClosed?.details?.status, 'PENDING');
  });

  it('failure path: a guard that accepts a mismatched payment is caught and blamed on VERIFICATION_GUARD', async () => {
    const monitor = new SyntheticJourneyMonitor({ storage: new MemoryInvoiceStorage() });

    const report = await monitor.runRejectionJourney({ simulateGuardRegression: true });

    assert.equal(report.success, false);
    assert.equal(report.failedStep, 'PROBE_FRAUD_GUARD');
    assert.equal(report.blamedDependency, 'VERIFICATION_GUARD');
    assert.match(report.rootCause || '', /accepted a payment/i);
    assert.match(report.remediation || '', /payment-verification\.ts/);
    // The fail-closed step must not have run once the probe failed.
    assert.ok(!report.steps.some((s) => s.step === 'CONFIRM_FAIL_CLOSED'));
  });

  it('invokes teardown for its synthetic invoice when the adapter supports deletion', async () => {
    const storage = new MemoryInvoiceStorage();
    const deleted: string[] = [];
    // Wrap the adapter with a deleteInvoice so the monitor's teardown path runs
    // (no storage adapter ships deleteInvoice yet, so the cleanup is otherwise a no-op).
    const withDelete = Object.create(storage) as MemoryInvoiceStorage & { deleteInvoice(id: string): Promise<void> };
    withDelete.deleteInvoice = async (id: string) => { deleted.push(id); };

    const monitor = new SyntheticJourneyMonitor({ storage: withDelete });
    const report = await monitor.runRejectionJourney();

    const createdId = report.steps.find((s) => s.step === 'CREATE_INVOICE')?.details?.invoiceId;
    assert.ok(createdId, 'the journey should record the created invoice id');
    assert.deepEqual(deleted, [createdId], 'the synthetic invoice must be torn down after the journey');
  });
});

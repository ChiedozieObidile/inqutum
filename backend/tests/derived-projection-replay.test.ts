/**
 * Versioned event replay for derived projections (#474).
 *
 * Covers normal, failure, retry, cancellation, rollback, and authorization paths
 * for DerivedProjectionReplayService (`invoice_stats` projectors v1 and v2).
 */

import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import type { AddressInfo } from 'node:net';

import { MemoryAuditStore, type AuditEvent } from '../src/audit/audit-service';
import { MemoryInvoiceStorage } from '../src/storage/memory-invoice-storage';
import memoryStorage from '../src/storage/memory-storage';
import type { StoredInvoice } from '../src/storage/invoice-storage';
import {
  DerivedProjectionReplayService,
  DerivedReplayCancelledError,
  DerivedReplayInProgressError,
  InvoiceStatsProjectionStore,
  LATEST_INVOICE_STATS_PROJECTOR,
  NothingToRollBackDerivedError,
  UnknownDerivedProjectorVersionError,
} from '../src/ops/derived-projection-replay';
import { createOpsRouter } from '../src/routes/ops.routes';

const SELLER_A = `G${'A'.repeat(55)}`;
const SELLER_B = `G${'B'.repeat(55)}`;
const ADMIN_TOKEN = 'derived-replay-admin-token';

describe('DerivedProjectionReplayService — versioned invoice_stats replay (#474)', () => {
  let storage: MemoryInvoiceStorage;
  let audit: MemoryAuditStore;
  let projection: InvoiceStatsProjectionStore;
  let service: DerivedProjectionReplayService;

  const record = (action: AuditEvent['action'], invoice: StoredInvoice) =>
    audit.recordEvent({
      action,
      actor: { type: 'seller', id: invoice.sellerPublicKey },
      scope: { entityType: 'invoice', entityId: invoice.id },
      afterState: invoice,
    });

  const create = async (sellerPublicKey: string, amount: number, assetCode = 'XLM') => {
    const invoice = await storage.createInvoice({
      sellerPublicKey,
      amount,
      assetCode,
      expiresInDays: 7,
    } as any);
    record('INVOICE_CREATED', invoice);
    return invoice;
  };

  beforeEach(() => {
    memoryStorage.clear();
    storage = new MemoryInvoiceStorage();
    audit = new MemoryAuditStore();
    projection = new InvoiceStatsProjectionStore();
    service = new DerivedProjectionReplayService({
      storage,
      projection,
      events: () => audit.listChronological(),
    });
  });

  it('normal path: supports versioned projectors v1 and v2, dry-run preview, atomic apply, and one-step rollback', async () => {
    const a1 = await create(SELLER_A, 100, 'XLM');
    const a2 = await create(SELLER_A, 50, 'USDC');
    await create(SELLER_B, 25, 'XLM');

    const paidA1 = await storage.markAsPaid(a1.id, 'a'.repeat(64));
    record('PAYMENT_VERIFIED', paidA1);
    const cancelledA2 = await storage.cancelInvoice(a2.id);
    record('INVOICE_CANCELLED', cancelledA2);

    // Dry run with v1 leaves live store untouched
    const dryV1 = await service.replay({ dryRun: true, projectorVersion: 1 });
    assert.equal(dryV1.outcome, 'dry_run');
    assert.equal(dryV1.projectorVersion, 1);
    assert.deepEqual(dryV1.reasons, []);
    assert.equal(projection.size(), 0);

    // Apply v1
    const appliedV1 = await service.replay({ dryRun: false, projectorVersion: 1 });
    assert.equal(appliedV1.outcome, 'applied');
    assert.equal(projection.getProjectorVersion(), 1);
    const statsV1 = projection.get(SELLER_A);
    assert.equal(statsV1?.total_invoices, 2);
    assert.equal(statsV1?.paid_invoices, 1);
    assert.equal(statsV1?.revenue_by_asset.XLM, 100);
    assert.equal(statsV1?.cancelled_invoices, undefined);

    // Upgrade to latest (v2) — adds cancelled_invoices & lastEventId
    const appliedV2 = await service.replay({ dryRun: false });
    assert.equal(appliedV2.outcome, 'applied');
    assert.equal(appliedV2.projectorVersion, LATEST_INVOICE_STATS_PROJECTOR);
    assert.equal(appliedV2.previousProjectorVersion, 1);
    assert.equal(appliedV2.diff.changed, 2);

    const statsV2 = projection.get(SELLER_A);
    assert.equal(statsV2?.cancelled_invoices, 1);
    assert.ok(statsV2?.lastEventId);

    // Rollback restores v1 snapshot and version
    const rolled = service.rollback();
    assert.equal(rolled.restored, 2);
    assert.equal(rolled.restoredVersion, 1);
    assert.equal(projection.getProjectorVersion(), 1);
    assert.equal(projection.get(SELLER_A)?.cancelled_invoices, undefined);
    assert.throws(() => service.rollback(), NothingToRollBackDerivedError);
  });

  it('overlays lazy expiries from storage so replayed stats agree with storage', async () => {
    await create(SELLER_A, 30, 'XLM');
    await storage.markExpiredInvoices(new Date(Date.now() + 30 * 24 * 60 * 60 * 1000));

    const report = await service.replay({ dryRun: false });
    assert.equal(report.outcome, 'applied');
    assert.equal(report.derivedExpiries, 1);
    assert.equal(projection.get(SELLER_A)?.expired_invoices, 1);
  });

  it('failure path: refuses apply on tampered hash chain, storage mismatch, or unknown version', async () => {
    await create(SELLER_A, 10);
    await create(SELLER_A, 20);

    // Unknown version -> throws
    await assert.rejects(service.replay({ projectorVersion: 99 }), UnknownDerivedProjectorVersionError);

    // Tampered event -> refused, live projection untouched
    audit.listChronological()[0]!.afterState!.amount = 9999;
    const refused = await service.replay({ dryRun: false });
    assert.equal(refused.outcome, 'refused');
    assert.equal(refused.integrity.valid, false);
    assert.equal(projection.size(), 0);
  });

  it('cancellation and retry path: aborted replay leaves live projection untouched and allows immediate retry', async () => {
    await create(SELLER_A, 15);
    const controller = new AbortController();
    controller.abort();

    await assert.rejects(
      service.replay({ dryRun: false, signal: controller.signal }),
      DerivedReplayCancelledError
    );
    assert.equal(projection.size(), 0);

    // Retry succeeds cleanly
    const report = await service.replay({ dryRun: false });
    assert.equal(report.outcome, 'applied');
    assert.equal(projection.size(), 1);
  });

  it('concurrency guard refuses overlapping replay runs', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const slowStorage = Object.assign(Object.create(storage), {
      async getAllInvoices() {
        await gate;
        return storage.getAllInvoices();
      },
    });
    const slowService = new DerivedProjectionReplayService({
      storage: slowStorage,
      projection,
      events: () => audit.listChronological(),
    });

    const first = slowService.replay({ dryRun: true });
    await assert.rejects(slowService.replay({ dryRun: true }), DerivedReplayInProgressError);
    release();
    assert.equal((await first).outcome, 'dry_run');
  });

  it('authorization path: HTTP endpoints enforce admin token and return expected status codes', async () => {
    await create(SELLER_A, 50);

    const app = express();
    app.use(express.json());
    app.use(
      '/api',
      createOpsRouter({
        storage,
        adminToken: ADMIN_TOKEN,
        derivedReplay: service,
        recoveryRunner: {} as any,
      })
    );
    const server = app.listen(0);
    await new Promise((resolve) => server.once('listening', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    try {
      // Missing auth -> 401
      assert.equal((await fetch(`${base}/api/ops/projections/invoice-stats/replay`, { method: 'POST' })).status, 401);
      assert.equal((await fetch(`${base}/api/ops/projections/invoice-stats/rollback`, { method: 'POST' })).status, 401);

      // Invalid version -> 400
      const badVer = await fetch(`${base}/api/ops/projections/invoice-stats/replay`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${ADMIN_TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectorVersion: 77 }),
      });
      assert.equal(badVer.status, 400);

      // Apply -> 200
      const ok = await fetch(`${base}/api/ops/projections/invoice-stats/replay`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${ADMIN_TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ dryRun: false, projectorVersion: 2 }),
      });
      assert.equal(ok.status, 200);
      assert.equal((await ok.json()).data.outcome, 'applied');

      // Rollback -> 200, second rollback -> 409
      assert.equal(
        (await fetch(`${base}/api/ops/projections/invoice-stats/rollback`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${ADMIN_TOKEN}` },
        })).status,
        200
      );
      assert.equal(
        (await fetch(`${base}/api/ops/projections/invoice-stats/rollback`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${ADMIN_TOKEN}` },
        })).status,
        409
      );
    } finally {
      server.close();
    }
  });
});

/**
 * Authorization tests for hidden and archived records (#470).
 *
 * Covers normal, failure, retry, and authorization paths across:
 *  - PermissionAwareSearchIndex (PUBLIC / INTERNAL / CONFIDENTIAL / REVOKED,
 *    soft-deleted records, and archived CANCELLED / EXPIRED statuses)
 *  - Activity timeline authorization for hidden (restricted), deleted, and
 *    archived invoice lifecycles
 *  - HTTP export authorization for archived (CANCELLED / EXPIRED) records
 *  - Non-existence oracle invariants (hidden/revoked/deleted/missing look identical)
 */

import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import type { AddressInfo } from 'node:net';

import {
  PermissionAwareSearchIndex,
  type SearchActor,
} from '../src/services/search-index.service';
import {
  buildActivityTimeline,
  InvalidTimelineCursorError,
  type TimelineEvent,
  type TimelineInvoice,
} from '../src/domain/activity-timeline';
import { ExportService } from '../src/exports/export-service';
import { createExportRouter } from '../src/routes/export.routes';
import { MemoryInvoiceStorage } from '../src/storage/memory-invoice-storage';
import memoryStorage from '../src/storage/memory-storage';
import type { StoredInvoice } from '../src/storage/invoice-storage';

const SELLER_A = `G${'A'.repeat(55)}`;
const SELLER_B = `G${'B'.repeat(55)}`;
const T0 = Date.parse('2026-10-01T12:00:00.000Z');

function makeInvoice(id: string, overrides: Partial<StoredInvoice> = {}): StoredInvoice {
  return {
    id,
    sellerPublicKey: SELLER_A,
    amount: 25,
    assetCode: 'XLM',
    memo: `MEMO-${id}`,
    description: `Invoice ${id}`,
    customerEmail: `${id}@example.com`,
    status: 'PENDING',
    createdAt: new Date(T0),
    expiresAt: new Date(T0 + 86_400_000),
    ...overrides,
  };
}

describe('Hidden and archived record authorization — Search Index (#470)', () => {
  let index: PermissionAwareSearchIndex;

  const admin: SearchActor = { role: 'ADMIN', actorId: 'admin-1' };
  const ownerA: SearchActor = { role: 'SELLER', walletAddress: SELLER_A };
  const sellerB: SearchActor = { role: 'SELLER', walletAddress: SELLER_B };
  const viewer: SearchActor = { role: 'VIEWER', actorId: 'viewer-1' };
  const anonymous: SearchActor = { role: 'ANONYMOUS' };

  beforeEach(() => {
    index = new PermissionAwareSearchIndex();
    index.indexInvoice(makeInvoice('pub-archived', { status: 'EXPIRED', description: 'archived public receipt' }), 'PUBLIC');
    index.indexInvoice(makeInvoice('int-archived', { status: 'CANCELLED', description: 'archived internal receipt' }), 'INTERNAL');
    index.indexInvoice(makeInvoice('conf-archived', { status: 'CANCELLED', description: 'archived confidential receipt' }), 'CONFIDENTIAL');
    index.indexInvoice(makeInvoice('revoked-archived', { status: 'EXPIRED', description: 'archived revoked receipt' }), 'REVOKED');
    index.indexInvoice(makeInvoice('deleted-archived', { status: 'CANCELLED', description: 'archived deleted receipt' }), 'PUBLIC');
    index.removeIndexRecord('deleted-archived');
  });

  it('normal path: role matrix strictly enforces visibility on archived records', () => {
    assert.deepEqual(
      index.search('archived', anonymous).map((r) => r.id),
      ['pub-archived']
    );
    assert.deepEqual(
      index.search('archived', viewer).map((r) => r.id).sort(),
      ['int-archived', 'pub-archived']
    );
    assert.deepEqual(
      index.search('archived', ownerA).map((r) => r.id).sort(),
      ['conf-archived', 'int-archived', 'pub-archived']
    );
    assert.deepEqual(
      index.search('archived', sellerB).map((r) => r.id).sort(),
      ['int-archived', 'pub-archived']
    );
    assert.deepEqual(
      index.search('archived', admin).map((r) => r.id).sort(),
      ['conf-archived', 'int-archived', 'pub-archived']
    );
  });

  it('authorization path: revoked and soft-deleted archived records are hidden even from ADMIN and owner', () => {
    for (const actor of [admin, ownerA, sellerB, viewer, anonymous]) {
      assert.deepEqual(index.search('revoked-archived', actor), []);
      assert.deepEqual(index.search('deleted-archived', actor), []);
    }
  });

  it('failure path: unauthorized lookups produce identical empty results as non-existent records (no existence leak)', () => {
    const missing = index.search('does-not-exist-999', sellerB);
    const otherConfidential = index.search('conf-archived', sellerB);
    const revoked = index.search('revoked-archived', ownerA);
    const softDeleted = index.search('deleted-archived', ownerA);

    assert.deepEqual(missing, []);
    assert.deepEqual(otherConfidential, missing);
    assert.deepEqual(revoked, missing);
    assert.deepEqual(softDeleted, missing);
  });

  it('hidden records do not leak through searches for their private metadata, and visibility recovery stays scoped to the owner', () => {
    const hidden = makeInvoice('hidden-private', {
      customerEmail: 'hidden-customer-unique@example.com',
      memo: 'hidden-memo-unique',
      description: 'hidden-description-unique',
    });
    index.indexInvoice(hidden, 'REVOKED');

    const privateTerms = [
      hidden.id,
      hidden.customerEmail!,
      hidden.memo,
      hidden.description!,
    ];
    for (const actor of [admin, ownerA, sellerB, viewer, anonymous]) {
      for (const term of privateTerms) {
        assert.deepEqual(index.search(term, actor), []);
      }
    }

    // Recovery restores access only to the owner's confidential record; other actors remain denied.
    assert.equal(index.setVisibility(hidden.id, 'CONFIDENTIAL'), true);
    assert.equal(index.search(hidden.customerEmail!, ownerA).length, 1);
    assert.deepEqual(index.search(hidden.customerEmail!, sellerB), []);
  });

  it('retry path: visibility revocation and restoration take effect immediately on retried queries', () => {
    assert.equal(index.search('conf-archived', ownerA).length, 1);

    // Hide/revoke the archived record
    assert.equal(index.setVisibility('conf-archived', 'REVOKED'), true);
    assert.equal(index.search('conf-archived', ownerA).length, 0);
    assert.equal(index.search('conf-archived', admin).length, 0);

    // Retry after restoring visibility to CONFIDENTIAL: owner & admin regain access, sellerB still denied
    assert.equal(index.setVisibility('conf-archived', 'CONFIDENTIAL'), true);
    assert.equal(index.search('conf-archived', ownerA).length, 1);
    assert.equal(index.search('conf-archived', sellerB).length, 0);
  });

  it('stale index repair preserves confidential/revoked visibility on archived records', () => {
    const storageInvoices = [
      makeInvoice('conf-archived', { status: 'EXPIRED', description: 'archived confidential receipt' }),
      makeInvoice('revoked-archived', { status: 'CANCELLED', description: 'archived revoked receipt' }),
    ];

    index.repairStaleIndex(storageInvoices);

    // Repair must not widen CONFIDENTIAL or REVOKED visibility
    assert.equal(index.search('conf-archived', sellerB).length, 0);
    assert.equal(index.search('conf-archived', ownerA).length, 1);
    assert.equal(index.search('revoked-archived', admin).length, 0);
  });
});

describe('Hidden and archived record authorization — Activity Timeline (#470)', () => {
  const owner = { role: 'end_user' as const, wallet: SELLER_A };
  const stranger = { role: 'end_user' as const, wallet: SELLER_B };
  const anonymous = { role: 'anonymous' as const };

  const mkEvent = (id: string, invoiceId: string, eventType: string, min: number): TimelineEvent => ({
    id,
    invoiceId,
    eventType,
    eventData: { amount: '25', assetCode: 'XLM' },
    createdAt: new Date(T0 + min * 60_000),
  });

  it('normal and authorization paths: archived (cancelled/expired) visible records appear for owner, while hidden/deleted stay invisible', () => {
    const invoices: TimelineInvoice[] = [
      { id: 'arch-cancel', sellerPublicKey: SELLER_A },
      { id: 'arch-expire', sellerPublicKey: SELLER_A },
      { id: 'hidden-arch', sellerPublicKey: SELLER_A, restricted: true },
      { id: 'deleted-arch', sellerPublicKey: SELLER_A, deleted: true },
    ];
    const events: TimelineEvent[] = [
      mkEvent('e1', 'arch-cancel', 'INVOICE_CANCELLED', 1),
      mkEvent('e2', 'arch-expire', 'INVOICE_EXPIRED', 2),
      mkEvent('e3', 'hidden-arch', 'INVOICE_CANCELLED', 3),
      mkEvent('e4', 'deleted-arch', 'INVOICE_EXPIRED', 4),
      mkEvent('e5', 'arch-cancel', 'PAYMENT_REJECTED', 5), // maintainer-only
    ];

    const ownerPage = buildActivityTimeline(owner, events, invoices);
    assert.deepEqual(ownerPage.entries.map((e) => e.id), ['e2', 'e1']);

    assert.deepEqual(buildActivityTimeline(stranger, events, invoices), { entries: [], nextCursor: null });
    assert.deepEqual(buildActivityTimeline(anonymous, events, invoices), { entries: [], nextCursor: null });
  });

  it('retry and failure paths: hiding an archived record mid-pagination drops it on retry and rejects bad cursors', () => {
    const invoices: TimelineInvoice[] = [
      { id: 'arch-1', sellerPublicKey: SELLER_A },
      { id: 'arch-2', sellerPublicKey: SELLER_A },
    ];
    const events: TimelineEvent[] = [
      mkEvent('e1', 'arch-1', 'INVOICE_EXPIRED', 1),
      mkEvent('e2', 'arch-2', 'INVOICE_CANCELLED', 2),
    ];

    const first = buildActivityTimeline(owner, events, invoices, { limit: 1 });
    assert.equal(first.entries[0]?.invoiceId, 'arch-2');
    assert.ok(first.nextCursor);

    // Restrict arch-1 before retrying the next page
    invoices[0]!.restricted = true;
    const second = buildActivityTimeline(owner, events, invoices, { limit: 1, cursor: first.nextCursor });
    assert.deepEqual(second.entries, []);
    assert.equal(second.nextCursor, null);

    // Tampered cursor fails closed
    assert.throws(
      () => buildActivityTimeline(owner, events, invoices, { cursor: 'not-valid-base64url!' }),
      InvalidTimelineCursorError
    );
  });
});

describe('Hidden and archived record authorization — HTTP Exports (#470)', () => {
  async function startServer(storage: MemoryInvoiceStorage) {
    const app = express();
    app.use(express.json());
    const service = new ExportService(storage);
    app.use('/api', createExportRouter({ storage, service }));
    const server = app.listen(0);
    await new Promise((resolve) => server.once('listening', resolve));
    const port = (server.address() as AddressInfo).port;
    return { server, base: `http://127.0.0.1:${port}`, service };
  }

  it('owner can export archived (cancelled) invoices, non-owner is refused 403, and retries stay idempotent', async () => {
    memoryStorage.clear();
    const storage = new MemoryInvoiceStorage();
    const inv = await storage.createInvoice({
      sellerPublicKey: SELLER_A,
      amount: 42,
      assetCode: 'XLM',
      expiresInDays: 7,
    } as any);
    await storage.cancelInvoice(inv.id);

    const { server, base } = await startServer(storage);
    try {
      // Authorization failure: SELLER_B tries to export SELLER_A's archived invoice
      const forbidden = await fetch(`${base}/api/exports`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ requester: SELLER_B, sellerPublicKey: SELLER_A, status: 'CANCELLED' }),
      });
      assert.equal(forbidden.status, 403);

      // Normal path: SELLER_A exports archived CANCELLED invoices
      const ok1 = await fetch(`${base}/api/exports`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ requester: SELLER_A, status: 'CANCELLED' }),
      });
      assert.equal(ok1.status, 201);
      const body1 = await ok1.json();
      assert.equal(body1.data.recordCount, 1);

      // Retry path: repeated export request returns consistent archived record count
      const ok2 = await fetch(`${base}/api/exports`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ requester: SELLER_A, status: 'CANCELLED' }),
      });
      assert.equal(ok2.status, 201);
      const body2 = await ok2.json();
      assert.equal(body2.data.recordCount, 1);

      // Authorization path on download: SELLER_B gets 404 (non-existence oracle), owner gets 200
      const dlForbidden = await fetch(`${base}/api/exports/${body1.data.exportId}`, {
        headers: { 'X-Requester': SELLER_B },
      });
      assert.equal(dlForbidden.status, 404);

      // Owner can download their archived export
      const dlOwner = await fetch(`${base}/api/exports/${body1.data.exportId}`, {
        headers: { 'X-Requester': SELLER_A },
      });
      assert.equal(dlOwner.status, 200);
    } finally {
      server.close();
    }
  });
});

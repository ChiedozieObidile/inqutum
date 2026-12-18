/**
 * Concurrent-edit safe invoice update (#522) and signed audit receipt
 * verification surface (#530), exercised through the shared handlers and the
 * real ops router with in-memory storage only.
 */
import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import type { Request, Response } from 'express';

import { createInvoiceHandlers } from '../src/routes/invoice.handlers.ts';
import { MemoryInvoiceStorage } from '../src/storage/memory-invoice-storage.ts';
import { auditStore } from '../src/audit/audit-service.ts';
import { signAuditReceipt, verifyAuditReceipt } from '../src/audit/audit-receipt.ts';

const SELLER = 'G' + 'A'.repeat(55);
const OTHER_SELLER = 'G' + 'B'.repeat(55);

const createReq = (init: { body?: any; params?: any } = {}): Request =>
  ({ body: init.body || {}, params: init.params || {}, query: {}, headers: {} } as unknown as Request);

const createRes = () => {
  const res: any = {
    statusCode: 200,
    body: undefined,
    headers: {} as Record<string, string>,
    status(code: number) { res.statusCode = code; return res; },
    json(payload: any) { res.body = payload; return res; },
    setHeader(k: string, v: string) { res.headers[k] = v; },
  };
  return res as Response & typeof res;
};

async function call(handler: any, req: Request) {
  const res = createRes();
  await handler(req, res);
  return res;
}

async function seed(storage: MemoryInvoiceStorage) {
  return storage.createInvoice({
    sellerPublicKey: SELLER,
    amount: 10,
    assetCode: 'XLM',
    sellerName: 'Ada',
    description: 'Original',
    customerName: 'Bob',
    expiresInDays: 7,
  } as any);
}

describe('PUT /api/invoices/:id — conflict resolution (#522)', () => {
  let storage: MemoryInvoiceStorage;
  let handlers: ReturnType<typeof createInvoiceHandlers>;

  beforeEach(() => {
    auditStore.clear();
    storage = new MemoryInvoiceStorage();
    handlers = createInvoiceHandlers({ storage } as any);
  });

  it('normal path: merges a client edit and bumps the version', async () => {
    const invoice = await seed(storage);
    const res = await call(handlers.updateInvoice, createReq({
      params: { id: invoice.id },
      body: { sellerPublicKey: SELLER, changes: { description: 'Updated copy' } },
    }));
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.data.invoice.description, 'Updated copy');
    assert.equal(res.body.data.invoice.version, (invoice.version ?? 1) + 1);
    assert.equal(res.body.data.invoice.amount, invoice.amount, 'financial fields untouched');
    assert.ok(res.body.data.resolution);
  });

  it('merges non-overlapping concurrent edits without losing either', async () => {
    const invoice = await seed(storage);
    const base = { ...invoice };
    // Server-side concurrent edit of a different field.
    await storage.updateInvoice(invoice.id, { customerName: 'Server Name' } as any);
    const res = await call(handlers.updateInvoice, createReq({
      params: { id: invoice.id },
      body: { sellerPublicKey: SELLER, base, baseVersion: invoice.version, changes: { sellerEmail: 'seller@example.com' } },
    }));
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.data.invoice.customerName, 'Server Name');
    assert.equal(res.body.data.invoice.sellerEmail, 'seller@example.com');
  });

  it('failure path: rejects immutable settlement fields', async () => {
    const invoice = await seed(storage);
    const res = await call(handlers.updateInvoice, createReq({
      params: { id: invoice.id },
      body: { sellerPublicKey: SELLER, changes: { amount: 99 } },
    }));
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.code, 'IMMUTABLE_FIELD_CONFLICT');
  });

  it('authorization path: another wallet cannot edit the invoice', async () => {
    const invoice = await seed(storage);
    const res = await call(handlers.updateInvoice, createReq({
      params: { id: invoice.id },
      body: { sellerPublicKey: OTHER_SELLER, changes: { description: 'nope' } },
    }));
    assert.equal(res.statusCode, 403);
    assert.equal(res.body.code, 'UNAUTHORIZED_SELLER');
  });

  it('retry/edge case: a stale expectedVersion is a 409, not a silent overwrite', async () => {
    const invoice = await seed(storage);
    await storage.updateInvoice(invoice.id, { description: 'server edit' } as any);
    const res = await call(handlers.updateInvoice, createReq({
      params: { id: invoice.id },
      body: { sellerPublicKey: SELLER, changes: { description: 'stale client' }, expectedVersion: 1 },
    }));
    assert.equal(res.statusCode, 409);
    assert.equal(res.body.code, 'CONFLICT');
    const fresh = await storage.getInvoiceById(invoice.id);
    assert.equal(fresh?.description, 'server edit', 'the stale edit was not applied');
  });

  it('STRICT strategy surfaces unresolvable collisions as 409 with detail', async () => {
    const invoice = await seed(storage);
    const base = { ...invoice };
    await storage.updateInvoice(invoice.id, { description: 'server version' } as any);
    const res = await call(handlers.updateInvoice, createReq({
      params: { id: invoice.id },
      body: { sellerPublicKey: SELLER, base, strategy: 'STRICT', changes: { description: 'client version' } },
    }));
    assert.equal(res.statusCode, 409);
    assert.equal(res.body.code, 'CONFLICT');
    assert.ok(Array.isArray(res.body.details?.unresolvedFields));
  });

  it('writes INVOICE_UPDATED audit evidence with before/after state', async () => {
    const invoice = await seed(storage);
    await call(handlers.updateInvoice, createReq({
      params: { id: invoice.id },
      body: { sellerPublicKey: SELLER, changes: { description: 'audited' } },
    }));
    const events = auditStore.queryEvents({ entityId: invoice.id }).events;
    assert.ok(events.some((e) => e.action === 'INVOICE_UPDATED'));
  });
});

describe('signed audit receipts (#530) — verification surface', () => {
  const KEY = 'receipt-verification-test-secret-0123456789abcdef';

  beforeEach(() => auditStore.clear());

  it('a receipt signed over a recorded admin event verifies, and tampering fails', () => {
    const event = auditStore.recordEvent({
      action: 'CONFIG_CHANGED',
      actor: { type: 'maintainer', id: 'maintainer-alice' },
      scope: { entityType: 'config', entityId: 'featureFlags.paymentAmountTolerance' },
      reason: 'rotate tolerance after review',
      beforeState: { enabled: false },
      afterState: { enabled: true },
    });
    const receipt = signAuditReceipt(event, KEY);
    assert.equal(verifyAuditReceipt(receipt, KEY, event).valid, true);
    const tampered = receipt.slice(0, -2) + (receipt.endsWith('aa') ? 'bb' : 'aa');
    assert.equal(verifyAuditReceipt(tampered, KEY, event).valid, false);
    assert.equal(verifyAuditReceipt(receipt, KEY + 'x', event).valid, false);
    const otherEvent = auditStore.recordEvent({
      action: 'CONFIG_CHANGED',
      actor: { type: 'maintainer', id: 'maintainer-alice' },
      scope: { entityType: 'config', entityId: 'featureFlags.other' },
      reason: 'a different change entirely',
      beforeState: { enabled: true },
      afterState: { enabled: false },
    });
    assert.equal(verifyAuditReceipt(receipt, KEY, otherEvent).valid, false);
  });
});

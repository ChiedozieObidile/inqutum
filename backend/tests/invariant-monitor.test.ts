/**
 * Balance & Ownership Invariant Monitoring Tests (#464).
 *
 * Covers:
 *  - Normal path: clean invoices, exact stroop stats conservation, valid Stellar
 *    reserves, and consistent ownership transfers report `healthy`.
 *  - Failure paths: balance violations (non-positive amount, >7 decimal stroop
 *    precision, PAID missing txHash, duplicate settlement txHash, stats revenue
 *    conservation drift, Stellar base-reserve breach) and ownership violations
 *    (invalid Stellar seller key, self-transfer, conflicting pending transfers,
 *    unresolved expired transfer, owner drift).
 *  - Retry path: transient storage error recovered by bounded exponential backoff.
 *  - Authorization path: non-admin actor rejected (403); HTTP ops routes gated by admin token.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { EventEmitter } from 'node:events';
import {
  DEFAULT_BASE_RESERVE_STROOPS,
  InvariantMonitorService,
  UnauthorizedInvariantMonitorError,
  computeMinimumReserveStroops,
  parseExactStroops,
} from '../src/ops/invariant-monitor';
import { MemoryInvoiceStorage } from '../src/storage/memory-invoice-storage';
import { MemoryAuditStore } from '../src/audit/audit-service';
import { correlationMiddleware } from '../src/observability/telemetry';
import { createOpsRouter } from '../src/routes/ops.routes';
import type { OwnershipTransferRecord } from '../src/domain/ownership-transfer';
import type { StoredInvoice } from '../src/storage/invoice-storage';

const SELLER_A = `G${'A'.repeat(55)}`;
const SELLER_B = `G${'B'.repeat(55)}`;
const TX_1 = '1'.repeat(64);
const TX_2 = '2'.repeat(64);

function makeInvoice(overrides: Partial<StoredInvoice> = {}): StoredInvoice {
  const now = new Date();
  return {
    id: overrides.id ?? 'inv-1',
    sellerPublicKey: overrides.sellerPublicKey ?? SELLER_A,
    amount: overrides.amount ?? 12.5,
    assetCode: overrides.assetCode ?? 'XLM',
    memo: overrides.memo ?? 'INV-001',
    status: overrides.status ?? 'PENDING',
    createdAt: overrides.createdAt ?? now,
    expiresAt: overrides.expiresAt ?? new Date(now.getTime() + 86_400_000),
    ...overrides,
  };
}

describe('Balance & Ownership Invariant Monitor (#464)', () => {
  it('exact stroop parser & Stellar base-reserve calculator', () => {
    assert.equal(parseExactStroops(1), 10_000_000n);
    assert.equal(parseExactStroops('12.3456789'), 123_456_789n);
    assert.equal(parseExactStroops('0.0000001'), 1n);
    assert.equal(parseExactStroops('0.00000001'), null); // sub-stroop rejected
    assert.equal(parseExactStroops(Number.NaN), null);

    // 2 base reserves + 3 subentries = 5 * 0.5 XLM = 2.5 XLM = 25,000,000 stroops
    assert.equal(computeMinimumReserveStroops(3, DEFAULT_BASE_RESERVE_STROOPS), 25_000_000n);
    // CAP-27 sponsored reserves: (2 + 3 + 2 sponsoring - 1 sponsored) * 0.5 XLM = 6 * 5,000,000 = 30,000,000 stroops
    assert.equal(
      computeMinimumReserveStroops(3, DEFAULT_BASE_RESERVE_STROOPS, {
        numSponsoring: 2,
        numSponsored: 1,
      }),
      30_000_000n
    );
  });

  it('normal path: clean balance, stats, reserve, and ownership state reports healthy', async () => {
    const storage = new MemoryInvoiceStorage();
    const inv = await storage.createInvoice({
      sellerPublicKey: SELLER_A,
      amount: 25.5,
      assetCode: 'XLM',
      expiresInDays: 7,
    });
    await storage.markAsPaid(inv.id, TX_1, SELLER_B);

    const audit = new MemoryAuditStore();
    const monitor = new InvariantMonitorService({
      storage,
      audit,
      accountBalanceProvider: () => [
        {
          accountId: SELLER_A,
          nativeBalanceStroops: 50_000_000n, // 5 XLM > 1.5 XLM reserve (1 subentry)
          subentryCount: 1,
        },
      ],
      ownershipSnapshotProvider: () => ({
        resourceOwners: new Map([[inv.id, SELLER_A]]),
        transfers: [],
      }),
    });

    const report = await monitor.runSweep({ actor: { id: 'ops-1', role: 'ADMIN' } });
    assert.equal(report.status, 'healthy');
    assert.equal(report.counts.total, 0);
    assert.equal(report.scanned.invoices, 1);
    assert.equal(report.scanned.accounts, 1);
    assert.equal(audit.listChronological().length, 0);
  });

  it('failure path: detects all balance invariant violations (precision, missing tx, duplicate tx, conservation drift, reserve breach)', async () => {
    const brokenInvoices: StoredInvoice[] = [
      makeInvoice({ id: 'inv-zero', amount: 0 }),
      makeInvoice({ id: 'inv-substroop', amount: 1.12345678 }),
      makeInvoice({ id: 'inv-paid-notx', status: 'PAID', amount: 10, paymentTxHash: undefined }),
      makeInvoice({ id: 'inv-dup-1', status: 'PAID', amount: 10, paymentTxHash: TX_1 }),
      makeInvoice({ id: 'inv-dup-2', status: 'PAID', amount: 10, paymentTxHash: TX_1 }),
    ];

    const fakeStorage: any = {
      mode: 'test',
      getAllInvoices: async () => brokenInvoices,
      // Deliberately return drifted revenue_by_asset (999 instead of 30)
      getInvoiceStats: async () => [
        {
          total_invoices: 5,
          paid_invoices: 3,
          pending_invoices: 2,
          actionable_invoices: 2,
          expired_invoices: 0,
          revenue_by_asset: { XLM: 999 },
        },
      ],
    };

    const audit = new MemoryAuditStore();
    const monitor = new InvariantMonitorService({
      storage: fakeStorage,
      audit,
      accountBalanceProvider: () => [
        {
          accountId: SELLER_A,
          nativeBalanceStroops: 9_000_000n, // 0.9 XLM < 1.0 XLM minimum (2 base reserves)
          subentryCount: 0,
        },
      ],
    });

    const report = await monitor.runSweep({
      actor: { id: 'ops-1', role: 'MAINTAINER' },
      domains: ['BALANCE'],
    });

    const codes = new Set(report.violations.map((v) => v.code));
    assert.equal(report.status, 'critical');
    assert.ok(codes.has('BALANCE_NON_POSITIVE_AMOUNT'));
    assert.ok(codes.has('BALANCE_STROOP_PRECISION_VIOLATION'));
    assert.ok(codes.has('BALANCE_PAID_MISSING_TX_HASH'));
    assert.ok(codes.has('BALANCE_DUPLICATE_SETTLEMENT_TX'));
    assert.ok(codes.has('BALANCE_STATS_CONSERVATION_DRIFT'));
    assert.ok(codes.has('BALANCE_ACCOUNT_RESERVE_BREACH'));
    assert.equal(audit.listChronological().length, 1);
  });

  it('failure path: detects all ownership invariant violations (invalid key, self-transfer, conflicting pending, expired unresolved, owner drift)', async () => {
    const now = new Date('2026-12-18T12:00:00.000Z');
    const invoices: StoredInvoice[] = [
      makeInvoice({ id: 'inv-bad-key', sellerPublicKey: 'NOT_A_STELLAR_KEY' }),
      makeInvoice({ id: 'inv-drift', sellerPublicKey: SELLER_A }),
    ];

    const fakeStorage: any = {
      mode: 'test',
      getAllInvoices: async () => invoices,
      getInvoiceStats: async () => [],
    };

    const transfers: OwnershipTransferRecord[] = [
      {
        id: 'tr-self',
        resourceType: 'SELLER_ACCOUNT',
        resourceId: 'res-self',
        currentOwnerId: SELLER_A,
        targetOwnerId: SELLER_A,
        transferToken: 'tok1',
        status: 'CANCELLED',
        reason: 'bad',
        createdAt: new Date(now.getTime() - 10_000),
        expiresAt: new Date(now.getTime() + 10_000),
        previousOwnerRolePostTransfer: 'ADMIN',
      },
      {
        id: 'tr-p1',
        resourceType: 'SELLER_ACCOUNT',
        resourceId: 'res-conflict',
        currentOwnerId: SELLER_A,
        targetOwnerId: SELLER_B,
        transferToken: 'tok2',
        status: 'PENDING_ACCEPTANCE',
        reason: 'r1',
        createdAt: new Date(now.getTime() - 20_000),
        expiresAt: new Date(now.getTime() - 1_000), // expired unresolved!
        previousOwnerRolePostTransfer: 'ADMIN',
      },
      {
        id: 'tr-p2',
        resourceType: 'SELLER_ACCOUNT',
        resourceId: 'res-conflict',
        currentOwnerId: SELLER_A,
        targetOwnerId: SELLER_B,
        transferToken: 'tok3',
        status: 'PENDING_ACCEPTANCE',
        reason: 'r2',
        createdAt: new Date(now.getTime() - 10_000),
        expiresAt: new Date(now.getTime() + 60_000),
        previousOwnerRolePostTransfer: 'ADMIN',
      },
      {
        id: 'tr-accepted',
        resourceType: 'SELLER_ACCOUNT',
        resourceId: 'res-owner-drift',
        currentOwnerId: SELLER_A,
        targetOwnerId: SELLER_B,
        transferToken: 'tok4',
        status: 'ACCEPTED',
        reason: 'ok',
        createdAt: new Date(now.getTime() - 30_000),
        acceptedAt: new Date(now.getTime() - 5_000),
        expiresAt: new Date(now.getTime() + 60_000),
        previousOwnerRolePostTransfer: 'ADMIN',
      },
    ];

    const monitor = new InvariantMonitorService({
      storage: fakeStorage,
      ownershipSnapshotProvider: () => ({
        resourceOwners: new Map([
          ['res-owner-drift', SELLER_A], // disagrees with accepted transfer to SELLER_B
          ['inv-drift', SELLER_B], // disagrees with invoice.sellerPublicKey === SELLER_A
        ]),
        transfers,
      }),
    });

    const report = await monitor.runSweep({
      actor: { id: 'ops-1', role: 'ADMIN' },
      domains: ['OWNERSHIP'],
      now,
    });

    const codes = new Set(report.violations.map((v) => v.code));
    assert.equal(report.status, 'critical');
    assert.ok(codes.has('OWNERSHIP_INVALID_SELLER_KEY'));
    assert.ok(codes.has('OWNERSHIP_SELF_TRANSFER_RECORD'));
    assert.ok(codes.has('OWNERSHIP_CONFLICTING_PENDING_TRANSFERS'));
    assert.ok(codes.has('OWNERSHIP_EXPIRED_TRANSFER_UNRESOLVED'));
    assert.ok(codes.has('OWNERSHIP_OWNER_DRIFT'));
    assert.ok(codes.has('OWNERSHIP_INVOICE_OWNER_MISMATCH'));
  });

  it('retry path: recovers cleanly from transient storage failure with bounded exponential backoff', async () => {
    let calls = 0;
    const sleeps: number[] = [];
    const flakyStorage: any = {
      mode: 'test',
      getAllInvoices: async () => {
        calls++;
        if (calls < 3) throw new Error('ECONNRESET transient db blip');
        return [makeInvoice({ id: 'inv-ok', status: 'PAID', amount: 5, paymentTxHash: TX_2 })];
      },
      getInvoiceStats: async () => [
        {
          total_invoices: 1,
          paid_invoices: 1,
          pending_invoices: 0,
          actionable_invoices: 0,
          expired_invoices: 0,
          revenue_by_asset: { XLM: 5 },
        },
      ],
    };

    const monitor = new InvariantMonitorService({
      storage: flakyStorage,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });

    const report = await monitor.runSweepWithRetry({
      actor: { id: 'ops-1', role: 'ADMIN' },
      maxRetries: 3,
      baseDelayMs: 25,
    });
    assert.equal(report.status, 'healthy');
    assert.equal(report.attempts, 3);
    assert.deepEqual(sleeps, [25, 50]);
  });

  it('authorization path: rejects non-admin roles and gates HTTP /api/ops/invariants/* endpoints', async () => {
    const storage = new MemoryInvoiceStorage();
    const monitor = new InvariantMonitorService({ storage });

    await assert.rejects(
      () => monitor.runSweepWithRetry({ actor: { id: 'viewer-1', role: 'VIEWER' } }),
      (err: unknown) => err instanceof UnauthorizedInvariantMonitorError && err.httpStatus === 403
    );

    const app = express();
    app.use(correlationMiddleware());
    app.use(
      '/api',
      createOpsRouter({
        storage,
        adminToken: 'admin-464-secret',
        approvals: null,
        recoveryRunner: { runChecks: async () => ({ ok: true }) } as any,
        invariantMonitor: monitor,
      })
    );

    const invoke = (opts: { method: string; url: string; headers?: Record<string, string>; body?: unknown }) =>
      new Promise<{ status: number; headers: Record<string, string>; body: any }>((resolve, reject) => {
        const hdrs: Record<string, string> = {};
        for (const [k, v] of Object.entries(opts.headers ?? {})) hdrs[k.toLowerCase()] = v;
        const req: any = Object.assign(new EventEmitter(), {
          method: opts.method,
          url: opts.url,
          originalUrl: opts.url,
          headers: hdrs,
          body: opts.body,
          ip: '127.0.0.1',
          socket: { remoteAddress: '127.0.0.1' },
          get: (n: string) => hdrs[n.toLowerCase()],
          header: (n: string) => hdrs[n.toLowerCase()],
        });
        const outHeaders: Record<string, string> = {};
        let statusCode = 200;
        let settled = false;
        const res: any = Object.assign(new EventEmitter(), {
          statusCode: 200,
          setHeader: (n: string, v: string) => {
            outHeaders[n.toLowerCase()] = String(v);
            return res;
          },
          set: (n: string, v: string) => res.setHeader(n, v),
          status: (c: number) => {
            statusCode = c;
            res.statusCode = c;
            return res;
          },
          json: (payload: unknown) => {
            if (settled) return res;
            settled = true;
            res.emit('finish');
            resolve({ status: statusCode, headers: outHeaders, body: payload });
            return res;
          },
          send: (payload: unknown) => {
            if (settled) return res;
            settled = true;
            res.emit('finish');
            resolve({ status: statusCode, headers: outHeaders, body: payload });
            return res;
          },
        });
        (app as any).handle(req, res, (err: unknown) => {
          if (!settled) {
            settled = true;
            reject(err ?? new Error('Unhandled'));
          }
        });
      });

    // Unauthenticated request rejected with 401
    const unauth = await invoke({ method: 'POST', url: '/api/ops/invariants/check' });
    assert.equal(unauth.status, 401);

    // Authenticated with non-admin actorRole rejected with 403
    const forbiddenRole = await invoke({
      method: 'POST',
      url: '/api/ops/invariants/check',
      headers: { Authorization: 'Bearer admin-464-secret' },
      body: { actorId: 'user-1', actorRole: 'VIEWER' },
    });
    assert.equal(forbiddenRole.status, 403);

    // Authorized admin sweep succeeds and populates /status
    const okRes = await invoke({
      method: 'POST',
      url: '/api/ops/invariants/check',
      headers: {
        Authorization: 'Bearer admin-464-secret',
        'X-Correlation-ID': 'ops-inv-464',
      },
      body: { domains: ['BALANCE', 'OWNERSHIP'] },
    });
    assert.equal(okRes.status, 200);
    assert.equal(okRes.body.data.status, 'healthy');
    assert.equal(okRes.body.correlationId, 'ops-inv-464');

    const statusRes = await invoke({
      method: 'GET',
      url: '/api/ops/invariants/status',
      headers: { Authorization: 'Bearer admin-464-secret' },
    });
    assert.equal(statusRes.status, 200);
    assert.equal(statusRes.body.data.latest.sweepId, okRes.body.data.sweepId);
  });
});

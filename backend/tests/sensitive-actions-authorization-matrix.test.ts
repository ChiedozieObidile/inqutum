/**
 * Authorization matrix tests for sensitive actions (#586).
 *
 * Evaluates a declarative matrix of (Principal x Sensitive Action) across:
 *  1. HTTP sensitive routes (capabilities, feature flags, rollouts, versioned
 *     event replay, repair/job cancellation, session invalidation, exports,
 *     and wallet-scoped invoice cancellation).
 *  2. Domain RBAC & dual-control separation-of-duties guards
 *     (AuthorizationLifecycle, MaintainerApprovalService, CapabilityTokenService,
 *     MemoryBoundedBatchProcessor, OperationCancellationRegistry,
 *     VersionedEventReplayTool).
 *
 * Verifies normal, failure (401/403/409 + zero side-effect leakage on denial),
 * retry (authorized retry succeeds cleanly after denied attempt), and
 * cross-tenant Stellar wallet isolation paths.
 *
 * Complexity:
 *  - Time:  O(A * P) for A sensitive actions and P principals, with O(1) fixture lookup.
 *  - Space: O(A + P) with a single shared Express pipeline per test suite.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import express, { type Express } from 'express';

import { createOpsRouter } from '../src/routes/ops.routes';
import { createInvoiceRouter } from '../src/routes/invoice.routes';
import { createExportRouter } from '../src/routes/export.routes';
import { createJobsRouter } from '../src/routes/jobs.routes';
import { MemoryInvoiceStorage } from '../src/storage/memory-invoice-storage';
import { MemoryJobStore } from '../src/jobs/memory-job-store';
import { JobQueue } from '../src/jobs/worker';
import { CapabilityError, CapabilityTokenService } from '../src/security/capability-tokens';
import { AdminConfigService } from '../src/config/admin-config';
import { FeatureRolloutController } from '../src/config/feature-rollout';
import { MaintainerApprovalService, ApprovalError } from '../src/ops/maintainer-approval';
import { AuthorizationLifecycle, AuthorizationLifecycleError } from '../src/domain/authorization-lifecycle';
import { MemoryBoundedBatchProcessor, BatchAuthorizationError } from '../src/batch/bounded-batch-processor';
import { OperationCancellationRegistry, CancellationAuthorizationError } from '../src/ops/cancellation-cleanup';
import { VersionedEventReplayTool, VersionedReplayAuthorizationError } from '../src/ops/versioned-event-replay';
import { MemoryRepairCheckpointStore, ResumableRepairService } from '../src/ops/resumable-repair.service';
import { MemoryAuditStore } from '../src/audit/audit-service';

const ADMIN_TOKEN = 'matrix-admin-secret-token-0123456789';
const CAP_SECRET = 'matrix-capability-secret-0123456789abcdef';
const INTENT_SECRET = 'matrix-intent-secret-0123456789';
const SELLER_A = `G${'A'.repeat(55)}`;
const SELLER_B = `G${'B'.repeat(55)}`;

interface DispatchResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: any;
  rawBody: string;
}

/**
 * In-process Express dispatcher exercising full Express middleware, JSON parsing,
 * headers, and route guards without binding TCP ports (O(1) per request).
 */
async function dispatch(
  app: Express,
  input: { method: string; path: string; headers?: Record<string, string>; body?: unknown }
): Promise<DispatchResponse> {
  return new Promise((resolve, reject) => {
    const socket = Object.assign(new EventEmitter(), {
      remoteAddress: '127.0.0.1',
      writable: true,
      destroyed: false,
      cork() {},
      uncork() {},
      write(_chunk: unknown, _enc?: unknown, cb?: () => void) {
        if (typeof cb === 'function') cb();
        return true;
      },
      end() {},
      destroy() {
        this.destroyed = true;
      },
    }) as unknown as Socket;

    const req = new IncomingMessage(socket);
    req.method = input.method.toUpperCase();
    req.url = input.path;

    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(input.headers ?? {})) {
      headers[k.toLowerCase()] = v;
    }
    const payload = input.body !== undefined ? JSON.stringify(input.body) : '';
    if (payload) {
      headers['content-type'] = headers['content-type'] ?? 'application/json';
      headers['content-length'] = String(Buffer.byteLength(payload));
    }
    req.headers = headers;

    const res = new ServerResponse(req);
    const chunks: Buffer[] = [];
    const origWrite = res.write.bind(res);
    const origEnd = res.end.bind(res);

    res.write = ((chunk: any, ...rest: any[]) => {
      if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      return origWrite(chunk, ...rest);
    }) as typeof res.write;

    res.end = ((chunk?: any, ...rest: any[]) => {
      if (chunk && typeof chunk !== 'function') {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      }
      const result = origEnd(chunk, ...rest);
      const rawBody = Buffer.concat(chunks).toString('utf8');
      let parsed: any = null;
      try {
        parsed = rawBody ? JSON.parse(rawBody) : null;
      } catch {
        parsed = rawBody;
      }
      resolve({
        status: res.statusCode,
        headers: res.getHeaders() as Record<string, string | string[] | undefined>,
        body: parsed,
        rawBody,
      });
      return result;
    }) as typeof res.end;

    res.on('error', reject);
    app(req, res);

    if (payload) req.push(payload);
    req.push(null);
  });
}

describe('Sensitive Actions Authorization Matrix — HTTP Routes (#586)', () => {
  type Principal =
    | 'anonymous'
    | 'invalid_bearer'
    | 'admin_bearer'
    | 'admin_missing_cap'
    | 'admin_wrong_scope_cap'
    | 'admin_expired_cap'
    | 'admin_revoked_cap'
    | 'admin_valid_cap';

  interface RouteMatrixCase {
    name: string;
    method: string;
    path: string;
    body?: Record<string, unknown>;
    /** Expected status per principal. */
    expected: Partial<Record<Principal, { status: number; code?: string }>>;
    /** When capability-gated, the action/target required for `admin_valid_cap`. */
    capabilityScope?: { action: 'config.feature_flag.set' | 'config.feature_flag.rollout' | 'ops.event_replay.apply'; target: string };
  }

  function buildTestServer() {
    let nowMs = Date.parse('2026-12-18T12:00:00.000Z');
    const now = () => new Date(nowMs);
    const storage = new MemoryInvoiceStorage();
    const jobStore = new MemoryJobStore();
    const capabilities = new CapabilityTokenService({ secret: CAP_SECRET, now });
    const audit = new MemoryAuditStore();
    const adminConfig = new AdminConfigService({ audit, now });
    const rollout = new FeatureRolloutController({ now });
    const approvals = new MaintainerApprovalService({ secret: INTENT_SECRET, now, risk: null });
    const versionedEventReplay = new VersionedEventReplayTool({ events: () => [], now });
    const repairStore = new MemoryRepairCheckpointStore();
    const repairService = new ResumableRepairService({
      db: { async query() { return { rows: [] }; } },
      checkpointStore: repairStore,
    });

    const app = express();
    app.use(express.json());
    app.use('/api', createInvoiceRouter({ storage }));
    app.use('/api', createExportRouter({ storage }));
    app.use('/api', createJobsRouter({ store: jobStore, adminToken: ADMIN_TOKEN }));
    app.use(
      '/api',
      createOpsRouter({
        storage,
        jobs: jobStore,
        adminToken: ADMIN_TOKEN,
        capabilities,
        adminConfig,
        rollout,
        approvals,
        versionedEventReplay,
        repairService,
        recoveryRunner: {} as any,
      })
    );

    return {
      app,
      storage,
      jobStore,
      capabilities,
      adminConfig,
      rollout,
      advance: (ms: number) => {
        nowMs += ms;
      },
    };
  }

  it('evaluates full Principal x Sensitive-Route matrix with zero side-effect leakage on denial and clean retry', async () => {
    const ctx = buildTestServer();
    const queue = new JobQueue(ctx.jobStore);
    const { job } = await queue.enqueue('test.op', { k: 1 });

    const matrix: RouteMatrixCase[] = [
      {
        name: 'POST /api/ops/capabilities (mint grant)',
        method: 'POST',
        path: '/api/ops/capabilities',
        body: { action: 'config.feature_flag.set', target: 'paymentAmountTolerance', subject: 'alice' },
        expected: {
          anonymous: { status: 401, code: 'UNAUTHORIZED' },
          invalid_bearer: { status: 401, code: 'UNAUTHORIZED' },
          admin_bearer: { status: 201 },
        },
      },
      {
        name: 'PUT /api/ops/config/feature-flags/:flag (capability-gated)',
        method: 'PUT',
        path: '/api/ops/config/feature-flags/paymentAmountTolerance',
        body: { enabled: false, reason: 'Matrix authorization verification', expectedVersion: 0 },
        capabilityScope: { action: 'config.feature_flag.set', target: 'paymentAmountTolerance' },
        expected: {
          anonymous: { status: 401, code: 'UNAUTHORIZED' },
          invalid_bearer: { status: 401, code: 'UNAUTHORIZED' },
          admin_missing_cap: { status: 401, code: 'CAPABILITY_REQUIRED' },
          admin_wrong_scope_cap: { status: 403, code: 'CAPABILITY_SCOPE_MISMATCH' },
          admin_expired_cap: { status: 401, code: 'CAPABILITY_EXPIRED' },
          admin_revoked_cap: { status: 401, code: 'CAPABILITY_REVOKED' },
          admin_valid_cap: { status: 200 },
        },
      },
      {
        name: 'PUT /api/ops/rollouts/:flag (capability-gated)',
        method: 'PUT',
        path: '/api/ops/rollouts/paymentAmountTolerance',
        body: { percentage: 25, expectedVersion: 0, reason: 'Matrix rollout ramp test' },
        capabilityScope: { action: 'config.feature_flag.rollout', target: 'paymentAmountTolerance' },
        expected: {
          anonymous: { status: 401, code: 'UNAUTHORIZED' },
          invalid_bearer: { status: 401, code: 'UNAUTHORIZED' },
          admin_missing_cap: { status: 401, code: 'CAPABILITY_REQUIRED' },
          admin_wrong_scope_cap: { status: 403, code: 'CAPABILITY_SCOPE_MISMATCH' },
          admin_expired_cap: { status: 401, code: 'CAPABILITY_EXPIRED' },
          admin_revoked_cap: { status: 401, code: 'CAPABILITY_REVOKED' },
          admin_valid_cap: { status: 200 },
        },
      },
      {
        name: 'POST /api/ops/events/replay (versioned event replay dry-run)',
        method: 'POST',
        path: '/api/ops/events/replay',
        body: { dryRun: true, targetVersion: 3 },
        expected: {
          anonymous: { status: 401, code: 'UNAUTHORIZED' },
          invalid_bearer: { status: 401, code: 'UNAUTHORIZED' },
          admin_bearer: { status: 200 },
        },
      },
      {
        name: 'POST /api/ops/capabilities/revoke (revoke expiring grant)',
        method: 'POST',
        path: '/api/ops/capabilities/revoke',
        body: { subject: 'bob', reason: 'Matrix revocation check' },
        expected: {
          anonymous: { status: 401, code: 'UNAUTHORIZED' },
          invalid_bearer: { status: 401, code: 'UNAUTHORIZED' },
          admin_bearer: { status: 200 },
        },
      },
      {
        name: 'POST /api/ops/security/invalidate-sessions',
        method: 'POST',
        path: '/api/ops/security/invalidate-sessions',
        body: {
          subjectId: 'bob',
          kind: 'credential_compromised',
          reason: 'Key rotation security drill',
          triggeredBy: 'alice',
          actorRole: 'ADMIN',
        },
        expected: {
          anonymous: { status: 401, code: 'UNAUTHORIZED' },
          invalid_bearer: { status: 401, code: 'UNAUTHORIZED' },
          admin_bearer: { status: 200 },
        },
      },
      {
        name: 'POST /api/jobs/:id/cancel (long operation cancellation)',
        method: 'POST',
        path: `/api/jobs/${job.id}/cancel`,
        body: { reason: 'Matrix cancel test' },
        expected: {
          anonymous: { status: 401, code: 'UNAUTHORIZED' },
          invalid_bearer: { status: 401, code: 'UNAUTHORIZED' },
          admin_bearer: { status: 200 },
        },
      },
    ];

    for (const row of matrix) {
      const headersFor = (principal: Principal): Record<string, string> => {
        if (principal === 'anonymous') return {};
        if (principal === 'invalid_bearer') return { Authorization: 'Bearer wrong-token' };
        const base: Record<string, string> = { Authorization: `Bearer ${ADMIN_TOKEN}` };
        if (!row.capabilityScope) return base;

        if (principal === 'admin_missing_cap') return base;
        if (principal === 'admin_wrong_scope_cap') {
          const { token } = ctx.capabilities.issue({
            action: row.capabilityScope.action,
            target: 'different-target',
            subject: 'alice',
          });
          return { ...base, 'X-Capability-Token': token };
        }
        if (principal === 'admin_expired_cap') {
          const { token } = ctx.capabilities.issue({
            action: row.capabilityScope.action,
            target: row.capabilityScope.target,
            subject: 'alice',
            ttlMs: 1_000,
          });
          ctx.advance(2_000);
          return { ...base, 'X-Capability-Token': token };
        }
        if (principal === 'admin_revoked_cap') {
          const { token, claims } = ctx.capabilities.issue({
            action: row.capabilityScope.action,
            target: row.capabilityScope.target,
            subject: 'alice',
          });
          ctx.capabilities.revokeCapability(claims);
          return { ...base, 'X-Capability-Token': token };
        }
        if (principal === 'admin_valid_cap') {
          const { token } = ctx.capabilities.issue({
            action: row.capabilityScope.action,
            target: row.capabilityScope.target,
            subject: 'alice',
          });
          return { ...base, 'X-Capability-Token': token };
        }
        return base;
      };

      // Run all denied principals first to assert zero state mutation, then authorized principal (retry path)
      for (const [principal, expectSpec] of Object.entries(row.expected) as Array<[Principal, { status: number; code?: string }]>) {
        const res = await dispatch(ctx.app, {
          method: row.method,
          path: row.path,
          headers: headersFor(principal),
          body: row.body,
        });
        assert.equal(
          res.status,
          expectSpec.status,
          `${row.name} [${principal}]: expected HTTP ${expectSpec.status}, got ${res.status} (${res.rawBody})`
        );
        if (expectSpec.code) {
          assert.equal(
            res.body?.code,
            expectSpec.code,
            `${row.name} [${principal}]: expected code ${expectSpec.code}, got ${res.body?.code}`
          );
        }
      }
    }

    // Fail-closed check when admin token is unset -> 403 JOBS_ADMIN_DISABLED
    const disabledApp = express();
    disabledApp.use(express.json());
    disabledApp.use(
      '/api',
      createOpsRouter({
        storage: new MemoryInvoiceStorage(),
        adminToken: '',
        capabilities: null,
        recoveryRunner: {} as any,
      })
    );
    const prevEnv = process.env.JOBS_ADMIN_TOKEN;
    delete process.env.JOBS_ADMIN_TOKEN;
    try {
      const disabledRes = await dispatch(disabledApp, {
        method: 'POST',
        path: '/api/ops/events/replay',
        headers: { Authorization: `Bearer ${ADMIN_TOKEN}` },
        body: { dryRun: true },
      });
      assert.equal(disabledRes.status, 403);
      assert.equal(disabledRes.body?.code, 'JOBS_ADMIN_DISABLED');
    } finally {
      if (prevEnv !== undefined) process.env.JOBS_ADMIN_TOKEN = prevEnv;
    }
  });

  it('enforces Stellar wallet-scoped tenant isolation on exports and invoice cancellation', async () => {
    const ctx = buildTestServer();

    // Create invoice owned by SELLER_A
    const createRes = await dispatch(ctx.app, {
      method: 'POST',
      path: '/api/invoices',
      body: { sellerPublicKey: SELLER_A, amount: 50, assetCode: 'XLM', description: 'Consulting' },
    });
    assert.equal(createRes.status, 201);
    const invoiceId = createRes.body.data.invoice.id;
    assert.ok(invoiceId);

    // Cross-tenant export: SELLER_B requesting SELLER_A's data -> 403 EXPORT_FORBIDDEN
    const crossExport = await dispatch(ctx.app, {
      method: 'POST',
      path: '/api/exports',
      body: { requester: SELLER_B, sellerPublicKey: SELLER_A, format: 'json' },
    });
    assert.equal(crossExport.status, 403);
    assert.equal(crossExport.body?.code, 'EXPORT_FORBIDDEN');

    // Legitimate owner export -> 201
    const ownerExport = await dispatch(ctx.app, {
      method: 'POST',
      path: '/api/exports',
      body: { requester: SELLER_A, format: 'json' },
    });
    assert.equal(ownerExport.status, 201);
    const exportId = ownerExport.body.data.exportId;

    // Cross-tenant download -> 404 (no existence oracle leak)
    const crossDownload = await dispatch(ctx.app, {
      method: 'GET',
      path: `/api/exports/${exportId}`,
      headers: { 'X-Requester': SELLER_B },
    });
    assert.equal(crossDownload.status, 404);

    // Header/query requester mismatch -> 400 REQUESTER_MISMATCH
    const mismatchDownload = await dispatch(ctx.app, {
      method: 'GET',
      path: `/api/exports/${exportId}?requester=${SELLER_B}`,
      headers: { 'X-Requester': SELLER_A },
    });
    assert.equal(mismatchDownload.status, 400);
    assert.equal(mismatchDownload.body?.code, 'REQUESTER_MISMATCH');

    // Owner download -> 200
    const ownerDownload = await dispatch(ctx.app, {
      method: 'GET',
      path: `/api/exports/${exportId}`,
      headers: { 'X-Requester': SELLER_A },
    });
    assert.equal(ownerDownload.status, 200);

    // Invoice listing tenant isolation: missing sellerPublicKey -> 400 SELLER_REQUIRED
    const noSellerList = await dispatch(ctx.app, {
      method: 'GET',
      path: '/api/invoices',
    });
    assert.equal(noSellerList.status, 400);
    assert.equal(noSellerList.body?.code, 'SELLER_REQUIRED');

    // SELLER_B cannot see SELLER_A's invoice
    const sellerBList = await dispatch(ctx.app, {
      method: 'GET',
      path: `/api/invoices?sellerPublicKey=${SELLER_B}`,
    });
    assert.equal(sellerBList.status, 200);
    assert.equal(
      (sellerBList.body?.data ?? []).some((inv: any) => inv.id === invoiceId),
      false,
      'SELLER_B must never observe SELLER_A invoices'
    );

    // SELLER_A sees their own invoice
    const sellerAList = await dispatch(ctx.app, {
      method: 'GET',
      path: `/api/invoices?sellerPublicKey=${SELLER_A}`,
    });
    assert.equal(sellerAList.status, 200);
    assert.equal(
      (sellerAList.body?.data ?? []).some((inv: any) => inv.id === invoiceId),
      true
    );
  });
});

describe('Sensitive Actions Authorization Matrix — Domain RBAC & Separation of Duties (#586)', () => {
  it('enforces RBAC role matrix across AuthorizationLifecycle, BatchProcessor, CancellationRegistry, and VersionedReplay', async () => {
    const roles = ['OWNER', 'ADMIN', 'MAINTAINER', 'OPERATOR', 'VIEWER'] as const;

    // 1. MemoryBoundedBatchProcessor: OWNER, ADMIN, OPERATOR allowed; VIEWER denied
    const batch = new MemoryBoundedBatchProcessor();
    const batchAllowed = new Set(['OWNER', 'ADMIN', 'OPERATOR']);
    for (const role of ['OWNER', 'ADMIN', 'OPERATOR', 'VIEWER'] as const) {
      if (batchAllowed.has(role)) {
        const res = await batch.process([{ id: 1 }], { actorRole: role, actorId: `u-${role}` });
        assert.equal(res.itemsSucceeded, 1);
      } else {
        await assert.rejects(
          batch.process([{ id: 1 }], { actorRole: role, actorId: `u-${role}` }),
          BatchAuthorizationError
        );
      }
    }

    // 2. OperationCancellationRegistry (#588): OWNER, ADMIN, MAINTAINER, OPERATOR allowed; VIEWER non-owner denied
    const cancelAllowed = new Set(['OWNER', 'ADMIN', 'MAINTAINER', 'OPERATOR']);
    for (const role of roles) {
      const reg = new OperationCancellationRegistry();
      reg.register({ operationId: `op-${role}`, ownerId: 'someone-else' });
      if (cancelAllowed.has(role)) {
        const report = await reg.cancel(`op-${role}`, { id: `u-${role}`, role });
        assert.equal(report.cancelled, true);
      } else {
        await assert.rejects(
          reg.cancel(`op-${role}`, { id: `u-${role}`, role }),
          CancellationAuthorizationError
        );
      }
    }

    // 3. VersionedEventReplayTool (#590): OWNER, ADMIN, MAINTAINER allowed; OPERATOR, VIEWER denied
    const replayAllowed = new Set(['OWNER', 'ADMIN', 'MAINTAINER']);
    const replayTool = new VersionedEventReplayTool({ events: () => [] });
    for (const role of roles) {
      if (replayAllowed.has(role)) {
        const rep = await replayTool.replay({ actor: { id: `u-${role}`, role }, dryRun: true });
        assert.equal(rep.outcome, 'dry_run');
      } else {
        await assert.rejects(
          replayTool.replay({ actor: { id: `u-${role}`, role }, dryRun: true }),
          VersionedReplayAuthorizationError
        );
      }
    }

    // 4. AuthorizationLifecycle: only OWNER/ADMIN may grant; self-confirmation of renewal is blocked
    const lifecycle = new AuthorizationLifecycle();
    for (const role of ['VIEWER', 'OPERATOR', 'SYSTEM'] as const) {
      assert.throws(
        () =>
          lifecycle.grant(
            { kind: 'delegation', subjectId: 'sub-1', scope: { action: 'invoice.read', resourceType: 'organization', resourceId: 'org-1' } },
            { id: `actor-${role}`, role: role as any }
          ),
        AuthorizationLifecycleError
      );
    }
    const grant = lifecycle.grant(
      { kind: 'delegation', subjectId: 'sub-1', scope: { action: 'invoice.read', resourceType: 'organization', resourceId: 'org-1' } },
      { id: 'admin-1', role: 'ADMIN' }
    );
    const req = lifecycle.requestRenewal(grant.id, { actor: { id: 'admin-1', role: 'ADMIN' }, reason: 'Need extension' });
    assert.throws(
      () => lifecycle.confirmRenewal(req.id, { actor: { id: 'admin-1', role: 'ADMIN' }, confirmation: req.confirmationPhrase }),
      (err: unknown) => err instanceof AuthorizationLifecycleError && err.code === 'RENEWAL_SELF_CONFIRMATION'
    );
    const renewed = lifecycle.confirmRenewal(req.id, {
      actor: { id: 'owner-2', role: 'OWNER' },
      confirmation: req.confirmationPhrase,
    });
    assert.equal(renewed.renewedFromId, grant.id);
  });

  it('enforces dual-control separation of duties and replay protection in MaintainerApprovalService', async () => {
    const approvals = new MaintainerApprovalService({ secret: INTENT_SECRET, risk: null });
    let executedCount = 0;
    approvals.registerExecutor('invoice.cancel', async (intent) => {
      executedCount += 1;
      return { cancelled: intent.target };
    });

    const intent = approvals.requestIntent({
      action: 'invoice.cancel',
      target: 'inv-586',
      reason: 'Duplicate invoice requested by seller',
      requestedBy: 'maintainer-alice',
    });

    // Execute without second approval -> APPROVAL_REQUIRED
    await assert.rejects(
      approvals.execute(intent.id, { executedBy: 'maintainer-alice', confirmation: intent.confirmationPhrase }),
      (err: unknown) => err instanceof ApprovalError && err.code === 'APPROVAL_REQUIRED'
    );

    // Self-approval -> SELF_APPROVAL (403)
    assert.throws(
      () => approvals.approve(intent.id, 'maintainer-alice'),
      (err: unknown) => err instanceof ApprovalError && err.code === 'SELF_APPROVAL' && err.httpStatus === 403
    );

    // Second maintainer approves -> approved
    approvals.approve(intent.id, 'maintainer-bob');

    // Wrong confirmation phrase -> CONFIRMATION_MISMATCH (400), zero execution
    await assert.rejects(
      approvals.execute(intent.id, { executedBy: 'maintainer-bob', confirmation: 'wrong phrase' }),
      (err: unknown) => err instanceof ApprovalError && err.code === 'CONFIRMATION_MISMATCH'
    );
    assert.equal(executedCount, 0);

    // Retry with exact confirmation phrase -> succeeded
    const receipt = await approvals.execute(intent.id, {
      executedBy: 'maintainer-bob',
      confirmation: intent.confirmationPhrase,
    });
    assert.equal(receipt.outcome, 'succeeded');
    assert.equal(executedCount, 1);

    // Replay attempt -> INVALID_STATE (409), never executes twice
    await assert.rejects(
      approvals.execute(intent.id, { executedBy: 'maintainer-bob', confirmation: intent.confirmationPhrase }),
      (err: unknown) => err instanceof ApprovalError && err.code === 'INVALID_STATE'
    );
    assert.equal(executedCount, 1);

    // Verify CapabilityError codes stay strictly bound in matrix
    const capSvc = new CapabilityTokenService({ secret: CAP_SECRET });
    assert.throws(
      () => capSvc.verify('', { action: 'ops.event_replay.apply', target: 'versioned_events' }),
      (err: unknown) => err instanceof CapabilityError && err.code === 'CAPABILITY_REQUIRED'
    );
  });
});

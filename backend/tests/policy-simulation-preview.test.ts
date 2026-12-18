/**
 * Paginated affected-record preview for policy simulations (Issues #432 / #534).
 *
 * Covers normal multi-page traversal, policyDiff rollback metadata, read-only
 * verification, HMAC cursor tampering/drift invalidation with retryGuidance,
 * actor authorization, and Express HTTP route integration.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import express from 'express';

import {
  DEFAULT_PREVIEW_PAGE_SIZE,
  MAX_PREVIEW_PAGE_SIZE,
  PolicyPreviewError,
  decodePreviewCursor,
  encodePreviewCursor,
  parsePolicySimulationPreviewRequest,
  runPolicySimulationPreview,
} from '../src/domain/policy-simulation-preview';
import {
  PolicySimulationPermissionError,
  PolicySimulationValidationError,
} from '../src/domain/policy-simulation';
import { DEFAULT_POLICY, type BusinessPolicy } from '../src/domain/policy';
import type { StoredInvoice } from '../src/storage/invoice-storage';
import type { Job } from '../src/jobs/job-types';
import { createOpsRouter } from '../src/routes/ops.routes';

const SECRET = 'policy_preview_hmac_signing_secret_32bytes_min!';
const SELLER_A = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN';
const SELLER_B = 'GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H';
const MAINTAINER = { id: 'maint-ops-1', role: 'maintainer' as const };

function makeInvoice(n: number, overrides: Partial<StoredInvoice> = {}): StoredInvoice {
  const createdAt = new Date(Date.parse('2026-10-01T00:00:00.000Z') + n * 1000);
  return {
    id: `inv-preview-${String(n).padStart(3, '0')}`,
    sellerPublicKey: n % 2 === 0 ? SELLER_B : SELLER_A,
    amount: 200 + n * 50,
    assetCode: n % 3 === 0 ? 'USDC' : 'XLM',
    memo: `INV-PREV-${n}`,
    status: 'PENDING',
    createdAt,
    expiresAt: new Date(createdAt.getTime() + 7 * 86_400_000),
    ...overrides,
  };
}

function makeWorkflow(id: string, invoiceId: string, attempts = 3): Job {
  return {
    id,
    type: 'payment.verify',
    payload: { version: 1, data: { invoiceId } },
    status: 'queued',
    attempts,
    retryPolicy: { maxAttempts: 5, baseDelayMs: 1000, backoffFactor: 2, maxDelayMs: 60_000 },
    runAt: '2026-10-01T01:00:00.000Z',
    lockedUntil: null,
    lockedBy: null,
    idempotencyKey: null,
    correlationId: null,
    errors: [],
    result: null,
    createdAt: '2026-10-01T01:00:00.000Z',
    updatedAt: '2026-10-01T01:00:00.000Z',
    completedAt: null,
  };
}

const SAMPLE_INVOICES: StoredInvoice[] = [
  makeInvoice(1, { amount: 100 }),
  makeInvoice(2, { amount: 600 }),
  makeInvoice(3, { amount: 700, assetCode: 'USDC' }),
  makeInvoice(4, { amount: 800 }),
  makeInvoice(5, { amount: 900, assetCode: 'USDC' }),
  makeInvoice(6, { amount: 1000 }),
];

describe('policy-simulation-preview — cursor encoding & validation (#534)', () => {
  const proposalDigest = 'a'.repeat(64);
  const dataDigest = 'b'.repeat(64);

  it('round-trips a signed cursor cleanly', () => {
    const cursor = encodePreviewCursor(40, proposalDigest, dataDigest, SECRET);
    const offset = decodePreviewCursor(cursor, proposalDigest, dataDigest, SECRET);
    assert.equal(offset, 40);
  });

  it('rejects malformed, empty, oversized, or unsigned cursors with restart retryGuidance', () => {
    const badCursors = [
      '',
      'a'.repeat(1025),
      'no-dot-separator',
      '.leadingdot',
      'trailingdot.',
      'bad-body.bad-sig',
    ];
    for (const bad of badCursors) {
      assert.throws(
        () => decodePreviewCursor(bad, proposalDigest, dataDigest, SECRET),
        (err: unknown) => {
          assert.ok(err instanceof PolicyPreviewError);
          assert.equal(err.code, 'INVALID_PREVIEW_CURSOR');
          assert.equal(err.httpStatus, 400);
          assert.equal(err.retryGuidance.retryable, true);
          assert.equal(err.retryGuidance.action, 'RESTART_FROM_FIRST_PAGE');
          return true;
        },
      );
    }
  });

  it('rejects tampered signature, wrong secret, invalid JSON payload, and bad payload fields', () => {
    const valid = encodePreviewCursor(10, proposalDigest, dataDigest, SECRET);
    const [body, sig] = valid.split('.');

    // Tampered signature
    assert.throws(
      () => decodePreviewCursor(`${body}.${sig.slice(0, -1)}X`, proposalDigest, dataDigest, SECRET),
      (err: unknown) => err instanceof PolicyPreviewError && err.code === 'INVALID_PREVIEW_CURSOR',
    );

    // Wrong signing secret
    assert.throws(
      () => decodePreviewCursor(valid, proposalDigest, dataDigest, 'different_secret_with_at_least_32_chars!'),
      (err: unknown) => err instanceof PolicyPreviewError && err.code === 'INVALID_PREVIEW_CURSOR',
    );

    // Signed invalid JSON body
    const crypto = require('node:crypto') as typeof import('node:crypto');
    const badJsonBody = Buffer.from('{not-json', 'utf8').toString('base64url');
    const badJsonSig = crypto.createHmac('sha256', SECRET).update(badJsonBody, 'utf8').digest('base64url');
    assert.throws(
      () => decodePreviewCursor(`${badJsonBody}.${badJsonSig}`, proposalDigest, dataDigest, SECRET),
      (err: unknown) => err instanceof PolicyPreviewError && /payload is malformed/.test(err.message),
    );

    // Signed payload with wrong version / negative offset
    const badPayloadBody = Buffer.from(
      JSON.stringify({ v: 99, offset: -1, proposal: proposalDigest, data: dataDigest }),
      'utf8',
    ).toString('base64url');
    const badPayloadSig = crypto.createHmac('sha256', SECRET).update(badPayloadBody, 'utf8').digest('base64url');
    assert.throws(
      () => decodePreviewCursor(`${badPayloadBody}.${badPayloadSig}`, proposalDigest, dataDigest, SECRET),
      (err: unknown) => err instanceof PolicyPreviewError && /payload is invalid/.test(err.message),
    );
  });

  it('rejects cursor bound to a different proposal or drifted dataset', () => {
    const cursor = encodePreviewCursor(20, proposalDigest, dataDigest, SECRET);

    assert.throws(
      () => decodePreviewCursor(cursor, 'c'.repeat(64), dataDigest, SECRET),
      (err: unknown) =>
        err instanceof PolicyPreviewError &&
        /different proposal/.test(err.message) &&
        err.retryGuidance.action === 'RESTART_FROM_FIRST_PAGE',
    );

    assert.throws(
      () => decodePreviewCursor(cursor, proposalDigest, 'd'.repeat(64), SECRET),
      (err: unknown) =>
        err instanceof PolicyPreviewError &&
        /Underlying data has changed/.test(err.message) &&
        err.retryGuidance.action === 'RESTART_FROM_FIRST_PAGE',
    );
  });
});

describe('policy-simulation-preview — request parser (#534)', () => {
  it('validates body shape, actor, proposedPolicy, pageSize, fixtureName, cursor, and selection', () => {
    for (const badBody of [null, 'str', [], 42]) {
      assert.throws(
        () => parsePolicySimulationPreviewRequest(badBody),
        (err: unknown) =>
          err instanceof PolicyPreviewError &&
          err.code === 'INVALID_PREVIEW_REQUEST' &&
          err.retryGuidance.action === 'FIX_REQUEST',
      );
    }

    assert.throws(
      () => parsePolicySimulationPreviewRequest({ proposedPolicy: { maxAmount: 500 } }),
      (err: unknown) => err instanceof PolicyPreviewError && /actor\.id is required/.test(err.message),
    );

    assert.throws(
      () => parsePolicySimulationPreviewRequest({ actor: { id: 'm1' } }),
      (err: unknown) => err instanceof PolicyPreviewError && /proposedPolicy is required/.test(err.message),
    );

    for (const badSize of [0, -5, 1.5, MAX_PREVIEW_PAGE_SIZE + 1, 'big']) {
      assert.throws(
        () =>
          parsePolicySimulationPreviewRequest({
            actor: { id: 'm1' },
            proposedPolicy: { maxAmount: 500 },
            pageSize: badSize,
          }),
        (err: unknown) => err instanceof PolicyPreviewError && /pageSize must be an integer/.test(err.message),
      );
    }

    assert.throws(
      () =>
        parsePolicySimulationPreviewRequest({
          actor: { id: 'm1' },
          proposedPolicy: { maxAmount: 500 },
          fixtureName: 'nonexistent',
        }),
      (err: unknown) => err instanceof PolicyPreviewError && /fixtureName must be one of/.test(err.message),
    );

    const parsed = parsePolicySimulationPreviewRequest({
      actor: { id: 'm1' },
      proposedPolicy: { maxAmount: 500 },
      pageSize: 10,
      cursor: 'tok.sig',
      fixtureName: 'standard',
      selection: { sellerPublicKeys: [SELLER_A] },
    });
    assert.deepEqual(parsed.actor, { id: 'm1', role: 'maintainer' });
    assert.equal(parsed.pageSize, 10);
    assert.equal(parsed.cursor, 'tok.sig');
    assert.equal(parsed.fixtureName, 'standard');
    assert.deepEqual(parsed.selection, { sellerPublicKeys: [SELLER_A] });

    const defaults = parsePolicySimulationPreviewRequest({
      actor: { id: 'm2', role: 'admin' },
      proposedPolicy: { maxAmount: 500 },
      selection: ['not-an-object'],
    });
    assert.equal(defaults.pageSize, DEFAULT_PREVIEW_PAGE_SIZE);
    assert.equal(defaults.cursor, null);
    assert.equal(defaults.selection, undefined);
    assert.equal(defaults.actor.role, 'admin');
  });
});

describe('policy-simulation-preview — pagination, policyDiff, drift & auth (#534)', () => {
  const currentPolicy: BusinessPolicy = {
    invoice: {
      ...DEFAULT_POLICY.invoice,
      minAmount: 1,
      maxAmount: 2000,
      allowedAssets: ['XLM', 'USDC'],
    },
  };

  it('walks all pages deterministically, verifies read-only invariant, and reports policyDiff', () => {
    const proposedPolicy = {
      maxAmount: 500,
      allowedAssets: ['XLM'],
      maxRetryAttempts: 2,
      maxPendingInvoicesPerSeller: 10,
    };
    const workflows = [makeWorkflow('wf-1', 'inv-preview-002', 4)];

    const page1 = runPolicySimulationPreview(
      {
        actor: MAINTAINER,
        currentPolicy,
        proposedPolicy,
        invoices: SAMPLE_INVOICES,
        workflows,
        pageSize: 2,
      },
      SECRET,
    );

    assert.equal(page1.summary.readOnlyVerified, true);
    assert.equal(page1.records.length, 2);
    assert.equal(page1.pagination.offset, 0);
    assert.equal(page1.pagination.hasMore, true);
    assert.equal(page1.pagination.totalAffectedRecords, 5);
    assert.ok(page1.pagination.nextCursor);
    assert.ok(page1.summary.affectedWorkflows.length >= 1);
    assert.ok(page1.summary.affectedSellers.length >= 1);

    // Policy diff captures invoice + workflow + seller knobs for rollback reference
    const diffFields = page1.summary.policyDiff.map((d) => d.field);
    assert.ok(diffFields.includes('invoice.maxAmount'));
    assert.ok(diffFields.includes('invoice.allowedAssets'));
    assert.ok(diffFields.includes('workflow.maxRetryAttempts'));
    assert.ok(diffFields.includes('seller.maxPendingInvoicesPerSeller'));

    // Page 2 is idempotently repeatable with the same cursor
    const page2a = runPolicySimulationPreview(
      {
        actor: MAINTAINER,
        currentPolicy,
        proposedPolicy,
        invoices: SAMPLE_INVOICES,
        workflows,
        pageSize: 2,
        cursor: page1.pagination.nextCursor,
      },
      SECRET,
    );
    const page2b = runPolicySimulationPreview(
      {
        actor: MAINTAINER,
        currentPolicy,
        proposedPolicy,
        invoices: SAMPLE_INVOICES,
        workflows,
        pageSize: 2,
        cursor: page1.pagination.nextCursor,
      },
      SECRET,
    );
    assert.deepEqual(page2a.records, page2b.records);
    assert.equal(page2a.pagination.offset, 2);
    assert.equal(page2a.pagination.hasMore, true);
    assert.ok(page2a.pagination.nextCursor);

    // Page 3 (final page)
    const page3 = runPolicySimulationPreview(
      {
        actor: MAINTAINER,
        currentPolicy,
        proposedPolicy,
        invoices: SAMPLE_INVOICES,
        workflows,
        pageSize: 2,
        cursor: page2a.pagination.nextCursor,
      },
      SECRET,
    );
    assert.equal(page3.records.length, 1);
    assert.equal(page3.pagination.offset, 4);
    assert.equal(page3.pagination.hasMore, false);
    assert.equal(page3.pagination.nextCursor, null);

    const seenIds = [...page1.records, ...page2a.records, ...page3.records].map((r) => r.invoiceId);
    assert.equal(new Set(seenIds).size, 5);
  });

  it('invalidates cursor when dataset drifts mid-pagination and allows restart from page 1', () => {
    const proposedPolicy = { maxAmount: 500 };
    const page1 = runPolicySimulationPreview(
      {
        actor: MAINTAINER,
        currentPolicy,
        proposedPolicy,
        invoices: SAMPLE_INVOICES,
        pageSize: 2,
      },
      SECRET,
    );
    assert.ok(page1.pagination.nextCursor);

    // Underlying dataset changes between page 1 and page 2
    const driftedInvoices = [...SAMPLE_INVOICES, makeInvoice(7, { amount: 1500 })];

    assert.throws(
      () =>
        runPolicySimulationPreview(
          {
            actor: MAINTAINER,
            currentPolicy,
            proposedPolicy,
            invoices: driftedInvoices,
            pageSize: 2,
            cursor: page1.pagination.nextCursor,
          },
          SECRET,
        ),
      (err: unknown) =>
        err instanceof PolicyPreviewError &&
        err.code === 'INVALID_PREVIEW_CURSOR' &&
        err.retryGuidance.retryable === true &&
        err.retryGuidance.action === 'RESTART_FROM_FIRST_PAGE',
    );

    // Restart from page 1 succeeds against drifted dataset
    const restarted = runPolicySimulationPreview(
      {
        actor: MAINTAINER,
        currentPolicy,
        proposedPolicy,
        invoices: driftedInvoices,
        pageSize: 2,
      },
      SECRET,
    );
    assert.equal(restarted.pagination.totalAffectedRecords, 6);
    assert.equal(restarted.records.length, 2);
  });

  it('disables cursor pagination when cursorSecret is omitted or too short', () => {
    const page1 = runPolicySimulationPreview(
      {
        actor: MAINTAINER,
        currentPolicy,
        proposedPolicy: { maxAmount: 500 },
        invoices: SAMPLE_INVOICES,
        pageSize: 2,
      },
      'too-short-secret',
    );
    assert.equal(page1.pagination.hasMore, true);
    assert.equal(page1.pagination.nextCursor, null);

    assert.throws(
      () =>
        runPolicySimulationPreview(
          {
            actor: MAINTAINER,
            currentPolicy,
            proposedPolicy: { maxAmount: 500 },
            invoices: SAMPLE_INVOICES,
            pageSize: 2,
            cursor: 'some.cursor',
          },
          undefined,
        ),
      (err: unknown) =>
        err instanceof PolicyPreviewError &&
        err.code === 'INVALID_PREVIEW_CURSOR' &&
        err.retryGuidance.action === 'CONFIGURE_CURSOR_SECRET',
    );
  });

  it('rejects out-of-bounds pageSize, offset beyond totalAffected, unauthorized actor, and invalid proposal', () => {
    assert.throws(
      () =>
        runPolicySimulationPreview(
          {
            actor: MAINTAINER,
            proposedPolicy: { maxAmount: 500 },
            invoices: SAMPLE_INVOICES,
            pageSize: 0,
          },
          SECRET,
        ),
      (err: unknown) => err instanceof PolicyPreviewError && err.code === 'INVALID_PREVIEW_REQUEST',
    );

    // Craft a validly-signed cursor whose offset exceeds totalAffected
    const page1 = runPolicySimulationPreview(
      {
        actor: MAINTAINER,
        currentPolicy,
        proposedPolicy: { maxAmount: 500 },
        invoices: SAMPLE_INVOICES,
        pageSize: 2,
      },
      SECRET,
    );
    const crypto = require('node:crypto') as typeof import('node:crypto');
    const proposalDigest = crypto.createHash('sha256').update(JSON.stringify({ maxAmount: 500 })).digest('hex');
    const outOfRangeCursor = encodePreviewCursor(999, proposalDigest, page1.summary.inputDigestHex, SECRET);

    assert.throws(
      () =>
        runPolicySimulationPreview(
          {
            actor: MAINTAINER,
            currentPolicy,
            proposedPolicy: { maxAmount: 500 },
            invoices: SAMPLE_INVOICES,
            pageSize: 2,
            cursor: outOfRangeCursor,
          },
          SECRET,
        ),
      (err: unknown) =>
        err instanceof PolicyPreviewError &&
        err.code === 'INVALID_PREVIEW_CURSOR' &&
        /beyond the end/.test(err.message),
    );

    // Non-maintainer actor
    assert.throws(
      () =>
        runPolicySimulationPreview(
          {
            actor: { id: 'seller-1', role: 'seller' },
            proposedPolicy: { maxAmount: 500 },
            invoices: SAMPLE_INVOICES,
          },
          SECRET,
        ),
      (err: unknown) => err instanceof PolicySimulationPermissionError && err.httpStatus === 403,
    );

    // Invalid policy proposal
    assert.throws(
      () =>
        runPolicySimulationPreview(
          {
            actor: MAINTAINER,
            proposedPolicy: { maxAmount: -10 },
            invoices: SAMPLE_INVOICES,
          },
          SECRET,
        ),
      (err: unknown) => err instanceof PolicySimulationValidationError && err.httpStatus === 400,
    );
  });
});

describe('POST /api/ops/policy/simulate/preview HTTP route (#534)', () => {
  const ADMIN = 'policy-sim-preview-admin-token';
  let server: Server;
  let base: string;
  let invoices: StoredInvoice[] = [];

  before(async () => {
    const app = express();
    app.use(express.json());
    app.use('/api', (req, res, next) =>
      createOpsRouter({
        storage: {
          getAllInvoices: async () => invoices,
        } as any,
        adminToken: ADMIN,
        approvals: null,
        capabilities: null,
        recoveryRunner: { runChecks: async () => ({ ok: true }) } as any,
        policyPreviewCursorSecret: SECRET,
      })(req, res, next),
    );
    server = app.listen(0);
    await new Promise((resolve) => server.once('listening', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/ops/policy/simulate/preview`;
  });

  after(() => new Promise((resolve) => server.close(resolve)));

  const post = async (body: unknown, token: string | null = ADMIN) => {
    const res = await fetch(base, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as any };
  };

  it('requires admin bearer token', async () => {
    invoices = SAMPLE_INVOICES;
    assert.equal((await post({ actor: MAINTAINER, proposedPolicy: { maxAmount: 500 } }, null)).status, 401);
    assert.equal((await post({ actor: MAINTAINER, proposedPolicy: { maxAmount: 500 } }, 'bad')).status, 401);
  });

  it('paginates live storage results and returns policyDiff + nextCursor', async () => {
    invoices = SAMPLE_INVOICES;
    const p1 = await post({
      actor: MAINTAINER,
      proposedPolicy: { maxAmount: 500 },
      pageSize: 2,
    });
    assert.equal(p1.status, 200);
    assert.equal(p1.body.success, true);
    assert.equal(p1.body.data.records.length, 2);
    assert.equal(p1.body.data.pagination.hasMore, true);
    assert.ok(p1.body.data.pagination.nextCursor);
    assert.ok(p1.body.data.summary.policyDiff.some((d: any) => d.field === 'invoice.maxAmount'));

    const p2 = await post({
      actor: MAINTAINER,
      proposedPolicy: { maxAmount: 500 },
      pageSize: 2,
      cursor: p1.body.data.pagination.nextCursor,
    });
    assert.equal(p2.status, 200);
    assert.equal(p2.body.data.pagination.offset, 2);
  });

  it('supports built-in fixtures and returns structured retryGuidance on cursor errors', async () => {
    const fixtureRes = await post({
      actor: MAINTAINER,
      fixtureName: 'standard',
      proposedPolicy: { maxAmount: 100 },
      pageSize: 5,
    });
    assert.equal(fixtureRes.status, 200);
    assert.equal(fixtureRes.body.data.summary.sourceMode, 'fixture');

    const badCursor = await post({
      actor: MAINTAINER,
      fixtureName: 'standard',
      proposedPolicy: { maxAmount: 100 },
      cursor: 'tampered.signature',
    });
    assert.equal(badCursor.status, 400);
    assert.equal(badCursor.body.code, 'INVALID_PREVIEW_CURSOR');
    assert.equal(badCursor.body.retryGuidance.retryable, true);
    assert.equal(badCursor.body.retryGuidance.action, 'RESTART_FROM_FIRST_PAGE');
  });

  it('enforces maintainer role (403) and policy validation (400) over HTTP', async () => {
    const forbidden = await post({
      actor: { id: 'seller-99', role: 'seller' },
      fixtureName: 'standard',
      proposedPolicy: { maxAmount: 100 },
    });
    assert.equal(forbidden.status, 403);
    assert.equal(forbidden.body.code, 'POLICY_SIMULATION_FORBIDDEN');

    const invalidProp = await post({
      actor: MAINTAINER,
      fixtureName: 'standard',
      proposedPolicy: { unknownField: true },
    });
    assert.equal(invalidProp.status, 400);
    assert.equal(invalidProp.body.code, 'INVALID_POLICY_PROPOSAL');
  });
});

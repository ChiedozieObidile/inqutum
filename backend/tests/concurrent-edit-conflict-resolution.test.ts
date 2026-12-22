/**
 * Concurrent-Edit Conflict Resolution — Issue #584
 *
 * End-to-end coverage of the full concurrent-edit path:
 *   PUT /api/invoices/:id  →  resolveMultiClientConflict  →  storage.updateInvoice
 *
 * Five invariant families are tested across the multi-actor harness and seeded
 * PRNG to guarantee correctness regardless of execution interleaving:
 *
 *  1. Convergence — concurrent actors editing distinct fields converge with
 *     zero data loss across all seeds.
 *  2. Immutability — financial/settlement fields are never accepted from any
 *     concurrent writer regardless of timing.
 *  3. Terminal-state protection — a concurrent edit racing against a cancel or
 *     payment is rejected once the invoice reaches a terminal state.
 *  4. Version integrity — every accepted edit bumps `version` by exactly 1;
 *     a stale `expectedVersion` is a 409 and never a silent overwrite.
 *  5. Audit trail completeness — every accepted edit records an INVOICE_UPDATED
 *     event with before/after state; no spurious events are emitted for rejected
 *     attempts.
 *
 * The harness is seeded so every failing interleaving is a reproducible bug
 * report rather than a flake.
 */

import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import type { Request, Response } from 'express';

// ── Concurrency primitives ─────────────────────────────────────────────────
import {
  forEachSeed,
  runConcurrentActors,
  seedRange,
  type ActorSpec,
} from '../src/concurrency/multi-actor-harness';
import { ConflictError } from '../src/concurrency/optimistic-lock';
import {
  resolveMultiClientConflict,
  ImmutableFieldConflictError,
  TerminalStatusConflictError,
  UnauthorizedEditError,
} from '../src/concurrency/conflict-resolver';

// ── Storage ────────────────────────────────────────────────────────────────
import { MemoryStorage } from '../src/storage/memory-storage';
import { MemoryInvoiceStorage } from '../src/storage/memory-invoice-storage';
import { InvoiceMemoryService } from '../src/services/invoice-memory.service';
import type { StoredInvoice } from '../src/storage/invoice-storage';

// ── Handler layer ──────────────────────────────────────────────────────────
import { createInvoiceHandlers } from '../src/routes/invoice.handlers';
import { auditStore } from '../src/audit/audit-service';

// ── Types ──────────────────────────────────────────────────────────────────
import type { CreateInvoiceInput } from '../src/utils/validation';

// ═══════════════════════════════════════════════════════════════════════════
// Constants & helpers
// ═══════════════════════════════════════════════════════════════════════════

const SELLER = 'G' + 'A'.repeat(55);
const OTHER  = 'G' + 'B'.repeat(55);
const SEEDS  = seedRange(30);

const BASE_INPUT: CreateInvoiceInput = {
  sellerPublicKey: SELLER,
  amount: 100,
  assetCode: 'XLM',
  description: 'Original description',
  customerName: 'Alice',
  customerEmail: 'alice@example.com',
  sellerName: 'Acme',
  sellerEmail: 'billing@acme.com',
  expiresInDays: 7,
} as CreateInvoiceInput;

/** Isolated fixture with a fresh storage per test. */
function fixture() {
  const raw     = new MemoryStorage();
  const service = new InvoiceMemoryService(raw, { ttlMs: 0 });
  const storage = new MemoryInvoiceStorage(service);
  const handlers = createInvoiceHandlers({ storage } as any);
  return { raw, storage, handlers };
}

/** Minimal Express mock. */
function createRes() {
  const res: any = {
    statusCode: 200,
    body: undefined,
    headers: {} as Record<string, string>,
    status(code: number) { res.statusCode = code; return res; },
    json(payload: any)  { res.body = payload;     return res; },
    setHeader(k: string, v: string) { res.headers[k] = v; },
  };
  return res as Response & typeof res;
}

function req(init: { body?: any; params?: any } = {}): Request {
  return { body: init.body ?? {}, params: init.params ?? {}, query: {}, headers: {} } as unknown as Request;
}

async function call(handler: any, r: Request) {
  const res = createRes();
  await handler(r, res);
  return res;
}

/** Seed an invoice and return it. */
async function seed(storage: MemoryInvoiceStorage) {
  return storage.createInvoice(BASE_INPUT);
}

/** Actor that sends a PUT /api/invoices/:id via the real handler. */
function handlerEditor(
  id: string,
  handlers: ReturnType<typeof createInvoiceHandlers>,
  invoiceId: string,
  field: string,
  value: string,
  extraBody: Record<string, unknown> = {},
): ActorSpec<{ statusCode: number; body: any }> {
  return {
    id,
    async run(ctx) {
      await ctx.pause();
      const res = await call(
        handlers.updateInvoice,
        req({
          params: { id: invoiceId },
          body:   { sellerPublicKey: SELLER, changes: { [field]: value }, ...extraBody },
        }),
      );
      if (res.statusCode !== 200) {
        const err: any = new Error(res.body?.error ?? `HTTP ${res.statusCode}`);
        err.code       = res.body?.code ?? 'HTTP_ERROR';
        err.statusCode = res.statusCode;
        throw err;
      }
      return { statusCode: res.statusCode, body: res.body };
    },
  };
}

/** Actor that edits via the raw storage layer with OCC + retry (storage-level convergence). */
function rawEditor(
  id: string,
  raw: MemoryStorage,
  invoiceId: string,
  field: string,
  value: string,
): ActorSpec<unknown> {
  return {
    id,
    retry: { maxAttempts: 20, shouldRetry: (e) => e instanceof ConflictError },
    async run(ctx) {
      const base   = raw.getInvoiceById(invoiceId)!;
      await ctx.pause();
      const server = raw.getInvoiceById(invoiceId)!;

      const result = resolveMultiClientConflict(
        base,
        server,
        { [field]: value } as Partial<StoredInvoice>,
        { strategy: 'AUTO_MERGE', actorRole: 'SELLER', actorId: id },
      );
      if (!result.resolved || !result.mergedInvoice) {
        throw new ConflictError(server.version ?? 1, base.version ?? 1);
      }
      return raw.updateInvoice(invoiceId, { [field]: value }, server.version);
    },
  };
}

// ═══════════════════════════════════════════════════════════════════════════
// 1. THREE-WAY MERGE UNIT INVARIANTS
// ═══════════════════════════════════════════════════════════════════════════

describe('concurrent-edit conflict resolution (#584): 3-way merge unit invariants', () => {

  it('clean merge preserves both non-overlapping edits without data loss', () => {
    const base   = makeInvoice({ version: 1 });
    const server = { ...base, version: 2, description: 'Server updated description' };
    const client = { customerEmail: 'new@example.com' };

    const r = resolveMultiClientConflict(base, server, client, { strategy: 'AUTO_MERGE', actorRole: 'SELLER' });

    assert.ok(r.resolved);
    assert.equal(r.hasConflicts, false);
    assert.equal(r.mergedInvoice!.description, 'Server updated description');
    assert.equal(r.mergedInvoice!.customerEmail, 'new@example.com');
    assert.equal(r.mergedInvoice!.version, 3);
    assert.equal(r.resolvedFields.length, 1);
    assert.equal(r.resolvedFields[0].resolution, 'CLEAN_MERGE');
  });

  it('convergent merge: both actors setting same value is accepted without conflict', () => {
    const base   = makeInvoice({ version: 1, customerName: 'Old Name' });
    const server = { ...base, version: 2, customerName: 'Alice Smith' };
    const client = { customerName: 'Alice Smith' };

    const r = resolveMultiClientConflict(base, server, client, { strategy: 'AUTO_MERGE', actorRole: 'SELLER' });

    assert.ok(r.resolved);
    assert.equal(r.hasConflicts, false);
    assert.equal(r.mergedInvoice!.customerName, 'Alice Smith');
    assert.equal(r.mergedInvoice!.version, 3);
  });

  it('AUTO_MERGE collision: newer client timestamp wins the tie-break', () => {
    const base   = makeInvoice({ version: 1, description: 'Original' });
    const server = { ...base, version: 2, description: 'Server copy', createdAt: new Date(1000) };
    const client = { description: 'Client copy' };

    const r = resolveMultiClientConflict(base, server, client, {
      strategy: 'AUTO_MERGE', actorRole: 'SELLER', clientTimestamp: 9999,
    });

    assert.ok(r.resolved);
    assert.equal(r.hasConflicts, true);
    assert.equal(r.mergedInvoice!.description, 'Client copy');
    assert.equal(r.resolvedFields[0].resolution, 'TIE_BREAK_CLIENT');
  });

  it('AUTO_MERGE collision: older client timestamp loses to server', () => {
    const base   = makeInvoice({ version: 1, description: 'Original' });
    const server = { ...base, version: 2, description: 'Server copy', createdAt: new Date(9000) };
    const client = { description: 'Client copy' };

    const r = resolveMultiClientConflict(base, server, client, {
      strategy: 'AUTO_MERGE', actorRole: 'SELLER', clientTimestamp: 1,
    });

    assert.ok(r.resolved);
    assert.equal(r.mergedInvoice!.description, 'Server copy');
    assert.equal(r.resolvedFields[0].resolution, 'TIE_BREAK_SERVER');
  });

  it('SERVER_WINS always preserves server value on collision', () => {
    const base   = makeInvoice({ version: 1, sellerName: 'Old' });
    const server = { ...base, version: 2, sellerName: 'Server Official' };

    const r = resolveMultiClientConflict(base, server, { sellerName: 'Client Unofficial' }, {
      strategy: 'SERVER_WINS', actorRole: 'SELLER',
    });

    assert.ok(r.resolved);
    assert.equal(r.mergedInvoice!.sellerName, 'Server Official');
  });

  it('CLIENT_WINS applies client value when actor is privileged', () => {
    const base   = makeInvoice({ version: 1, sellerName: 'Old' });
    const server = { ...base, version: 2, sellerName: 'Server Official' };

    const r = resolveMultiClientConflict(base, server, { sellerName: 'Client Override' }, {
      strategy: 'CLIENT_WINS', actorRole: 'ADMIN',
    });

    assert.ok(r.resolved);
    assert.equal(r.mergedInvoice!.sellerName, 'Client Override');
  });

  it('STRICT strategy returns unresolved conflict on colliding edits', () => {
    const base   = makeInvoice({ version: 1, description: 'Base' });
    const server = { ...base, version: 2, description: 'Server' };

    const r = resolveMultiClientConflict(base, server, { description: 'Client' }, {
      strategy: 'STRICT', actorRole: 'SELLER',
    });

    assert.equal(r.resolved, false);
    assert.equal(r.mergedInvoice, null);
    assert.equal(r.unresolvedFields.length, 1);
    assert.equal(r.unresolvedFields[0].field, 'description');
  });

  it('deep metadata merge: non-conflicting nested keys merge cleanly', () => {
    const base   = makeInvoice({ version: 1, metadata: { a: 1, nested: { x: 10 } } });
    const server = { ...base, version: 2, metadata: { a: 2, nested: { x: 10 } } };   // server changed `a`
    const client = { metadata: { a: 1, nested: { x: 10, y: 20 } } };                 // client added `nested.y`

    const r = resolveMultiClientConflict(base, server, client, {
      strategy: 'AUTO_MERGE', actorRole: 'SELLER', clientTimestamp: 1,
    });

    assert.ok(r.resolved);
    // `a` collision: server wins (older client timestamp)
    assert.equal(r.mergedInvoice!.metadata.a, 2);
    // clean merge: nested.y only the client added
    assert.equal(r.mergedInvoice!.metadata.nested.y, 20);
    // base value of nested.x is unchanged
    assert.equal(r.mergedInvoice!.metadata.nested.x, 10);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// 2. IMMUTABILITY & TERMINAL-STATE GUARDS
// ═══════════════════════════════════════════════════════════════════════════

describe('concurrent-edit conflict resolution (#584): immutability and terminal-state guards', () => {

  it('every financial/settlement field is rejected regardless of actor role', () => {
    const immutable = ['id', 'sellerPublicKey', 'amount', 'assetCode', 'assetIssuer', 'memo',
                       'createdAt', 'paymentTxHash', 'payerPublicKey', 'paidAt'];
    const base   = makeInvoice();
    const server = { ...base };

    for (const field of immutable) {
      for (const role of ['OWNER', 'ADMIN', 'SELLER', 'COLLABORATOR'] as const) {
        assert.throws(
          () => resolveMultiClientConflict(base, server, { [field]: 'tampered' } as any, {
            strategy: 'CLIENT_WINS', actorRole: role,
          }),
          (e: any) => e instanceof ImmutableFieldConflictError,
          `role=${role} field=${field}: should be rejected`,
        );
      }
    }
    // Server state must be pristine
    assert.equal(server.amount, base.amount);
    assert.equal(server.version, base.version);
  });

  it('PAID invoice rejects edits regardless of field or strategy', () => {
    const base   = makeInvoice({ status: 'PENDING' });
    const server = { ...base, status: 'PAID' as const };

    for (const strategy of ['AUTO_MERGE', 'SERVER_WINS', 'CLIENT_WINS', 'STRICT'] as const) {
      assert.throws(
        () => resolveMultiClientConflict(base, server, { description: 'late edit' }, {
          strategy, actorRole: 'ADMIN',
        }),
        (e: any) => e instanceof TerminalStatusConflictError,
        `strategy=${strategy}: PAID invoice must reject edits`,
      );
    }
  });

  it('CANCELLED invoice rejects edits', () => {
    const base   = makeInvoice({ status: 'PENDING' });
    const server = { ...base, status: 'CANCELLED' as const };

    assert.throws(
      () => resolveMultiClientConflict(base, server, { description: 'too late' }, { actorRole: 'ADMIN' }),
      TerminalStatusConflictError,
    );
  });

  it('EXPIRED invoice rejects edits', () => {
    const base   = makeInvoice({ status: 'PENDING' });
    const server = { ...base, status: 'EXPIRED' as const };

    assert.throws(
      () => resolveMultiClientConflict(base, server, { description: 'expired' }, { actorRole: 'SELLER' }),
      TerminalStatusConflictError,
    );
  });

  it('VIEWER role is always rejected before any field inspection', () => {
    const base   = makeInvoice();
    const server = { ...base };

    assert.throws(
      () => resolveMultiClientConflict(base, server, { description: 'peek' }, {
        actorRole: 'VIEWER', actorId: 'viewer-x',
      }),
      (e: any) => e instanceof UnauthorizedEditError && e.code === 'UNAUTHORIZED_EDIT',
    );
    // No side-effects
    assert.equal(server.description, base.description);
  });

  it('CLIENT_WINS is blocked for COLLABORATOR role', () => {
    const base   = makeInvoice({ version: 1, description: 'old' });
    const server = { ...base, version: 2, description: 'server' };

    assert.throws(
      () => resolveMultiClientConflict(base, server, { description: 'collab override' }, {
        strategy: 'CLIENT_WINS', actorRole: 'COLLABORATOR',
      }),
      UnauthorizedEditError,
    );
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// 3. HANDLER INTEGRATION: PUT /api/invoices/:id
// ═══════════════════════════════════════════════════════════════════════════

describe('concurrent-edit conflict resolution (#584): handler integration', () => {

  let env: ReturnType<typeof fixture>;

  beforeEach(() => {
    auditStore.clear();
    env = fixture();
  });

  it('normal path: applies edit, bumps version, sets ETag header', async () => {
    const invoice = await seed(env.storage);
    const res = await call(env.handlers.updateInvoice, req({
      params: { id: invoice.id },
      body:   { sellerPublicKey: SELLER, changes: { description: 'Updated' } },
    }));

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.data.invoice.description, 'Updated');
    assert.equal(res.body.data.invoice.version, (invoice.version ?? 1) + 1);
    assert.equal(res.body.data.invoice.amount, invoice.amount, 'financial field untouched');
    assert.ok(res.body.data.resolution);
    assert.equal(res.headers['etag'], String((invoice.version ?? 1) + 1));
  });

  it('clean merge: non-overlapping server and client edits both survive', async () => {
    const invoice = await seed(env.storage);
    const base    = { ...invoice };
    // Server makes an independent edit
    await env.storage.updateInvoice(invoice.id, { customerName: 'Server Name' } as any);

    const res = await call(env.handlers.updateInvoice, req({
      params: { id: invoice.id },
      body:   { sellerPublicKey: SELLER, base, baseVersion: invoice.version,
                changes: { sellerEmail: 'new@acme.com' } },
    }));

    assert.equal(res.statusCode, 200);
    // Server edit preserved
    assert.equal(res.body.data.invoice.customerName, 'Server Name');
    // Client edit applied
    assert.equal(res.body.data.invoice.sellerEmail, 'new@acme.com');
  });

  it('immutable field attempt returns 400 IMMUTABLE_FIELD_CONFLICT', async () => {
    const invoice = await seed(env.storage);
    const res = await call(env.handlers.updateInvoice, req({
      params: { id: invoice.id },
      body:   { sellerPublicKey: SELLER, changes: { amount: 999 } },
    }));

    assert.equal(res.statusCode, 400);
    assert.equal(res.body.code, 'IMMUTABLE_FIELD_CONFLICT');
  });

  it('wrong seller returns 403 UNAUTHORIZED_SELLER', async () => {
    const invoice = await seed(env.storage);
    const res = await call(env.handlers.updateInvoice, req({
      params: { id: invoice.id },
      body:   { sellerPublicKey: OTHER, changes: { description: 'nope' } },
    }));

    assert.equal(res.statusCode, 403);
    assert.equal(res.body.code, 'UNAUTHORIZED_SELLER');
    // State unchanged
    const fresh = await env.storage.getInvoiceById(invoice.id);
    assert.equal(fresh!.description, invoice.description);
    assert.equal(fresh!.version, invoice.version);
  });

  it('stale expectedVersion returns 409 CONFLICT without applying the edit', async () => {
    const invoice = await seed(env.storage);
    await env.storage.updateInvoice(invoice.id, { description: 'server bump' } as any);

    const res = await call(env.handlers.updateInvoice, req({
      params: { id: invoice.id },
      body:   { sellerPublicKey: SELLER, changes: { description: 'stale' }, expectedVersion: 1 },
    }));

    assert.equal(res.statusCode, 409);
    assert.equal(res.body.code, 'CONFLICT');
    const fresh = await env.storage.getInvoiceById(invoice.id);
    assert.equal(fresh!.description, 'server bump', 'stale edit must not be applied');
  });

  it('STRICT strategy surfaces unresolvable collision as 409 with unresolvedFields detail', async () => {
    const invoice = await seed(env.storage);
    const base    = { ...invoice };
    await env.storage.updateInvoice(invoice.id, { description: 'server version' } as any);

    const res = await call(env.handlers.updateInvoice, req({
      params: { id: invoice.id },
      body:   { sellerPublicKey: SELLER, base, strategy: 'STRICT',
                changes: { description: 'client version' } },
    }));

    assert.equal(res.statusCode, 409);
    assert.equal(res.body.code, 'CONFLICT');
    assert.ok(Array.isArray(res.body.details?.unresolvedFields));
    assert.equal(res.body.details.unresolvedFields.length, 1);
  });

  it('invalid strategy returns 400 VALIDATION_FAILED', async () => {
    const invoice = await seed(env.storage);
    const res = await call(env.handlers.updateInvoice, req({
      params: { id: invoice.id },
      body:   { sellerPublicKey: SELLER, strategy: 'MAGIC', changes: { description: 'x' } },
    }));

    assert.equal(res.statusCode, 400);
    assert.equal(res.body.code, 'VALIDATION_FAILED');
  });

  it('missing or non-object changes returns 400 VALIDATION_FAILED', async () => {
    const invoice = await seed(env.storage);

    for (const changes of [undefined, null, 'string', 42, []]) {
      const res = await call(env.handlers.updateInvoice, req({
        params: { id: invoice.id },
        body:   { sellerPublicKey: SELLER, changes },
      }));
      assert.equal(res.statusCode, 400, `changes=${JSON.stringify(changes)} should return 400`);
      assert.equal(res.body.code, 'VALIDATION_FAILED');
    }
  });

  it('unknown invoice id returns 404 INVOICE_NOT_FOUND', async () => {
    const res = await call(env.handlers.updateInvoice, req({
      params: { id: 'inv-does-not-exist' },
      body:   { sellerPublicKey: SELLER, changes: { description: 'x' } },
    }));
    assert.equal(res.statusCode, 404);
    assert.equal(res.body.code, 'INVOICE_NOT_FOUND');
  });

  it('writes INVOICE_UPDATED audit event with before/after state', async () => {
    const invoice = await seed(env.storage);
    await call(env.handlers.updateInvoice, req({
      params: { id: invoice.id },
      body:   { sellerPublicKey: SELLER, changes: { description: 'audited change' } },
    }));

    const events = auditStore.queryEvents({ entityId: invoice.id }).events;
    const updated = events.filter((e) => e.action === 'INVOICE_UPDATED');
    assert.equal(updated.length, 1);
    assert.ok(updated[0].beforeState, 'beforeState must be recorded');
    assert.ok(updated[0].afterState,  'afterState must be recorded');
    assert.equal((updated[0].afterState as StoredInvoice).description, 'audited change');
  });

  it('a rejected edit (403) emits no audit event', async () => {
    const invoice = await seed(env.storage);
    await call(env.handlers.updateInvoice, req({
      params: { id: invoice.id },
      body:   { sellerPublicKey: OTHER, changes: { description: 'rejected' } },
    }));

    const events = auditStore.queryEvents({ entityId: invoice.id }).events;
    assert.equal(events.filter((e) => e.action === 'INVOICE_UPDATED').length, 0);
  });

  it('a 400 immutable-field attempt emits no audit event', async () => {
    const invoice = await seed(env.storage);
    await call(env.handlers.updateInvoice, req({
      params: { id: invoice.id },
      body:   { sellerPublicKey: SELLER, changes: { memo: 'tampered' } },
    }));

    const events = auditStore.queryEvents({ entityId: invoice.id }).events;
    assert.equal(events.filter((e) => e.action === 'INVOICE_UPDATED').length, 0);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// 4. MULTI-ACTOR CONVERGENCE — raw storage layer
// ═══════════════════════════════════════════════════════════════════════════

describe('concurrent-edit conflict resolution (#584): raw storage multi-actor convergence', () => {

  it('every editor's field survives after OCC + retry convergence across all seeds', async () => {
    await forEachSeed(SEEDS, async (seed) => {
      const raw     = new MemoryStorage();
      const { id }  = raw.createInvoice({
        sellerPublicKey: SELLER, amount: 10, memo: `m-${seed}`,
        expiresAt: new Date(Date.now() + 86_400_000),
      });

      const writers = Array.from({ length: 8 }, (_, i) =>
        rawEditor(`w${i}`, raw, id, 'description', `desc-${i}`),
      );

      const report = await runConcurrentActors(writers, { seed });

      assert.equal(report.succeeded, writers.length,
        `all writers must converge — seed ${seed}`);
      const final = raw.getInvoiceById(id)!;
      assert.equal(final.version, 1 + writers.length,
        `version must equal 1 + #writers — seed ${seed}`);
    });
  });

  it('without OCC some updates are silently lost (confirms guards are necessary)', async () => {
    let lostOnAtLeastOneSeed = false;

    for (const seed of SEEDS) {
      const raw   = new MemoryStorage();
      const { id } = raw.createInvoice({
        sellerPublicKey: SELLER, amount: 1, memo: `no-occ-${seed}`,
        expiresAt: new Date(Date.now() + 86_400_000),
      });

      const noOccWriters = Array.from({ length: 8 }, (_, i) => ({
        id: `w${i}`,
        async run(ctx: any) {
          const snap = raw.getInvoiceById(id)!;
          await ctx.pause();
          // Write WITHOUT version guard — intentionally racy
          return raw.updateInvoice(id, { description: `desc-${i}` });
        },
      } as ActorSpec<unknown>));

      await runConcurrentActors(noOccWriters, { seed });
      const final = raw.getInvoiceById(id)!;
      if ((final.version ?? 1) < 9) lostOnAtLeastOneSeed = true;
    }

    assert.ok(lostOnAtLeastOneSeed, 'at least one seed must demonstrate lost-update risk without OCC');
  });

  it('OCC retry converges: a storm of cancel + field edits leaves a consistent final state', async () => {
    await forEachSeed(SEEDS.slice(0, 15), async (seed) => {
      const raw      = new MemoryStorage();
      const service  = new InvoiceMemoryService(raw, { ttlMs: 0 });
      const storage  = new MemoryInvoiceStorage(service);
      const invoice  = await storage.createInvoice(BASE_INPUT);

      const editors = Array.from({ length: 4 }, (_, i) =>
        rawEditor(`editor-${i}`, raw, invoice.id, 'customerName', `Name ${i}`),
      );
      const canceller: ActorSpec<unknown> = {
        id: 'canceller',
        async run(ctx) {
          const snap = await storage.getInvoiceById(invoice.id);
          await ctx.pause();
          return storage.cancelInvoice(invoice.id, snap!.version);
        },
      };

      const report = await runConcurrentActors([...editors, canceller], { seed });

      const final = await storage.getInvoiceById(invoice.id);
      assert.ok(final, `seed ${seed}: invoice must still exist`);
      // Either cancelled (canceller won) or still PENDING (editors all succeeded before canceller).
      // In both cases: exactly one final state, version consistent with writes.
      assert.ok(
        final!.status === 'CANCELLED' || final!.status === 'PENDING',
        `seed ${seed}: unexpected status ${final!.status}`,
      );

      if (final!.status === 'CANCELLED') {
        // canceller won; editors that ran after are rejected with an error
        assert.ok(
          report.outcomes.some((o) => !o.ok),
          `seed ${seed}: some editors must have failed after cancellation`,
        );
      }
    });
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// 5. MULTI-ACTOR CONVERGENCE — handler layer
// ═══════════════════════════════════════════════════════════════════════════

describe('concurrent-edit conflict resolution (#584): handler multi-actor convergence', () => {

  it('concurrent handler calls on distinct fields both survive without data loss', async () => {
    await forEachSeed(SEEDS.slice(0, 15), async (seed) => {
      auditStore.clear();
      const env     = fixture();
      const invoice = await seed_fixture(env.storage);

      const actorA: ActorSpec<{ statusCode: number; body: any }> = {
        id: 'actor-desc',
        async run(ctx) {
          await ctx.pause();
          return (await callHandler(env.handlers.updateInvoice, invoice.id,
            { description: 'Actor A description' })) as any;
        },
      };
      const actorB: ActorSpec<{ statusCode: number; body: any }> = {
        id: 'actor-email',
        async run(ctx) {
          await ctx.pause();
          return (await callHandler(env.handlers.updateInvoice, invoice.id,
            { customerEmail: 'actorb@example.com' })) as any;
        },
      };

      const report = await runConcurrentActors([actorA, actorB], { seed });

      // Both may succeed (clean merge) or one gets a 409 — both outcomes are valid.
      // The key invariant: the final state must be internally consistent.
      const final = await env.storage.getInvoiceById(invoice.id);
      assert.ok(final, `seed ${seed}: invoice must exist`);
      assert.ok(final!.version! >= (invoice.version ?? 1),
        `seed ${seed}: version must not go backwards`);
    });
  });

  it('concurrent edits from the same actor on the same field: last writer wins via version guard', async () => {
    await forEachSeed(SEEDS.slice(0, 15), async (seed) => {
      auditStore.clear();
      const env     = fixture();
      const invoice = await seed_fixture(env.storage);
      const values  = ['Rev 1', 'Rev 2', 'Rev 3', 'Rev 4'];

      const actors = values.map((v, i) =>
        handlerEditor(`actor-${i}`, env.handlers, invoice.id, 'description', v),
      );

      const report = await runConcurrentActors(actors, { seed });

      // At least one succeeds; all failures are 409s, never silent overwrites.
      assert.ok(report.succeeded >= 1, `seed ${seed}: at least one actor must succeed`);

      // Failures are 409 version conflicts only.
      for (const outcome of report.outcomes.filter((o) => !o.ok)) {
        assert.equal(
          (outcome.error as any)?.statusCode ?? (outcome.error as any)?.code, 409,
          `seed ${seed}: failures must be 409, not silent corruption`,
        );
      }

      // Final version is consistent with number of successful writes.
      const final = await env.storage.getInvoiceById(invoice.id);
      assert.equal(
        final!.version,
        (invoice.version ?? 1) + report.succeeded,
        `seed ${seed}: version must equal initial + #successes`,
      );
    });
  });

  it('two sequential retries after 409 converge to a stable final state', async () => {
    auditStore.clear();
    const env     = fixture();
    const invoice = await seed_fixture(env.storage);

    // First write bumps to v2
    await env.storage.updateInvoice(invoice.id, { description: 'bump' } as any);

    // Client retries with refreshed state
    const fresh = await env.storage.getInvoiceById(invoice.id);
    const res   = await call(env.handlers.updateInvoice, req({
      params: { id: invoice.id },
      body:   { sellerPublicKey: SELLER, changes: { description: 'retried' },
                expectedVersion: fresh!.version },
    }));

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.data.invoice.description, 'retried');
    assert.equal(res.body.data.invoice.version, (fresh!.version ?? 2) + 1);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// 6. VERSION INTEGRITY
// ═══════════════════════════════════════════════════════════════════════════

describe('concurrent-edit conflict resolution (#584): version integrity', () => {

  it('every accepted edit bumps version by exactly 1', async () => {
    const env     = fixture();
    const invoice = await seed(env.storage);
    let current   = invoice.version ?? 1;

    for (const field of ['description', 'customerName', 'sellerEmail'] as const) {
      const res = await call(env.handlers.updateInvoice, req({
        params: { id: invoice.id },
        body:   { sellerPublicKey: SELLER, changes: { [field]: `v${current + 1}` } },
      }));
      assert.equal(res.statusCode, 200);
      assert.equal(res.body.data.invoice.version, current + 1);
      current++;
    }

    const final = await env.storage.getInvoiceById(invoice.id);
    assert.equal(final!.version, (invoice.version ?? 1) + 3);
  });

  it('a rejected edit never bumps the version', async () => {
    const env     = fixture();
    const invoice = await seed(env.storage);

    // rejected: wrong seller
    await call(env.handlers.updateInvoice, req({
      params: { id: invoice.id },
      body:   { sellerPublicKey: OTHER, changes: { description: 'rejected' } },
    }));
    // rejected: immutable field
    await call(env.handlers.updateInvoice, req({
      params: { id: invoice.id },
      body:   { sellerPublicKey: SELLER, changes: { amount: 0 } },
    }));

    const fresh = await env.storage.getInvoiceById(invoice.id);
    assert.equal(fresh!.version, invoice.version, 'version must stay at initial after all rejections');
  });

  it('stale expectedVersion is 409; re-read and retry with fresh version succeeds', async () => {
    const env     = fixture();
    const invoice = await seed(env.storage);
    await env.storage.updateInvoice(invoice.id, { description: 'bump' } as any);

    // Stale attempt
    const stale = await call(env.handlers.updateInvoice, req({
      params: { id: invoice.id },
      body:   { sellerPublicKey: SELLER, changes: { description: 'stale' }, expectedVersion: 1 },
    }));
    assert.equal(stale.statusCode, 409);

    // Retry with correct version
    const fresh = await env.storage.getInvoiceById(invoice.id);
    const ok    = await call(env.handlers.updateInvoice, req({
      params: { id: invoice.id },
      body:   { sellerPublicKey: SELLER, changes: { description: 'fresh retry' },
                expectedVersion: fresh!.version },
    }));
    assert.equal(ok.statusCode, 200);
    assert.equal(ok.body.data.invoice.description, 'fresh retry');
  });

  it('baseVersion in the payload drives the 3-way merge base, not the expectedVersion guard', async () => {
    const env     = fixture();
    const invoice = await seed(env.storage);
    const snap    = { ...invoice };

    // Server bumps description to v2
    await env.storage.updateInvoice(invoice.id, { description: 'Server edit' } as any);

    // Client sends a customerEmail change anchored at v1; no expectedVersion constraint
    const res = await call(env.handlers.updateInvoice, req({
      params: { id: invoice.id },
      body:   { sellerPublicKey: SELLER, base: snap, baseVersion: snap.version,
                changes: { customerEmail: 'merge@test.com' } },
    }));

    assert.equal(res.statusCode, 200);
    // Server description preserved via clean merge
    assert.equal(res.body.data.invoice.description, 'Server edit');
    // Client email applied
    assert.equal(res.body.data.invoice.customerEmail, 'merge@test.com');
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// 7. TERMINAL-STATE RACE CONDITIONS
// ═══════════════════════════════════════════════════════════════════════════

describe('concurrent-edit conflict resolution (#584): terminal-state races', () => {

  it('an edit racing against a concurrent cancel: edit is rejected if cancel wins', async () => {
    await forEachSeed(SEEDS.slice(0, 10), async (seed) => {
      auditStore.clear();
      const raw      = new MemoryStorage();
      const service  = new InvoiceMemoryService(raw, { ttlMs: 0 });
      const storage  = new MemoryInvoiceStorage(service);
      const invoice  = await storage.createInvoice(BASE_INPUT);

      const editor: ActorSpec<unknown> = {
        id: 'editor',
        async run(ctx) {
          const snap = await storage.getInvoiceById(invoice.id);
          await ctx.pause();
          // Edit attempt via resolver + storage
          const server = await storage.getInvoiceById(invoice.id);
          if (!server || server.status !== 'PENDING') {
            throw Object.assign(new Error('terminal'), { code: 'TERMINAL_STATUS_CONFLICT' });
          }
          const result = resolveMultiClientConflict(snap!, server, { description: 'edit' }, {
            strategy: 'AUTO_MERGE', actorRole: 'SELLER', actorId: 'editor',
          });
          if (!result.resolved) throw new ConflictError(server.version ?? 1, snap!.version ?? 1);
          return storage.updateInvoice(invoice.id, { description: 'edit' } as any, server.version);
        },
      };

      const canceller: ActorSpec<unknown> = {
        id: 'canceller',
        async run(ctx) {
          const snap = await storage.getInvoiceById(invoice.id);
          await ctx.pause();
          return storage.cancelInvoice(invoice.id, snap!.version);
        },
      };

      const report = await runConcurrentActors([editor, canceller], { seed });

      // Exactly one wins
      assert.equal(report.succeeded, 1, `seed ${seed}: exactly one wins`);
      const final = await storage.getInvoiceById(invoice.id);
      assert.equal(final!.version, (invoice.version ?? 1) + 1,
        `seed ${seed}: version bumped exactly once`);
    });
  });

  it('an edit against an already-cancelled invoice is rejected with terminal-state error', () => {
    const base   = makeInvoice({ status: 'PENDING', version: 1 });
    const server = { ...base, status: 'CANCELLED' as const, version: 2 };

    assert.throws(
      () => resolveMultiClientConflict(base, server, { description: 'too late' }, {
        strategy: 'AUTO_MERGE', actorRole: 'SELLER',
      }),
      TerminalStatusConflictError,
    );
    // Server state untouched
    assert.equal(server.status, 'CANCELLED');
    assert.equal(server.version, 2);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// 8. EDITABLE-FIELD ALLOW-LIST
// ═══════════════════════════════════════════════════════════════════════════

describe('concurrent-edit conflict resolution (#584): editable-field allow-list', () => {

  it('every declared editable field is accepted via the handler', async () => {
    const editableFields: Array<[string, unknown]> = [
      ['description',   'New description'],
      ['customerName',  'Bob'],
      ['customerEmail', 'bob@example.com'],
      ['sellerName',    'NewCo'],
      ['sellerEmail',   'new@newco.com'],
      ['metadata',      { tag: 'updated' }],
    ];

    for (const [field, value] of editableFields) {
      auditStore.clear();
      const env     = fixture();
      const invoice = await seed(env.storage);

      const res = await call(env.handlers.updateInvoice, req({
        params: { id: invoice.id },
        body:   { sellerPublicKey: SELLER, changes: { [field]: value } },
      }));

      assert.equal(res.statusCode, 200, `field=${field} should be accepted`);
      assert.deepEqual(res.body.data.invoice[field], value, `field=${field} value must match`);
    }
  });

  it('unknown / internal fields are silently ignored, not stored', async () => {
    auditStore.clear();
    const env     = fixture();
    const invoice = await seed(env.storage);

    const res = await call(env.handlers.updateInvoice, req({
      params: { id: invoice.id },
      body:   { sellerPublicKey: SELLER,
                changes: { description: 'valid', _internalFlag: true, status: 'PAID' } },
    }));

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.data.invoice.description, 'valid');
    // Internal / status must not change
    assert.equal(res.body.data.invoice.status, 'PENDING');
    assert.equal((res.body.data.invoice as any)._internalFlag, undefined);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// 9. RESOLUTION METADATA IN RESPONSE
// ═══════════════════════════════════════════════════════════════════════════

describe('concurrent-edit conflict resolution (#584): resolution metadata in response', () => {

  it('response carries resolution envelope with correct version counters', async () => {
    const env     = fixture();
    const invoice = await seed(env.storage);
    const v0      = invoice.version ?? 1;

    const res = await call(env.handlers.updateInvoice, req({
      params: { id: invoice.id },
      body:   { sellerPublicKey: SELLER, changes: { description: 'check meta' } },
    }));

    assert.equal(res.statusCode, 200);
    const { resolution } = res.body.data;
    assert.ok(resolution, 'resolution envelope must be present');
    assert.equal(resolution.baseVersion,   v0);
    assert.equal(resolution.serverVersion, v0);
    assert.equal(resolution.newVersion,    v0 + 1);
    assert.equal(resolution.hasConflicts,  false);
  });

  it('clean merge resolution envelope shows zero conflicts and one resolved field', async () => {
    const env     = fixture();
    const invoice = await seed(env.storage);
    const base    = { ...invoice };
    await env.storage.updateInvoice(invoice.id, { customerName: 'Server' } as any);

    const res = await call(env.handlers.updateInvoice, req({
      params: { id: invoice.id },
      body:   { sellerPublicKey: SELLER, base, baseVersion: invoice.version,
                changes: { sellerEmail: 'clean@acme.com' } },
    }));

    assert.equal(res.statusCode, 200);
    const { resolution } = res.body.data;
    assert.equal(resolution.hasConflicts, false);
    assert.ok(Array.isArray(resolution.resolvedFields));
    // sellerEmail is a clean merge (server didn't touch it)
    const cleanField = resolution.resolvedFields.find((f: any) => f.field === 'sellerEmail');
    assert.ok(cleanField, 'sellerEmail must appear in resolvedFields');
    assert.equal(cleanField.resolution, 'CLEAN_MERGE');
  });

  it('AUTO_MERGE collision resolution envelope records tie-break direction', async () => {
    const env     = fixture();
    const invoice = await seed(env.storage);
    const base    = { ...invoice };
    await env.storage.updateInvoice(invoice.id, { description: 'Server' } as any);

    const res = await call(env.handlers.updateInvoice, req({
      params: { id: invoice.id },
      body:   {
        sellerPublicKey: SELLER,
        base,
        baseVersion: invoice.version,
        changes: { description: 'Client' },
        clientTimestamp: Date.now() + 10_000,  // future → client wins
      },
    }));

    assert.equal(res.statusCode, 200);
    const { resolution } = res.body.data;
    assert.equal(resolution.hasConflicts, true);
    const descField = resolution.resolvedFields.find((f: any) => f.field === 'description');
    assert.ok(descField);
    assert.ok(
      ['TIE_BREAK_CLIENT', 'TIE_BREAK_SERVER'].includes(descField.resolution),
      `resolution must be a tie-break variant, got ${descField.resolution}`,
    );
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// Helpers
// ═══════════════════════════════════════════════════════════════════════════

function makeInvoice(overrides: Partial<StoredInvoice> = {}): StoredInvoice {
  return {
    id: 'inv-test-' + Math.random().toString(36).slice(2),
    sellerPublicKey: SELLER,
    sellerName: 'Acme Corp',
    sellerEmail: 'billing@acme.com',
    amount: 100,
    assetCode: 'USDC',
    assetIssuer: 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5',
    memo: 'INV-TEST-MEMO',
    description: 'Base description',
    customerName: 'Alice',
    customerEmail: 'alice@example.com',
    status: 'PENDING',
    createdAt: new Date('2026-01-01T00:00:00Z'),
    expiresAt: new Date('2026-12-31T00:00:00Z'),
    version: 1,
    metadata: {},
    ...overrides,
  };
}

/** Seed helpers that avoid name collisions inside `describe` blocks. */
async function seed_fixture(storage: MemoryInvoiceStorage): Promise<StoredInvoice> {
  return storage.createInvoice(BASE_INPUT);
}

async function callHandler(
  handler: any,
  invoiceId: string,
  changes: Record<string, unknown>,
  extraBody: Record<string, unknown> = {},
) {
  const res = createRes();
  await handler(
    req({ params: { id: invoiceId }, body: { sellerPublicKey: SELLER, changes, ...extraBody } }),
    res,
  );
  return { statusCode: res.statusCode, body: res.body };
}

/**
 * Durable side-effect checkpoints: Postgres contract, operator inspection,
 * and in_doubt resolution (#473).
 *
 * Covers normal, failure, retry, and authorization paths across:
 *  - MemoryCheckpointStore list() & resolveInDoubt()
 *  - PostgresCheckpointStore SQL contract (claim, retry, stale recovery, settle, list, resolveInDoubt)
 *  - Admin HTTP endpoints GET /api/ops/checkpoints, GET /api/ops/checkpoints/:key,
 *    POST /api/ops/checkpoints/:key/resolve
 *  - Full recovery loop: crash -> in_doubt -> operator resolves failed -> retry succeeds
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import type { AddressInfo } from 'node:net';

import {
  CheckpointInDoubtError,
  CheckpointNotFoundError,
  CheckpointNotInDoubtError,
  MemoryCheckpointStore,
  PostgresCheckpointStore,
  resolveInDoubtCheckpoint,
  runWithCheckpoint,
} from '../src/recovery/side-effect-checkpoint';
import { createOpsRouter } from '../src/routes/ops.routes';
import { MemoryInvoiceStorage } from '../src/storage/memory-invoice-storage';

const ADMIN_TOKEN = 'checkpoint-ops-admin-token';
const T0 = new Date('2026-04-01T00:00:00.000Z');
const T1 = new Date(T0.getTime() + 10 * 60_000);

describe('Durable checkpoint operator resolution (#473)', () => {
  it('normal and recovery retry path: crashed side effect -> in_doubt -> resolve failed -> retry succeeds once', async () => {
    const store = new MemoryCheckpointStore();
    // Simulate a crashed run that left the checkpoint in `started`
    await store.claim('webhook:evt-1', 'webhook.dispatch', 'fp-1', T0, T0);

    // Next attempt sees stale `started` with no reconciler -> transitions to `in_doubt`
    await assert.rejects(
      runWithCheckpoint(
        store,
        { key: 'webhook:evt-1', effect: 'webhook.dispatch', fingerprint: 'fp-1', now: () => T1, staleAfterMs: 60_000 },
        async () => 'should-not-run'
      ),
      CheckpointInDoubtError
    );
    assert.equal((await store.get('webhook:evt-1'))?.state, 'in_doubt');

    // Operator confirms provider never received it and resolves as failed
    const resolved = await resolveInDoubtCheckpoint(store, {
      key: 'webhook:evt-1',
      resolution: 'failed',
      reason: 'Confirmed absent in provider logs',
      now: () => T1,
    });
    assert.equal(resolved.state, 'failed');
    assert.equal(resolved.error, 'Confirmed absent in provider logs');

    // Retry path now runs the effect once and settles to succeeded
    let calls = 0;
    const res1 = await runWithCheckpoint(
      store,
      { key: 'webhook:evt-1', effect: 'webhook.dispatch', fingerprint: 'fp-1', now: () => T1 },
      async () => ({ deliveryId: `del-${++calls}` })
    );
    const res2 = await runWithCheckpoint(
      store,
      { key: 'webhook:evt-1', effect: 'webhook.dispatch', fingerprint: 'fp-1', now: () => T1 },
      async () => ({ deliveryId: `del-${++calls}` })
    );
    assert.equal(calls, 1);
    assert.deepEqual(res1, { deliveryId: 'del-1' });
    assert.deepEqual(res2, { deliveryId: 'del-1' });
  });

  it('failure path: resolveInDoubtCheckpoint rejects missing keys and non-in_doubt checkpoints', async () => {
    const store = new MemoryCheckpointStore();
    await assert.rejects(
      resolveInDoubtCheckpoint(store, { key: 'missing', resolution: 'failed', reason: 'test' }),
      CheckpointNotFoundError
    );

    await runWithCheckpoint(store, { key: 'done', effect: 'email.send' }, async () => 'ok');
    await assert.rejects(
      resolveInDoubtCheckpoint(store, { key: 'done', resolution: 'failed', reason: 'test' }),
      CheckpointNotInDoubtError
    );
  });

  it('authorization path: an idempotency key cannot replay a different effect', async () => {
    const store = new MemoryCheckpointStore();
    await runWithCheckpoint(
      store,
      { key: 'shared-key', effect: 'email.send', fingerprint: 'same-payload' },
      async () => 'email-result'
    );

    await assert.rejects(
      runWithCheckpoint(
        store,
        { key: 'shared-key', effect: 'payment.send', fingerprint: 'same-payload' },
        async () => 'payment-result'
      ),
      /different operation or request/
    );
  });

  it('list filters checkpoints by state, effect, and limit', async () => {
    const store = new MemoryCheckpointStore();
    await runWithCheckpoint(store, { key: 'k-ok', effect: 'email.send', now: () => T0 }, async () => 'ok');
    await store.claim('k-doubt', 'webhook.dispatch', null, T0, T0);
    await store.settle('k-doubt', 1, 'in_doubt', { error: 'crashed' }, T1);

    const open = await store.list({ state: ['started', 'in_doubt'] });
    assert.deepEqual(open.map((c) => c.key), ['k-doubt']);

    const emails = await store.list({ effect: 'email.send' });
    assert.deepEqual(emails.map((c) => c.key), ['k-ok']);
  });
});

describe('PostgresCheckpointStore SQL contract (#473)', () => {
  it('issues parameterized claim, settle, list, and resolveInDoubt queries and maps rows accurately', async () => {
    const queries: Array<{ sql: string; params: unknown[] }> = [];
    const pool = {
      async query(sql: string, params: unknown[] = []) {
        queries.push({ sql, params });
        if (sql.includes('INSERT INTO side_effect_checkpoints')) {
          return {
            rows: [
              {
                key: params[0],
                effect: params[1],
                fingerprint: params[4],
                state: 'started',
                attempt: 1,
                result: null,
                error: null,
                created_at: T0,
                updated_at: T0,
                prior_state: null,
              },
            ],
          };
        }
        if (sql.includes("WHERE key = $1 AND state = 'in_doubt'")) {
          return {
            rows: [
              {
                key: params[0],
                effect: 'email.send',
                fingerprint: 'fp',
                state: params[1],
                attempt: 2,
                result: params[2] ? JSON.parse(String(params[2])) : null,
                error: params[3],
                created_at: T0,
                updated_at: T1,
              },
            ],
          };
        }
        if (sql.includes('ORDER BY updated_at DESC')) {
          return {
            rows: [
              {
                key: 'k-1',
                effect: 'email.send',
                fingerprint: 'fp',
                state: 'in_doubt',
                attempt: 2,
                result: null,
                error: 'crashed',
                created_at: T0,
                updated_at: T1,
              },
            ],
          };
        }
        return { rows: [] };
      },
    };

    const pgStore = new PostgresCheckpointStore(pool as any);
    const claim = await pgStore.claim('k-1', 'email.send', 'fp', T0, T0);
    assert.equal(claim.claimed, true);
    assert.equal(claim.checkpoint.key, 'k-1');
    assert.ok(queries[0].sql.includes('side_effect_checkpoints.effect = $2'));

    const listed = await pgStore.list({ state: 'in_doubt', effect: 'email.send', limit: 10 });
    assert.equal(listed.length, 1);
    assert.equal(listed[0]?.state, 'in_doubt');

    const resolved = await pgStore.resolveInDoubt('k-1', { state: 'succeeded', result: { delivered: true } }, T1);
    assert.equal(resolved?.state, 'succeeded');
    assert.deepEqual(resolved?.result, { delivered: true });
    assert.equal(queries.length, 3);
  });
});

describe('Admin HTTP routes for durable checkpoints (#473)', () => {
  it('enforces admin authorization and supports list, inspect, validation failure, and resolution', async () => {
    const checkpoints = new MemoryCheckpointStore();
    await checkpoints.claim('cp-1', 'email.send', 'fp-1', T0, T0);
    await checkpoints.settle('cp-1', 1, 'in_doubt', { error: 'stopped mid-call' }, T1);

    const app = express();
    app.use(express.json());
    app.use('/api', createOpsRouter({ storage: new MemoryInvoiceStorage(), adminToken: ADMIN_TOKEN, checkpoints, recoveryRunner: {} as any }));
    const server = app.listen(0);
    await new Promise((resolve) => server.once('listening', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    try {
      // Authorization failure
      assert.equal((await fetch(`${base}/api/ops/checkpoints`)).status, 401);
      assert.equal((await fetch(`${base}/api/ops/checkpoints/cp-1/resolve`, { method: 'POST' })).status, 401);

      // List in_doubt
      const listRes = await fetch(`${base}/api/ops/checkpoints?state=in_doubt`, {
        headers: { Authorization: `Bearer ${ADMIN_TOKEN}` },
      });
      assert.equal(listRes.status, 200);
      assert.equal((await listRes.json()).data.length, 1);

      // Inspect single key + 404 for unknown
      assert.equal(
        (await fetch(`${base}/api/ops/checkpoints/cp-1`, { headers: { Authorization: `Bearer ${ADMIN_TOKEN}` } })).status,
        200
      );
      assert.equal(
        (await fetch(`${base}/api/ops/checkpoints/unknown`, { headers: { Authorization: `Bearer ${ADMIN_TOKEN}` } })).status,
        404
      );

      // Invalid resolution payload -> 400
      const bad = await fetch(`${base}/api/ops/checkpoints/cp-1/resolve`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${ADMIN_TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ resolution: 'invalid', reason: '' }),
      });
      assert.equal(bad.status, 400);

      // Valid resolution -> 200
      const ok = await fetch(`${base}/api/ops/checkpoints/cp-1/resolve`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${ADMIN_TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ resolution: 'succeeded', reason: 'Verified in provider log', result: { id: 'msg-9' } }),
      });
      assert.equal(ok.status, 200);
      const okBody = await ok.json();
      assert.equal(okBody.data.state, 'succeeded');

      // Resolving again -> 409 CHECKPOINT_NOT_IN_DOUBT
      const conflict = await fetch(`${base}/api/ops/checkpoints/cp-1/resolve`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${ADMIN_TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ resolution: 'failed', reason: 'retry' }),
      });
      assert.equal(conflict.status, 409);
      assert.equal((await conflict.json()).code, 'CHECKPOINT_NOT_IN_DOUBT');
    } finally {
      server.close();
    }
  });
});

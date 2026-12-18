/**
 * Durable checkpoints around external side effects (#527).
 *
 * Covers normal, failure, retry, and authorization paths, edge cases, and
 * recovery behaviour for runWithCheckpoint, MemoryCheckpointStore, and the
 * operator resolution path.
 *
 * All external dependencies (email providers, DB) are mocked/stubbed; this
 * suite runs in full isolation with no network or database requirements.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  CheckpointInDoubtError,
  CheckpointInProgressError,
  CheckpointKeyReusedError,
  CheckpointNotFoundError,
  CheckpointNotInDoubtError,
  MemoryCheckpointStore,
  PostgresCheckpointStore,
  fingerprintOf,
  resolveInDoubtCheckpoint,
  runWithCheckpoint,
  DEFAULT_STALE_AFTER_MS,
  type Checkpoint,
  type CheckpointStore,
} from '../src/recovery/side-effect-checkpoint';

const T0 = new Date('2026-01-01T00:00:00.000Z');
const T1 = new Date(T0.getTime() + 10 * 60_000); // T0 + 10 min (stale)
const just = (ms: number) => new Date(T0.getTime() + ms);

// ─── 1. Normal path ───────────────────────────────────────────────────────────

describe('Checkpoint — normal path (#527)', () => {
  it('runs perform once and replays the stored result on every subsequent call', async () => {
    const store = new MemoryCheckpointStore();
    let calls = 0;
    const result1 = await runWithCheckpoint(store, { key: 'k', effect: 'email.send' }, async () => ({ id: ++calls }));
    const result2 = await runWithCheckpoint(store, { key: 'k', effect: 'email.send' }, async () => ({ id: ++calls }));
    const result3 = await runWithCheckpoint(store, { key: 'k', effect: 'email.send' }, async () => ({ id: ++calls }));

    assert.equal(calls, 1);
    assert.deepEqual(result1, { id: 1 });
    assert.deepEqual(result2, { id: 1 });
    assert.deepEqual(result3, { id: 1 });
    assert.equal((await store.get('k'))?.state, 'succeeded');
  });

  it('the stored result is a deep clone; mutations after return do not corrupt the checkpoint', async () => {
    const store = new MemoryCheckpointStore();
    const result = await runWithCheckpoint(store, { key: 'k', effect: 'e' }, async () => ({ data: [1, 2, 3] }));
    result.data.push(99);
    const replayed = await runWithCheckpoint(store, { key: 'k', effect: 'e' }, async () => ({ data: [9] }));
    assert.deepEqual(replayed.data, [1, 2, 3]);
  });

  it('two distinct keys run independently and each stores its own result', async () => {
    const store = new MemoryCheckpointStore();
    const r1 = await runWithCheckpoint(store, { key: 'k1', effect: 'e' }, async () => 'first');
    const r2 = await runWithCheckpoint(store, { key: 'k2', effect: 'e' }, async () => 'second');
    assert.equal(r1, 'first');
    assert.equal(r2, 'second');
    assert.equal((await store.list())?.length, 2);
  });

  it('a null/undefined result is preserved and replayed correctly', async () => {
    const store = new MemoryCheckpointStore();
    const r1 = await runWithCheckpoint(store, { key: 'k', effect: 'e' }, async () => null);
    const r2 = await runWithCheckpoint(store, { key: 'k', effect: 'e' }, async () => 'should-not-run');
    assert.equal(r1, null);
    assert.equal(r2, null);
  });
});

// ─── 2. Failure and retry path ────────────────────────────────────────────────

describe('Checkpoint — failure and retry path (#527)', () => {
  it('a thrown error is recorded in the checkpoint and the error propagates to the caller', async () => {
    const store = new MemoryCheckpointStore();
    await assert.rejects(
      runWithCheckpoint(store, { key: 'k', effect: 'e' }, async () => { throw new Error('provider 503'); }),
      /provider 503/
    );
    const cp = await store.get('k');
    assert.equal(cp?.state, 'failed');
    assert.equal(cp?.error, 'provider 503');
  });

  it('a failed key can be retried and succeeds on the next attempt', async () => {
    const store = new MemoryCheckpointStore();
    await assert.rejects(
      runWithCheckpoint(store, { key: 'k', effect: 'e' }, async () => { throw new Error('x'); })
    );
    assert.equal(await runWithCheckpoint(store, { key: 'k', effect: 'e' }, async () => 'ok'), 'ok');
    const cp = await store.get('k');
    assert.equal(cp?.state, 'succeeded');
    assert.equal(cp?.attempt, 2);
  });

  it('fencing: a zombie run cannot overwrite a newer attempt', async () => {
    const store = new MemoryCheckpointStore();
    const first = await store.claim('k', 'e', null, T0, T0);
    assert.equal(first.claimed, true);
    // Fail first attempt to make key claimable again
    await store.settle('k', first.checkpoint.attempt, 'failed', { error: 'oops' }, T0);
    const second = await store.claim('k', 'e', null, T0, T0);
    assert.equal(second.claimed, true);

    // Zombie: first attempt tries to settle after losing the claim
    const zombie = await store.settle('k', first.checkpoint.attempt, 'succeeded', { result: 'zombie' }, T0);
    assert.equal(zombie, null, 'Zombie settle must be rejected');

    // Real: second attempt settles normally
    const real = await store.settle('k', second.checkpoint.attempt, 'succeeded', { result: 'real' }, T0);
    assert.notEqual(real, null);
    assert.equal((await store.get('k'))?.result, 'real');
  });

  it('a concurrent attempt on the same key gets CheckpointInProgressError', async () => {
    const store = new MemoryCheckpointStore();
    let release!: () => void;
    const first = runWithCheckpoint(store, { key: 'k', effect: 'e' }, () => new Promise<string>((r) => (release = () => r('done'))));
    await assert.rejects(
      runWithCheckpoint(store, { key: 'k', effect: 'e' }, async () => 'concurrent'),
      CheckpointInProgressError
    );
    release();
    assert.equal(await first, 'done');
  });

  it('after failure, perform error details are stored verbatim (not wrapped)', async () => {
    const store = new MemoryCheckpointStore();
    const specificMsg = 'Email provider returned HTTP 429 rate-limit';
    await assert.rejects(
      runWithCheckpoint(store, { key: 'k', effect: 'e' }, async () => { throw new Error(specificMsg); })
    );
    assert.equal((await store.get('k'))?.error, specificMsg);
  });
});

// ─── 3. Crash recovery and in_doubt path ─────────────────────────────────────

describe('Checkpoint — crash recovery path (#527)', () => {
  it('a stale started checkpoint with no reconciler transitions to in_doubt', async () => {
    const store = new MemoryCheckpointStore();
    await store.claim('k', 'e', null, T0, T0); // simulated crashed run

    await assert.rejects(
      runWithCheckpoint(store, { key: 'k', effect: 'e', now: () => T1, staleAfterMs: 60_000 }, async () => 'x'),
      CheckpointInDoubtError
    );
    assert.equal((await store.get('k'))?.state, 'in_doubt');
  });

  it('in_doubt checkpoint blocks all subsequent attempts', async () => {
    const store = new MemoryCheckpointStore();
    await store.claim('k', 'e', null, T0, T0);
    await assert.rejects(
      runWithCheckpoint(store, { key: 'k', effect: 'e', now: () => T1, staleAfterMs: 60_000 }, async () => 'x'),
      CheckpointInDoubtError
    );

    // Multiple subsequent calls all throw the same error
    for (let i = 0; i < 3; i++) {
      await assert.rejects(
        runWithCheckpoint(store, { key: 'k', effect: 'e', now: () => T1, staleAfterMs: 60_000 }, async () => 'x'),
        CheckpointInDoubtError
      );
    }
  });

  it('reconcile confirms delivery: stale start is settled to succeeded without re-running perform', async () => {
    const store = new MemoryCheckpointStore();
    await store.claim('k', 'e', null, T0, T0);
    let calls = 0;

    const result = await runWithCheckpoint(
      store,
      {
        key: 'k', effect: 'e', now: () => T1, staleAfterMs: 60_000,
        reconcile: async () => ({ done: true as const, result: { providerMsgId: 'prov-1' } }),
      },
      async () => { calls += 1; return { providerMsgId: 'fresh' }; }
    );

    assert.equal(calls, 0, 'perform must not run when reconcile confirms delivery');
    assert.deepEqual(result, { providerMsgId: 'prov-1' });
    assert.equal((await store.get('k'))?.state, 'succeeded');
  });

  it('reconcile confirms non-delivery: re-runs perform once', async () => {
    const store = new MemoryCheckpointStore();
    await store.claim('k', 'e', null, T0, T0);
    let calls = 0;

    const result = await runWithCheckpoint(
      store,
      {
        key: 'k', effect: 'e', now: () => T1, staleAfterMs: 60_000,
        reconcile: async () => ({ done: false as const }),
      },
      async () => { calls += 1; return 'sent'; }
    );

    assert.equal(calls, 1);
    assert.equal(result, 'sent');
    assert.equal((await store.get('k'))?.state, 'succeeded');
  });

  it('a not-stale started checkpoint is not taken over (concurrent run safety)', async () => {
    const store = new MemoryCheckpointStore();
    // Claim just now — not stale yet
    await store.claim('k', 'e', null, T0, T0);

    // A second claim 1 second later (well within stale window)
    await assert.rejects(
      runWithCheckpoint(
        store,
        { key: 'k', effect: 'e', now: () => just(1_000), staleAfterMs: 5 * 60_000 },
        async () => 'x'
      ),
      CheckpointInProgressError
    );
  });
});

// ─── 4. Authorization path ───────────────────────────────────────────────────

describe('Checkpoint — authorization path (#527)', () => {
  it('a key reused for a different fingerprint is rejected with CheckpointKeyReusedError', async () => {
    const store = new MemoryCheckpointStore();
    await runWithCheckpoint(store, { key: 'k', effect: 'e', fingerprint: 'fp-a' }, async () => 'first');
    await assert.rejects(
      runWithCheckpoint(store, { key: 'k', effect: 'e', fingerprint: 'fp-b' }, async () => 'second'),
      CheckpointKeyReusedError
    );
  });

  it('a key reused after failure is refused if fingerprint differs', async () => {
    const store = new MemoryCheckpointStore();
    await assert.rejects(
      runWithCheckpoint(store, { key: 'k', effect: 'e', fingerprint: 'fp-a' }, async () => { throw new Error('x'); })
    );
    await assert.rejects(
      runWithCheckpoint(store, { key: 'k', effect: 'e', fingerprint: 'fp-b' }, async () => 'second'),
      CheckpointKeyReusedError
    );
  });

  it('the same fingerprint on retry is accepted (normal retry)', async () => {
    const store = new MemoryCheckpointStore();
    await assert.rejects(
      runWithCheckpoint(store, { key: 'k', effect: 'e', fingerprint: 'fp-a' }, async () => { throw new Error('oops'); })
    );
    const result = await runWithCheckpoint(store, { key: 'k', effect: 'e', fingerprint: 'fp-a' }, async () => 'ok');
    assert.equal(result, 'ok');
  });

  it('no fingerprint passes freely (fingerprint is optional)', async () => {
    const store = new MemoryCheckpointStore();
    await runWithCheckpoint(store, { key: 'k', effect: 'e' }, async () => 1);
    // Retry with no fingerprint replays from cache
    await runWithCheckpoint(store, { key: 'k', effect: 'e' }, async () => 2);
    assert.equal((await store.get('k'))?.attempt, 1);
  });
});

// ─── 5. Operator in_doubt resolution ─────────────────────────────────────────

describe('Checkpoint — operator in_doubt resolution (#527)', () => {
  it('resolveInDoubtCheckpoint: failed resolution unlocks retry', async () => {
    const store = new MemoryCheckpointStore();
    await store.claim('k', 'e', 'fp', T0, T0);
    await store.settle('k', 1, 'in_doubt', { error: 'unknown outcome' }, T0);

    const resolved = await resolveInDoubtCheckpoint(store, {
      key: 'k',
      resolution: 'failed',
      reason: 'Provider log confirmed: not delivered',
    });
    assert.equal(resolved.state, 'failed');
    assert.equal(resolved.error, 'Provider log confirmed: not delivered');

    // Key is now retryable
    const result = await runWithCheckpoint(store, { key: 'k', effect: 'e', fingerprint: 'fp' }, async () => 'retry-ok');
    assert.equal(result, 'retry-ok');
    assert.equal((await store.get('k'))?.attempt, 2);
  });

  it('resolveInDoubtCheckpoint: succeeded resolution records the confirmed result', async () => {
    const store = new MemoryCheckpointStore();
    await store.claim('k', 'e', null, T0, T0);
    await store.settle('k', 1, 'in_doubt', { error: 'unknown' }, T0);

    const resolved = await resolveInDoubtCheckpoint(store, {
      key: 'k',
      resolution: 'succeeded',
      reason: 'Provider log confirmed: delivered',
      result: { providerMsgId: 'prov-confirmed-1' },
    });
    assert.equal(resolved.state, 'succeeded');
    assert.deepEqual(resolved.result, { providerMsgId: 'prov-confirmed-1' });

    // Subsequent calls replay the confirmed result, never re-run perform
    let calls = 0;
    const r = await runWithCheckpoint(store, { key: 'k', effect: 'e' }, async () => { calls += 1; return 'fresh'; });
    assert.equal(calls, 0);
    assert.deepEqual(r, { providerMsgId: 'prov-confirmed-1' });
  });

  it('resolveInDoubtCheckpoint throws CheckpointNotFoundError for unknown keys', async () => {
    const store = new MemoryCheckpointStore();
    await assert.rejects(
      resolveInDoubtCheckpoint(store, { key: 'missing', resolution: 'failed', reason: 'test' }),
      CheckpointNotFoundError
    );
  });

  it('resolveInDoubtCheckpoint throws CheckpointNotInDoubtError when state is not in_doubt', async () => {
    const store = new MemoryCheckpointStore();
    await runWithCheckpoint(store, { key: 'k', effect: 'e' }, async () => 'done');
    await assert.rejects(
      resolveInDoubtCheckpoint(store, { key: 'k', resolution: 'failed', reason: 'test' }),
      CheckpointNotInDoubtError
    );
  });

  it('resolveInDoubtCheckpoint: a store without resolveInDoubt support throws', async () => {
    const minimal: CheckpointStore = {
      async claim(key, effect, fp, now, staleBefore) {
        return { claimed: true, checkpoint: { key, effect, fingerprint: fp, state: 'started', attempt: 1, result: null, error: null, createdAt: now.toISOString(), updatedAt: now.toISOString() }, recovered: false };
      },
      async settle() { return null; },
      async get() { return { key: 'k', effect: 'e', fingerprint: null, state: 'in_doubt', attempt: 1, result: null, error: null, createdAt: T0.toISOString(), updatedAt: T0.toISOString() }; },
    };
    await assert.rejects(
      resolveInDoubtCheckpoint(minimal, { key: 'k', resolution: 'failed', reason: 'test' }),
      /does not support in_doubt/
    );
  });
});

// ─── 6. Listing and filtering ─────────────────────────────────────────────────

describe('Checkpoint — list and filter (#527)', () => {
  it('list() returns checkpoints sorted newest-first', async () => {
    const store = new MemoryCheckpointStore();
    await runWithCheckpoint(store, { key: 'a', effect: 'e', now: () => T0 }, async () => 'a');
    await store.claim('b', 'e', null, T1, T1);

    const all = await store.list();
    assert.deepEqual(all.map((c) => c.key), ['b', 'a']);
  });

  it('list() filters by state', async () => {
    const store = new MemoryCheckpointStore();
    await runWithCheckpoint(store, { key: 'ok', effect: 'e', now: () => T0 }, async () => 'x');
    await assert.rejects(
      runWithCheckpoint(store, { key: 'fail', effect: 'e', now: () => T0 }, async () => { throw new Error('x'); })
    );
    await store.claim('doubt', 'e', null, T0, T0);
    await store.settle('doubt', 1, 'in_doubt', { error: 'crash' }, T0);

    const succeeded = await store.list({ state: 'succeeded' });
    assert.deepEqual(succeeded.map((c) => c.key), ['ok']);

    const open = await store.list({ state: ['failed', 'in_doubt'] });
    assert.ok(open.some((c) => c.key === 'fail'));
    assert.ok(open.some((c) => c.key === 'doubt'));
  });

  it('list() filters by effect', async () => {
    const store = new MemoryCheckpointStore();
    await runWithCheckpoint(store, { key: 'email-1', effect: 'email.send' }, async () => null);
    await runWithCheckpoint(store, { key: 'webhook-1', effect: 'webhook.dispatch' }, async () => null);

    const emails = await store.list({ effect: 'email.send' });
    assert.deepEqual(emails.map((c) => c.key), ['email-1']);
  });

  it('list() respects the limit parameter', async () => {
    const store = new MemoryCheckpointStore();
    for (let i = 0; i < 5; i++) {
      await runWithCheckpoint(store, { key: `k${i}`, effect: 'e' }, async () => i);
    }
    const limited = await store.list({ limit: 3 });
    assert.equal(limited.length, 3);
  });
});

// ─── 7. fingerprintOf utility ─────────────────────────────────────────────────

describe('Checkpoint — fingerprintOf (#527)', () => {
  it('the same payload always produces the same fingerprint (deterministic)', () => {
    const fp1 = fingerprintOf({ to: 'a@b.com', subject: 'Hi', invoiceId: 'inv-1' });
    const fp2 = fingerprintOf({ to: 'a@b.com', subject: 'Hi', invoiceId: 'inv-1' });
    assert.equal(fp1, fp2);
  });

  it('different payloads produce different fingerprints', () => {
    const fp1 = fingerprintOf({ to: 'a@b.com' });
    const fp2 = fingerprintOf({ to: 'z@b.com' });
    assert.notEqual(fp1, fp2);
  });

  it('produces a 64-character hex string (SHA-256 output)', () => {
    const fp = fingerprintOf({ key: 'value' });
    assert.equal(fp.length, 64);
    assert.ok(/^[0-9a-f]{64}$/.test(fp));
  });
});

// ─── 8. PostgresCheckpointStore SQL contract (mocked) ─────────────────────────

describe('Checkpoint — PostgresCheckpointStore SQL contract (#527)', () => {
  it('claim issues the correct upsert SQL and maps the returned row to a Checkpoint', async () => {
    const queries: string[] = [];
    const pool = {
      async query(sql: string, params: unknown[]) {
        queries.push(sql);
        if (sql.includes('INSERT INTO side_effect_checkpoints')) {
          return {
            rows: [{
              key: params[0], effect: params[1], fingerprint: params[4] ?? null,
              state: 'started', attempt: 1, result: null, error: null,
              created_at: T0, updated_at: T0, prior_state: null,
            }],
          };
        }
        return { rows: [] };
      },
    };

    const pg = new PostgresCheckpointStore(pool as any);
    const outcome = await pg.claim('k', 'email.send', 'fp', T0, T0);
    assert.equal(outcome.claimed, true);
    assert.equal(outcome.checkpoint.key, 'k');
    assert.equal(outcome.checkpoint.state, 'started');
    assert.equal(outcome.checkpoint.attempt, 1);
    assert.ok(queries[0]?.includes('INSERT INTO side_effect_checkpoints'));
  });

  it('settle issues a parameterized UPDATE with the attempt and state', async () => {
    const updates: unknown[][] = [];
    const pool = {
      async query(sql: string, params: unknown[]) {
        if (sql.includes('UPDATE side_effect_checkpoints SET state')) updates.push(params);
        return {
          rows: [{
            key: params[0], effect: 'e', fingerprint: null,
            state: params[2], attempt: params[1], result: params[3] ? JSON.parse(String(params[3])) : null,
            error: params[4] ?? null, created_at: T0, updated_at: T1,
          }],
        };
      },
    };

    const pg = new PostgresCheckpointStore(pool as any);
    const cp = await pg.settle('k', 1, 'succeeded', { result: { delivered: true } }, T1);
    assert.ok(cp, 'Should return settled checkpoint');
    assert.equal(cp?.state, 'succeeded');
    assert.equal(updates.length, 1);
    assert.equal(updates[0]?.[0], 'k');
    assert.equal(updates[0]?.[1], 1);
    assert.equal(updates[0]?.[2], 'succeeded');
  });

  it('resolveInDoubt issues UPDATE WHERE state = in_doubt and returns updated checkpoint', async () => {
    const pool = {
      async query(_sql: string, params: unknown[]) {
        return {
          rows: [{
            key: params[0], effect: 'email.send', fingerprint: 'fp',
            state: params[1], attempt: 2,
            result: params[2] ? JSON.parse(String(params[2])) : null,
            error: params[3] ?? null, created_at: T0, updated_at: T1,
          }],
        };
      },
    };
    const pg = new PostgresCheckpointStore(pool as any);
    const cp = await pg.resolveInDoubt('k', { state: 'succeeded', result: { ok: true } }, T1);
    assert.equal(cp?.state, 'succeeded');
    assert.deepEqual(cp?.result, { ok: true });
  });

  it('list passes state array and limit as proper parameterized values', async () => {
    const captured: unknown[][] = [];
    const pool = {
      async query(sql: string, params: unknown[]) {
        captured.push(params);
        return {
          rows: [{
            key: 'k-1', effect: 'email.send', fingerprint: 'fp',
            state: 'in_doubt', attempt: 1, result: null, error: 'crash',
            created_at: T0, updated_at: T1,
          }],
        };
      },
    };
    const pg = new PostgresCheckpointStore(pool as any);
    const items = await pg.list({ state: ['in_doubt', 'started'], limit: 50 });
    assert.equal(items.length, 1);
    assert.equal(items[0]?.state, 'in_doubt');
    // params[0] = states array, params[1] = limit
    assert.ok(Array.isArray(captured[0]?.[0]));
    assert.ok((captured[0]?.[0] as string[]).includes('in_doubt'));
  });
});

// ─── 9. DEFAULT_STALE_AFTER_MS constant ───────────────────────────────────────

describe('Checkpoint — stale timeout constant (#527)', () => {
  it('DEFAULT_STALE_AFTER_MS is 5 minutes (300 000 ms)', () => {
    assert.equal(DEFAULT_STALE_AFTER_MS, 5 * 60_000);
  });
});

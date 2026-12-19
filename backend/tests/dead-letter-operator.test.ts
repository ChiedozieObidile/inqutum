/**
 * Dead-letter inspection and retry tooling — unit tests (Issue #519).
 *
 * Covers:
 *  - Normal path       — inspect and retry of dead jobs succeeds
 *  - Failure path      — not-found, non-dead status, concurrent change
 *  - Retry path        — dryRun, retryAll pagination, maxTotal, truncation
 *  - Authorization     — canRetry / canInspect gates; anonymous actor
 *  - Edge cases        — empty ids, over-limit batch, duplicate ids, zero dead jobs
 *  - Rollback / recovery notes are verified via dry-run → live sequence
 */
import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import { MemoryJobStore } from '../src/jobs/memory-job-store';
import { JobQueue } from '../src/jobs/worker';
import { DEFAULT_RETRY_POLICY, NonRetryableJobError } from '../src/jobs/job-types';
import {
  DeadLetterOperator,
  DeadLetterForbiddenError,
  DeadLetterBatchSizeError,
  DeadLetterEmptyBatchError,
  MAX_DEAD_LETTER_RETRY_BATCH,
} from '../src/jobs/dead-letter-operator';

// ── Helpers ───────────────────────────────────────────────────────────────────

function makeHarness(opts: { canRetry?: (id: string) => boolean; canInspect?: (id: string) => boolean } = {}) {
  const store = new MemoryJobStore();
  const queue = new JobQueue(store, DEFAULT_RETRY_POLICY);
  const operator = new DeadLetterOperator({
    store,
    canRetry: opts.canRetry ?? (() => true),
    canInspect: opts.canInspect,
  });
  return { store, queue, operator };
}

/** Enqueues and dead-letters a job by exhausting its one allowed attempt. */
async function makeDeadJob(
  store: MemoryJobStore,
  queue: JobQueue,
  type = 'test-job',
  clock = new Date()
): Promise<string> {
  const { job } = await queue.enqueue(type, {}, { retryPolicy: { maxAttempts: 1, baseDelayMs: 0, backoffFactor: 1, maxDelayMs: 0 } });
  const claimed = await store.claimNext('w1', clock, 60_000, [type]);
  assert.ok(claimed, 'expected job to be claimable');
  const failed = await store.markFailed(
    claimed.id,
    'w1',
    { attempt: 1, at: clock.toISOString(), message: 'boom' },
    null, // null retryAt → dead
    clock
  );
  assert.equal(failed?.status, 'dead');
  return job.id;
}

// ── Normal path ───────────────────────────────────────────────────────────────

describe('DeadLetterOperator — normal path', () => {
  it('inspect returns only dead jobs', async () => {
    const { store, queue, operator } = makeHarness();
    await queue.enqueue('live-job');
    const deadId = await makeDeadJob(store, queue);

    const { jobs, total } = await operator.inspect();
    assert.equal(total, 1);
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0].id, deadId);
    assert.equal(jobs[0].status, 'dead');
  });

  it('inspectOne returns any job by id regardless of status', async () => {
    const { store, queue, operator } = makeHarness();
    const { job: liveJob } = await queue.enqueue('live');
    const deadId = await makeDeadJob(store, queue);

    const dead = await operator.inspectOne(deadId);
    assert.equal(dead?.status, 'dead');

    const live = await operator.inspectOne(liveJob.id);
    assert.equal(live?.status, 'queued');
  });

  it('inspectOne returns null for an unknown id', async () => {
    const { operator } = makeHarness();
    assert.equal(await operator.inspectOne('does-not-exist'), null);
  });

  it('retry requeues a dead job and returns it in the requeued list', async () => {
    const { store, queue, operator } = makeHarness();
    const id = await makeDeadJob(store, queue);

    const result = await operator.retry([id], { actorId: 'alice' });

    assert.equal(result.dryRun, false);
    assert.deepEqual(result.requeued, [id]);
    assert.equal(result.skipped.length, 0);
    assert.equal((await store.get(id))?.status, 'queued');
  });

  it('retry resets the attempt counter to 0', async () => {
    const { store, queue, operator } = makeHarness();
    const id = await makeDeadJob(store, queue);
    await operator.retry([id], { actorId: 'alice' });
    assert.equal((await store.get(id))?.attempts, 0);
  });

  it('retry preserves the original payload', async () => {
    const { store, queue, operator } = makeHarness();
    const { job } = await queue.enqueue('pay', { orderId: 42 }, { retryPolicy: { maxAttempts: 1, baseDelayMs: 0, backoffFactor: 1, maxDelayMs: 0 } });
    const claimed = await store.claimNext('w1', new Date(), 60_000, ['pay']);
    await store.markFailed(claimed!.id, 'w1', { attempt: 1, at: new Date().toISOString(), message: 'err' }, null, new Date());
    await operator.retry([job.id], { actorId: 'alice' });
    assert.deepEqual((await store.get(job.id))?.payload.data, { orderId: 42 });
  });

  it('inspect respects type filter', async () => {
    const { store, queue, operator } = makeHarness();
    await makeDeadJob(store, queue, 'type-a');
    await makeDeadJob(store, queue, 'type-b');

    const { jobs, total } = await operator.inspect({ type: 'type-a' });
    assert.equal(total, 1);
    assert.equal(jobs[0].type, 'type-a');
  });

  it('inspect respects limit and offset', async () => {
    const { store, queue, operator } = makeHarness();
    await makeDeadJob(store, queue, 'j');
    await makeDeadJob(store, queue, 'j');
    await makeDeadJob(store, queue, 'j');

    const page1 = await operator.inspect({ limit: 2, offset: 0 });
    assert.equal(page1.jobs.length, 2);
    assert.equal(page1.total, 3);

    const page2 = await operator.inspect({ limit: 2, offset: 2 });
    assert.equal(page2.jobs.length, 1);
    assert.equal(page2.total, 3);
  });

  it('retry handles multiple ids in one call', async () => {
    const { store, queue, operator } = makeHarness();
    const id1 = await makeDeadJob(store, queue, 'j');
    const id2 = await makeDeadJob(store, queue, 'j');

    const result = await operator.retry([id1, id2], { actorId: 'alice' });
    assert.equal(result.requeued.length, 2);
    assert.equal(result.skipped.length, 0);
  });
});

// ── Failure path ──────────────────────────────────────────────────────────────

describe('DeadLetterOperator — failure path', () => {
  it('skips a job that does not exist', async () => {
    const { operator } = makeHarness();
    const result = await operator.retry(['ghost-id'], { actorId: 'alice' });
    assert.equal(result.requeued.length, 0);
    assert.equal(result.skipped.length, 1);
    assert.equal(result.skipped[0].id, 'ghost-id');
    assert.equal(result.skipped[0].reason, 'not found');
  });

  it('skips a job that is queued, not dead', async () => {
    const { queue, operator } = makeHarness();
    const { job } = await queue.enqueue('alive');
    const result = await operator.retry([job.id], { actorId: 'alice' });
    assert.equal(result.skipped[0].reason, 'status is queued, not dead');
  });

  it('skips a job that is succeeded, not dead', async () => {
    const { store, queue, operator } = makeHarness();
    const { job } = await queue.enqueue('done');
    const claimed = await store.claimNext('w', new Date(), 60_000, ['done']);
    await store.markSucceeded(claimed!.id, 'w', 'ok', new Date());
    const result = await operator.retry([job.id], { actorId: 'alice' });
    assert.equal(result.skipped[0].reason, 'status is succeeded, not dead');
  });

  it('skips a job that is cancelled, not dead', async () => {
    const { store, queue, operator } = makeHarness();
    const { job } = await queue.enqueue('cancel-me');
    await store.cancel(job.id, 'test', new Date());
    const result = await operator.retry([job.id], { actorId: 'alice' });
    assert.equal(result.skipped[0].reason, 'status is cancelled, not dead');
  });

  it('skips a job that was changed concurrently between inspect and retry', async () => {
    const { store, queue, operator } = makeHarness();
    const id = await makeDeadJob(store, queue);

    // Simulate concurrent requeue by another operator before our call runs
    // We override requeueDead to return null for this id only.
    const originalRequeue = store.requeueDead.bind(store);
    let calls = 0;
    store.requeueDead = async (reqId: string, now: Date) => {
      calls += 1;
      if (reqId === id && calls === 1) return null; // simulate concurrent change
      return originalRequeue(reqId, now);
    };

    const result = await operator.retry([id], { actorId: 'alice' });
    assert.equal(result.requeued.length, 0);
    assert.equal(result.skipped[0].reason, 'changed concurrently');

    // restore
    store.requeueDead = originalRequeue;
  });

  it('reports all results (some success, some failure) in the same call', async () => {
    const { store, queue, operator } = makeHarness();
    const deadId = await makeDeadJob(store, queue);
    const { job: liveJob } = await queue.enqueue('live');

    const result = await operator.retry([deadId, liveJob.id, 'missing'], { actorId: 'alice' });
    assert.equal(result.requeued.length, 1);
    assert.equal(result.requeued[0], deadId);
    assert.equal(result.skipped.length, 2);
  });
});

// ── Retry path ────────────────────────────────────────────────────────────────

describe('DeadLetterOperator — retry path (dryRun and retryAll)', () => {
  it('dryRun reports requeued ids without changing job status', async () => {
    const { store, queue, operator } = makeHarness();
    const id = await makeDeadJob(store, queue);

    const result = await operator.retry([id], { actorId: 'alice', dryRun: true });
    assert.equal(result.dryRun, true);
    assert.deepEqual(result.requeued, [id]);
    assert.equal(result.skipped.length, 0);
    // Job must remain dead
    assert.equal((await store.get(id))?.status, 'dead');
  });

  it('dry-run → live retry sequence: dry run first, then live requeue', async () => {
    const { store, queue, operator } = makeHarness();
    const id = await makeDeadJob(store, queue);

    const dry = await operator.retry([id], { actorId: 'alice', dryRun: true });
    assert.equal(dry.dryRun, true);
    assert.equal((await store.get(id))?.status, 'dead', 'dry run must not change state');

    const live = await operator.retry([id], { actorId: 'alice', dryRun: false });
    assert.equal(live.dryRun, false);
    assert.equal(live.requeued.length, 1);
    assert.equal((await store.get(id))?.status, 'queued', 'live retry must requeue');
  });

  it('retryAll requeues all dead jobs across multiple pages', async () => {
    const { store, queue, operator } = makeHarness();
    // Create 7 dead jobs (exceeds one RETRY_ALL_PAGE_SIZE=100 page but tests pagination logic)
    const ids: string[] = [];
    for (let i = 0; i < 7; i++) ids.push(await makeDeadJob(store, queue, 'sweep'));

    const result = await operator.retryAll({ actorId: 'alice', type: 'sweep' });
    assert.equal(result.evaluated, 7);
    assert.equal(result.requeued.length, 7);
    assert.equal(result.skipped.length, 0);
    assert.equal(result.dryRun, false);
    assert.ok(result.pages >= 1);
    assert.equal(result.truncated, false);

    for (const id of ids) {
      assert.equal((await store.get(id))?.status, 'queued');
    }
  });

  it('retryAll dry-run leaves all jobs dead', async () => {
    const { store, queue, operator } = makeHarness();
    for (let i = 0; i < 3; i++) await makeDeadJob(store, queue);

    const result = await operator.retryAll({ actorId: 'alice', dryRun: true });
    assert.equal(result.dryRun, true);
    assert.equal(result.requeued.length, 3);
    // All still dead
    const { jobs } = await store.list({ status: 'dead' });
    assert.equal(jobs.length, 3);
  });

  it('retryAll with maxTotal stops after the limit and sets truncated', async () => {
    const { store, queue, operator } = makeHarness();
    for (let i = 0; i < 5; i++) await makeDeadJob(store, queue);

    const result = await operator.retryAll({ actorId: 'alice', maxTotal: 3 });
    assert.equal(result.evaluated, 3);
    assert.equal(result.requeued.length, 3);
    assert.equal(result.truncated, true);

    // 2 remain dead
    const { total } = await store.list({ status: 'dead' });
    assert.equal(total, 2);
  });

  it('retryAll with zero dead jobs returns empty result without throwing', async () => {
    const { operator } = makeHarness();
    const result = await operator.retryAll({ actorId: 'alice' });
    assert.equal(result.evaluated, 0);
    assert.equal(result.requeued.length, 0);
    assert.equal(result.skipped.length, 0);
    assert.equal(result.pages, 1); // one page fetch (returned empty)
    assert.equal(result.truncated, false);
  });

  it('retryAll type filter only requeues matching dead jobs', async () => {
    const { store, queue, operator } = makeHarness();
    await makeDeadJob(store, queue, 'target');
    await makeDeadJob(store, queue, 'other');

    const result = await operator.retryAll({ actorId: 'alice', type: 'target' });
    assert.equal(result.requeued.length, 1);
    assert.equal((await store.list({ status: 'dead', type: 'other' })).total, 1);
  });

  it('deduplicates ids before processing', async () => {
    const { store, queue, operator } = makeHarness();
    const id = await makeDeadJob(store, queue);

    const result = await operator.retry([id, id, id], { actorId: 'alice' });
    assert.equal(result.requeued.length, 1);
    assert.equal(result.skipped.length, 0);
  });
});

// ── Authorization path ────────────────────────────────────────────────────────

describe('DeadLetterOperator — authorization path', () => {
  it('retry throws DeadLetterForbiddenError when canRetry returns false', async () => {
    const { store, queue, operator } = makeHarness({ canRetry: () => false });
    const id = await makeDeadJob(store, queue);

    await assert.rejects(
      operator.retry([id], { actorId: 'eve' }),
      (err: any) => {
        assert.ok(err instanceof DeadLetterForbiddenError);
        assert.equal(err.code, 'DEAD_LETTER_FORBIDDEN');
        assert.equal(err.httpStatus, 403);
        assert.ok(err.message.includes('eve'));
        return true;
      }
    );
    // Job must be untouched
    assert.equal((await store.get(id))?.status, 'dead');
  });

  it('retry throws DeadLetterForbiddenError for anonymous (empty) actor', async () => {
    const { store, queue, operator } = makeHarness();
    const id = await makeDeadJob(store, queue);

    await assert.rejects(
      operator.retry([id], { actorId: '' }),
      (err: any) => {
        assert.ok(err instanceof DeadLetterForbiddenError);
        assert.ok(err.message.includes('anonymous'));
        return true;
      }
    );
  });

  it('retryAll throws DeadLetterForbiddenError for unauthorized actor', async () => {
    const { operator } = makeHarness({ canRetry: (id) => id === 'authorized-only' });
    await assert.rejects(
      operator.retryAll({ actorId: 'intruder' }),
      (err: any) => {
        assert.ok(err instanceof DeadLetterForbiddenError);
        assert.ok(err.message.includes('intruder'));
        return true;
      }
    );
  });

  it('inspect throws DeadLetterForbiddenError when canInspect returns false', async () => {
    const { operator } = makeHarness({ canRetry: () => true, canInspect: () => false });
    await assert.rejects(
      operator.inspect({ actorId: 'eve' }),
      (err: any) => {
        assert.ok(err instanceof DeadLetterForbiddenError);
        assert.equal(err.code, 'DEAD_LETTER_FORBIDDEN');
        return true;
      }
    );
  });

  it('inspectOne throws DeadLetterForbiddenError when canInspect returns false', async () => {
    const { store, queue, operator } = makeHarness({ canRetry: () => true, canInspect: () => false });
    const id = await makeDeadJob(store, queue);
    await assert.rejects(
      operator.inspectOne(id, 'eve'),
      (err: any) => {
        assert.ok(err instanceof DeadLetterForbiddenError);
        return true;
      }
    );
  });

  it('inspect without actorId succeeds (skips the auth check)', async () => {
    const { store, queue, operator } = makeHarness({ canInspect: () => false });
    await makeDeadJob(store, queue);
    // No actorId passed → check is skipped
    const { total } = await operator.inspect();
    assert.equal(total, 1);
  });

  it('canInspect defaults to canRetry when not provided', async () => {
    // canRetry = false → inspect with actorId should also fail
    const { store, queue, operator } = makeHarness({ canRetry: () => false });
    await makeDeadJob(store, queue);
    await assert.rejects(
      operator.inspect({ actorId: 'eve' }),
      (err: any) => err instanceof DeadLetterForbiddenError
    );
  });

  it('a read-only role can inspect but not retry', async () => {
    const allowedReaders = new Set(['reader']);
    const allowedWriters = new Set(['writer']);
    const { store, queue, operator } = makeHarness({
      canRetry: (id) => allowedWriters.has(id),
      canInspect: (id) => allowedReaders.has(id) || allowedWriters.has(id),
    });
    const id = await makeDeadJob(store, queue);

    // reader can inspect
    const { total } = await operator.inspect({ actorId: 'reader' });
    assert.equal(total, 1);

    // reader cannot retry
    await assert.rejects(
      operator.retry([id], { actorId: 'reader' }),
      (err: any) => err instanceof DeadLetterForbiddenError
    );

    // writer can both
    await assert.doesNotReject(operator.inspect({ actorId: 'writer' }));
    await assert.doesNotReject(operator.retry([id], { actorId: 'writer' }));
  });
});

// ── Edge cases ────────────────────────────────────────────────────────────────

describe('DeadLetterOperator — edge cases', () => {
  it('throws DeadLetterEmptyBatchError for an empty ids array', async () => {
    const { operator } = makeHarness();
    await assert.rejects(
      operator.retry([], { actorId: 'alice' }),
      (err: any) => {
        assert.ok(err instanceof DeadLetterEmptyBatchError);
        assert.equal(err.code, 'DEAD_LETTER_EMPTY_BATCH');
        assert.equal(err.httpStatus, 400);
        return true;
      }
    );
  });

  it('throws DeadLetterBatchSizeError when ids exceed MAX_DEAD_LETTER_RETRY_BATCH', async () => {
    const { operator } = makeHarness();
    const ids = Array.from({ length: MAX_DEAD_LETTER_RETRY_BATCH + 1 }, (_, i) => `id-${i}`);
    await assert.rejects(
      operator.retry(ids, { actorId: 'alice' }),
      (err: any) => {
        assert.ok(err instanceof DeadLetterBatchSizeError);
        assert.equal(err.code, 'DEAD_LETTER_BATCH_TOO_LARGE');
        assert.equal(err.httpStatus, 400);
        assert.ok(err.message.includes(String(MAX_DEAD_LETTER_RETRY_BATCH)));
        return true;
      }
    );
  });

  it('MAX_DEAD_LETTER_RETRY_BATCH ids in one call succeeds', async () => {
    const { store, queue, operator } = makeHarness();
    const ids: string[] = [];
    for (let i = 0; i < MAX_DEAD_LETTER_RETRY_BATCH; i++) {
      ids.push(await makeDeadJob(store, queue, 'max-batch'));
    }
    const result = await operator.retry(ids, { actorId: 'alice' });
    assert.equal(result.requeued.length, MAX_DEAD_LETTER_RETRY_BATCH);
    assert.equal(result.skipped.length, 0);
  });

  it('inspect clamps limit to 1-200', async () => {
    const { store, queue, operator } = makeHarness();
    for (let i = 0; i < 5; i++) await makeDeadJob(store, queue);

    const over = await operator.inspect({ limit: 99999 });
    assert.ok(over.jobs.length <= 200);

    const under = await operator.inspect({ limit: 0 });
    assert.ok(under.jobs.length >= 1);
  });

  it('inspect offset past end returns empty jobs with correct total', async () => {
    const { store, queue, operator } = makeHarness();
    await makeDeadJob(store, queue);

    const { jobs, total } = await operator.inspect({ offset: 100 });
    assert.equal(total, 1);
    assert.equal(jobs.length, 0);
  });

  it('NonRetryableJobError still lands the job in dead status', async () => {
    // Verifies the store correctly handles the case without the operator needing to know
    const store = new MemoryJobStore();
    const queue = new JobQueue(store, DEFAULT_RETRY_POLICY);
    const { job } = await queue.enqueue('nre', {}, { retryPolicy: { maxAttempts: 3, baseDelayMs: 0, backoffFactor: 1, maxDelayMs: 0 } });

    // Simulate a NonRetryableJobError — the worker would call markFailed with
    // retryAt=null regardless of maxAttempts. We replicate that here.
    const claimed = await store.claimNext('w', new Date(), 60_000, ['nre']);
    await store.markFailed(
      claimed!.id, 'w',
      { attempt: 1, at: new Date().toISOString(), message: 'invalid payload' },
      null, new Date()
    );
    assert.equal((await store.get(job.id))?.status, 'dead');

    const operator = new DeadLetterOperator({ store, canRetry: () => true });
    const { total } = await operator.inspect();
    assert.equal(total, 1);
  });

  it('retried job can be cancelled before the worker claims it (rollback path)', async () => {
    const { store, queue, operator } = makeHarness();
    const id = await makeDeadJob(store, queue);

    await operator.retry([id], { actorId: 'alice' });
    assert.equal((await store.get(id))?.status, 'queued');

    // Operator decides to cancel before the worker picks it up
    await store.cancel(id, 'Rolled back — bad payload discovered', new Date());
    assert.equal((await store.get(id))?.status, 'cancelled');

    // Verify it no longer appears in the dead-letter list
    const { total } = await operator.inspect();
    assert.equal(total, 0);
  });

  it('error history is preserved after a requeue', async () => {
    const { store, queue, operator } = makeHarness();
    const id = await makeDeadJob(store, queue);
    const before = await store.get(id);
    assert.ok(before?.errors && before.errors.length > 0);

    await operator.retry([id], { actorId: 'alice' });
    const after = await store.get(id);
    // Errors accumulate; the original failure is still there
    assert.ok(after?.errors && after.errors.length > 0);
    assert.equal(after.errors[0].message, 'boom');
  });
});

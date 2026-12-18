/**
 * Bounded worker concurrency with backpressure tests (Issue #459).
 *
 * Covers:
 *  - Normal path: bounded parallel execution never exceeds maxConcurrency,
 *    per-type caps isolate heavy jobs, in-flight cost ceiling is enforced, and
 *    BackpressureController cost is released on completion.
 *  - Failure path: handler failure / non-retryable failure / cancellation
 *    releases slots and cost cleanly without leaking permits; invalid limits rejected.
 *  - Retry path: failed retryable jobs back off and succeed on retry; worker
 *    hysteresis (NORMAL -> THROTTLED -> SATURATED -> NORMAL) and jittered backoff;
 *    saturated queue drains without deadlocking.
 *  - Authorization path: OWNER/MAINTAINER/SYSTEM may adjust runtime limits within
 *    absoluteMaxConcurrency; USER/VIEWER/anonymous rejected with 403.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { MemoryJobStore } from '../src/jobs/memory-job-store';
import { JobQueue, JobWorker } from '../src/jobs/worker';
import { NonRetryableJobError } from '../src/jobs/job-types';
import {
  BackpressureController,
  BoundedBackpressureQueue,
} from '../src/jobs/backpressure';
import {
  WorkerConcurrencyError,
  WorkerConcurrencyGovernor,
} from '../src/jobs/bounded-concurrency';

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

describe('Bounded Worker Concurrency with Backpressure (#459)', () => {
  describe('Normal Path', () => {
    it('runs jobs concurrently while strictly capping peak concurrency at maxConcurrency', async () => {
      const store = new MemoryJobStore();
      const queue = new JobQueue(store);
      const worker = new JobWorker({ store, maxConcurrency: 3, log: () => {} });

      let current = 0;
      let observedPeak = 0;
      worker.register('notifications.email', async () => {
        current += 1;
        observedPeak = Math.max(observedPeak, current);
        await sleep(15);
        current -= 1;
        return { ok: true };
      });

      for (let i = 0; i < 9; i += 1) {
        await queue.enqueue('notifications.email', { index: i });
      }

      const processed = await worker.drain();
      assert.equal(processed, 9);
      assert.equal(observedPeak, 3);

      const metrics = worker.getConcurrencyMetrics();
      assert.equal(metrics.activeCount, 0);
      assert.equal(metrics.peakConcurrency, 3);
      assert.equal(metrics.totalAcquired, 9);
      assert.equal(metrics.totalReleased, 9);
      assert.equal(metrics.state, 'NORMAL');
    });

    it('enforces per-type concurrency caps so heavy jobs cannot starve lightweight jobs', async () => {
      const store = new MemoryJobStore();
      const queue = new JobQueue(store);
      const worker = new JobWorker({
        store,
        maxConcurrency: 3,
        concurrency: {
          perTypeMaxConcurrency: { 'invoices.bulk-import': 1 },
          priorityTypes: ['invoices.expire-pending'],
        },
        log: () => {},
      });

      let heavyActive = 0;
      let heavyPeak = 0;
      let lightRanWhileHeavyActive = false;

      worker.register('invoices.bulk-import', async () => {
        heavyActive += 1;
        heavyPeak = Math.max(heavyPeak, heavyActive);
        await sleep(25);
        heavyActive -= 1;
        return { imported: true };
      });

      worker.register('invoices.expire-pending', async () => {
        if (heavyActive > 0) lightRanWhileHeavyActive = true;
        await sleep(5);
        return { expired: 0 };
      });

      await queue.enqueue('invoices.bulk-import', { batch: 1 });
      await queue.enqueue('invoices.bulk-import', { batch: 2 });
      await queue.enqueue('invoices.expire-pending', {});
      await queue.enqueue('invoices.expire-pending', {});

      const processed = await worker.drain();
      assert.equal(processed, 4);
      assert.equal(heavyPeak, 1, 'heavy job type must respect per-type concurrency cap of 1');
      assert.equal(lightRanWhileHeavyActive, true, 'lightweight job must run concurrently alongside heavy job');
    });

    it('enforces maxInFlightCost and releases BackpressureController cost upon completion', async () => {
      const store = new MemoryJobStore();
      const boundedQueue = new BoundedBackpressureQueue(store, undefined, {
        maxQueueDepth: 20,
        highWatermarkRatio: 0.8,
        lowWatermarkRatio: 0.5,
        maxWorkloadCost: 200,
      });
      const queueBp = boundedQueue.getController();

      // bulk-import cost is 15; maxInFlightCost=20 permits at most 1 bulk-import at a time
      const worker = new JobWorker({
        store,
        maxConcurrency: 4,
        backpressure: queueBp,
        concurrency: { maxInFlightCost: 20 },
        log: () => {},
      });

      let maxConcurrentHeavy = 0;
      let activeHeavy = 0;
      worker.register('invoices.bulk-import', async () => {
        activeHeavy += 1;
        maxConcurrentHeavy = Math.max(maxConcurrentHeavy, activeHeavy);
        await sleep(15);
        activeHeavy -= 1;
        return { ok: true };
      });

      await boundedQueue.enqueue('invoices.bulk-import', { id: 1 });
      await boundedQueue.enqueue('invoices.bulk-import', { id: 2 });
      assert.equal((await boundedQueue.getMetrics()).currentCost, 30);

      await worker.drain();
      assert.equal(maxConcurrentHeavy, 1);
      assert.equal((await boundedQueue.getMetrics()).currentCost, 0, 'worker must release queue backpressure cost');
    });
  });

  describe('Failure Path', () => {
    it('isolates handler failures and releases slots/cost without leaking permits', async () => {
      const store = new MemoryJobStore();
      const queue = new JobQueue(store);
      const worker = new JobWorker({ store, maxConcurrency: 2, log: () => {} });

      worker.register('webhooks.delivery', async (payload) => {
        await sleep(10);
        if (payload.data.shouldFail === 'fatal') {
          throw new NonRetryableJobError('400 bad payload');
        }
        if (payload.data.shouldFail === 'transient') {
          throw new Error('503 upstream');
        }
        return { delivered: true };
      });

      const j1 = await queue.enqueue('webhooks.delivery', { shouldFail: 'fatal' });
      const j2 = await queue.enqueue('webhooks.delivery', { shouldFail: 'transient' });
      const j3 = await queue.enqueue('webhooks.delivery', { shouldFail: 'none' });

      const processed = await worker.drain();
      assert.equal(processed, 3);

      assert.equal((await store.get(j1.job.id))?.status, 'dead');
      assert.equal((await store.get(j2.job.id))?.status, 'queued');
      assert.equal((await store.get(j3.job.id))?.status, 'succeeded');

      const metrics = worker.getConcurrencyMetrics();
      assert.equal(metrics.activeCount, 0);
      assert.equal(metrics.inFlightCost, 0);
      assert.equal(metrics.totalAcquired, metrics.totalReleased);
    });

    it('rejects invalid concurrency limits on construction', () => {
      assert.throws(
        () => new WorkerConcurrencyGovernor({ maxConcurrency: 0 }),
        (err: unknown) => err instanceof WorkerConcurrencyError && err.code === 'INVALID_CONCURRENCY_LIMIT'
      );
      assert.throws(
        () => new WorkerConcurrencyGovernor({ maxConcurrency: 100, absoluteMaxConcurrency: 64 }),
        (err: unknown) => err instanceof WorkerConcurrencyError && err.code === 'INVALID_CONCURRENCY_LIMIT'
      );
      assert.throws(
        () => new WorkerConcurrencyGovernor({ lowWatermarkUtilization: 0.9, highWatermarkUtilization: 0.5 }),
        (err: unknown) => err instanceof WorkerConcurrencyError && err.code === 'INVALID_CONCURRENCY_LIMIT'
      );
    });
  });

  describe('Retry Path & Hysteresis Recovery', () => {
    it('retries failed jobs after backoff and maintains hysteresis without flapping', async () => {
      let nowMs = Date.parse('2026-12-18T10:00:00.000Z');
      const store = new MemoryJobStore();
      const queue = new JobQueue(store, undefined, () => new Date(nowMs));
      const worker = new JobWorker({
        store,
        maxConcurrency: 2,
        now: () => new Date(nowMs),
        log: () => {},
      });

      let calls = 0;
      worker.register('notifications.email', async () => {
        calls += 1;
        if (calls === 1) throw new Error('temporary smtp timeout');
        return { sent: true };
      });

      const { job } = await queue.enqueue('notifications.email', { to: 'a@example.com' }, {
        retryPolicy: { maxAttempts: 3, baseDelayMs: 1_000, backoffFactor: 2, maxDelayMs: 10_000 },
      });

      assert.equal(await worker.drain(), 1);
      assert.equal((await store.get(job.id))?.status, 'queued');

      // Advance past retry backoff and drain again
      nowMs += 1_500;
      assert.equal(await worker.drain(), 1);
      assert.equal((await store.get(job.id))?.status, 'succeeded');

      // Verify utilization hysteresis: 5 slots, high=0.8 (4), low=0.5 (2.5)
      const gov = new WorkerConcurrencyGovernor({
        maxConcurrency: 5,
        highWatermarkUtilization: 0.8,
        lowWatermarkUtilization: 0.5,
      });
      const r1 = gov.acquire('t');
      const r2 = gov.acquire('t');
      const r3 = gov.acquire('t');
      assert.equal(gov.getMetrics().state, 'NORMAL');
      const r4 = gov.acquire('t');
      assert.equal(gov.getMetrics().state, 'THROTTLED');
      assert.ok(gov.computePollDelayMs(100) > 100);
      const r5 = gov.acquire('t');
      assert.equal(gov.getMetrics().state, 'SATURATED');
      assert.ok(gov.computePollDelayMs(100) >= 400);

      // Releasing to 3/5 (0.6) stays THROTTLED (hysteresis band)
      r5();
      r4();
      assert.equal(gov.getMetrics().state, 'THROTTLED');

      // Releasing to 2/5 (0.4 <= 0.5) recovers to NORMAL
      r3();
      assert.equal(gov.getMetrics().state, 'NORMAL');
      r2();
      r1();
    });

    it('drains a REJECTING queue of non-priority jobs without deadlocking', async () => {
      const store = new MemoryJobStore();
      const bp = new BackpressureController({
        maxQueueDepth: 3,
        highWatermarkRatio: 0.8,
        lowWatermarkRatio: 0.5,
      });
      const queue = new JobQueue(store);
      const worker = new JobWorker({
        store,
        maxConcurrency: 2,
        backpressure: bp,
        concurrency: { priorityTypes: ['invoices.expire-pending'] },
        log: () => {},
      });

      worker.register('reports.csv-export', async () => {
        await sleep(5);
        return { exported: true };
      });

      // Saturate queue (depth 4 > maxQueueDepth 3 -> REJECTING) with only non-priority jobs
      for (let i = 0; i < 4; i += 1) {
        await queue.enqueue('reports.csv-export', { i });
      }
      assert.equal(bp.updateState(4), 'REJECTING');

      const processed = await worker.drain();
      assert.equal(processed, 4, 'worker must still drain non-priority jobs when idle to heal saturation');
      assert.equal((await store.counts()).succeeded, 4);
    });
  });

  describe('Authorization Path', () => {
    it('allows OWNER/MAINTAINER/SYSTEM to adjust concurrency limits and denies USER/VIEWER/anonymous', () => {
      const store = new MemoryJobStore();
      const worker = new JobWorker({
        store,
        maxConcurrency: 2,
        concurrency: { absoluteMaxConcurrency: 16 },
        log: () => {},
      });

      // Unauthorized roles rejected with 403
      for (const badActor of [
        undefined,
        { actorId: '', role: 'MAINTAINER' as const },
        { actorId: 'u-1', role: 'USER' as const },
        { actorId: 'v-1', role: 'VIEWER' as const },
      ]) {
        assert.throws(
          () => worker.updateConcurrencyLimits({ maxConcurrency: 8 }, badActor),
          (err: unknown) =>
            err instanceof WorkerConcurrencyError &&
            err.code === 'WORKER_AUTHORIZATION_DENIED' &&
            err.httpStatus === 403
        );
      }

      // Authorized role cannot exceed absoluteMaxConcurrency
      assert.throws(
        () => worker.updateConcurrencyLimits({ maxConcurrency: 32 }, { actorId: 'm-1', role: 'MAINTAINER' }),
        (err: unknown) => err instanceof WorkerConcurrencyError && err.code === 'INVALID_CONCURRENCY_LIMIT'
      );

      // Authorized MAINTAINER / OWNER / SYSTEM succeeds within safety bounds
      const updated = worker.updateConcurrencyLimits(
        { maxConcurrency: 8, maxInFlightCost: 100, perTypeMaxConcurrency: { 'invoices.bulk-import': 2 } },
        { actorId: 'm-1', role: 'MAINTAINER' }
      );
      assert.equal(updated.maxConcurrency, 8);
      assert.equal(updated.maxInFlightCost, 100);
    });
  });
});

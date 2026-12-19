/**
 * Cancellation cleanup for long operations (#588).
 *
 * Covers:
 *  - Normal path: unsignalled operation finishes and runs LIFO cleanups once
 *  - Failure paths: parent AbortSignal abort, deadline timeout, throwing cleanup
 *    hook (secret-redacted), hanging cleanup hook timeout isolation, capacity limit
 *  - Concurrency / idempotency: concurrent cancel() + dispose() run every cleanup
 *    at most once in strict LIFO order
 *  - Retry path: cancelled operation releases all active handles/slots so retry
 *    succeeds cleanly
 *  - Authorization path: role & owner checks on OperationCancellationRegistry.cancel
 *    and cancelAll
 *  - JobWorker integration: stopGracefully() cooperatively aborts in-flight jobs
 *    and awaits LIFO cleanups cleanly
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  CancellationAuthorizationError,
  CancellationScope,
  OperationCancellationRegistry,
  OperationCancelledError,
  OperationCapacityError,
  OperationNotFoundError,
} from '../src/ops/cancellation-cleanup';
import { JobQueue, JobWorker } from '../src/jobs/worker';
import { MemoryJobStore } from '../src/jobs/memory-job-store';

describe('CancellationScope — LIFO cleanup, timeout isolation, and idempotency (#588)', () => {
  it('normal path: executes cleanups in strict LIFO order on dispose and reports metrics', async () => {
    const order: string[] = [];
    const scope = new CancellationScope({ operationId: 'op-normal', kind: 'export' });
    scope.onCleanup('db-conn', () => {
      order.push('db-conn');
    });
    scope.onCleanup('tx-handle', () => {
      order.push('tx-handle');
    });
    scope.onCleanup('temp-file', () => {
      order.push('temp-file');
    });

    const report = await scope.dispose();
    assert.deepEqual(order, ['temp-file', 'tx-handle', 'db-conn']);
    assert.equal(report.cancelled, false);
    assert.equal(report.executed, 3);
    assert.equal(report.succeeded, 3);
    assert.equal(report.failed, 0);
    assert.equal(report.timedOut, 0);
  });

  it('failure path: isolates throwing and hanging cleanups while continuing remaining LIFO hooks', async () => {
    const order: string[] = [];
    const scope = new CancellationScope({
      operationId: 'op-faulty-cleanup',
      cleanupTimeoutMs: 25,
    });

    scope.onCleanup('outer-resource', () => {
      order.push('outer-resource');
    });
    scope.onCleanup('throwing-resource', () => {
      order.push('throwing-resource');
      throw new Error('failed with Bearer super-secret-token-12345');
    });
    scope.onCleanup('hanging-resource', async () => {
      order.push('hanging-resource');
      await new Promise((resolve) => setTimeout(resolve, 2_000));
    });

    const report = await scope.cancel('operator stop');
    assert.deepEqual(order, ['hanging-resource', 'throwing-resource', 'outer-resource']);
    assert.equal(report.cancelled, true);
    assert.equal(report.executed, 3);
    assert.equal(report.succeeded, 1);
    assert.equal(report.failed, 2);
    assert.equal(report.timedOut, 1);
    assert.equal(report.errors.length, 2);
    assert.equal(report.errors[0].name, 'hanging-resource');
    assert.equal(report.errors[0].timedOut, true);
    assert.equal(report.errors[1].name, 'throwing-resource');
    assert.ok(!report.errors[1].error.includes('super-secret-token-12345'), 'secrets in cleanup errors must be redacted');
  });

  it('idempotency: concurrent cancel() and dispose() execute each cleanup hook at most once', async () => {
    let calls = 0;
    const scope = new CancellationScope({ operationId: 'op-race' });
    scope.onCleanup('slow-release', async () => {
      await new Promise((resolve) => setTimeout(resolve, 15));
      calls += 1;
    });

    const [r1, r2, r3] = await Promise.all([
      scope.cancel('first cancel'),
      scope.cancel('second cancel'),
      scope.dispose(),
    ]);
    assert.equal(calls, 1);
    assert.equal(r1.executed, 1);
    assert.equal(r2.executed, 1);
    assert.equal(r3.executed, 1);
  });

  it('propagates parent AbortSignal and enforces operation deadline timeouts', async () => {
    const parent = new AbortController();
    const child = new CancellationScope({ operationId: 'op-parent', signal: parent.signal });
    parent.abort('client disconnected');
    assert.equal(child.isCancelled, true);
    assert.throws(() => child.throwIfCancelled(), OperationCancelledError);
    await child.dispose();

    const timed = new CancellationScope({ operationId: 'op-deadline', timeoutMs: 20 });
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(timed.isCancelled, true);
    assert.match(timed.reason ?? '', /exceeded deadline/);
    await timed.dispose();
  });
});

describe('OperationCancellationRegistry — authorization, capacity, retry, and shutdown (#588)', () => {
  it('normal + retry path: mid-operation cancel cleans up and frees slot so retry succeeds', async () => {
    const registry = new OperationCancellationRegistry({ maxActive: 1 });
    let released = false;

    const firstPromise = registry.run({ operationId: 'long-sync-1', kind: 'horizon_sync', ownerId: 'seller-A' }, async (scope) => {
      scope.onCleanup('horizon-stream', () => {
        released = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 30));
      scope.throwIfCancelled();
      return 'done';
    });

    // While active, capacity=1 rejects new operations fail-closed
    assert.throws(() => registry.register({ operationId: 'overflow' }), OperationCapacityError);

    // Owner cancels their own operation
    const cancelReport = await registry.cancel('long-sync-1', { id: 'seller-A', role: 'VIEWER' }, 'user abort');
    assert.equal(cancelReport.cancelled, true);
    assert.equal(cancelReport.succeeded, 1);
    assert.equal(released, true);

    await assert.rejects(firstPromise, OperationCancelledError);
    assert.equal(registry.activeCount(), 0);

    // Repeat cancel is idempotent and returns archived report
    const repeatReport = await registry.cancel('long-sync-1', { id: 'admin-1', role: 'ADMIN' }, 'ignored');
    assert.equal(repeatReport.operationId, 'long-sync-1');
    assert.equal(repeatReport.cancelled, true);

    // Retry path succeeds now that active slot and resources were cleaned up
    const retry = await registry.run({ operationId: 'long-sync-2', kind: 'horizon_sync', ownerId: 'seller-A' }, async () => 'recovered');
    assert.equal(retry.result, 'recovered');
    assert.equal(registry.activeCount(), 0);
  });

  it('authorization path: refuses unauthorized roles and missing actors; permits ADMIN/OPERATOR/owner', async () => {
    const registry = new OperationCancellationRegistry();
    const scope = registry.register({ operationId: 'op-auth', kind: 'repair', ownerId: 'owner-1' });

    await assert.rejects(
      registry.cancel('op-auth', undefined, 'nope'),
      CancellationAuthorizationError
    );
    await assert.rejects(
      registry.cancel('op-auth', { id: 'viewer-2', role: 'VIEWER' }, 'nope'),
      CancellationAuthorizationError
    );
    await assert.rejects(
      registry.cancelAll({ id: 'viewer-2', role: 'VIEWER' }, 'nope'),
      CancellationAuthorizationError
    );
    assert.equal(scope.isCancelled, false);

    // Authorized OPERATOR succeeds
    const report = await registry.cancel('op-auth', { id: 'op-user', role: 'OPERATOR' }, 'maintenance');
    assert.equal(report.cancelled, true);
    assert.equal(registry.activeCount(), 0);

    // Unknown id -> 404 OperationNotFoundError
    await assert.rejects(
      registry.cancel('does-not-exist', { id: 'admin-1', role: 'ADMIN' }),
      OperationNotFoundError
    );
  });

  it('cancelAll gracefully cancels multiple active operations concurrently', async () => {
    const registry = new OperationCancellationRegistry();
    const cleaned: string[] = [];

    const s1 = registry.register({ operationId: 'a', kind: 'replay' });
    s1.onCleanup('a-cleanup', () => {
      cleaned.push('a');
    });
    const s2 = registry.register({ operationId: 'b', kind: 'repair' });
    s2.onCleanup('b-cleanup', () => {
      cleaned.push('b');
    });

    const reports = await registry.cancelAll({ id: 'admin-1', role: 'ADMIN' }, 'deploy shutdown');
    assert.equal(reports.length, 2);
    assert.deepEqual(cleaned.sort(), ['a', 'b']);
    assert.equal(registry.activeCount(), 0);
  });
});

describe('JobWorker graceful cancellation cleanup (#588)', () => {
  it('stopGracefully aborts running jobs, awaits LIFO cleanups, and marks jobs cancelled', async () => {
    const store = new MemoryJobStore();
    const queue = new JobQueue(store);
    const worker = new JobWorker({ store, cleanupTimeoutMs: 200, log: () => {} });

    const cleaned: string[] = [];
    let startedResolve!: () => void;
    const started = new Promise<void>((r) => (startedResolve = r));

    worker.register('long.task', async (_payload, ctx) => {
      ctx.onCleanup(() => {
        cleaned.push('first-registered');
      });
      ctx.onCleanup(async () => {
        await new Promise((r) => setTimeout(r, 10));
        cleaned.push('second-registered');
      });
      startedResolve();
      await new Promise<void>((resolve) => {
        if (ctx.signal.aborted) return resolve();
        ctx.signal.addEventListener('abort', () => resolve(), { once: true });
      });
      return 'interrupted';
    });

    const { job } = await queue.enqueue('long.task', { step: 1 });
    const runPromise = worker.runOnce();
    await started;

    const reports = await worker.stopGracefully('SIGTERM shutdown');
    await runPromise;

    assert.equal(reports.length, 1);
    assert.equal(reports[0].cancelled, true);
    assert.equal(reports[0].succeeded, 2);
    assert.deepEqual(cleaned, ['second-registered', 'first-registered']);

    const finalJob = await store.get(job.id);
    assert.equal(finalJob?.status, 'cancelled');
    assert.equal(finalJob?.cancellationReason, 'SIGTERM shutdown');
  });
});

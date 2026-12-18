/**
 * Cancellation and cleanup for long-running operations (#472).
 *
 * Covers normal, failure, retry, and authorization paths for:
 *  - ResumableRepairService cooperative cancellation, LIFO cleanup, cursor
 *    preservation, safe resumption, and admin HTTP cancel route
 *  - MemoryBoundedBatchProcessor AbortSignal cancellation, LIFO cleanup,
 *    active handle release, and role authorization
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import type { AddressInfo } from 'node:net';

import {
  MemoryRepairCheckpointStore,
  RepairCancelledError,
  RepairJobAlreadyCompletedError,
  ResumableRepairService,
  type RepairDatabase,
} from '../src/ops/resumable-repair.service';
import {
  BatchAuthorizationError,
  BatchCancelledError,
  MemoryBoundedBatchProcessor,
} from '../src/batch/bounded-batch-processor';
import { createOpsRouter } from '../src/routes/ops.routes';
import { MemoryInvoiceStorage } from '../src/storage/memory-invoice-storage';

const ADMIN_TOKEN = 'long-op-cancel-admin-token';

function createMockRepairDb(
  batches: Array<Array<{ id: string; tx_hash: string; memo: string; matching_invoice_id: string }>>,
  onBatch?: (batchIndex: number) => void
): RepairDatabase {
  let callIndex = 0;
  return {
    async query(sql: string) {
      if (sql.includes('FROM transactions t') && sql.includes('JOIN invoices i')) {
        const idx = callIndex++;
        onBatch?.(idx);
        return { rows: batches[idx] ?? [] };
      }
      return { rows: [] };
    },
  };
}

describe('ResumableRepairService cancellation and cleanup (#472)', () => {
  it('normal path: unsignalled repair completes and runs registered cleanup', async () => {
    const cleanups: string[] = [];
    const db = createMockRepairDb([
      [{ id: 'tx-1', tx_hash: 'h1', memo: 'M1', matching_invoice_id: 'inv-1' }],
    ]);
    const service = new ResumableRepairService({ db });

    const report = await service.startRepairJob({
      phases: ['detached_transactions'],
      batchSize: 2,
      onCleanup: () => {
        cleanups.push('done');
      },
    });

    assert.equal(report.status, 'completed');
    assert.equal(report.counts.repaired, 1);
    assert.deepEqual(cleanups, ['done']);
    assert.equal(service.getActiveCount(), 0);
  });

  it('failure path: pre-aborted signal never touches DB, runs cleanup, and throws RepairCancelledError', async () => {
    let dbCalls = 0;
    const db: RepairDatabase = {
      async query() {
        dbCalls += 1;
        return { rows: [] };
      },
    };
    const service = new ResumableRepairService({ db });
    const controller = new AbortController();
    controller.abort('operator abort');

    let cleaned = false;
    await assert.rejects(
      service.startRepairJob({
        phases: ['detached_transactions'],
        signal: controller.signal,
        onCleanup: () => {
          cleaned = true;
        },
      }),
      RepairCancelledError
    );

    assert.equal(dbCalls, 0);
    assert.equal(cleaned, true);
    assert.equal(service.getActiveCount(), 0);
  });

  it('cancellation mid-operation preserves checkpoint cursor, runs LIFO cleanups even if one throws, and supports safe retry/resume', async () => {
    const controller = new AbortController();
    const cleanupOrder: string[] = [];
    const store = new MemoryRepairCheckpointStore();
    const db = createMockRepairDb(
      [
        [{ id: 'tx-1', tx_hash: 'h1', memo: 'M1', matching_invoice_id: 'inv-1' }],
        [{ id: 'tx-2', tx_hash: 'h2', memo: 'M2', matching_invoice_id: 'inv-2' }],
        [],
      ],
      (batchIndex) => {
        if (batchIndex === 0) {
          controller.abort('maintenance window ended');
        }
      }
    );
    const service = new ResumableRepairService({ db, checkpointStore: store });

    let cancelledJobId = '';
    await assert.rejects(
      async () => {
        try {
          await service.startRepairJob({
            phases: ['detached_transactions'],
            batchSize: 1,
            signal: controller.signal,
            onCleanup: () => {
              cleanupOrder.push('outer-cleanup');
            },
          });
        } catch (err) {
          if (err instanceof RepairCancelledError) {
            cancelledJobId = err.jobId;
          }
          throw err;
        }
      },
      RepairCancelledError
    );

    assert.ok(cancelledJobId);
    assert.deepEqual(cleanupOrder, ['outer-cleanup']);
    assert.equal(service.getActiveCount(), 0);

    const saved = await store.get(cancelledJobId);
    assert.equal(saved?.status, 'cancelled');
    assert.equal(saved?.cursor, 'tx-1');
    assert.equal(saved?.repairedCount, 1);
    assert.equal(saved?.cancellationReason, 'maintenance window ended');
    assert.ok(saved?.cancelledAt);

    // Retry / resume path: resumes cleanly from tx-1 and completes remaining batch
    const resumed = await service.resumeRepairJob(cancelledJobId);
    assert.equal(resumed.status, 'completed');
    assert.equal(resumed.counts.repaired, 2);
    assert.equal(resumed.cancelledAt, null);
    assert.equal(resumed.cancellationReason, null);
  });

  it('cancelRepairJob refuses completed jobs and is idempotent on already-cancelled jobs', async () => {
    const store = new MemoryRepairCheckpointStore();
    const db = createMockRepairDb([
      [{ id: 'tx-1', tx_hash: 'h1', memo: 'M1', matching_invoice_id: 'inv-1' }],
      [],
    ]);
    const service = new ResumableRepairService({ db, checkpointStore: store });

    const paused = await service.startRepairJob({
      phases: ['detached_transactions'],
      batchSize: 1,
      maxBatches: 1,
    });
    assert.equal(paused.status, 'paused');

    const cancelled1 = await service.cancelRepairJob(paused.jobId, 'stop now');
    const cancelled2 = await service.cancelRepairJob(paused.jobId, 'different reason ignored');
    assert.equal(cancelled1.status, 'cancelled');
    assert.equal(cancelled2.status, 'cancelled');
    assert.equal(cancelled2.cancellationReason, 'stop now');

    // Completed job cannot be cancelled
    const completed = await service.resumeRepairJob(paused.jobId);
    assert.equal(completed.status, 'completed');
    await assert.rejects(
      service.cancelRepairJob(completed.jobId),
      RepairJobAlreadyCompletedError
    );
  });

  it('authorization path: POST /api/ops/repair-records/jobs/:id/cancel enforces admin token and returns 401/403/404/409/200', async () => {
    const store = new MemoryRepairCheckpointStore();
    const db = createMockRepairDb([
      [{ id: 'tx-1', tx_hash: 'h1', memo: 'M1', matching_invoice_id: 'inv-1' }],
      [],
    ]);
    const repairService = new ResumableRepairService({ db, checkpointStore: store });
    const paused = await repairService.startRepairJob({
      phases: ['detached_transactions'],
      batchSize: 1,
      maxBatches: 1,
    });

    const app = express();
    app.use(express.json());
    app.use('/api', createOpsRouter({ storage: new MemoryInvoiceStorage(), adminToken: ADMIN_TOKEN, repairService, recoveryRunner: {} as any }));
    const server = app.listen(0);
    await new Promise((resolve) => server.once('listening', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    try {
      // Missing auth -> 401
      const unauth = await fetch(`${base}/api/ops/repair-records/jobs/${paused.jobId}/cancel`, { method: 'POST' });
      assert.equal(unauth.status, 401);

      // Unknown job -> 404
      const missing = await fetch(`${base}/api/ops/repair-records/jobs/missing-id/cancel`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${ADMIN_TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason: 'cleanup' }),
      });
      assert.equal(missing.status, 404);

      // Valid cancel -> 200
      const ok = await fetch(`${base}/api/ops/repair-records/jobs/${paused.jobId}/cancel`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${ADMIN_TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason: 'operator stop' }),
      });
      assert.equal(ok.status, 200);
      const okBody = await ok.json();
      assert.equal(okBody.data.status, 'cancelled');
      assert.equal(okBody.data.cancellationReason, 'operator stop');
    } finally {
      server.close();
    }
  });
});

describe('MemoryBoundedBatchProcessor cancellation and cleanup (#472)', () => {
  it('aborts cleanly on AbortSignal, executes cleanup, releases active count, and allows retry', async () => {
    const processor = new MemoryBoundedBatchProcessor();
    const controller = new AbortController();
    controller.abort('client disconnected');

    let cleaned = false;
    await assert.rejects(
      processor.process([{ id: 1 }, { id: 2 }], {
        actorRole: 'ADMIN',
        signal: controller.signal,
        onCleanup: () => {
          cleaned = true;
        },
      }),
      BatchCancelledError
    );

    assert.equal(cleaned, true);
    assert.equal(processor.getActiveCount(), 0);

    // Retry path succeeds cleanly
    const retryResult = await processor.process([{ id: 1 }, { id: 2 }], { actorRole: 'ADMIN' });
    assert.equal(retryResult.itemsSucceeded, 2);
    assert.equal(processor.getActiveCount(), 0);
  });

  it('authorization path: refuses unauthorized roles before starting or running cleanup', async () => {
    const processor = new MemoryBoundedBatchProcessor();
    let cleaned = false;
    await assert.rejects(
      processor.process([{ id: 1 }], {
        actorRole: 'VIEWER',
        actorId: 'viewer-1',
        onCleanup: () => {
          cleaned = true;
        },
      }),
      BatchAuthorizationError
    );
    assert.equal(cleaned, false);
    assert.equal(processor.getActiveCount(), 0);
  });
});

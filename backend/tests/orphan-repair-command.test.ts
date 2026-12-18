/**
 * Resumable Orphan-Repair CLI Command Tests (#462).
 *
 * Covers normal (dry-run & live apply), failure (transient & permanent DB errors,
 * corrupted checkpoint file), retry (automatic transient retry & explicit --resume
 * from saved cursor), and authorization (fail-closed operator token enforcement).
 */

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  CorruptedCheckpointError,
  FileRepairCheckpointStore,
  OrphanRepairAuthError,
  OrphanRepairUsageError,
  parseOrphanRepairArgs,
  runOrphanRepairCommand,
} from '../src/ops/orphan-repair-command';
import { MemoryAuditStore } from '../src/audit/audit-service';
import type { RepairDatabase } from '../src/ops/resumable-repair.service';

interface MockRow {
  id: string;
  invoice_id: string | null;
  tx_hash: string;
  memo: string | null;
  metadata?: Record<string, unknown> | null;
}

class MockOrphanDb implements RepairDatabase {
  public invoices = new Map<string, { id: string; memo: string }>();
  public transactions: MockRow[] = [];
  public updateCount = 0;
  public transientFailuresRemaining = 0;
  public permanentFailure = false;

  async query(text: string, params: unknown[] = []): Promise<{ rows: any[] }> {
    if (this.permanentFailure) {
      throw new Error('syntax error in repair query');
    }
    if (this.transientFailuresRemaining > 0 && text.includes('FROM transactions t')) {
      this.transientFailuresRemaining--;
      const err: any = new Error('connection terminated unexpectedly');
      err.code = '57P01';
      throw err;
    }

    // detached_transactions scan
    if (text.includes('JOIN invoices i ON i.memo = t.memo')) {
      const cursor = params[0] as string | null;
      const limit = Number(params[1] ?? 100);
      const rows = this.transactions
        .filter((t) => t.invoice_id === null && t.memo !== null)
        .filter((t) => Array.from(this.invoices.values()).some((i) => i.memo === t.memo))
        .filter((t) => cursor === null || t.id > cursor)
        .sort((a, b) => a.id.localeCompare(b.id))
        .slice(0, limit)
        .map((t) => ({
          id: t.id,
          tx_hash: t.tx_hash,
          memo: t.memo,
          matching_invoice_id: Array.from(this.invoices.values()).find((i) => i.memo === t.memo)!.id,
        }));
      return { rows };
    }

    // detached_transactions update
    if (text.includes('UPDATE transactions SET invoice_id = $1 WHERE id = $2')) {
      this.updateCount++;
      const tx = this.transactions.find((t) => t.id === params[1] && t.invoice_id === null);
      if (tx) tx.invoice_id = String(params[0]);
      return { rows: [] };
    }

    // orphaned_transactions scan
    if (text.includes('LEFT JOIN invoices i ON i.id = t.invoice_id')) {
      const cursor = params[0] as string | null;
      const limit = Number(params[1] ?? 100);
      const rows = this.transactions
        .filter((t) => t.invoice_id !== null && !this.invoices.has(t.invoice_id))
        .filter((t) => cursor === null || t.id > cursor)
        .sort((a, b) => a.id.localeCompare(b.id))
        .slice(0, limit)
        .map((t) => ({
          id: t.id,
          invoice_id: t.invoice_id,
          tx_hash: t.tx_hash,
        }));
      return { rows };
    }

    // orphaned_transactions update
    if (text.includes("'{orphaned_invoice_id}'") && text.includes('UPDATE transactions')) {
      this.updateCount++;
      const tx = this.transactions.find((t) => t.id === params[1] && t.invoice_id === params[0]);
      if (tx) {
        tx.metadata = { ...(tx.metadata ?? {}), orphaned_invoice_id: params[0] };
        tx.invoice_id = null;
      }
      return { rows: [] };
    }

    return { rows: [] };
  }
}

describe('Resumable Orphan-Repair Command (#462)', () => {
  let tmpDir: string;
  let cpFile: string;
  let db: MockOrphanDb;
  let audit: MemoryAuditStore;
  const ADMIN_TOKEN = 'super-secret-repair-token-462';

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'inqutum-repair-462-'));
    cpFile = path.join(tmpDir, 'checkpoints.json');
    db = new MockOrphanDb();
    audit = new MemoryAuditStore();

    db.invoices.set('inv-1', { id: 'inv-1', memo: 'INV-MEMO-1' });
    db.transactions.push(
      { id: 'tx-001', invoice_id: null, tx_hash: 'a'.repeat(64), memo: 'INV-MEMO-1' },
      { id: 'tx-002', invoice_id: 'inv-missing-1', tx_hash: 'b'.repeat(64), memo: null },
      { id: 'tx-003', invoice_id: 'inv-missing-2', tx_hash: 'c'.repeat(64), memo: null }
    );
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('normal path: defaults to dry-run preview with zero DB mutations and persists checkpoint', async () => {
    const res = await runOrphanRepairCommand(
      ['--checkpoint-file', cpFile, '--phases', 'detached_transactions,orphaned_transactions'],
      { db, audit, env: {}, sleep: async () => undefined }
    );

    assert.equal(res.exitCode, 0);
    assert.equal(res.report?.dryRun, true);
    assert.equal(res.report?.status, 'completed');
    assert.equal(res.report?.counts.repaired, 3);
    assert.equal(db.updateCount, 0);
    assert.equal(db.transactions[0]!.invoice_id, null);
    assert.equal(db.transactions[1]!.invoice_id, 'inv-missing-1');

    // Status and list read back the persisted checkpoint
    const statusRes = await runOrphanRepairCommand(
      ['--status', res.report!.jobId, '--checkpoint-file', cpFile],
      { db, audit, env: {} }
    );
    assert.equal(statusRes.exitCode, 0);
    assert.equal(statusRes.report?.jobId, res.report!.jobId);

    const listRes = await runOrphanRepairCommand(
      ['--list', '--checkpoint-file', cpFile],
      { db, audit, env: {} }
    );
    assert.equal(listRes.jobs?.length, 1);
  });

  it('normal + pause/resume path: live --apply pauses at --max-batches and resumes from exact cursor', async () => {
    const first = await runOrphanRepairCommand(
      [
        '--apply',
        '--token', ADMIN_TOKEN,
        '--operator', 'alice-sre',
        '--checkpoint-file', cpFile,
        '--phases', 'orphaned_transactions',
        '--batch-size', '1',
        '--max-batches', '1',
        '--correlation-id', 'cli-repair-462-run1',
      ],
      { db, audit, env: { JOBS_ADMIN_TOKEN: ADMIN_TOKEN }, sleep: async () => undefined }
    );

    assert.equal(first.exitCode, 0);
    assert.equal(first.report?.status, 'paused');
    assert.equal(first.report?.cursor, 'tx-002');
    assert.equal(first.report?.counts.repaired, 1);
    assert.equal(db.updateCount, 1);
    assert.equal(db.transactions[1]!.invoice_id, null);
    assert.equal(db.transactions[1]!.metadata?.orphaned_invoice_id, 'inv-missing-1');
    assert.equal(db.transactions[2]!.invoice_id, 'inv-missing-2');

    const resumed = await runOrphanRepairCommand(
      [
        '--resume', first.report!.jobId,
        '--token', ADMIN_TOKEN,
        '--operator', 'alice-sre',
        '--checkpoint-file', cpFile,
        '--batch-size', '1',
      ],
      { db, audit, env: { JOBS_ADMIN_TOKEN: ADMIN_TOKEN }, sleep: async () => undefined }
    );

    assert.equal(resumed.exitCode, 0);
    assert.equal(resumed.report?.status, 'completed');
    assert.equal(resumed.report?.counts.repaired, 2);
    // Exact idempotency: tx-002 was NOT reprocessed; only tx-003 updated on resume
    assert.equal(db.updateCount, 2);
    assert.equal(db.transactions[2]!.invoice_id, null);

    // Audit events carry correlation ID
    const events = audit.listChronological();
    assert.equal(events.length, 2);
    assert.equal(events[0]!.correlationId, 'cli-repair-462-run1');
  });

  it('retry path: transient DB failure automatically resumes from persisted checkpoint', async () => {
    db.transientFailuresRemaining = 2;
    const sleepCalls: number[] = [];

    const res = await runOrphanRepairCommand(
      [
        '--apply',
        '--token', ADMIN_TOKEN,
        '--checkpoint-file', cpFile,
        '--phases', 'detached_transactions,orphaned_transactions',
        '--max-retries', '3',
        '--retry-delay-ms', '50',
      ],
      {
        db,
        audit,
        env: { JOBS_ADMIN_TOKEN: ADMIN_TOKEN },
        sleep: async (ms) => {
          sleepCalls.push(ms);
        },
      }
    );

    assert.equal(res.exitCode, 0);
    assert.equal(res.attempts, 3);
    assert.deepEqual(sleepCalls, [50, 100]);
    assert.equal(res.report?.status, 'completed');
    assert.equal(res.report?.counts.repaired, 3);
  });

  it('failure path: permanent DB failure persists failed checkpoint without retrying indefinitely', async () => {
    db.permanentFailure = true;

    await assert.rejects(
      () =>
        runOrphanRepairCommand(
          ['--dry-run', '--checkpoint-file', cpFile, '--max-retries', '2'],
          { db, audit, env: {}, sleep: async () => undefined }
        ),
      /syntax error/
    );

    const store = new FileRepairCheckpointStore(cpFile);
    const failedJobs = await store.list({ status: 'failed' });
    assert.equal(failedJobs.length, 1);
  });

  it('failure path: corrupted checkpoint file fails closed with CorruptedCheckpointError', async () => {
    await fs.writeFile(cpFile, '{ not valid json', 'utf8');
    await assert.rejects(
      () =>
        runOrphanRepairCommand(['--list', '--checkpoint-file', cpFile], {
          db,
          audit,
          env: {},
        }),
      (err: unknown) => err instanceof CorruptedCheckpointError && err.exitCode === 4
    );
  });

  it('authorization path: blocks --apply, --cancel, and resuming a live job without valid operator token', async () => {
    // Missing JOBS_ADMIN_TOKEN in env
    await assert.rejects(
      () =>
        runOrphanRepairCommand(['--apply', '--token', ADMIN_TOKEN, '--checkpoint-file', cpFile], {
          db,
          audit,
          env: {},
        }),
      (err: unknown) => err instanceof OrphanRepairAuthError && err.exitCode === 3
    );

    // Wrong token
    await assert.rejects(
      () =>
        runOrphanRepairCommand(['--apply', '--token', 'wrong-token', '--checkpoint-file', cpFile], {
          db,
          audit,
          env: { JOBS_ADMIN_TOKEN: ADMIN_TOKEN },
        }),
      (err: unknown) => err instanceof OrphanRepairAuthError
    );

    // Start a live paused job with valid token, then try to resume & cancel without token
    const paused = await runOrphanRepairCommand(
      [
        '--apply',
        '--token', ADMIN_TOKEN,
        '--checkpoint-file', cpFile,
        '--phases', 'orphaned_transactions',
        '--batch-size', '1',
        '--max-batches', '1',
      ],
      { db, audit, env: { JOBS_ADMIN_TOKEN: ADMIN_TOKEN } }
    );

    await assert.rejects(
      () =>
        runOrphanRepairCommand(['--resume', paused.report!.jobId, '--checkpoint-file', cpFile], {
          db,
          audit,
          env: { JOBS_ADMIN_TOKEN: ADMIN_TOKEN },
        }),
      (err: unknown) => err instanceof OrphanRepairAuthError
    );

    await assert.rejects(
      () =>
        runOrphanRepairCommand(['--cancel', paused.report!.jobId, '--checkpoint-file', cpFile], {
          db,
          audit,
          env: { JOBS_ADMIN_TOKEN: ADMIN_TOKEN },
        }),
      (err: unknown) => err instanceof OrphanRepairAuthError
    );

    // Authorized cancel succeeds
    const cancelled = await runOrphanRepairCommand(
      [
        '--cancel', paused.report!.jobId,
        '--token', ADMIN_TOKEN,
        '--reason', 'window ended',
        '--checkpoint-file', cpFile,
      ],
      { db, audit, env: { JOBS_ADMIN_TOKEN: ADMIN_TOKEN } }
    );
    assert.equal(cancelled.exitCode, 0);
    assert.equal(cancelled.report?.status, 'cancelled');
  });

  it('validation path: rejects invalid flags, conflicting modes, and out-of-range batch sizes', () => {
    assert.throws(() => parseOrphanRepairArgs(['--apply', '--dry-run']), OrphanRepairUsageError);
    assert.throws(() => parseOrphanRepairArgs(['--batch-size', '5000']), OrphanRepairUsageError);
    assert.throws(() => parseOrphanRepairArgs(['--phases', 'nonexistent_phase']), OrphanRepairUsageError);
    assert.throws(() => parseOrphanRepairArgs(['--max-retries', '99']), OrphanRepairUsageError);
    assert.throws(() => parseOrphanRepairArgs(['--list', '--status', 'abc']), OrphanRepairUsageError);
  });
});

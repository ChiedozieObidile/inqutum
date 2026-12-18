/**
 * Resumable orphan-repair CLI (#414).
 *
 * The service and its checkpoints are covered by resumable-repair.test.ts; this
 * suite pins the command surface: argument parsing, checkpoint-store setup,
 * exit codes and JSON reporting.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  runRepairCli,
  type RepairCliDeps,
  type RepairCliService,
} from '../src/ops/repair-cli';

function report(status = 'completed') {
  return {
    jobId: 'repair-1',
    status,
    dryRun: false,
    startedAt: '',
    completedAt: null,
    durationMs: 1,
    currentPhase: 'detached_transactions',
    cursor: null,
    counts: { scanned: 1, repaired: 1, skipped: 0, failed: 0 },
    errors: [],
    actionLogSample: [],
  } as any;
}

function harness(overrides: Partial<RepairCliService> = {}) {
  const calls: Array<[string, ...unknown[]]> = [];
  const service: RepairCliService = {
    startRepairJob: async (options) => {
      calls.push(['start', options]);
      return report();
    },
    resumeRepairJob: async (id, options) => {
      calls.push(['resume', id, options]);
      return report();
    },
    getJob: async (id) => {
      calls.push(['status', id]);
      return id === 'repair-1' ? report() : null;
    },
    listJobs: async (options) => {
      calls.push(['list', options]);
      return [];
    },
    cancelRepairJob: async (id, reason) => {
      calls.push(['cancel', id, reason]);
      return report('cancelled');
    },
    ...overrides,
  };

  const stdout: string[] = [];
  const stderr: string[] = [];
  let initialized = 0;
  const deps: RepairCliDeps = {
    service,
    initCheckpointStore: async () => {
      initialized += 1;
    },
    stdout: (line) => stdout.push(line),
    stderr: (line) => stderr.push(line),
  };
  return { deps, calls, stdout, stderr, initialized: () => initialized };
}

describe('Repair CLI', () => {
  it('starts a dry-run job with bounded options and prints the report', async () => {
    const h = harness();
    const code = await runRepairCli(
      [
        'start',
        '--dry-run',
        '--batch-size',
        '50',
        '--max-batches',
        '2',
        '--phases',
        'detached_transactions,inconsistent_invoices',
      ],
      h.deps
    );

    assert.equal(code, 0);
    assert.equal(h.initialized(), 1);
    assert.deepEqual(h.calls[0], [
      'start',
      {
        dryRun: true,
        batchSize: 50,
        maxBatches: 2,
        phases: ['detached_transactions', 'inconsistent_invoices'],
      },
    ]);
    assert.equal(JSON.parse(h.stdout.join('\n')).jobId, 'repair-1');
    assert.deepEqual(h.stderr, []);
  });

  it('resumes a job from its checkpoint', async () => {
    const h = harness();
    const code = await runRepairCli(['resume', 'repair-1', '--batch-size', '10'], h.deps);

    assert.equal(code, 0);
    assert.deepEqual(h.calls[0], [
      'resume',
      'repair-1',
      { dryRun: false, batchSize: 10, maxBatches: undefined, phases: undefined },
    ]);
  });

  it('reports a missing job with exit code 1', async () => {
    const h = harness();
    const code = await runRepairCli(['status', 'nope'], h.deps);

    assert.equal(code, 1);
    assert.match(h.stderr.join('\n'), /No repair job nope/);
    assert.deepEqual(h.stdout, []);
  });

  it('lists checkpoints filtered by status and limit', async () => {
    const h = harness();
    const code = await runRepairCli(['list', '--status', 'paused', '--limit', '5'], h.deps);

    assert.equal(code, 0);
    assert.deepEqual(h.calls[0], ['list', { status: 'paused', limit: 5 }]);
  });

  it('cancels with an explicit or default reason', async () => {
    const first = harness();
    await runRepairCli(['cancel', 'repair-1', 'stuck', 'lease'], first.deps);
    assert.deepEqual(first.calls[0], ['cancel', 'repair-1', 'stuck lease']);

    const second = harness();
    await runRepairCli(['cancel', 'repair-1'], second.deps);
    assert.deepEqual(second.calls[0], ['cancel', 'repair-1', 'Cancelled by operator']);
  });

  it('rejects missing ids, bad values and unknown commands with exit code 2', async () => {
    const cases: string[][] = [
      ['resume'],
      ['status'],
      ['cancel'],
      ['start', '--batch-size', '0'],
      ['start', '--max-batches', 'abc'],
      ['start', '--phases', 'not_a_phase'],
      ['list', '--status', 'sleeping'],
      ['start', '--wat'],
    ];
    for (const argv of cases) {
      const h = harness();
      assert.equal(await runRepairCli(argv, h.deps), 2, argv.join(' '));
      assert.deepEqual(h.calls, [], argv.join(' '));
    }

    const h = harness();
    assert.equal(await runRepairCli(['explode'], h.deps), 2);
    assert.match(h.stderr.join('\n'), /Usage:/);
  });

  it('maps service and checkpoint failures to exit code 2', async () => {
    const serviceFailure = harness({
      startRepairJob: async () => {
        throw new Error('database is down');
      },
    });
    assert.equal(await runRepairCli(['start'], serviceFailure.deps), 2);
    assert.match(serviceFailure.stderr.join('\n'), /database is down/);

    const initFailure = harness();
    initFailure.deps.initCheckpointStore = async () => {
      throw new Error('cannot create checkpoint table');
    };
    assert.equal(await runRepairCli(['start'], initFailure.deps), 2);
    assert.match(initFailure.stderr.join('\n'), /cannot create checkpoint table/);
  });
});

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  checkBudget,
  runWorstCaseLoadSuite,
  UnauthorizedLoadTestError,
  type Measurement,
} from '../src/ops/resource-budgets.ts';

describe('Worst-case load tests and resource budgets (#471)', () => {
  it('passes normal, failure/cardinality, retry-storm, and auth-rejection-flood budgets', async () => {
    const report = await runWorstCaseLoadSuite({
      actorRole: 'ADMIN',
      concurrency: 25,
      iterations: 200,
      maxRetries: 4,
    });

    assert.equal(report.ok, true, `Unexpected violations: ${JSON.stringify(report.scenarios, null, 2)}`);
    assert.equal(report.totalViolations, 0);
    assert.equal(report.scenarios.length, 4);

    const byName = Object.fromEntries(report.scenarios.map((s) => [s.budget, s]));

    // Normal path
    assert.equal(byName['load.normal_concurrent_burst'].succeeded, 200);
    assert.equal(byName['load.normal_concurrent_burst'].rejected, 0);

    // Failure & cardinality path
    assert.equal(byName['load.failure_adversarial_and_cardinality'].overflowCaptured, true);
    assert.ok((byName['load.failure_adversarial_and_cardinality'].measurement.metricCardinality ?? 0) <= 501);
    assert.equal(byName['load.failure_adversarial_and_cardinality'].rejected, 750);

    // Retry storm path
    assert.ok(byName['load.retry_storm_contention'].retriesExecuted > 0);
    assert.ok(byName['load.retry_storm_contention'].succeeded > 0);

    // Auth rejection flood path
    assert.equal(byName['load.auth_rejection_flood'].rejected, 200);
    assert.equal(byName['load.auth_rejection_flood'].succeeded, 0);
  });

  it('rejects unprivileged callers with UnauthorizedLoadTestError (403)', async () => {
    for (const role of ['VIEWER', 'COLLABORATOR', 'ANONYMOUS', '']) {
      await assert.rejects(
        () => runWorstCaseLoadSuite({ actorRole: role }),
        (err: unknown) => {
          assert.ok(err instanceof UnauthorizedLoadTestError);
          assert.equal(err.code, 'UNAUTHORIZED_LOAD_TEST');
          assert.equal(err.httpStatus, 403);
          return true;
        }
      );
    }
  });

  it('allows OWNER and OPERATOR roles to execute load suite', async () => {
    const ownerReport = await runWorstCaseLoadSuite({ actorRole: 'OWNER', iterations: 20, concurrency: 5 });
    assert.equal(ownerReport.ok, true);

    const opReport = await runWorstCaseLoadSuite({ actorRole: 'operator', iterations: 20, concurrency: 5 });
    assert.equal(opReport.ok, true);
  });

  it('detects p95, p99, and metricCardinality budget violations cleanly', () => {
    const excessive: Measurement = {
      cpuMs: 50,
      wallMs: 50,
      heapGrowthMb: 1,
      queries: 0,
      p95Ms: 500,
      p99Ms: 900,
      metricCardinality: 650,
    };

    const violations = checkBudget('load.failure_adversarial_and_cardinality', excessive, 1);
    assert.equal(violations.length, 3);
    assert.ok(violations.some((v) => v.includes('p95')));
    assert.ok(violations.some((v) => v.includes('p99')));
    assert.ok(violations.some((v) => v.includes('metric cardinality')));
  });
});

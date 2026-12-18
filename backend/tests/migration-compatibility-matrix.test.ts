/**
 * Schema migration compatibility matrix and fixtures tests (Issue #460).
 *
 * Covers:
 *  - Normal path: matrix lookups, safe expand-contract transitions, real db/schema.sql
 *    and db/migrations/*.sql convergence on fixtures, and legacy record read upgrades.
 *  - Failure path: incompatible active app releases, unknown versions, partial rollout
 *    post-check failure, and non-retryable SQL errors failing fast.
 *  - Retry path: transient PG lock/deadlock retries with exponential backoff, retry
 *    exhaustion, and idempotent re-execution after convergence.
 *  - Authorization path: additive vs destructive role gates, backup verification
 *    requirement, and rollback safety assessments.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';

import {
  APP_RELEASE_VERSIONS,
  COMPATIBILITY_MATRIX_CELLS,
  MigrationCompatibilityError,
  SCHEMA_VERSION_ORDER,
  evaluateMigrationTransition,
  evaluateRollbackSafety,
  executeMigrationWithRetry,
  lookupCompatibilityCell,
} from '../src/db/migration-compatibility-matrix';
import {
  FixtureMigrationDatabase,
  MIGRATION_FIXTURES,
} from '../src/db/migration-fixtures';
import { parseSchemaSql, previewMigration, runPostChecks } from '../src/db/migration-safety';
import { CURRENT_SCHEMA_VERSION } from '../src/schema/schema-version';
import { transformForRead } from '../src/schema/compatibility';

const DB_DIR = path.resolve(__dirname, '../../db');
const SCHEMA_SQL = fs.readFileSync(path.join(DB_DIR, 'schema.sql'), 'utf-8');
const MIGRATION_002_SQL = fs.readFileSync(
  path.join(DB_DIR, 'migrations/002-email-notification-dedupe-key.sql'),
  'utf-8'
);
const MIGRATION_003_SQL = fs.readFileSync(
  path.join(DB_DIR, 'migrations/003-jobs-cancellation.sql'),
  'utf-8'
);

describe('Schema Migration Compatibility Matrix & Fixtures (#460)', () => {
  describe('Normal Path', () => {
    it('defines a complete App x Schema compatibility matrix with O(1) lookups', () => {
      assert.equal(
        COMPATIBILITY_MATRIX_CELLS.length,
        APP_RELEASE_VERSIONS.length * SCHEMA_VERSION_ORDER.length
      );
      for (const app of APP_RELEASE_VERSIONS) {
        for (const schema of SCHEMA_VERSION_ORDER) {
          const cell = lookupCompatibilityCell(app, schema);
          assert.equal(cell.appVersion, app);
          assert.equal(cell.schemaVersion, schema);
          assert.ok(cell.remediation.length > 0);
        }
      }
      assert.equal(lookupCompatibilityCell('app_v2_transition', 'v2_expanded').compatible, true);
      assert.equal(lookupCompatibilityCell('app_v3_current', 'v3_current').compatible, true);
    });

    it('approves additive expand transition across active legacy and transition apps', () => {
      const evalResult = evaluateMigrationTransition({
        fromSchema: 'v1_baseline',
        toSchema: 'v2_expanded',
        activeAppVersions: ['app_v1_legacy', 'app_v2_transition'],
        actor: { actorId: 'ci-bot', role: 'RELEASE_BOT' },
        sql: MIGRATION_002_SQL,
      });

      assert.equal(evalResult.allowed, true);
      assert.equal(evalResult.destructive, false);
      assert.equal(evalResult.codeRollbackSafe, true);
      assert.equal(evalResult.checkedCells.length, 2);
    });

    it('converges real db/schema.sql + incremental migrations from v0_legacy fixture to v3_current', async () => {
      const db = new FixtureMigrationDatabase(MIGRATION_FIXTURES.v0_legacy_with_users);
      const plan = parseSchemaSql(SCHEMA_SQL);

      // Pre-migration preview identifies missing tables and legacy destructive objects
      const beforePreview = await previewMigration(plan, db);
      assert.ok(beforePreview.wouldCreate.includes('jobs'));
      assert.ok(beforePreview.wouldRunDestructive.length > 0);
      assert.equal(db.tables.has('users'), true);
      assert.equal(db.nullExpiresAtRows, 3);

      // Apply full schema + incremental migrations
      const res = await executeMigrationWithRetry(db, SCHEMA_SQL, { sleep: async () => {} });
      assert.equal(res.converged, true);
      assert.equal(res.attempts, 1);
      assert.equal(res.postChecks.ok, true);
      assert.equal(db.tables.has('users'), false);
      assert.equal(db.columns.has('invoices.user_id'), false);
      assert.equal(db.nullExpiresAtRows, 0);

      await executeMigrationWithRetry(db, MIGRATION_002_SQL, { sleep: async () => {} });
      await executeMigrationWithRetry(db, MIGRATION_003_SQL, { sleep: async () => {} });

      // Converged fixture matches db/schema.sql with zero objects left to create
      const convergedDb = new FixtureMigrationDatabase(MIGRATION_FIXTURES.v3_current_converged);
      const convergedPreview = await previewMigration(plan, convergedDb);
      assert.deepEqual(convergedPreview.wouldCreate, []);
    });

    it('upgrades legacy v0 and dual-write overlap fixture records to current schema via transformForRead', () => {
      for (const fixtureName of ['v0_legacy_with_users', 'v1_baseline_wallet_scoped', 'v2_overlap_dual_write', 'v3_current_converged'] as const) {
        const fixture = MIGRATION_FIXTURES[fixtureName]!;
        for (const rec of fixture.sampleRecords) {
          const upgraded = transformForRead(rec as unknown as Record<string, unknown>);
          assert.equal(upgraded._schemaVersion, CURRENT_SCHEMA_VERSION);
          assert.ok(upgraded.assetCode);
          assert.ok(upgraded.status);
        }
      }
    });
  });

  describe('Failure Path', () => {
    it('blocks contract migration to v3_current while app_v1_legacy is still active', () => {
      assert.throws(
        () =>
          evaluateMigrationTransition({
            fromSchema: 'v2_expanded',
            toSchema: 'v3_current',
            activeAppVersions: ['app_v1_legacy', 'app_v2_transition'],
            actor: {
              actorId: 'owner-1',
              role: 'OWNER',
              allowDestructive: true,
              backupVerified: true,
            },
            sql: SCHEMA_SQL,
          }),
        (err: unknown) =>
          err instanceof MigrationCompatibilityError &&
          err.code === 'INCOMPATIBLE_ACTIVE_APP_VERSION' &&
          err.httpStatus === 409
      );
    });

    it('rejects unknown schema or app versions', () => {
      assert.throws(
        () => lookupCompatibilityCell('app_v99' as any, 'v3_current'),
        (err: unknown) => err instanceof MigrationCompatibilityError && err.code === 'UNKNOWN_APP_VERSION'
      );
      assert.throws(
        () => lookupCompatibilityCell('app_v3_current', 'v99_future' as any),
        (err: unknown) => err instanceof MigrationCompatibilityError && err.code === 'UNKNOWN_SCHEMA_VERSION'
      );
    });

    it('detects partial rollout failure via post-checks on the interrupted fixture', async () => {
      const partialDb = new FixtureMigrationDatabase(MIGRATION_FIXTURES.v3_partial_rollout_failure, {
        dropLastActions: 5,
      });
      const plan = parseSchemaSql(SCHEMA_SQL);
      const report = await runPostChecks(partialDb, plan);
      assert.equal(report.ok, false);
      assert.ok(report.failures.length > 0);

      await assert.rejects(
        () => executeMigrationWithRetry(partialDb, SCHEMA_SQL, { sleep: async () => {} }),
        (err: unknown) => err instanceof MigrationCompatibilityError && err.code === 'MIGRATION_POST_CHECKS_FAILED'
      );
    });

    it('fails fast without retrying on non-retryable SQL syntax or permission errors', async () => {
      const syntaxErr = Object.assign(new Error('syntax error at or near "ALTER"'), { code: '42601' });
      const db = new FixtureMigrationDatabase(MIGRATION_FIXTURES.v1_baseline_wallet_scoped, {
        failDdlErrors: [syntaxErr],
      });
      const sleeps: number[] = [];

      await assert.rejects(
        () =>
          executeMigrationWithRetry(db, MIGRATION_002_SQL, {
            maxAttempts: 4,
            baseDelayMs: 50,
            sleep: async (ms) => {
              sleeps.push(ms);
            },
          }),
        (err: unknown) =>
          err instanceof MigrationCompatibilityError &&
          err.code === 'MIGRATION_NON_RETRYABLE_ERROR' &&
          err.retryable === false
      );
      assert.deepEqual(sleeps, [], 'non-retryable error must not trigger backoff retries');
    });
  });

  describe('Retry Path', () => {
    it('retries transient PG lock timeout (55P03) and deadlock (40P01) with exponential backoff and converges', async () => {
      const lockTimeout = Object.assign(new Error('canceling statement due to lock timeout'), { code: '55P03' });
      const deadlock = Object.assign(new Error('deadlock detected'), { code: '40P01' });
      const db = new FixtureMigrationDatabase(MIGRATION_FIXTURES.v2_overlap_dual_write, {
        failDdlErrors: [lockTimeout, deadlock],
      });
      const delays: number[] = [];

      const result = await executeMigrationWithRetry(db, SCHEMA_SQL, {
        maxAttempts: 4,
        baseDelayMs: 100,
        maxDelayMs: 1_000,
        sleep: async (ms) => {
          delays.push(ms);
        },
      });

      assert.equal(result.converged, true);
      assert.equal(result.attempts, 3);
      assert.equal(result.retriedErrors.length, 2);
      assert.deepEqual(delays, [100, 200]);

      // Idempotent second run converges immediately on attempt 1
      const rerun = await executeMigrationWithRetry(db, SCHEMA_SQL, { sleep: async () => {} });
      assert.equal(rerun.converged, true);
      assert.equal(rerun.attempts, 1);
    });

    it('throws MIGRATION_RETRY_EXHAUSTED when transient errors exceed maxAttempts', async () => {
      const transient = () => Object.assign(new Error('could not obtain lock'), { code: '55P03' });
      const db = new FixtureMigrationDatabase(MIGRATION_FIXTURES.v1_baseline_wallet_scoped, {
        failDdlErrors: [transient(), transient(), transient()],
      });

      await assert.rejects(
        () =>
          executeMigrationWithRetry(db, MIGRATION_002_SQL, {
            maxAttempts: 3,
            baseDelayMs: 10,
            sleep: async () => {},
          }),
        (err: unknown) =>
          err instanceof MigrationCompatibilityError &&
          err.code === 'MIGRATION_RETRY_EXHAUSTED' &&
          err.httpStatus === 503 &&
          err.retryable === true
      );
    });
  });

  describe('Authorization & Rollback Path', () => {
    it('enforces role gates and backup confirmation for additive vs destructive migrations', () => {
      // DEVELOPER cannot run even additive migrations
      assert.throws(
        () =>
          evaluateMigrationTransition({
            fromSchema: 'v1_baseline',
            toSchema: 'v2_expanded',
            activeAppVersions: ['app_v2_transition'],
            actor: { actorId: 'dev-1', role: 'DEVELOPER' },
            sql: MIGRATION_002_SQL,
          }),
        (err: unknown) =>
          err instanceof MigrationCompatibilityError &&
          err.code === 'MIGRATION_AUTHORIZATION_DENIED' &&
          err.httpStatus === 403
      );

      // RELEASE_BOT cannot run destructive/contract migrations
      assert.throws(
        () =>
          evaluateMigrationTransition({
            fromSchema: 'v2_expanded',
            toSchema: 'v3_current',
            activeAppVersions: ['app_v2_transition', 'app_v3_current'],
            actor: { actorId: 'ci-bot', role: 'RELEASE_BOT', allowDestructive: true, backupVerified: true },
            sql: SCHEMA_SQL,
          }),
        (err: unknown) =>
          err instanceof MigrationCompatibilityError && err.code === 'MIGRATION_AUTHORIZATION_DENIED'
      );

      // MAINTAINER without backupVerified is blocked from destructive migration
      assert.throws(
        () =>
          evaluateMigrationTransition({
            fromSchema: 'v2_expanded',
            toSchema: 'v3_current',
            activeAppVersions: ['app_v2_transition', 'app_v3_current'],
            actor: { actorId: 'maint-1', role: 'MAINTAINER', allowDestructive: true, backupVerified: false },
            sql: SCHEMA_SQL,
          }),
        (err: unknown) =>
          err instanceof MigrationCompatibilityError && err.code === 'MIGRATION_BACKUP_REQUIRED'
      );

      // MAINTAINER with allowDestructive + backupVerified succeeds when legacy app is drained
      const allowed = evaluateMigrationTransition({
        fromSchema: 'v2_expanded',
        toSchema: 'v3_current',
        activeAppVersions: ['app_v2_transition', 'app_v3_current'],
        actor: { actorId: 'maint-1', role: 'MAINTAINER', allowDestructive: true, backupVerified: true },
        sql: SCHEMA_SQL,
      });
      assert.equal(allowed.allowed, true);
      assert.equal(allowed.destructive, true);
      assert.equal(allowed.codeRollbackSafe, false);
    });

    it('distinguishes safe code rollback (expand) from snapshot-restore rollback (post-contract)', () => {
      const safe = evaluateRollbackSafety('v2_expanded', 'v1_baseline', ['app_v2_transition']);
      assert.equal(safe.codeRollbackSafe, true);
      assert.equal(safe.requiresSnapshotRestore, false);

      const postContract = evaluateRollbackSafety('v3_current', 'v1_baseline', ['app_v2_transition']);
      assert.equal(postContract.codeRollbackSafe, false);
      assert.equal(postContract.requiresSnapshotRestore, true);
      assert.match(postContract.guidance.join(' '), /pg_dump/i);
    });
  });
});

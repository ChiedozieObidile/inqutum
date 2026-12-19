/**
 * Schema Migration Compatibility Matrix & Transition Gate (Issue #460).
 *
 * Models the PostgreSQL Expand-Contract compatibility matrix across application
 * releases and database schema states so rolling deployments, retries, and
 * rollbacks are verified deterministically before production writes.
 *
 * Reuses `parseSchemaSql`, `runPostChecks`, and `rollbackNotes` from
 * `migration-safety.ts` so DDL parsing and convergence verification stay single-source.
 *
 * Complexity:
 *  - Cell lookup `(appVersion, schemaVersion)`: O(1) via Map.
 *  - Transition evaluation over A active apps and S DDL statements: O(A + S) time & space.
 *  - Retry execution with exponential backoff: O(R * S) worst case for R <= maxAttempts.
 */

import {
  parseSchemaSql,
  rollbackNotes,
  runPostChecks,
  type MigrationDatabase,
  type MigrationPlan,
  type PostCheckReport,
} from './migration-safety';

export type SchemaReleaseVersion =
  | 'v0_legacy'
  | 'v1_baseline'
  | 'v2_expanded'
  | 'v3_current';

export type AppReleaseVersion =
  | 'app_v1_legacy'
  | 'app_v2_transition'
  | 'app_v3_current';

export type MigrationPhase = 'expand' | 'dual-write' | 'backfill' | 'contract';

export type MigrationActorRole = 'OWNER' | 'MAINTAINER' | 'RELEASE_BOT' | 'DEVELOPER' | 'READ_ONLY';

export type MigrationMatrixErrorCode =
  | 'UNKNOWN_SCHEMA_VERSION'
  | 'UNKNOWN_APP_VERSION'
  | 'INCOMPATIBLE_ACTIVE_APP_VERSION'
  | 'MIGRATION_AUTHORIZATION_DENIED'
  | 'MIGRATION_BACKUP_REQUIRED'
  | 'MIGRATION_POST_CHECKS_FAILED'
  | 'MIGRATION_NON_RETRYABLE_ERROR'
  | 'MIGRATION_RETRY_EXHAUSTED';

export class MigrationCompatibilityError extends Error {
  readonly code: MigrationMatrixErrorCode;
  readonly httpStatus: number;
  readonly retryable: boolean;

  constructor(
    code: MigrationMatrixErrorCode,
    message: string,
    options: { httpStatus?: number; retryable?: boolean } = {}
  ) {
    super(message);
    this.name = 'MigrationCompatibilityError';
    this.code = code;
    this.httpStatus = options.httpStatus ?? 400;
    this.retryable = options.retryable ?? false;
  }
}

export interface CompatibilityCell {
  appVersion: AppReleaseVersion;
  schemaVersion: SchemaReleaseVersion;
  phase: MigrationPhase;
  compatible: boolean;
  readCompatible: boolean;
  writeCompatible: boolean;
  /** True when rolling back app code at this schema state requires no DB restore. */
  codeRollbackSafe: boolean;
  requiredTables: readonly string[];
  requiredColumns: readonly string[];
  incompatibilities: readonly string[];
  remediation: string;
}

export interface MigrationActorContext {
  actorId: string;
  role: MigrationActorRole;
  /** Explicit destructive sign-off required for contract/drop migrations. */
  allowDestructive?: boolean;
  /** Confirms a verified pre-migration pg_dump / snapshot exists. */
  backupVerified?: boolean;
}

export interface TransitionEvaluationInput {
  fromSchema: SchemaReleaseVersion;
  toSchema: SchemaReleaseVersion;
  activeAppVersions: readonly AppReleaseVersion[];
  actor: MigrationActorContext;
  /** Optional SQL payload to inspect via `parseSchemaSql` for destructive statements. */
  sql?: string;
}

export interface TransitionEvaluationResult {
  allowed: true;
  fromSchema: SchemaReleaseVersion;
  toSchema: SchemaReleaseVersion;
  phase: MigrationPhase;
  destructive: boolean;
  codeRollbackSafe: boolean;
  checkedCells: readonly CompatibilityCell[];
  rollbackGuidance: readonly string[];
  plan?: MigrationPlan;
}

export interface RollbackAssessment {
  fromSchema: SchemaReleaseVersion;
  targetSchema: SchemaReleaseVersion;
  codeRollbackSafe: boolean;
  requiresSnapshotRestore: boolean;
  affectedApps: readonly AppReleaseVersion[];
  guidance: readonly string[];
}

export interface MigrationRetryOptions {
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

export interface MigrationExecutionResult {
  converged: true;
  attempts: number;
  retriedErrors: readonly string[];
  postChecks: PostCheckReport;
}

export const SCHEMA_VERSION_ORDER: readonly SchemaReleaseVersion[] = [
  'v0_legacy',
  'v1_baseline',
  'v2_expanded',
  'v3_current',
];

export const APP_RELEASE_VERSIONS: readonly AppReleaseVersion[] = [
  'app_v1_legacy',
  'app_v2_transition',
  'app_v3_current',
];

const SCHEMA_ORDER_INDEX = new Map<SchemaReleaseVersion, number>(
  SCHEMA_VERSION_ORDER.map((v, i) => [v, i])
);

const APP_VERSION_SET = new Set<AppReleaseVersion>(APP_RELEASE_VERSIONS);

const ADDITIVE_ROLES: ReadonlySet<MigrationActorRole> = new Set([
  'OWNER',
  'MAINTAINER',
  'RELEASE_BOT',
]);

const DESTRUCTIVE_ROLES: ReadonlySet<MigrationActorRole> = new Set([
  'OWNER',
  'MAINTAINER',
]);

/**
 * PostgreSQL SQLSTATE codes safe to retry with backoff:
 *  - 55P03: lock_not_available (lock_timeout hit during concurrent traffic)
 *  - 40001: serialization_failure
 *  - 40P01: deadlock_detected
 *  - 57P01: admin_shutdown
 *  - 08006 / 08001: connection failure
 */
const RETRYABLE_PG_CODES: ReadonlySet<string> = new Set([
  '55P03',
  '40001',
  '40P01',
  '57P01',
  '08006',
  '08001',
]);

/**
 * Canonical 12-cell compatibility matrix (3 app releases x 4 schema states).
 */
export const COMPATIBILITY_MATRIX_CELLS: readonly CompatibilityCell[] = [
  // app_v1_legacy (expects legacy users/user_id or baseline wallet columns; breaks on v3_current contract)
  {
    appVersion: 'app_v1_legacy',
    schemaVersion: 'v0_legacy',
    phase: 'expand',
    compatible: true,
    readCompatible: true,
    writeCompatible: true,
    codeRollbackSafe: true,
    requiredTables: ['invoices', 'users'],
    requiredColumns: ['invoices.user_id', 'invoices.seller_public_key'],
    incompatibilities: [],
    remediation: 'Baseline legacy state; safe to expand to v1_baseline/v2_expanded.',
  },
  {
    appVersion: 'app_v1_legacy',
    schemaVersion: 'v1_baseline',
    phase: 'dual-write',
    compatible: true,
    readCompatible: true,
    writeCompatible: true,
    codeRollbackSafe: true,
    requiredTables: ['invoices', 'transactions', 'payment_events'],
    requiredColumns: ['invoices.seller_public_key', 'invoices.expires_at'],
    incompatibilities: [],
    remediation: 'Wallet-scoped columns present; keep legacy app draining before contract.',
  },
  {
    appVersion: 'app_v1_legacy',
    schemaVersion: 'v2_expanded',
    phase: 'backfill',
    compatible: true,
    readCompatible: true,
    writeCompatible: false,
    codeRollbackSafe: true,
    requiredTables: ['invoices', 'transactions', 'payment_events', 'jobs'],
    requiredColumns: ['invoices.seller_public_key', 'invoices.version', 'invoices.external_id'],
    incompatibilities: ['app_v1_legacy does not write version/external_id or cancel-aware job rows'],
    remediation: 'Upgrade active instances to app_v2_transition before switching writes or contracting.',
  },
  {
    appVersion: 'app_v1_legacy',
    schemaVersion: 'v3_current',
    phase: 'contract',
    compatible: false,
    readCompatible: false,
    writeCompatible: false,
    codeRollbackSafe: false,
    requiredTables: ['invoices', 'transactions', 'payment_events', 'jobs'],
    requiredColumns: ['invoices.seller_public_key', 'invoices.version', 'invoices.external_id'],
    incompatibilities: ['Legacy users table and invoices.user_id are dropped in v3_current'],
    remediation: 'Decommission app_v1_legacy before running contract DDL; rollback requires pg_restore.',
  },

  // app_v2_transition (bridge release: reads legacy v0 via transformForRead, writes wallet-scoped + expanded cols)
  {
    appVersion: 'app_v2_transition',
    schemaVersion: 'v0_legacy',
    phase: 'expand',
    compatible: false,
    readCompatible: true,
    writeCompatible: false,
    codeRollbackSafe: true,
    requiredTables: ['invoices', 'transactions', 'payment_events'],
    requiredColumns: ['invoices.seller_public_key', 'invoices.expires_at'],
    incompatibilities: ['v0_legacy lacks NOT NULL expires_at backfill and transactions/payment_events alignment'],
    remediation: 'Apply expand migration to v1_baseline or v2_expanded before deploying app_v2_transition.',
  },
  {
    appVersion: 'app_v2_transition',
    schemaVersion: 'v1_baseline',
    phase: 'dual-write',
    compatible: true,
    readCompatible: true,
    writeCompatible: true,
    codeRollbackSafe: true,
    requiredTables: ['invoices', 'transactions', 'payment_events'],
    requiredColumns: ['invoices.seller_public_key', 'invoices.expires_at'],
    incompatibilities: [],
    remediation: 'Safe rolling-upgrade bridge; next step is v2_expanded additive DDL.',
  },
  {
    appVersion: 'app_v2_transition',
    schemaVersion: 'v2_expanded',
    phase: 'backfill',
    compatible: true,
    readCompatible: true,
    writeCompatible: true,
    codeRollbackSafe: true,
    requiredTables: ['invoices', 'transactions', 'payment_events', 'jobs', 'side_effect_checkpoints'],
    requiredColumns: ['invoices.version', 'invoices.external_id', 'email_deliveries.dedupe_key'],
    incompatibilities: [],
    remediation: 'Optimal transition window; safe to deploy app_v3_current or revert to app_v2_transition.',
  },
  {
    appVersion: 'app_v2_transition',
    schemaVersion: 'v3_current',
    phase: 'contract',
    compatible: true,
    readCompatible: true,
    writeCompatible: true,
    codeRollbackSafe: true,
    requiredTables: ['invoices', 'transactions', 'payment_events', 'jobs', 'side_effect_checkpoints'],
    requiredColumns: ['invoices.version', 'invoices.external_id'],
    incompatibilities: [],
    remediation: 'app_v2_transition does not depend on dropped users/user_id; safe during v3 rollout.',
  },

  // app_v3_current (modern release requiring full v2_expanded / v3_current schema)
  {
    appVersion: 'app_v3_current',
    schemaVersion: 'v0_legacy',
    phase: 'expand',
    compatible: false,
    readCompatible: false,
    writeCompatible: false,
    codeRollbackSafe: false,
    requiredTables: ['invoices', 'jobs', 'side_effect_checkpoints', 'record_repair_checkpoints'],
    requiredColumns: ['invoices.version', 'invoices.external_id', 'invoices.expires_at'],
    incompatibilities: ['v0_legacy missing jobs, checkpoint tables, version, and external_id columns'],
    remediation: 'Never deploy app_v3_current on v0_legacy; run expand migrations through v2_expanded first.',
  },
  {
    appVersion: 'app_v3_current',
    schemaVersion: 'v1_baseline',
    phase: 'dual-write',
    compatible: false,
    readCompatible: false,
    writeCompatible: false,
    codeRollbackSafe: false,
    requiredTables: ['invoices', 'jobs', 'side_effect_checkpoints', 'record_repair_checkpoints'],
    requiredColumns: ['invoices.version', 'invoices.external_id'],
    incompatibilities: ['v1_baseline missing jobs queue, checkpoint tables, optimistic version, and external_id'],
    remediation: 'Apply v2_expanded migration before rolling out app_v3_current.',
  },
  {
    appVersion: 'app_v3_current',
    schemaVersion: 'v2_expanded',
    phase: 'backfill',
    compatible: true,
    readCompatible: true,
    writeCompatible: true,
    codeRollbackSafe: true,
    requiredTables: ['invoices', 'jobs', 'side_effect_checkpoints', 'record_repair_checkpoints'],
    requiredColumns: ['invoices.version', 'invoices.external_id', 'email_deliveries.dedupe_key'],
    incompatibilities: [],
    remediation: 'Compatible expand state; run migration 003 + contract to converge on v3_current.',
  },
  {
    appVersion: 'app_v3_current',
    schemaVersion: 'v3_current',
    phase: 'contract',
    compatible: true,
    readCompatible: true,
    writeCompatible: true,
    codeRollbackSafe: true,
    requiredTables: ['invoices', 'transactions', 'payment_events', 'jobs', 'side_effect_checkpoints', 'record_repair_checkpoints'],
    requiredColumns: ['invoices.version', 'invoices.external_id', 'invoices.expires_at'],
    incompatibilities: [],
    remediation: 'Fully converged target state.',
  },
];

const CELL_INDEX = new Map<string, CompatibilityCell>(
  COMPATIBILITY_MATRIX_CELLS.map((cell) => [`${cell.appVersion}::${cell.schemaVersion}`, cell])
);

function assertSchemaVersion(version: string): asserts version is SchemaReleaseVersion {
  if (!SCHEMA_ORDER_INDEX.has(version as SchemaReleaseVersion)) {
    throw new MigrationCompatibilityError(
      'UNKNOWN_SCHEMA_VERSION',
      `Unknown schema version "${version}". Expected one of: ${SCHEMA_VERSION_ORDER.join(', ')}`
    );
  }
}

function assertAppVersion(version: string): asserts version is AppReleaseVersion {
  if (!APP_VERSION_SET.has(version as AppReleaseVersion)) {
    throw new MigrationCompatibilityError(
      'UNKNOWN_APP_VERSION',
      `Unknown app version "${version}". Expected one of: ${APP_RELEASE_VERSIONS.join(', ')}`
    );
  }
}

/**
 * O(1) compatibility matrix lookup for an `(appVersion, schemaVersion)` pair.
 */
export function lookupCompatibilityCell(
  appVersion: AppReleaseVersion,
  schemaVersion: SchemaReleaseVersion
): CompatibilityCell {
  assertAppVersion(appVersion);
  assertSchemaVersion(schemaVersion);
  const cell = CELL_INDEX.get(`${appVersion}::${schemaVersion}`);
  if (!cell) {
    throw new MigrationCompatibilityError(
      'UNKNOWN_SCHEMA_VERSION',
      `No compatibility cell registered for (${appVersion}, ${schemaVersion})`
    );
  }
  return cell;
}

function phaseForTarget(toSchema: SchemaReleaseVersion, destructive: boolean): MigrationPhase {
  if (destructive || toSchema === 'v3_current') return 'contract';
  if (toSchema === 'v2_expanded') return 'backfill';
  if (toSchema === 'v1_baseline') return 'dual-write';
  return 'expand';
}

/**
 * Validate authorization, rolling-upgrade compatibility, and SQL safety for a
 * schema migration transition before any DDL runs.
 *
 * Time: O(A + S) for A active app versions and S SQL statements; Space: O(A + S).
 */
export function evaluateMigrationTransition(
  input: TransitionEvaluationInput
): TransitionEvaluationResult {
  assertSchemaVersion(input.fromSchema);
  assertSchemaVersion(input.toSchema);

  const plan = input.sql !== undefined ? parseSchemaSql(input.sql) : undefined;
  const destructive =
    (plan ? plan.destructive.length > 0 : false) || input.toSchema === 'v3_current';
  const phase = phaseForTarget(input.toSchema, destructive);

  // 1. Authorization gate
  if (!input.actor || !input.actor.actorId) {
    throw new MigrationCompatibilityError(
      'MIGRATION_AUTHORIZATION_DENIED',
      'Migration actor identity is required',
      { httpStatus: 403 }
    );
  }
  if (destructive) {
    if (!DESTRUCTIVE_ROLES.has(input.actor.role) || input.actor.allowDestructive !== true) {
      throw new MigrationCompatibilityError(
        'MIGRATION_AUTHORIZATION_DENIED',
        `Role "${input.actor.role}" is not authorized to run destructive/contract migration to ${input.toSchema} without explicit allowDestructive approval`,
        { httpStatus: 403 }
      );
    }
    if (input.actor.backupVerified !== true) {
      throw new MigrationCompatibilityError(
        'MIGRATION_BACKUP_REQUIRED',
        `Destructive/contract migration to ${input.toSchema} requires backupVerified=true (pre-migration pg_dump)`,
        { httpStatus: 400 }
      );
    }
  } else if (!ADDITIVE_ROLES.has(input.actor.role)) {
    throw new MigrationCompatibilityError(
      'MIGRATION_AUTHORIZATION_DENIED',
      `Role "${input.actor.role}" is not authorized to execute schema migrations`,
      { httpStatus: 403 }
    );
  }

  // 2. Active application compatibility check across all running releases
  const checkedCells: CompatibilityCell[] = [];
  const blockingApps: string[] = [];

  for (const appVersion of input.activeAppVersions) {
    const cell = lookupCompatibilityCell(appVersion, input.toSchema);
    checkedCells.push(cell);
    if (!cell.compatible) {
      blockingApps.push(`${appVersion}: ${cell.incompatibilities.join('; ') || 'incompatible'}`);
    }
  }

  if (blockingApps.length > 0) {
    throw new MigrationCompatibilityError(
      'INCOMPATIBLE_ACTIVE_APP_VERSION',
      `Transition ${input.fromSchema} -> ${input.toSchema} is incompatible with active app release(s): ${blockingApps.join(' | ')}`,
      { httpStatus: 409 }
    );
  }

  const codeRollbackSafe = checkedCells.every((c) => c.codeRollbackSafe) && !destructive;
  const rollbackGuidance = plan
    ? rollbackNotes(plan)
    : destructive
      ? ['Contract phase drops legacy objects; rollback requires restoring a pre-migration pg_dump snapshot.']
      : ['Additive/expand migration; application rollback is safe without reverting schema DDL.'];

  return {
    allowed: true,
    fromSchema: input.fromSchema,
    toSchema: input.toSchema,
    phase,
    destructive,
    codeRollbackSafe,
    checkedCells,
    rollbackGuidance,
    ...(plan ? { plan } : {}),
  };
}

/**
 * Assess whether rolling back from `fromSchema` to `targetSchema` can be done
 * via application revert alone or requires a database snapshot restore.
 * Time: O(A), Space: O(A).
 */
export function evaluateRollbackSafety(
  fromSchema: SchemaReleaseVersion,
  targetSchema: SchemaReleaseVersion,
  activeAppVersions: readonly AppReleaseVersion[]
): RollbackAssessment {
  assertSchemaVersion(fromSchema);
  assertSchemaVersion(targetSchema);

  const fromIdx = SCHEMA_ORDER_INDEX.get(fromSchema)!;
  const targetIdx = SCHEMA_ORDER_INDEX.get(targetSchema)!;
  const affectedApps: AppReleaseVersion[] = [];
  const guidance: string[] = [];

  for (const app of activeAppVersions) {
    const cell = lookupCompatibilityCell(app, targetSchema);
    if (!cell.compatible) {
      affectedApps.push(app);
    }
  }

  const crossedContract = fromSchema === 'v3_current' && targetIdx < fromIdx;
  const requiresSnapshotRestore = crossedContract;
  const codeRollbackSafe = !requiresSnapshotRestore && affectedApps.length === 0;

  if (requiresSnapshotRestore) {
    guidance.push(
      `Schema ${fromSchema} crossed the contract boundary (dropped legacy users/user_id). Restore pre-migration pg_dump before running ${targetSchema}.`
    );
  } else if (affectedApps.length > 0) {
    guidance.push(
      `Revert active application release(s) (${affectedApps.join(', ')}) before targeting ${targetSchema}.`
    );
  } else {
    guidance.push(
      `Safe to revert application code without schema downgrade while keeping additive objects in place.`
    );
  }

  return {
    fromSchema,
    targetSchema,
    codeRollbackSafe,
    requiresSnapshotRestore,
    affectedApps,
    guidance,
  };
}

function isRetryablePgError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const pgCode = (error as { code?: unknown }).code;
  if (typeof pgCode === 'string' && RETRYABLE_PG_CODES.has(pgCode)) return true;
  const msg = error instanceof Error ? error.message.toLowerCase() : '';
  return msg.includes('lock timeout') || msg.includes('deadlock') || msg.includes('connection reset');
}

/**
 * Execute an idempotent migration SQL payload with bounded exponential backoff
 * retry for transient PostgreSQL lock/serialization failures, followed by
 * `runPostChecks` convergence verification.
 */
export async function executeMigrationWithRetry(
  db: MigrationDatabase,
  sql: string,
  options: MigrationRetryOptions = {}
): Promise<MigrationExecutionResult> {
  const maxAttempts = Math.max(1, options.maxAttempts ?? 3);
  const baseDelayMs = Math.max(0, options.baseDelayMs ?? 100);
  const maxDelayMs = Math.max(baseDelayMs, options.maxDelayMs ?? 5_000);
  const sleep =
    options.sleep ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  const plan = parseSchemaSql(sql);
  const retriedErrors: string[] = [];

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      await db.query(sql);
      const postChecks = await runPostChecks(db, plan);
      if (!postChecks.ok) {
        throw new MigrationCompatibilityError(
          'MIGRATION_POST_CHECKS_FAILED',
          `Migration executed but ${postChecks.failures.length} post-check(s) failed: ${postChecks.failures.map((f) => f.name).join(', ')}`,
          { httpStatus: 500, retryable: false }
        );
      }
      return { converged: true, attempts: attempt, retriedErrors, postChecks };
    } catch (error) {
      if (error instanceof MigrationCompatibilityError) throw error;
      const message = error instanceof Error ? error.message : String(error);
      if (!isRetryablePgError(error)) {
        throw new MigrationCompatibilityError(
          'MIGRATION_NON_RETRYABLE_ERROR',
          `Migration failed with non-retryable error: ${message}`,
          { httpStatus: 500, retryable: false }
        );
      }
      retriedErrors.push(message);
      if (attempt === maxAttempts) {
        throw new MigrationCompatibilityError(
          'MIGRATION_RETRY_EXHAUSTED',
          `Migration failed after ${maxAttempts} attempt(s): ${message}`,
          { httpStatus: 503, retryable: true }
        );
      }
      const delay = Math.min(maxDelayMs, baseDelayMs * Math.pow(2, attempt - 1));
      if (delay > 0) await sleep(delay);
    }
  }

  throw new MigrationCompatibilityError('MIGRATION_RETRY_EXHAUSTED', 'Migration retry loop exhausted');
}

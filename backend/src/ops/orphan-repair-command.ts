/**
 * Resumable Orphan-Repair CLI Command with Durable Checkpoints (#462).
 *
 * Delegates all phased keyset-paginated repair SQL to `ResumableRepairService`
 * without duplicating repair logic. Adds:
 *  - Safe-by-default CLI parser (`--dry-run` default; `--apply` requires auth).
 *  - Fail-closed constant-time operator authorization (`timingSafeEqual`) for
 *    live mutations (`--apply`) and cancellations (`--cancel`).
 *  - Atomic `FileRepairCheckpointStore` (write temp + rename) alongside Postgres
 *    checkpoint persistence, with corruption detection.
 *  - Automatic bounded retry on transient DB errors that resumes from the exact
 *    persisted checkpoint cursor without reprocessing completed records.
 *  - End-to-end correlation ID context propagation into audit events.
 *
 * Complexity:
 *  - Time:  O(N) across N candidate rows via keyset cursor pagination (`id > $cursor`),
 *           avoiding O(N^2) OFFSET scans; O(1) checkpoint lookup by jobId.
 *  - Space: O(B) working memory per batch (1 <= B <= 1000) plus O(C) persisted checkpoints.
 */

import { timingSafeEqual } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { auditStore, type MemoryAuditStore } from '../audit/audit-service';
import {
  generateCorrelationId,
  normalizeCorrelationId,
  runWithCorrelationContext,
} from '../observability/correlation';
import {
  REPAIR_PHASE_ORDER,
  ResumableRepairService,
  RepairJobNotFoundError,
  type RepairCheckpoint,
  type RepairCheckpointStore,
  type RepairDatabase,
  type RepairExecutionReport,
  type RepairJobStatus,
  type RepairPhase,
} from './resumable-repair.service';

export const MIN_BATCH_SIZE = 1;
export const MAX_BATCH_SIZE = 1000;
export const DEFAULT_BATCH_SIZE = 100;
export const MAX_TRANSIENT_RETRIES = 5;
export const DEFAULT_TRANSIENT_RETRIES = 2;

const VALID_PHASE_SET = new Set<string>(REPAIR_PHASE_ORDER);
const VALID_STATUS_SET = new Set<string>([
  'pending',
  'running',
  'paused',
  'completed',
  'failed',
  'cancelled',
]);

const TRANSIENT_ERROR_PATTERN =
  /ECONNRESET|ECONNREFUSED|ETIMEDOUT|timeout|deadlock|serialization|connection terminated|57P01|40001|40P01|08006/i;

export class OrphanRepairUsageError extends Error {
  readonly code = 'INVALID_REPAIR_ARGS';
  readonly exitCode = 2;
  constructor(message: string) {
    super(message);
    this.name = 'OrphanRepairUsageError';
  }
}

export class OrphanRepairAuthError extends Error {
  readonly code = 'UNAUTHORIZED_REPAIR_OPERATOR';
  readonly exitCode = 3;
  constructor(message: string) {
    super(message);
    this.name = 'OrphanRepairAuthError';
  }
}

export class CorruptedCheckpointError extends Error {
  readonly code = 'CORRUPTED_CHECKPOINT_FILE';
  readonly exitCode = 4;
  constructor(message: string) {
    super(message);
    this.name = 'CorruptedCheckpointError';
  }
}

export interface OrphanRepairCommandArgs {
  action: 'run' | 'resume' | 'status' | 'list' | 'cancel';
  apply: boolean;
  dryRun: boolean;
  jobId?: string;
  batchSize: number;
  maxBatches?: number;
  phases?: RepairPhase[];
  maxRetries: number;
  retryDelayMs: number;
  checkpointFile?: string;
  token?: string;
  operatorId: string;
  reason?: string;
  statusFilter?: RepairJobStatus;
  limit?: number;
  json: boolean;
  correlationId?: string;
}

export interface OrphanRepairCommandResult {
  exitCode: number;
  action: OrphanRepairCommandArgs['action'];
  correlationId: string;
  attempts: number;
  report?: RepairExecutionReport | null;
  jobs?: RepairCheckpoint[];
  error?: { code: string; message: string };
}

/**
 * Atomic file-backed checkpoint store for CLI / maintenance execution.
 * Uses write-temp-then-rename so abrupt process crashes never corrupt state.
 * Time: O(1) lookup by jobId; O(C) serialization where C is checkpoint count.
 */
export class FileRepairCheckpointStore implements RepairCheckpointStore {
  private readonly filePath: string;

  constructor(filePath: string) {
    this.filePath = path.resolve(filePath);
  }

  private async readAll(): Promise<Record<string, RepairCheckpoint>> {
    try {
      const raw = await fs.readFile(this.filePath, 'utf8');
      if (!raw.trim()) return {};
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new CorruptedCheckpointError(`Checkpoint file ${this.filePath} must contain a JSON object`);
      }
      return parsed as Record<string, RepairCheckpoint>;
    } catch (err: any) {
      if (err?.code === 'ENOENT') return {};
      if (err instanceof CorruptedCheckpointError) throw err;
      throw new CorruptedCheckpointError(
        `Failed to parse checkpoint file ${this.filePath}: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  private async writeAll(data: Record<string, RepairCheckpoint>): Promise<void> {
    const dir = path.dirname(this.filePath);
    await fs.mkdir(dir, { recursive: true });
    const tmpPath = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    await fs.writeFile(tmpPath, JSON.stringify(data, null, 2), 'utf8');
    await fs.rename(tmpPath, this.filePath);
  }

  async get(jobId: string): Promise<RepairCheckpoint | null> {
    const all = await this.readAll();
    const cp = all[jobId];
    return cp ? JSON.parse(JSON.stringify(cp)) : null;
  }

  async save(checkpoint: RepairCheckpoint): Promise<void> {
    const all = await this.readAll();
    all[checkpoint.id] = JSON.parse(JSON.stringify(checkpoint));
    await this.writeAll(all);
  }

  async list(options?: { status?: RepairJobStatus; limit?: number }): Promise<RepairCheckpoint[]> {
    const all = await this.readAll();
    let items = Object.values(all);
    if (options?.status) {
      items = items.filter((cp) => cp.status === options.status);
    }
    items.sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime());
    if (options?.limit && options.limit > 0) {
      items = items.slice(0, options.limit);
    }
    return items.map((cp) => JSON.parse(JSON.stringify(cp)));
  }
}

function constantTimeTokenMatch(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/**
 * Parses and validates CLI arguments strictly. Defaults to safe `--dry-run`.
 * Time: O(A) where A is argv length; Space: O(1).
 */
export function parseOrphanRepairArgs(
  argv: string[],
  env: Record<string, string | undefined> = process.env
): OrphanRepairCommandArgs {
  let action: OrphanRepairCommandArgs['action'] = 'run';
  let actionExplicitCount = 0;
  let apply = false;
  let dryRunFlag = false;
  let jobId: string | undefined;
  let batchSize = DEFAULT_BATCH_SIZE;
  let maxBatches: number | undefined;
  let phases: RepairPhase[] | undefined;
  let maxRetries = DEFAULT_TRANSIENT_RETRIES;
  let retryDelayMs = 250;
  let checkpointFile: string | undefined = env.REPAIR_CHECKPOINT_FILE;
  let token: string | undefined = env.REPAIR_OPERATOR_TOKEN;
  let operatorId = (env.REPAIR_OPERATOR_ID || 'cli-operator').trim() || 'cli-operator';
  let reason: string | undefined;
  let statusFilter: RepairJobStatus | undefined;
  let limit: number | undefined;
  let json = false;
  let correlationId: string | undefined;

  const nextValue = (index: number, flag: string): string => {
    const val = argv[index + 1];
    if (val === undefined || val.startsWith('--')) {
      throw new OrphanRepairUsageError(`${flag} requires a value`);
    }
    return val;
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    switch (arg) {
      case '--apply':
        apply = true;
        break;
      case '--dry-run':
        dryRunFlag = true;
        break;
      case '--json':
        json = true;
        break;
      case '--list':
        action = 'list';
        actionExplicitCount++;
        break;
      case '--resume':
        action = 'resume';
        actionExplicitCount++;
        jobId = nextValue(i++, arg);
        break;
      case '--status':
        action = 'status';
        actionExplicitCount++;
        jobId = nextValue(i++, arg);
        break;
      case '--cancel':
        action = 'cancel';
        actionExplicitCount++;
        jobId = nextValue(i++, arg);
        break;
      case '--batch-size': {
        const parsed = Number(nextValue(i++, arg));
        if (!Number.isInteger(parsed) || parsed < MIN_BATCH_SIZE || parsed > MAX_BATCH_SIZE) {
          throw new OrphanRepairUsageError(
            `--batch-size must be an integer between ${MIN_BATCH_SIZE} and ${MAX_BATCH_SIZE}`
          );
        }
        batchSize = parsed;
        break;
      }
      case '--max-batches': {
        const parsed = Number(nextValue(i++, arg));
        if (!Number.isInteger(parsed) || parsed < 1) {
          throw new OrphanRepairUsageError('--max-batches must be a positive integer');
        }
        maxBatches = parsed;
        break;
      }
      case '--phases': {
        const raw = nextValue(i++, arg);
        const list = raw
          .split(',')
          .map((p) => p.trim())
          .filter(Boolean);
        if (list.length === 0) {
          throw new OrphanRepairUsageError('--phases must specify at least one phase');
        }
        for (const p of list) {
          if (!VALID_PHASE_SET.has(p)) {
            throw new OrphanRepairUsageError(
              `Unknown repair phase "${p}". Valid phases: ${REPAIR_PHASE_ORDER.join(', ')}`
            );
          }
        }
        phases = list as RepairPhase[];
        break;
      }
      case '--max-retries': {
        const parsed = Number(nextValue(i++, arg));
        if (!Number.isInteger(parsed) || parsed < 0 || parsed > MAX_TRANSIENT_RETRIES) {
          throw new OrphanRepairUsageError(
            `--max-retries must be an integer between 0 and ${MAX_TRANSIENT_RETRIES}`
          );
        }
        maxRetries = parsed;
        break;
      }
      case '--retry-delay-ms': {
        const parsed = Number(nextValue(i++, arg));
        if (!Number.isInteger(parsed) || parsed < 0 || parsed > 60_000) {
          throw new OrphanRepairUsageError('--retry-delay-ms must be an integer between 0 and 60000');
        }
        retryDelayMs = parsed;
        break;
      }
      case '--checkpoint-file':
        checkpointFile = nextValue(i++, arg);
        break;
      case '--token':
        token = nextValue(i++, arg);
        break;
      case '--operator':
        operatorId = nextValue(i++, arg).trim();
        if (!operatorId) {
          throw new OrphanRepairUsageError('--operator must be non-empty');
        }
        break;
      case '--reason':
        reason = nextValue(i++, arg).trim().slice(0, 255);
        break;
      case '--filter-status': {
        const val = nextValue(i++, arg);
        if (!VALID_STATUS_SET.has(val)) {
          throw new OrphanRepairUsageError(
            `Unknown status "${val}". Valid statuses: ${[...VALID_STATUS_SET].join(', ')}`
          );
        }
        statusFilter = val as RepairJobStatus;
        break;
      }
      case '--limit': {
        const parsed = Number(nextValue(i++, arg));
        if (!Number.isInteger(parsed) || parsed < 1 || parsed > 500) {
          throw new OrphanRepairUsageError('--limit must be an integer between 1 and 500');
        }
        limit = parsed;
        break;
      }
      case '--correlation-id':
        correlationId = nextValue(i++, arg);
        break;
      default:
        throw new OrphanRepairUsageError(`Unknown argument: ${arg}`);
    }
  }

  if (actionExplicitCount > 1) {
    throw new OrphanRepairUsageError('Specify at most one of --resume, --status, --list, or --cancel');
  }
  if (apply && dryRunFlag) {
    throw new OrphanRepairUsageError('Cannot combine --apply and --dry-run');
  }

  return {
    action,
    apply,
    dryRun: !apply,
    jobId,
    batchSize,
    maxBatches,
    phases,
    maxRetries,
    retryDelayMs,
    checkpointFile,
    token,
    operatorId,
    reason,
    statusFilter,
    limit,
    json,
    correlationId,
  };
}

/**
 * Enforces fail-closed operator authorization for mutating commands (`--apply`,
 * `--cancel`, or resuming a live non-dry-run job).
 */
export function authorizeRepairCommand(
  args: OrphanRepairCommandArgs,
  expectedAdminToken: string | undefined,
  resumingLiveJob = false
): void {
  const requiresMutationAuth =
    (args.action === 'run' && args.apply) ||
    args.action === 'cancel' ||
    (args.action === 'resume' && (args.apply || resumingLiveJob));

  if (!requiresMutationAuth) return;

  if (!expectedAdminToken || expectedAdminToken.trim().length === 0) {
    throw new OrphanRepairAuthError(
      'Live orphan-repair mutations are disabled: JOBS_ADMIN_TOKEN is not configured.'
    );
  }
  if (!args.token || !constantTimeTokenMatch(args.token, expectedAdminToken)) {
    throw new OrphanRepairAuthError(
      'Unauthorized: valid operator token (--token or REPAIR_OPERATOR_TOKEN matching JOBS_ADMIN_TOKEN) is required for live repair mutations.'
    );
  }
}

export function isTransientRepairError(err: unknown): boolean {
  if (!err) return false;
  const code = typeof (err as any).code === 'string' ? (err as any).code : '';
  const msg = err instanceof Error ? err.message : String(err);
  return TRANSIENT_ERROR_PATTERN.test(`${code} ${msg}`);
}

export interface OrphanRepairCommandDeps {
  db: RepairDatabase;
  checkpointStore?: RepairCheckpointStore;
  env?: Record<string, string | undefined>;
  audit?: Pick<MemoryAuditStore, 'recordEvent'>;
  sleep?: (ms: number) => Promise<void>;
  signal?: AbortSignal;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Executes the resumable orphan-repair command with authorization, durable
 * checkpointing, bounded transient-error retries, and audit trail capture.
 */
export async function runOrphanRepairCommand(
  argv: string[],
  deps: OrphanRepairCommandDeps
): Promise<OrphanRepairCommandResult> {
  const env = deps.env ?? process.env;
  const args = parseOrphanRepairArgs(argv, env);
  const { correlationId } = normalizeCorrelationId(args.correlationId, 'cli');
  const audit = deps.audit ?? auditStore;
  const sleep = deps.sleep ?? defaultSleep;

  const checkpointStore =
    deps.checkpointStore ??
    (args.checkpointFile ? new FileRepairCheckpointStore(args.checkpointFile) : undefined);

  const service = new ResumableRepairService({
    db: deps.db,
    checkpointStore,
    defaultBatchSize: args.batchSize,
  });

  return runWithCorrelationContext({ correlationId, source: 'cli' }, async () => {
    const adminToken = env.JOBS_ADMIN_TOKEN;

    if (args.action === 'list') {
      const jobs = await service.listJobs({ status: args.statusFilter, limit: args.limit });
      return { exitCode: 0, action: 'list', correlationId, attempts: 1, jobs };
    }

    if (args.action === 'status') {
      const report = await service.getJob(args.jobId!);
      if (!report) {
        return {
          exitCode: 1,
          action: 'status',
          correlationId,
          attempts: 1,
          report: null,
          error: { code: 'REPAIR_JOB_NOT_FOUND', message: `Repair job not found: ${args.jobId}` },
        };
      }
      return { exitCode: 0, action: 'status', correlationId, attempts: 1, report };
    }

    if (args.action === 'cancel') {
      authorizeRepairCommand(args, adminToken);
      const report = await service.cancelRepairJob(
        args.jobId!,
        args.reason || `Cancelled via CLI by ${args.operatorId}`
      );
      audit.recordEvent({
        action: 'MAINTAINER_ACTION',
        actor: { type: 'maintainer', id: args.operatorId },
        scope: { entityType: 'system', entityId: report.jobId },
        reason: `Orphan repair CLI cancelled job (${report.status})`,
        metadata: { jobId: report.jobId, phase: report.currentPhase, cursor: report.cursor },
        correlationId,
      });
      return { exitCode: 0, action: 'cancel', correlationId, attempts: 1, report };
    }

    // Check existing checkpoint before resume so live checkpoints enforce auth even if --apply was omitted.
    if (args.action === 'resume') {
      const existing = await service.getJob(args.jobId!);
      if (!existing) {
        throw new RepairJobNotFoundError(args.jobId!);
      }
      authorizeRepairCommand(args, adminToken, !existing.dryRun);
    } else {
      authorizeRepairCommand(args, adminToken);
    }

    let attempts = 0;
    let activeJobId = args.jobId;
    let lastError: unknown;
    // Snapshot pre-existing failed job IDs so transient retry only resumes a checkpoint
    // created by THIS invocation, never an unrelated earlier failed run.
    const preExistingFailedIds =
      activeJobId === undefined
        ? new Set((await service.listJobs({ status: 'failed' })).map((cp) => cp.id))
        : null;

    while (attempts <= args.maxRetries) {
      attempts++;
      try {
        const report =
          activeJobId !== undefined
            ? await service.resumeRepairJob(activeJobId, {
                batchSize: args.batchSize,
                maxBatches: args.maxBatches,
                signal: deps.signal,
              })
            : await service.startRepairJob({
                dryRun: args.dryRun,
                batchSize: args.batchSize,
                maxBatches: args.maxBatches,
                phases: args.phases,
                signal: deps.signal,
              });

        audit.recordEvent({
          action: 'MAINTAINER_ACTION',
          actor: { type: 'maintainer', id: args.operatorId },
          scope: { entityType: 'system', entityId: report.jobId },
          reason: `Orphan repair CLI ${args.action} finished (${report.status}, dryRun=${report.dryRun})`,
          metadata: {
            jobId: report.jobId,
            status: report.status,
            dryRun: report.dryRun,
            attempts,
            counts: report.counts,
            currentPhase: report.currentPhase,
            cursor: report.cursor,
          },
          correlationId,
        });

        return { exitCode: 0, action: args.action, correlationId, attempts, report };
      } catch (err) {
        lastError = err;
        // Locate only a newly created failed checkpoint from THIS run so retries resume
        // from its exact last saved cursor without hijacking older failed jobs.
        if (!activeJobId && preExistingFailedIds) {
          const failedJobs = await service.listJobs({ status: 'failed' });
          const newlyCreated = failedJobs.find((cp) => !preExistingFailedIds.has(cp.id));
          if (newlyCreated) {
            activeJobId = newlyCreated.id;
          }
        }
        if (attempts <= args.maxRetries && isTransientRepairError(err)) {
          const backoffMs = args.retryDelayMs * 2 ** (attempts - 1);
          if (backoffMs > 0) await sleep(backoffMs);
          continue;
        }
        throw err;
      }
    }

    throw lastError instanceof Error ? lastError : new Error(String(lastError ?? 'Repair failed'));
  });
}

export { generateCorrelationId };

/**
 * Operator CLI for resumable record repair (#414).
 *
 * The repair service and its checkpoint store already run behind the admin HTTP
 * routes; this command is the operator-facing entry point for a terminal or a
 * scheduled job. Every subcommand speaks to the same service, so a job started
 * here can be resumed from the HTTP API (and vice versa) because both read the
 * same persistent checkpoint store.
 *
 *   npm run ops:repair -- start  [--dry-run] [--batch-size N] [--max-batches N]
 *                                [--phases detached_transactions,inconsistent_invoices]
 *   npm run ops:repair -- resume <jobId> [--batch-size N] [--max-batches N]
 *   npm run ops:repair -- status <jobId>
 *   npm run ops:repair -- list   [--status paused] [--limit N]
 *   npm run ops:repair -- cancel <jobId> [reason]
 *
 * Exit codes: 0 success, 1 the requested job does not exist, 2 usage error or
 * the command itself failed. Output is JSON on stdout; diagnostics go to stderr.
 */

import { pool } from '../config/database';
import {
  PostgresRepairCheckpointStore,
  REPAIR_PHASE_ORDER,
  ResumableRepairService,
  type RepairCheckpoint,
  type RepairExecutionReport,
  type RepairJobOptions,
  type RepairJobStatus,
  type RepairPhase,
} from './resumable-repair.service';

/** The subset of the repair service the CLI depends on (injected in tests). */
export interface RepairCliService {
  startRepairJob(options?: RepairJobOptions): Promise<RepairExecutionReport>;
  resumeRepairJob(jobId: string, options?: RepairJobOptions): Promise<RepairExecutionReport>;
  getJob(jobId: string): Promise<RepairExecutionReport | null>;
  listJobs(options?: { status?: RepairJobStatus; limit?: number }): Promise<RepairCheckpoint[]>;
  cancelRepairJob(jobId: string, reason?: string): Promise<RepairExecutionReport>;
}

export interface RepairCliDeps {
  service: RepairCliService;
  /** Creates the checkpoint table; omitted when the store is memory-backed. */
  initCheckpointStore?: () => Promise<void>;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
}

const JOB_STATUSES: readonly RepairJobStatus[] = [
  'pending',
  'running',
  'paused',
  'completed',
  'failed',
  'cancelled',
];

const USAGE = `Resumable record repair

Usage:
  ops:repair start  [--dry-run] [--batch-size N] [--max-batches N] [--phases a,b]
  ops:repair resume <jobId> [--batch-size N] [--max-batches N]
  ops:repair status <jobId>
  ops:repair list   [--status <status>] [--limit N]
  ops:repair cancel <jobId> [reason]

Statuses: ${JOB_STATUSES.join(', ')}
Phases:   ${REPAIR_PHASE_ORDER.join(', ')}`;

class CliUsageError extends Error {}

function positiveInt(flag: string, raw: string | undefined): number {
  const value = Number(raw);
  if (!raw || !Number.isSafeInteger(value) || value <= 0) {
    throw new CliUsageError(`${flag} requires a positive integer, got "${raw ?? ''}"`);
  }
  return value;
}

function phaseList(raw: string | undefined): RepairPhase[] {
  if (!raw) throw new CliUsageError('--phases requires at least one phase');
  const phases = raw.split(',').map((phase) => phase.trim()).filter(Boolean) as RepairPhase[];
  for (const phase of phases) {
    if (!REPAIR_PHASE_ORDER.includes(phase)) {
      throw new CliUsageError(
        `unknown repair phase "${phase}" (expected one of ${REPAIR_PHASE_ORDER.join(', ')})`
      );
    }
  }
  return [...new Set(phases)];
}

function jobStatus(raw: string | undefined): RepairJobStatus {
  if (!raw || !JOB_STATUSES.includes(raw as RepairJobStatus)) {
    throw new CliUsageError(
      `--status must be one of ${JOB_STATUSES.join(', ')}, got "${raw ?? ''}"`
    );
  }
  return raw as RepairJobStatus;
}

function jobId(raw: string | undefined): string {
  if (!raw || raw.startsWith('--')) throw new CliUsageError('a job id is required');
  return raw;
}

interface ParsedOptions {
  dryRun: boolean;
  batchSize?: number;
  maxBatches?: number;
  phases?: RepairPhase[];
  status?: RepairJobStatus;
  limit?: number;
}

function parseOptions(argv: string[]): ParsedOptions {
  const options: ParsedOptions = { dryRun: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--dry-run') options.dryRun = true;
    else if (arg === '--batch-size') options.batchSize = positiveInt(arg, argv[++i]);
    else if (arg === '--max-batches') options.maxBatches = positiveInt(arg, argv[++i]);
    else if (arg === '--phases') options.phases = phaseList(argv[++i]);
    else if (arg === '--status') options.status = jobStatus(argv[++i]);
    else if (arg === '--limit') options.limit = positiveInt(arg, argv[++i]);
    else if (arg === '--help' || arg === '-h') throw new CliUsageError(USAGE);
    else throw new CliUsageError(`unknown argument "${arg}"`);
  }
  return options;
}

function repairOptions(options: ParsedOptions): RepairJobOptions {
  return {
    dryRun: options.dryRun,
    batchSize: options.batchSize,
    maxBatches: options.maxBatches,
    phases: options.phases,
  };
}

/**
 * Runs one CLI invocation and returns its process exit code.
 *
 * Exported so the command can be tested without spawning a process or touching
 * a database: tests inject a fake service and capture stdout/stderr.
 */
export async function runRepairCli(
  argv: string[],
  deps: RepairCliDeps
): Promise<number> {
  const out = deps.stdout ?? ((line: string) => console.log(line));
  const err = deps.stderr ?? ((line: string) => console.error(line));
  const [command, ...rest] = argv;

  try {
    switch (command) {
      case 'start': {
        const options = parseOptions(rest);
        await deps.initCheckpointStore?.();
        const report = await deps.service.startRepairJob(repairOptions(options));
        out(JSON.stringify(report, null, 2));
        return 0;
      }
      case 'resume': {
        const id = jobId(rest[0]);
        const options = parseOptions(rest.slice(1));
        await deps.initCheckpointStore?.();
        const report = await deps.service.resumeRepairJob(id, repairOptions(options));
        out(JSON.stringify(report, null, 2));
        return 0;
      }
      case 'status': {
        const id = jobId(rest[0]);
        const report = await deps.service.getJob(id);
        if (!report) {
          err(`No repair job ${id}`);
          return 1;
        }
        out(JSON.stringify(report, null, 2));
        return 0;
      }
      case 'list': {
        const options = parseOptions(rest);
        const jobs = await deps.service.listJobs({
          status: options.status,
          limit: options.limit,
        });
        out(JSON.stringify(jobs, null, 2));
        return 0;
      }
      case 'cancel': {
        const id = jobId(rest[0]);
        const reason = rest.slice(1).join(' ').trim() || 'Cancelled by operator';
        const report = await deps.service.cancelRepairJob(id, reason);
        out(JSON.stringify(report, null, 2));
        return 0;
      }
      default:
        err(USAGE);
        return 2;
    }
  } catch (error) {
    if (error instanceof CliUsageError) {
      err(error.message);
      return 2;
    }
    err(`Repair command failed: ${error instanceof Error ? error.message : String(error)}`);
    return 2;
  }
}

async function defaultDeps(): Promise<RepairCliDeps> {
  const checkpointStore = new PostgresRepairCheckpointStore(pool);
  return {
    service: new ResumableRepairService({ db: pool, checkpointStore }),
    initCheckpointStore: () => checkpointStore.initTable(),
  };
}

if (require.main === module) {
  defaultDeps()
    .then((deps) => runRepairCli(process.argv.slice(2), deps))
    .then((code) => process.exit(code))
    .catch((error) => {
      console.error(`Repair command failed: ${(error as Error).message}`);
      process.exit(2);
    });
}

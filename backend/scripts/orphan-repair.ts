/**
 * Resumable Orphan-Repair CLI Command (#462).
 *
 * Usage:
 *   npm run repair:orphans -- --dry-run
 *   npm run repair:orphans -- --apply --token "$JOBS_ADMIN_TOKEN" --batch-size 100
 *   npm run repair:orphans -- --resume <jobId> --token "$JOBS_ADMIN_TOKEN"
 *   npm run repair:orphans -- --status <jobId>
 *   npm run repair:orphans -- --list --filter-status paused
 *   npm run repair:orphans -- --cancel <jobId> --token "$JOBS_ADMIN_TOKEN" --reason "maintenance window ended"
 */

import dotenv from 'dotenv';
import { pool } from '../src/config/database';
import {
  CorruptedCheckpointError,
  FileRepairCheckpointStore,
  OrphanRepairAuthError,
  OrphanRepairUsageError,
  parseOrphanRepairArgs,
  runOrphanRepairCommand,
} from '../src/ops/orphan-repair-command';
import { PostgresRepairCheckpointStore } from '../src/ops/resumable-repair.service';

dotenv.config();

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  let jsonOutput = argv.includes('--json');

  try {
    const parsed = parseOrphanRepairArgs(argv, process.env);
    jsonOutput = parsed.json;

    const checkpointStore = parsed.checkpointFile
      ? new FileRepairCheckpointStore(parsed.checkpointFile)
      : new PostgresRepairCheckpointStore(pool);

    if (checkpointStore instanceof PostgresRepairCheckpointStore) {
      await checkpointStore.initTable();
    }

    const result = await runOrphanRepairCommand(argv, {
      db: pool,
      checkpointStore,
      env: process.env,
    });

    if (jsonOutput) {
      console.log(JSON.stringify(result, null, 2));
    } else if (result.action === 'list') {
      const jobs = result.jobs ?? [];
      console.log(`Found ${jobs.length} repair job(s) [correlationId=${result.correlationId}]:`);
      for (const job of jobs) {
        console.log(
          `  - ${job.id} status=${job.status} phase=${job.phase} cursor=${job.cursor ?? 'null'} dryRun=${job.dryRun} repaired=${job.repairedCount}`
        );
      }
    } else if (result.report) {
      const r = result.report;
      console.log(
        `[${r.jobId}] status=${r.status} dryRun=${r.dryRun} phase=${r.currentPhase} cursor=${r.cursor ?? 'null'} attempts=${result.attempts} correlationId=${result.correlationId}`
      );
      console.log(
        `  scanned=${r.counts.scanned} repaired=${r.counts.repaired} skipped=${r.counts.skipped} failed=${r.counts.failed} durationMs=${r.durationMs}`
      );
    } else if (result.error) {
      console.error(`Error [${result.error.code}]: ${result.error.message}`);
    }

    return result.exitCode;
  } catch (err: unknown) {
    const exitCode =
      err instanceof OrphanRepairUsageError ||
      err instanceof OrphanRepairAuthError ||
      err instanceof CorruptedCheckpointError
        ? err.exitCode
        : 1;
    const code = (err as any)?.code ?? 'REPAIR_COMMAND_FAILED';
    const message = err instanceof Error ? err.message : String(err);

    if (jsonOutput) {
      console.error(JSON.stringify({ exitCode, error: { code, message } }, null, 2));
    } else {
      console.error(`Orphan repair failed [${code}]: ${message}`);
    }
    return exitCode;
  } finally {
    await pool.end().catch(() => undefined);
  }
}

main().then((code) => process.exit(code));

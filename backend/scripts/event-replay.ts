#!/usr/bin/env tsx
/**
 * Executable CLI for Versioned Event Replay Tooling (#590).
 *
 * Usage:
 *   npm run events:replay -- --input ./events.ndjson [--target-version 3] [--apply]
 *                            [--from-sequence 0] [--to-sequence 100] [--batch-size 500]
 *                            [--actor-id ops-cli] [--actor-role ADMIN]
 *                            [--allow-truncated] [--json]
 *
 * Exit codes:
 *   0 — dry_run or applied succeeded
 *   2 — replay refused (integrity / upcast failure)
 *   1 — invalid arguments, authorization error, or I/O error
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { AuditEvent } from '../src/audit/audit-service';
import {
  LATEST_EVENT_SCHEMA_VERSION,
  VersionedEventReplayTool,
  type VersionedReplayReport,
} from '../src/ops/versioned-event-replay';

export interface ReplayCliOptions {
  inputPath: string;
  targetVersion: number;
  dryRun: boolean;
  fromSequence?: number;
  toSequence?: number;
  batchSize?: number;
  actorId: string;
  actorRole: string;
  allowTruncated: boolean;
  json: boolean;
}

export function parseEventsInput(raw: string): AuditEvent[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith('[')) {
    const parsed = JSON.parse(trimmed);
    if (!Array.isArray(parsed)) throw new Error('JSON input must be an array of AuditEvent objects');
    return parsed as AuditEvent[];
  }
  return trimmed
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line, idx) => {
      try {
        return JSON.parse(line) as AuditEvent;
      } catch (err) {
        throw new Error(`Invalid NDJSON on line ${idx + 1}: ${err instanceof Error ? err.message : String(err)}`);
      }
    });
}

export function parseCliArgs(argv: readonly string[]): ReplayCliOptions {
  let inputPath = '';
  let targetVersion = LATEST_EVENT_SCHEMA_VERSION;
  let dryRun = true;
  let fromSequence: number | undefined;
  let toSequence: number | undefined;
  let batchSize: number | undefined;
  let actorId = process.env.REPLAY_ACTOR_ID || 'ops-cli';
  let actorRole = process.env.REPLAY_ACTOR_ROLE || 'ADMIN';
  let allowTruncated = false;
  let json = false;

  const takeValue = (i: number, flag: string): string => {
    const next = argv[i + 1];
    if (!next || next.startsWith('--')) throw new Error(`Missing value for ${flag}`);
    return next;
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    switch (arg) {
      case '--input':
        inputPath = takeValue(i, arg);
        i += 1;
        break;
      case '--target-version':
        targetVersion = Number(takeValue(i, arg));
        i += 1;
        break;
      case '--from-sequence':
        fromSequence = Number(takeValue(i, arg));
        i += 1;
        break;
      case '--to-sequence':
        toSequence = Number(takeValue(i, arg));
        i += 1;
        break;
      case '--batch-size':
        batchSize = Number(takeValue(i, arg));
        i += 1;
        break;
      case '--actor-id':
        actorId = takeValue(i, arg);
        i += 1;
        break;
      case '--actor-role':
        actorRole = takeValue(i, arg);
        i += 1;
        break;
      case '--apply':
        dryRun = false;
        break;
      case '--dry-run':
        dryRun = true;
        break;
      case '--allow-truncated':
        allowTruncated = true;
        break;
      case '--json':
        json = true;
        break;
      default:
        throw new Error(`Unknown argument "${arg}"`);
    }
  }

  if (!inputPath) {
    throw new Error('--input <path-to-json-or-ndjson> is required');
  }

  return {
    inputPath,
    targetVersion,
    dryRun,
    fromSequence,
    toSequence,
    batchSize,
    actorId,
    actorRole,
    allowTruncated,
    json,
  };
}

export async function runReplayCli(
  argv: readonly string[]
): Promise<{ exitCode: number; report?: VersionedReplayReport; error?: string }> {
  try {
    const opts = parseCliArgs(argv);
    const raw = readFileSync(resolve(opts.inputPath), 'utf8');
    const events = parseEventsInput(raw);
    const tool = new VersionedEventReplayTool({ events: () => events });

    const report = await tool.replay({
      actor: { id: opts.actorId, role: opts.actorRole },
      targetVersion: opts.targetVersion,
      dryRun: opts.dryRun,
      fromSequence: opts.fromSequence,
      toSequence: opts.toSequence,
      batchSize: opts.batchSize,
      allowTruncated: opts.allowTruncated,
    });

    const exitCode = report.outcome === 'refused' ? 2 : 0;
    return { exitCode, report };
  } catch (err) {
    return {
      exitCode: 1,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

const isMain = process.argv[1] && resolve(process.argv[1]).endsWith('event-replay.ts');
if (isMain) {
  const args = process.argv.slice(2);
  const wantJson = args.includes('--json');
  runReplayCli(args).then(({ exitCode, report, error }) => {
    if (error) {
      if (wantJson) {
        console.error(JSON.stringify({ success: false, error }));
      } else {
        console.error(`[events:replay] Error: ${error}`);
      }
      process.exit(exitCode);
    }
    if (wantJson) {
      console.log(JSON.stringify(report, null, 2));
    } else if (report) {
      console.log(
        `[events:replay] outcome=${report.outcome} targetVersion=v${report.targetVersion} ` +
          `events=${report.events.total} applied=${report.events.applied} rejected=${report.events.rejected} ` +
          `digest=${report.stateDigest.slice(0, 16)}...`
      );
      if (report.reasons.length > 0) {
        console.error(`[events:replay] reasons: ${report.reasons.join('; ')}`);
      }
    }
    process.exit(exitCode);
  });
}

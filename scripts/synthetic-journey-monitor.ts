#!/usr/bin/env tsx
/**
 * Synthetic Journey Monitor runner script (Issue #264).
 *
 * Exercises the end-to-end happy path:
 * Invoice creation -> Details inspection -> Payment verification -> Settlement transition -> Proof dispatch.
 *
 * Usage:
 *   npx tsx scripts/synthetic-journey-monitor.ts
 *   npx tsx scripts/synthetic-journey-monitor.ts --json
 *   npx tsx scripts/synthetic-journey-monitor.ts --check --retries 2
 *   npx tsx scripts/synthetic-journey-monitor.ts --rejection   # also probe the fraud-rejection journey (#605)
 */

import {
  SyntheticJourneyMonitor,
  formatSyntheticJourneyReport,
} from '../backend/src/ops/synthetic-journey-monitor';

async function main() {
  const isJson = process.argv.includes('--json');
  const isCheck = process.argv.includes('--check');
  // Additive: the default run is unchanged (happy-path journey only).
  const withRejection = process.argv.includes('--rejection');
  const retriesIndex = process.argv.indexOf('--retries');
  const retries = retriesIndex >= 0 ? Math.max(0, Number(process.argv[retriesIndex + 1] ?? 0) || 0) : 0;

  let report = await new SyntheticJourneyMonitor().runJourney();
  for (let attempt = 1; !report.success && attempt <= retries; attempt++) {
    report = await new SyntheticJourneyMonitor().runJourney();
  }

  // The fraud-rejection journey is deterministic (no transient dependency), so it is not retried.
  const rejection = withRejection ? await new SyntheticJourneyMonitor().runRejectionJourney() : null;

  if (isJson) {
    console.log(JSON.stringify(rejection ? { settlement: report, rejection } : report, null, 2));
  } else {
    console.log(formatSyntheticJourneyReport(report));
    if (rejection) {
      console.log('');
      console.log(formatSyntheticJourneyReport(rejection));
    }
  }

  if (isCheck && (!report.success || (rejection !== null && !rejection.success))) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('Synthetic journey monitor fatal error:', err);
  process.exit(1);
});

#!/usr/bin/env tsx
/**
 * CLI wrapper for policy diff preview.
 * Usage: npm run preview:policy-diff path/to/proposed.env
 */

import { readFileSync, existsSync } from 'fs';
import { previewPolicyChanges, formatPolicyDiff, parseEnvFileContent } from '../src/security/policy-diff';

function main() {
  const proposedEnvFile = process.argv[2];

  if (!proposedEnvFile) {
    console.error('Usage: npm run preview:policy-diff path/to/proposed.env');
    process.exit(1);
  }

  if (!existsSync(proposedEnvFile)) {
    console.error(`Error: File not found: ${proposedEnvFile}`);
    process.exit(1);
  }

  const proposedContent = readFileSync(proposedEnvFile, 'utf-8');
  const proposedEnv = parseEnvFileContent(proposedContent);
  const currentEnv = process.env;
  const diff = previewPolicyChanges(currentEnv, proposedEnv);

  console.log(formatPolicyDiff(diff));

  const hasHighImpact = diff.changes.some((c) => c.impact === 'high');
  process.exit(hasHighImpact ? 1 : 0);
}

main();

#!/usr/bin/env tsx
/**
 * CLI wrapper for rollback verification.
 * Usage: npm run verify:rollback [baseUrl]
 */

import { verifyRollback, createVerificationPool } from '../src/deployment/rollback-verification';

async function main() {
  const baseUrl = process.argv[2] || process.env.APP_BASE_URL || 'http://localhost:3001';
  console.log(`Verifying rollback at: ${baseUrl}\n`);

  const pool = createVerificationPool();

  try {
    const result = await verifyRollback(pool, baseUrl);
    await pool.end();
    process.exit(result.success ? 0 : 1);
  } catch (error: any) {
    console.error('\n❌ Rollback verification crashed:', error.message);
    console.error(error.stack);
    await pool.end();
    process.exit(2);
  }
}

main().catch((error) => {
  console.error('Fatal error:', error);
  process.exit(2);
});

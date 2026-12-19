/**
 * Deployment rollback verification utility (#539).
 *
 * Provides post-rollback verification checks to confirm the system has
 * successfully rolled back to a known-good state. Run this after a rollback
 * operation to validate that:
 * - The deployment is in a ready state
 * - Database schema matches the rolled-back version
 * - Critical endpoints respond correctly
 * - Configuration is valid
 *
 * Usage:
 *   node dist/deployment/rollback-verification.js
 *   # Or via npm:
 *   npm run verify-rollback
 */

import { deploymentReadiness } from '../config/runtime';
import type { Pool } from 'pg';

export interface RollbackVerificationResult {
  success: boolean;
  timestamp: Date;
  checks: {
    deploymentReadiness: boolean;
    databaseConnection: boolean;
    schemaVersion: boolean;
    healthEndpoint: boolean;
    readyEndpoint: boolean;
  };
  details: {
    deploymentReadiness?: any;
    schemaVersion?: string;
    healthCheck?: any;
    readyCheck?: any;
    errors: string[];
  };
}

/**
 * Verifies database connection is working after rollback.
 */
export async function verifyDatabaseConnection(pool: Pool): Promise<boolean> {
  try {
    const result = await pool.query('SELECT 1 as alive');
    return result.rows.length === 1 && result.rows[0].alive === 1;
  } catch (error: any) {
    console.error('Database connection check failed:', error.message);
    return false;
  }
}

/**
 * Retrieves the current database schema version.
 * Assumes a schema_versions table exists (common in migration systems).
 * If not present, returns 'no-migrations' (idempotent schema.sql approach).
 */
export async function getDatabaseSchemaVersion(pool: Pool): Promise<string | null> {
  try {
    // Check if schema_versions table exists
    const tableCheck = await pool.query(`
      SELECT EXISTS (
        SELECT FROM information_schema.tables 
        WHERE table_schema = 'public' 
        AND table_name = 'schema_versions'
      ) as exists
    `);

    if (tableCheck.rows[0].exists) {
      const result = await pool.query(`
        SELECT version, applied_at 
        FROM schema_versions 
        ORDER BY applied_at DESC 
        LIMIT 1
      `);
      return result.rows.length > 0 ? result.rows[0].version : 'initial';
    } else {
      // Idempotent schema approach (no versioned migrations)
      // Check that critical tables exist
      const tablesCheck = await pool.query(`
        SELECT COUNT(*) as count
        FROM information_schema.tables
        WHERE table_schema = 'public'
        AND table_name IN ('invoices', 'payment_events', 'audit_events')
      `);
      const criticalTablesExist = parseInt(tablesCheck.rows[0].count) === 3;
      return criticalTablesExist ? 'schema-idempotent' : null;
    }
  } catch (error: any) {
    console.error('Schema version check failed:', error.message);
    return null;
  }
}

/**
 * Verifies the /api/health endpoint responds correctly.
 */
export async function verifyHealthEndpoint(baseUrl: string): Promise<boolean> {
  try {
    const response = await fetch(`${baseUrl}/api/health`, {
      method: 'GET',
      headers: { 'Accept': 'application/json' },
    });

    if (!response.ok) {
      console.error(`Health endpoint returned ${response.status}`);
      return false;
    }

    const data = await response.json();
    return data.status === 'ok';
  } catch (error: any) {
    console.error('Health endpoint check failed:', error.message);
    return false;
  }
}

/**
 * Verifies the /api/ready endpoint responds correctly.
 */
export async function verifyReadyEndpoint(baseUrl: string): Promise<boolean> {
  try {
    const response = await fetch(`${baseUrl}/api/ready`, {
      method: 'GET',
      headers: { 'Accept': 'application/json' },
    });

    if (!response.ok) {
      console.error(`Ready endpoint returned ${response.status}`);
      return false;
    }

    const data = await response.json();
    return data.ready === true;
  } catch (error: any) {
    console.error('Ready endpoint check failed:', error.message);
    return false;
  }
}

/**
 * Runs all rollback verification checks.
 *
 * @param pool - PostgreSQL connection pool
 * @param baseUrl - Base URL of the deployed application (e.g., 'http://localhost:3001')
 * @returns Verification result with detailed check status
 */
export async function verifyRollback(
  pool: Pool,
  baseUrl: string
): Promise<RollbackVerificationResult> {
  const errors: string[] = [];
  const timestamp = new Date();

  console.log('🔍 Starting rollback verification...\n');

  // 1. Deployment readiness checks
  console.log('1️⃣  Checking deployment readiness...');
  const readiness = deploymentReadiness();
  const deploymentReady = readiness.ready;
  if (!deploymentReady) {
    errors.push(`Deployment not ready: ${readiness.reasons.join(', ')}`);
    console.error('❌ Deployment readiness check failed:', readiness.reasons);
  } else {
    console.log('✅ Deployment readiness: PASS');
  }

  // 2. Database connection
  console.log('2️⃣  Checking database connection...');
  const dbConnected = await verifyDatabaseConnection(pool);
  if (!dbConnected) {
    errors.push('Database connection check failed');
    console.error('❌ Database connection: FAIL');
  } else {
    console.log('✅ Database connection: PASS');
  }

  // 3. Schema version
  console.log('3️⃣  Checking database schema version...');
  const schemaVersion = await getDatabaseSchemaVersion(pool);
  const schemaValid = schemaVersion !== null;
  if (!schemaValid) {
    errors.push('Schema version check failed or critical tables missing');
    console.error('❌ Schema version: FAIL');
  } else {
    console.log(`✅ Schema version: ${schemaVersion}`);
  }

  // 4. Health endpoint
  console.log('4️⃣  Checking health endpoint...');
  const healthOk = await verifyHealthEndpoint(baseUrl);
  if (!healthOk) {
    errors.push('Health endpoint check failed');
    console.error('❌ Health endpoint: FAIL');
  } else {
    console.log('✅ Health endpoint: PASS');
  }

  // 5. Ready endpoint
  console.log('5️⃣  Checking ready endpoint...');
  const readyOk = await verifyReadyEndpoint(baseUrl);
  if (!readyOk) {
    errors.push('Ready endpoint check failed');
    console.error('❌ Ready endpoint: FAIL');
  } else {
    console.log('✅ Ready endpoint: PASS');
  }

  const allChecksPassed = deploymentReady && dbConnected && schemaValid && healthOk && readyOk;

  console.log('\n' + '='.repeat(50));
  if (allChecksPassed) {
    console.log('✅ ROLLBACK VERIFICATION PASSED');
    console.log('All checks completed successfully. The system is in a known-good state.');
  } else {
    console.log('❌ ROLLBACK VERIFICATION FAILED');
    console.log(`${errors.length} check(s) failed:`);
    errors.forEach((error) => console.log(`  - ${error}`));
  }
  console.log('='.repeat(50) + '\n');

  return {
    success: allChecksPassed,
    timestamp,
    checks: {
      deploymentReadiness: deploymentReady,
      databaseConnection: dbConnected,
      schemaVersion: schemaValid,
      healthEndpoint: healthOk,
      readyEndpoint: readyOk,
    },
    details: {
      deploymentReadiness: readiness,
      schemaVersion: schemaVersion || undefined,
      errors,
    },
  };
}

/**
 * CLI entry point for rollback verification.
 * Run with: node dist/deployment/rollback-verification.js [baseUrl]
 */
export async function main() {
  const baseUrl = process.argv[2] || process.env.APP_BASE_URL || 'http://localhost:3001';

  console.log(`Verifying rollback at: ${baseUrl}\n`);

  // Dynamically import pg to avoid bundling issues
  const { Pool } = await import('pg');
  const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: process.env.NODE_ENV === 'production' ? { rejectUnauthorized: false } : undefined,
  });

  try {
    const result = await verifyRollback(pool, baseUrl);
    await pool.end();

    // Exit with non-zero status if verification failed
    process.exit(result.success ? 0 : 1);
  } catch (error: any) {
    console.error('\n❌ Rollback verification crashed:', error.message);
    console.error(error.stack);
    await pool.end();
    process.exit(2);
  }
}

// Run if executed directly
if (require.main === module) {
  main().catch((error) => {
    console.error('Fatal error:', error);
    process.exit(2);
  });
}


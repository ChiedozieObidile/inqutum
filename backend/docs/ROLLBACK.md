# Deployment Rollback Verification

## Overview

Post-rollback verification ensures that after rolling back a deployment, the system is in a known-good state and all critical functionality is working correctly.

## When to Use

Run rollback verification immediately after:
- Rolling back to a previous version due to production issues
- Reverting database migrations
- Restoring from a backup
- Any deployment operation that moves backward in version history

## Running Rollback Verification

### Basic Usage

```bash
npm run verify:rollback
```

This will verify the deployment at `http://localhost:3001` (default for local development).

### Production Usage

Specify the production URL:

```bash
APP_BASE_URL=https://api.quittance.example.com npm run verify:rollback
```

Or pass it as an argument:

```bash
npm run verify:rollback https://api.quittance.example.com
```

## What Gets Verified

The verification script performs the following checks:

### 1. Deployment Readiness
- ✅ Frontend origins configured (`FRONTEND_URL` or `FRONTEND_URLS`)
- ✅ Simulation disabled in production (`ALLOW_SIMULATE` is not `true`)
- ✅ Stellar network configured correctly (`TESTNET` or `PUBLIC`)
- ✅ Horizon URL uses HTTPS

### 2. Database Connection
- ✅ PostgreSQL connection is working
- ✅ Can execute basic queries

### 3. Schema Version
- ✅ Database schema is valid
- ✅ Critical tables exist (`invoices`, `payment_events`, `audit_events`)
- ✅ Schema version matches expected state (if using versioned migrations)

### 4. Health Endpoint
- ✅ `/api/health` responds with HTTP 200
- ✅ Returns `{"status": "ok"}`

### 5. Ready Endpoint
- ✅ `/api/ready` responds with HTTP 200
- ✅ Returns `{"ready": true}`

## Exit Codes

- **0**: All checks passed - rollback verification successful
- **1**: One or more checks failed - manual investigation required
- **2**: Verification script crashed - critical error

## Example Output

### Successful Verification

```
Verifying rollback at: https://api.quittance.example.com

🔍 Starting rollback verification...

1️⃣  Checking deployment readiness...
✅ Deployment readiness: PASS

2️⃣  Checking database connection...
✅ Database connection: PASS

3️⃣  Checking database schema version...
✅ Schema version: schema-idempotent

4️⃣  Checking health endpoint...
✅ Health endpoint: PASS

5️⃣  Checking ready endpoint...
✅ Ready endpoint: PASS

==================================================
✅ ROLLBACK VERIFICATION PASSED
All checks completed successfully. The system is in a known-good state.
==================================================
```

### Failed Verification

```
Verifying rollback at: https://api.quittance.example.com

🔍 Starting rollback verification...

1️⃣  Checking deployment readiness...
✅ Deployment readiness: PASS

2️⃣  Checking database connection...
❌ Database connection: FAIL

3️⃣  Checking database schema version...
❌ Schema version: FAIL

4️⃣  Checking health endpoint...
❌ Health endpoint: FAIL

5️⃣  Checking ready endpoint...
❌ Ready endpoint: FAIL

==================================================
❌ ROLLBACK VERIFICATION FAILED
4 check(s) failed:
  - Database connection check failed
  - Schema version check failed or critical tables missing
  - Health endpoint check failed
  - Ready endpoint check failed
==================================================
```

## Integration with CI/CD

### GitHub Actions Example

```yaml
- name: Rollback deployment
  if: failure()
  run: |
    # Perform rollback operation
    ./scripts/rollback.sh

- name: Verify rollback
  run: |
    npm run verify:rollback
  env:
    DATABASE_URL: ${{ secrets.DATABASE_URL }}
    APP_BASE_URL: ${{ secrets.APP_BASE_URL }}
```

### Kubernetes Post-Rollback Hook

```yaml
apiVersion: batch/v1
kind: Job
metadata:
  name: rollback-verification
  annotations:
    "helm.sh/hook": post-rollback
    "helm.sh/hook-delete-policy": hook-succeeded
spec:
  template:
    spec:
      containers:
      - name: verify
        image: quittance-backend:previous
        command: ["npm", "run", "verify:rollback"]
        env:
        - name: DATABASE_URL
          valueFrom:
            secretKeyRef:
              name: database-credentials
              key: url
        - name: APP_BASE_URL
          value: "https://api.quittance.example.com"
      restartPolicy: Never
```

## Troubleshooting

### Database Connection Failed

**Symptoms**: Check #2 fails

**Possible Causes**:
- Database credentials changed during rollback
- Database server is down
- Network connectivity issues
- Wrong `DATABASE_URL` environment variable

**Resolution**:
1. Verify `DATABASE_URL` is correct for the rolled-back version
2. Check database server status
3. Test connection manually: `psql $DATABASE_URL -c "SELECT 1"`

### Schema Version Mismatch

**Symptoms**: Check #3 fails

**Possible Causes**:
- Database migrations not rolled back
- Rolled back too many migrations
- Critical tables are missing

**Resolution**:
1. Check current schema version: `psql $DATABASE_URL -c "SELECT version FROM schema_versions ORDER BY applied_at DESC LIMIT 1"`
2. Verify critical tables exist: `psql $DATABASE_URL -c "\dt"`
3. Re-run migrations if needed: `npm run db:migrate`

### Health/Ready Endpoints Failing

**Symptoms**: Checks #4 or #5 fail

**Possible Causes**:
- Application server not started
- Wrong base URL
- Application crashed on startup
- Port binding issues

**Resolution**:
1. Check application logs: `tail -f logs/application.log`
2. Verify server is running: `curl http://localhost:3001/api/health`
3. Check process status: `ps aux | grep node`
4. Restart application if needed: `npm run start:pg`

## Programmatic Usage

You can also use the verification function in your own scripts:

```typescript
import { verifyRollback } from './deployment/rollback-verification';
import { Pool } from 'pg';

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const baseUrl = 'https://api.quittance.example.com';

const result = await verifyRollback(pool, baseUrl);

if (result.success) {
  console.log('Rollback verified successfully!');
} else {
  console.error('Rollback verification failed:', result.details.errors);
  process.exit(1);
}

await pool.end();
```

## Best Practices

1. **Always run verification after rollback**: Make it part of your standard rollback procedure
2. **Automate in CI/CD**: Hook verification into your deployment pipeline
3. **Monitor verification results**: Log results to your monitoring system
4. **Document rollback procedures**: Include verification as a required step
5. **Test rollback regularly**: Practice rollback procedures in staging environments

## Related Documentation

- [Deployment Guide](./DEPLOYMENT.md)
- [Database Migrations](./MIGRATIONS.md)
- [Health Checks](./HEALTH_CHECKS.md)
- [Operations Runbook](./OPERATIONS.md)


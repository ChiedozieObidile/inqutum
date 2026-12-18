/**
 * Privacy redaction tests for logs and exports (#521).
 *
 * Covers normal, failure, retry, and authorization paths for:
 *   - Core redaction engine (Stellar secret keys, Bearer tokens, PEM keys,
 *     database URLs, key-value credential pairs)
 *   - Object sanitisation (deep nested objects, arrays, sensitive key names)
 *   - Log-level redaction via measureOperation / MetricsRegistry
 *   - Export-level redaction (CSV and JSON outputs strip PII and credentials)
 *   - Error response redaction (buildUserSafeErrorResponse, sendFailure)
 *   - Edge cases: null/undefined inputs, non-string values, multiline errors
 *
 * None of these tests depend on external services; all network/DB calls are
 * mocked or stubbed so the suite runs in full isolation.
 */

import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import {
  redactSensitiveText,
  sanitizeObject,
  redactErrorMessage,
  SENSITIVE_KEY_SUBSTRINGS,
  SECRET_KEY_PATTERN,
  BEARER_TOKEN_PATTERN,
  PRIVATE_KEY_BLOCK_PATTERN,
  URL_CREDENTIAL_PATTERN,
  KEY_VALUE_SECRET_PATTERN,
} from '../src/security/redaction';

import {
  metrics,
  measureOperation,
  sanitizeForLogging,
} from '../src/observability/telemetry';

import {
  ExportService,
  EXPORT_FIELDS,
  toExportRecord,
  csvCell,
  ExportCancelledError,
} from '../src/exports/export-service';

import {
  buildUserSafeErrorResponse,
  AppError,
} from '../src/errors/error-taxonomy';

import { MemoryInvoiceStorage } from '../src/storage/memory-invoice-storage';
import memoryStorage from '../src/storage/memory-storage';

// ─── Test constants ────────────────────────────────────────────────────────────

const SELLER = 'G' + 'A'.repeat(55);
const SECRET = 'S' + 'K'.repeat(55);
const BEARER = 'Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.supersecrettoken123';
const DB_URL = 'postgres://user:hunter2@db.internal:5432/appdb';
const PEM_KEY = '-----BEGIN RSA PRIVATE KEY-----\nMIIEo...base64...\n-----END RSA PRIVATE KEY-----';
const TX_HASH = 'a'.repeat(64); // valid tx hash must NOT be redacted

// ─── 1. Core redaction engine ─────────────────────────────────────────────────

describe('Privacy redaction — core engine (#521)', () => {
  it('normal path: Stellar secret keys are redacted; public keys and tx hashes are preserved', () => {
    const input = `public=${SELLER} secret=${SECRET} tx=${TX_HASH}`;
    const out = redactSensitiveText(input);

    assert.ok(!out.includes(SECRET), 'Secret key must be redacted');
    assert.ok(out.includes('S[REDACTED_SECRET_KEY]'), 'Must use canonical placeholder');
    assert.ok(out.includes(SELLER), 'Public key must pass through');
    assert.ok(out.includes(TX_HASH), 'Tx hash must pass through');
  });

  it('normal path: multiple distinct secrets in one string are all redacted', () => {
    const s2 = 'S' + 'B'.repeat(55);
    const out = redactSensitiveText(`${SECRET} and ${s2}`);
    assert.ok(!out.includes(SECRET));
    assert.ok(!out.includes(s2));
    assert.equal((out.match(/S\[REDACTED_SECRET_KEY\]/g) ?? []).length, 2);
  });

  it('normal path: Bearer tokens are redacted', () => {
    const out = redactSensitiveText(`Authorization: ${BEARER}`);
    assert.ok(!out.includes('supersecrettoken123'));
    assert.ok(out.includes('Bearer [REDACTED_TOKEN]'));
  });

  it('normal path: PEM private key blocks are redacted', () => {
    const out = redactSensitiveText(`Key material: ${PEM_KEY}`);
    assert.ok(!out.includes('MIIEo'), 'PEM content must not appear');
    assert.ok(out.includes('[REDACTED_PRIVATE_KEY]'));
  });

  it('normal path: database URLs with embedded passwords are redacted', () => {
    const out = redactSensitiveText(`Connection error: ${DB_URL}`);
    assert.ok(!out.includes('hunter2'));
    assert.ok(out.includes('postgres://user:[REDACTED]@db.internal'));
  });

  it('normal path: key=value and key: value credential pairs are redacted', () => {
    const cases = [
      ['password=mysecret123', 'password=[REDACTED]'],
      ['apiKey: sk_live_abc123', 'apiKey: [REDACTED]'],
      ['secret=topsecret', 'secret=[REDACTED]'],
      ['auth_token=tok_xyz', 'auth_token=[REDACTED]'],
    ];
    for (const [input, expected] of cases) {
      const out = redactSensitiveText(input);
      assert.ok(out.includes(expected), `Expected "${expected}" for input "${input}"`);
    }
  });

  it('failure path: non-string input returns empty string without throwing', () => {
    assert.equal(redactSensitiveText(null as any), '');
    assert.equal(redactSensitiveText(undefined as any), '');
    assert.equal(redactSensitiveText(42 as any), '');
  });

  it('failure path: empty string returns empty string', () => {
    assert.equal(redactSensitiveText(''), '');
  });

  it('retry path: calling redactSensitiveText on already-redacted output is idempotent', () => {
    const once = redactSensitiveText(`secret=${SECRET} ${BEARER}`);
    const twice = redactSensitiveText(once);
    assert.equal(once, twice, 'Second pass must not alter already-redacted output');
  });

  it('authorization path: pattern anchoring prevents partial secret leakage', () => {
    // A key shorter than 55 chars after S must NOT be redacted (not a Stellar secret)
    const shortKey = 'S' + 'K'.repeat(10);
    const out = redactSensitiveText(shortKey);
    // Pattern requires exactly 55 uppercase alphanumeric chars after S
    assert.ok(out.includes(shortKey), 'Short S-prefixed strings must not be redacted');
  });
});

// ─── 2. Object sanitisation ───────────────────────────────────────────────────

describe('Privacy redaction — object sanitisation (#521)', () => {
  it('normal path: objects with sensitive key names are fully redacted at any depth', () => {
    const obj = {
      invoiceId: 'inv-1',
      sellerPublicKey: SELLER,
      secret: SECRET,
      nested: {
        password: 'hunter2',
        api_key: 'sk_live',
        safeField: 'visible',
        items: [
          { token: 'tok_1', amount: 100 },
          { credential: 'cred_2', memo: 'INV-1' },
        ],
      },
    };

    const out = sanitizeObject(obj);
    assert.equal(out.invoiceId, 'inv-1');
    assert.equal(out.sellerPublicKey, SELLER);
    assert.equal(out.secret, '[REDACTED]');
    assert.equal(out.nested.password, '[REDACTED]');
    assert.equal(out.nested.api_key, '[REDACTED]');
    assert.equal(out.nested.safeField, 'visible');
    assert.equal(out.nested.items[0].token, '[REDACTED]');
    assert.equal(out.nested.items[0].amount, 100);
    assert.equal(out.nested.items[1].credential, '[REDACTED]');
    assert.equal(out.nested.items[1].memo, 'INV-1');
  });

  it('normal path: arrays of strings have text redaction applied to each element', () => {
    const out = sanitizeObject([`secret=${SECRET}`, 'safe value', BEARER]);
    assert.ok(!out[0].includes(SECRET));
    assert.equal(out[1], 'safe value');
    assert.ok(!out[2].includes('supersecrettoken123'));
  });

  it('normal path: null, undefined, number, boolean primitives pass through unchanged', () => {
    assert.equal(sanitizeObject(null), null);
    assert.equal(sanitizeObject(undefined), undefined);
    assert.equal(sanitizeObject(42), 42);
    assert.equal(sanitizeObject(true), true);
  });

  it('normal path: Date objects pass through unchanged', () => {
    const d = new Date('2024-01-01T00:00:00.000Z');
    assert.equal(sanitizeObject(d), d);
  });

  it('failure path: sensitive key names are case-insensitively matched', () => {
    const obj = {
      PASSWORD: 'secret1',
      Secret: 'secret2',
      APIKEY: 'secret3',
      PrivateKey: 'secret4',
      Authorization: 'Bearer tok',
    };
    const out = sanitizeObject(obj);
    for (const val of Object.values(out)) {
      assert.equal(val, '[REDACTED]', 'All sensitive keys must be redacted');
    }
  });

  it('SENSITIVE_KEY_SUBSTRINGS list is non-empty and contains expected entries', () => {
    assert.ok(SENSITIVE_KEY_SUBSTRINGS.length > 0);
    assert.ok((SENSITIVE_KEY_SUBSTRINGS as readonly string[]).includes('password'));
    assert.ok((SENSITIVE_KEY_SUBSTRINGS as readonly string[]).includes('token'));
    assert.ok((SENSITIVE_KEY_SUBSTRINGS as readonly string[]).includes('secret'));
    assert.ok((SENSITIVE_KEY_SUBSTRINGS as readonly string[]).includes('private_key'));
  });
});

// ─── 3. redactErrorMessage ────────────────────────────────────────────────────

describe('Privacy redaction — redactErrorMessage (#521)', () => {
  it('normal path: strips stack trace lines and redacts credentials in first line', () => {
    const msg = `DB error at ${DB_URL}\n    at QueryRunner.execute (/app/src/db.ts:42:10)\n    at next`;
    const out = redactErrorMessage(msg);
    assert.ok(!out.includes('hunter2'));
    assert.ok(!out.includes('/app/src/db.ts'));
    assert.ok(!out.includes('\n'));
  });

  it('failure path: non-string returns empty string', () => {
    assert.equal(redactErrorMessage(null), '');
    assert.equal(redactErrorMessage(undefined), '');
    assert.equal(redactErrorMessage(42), '');
  });

  it('failure path: empty string returns empty string', () => {
    assert.equal(redactErrorMessage(''), '');
  });
});

// ─── 4. Log-level redaction ───────────────────────────────────────────────────

describe('Privacy redaction — structured logs (#521)', () => {
  beforeEach(() => {
    metrics.clear();
    memoryStorage.clear();
  });

  it('normal path: structured log entries sanitize metadata before storage', async () => {
    const corrId = 'priv-log-normal-1';
    await measureOperation(
      'invoice.create',
      'seller',
      corrId,
      async () => ({ id: 'inv-1' }),
      { sellerPublicKey: SELLER, secretKey: SECRET, dbUrl: DB_URL, memo: 'INV-001' }
    );

    const logs = metrics.getRecentLogs(5);
    const entry = logs.find((l) => l.correlation_id === corrId);
    assert.ok(entry, 'Log entry must be recorded');
    assert.equal(entry.result, 'success');
    assert.equal(entry.metadata?.sellerPublicKey, SELLER);
    assert.equal(entry.metadata?.memo, 'INV-001');
    assert.equal(entry.metadata?.secretKey, '[REDACTED]');
    assert.ok(!entry.metadata?.dbUrl?.includes('hunter2'));
  });

  it('failure path: errors with secrets in the message are redacted in log metadata', async () => {
    const corrId = 'priv-log-failure-1';
    await assert.rejects(async () => {
      await measureOperation(
        'payment.verify',
        'payer',
        corrId,
        async () => {
          throw new Error(`Horizon auth failed secret=${SECRET} at ${DB_URL}`);
        },
        { token: BEARER }
      );
    });

    const logs = metrics.getRecentLogs(5);
    const entry = logs.find((l) => l.correlation_id === corrId);
    assert.ok(entry, 'Failure log entry must be recorded');
    assert.equal(entry.result, 'failure');
    assert.equal(entry.metadata?.token, '[REDACTED]');
    assert.ok(!entry.metadata?.error?.includes(SECRET));
    assert.ok(!entry.metadata?.error?.includes('hunter2'));
  });

  it('retry path: multiple failure log entries do not accumulate unredacted error strings', async () => {
    for (let i = 1; i <= 3; i++) {
      const corrId = `priv-log-retry-${i}`;
      try {
        await measureOperation(
          'horizon.call',
          'system',
          corrId,
          async () => { throw new Error(`Timeout attempt ${i} key=${SECRET}`); },
          { attempt: i, secretSeed: SECRET }
        );
      } catch {
        // expected
      }
    }

    const recent = metrics.getRecentLogs(10);
    const retries = recent.filter((l) => l.correlation_id.startsWith('priv-log-retry-'));
    assert.equal(retries.length, 3);
    for (const entry of retries) {
      assert.equal(entry.result, 'failure');
      assert.equal(entry.metadata?.secretSeed, '[REDACTED]');
      assert.ok(!entry.metadata?.error?.includes(SECRET));
    }
  });

  it('authorization path: logs of auth-denial events redact caller tokens', () => {
    const corrId = 'priv-log-auth-1';
    metrics.recordOperation({
      operation: 'invoice.cancel',
      actor_type: 'seller',
      result: 'failure',
      latency_ms: 5,
      correlation_id: corrId,
      error_code: 'UNAUTHORIZED_SELLER',
      metadata: {
        callerPublicKey: SELLER,
        authToken: BEARER,
        privateKey: PEM_KEY,
      },
    });

    const logs = metrics.getRecentLogs(5);
    const entry = logs.find((l) => l.correlation_id === corrId);
    assert.ok(entry);
    assert.equal(entry.error_code, 'UNAUTHORIZED_SELLER');
    assert.equal(entry.metadata?.callerPublicKey, SELLER);
    assert.equal(entry.metadata?.authToken, '[REDACTED]');
    assert.equal(entry.metadata?.privateKey, '[REDACTED]');
  });

  it('sanitizeForLogging handles top-level strings with secrets', () => {
    const out = sanitizeForLogging(`key=${SECRET}`);
    assert.ok(typeof out === 'string');
    assert.ok(!out.includes(SECRET));
  });
});

// ─── 5. Export-level redaction ────────────────────────────────────────────────

describe('Privacy redaction — exports (#521)', () => {
  let storage: MemoryInvoiceStorage;

  beforeEach(() => {
    memoryStorage.clear();
    storage = new MemoryInvoiceStorage();
  });

  it('normal path: JSON export emits only EXPORT_FIELDS and redacts secrets in free-text fields', async () => {
    await storage.createInvoice({
      amount: 100,
      assetCode: 'XLM',
      sellerPublicKey: SELLER,
      description: `Consulting fee secret=${SECRET} ${BEARER}`,
      memo: `INV-001 apiKey: sk_live_x`,
      sellerName: 'Hidden Seller',
      sellerEmail: 'hidden@example.com',
      customerName: 'Hidden Customer',
      customerEmail: 'hidden-customer@example.com',
    } as any);

    const service = new ExportService(storage);
    const artifact = await service.create(SELLER, { format: 'json' });
    const doc = JSON.parse(artifact.body);
    const [record] = doc.records;

    // Only allow-listed fields appear
    for (const key of Object.keys(record)) {
      assert.ok((EXPORT_FIELDS as readonly string[]).includes(key), `Unexpected export field: ${key}`);
    }

    // Personal fields must not appear in the output at all
    assert.equal((record as any).sellerName, undefined);
    assert.equal((record as any).sellerEmail, undefined);
    assert.equal((record as any).customerName, undefined);
    assert.equal((record as any).customerEmail, undefined);

    // Free-text fields must have secrets redacted
    assert.ok(!record.description.includes(SECRET), 'Stellar secret must be redacted in description');
    assert.ok(!record.description.includes('supersecrettoken123'), 'Bearer token must be redacted in description');
    assert.ok(!record.memo.includes('sk_live_x'), 'API key must be redacted in memo');
    assert.ok(record.description.includes('S[REDACTED_SECRET_KEY]'));
  });

  it('normal path: CSV export strips PII columns and redacts free-text', async () => {
    await storage.createInvoice({
      amount: 50,
      assetCode: 'USDC',
      sellerPublicKey: SELLER,
      description: `payment for password=secret123`,
      memo: 'INV-CSV-001',
    } as any);

    const service = new ExportService(storage);
    const artifact = await service.create(SELLER, { format: 'csv' });
    assert.equal(artifact.contentType, 'text/csv; charset=utf-8');
    assert.ok(!artifact.body.includes('secret123'));
    assert.ok(!artifact.body.includes('hidden@'));
    assert.ok(!artifact.body.includes('customerName'));
  });

  it('failure path: cancellation mid-export leaves no partial artifact', async () => {
    for (let i = 0; i < 3; i++) {
      await storage.createInvoice({ amount: i + 1, assetCode: 'XLM', sellerPublicKey: SELLER, expiresInDays: 7 } as any);
    }

    const controller = new AbortController();
    controller.abort();
    const service = new ExportService(storage);

    await assert.rejects(
      service.create(SELLER, { format: 'json' }, SELLER, controller.signal),
      ExportCancelledError
    );
    assert.equal(service.size(), 0, 'No partial artifact should persist after cancellation');
  });

  it('retry path: retrying a cancelled export succeeds and produces a full artifact', async () => {
    for (let i = 0; i < 2; i++) {
      await storage.createInvoice({ amount: i + 10, assetCode: 'XLM', sellerPublicKey: SELLER, expiresInDays: 7 } as any);
    }

    const service = new ExportService(storage);
    const ctrl = new AbortController();
    ctrl.abort();

    await assert.rejects(service.create(SELLER, { format: 'json' }, SELLER, ctrl.signal), ExportCancelledError);

    // Retry should succeed
    const artifact = await service.create(SELLER, { format: 'json' });
    const doc = JSON.parse(artifact.body);
    assert.equal(doc.recordCount, 2);
    assert.equal(service.size(), 1);
  });

  it('authorization path: cross-seller export is denied before any storage read', async () => {
    const SELLER_B = 'G' + 'B'.repeat(55);
    const service = new ExportService(storage);

    const { ExportForbiddenError } = await import('../src/exports/export-service');
    await assert.rejects(
      service.create(SELLER, { format: 'json' }, SELLER_B),
      ExportForbiddenError
    );
  });

  it('toExportRecord includes only EXPORT_FIELDS and redacts sensitive free-text', () => {
    const invoice = {
      id: 'inv-test',
      sellerPublicKey: SELLER,
      amount: 100,
      assetCode: 'XLM',
      assetIssuer: undefined,
      memo: `INV secret=${SECRET}`,
      status: 'PENDING',
      description: `work done apiKey: leaked123`,
      createdAt: new Date('2024-01-01'),
      expiresAt: new Date('2024-01-08'),
      paidAt: undefined,
      paymentTxHash: undefined,
      sellerName: 'ShouldNotAppear',
      customerEmail: 'leak@example.com',
    } as any;

    const record = toExportRecord(invoice);

    for (const key of Object.keys(record)) {
      assert.ok((EXPORT_FIELDS as readonly string[]).includes(key), `Unexpected field: ${key}`);
    }
    assert.ok(!record.memo.includes(SECRET));
    assert.ok(!record.description?.includes('leaked123'));
    assert.equal((record as any).sellerName, undefined);
    assert.equal((record as any).customerEmail, undefined);
  });
});

// ─── 6. CSV formula injection prevention ──────────────────────────────────────

describe('Privacy redaction — CSV formula injection (#521)', () => {
  it('normal path: safe strings are emitted as-is', () => {
    assert.equal(csvCell('INV-001'), 'INV-001');
    assert.equal(csvCell(100), '100');
    assert.equal(csvCell(null), '');
  });

  it('failure path: formula triggers are neutralised with a leading apostrophe', () => {
    const triggers = ['=SUM(A1)', '+cmd|"/c calc"!A0', '-1', '@IMPORT', '\t=DANGEROUS'];
    for (const t of triggers) {
      const cell = csvCell(t);
      assert.ok(cell.startsWith("'") || cell.startsWith('"\''), `Formula trigger not neutralised: ${t}`);
      assert.ok(!cell.startsWith('=') && !cell.startsWith('+'), `Formula char leaked through: ${t}`);
    }
  });

  it('failure path: values containing commas or quotes are properly CSV-escaped', () => {
    assert.equal(csvCell('a,b'), '"a,b"');
    assert.equal(csvCell('say "hello"'), '"say ""hello"""');
  });
});

// ─── 7. Error response redaction ─────────────────────────────────────────────

describe('Privacy redaction — error responses (#521)', () => {
  it('normal path: buildUserSafeErrorResponse redacts credentials in custom error messages', () => {
    const err = new Error(`Failed: password=leaked at ${DB_URL} token=${BEARER}`);
    (err as any).code = 'VALIDATION_FAILED';
    const resp = buildUserSafeErrorResponse(err, 'corr-err-1');

    assert.equal(resp.success, false);
    assert.ok(!resp.error.includes('leaked'));
    assert.ok(!resp.error.includes('hunter2'));
    assert.ok(!resp.error.includes('supersecrettoken123'));
  });

  it('failure path: stack traces are stripped; only the first line is included', () => {
    const err = Object.assign(new Error('Top level'), { code: 'VALIDATION_FAILED' });
    const resp = buildUserSafeErrorResponse(err, 'corr-err-stack');
    assert.ok(!resp.error.includes('at '), 'Stack trace frames must not appear in error response');
  });

  it('retry path: transient ETIMEDOUT error is retryable and credentials are stripped', () => {
    const err = Object.assign(
      new Error(`connect ETIMEDOUT 1.2.3.4 password=internal`),
      { code: 'ETIMEDOUT' }
    );
    const resp = buildUserSafeErrorResponse(err, 'corr-err-retry');
    assert.equal(resp.code, 'HORIZON_UNAVAILABLE');
    assert.equal(resp.retryable, true);
    assert.ok(!resp.error.includes('internal'));
  });

  it('authorization path: UNAUTHORIZED_SELLER error redacts caller token', () => {
    const err = new AppError(
      'UNAUTHORIZED_SELLER',
      `Attempt using ${BEARER} for seller ${SELLER}`
    );
    const resp = buildUserSafeErrorResponse(err, 'corr-err-auth');
    assert.equal(resp.code, 'UNAUTHORIZED_SELLER');
    assert.equal(resp.category, 'AUTHORIZATION');
    assert.equal(resp.retryable, false);
    assert.ok(!resp.error.includes('supersecrettoken123'));
    assert.ok(resp.error.includes(SELLER), 'Public key may appear in error (not sensitive)');
  });

  it('edge case: undefined correlationId does not throw', () => {
    const err = new Error('no corr id');
    (err as any).code = 'UNKNOWN_ERROR';
    const resp = buildUserSafeErrorResponse(err, undefined);
    assert.equal(resp.success, false);
    assert.ok(resp.correlationId !== undefined);
  });
});

// ─── 8. Regex pattern invariants ─────────────────────────────────────────────

describe('Privacy redaction — pattern invariants (#521)', () => {
  it('SECRET_KEY_PATTERN matches a full 56-char Stellar secret key', () => {
    assert.ok(new RegExp(SECRET_KEY_PATTERN.source).test(SECRET));
  });

  it('SECRET_KEY_PATTERN does not match a 55-char or 57-char variant', () => {
    assert.ok(!new RegExp(SECRET_KEY_PATTERN.source).test('S' + 'K'.repeat(54)));
    assert.ok(!new RegExp(SECRET_KEY_PATTERN.source).test('S' + 'K'.repeat(56)));
  });

  it('BEARER_TOKEN_PATTERN matches JWT-style and opaque tokens', () => {
    assert.ok(new RegExp(BEARER_TOKEN_PATTERN.source, 'i').test('Bearer eyJhbGc.payload.sig'));
    assert.ok(new RegExp(BEARER_TOKEN_PATTERN.source, 'i').test('Bearer tok_live_123abc'));
  });

  it('PRIVATE_KEY_BLOCK_PATTERN matches PEM blocks', () => {
    assert.ok(new RegExp(PRIVATE_KEY_BLOCK_PATTERN.source).test(PEM_KEY));
  });

  it('URL_CREDENTIAL_PATTERN matches postgres-style connection strings', () => {
    assert.ok(new RegExp(URL_CREDENTIAL_PATTERN.source).test(DB_URL));
  });

  it('KEY_VALUE_SECRET_PATTERN matches common credential key-value forms', () => {
    const pattern = new RegExp(KEY_VALUE_SECRET_PATTERN.source, 'gi');
    assert.ok(pattern.test('password=mysecret'));
    pattern.lastIndex = 0;
    assert.ok(pattern.test('apiKey: sk_live_123'));
  });
});

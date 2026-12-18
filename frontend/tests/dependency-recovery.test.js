/**
 * Dependency Outage Fallback & Recovery UX Tests (#463) + Frontend Correlation IDs (#466).
 *
 * Covers normal, failure, retry (Retry-After + exponential backoff + ceiling),
 * recovery confirmation, correlation ID propagation, and authorization boundaries.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  computeRetryDelayMs,
  initialDependencyRecoveryState,
  nextDependencyRecoveryState,
  authorizeDependencyControl,
  resolveDependencyFallbackNotice,
} = require('../lib/dependency-recovery');
const {
  isValidCorrelationId,
  generateCorrelationId,
  extractCorrelationId,
  ensureRequestCorrelationId,
} = require('../lib/correlation');
const { toApiError, ApiUnavailableError, ApiRequestError } = require('../lib/api-runtime');

test('#463 normal & recovery path: outage -> recovering -> recovered -> healthy lifecycle', () => {
  let state = initialDependencyRecoveryState();
  assert.equal(state.phase, 'healthy');

  state = nextDependencyRecoveryState(
    state,
    {
      type: 'OUTAGE_DETECTED',
      dependency: 'stellar_horizon',
      retryAfterSeconds: 30,
      correlationId: 'web-outage-463',
    },
    { random: () => 0.5 }
  );
  assert.equal(state.phase, 'outage');
  assert.equal(state.attempt, 1);
  assert.equal(state.dependency, 'stellar_horizon');
  assert.equal(state.nextRetryMs, 30000); // Server Retry-After honored
  assert.equal(state.correlationId, 'web-outage-463');
  assert.equal(state.canAutoRetry, true);

  state = nextDependencyRecoveryState(state, { type: 'RECOVERY_CHECK_STARTED' });
  assert.equal(state.phase, 'recovering');

  state = nextDependencyRecoveryState(state, { type: 'RECOVERY_SUCCEEDED' });
  assert.equal(state.phase, 'recovered');
  assert.equal(state.attempt, 0);

  state = nextDependencyRecoveryState(state, { type: 'DISMISS_RECOVERED' });
  assert.equal(state.phase, 'healthy');
});

test('#463 retry path: Retry-After floor takes precedence over shorter backoff and auto-retry caps cleanly', () => {
  // Attempt 1 base delay 3s vs Retry-After 30s -> 30s wins
  assert.equal(
    computeRetryDelayMs({ attempt: 1, retryAfterSeconds: 30, baseDelayMs: 3000, jitterRatio: 0 }),
    30000
  );
  // Exponential growth without Retry-After: 3s, 6s, 12s, capped at 20s
  assert.equal(computeRetryDelayMs({ attempt: 1, baseDelayMs: 3000, maxDelayMs: 20000, jitterRatio: 0 }), 3000);
  assert.equal(computeRetryDelayMs({ attempt: 2, baseDelayMs: 3000, maxDelayMs: 20000, jitterRatio: 0 }), 6000);
  assert.equal(computeRetryDelayMs({ attempt: 4, baseDelayMs: 3000, maxDelayMs: 20000, jitterRatio: 0 }), 20000);

  // Ceiling prevents runaway polling
  let state = initialDependencyRecoveryState();
  for (let i = 0; i < 3; i++) {
    state = nextDependencyRecoveryState(state, { type: 'OUTAGE_DETECTED' }, { maxAutoRetries: 2 });
  }
  assert.equal(state.attempt, 3);
  assert.equal(state.canAutoRetry, false);
  assert.equal(state.nextRetryMs, null);
});

test('#463 failure path: toApiError preserves degraded-mode metadata, Retry-After, and user-safe copy', () => {
  const err = toApiError({
    response: {
      status: 503,
      headers: {
        'retry-after': '15',
        'x-degraded-mode': 'true',
        'x-degraded-dependency': 'postgres',
        'x-degraded-capability': 'invoice.create',
        'x-correlation-id': 'req-degraded-463',
      },
      data: {
        success: false,
        code: 'STORAGE_UNAVAILABLE',
        error: 'Invoices cannot be created right now. Nothing was saved; please try again shortly.',
        degraded: true,
        retryAfter: 15,
        correlationId: 'req-degraded-463',
      },
    },
  });

  assert.ok(err instanceof ApiUnavailableError);
  assert.equal(err.degraded, true);
  assert.equal(err.code, 'STORAGE_UNAVAILABLE');
  assert.equal(err.retryAfterSeconds, 15);
  assert.equal(err.degradedDependency, 'postgres');
  assert.equal(err.correlationId, 'req-degraded-463');

  const notice = resolveDependencyFallbackNotice({ error: err });
  assert.equal(notice.dependency, 'postgres');
  assert.equal(notice.retryAfterSeconds, 15);
  assert.equal(notice.correlationId, 'req-degraded-463');
  assert.ok(notice.availableActions.length > 0);

  // RFC 9110 §10.2.3 HTTP-date Retry-After parsing
  const futureDate = new Date(Date.now() + 45_000).toUTCString();
  const dateErr = toApiError({
    response: {
      status: 503,
      headers: {
        'retry-after': futureDate,
        'x-degraded-mode': 'true',
        'x-degraded-dependency': 'stellar_horizon',
      },
      data: { degraded: true, error: 'Horizon overloaded' },
    },
  });
  assert.ok(dateErr.retryAfterSeconds >= 40 && dateErr.retryAfterSeconds <= 50);
});

test('#463 authorization path: non-operators cannot mutate degradation controls and internal secrets never leak', () => {
  assert.equal(authorizeDependencyControl({ role: 'VIEWER', hasOperatorToken: false }).allowed, false);
  assert.equal(authorizeDependencyControl({ role: 'ADMIN', hasOperatorToken: false }).allowed, false);
  assert.equal(authorizeDependencyControl({ role: 'ADMIN', hasOperatorToken: true }).allowed, true);

  // Unknown dependency or tainted error falls back to safe catalog copy
  const notice = resolveDependencyFallbackNotice({
    dependency: 'internal_secret_db',
    error: { message: 'SELECT * FROM users S' + 'A'.repeat(55) },
  });
  assert.equal(notice.dependency, 'api');
  assert.doesNotMatch(JSON.stringify(notice), /SELECT \*|S[A-Z2-7]{55}/);
});

test('#466 frontend correlation: generates, validates, reuses on retry, and extracts from errors', () => {
  const generated = generateCorrelationId('web');
  assert.equal(isValidCorrelationId(generated), true);
  assert.equal(isValidCorrelationId('bad\r\nheader'), false);
  assert.equal(isValidCorrelationId('x'.repeat(65)), false);

  // Request without header gets generated ID
  const cfg1 = { headers: {} };
  const id1 = ensureRequestCorrelationId(cfg1);
  assert.equal(cfg1.headers['X-Correlation-ID'], id1);

  // Retry carrying the same valid header preserves it verbatim
  const cfgRetry = { headers: { 'X-Correlation-ID': id1 } };
  const idRetry = ensureRequestCorrelationId(cfgRetry);
  assert.equal(idRetry, id1);

  // Invalid header is replaced safely
  const cfgBad = { headers: { 'X-Correlation-ID': 'evil\ninjection' } };
  const idSafe = ensureRequestCorrelationId(cfgBad);
  assert.notEqual(idSafe, 'evil\ninjection');
  assert.equal(isValidCorrelationId(idSafe), true);

  // Error extraction honors response body > response header > request header
  const reqErr = toApiError({
    config: { headers: { 'X-Correlation-ID': 'web-client-1' } },
    response: {
      status: 400,
      headers: { 'x-correlation-id': 'req-server-2' },
      data: { code: 'VALIDATION_FAILED', error: 'Invalid amount', correlationId: 'req-server-2' },
    },
  });
  assert.ok(reqErr instanceof ApiRequestError);
  assert.equal(reqErr.correlationId, 'req-server-2');
  assert.equal(extractCorrelationId(reqErr), 'req-server-2');
});

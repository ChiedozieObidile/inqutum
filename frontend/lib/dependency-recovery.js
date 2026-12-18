'use strict';

/**
 * Dependency Outage Fallback & Recovery UX State Machine (#463).
 *
 * Pure, bounded finite-state machine and fallback resolver for frontend
 * outage handling and recovery UX.
 *
 * Design & Stellar Alignment:
 *  - Respects server `Retry-After` headers (e.g. Stellar Horizon HTTP 429 / 503
 *    and Quittance degraded-mode responses) before scheduling automatic retries.
 *  - Uses capped exponential backoff with optional jitter and a strict
 *    `MAX_AUTO_RETRIES` ceiling to prevent client retry storms during outages.
 *  - Never marks an invoice PAID or fakes settlement during a Horizon outage;
 *    clearly communicates what still works (viewing invoices, copying links) and
 *    reassures payers that on-chain Stellar payments remain safe.
 *  - Enforces public authorization boundary: strips operator/internal fields
 *    (`reason`, `declaredBy`, `actorId`, `runbook`, stack traces, secret keys)
 *    and gates operator recovery/override controls behind explicit admin role.
 *
 * Complexity:
 *  - Time:  O(1) per state transition and retry delay computation.
 *  - Space: O(1) fixed-size immutable state object.
 */

const { extractCorrelationId } = require('./correlation');

const DEFAULT_BASE_DELAY_MS = 3000;
const DEFAULT_MAX_DELAY_MS = 60000;
const DEFAULT_MAX_AUTO_RETRIES = 6;
const MAX_RETRY_AFTER_SECONDS = 3600;
const MAX_TEXT_LEN = 240;

const RECOVERY_PHASES = Object.freeze([
  'healthy',
  'degraded',
  'outage',
  'recovering',
  'recovered',
]);

const AUTHORIZED_OPERATOR_ROLES = new Set(['ADMIN', 'SUPER_ADMIN', 'MAINTAINER', 'OPS_ADMIN']);

const DEPENDENCY_FALLBACK_CATALOG = Object.freeze({
  stellar_horizon: Object.freeze({
    title: 'Stellar network verification delayed',
    guidance:
      'Payments already submitted on Stellar are safe on-chain. Verification will retry automatically once Horizon responds.',
    availableActions: Object.freeze([
      'View existing invoice details',
      'Copy payment link or memo for records',
    ]),
    retryAfterSeconds: 30,
  }),
  postgres: Object.freeze({
    title: 'Invoice storage temporarily unavailable',
    guidance:
      'No invoice changes were lost or half-saved. Please wait a moment and retry.',
    availableActions: Object.freeze(['Retry connection automatically or manually']),
    retryAfterSeconds: 15,
  }),
  redis_queue: Object.freeze({
    title: 'Background processing delayed',
    guidance:
      'Core invoice viewing and creation remain available. Background notifications will catch up automatically.',
    availableActions: Object.freeze([
      'Create and view invoices',
      'Share invoice payment links directly',
    ]),
    retryAfterSeconds: 10,
  }),
  email_provider: Object.freeze({
    title: 'Email delivery delayed',
    guidance:
      'You can still copy the invoice link or download payment proof directly while email delivery recovers.',
    availableActions: Object.freeze([
      'Copy payment link',
      'Download PDF payment proof',
    ]),
    retryAfterSeconds: 60,
  }),
  api: Object.freeze({
    title: 'Service temporarily unreachable',
    guidance:
      'Check your internet connection. We will retry automatically and let you know as soon as service is restored.',
    availableActions: Object.freeze(['Keep this tab open for automatic recovery']),
    retryAfterSeconds: 15,
  }),
});

/**
 * Computes the next retry delay in milliseconds.
 * Always honors server-provided `retryAfterSeconds` (Stellar Horizon / API 429/503)
 * as a lower bound over exponential backoff, capped at `maxDelayMs`.
 * Time: O(1), Space: O(1).
 */
function computeRetryDelayMs({
  attempt = 1,
  retryAfterSeconds = 0,
  baseDelayMs = DEFAULT_BASE_DELAY_MS,
  maxDelayMs = DEFAULT_MAX_DELAY_MS,
  jitterRatio = 0.15,
  random = Math.random,
} = {}) {
  const safeAttempt = Math.max(1, Math.min(20, Math.floor(Number(attempt) || 1)));
  const safeBase = Math.max(250, Number(baseDelayMs) || DEFAULT_BASE_DELAY_MS);
  const safeMax = Math.max(safeBase, Number(maxDelayMs) || DEFAULT_MAX_DELAY_MS);
  const rawRetryAfter = Number(retryAfterSeconds);
  const retryAfterMs =
    Number.isFinite(rawRetryAfter) && rawRetryAfter > 0
      ? Math.min(rawRetryAfter, MAX_RETRY_AFTER_SECONDS) * 1000
      : 0;

  const expDelay = Math.min(safeMax, safeBase * Math.pow(2, safeAttempt - 1));
  const boundedJitter = Math.max(0, Math.min(0.5, Number(jitterRatio) || 0));
  const r = typeof random === 'function' ? Math.max(0, Math.min(1, Number(random()) || 0)) : 0.5;
  const jittered = Math.round(expDelay * (1 - boundedJitter + 2 * boundedJitter * r));

  // Server Retry-After is authoritative floor (never retry sooner than server asks).
  return Math.max(retryAfterMs, Math.min(safeMax, jittered));
}

function initialDependencyRecoveryState() {
  return Object.freeze({
    phase: 'healthy',
    attempt: 0,
    maxAutoRetries: DEFAULT_MAX_AUTO_RETRIES,
    nextRetryMs: null,
    retryAfterSeconds: 0,
    dependency: null,
    correlationId: null,
    canAutoRetry: false,
  });
}

/**
 * Pure finite-state reducer for dependency outage & recovery UX.
 * Time: O(1), Space: O(1).
 */
function nextDependencyRecoveryState(previous, event, options = {}) {
  const prev = previous && typeof previous === 'object' ? previous : initialDependencyRecoveryState();
  if (!event || typeof event !== 'object') return prev;

  const maxAutoRetries =
    Number.isInteger(options.maxAutoRetries) && options.maxAutoRetries >= 0
      ? options.maxAutoRetries
      : prev.maxAutoRetries ?? DEFAULT_MAX_AUTO_RETRIES;

  switch (event.type) {
    case 'OUTAGE_DETECTED': {
      const attempt = prev.attempt + 1;
      const retryAfterSeconds =
        Number.isFinite(Number(event.retryAfterSeconds)) && Number(event.retryAfterSeconds) > 0
          ? Math.min(Math.round(Number(event.retryAfterSeconds)), MAX_RETRY_AFTER_SECONDS)
          : 0;
      const canAutoRetry = attempt <= maxAutoRetries;
      const nextRetryMs = canAutoRetry
        ? computeRetryDelayMs({
            attempt,
            retryAfterSeconds,
            baseDelayMs: options.baseDelayMs,
            maxDelayMs: options.maxDelayMs,
            jitterRatio: options.jitterRatio,
            random: options.random,
          })
        : null;
      return Object.freeze({
        phase: 'outage',
        attempt,
        maxAutoRetries,
        nextRetryMs,
        retryAfterSeconds,
        dependency:
          typeof event.dependency === 'string' && DEPENDENCY_FALLBACK_CATALOG[event.dependency]
            ? event.dependency
            : 'api',
        correlationId: extractCorrelationId(event) ?? prev.correlationId ?? null,
        canAutoRetry,
      });
    }

    case 'DEGRADED_DETECTED': {
      const dep =
        typeof event.dependency === 'string' && DEPENDENCY_FALLBACK_CATALOG[event.dependency]
          ? event.dependency
          : 'stellar_horizon';
      const retryAfterSeconds =
        Number.isFinite(Number(event.retryAfterSeconds)) && Number(event.retryAfterSeconds) > 0
          ? Math.min(Math.round(Number(event.retryAfterSeconds)), MAX_RETRY_AFTER_SECONDS)
          : DEPENDENCY_FALLBACK_CATALOG[dep].retryAfterSeconds;
      return Object.freeze({
        phase: 'degraded',
        attempt: prev.attempt,
        maxAutoRetries,
        nextRetryMs: null,
        retryAfterSeconds,
        dependency: dep,
        correlationId: extractCorrelationId(event) ?? prev.correlationId ?? null,
        canAutoRetry: false,
      });
    }

    case 'RECOVERY_CHECK_STARTED': {
      if (prev.phase === 'healthy') return prev;
      return Object.freeze({
        ...prev,
        phase: 'recovering',
      });
    }

    case 'RECOVERY_SUCCEEDED': {
      const wasDisrupted =
        prev.phase === 'outage' ||
        prev.phase === 'degraded' ||
        prev.phase === 'recovering' ||
        prev.attempt > 0;
      return Object.freeze({
        phase: wasDisrupted ? 'recovered' : 'healthy',
        attempt: 0,
        maxAutoRetries,
        nextRetryMs: null,
        retryAfterSeconds: 0,
        dependency: null,
        correlationId: null,
        canAutoRetry: false,
      });
    }

    case 'DISMISS_RECOVERED': {
      if (prev.phase !== 'recovered') return prev;
      return initialDependencyRecoveryState();
    }

    default:
      return prev;
  }
}

/**
 * Authorization boundary for UI recovery/override controls:
 * End users may trigger read-only health re-checks, but mutating degraded-mode
 * overrides or forcing recovery state requires an authenticated operator role.
 */
function authorizeDependencyControl(actor) {
  const role = typeof actor?.role === 'string' ? actor.role.trim().toUpperCase() : '';
  const hasToken = typeof actor?.hasOperatorToken === 'boolean' ? actor.hasOperatorToken : false;
  if (AUTHORIZED_OPERATOR_ROLES.has(role) && hasToken) {
    return { allowed: true, code: 'OK', message: null };
  }
  return {
    allowed: false,
    code: 'UNAUTHORIZED_RECOVERY_ACTION',
    message: 'Operator authorization is required to modify dependency degradation controls.',
  };
}

/**
 * Resolves a safe, public fallback notice from an error or dependency key.
 * Strips internal/secret data so stack traces, SQL, secret keys, and internal
 * operator notes never reach the UI.
 */
function resolveDependencyFallbackNotice(input = {}) {
  const err = input?.error && typeof input.error === 'object' ? input.error : null;
  const rawDep =
    (typeof input?.dependency === 'string' && input.dependency) ||
    (typeof err?.degradedDependency === 'string' && err.degradedDependency) ||
    (err?.code === 'VERIFICATION_DEFERRED' ? 'stellar_horizon' : null) ||
    (err?.code === 'STORAGE_UNAVAILABLE' ? 'postgres' : null) ||
    (err?.code === 'EMAIL_DEFERRED' ? 'email_provider' : null) ||
    (err?.code === 'JOB_DEFERRED' || err?.code === 'NOTIFICATION_DEFERRED' ? 'redis_queue' : null) ||
    'api';

  const dependency = DEPENDENCY_FALLBACK_CATALOG[rawDep] ? rawDep : 'api';
  const entry = DEPENDENCY_FALLBACK_CATALOG[dependency];

  const retryAfterRaw = Number(input?.retryAfterSeconds ?? err?.retryAfterSeconds ?? 0);
  const retryAfterSeconds =
    Number.isFinite(retryAfterRaw) && retryAfterRaw > 0
      ? Math.min(Math.round(retryAfterRaw), MAX_RETRY_AFTER_SECONDS)
      : 0;

  const correlationId = extractCorrelationId(err) ?? extractCorrelationId(input) ?? null;

  return Object.freeze({
    dependency,
    title: entry.title.slice(0, MAX_TEXT_LEN),
    guidance: entry.guidance.slice(0, MAX_TEXT_LEN),
    availableActions: entry.availableActions,
    retryAfterSeconds,
    correlationId,
    isDegraded: Boolean(err?.degraded || input?.degraded || dependency !== 'api'),
  });
}

module.exports = {
  RECOVERY_PHASES,
  DEPENDENCY_FALLBACK_CATALOG,
  DEFAULT_BASE_DELAY_MS,
  DEFAULT_MAX_DELAY_MS,
  DEFAULT_MAX_AUTO_RETRIES,
  computeRetryDelayMs,
  initialDependencyRecoveryState,
  nextDependencyRecoveryState,
  authorizeDependencyControl,
  resolveDependencyFallbackNotice,
};

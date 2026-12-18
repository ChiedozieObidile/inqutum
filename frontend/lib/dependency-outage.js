// Dependency outage fallback + recovery view model (#415).
//
// The backend degradation matrix (backend/src/ops/dependency-degradation.ts)
// answers 202/503 with a stable code and a Retry-After hint. This module turns
// that response into a safe, user-facing notice and drives the retry state
// machine. It is pure so the behaviour is testable without React or a network:
// unknown codes, malformed headers and hostile payloads degrade to a generic
// refusal instead of throwing or promising something the backend did not.

'use strict';

const MAX_RETRY_SECONDS = 3600;
const MAX_TEXT = 280;
const MAX_AUTO_ATTEMPTS = 3;

/** Fallback copy for every code the backend can return while degraded. */
const OUTAGE_FALLBACKS = {
  VERIFICATION_DEFERRED: {
    mode: 'defer',
    title: 'Payment confirmation delayed',
    message:
      'We could not reach the Stellar network yet. Your invoice is unchanged and we will retry automatically.',
    keepWork: true,
  },
  JOB_DEFERRED: {
    mode: 'defer',
    title: 'Request accepted',
    message:
      'Your request is queued and will finish when background processing recovers.',
    keepWork: true,
  },
  NOTIFICATION_DEFERRED: {
    mode: 'defer',
    title: 'Notification delayed',
    message:
      'The invoice link still works; the notification will be delivered once processing recovers.',
    keepWork: true,
  },
  EMAIL_DEFERRED: {
    mode: 'defer',
    title: 'Email delivery delayed',
    message:
      'Email delivery is delayed. The invoice link still works and can be shared directly.',
    keepWork: true,
  },
  STORAGE_UNAVAILABLE: {
    mode: 'refuse',
    title: 'Service temporarily unavailable',
    message: 'Nothing was saved. Please try again shortly.',
    keepWork: false,
  },
};

const DEFAULT_FALLBACK = {
  mode: 'refuse',
  title: 'Service temporarily unavailable',
  message: 'Please try again shortly.',
  keepWork: false,
};

const MODES = ['defer', 'serve_stale', 'refuse'];

function text(value, max = MAX_TEXT) {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

function clampSeconds(value) {
  const seconds = Number(value);
  if (!Number.isFinite(seconds) || seconds <= 0) return 0;
  return Math.min(Math.round(seconds), MAX_RETRY_SECONDS);
}

function normalizeStatus(value) {
  const status = Number(value);
  return Number.isInteger(status) && status >= 100 && status <= 599 ? status : 0;
}

/**
 * Parses a Retry-After header (delta-seconds or HTTP date) into a bounded
 * number of seconds. `now` is injectable so the date form is deterministic in
 * tests; invalid or past values yield 0.
 */
function parseRetryAfter(value, now = Date.now()) {
  if (typeof value === 'number') return clampSeconds(value);
  if (typeof value !== 'string') return 0;
  const trimmed = value.trim();
  if (trimmed === '') return 0;
  if (/^\d+$/.test(trimmed)) return clampSeconds(Number(trimmed));
  const at = Date.parse(trimmed);
  if (Number.isNaN(at)) return 0;
  return clampSeconds(Math.ceil((at - now) / 1000));
}

/**
 * Resolves a degraded response into the notice the UI renders.
 *
 * Precedence for the retry hint: Retry-After header, explicit seconds, 0.
 * The server's error message is never shown verbatim - only whitelisted copy
 * for a known code, or a generic refusal.
 */
function resolveOutageViewModel(input = {}, now = Date.now()) {
  if (!input || typeof input !== 'object') input = {};
  const status = normalizeStatus(input.status);
  const code = text(input.code, 64);
  const known = OUTAGE_FALLBACKS[code];
  const fallback = known || DEFAULT_FALLBACK;
  const mode = MODES.includes(fallback.mode) ? fallback.mode : 'refuse';

  const retryAfterSeconds =
    parseRetryAfter(input.retryAfterHeader, now) ||
    clampSeconds(input.retryAfterSeconds);

  return {
    status,
    code: code || null,
    mode,
    title: fallback.title,
    message: fallback.message,
    // Deferred work is accepted and finished later; refusing means retry.
    keepWork: Boolean(fallback.keepWork),
    autoRetry: mode === 'defer' && retryAfterSeconds > 0,
    retryAfterSeconds,
    canRetry: retryAfterSeconds === 0,
    role: mode === 'refuse' ? 'alert' : 'status',
  };
}

const INITIAL_RECOVERY_STATE = {
  phase: 'idle',
  retryAfterSeconds: 0,
  attempts: 0,
  mode: 'refuse',
};

/**
 * Reducer for the recovery affordance. Unknown actions and illegal
 * transitions leave the state unchanged, so a stray event can never start a
 * retry storm or clear a countdown.
 *
 * Phases: idle -> waiting -> retrying -> waiting | recovered | exhausted.
 */
function nextRecoveryState(state = INITIAL_RECOVERY_STATE, action = {}) {
  if (!state || typeof state !== 'object') state = INITIAL_RECOVERY_STATE;
  if (!action || typeof action !== 'object') action = {};
  switch (action.type) {
    case 'OUTAGE_DETECTED': {
      const view = action.viewModel || {};
      return {
        phase: 'waiting',
        retryAfterSeconds: clampSeconds(view.retryAfterSeconds),
        attempts: 0,
        mode: MODES.includes(view.mode) ? view.mode : 'refuse',
      };
    }
    case 'TICK': {
      if (state.phase !== 'waiting') return state;
      const step = Number(action.seconds);
      const seconds = Number.isFinite(step) && step > 0 ? Math.round(step) : 1;
      return { ...state, retryAfterSeconds: Math.max(0, state.retryAfterSeconds - seconds) };
    }
    case 'RETRY_REQUESTED': {
      if (state.phase !== 'waiting') return state;
      // Manual retries are allowed once the hint expired; deferrals may also
      // retry immediately because the work is already accepted.
      if (state.retryAfterSeconds > 0 && state.mode !== 'defer') return state;
      if (state.attempts >= MAX_AUTO_ATTEMPTS) return { ...state, phase: 'exhausted' };
      return { ...state, phase: 'retrying', attempts: state.attempts + 1 };
    }
    case 'RETRY_SUCCEEDED':
      return state.phase === 'retrying' ? { ...state, phase: 'recovered' } : state;
    case 'RETRY_FAILED': {
      if (state.phase !== 'retrying') return state;
      const view = action.viewModel || {};
      return {
        ...state,
        phase: 'waiting',
        retryAfterSeconds: clampSeconds(view.retryAfterSeconds),
        mode: MODES.includes(view.mode) ? view.mode : state.mode,
      };
    }
    case 'RESET':
      return { ...INITIAL_RECOVERY_STATE };
    default:
      return state;
  }
}

module.exports = {
  MAX_RETRY_SECONDS,
  MAX_AUTO_ATTEMPTS,
  OUTAGE_FALLBACKS,
  INITIAL_RECOVERY_STATE,
  parseRetryAfter,
  resolveOutageViewModel,
  nextRecoveryState,
};

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  MAX_RETRY_SECONDS,
  MAX_AUTO_ATTEMPTS,
  INITIAL_RECOVERY_STATE,
  parseRetryAfter,
  resolveOutageViewModel,
  nextRecoveryState,
} = require('../lib/dependency-outage');

const NOW = Date.parse('2026-12-17T12:00:00.000Z');

test('parseRetryAfter reads delta-seconds, numbers and HTTP dates', () => {
  assert.equal(parseRetryAfter('30'), 30);
  assert.equal(parseRetryAfter(' 120 '), 120);
  assert.equal(parseRetryAfter(45), 45);
  assert.equal(parseRetryAfter('Thu, 17 Dec 2026 12:01:00 GMT', NOW), 60);
  assert.equal(parseRetryAfter('Thu, 17 Dec 2026 11:59:00 GMT', NOW), 0);
});

test('parseRetryAfter clamps and rejects malformed values', () => {
  assert.equal(parseRetryAfter(String(MAX_RETRY_SECONDS * 10)), MAX_RETRY_SECONDS);
  assert.equal(parseRetryAfter('-5'), 0);
  assert.equal(parseRetryAfter(Number.NaN), 0);
  assert.equal(parseRetryAfter('soon'), 0);
  assert.equal(parseRetryAfter(''), 0);
  assert.equal(parseRetryAfter(undefined), 0);
  assert.equal(parseRetryAfter({}), 0);
});

test('a deferred verification is reassuring and retried automatically', () => {
  const view = resolveOutageViewModel(
    { status: 202, code: 'VERIFICATION_DEFERRED', retryAfterSeconds: 30 },
    NOW
  );

  assert.equal(view.mode, 'defer');
  assert.equal(view.role, 'status');
  assert.equal(view.keepWork, true);
  assert.equal(view.autoRetry, true);
  assert.equal(view.retryAfterSeconds, 30);
  assert.equal(view.canRetry, false);
  assert.equal(view.code, 'VERIFICATION_DEFERRED');
});

test('a refused dependency is an alert with a bounded retry hint', () => {
  const view = resolveOutageViewModel(
    { status: 503, code: 'STORAGE_UNAVAILABLE', retryAfterHeader: '15' },
    NOW
  );

  assert.equal(view.mode, 'refuse');
  assert.equal(view.role, 'alert');
  assert.equal(view.keepWork, false);
  assert.equal(view.autoRetry, false);
  assert.equal(view.retryAfterSeconds, 15);
  assert.equal(view.canRetry, false);
});

test('Retry-After header wins over the explicit seconds', () => {
  const view = resolveOutageViewModel(
    { status: 503, retryAfterSeconds: 99, retryAfterHeader: '7' },
    NOW
  );
  assert.equal(view.retryAfterSeconds, 7);
});

test('unknown codes and malformed payloads degrade to a generic refusal', () => {
  for (const input of [
    {},
    { status: 'oops', code: 42 },
    { status: 9999, code: 'SOMETHING_NEW', retryAfterSeconds: 'later' },
    null,
  ]) {
    const view = resolveOutageViewModel(input, NOW);
    assert.equal(view.mode, 'refuse');
    assert.equal(view.role, 'alert');
    assert.equal(view.title, 'Service temporarily unavailable');
    assert.equal(view.retryAfterSeconds, 0);
    assert.equal(view.canRetry, true);
  }
});

test('the server message is never echoed into user copy', () => {
  const view = resolveOutageViewModel(
    { status: 500, code: 'STORAGE_UNAVAILABLE', serverMessage: 'password=hunter2 at db-internal:5432' },
    NOW
  );
  assert.doesNotMatch(`${view.title} ${view.message}`, /hunter2|db-internal/);
});

test('recovery starts waiting with the outage hint', () => {
  const view = resolveOutageViewModel(
    { status: 503, code: 'STORAGE_UNAVAILABLE', retryAfterSeconds: 10 },
    NOW
  );
  const state = nextRecoveryState(INITIAL_RECOVERY_STATE, { type: 'OUTAGE_DETECTED', viewModel: view });

  assert.deepEqual(state, { phase: 'waiting', retryAfterSeconds: 10, attempts: 0, mode: 'refuse' });
});

test('ticks count down to zero and never below it', () => {
  let state = nextRecoveryState(INITIAL_RECOVERY_STATE, {
    type: 'OUTAGE_DETECTED',
    viewModel: resolveOutageViewModel({ status: 503, retryAfterSeconds: 3 }),
  });
  state = nextRecoveryState(state, { type: 'TICK' });
  assert.equal(state.retryAfterSeconds, 2);
  state = nextRecoveryState(state, { type: 'TICK', seconds: 5 });
  assert.equal(state.retryAfterSeconds, 0);
  assert.equal(nextRecoveryState(state, { type: 'TICK' }).retryAfterSeconds, 0);
});

test('manual retry is blocked until the hint expires, except for deferrals', () => {
  const refused = nextRecoveryState(INITIAL_RECOVERY_STATE, {
    type: 'OUTAGE_DETECTED',
    viewModel: resolveOutageViewModel({ status: 503, retryAfterSeconds: 10 }),
  });
  assert.deepEqual(nextRecoveryState(refused, { type: 'RETRY_REQUESTED' }), refused);

  const deferred = nextRecoveryState(INITIAL_RECOVERY_STATE, {
    type: 'OUTAGE_DETECTED',
    viewModel: resolveOutageViewModel({ status: 202, code: 'JOB_DEFERRED', retryAfterSeconds: 10 }),
  });
  assert.equal(nextRecoveryState(deferred, { type: 'RETRY_REQUESTED' }).phase, 'retrying');

  const expired = { ...refused, retryAfterSeconds: 0 };
  assert.equal(nextRecoveryState(expired, { type: 'RETRY_REQUESTED' }).phase, 'retrying');
});

test('retries settle as recovered, wait again on failure, and stop after the cap', () => {
  let state = nextRecoveryState(INITIAL_RECOVERY_STATE, {
    type: 'OUTAGE_DETECTED',
    viewModel: resolveOutageViewModel({ status: 503, retryAfterSeconds: 0 }),
  });
  state = nextRecoveryState(state, { type: 'RETRY_REQUESTED' });
  assert.equal(state.phase, 'retrying');
  assert.equal(state.attempts, 1);

  const failed = nextRecoveryState(state, {
    type: 'RETRY_FAILED',
    viewModel: resolveOutcome(),
  });
  assert.equal(failed.phase, 'waiting');
  assert.equal(failed.retryAfterSeconds, 5);

  function resolveOutcome() {
    return resolveOutageViewModel({ status: 503, retryAfterSeconds: 5 });
  }

  let capped = failed;
  for (let i = 0; i < MAX_AUTO_ATTEMPTS; i += 1) {
    capped = nextRecoveryState({ ...capped, retryAfterSeconds: 0 }, { type: 'RETRY_REQUESTED' });
    capped = nextRecoveryState(capped, { type: 'RETRY_FAILED', viewModel: resolveOutcome() });
  }
  assert.equal(capped.phase, 'exhausted');

  const retrying = nextRecoveryState({ ...failed, retryAfterSeconds: 0 }, { type: 'RETRY_REQUESTED' });
  assert.equal(nextRecoveryState(retrying, { type: 'RETRY_SUCCEEDED' }).phase, 'recovered');
});

test('illegal transitions and unknown actions are ignored', () => {
  assert.equal(nextRecoveryState(INITIAL_RECOVERY_STATE, { type: 'RETRY_SUCCEEDED' }), INITIAL_RECOVERY_STATE);
  assert.equal(nextRecoveryState(INITIAL_RECOVERY_STATE, { type: 'NOPE' }), INITIAL_RECOVERY_STATE);
  assert.deepEqual(nextRecoveryState({ phase: 'recovered' }, { type: 'RESET' }), INITIAL_RECOVERY_STATE);
});

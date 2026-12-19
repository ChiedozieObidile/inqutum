/**
 * PayVerifyPanel contract (issue #165).
 *
 * Covers hash validation, outage vs. rejection classification, the injected
 * verify flow (success, failure, retry, degraded dependency), the rendered
 * error wiring of the real component, and its in-flight and throw guards.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  TX_HASH_LENGTH,
  VERIFY_ERRORS,
  validateTxHash,
  classifyVerifyError,
  executeVerifyContract,
} = require('../lib/pay-verify-panel-contract');
const { PAY_FOCUS_IDS } = require('../lib/pay-status-a11y');
const { loadComponent, renderToHtml } = require('./support/render-tsx');

const VALID_HASH = 'b'.repeat(TX_HASH_LENGTH);

// ------------------------------------------------------------------ validation

test('validation: a 64-character hex hash passes, trimmed', () => {
  assert.deepEqual(validateTxHash(`  ${VALID_HASH}  `), { ok: true, hash: VALID_HASH });
});

test('validation: empty, wrong-length and non-hex hashes are refused with stable codes', () => {
  assert.equal(validateTxHash('').code, 'EMPTY');
  assert.equal(validateTxHash(undefined).code, 'EMPTY');
  assert.equal(validateTxHash('abc').code, 'WRONG_LENGTH');
  assert.equal(validateTxHash('z'.repeat(64)).code, 'INVALID_CHARS');
});

// -------------------------------------------------------------- classification

test('degraded dependency: outage wordings from Node, browsers and Horizon map to NETWORK', () => {
  for (const message of [
    'fetch failed',
    'Failed to fetch',
    'Horizon service timed out',
    'Request timeout',
    'Service Unavailable',
    'connect ECONNREFUSED 127.0.0.1:3001',
    'read ECONNRESET',
    'getaddrinfo ENOTFOUND horizon-testnet.stellar.org',
    'Network Error',
  ]) {
    assert.equal(classifyVerifyError(new Error(message)), VERIFY_ERRORS.NETWORK, message);
  }
});

test('failure: hash rejections stay VERIFY_FAILED so the payer re-checks the hash', () => {
  for (const message of ['404 not found', 'Transaction not found', 'Memo mismatch', 'Amount too low']) {
    assert.equal(classifyVerifyError(new Error(message)), VERIFY_ERRORS.VERIFY_FAILED, message);
  }
  assert.equal(classifyVerifyError(undefined), VERIFY_ERRORS.VERIFY_FAILED);
});

// ---------------------------------------------------------------- verify flow

test('success: a valid hash that verifies calls onVerify once', async () => {
  let calls = 0;
  const r = await executeVerifyContract({ onVerify: async () => { calls += 1; return true; } }, VALID_HASH);
  assert.deepEqual(r, { success: true });
  assert.equal(calls, 1);
});

test('validation: an invalid hash never reaches onVerify and asks for input focus', async () => {
  let calls = 0;
  const r = await executeVerifyContract({ onVerify: async () => { calls += 1; return true; } }, 'abc');
  assert.equal(calls, 0);
  assert.equal(r.success, false);
  assert.equal(r.shouldFocusInput, true);
});

test('failure: an unverified hash returns VERIFY_FAILED and asks for input focus', async () => {
  const r = await executeVerifyContract({ onVerify: async () => false }, VALID_HASH);
  assert.deepEqual(r, { success: false, error: VERIFY_ERRORS.VERIFY_FAILED, shouldFocusInput: true });
});

test('degraded dependency: a thrown outage is caught and reported as NETWORK', async () => {
  let reported = null;
  const r = await executeVerifyContract(
    { onVerify: async () => { throw new Error('Horizon service timed out'); }, onError: (m) => { reported = m; } },
    VALID_HASH
  );
  assert.equal(r.success, false);
  assert.equal(r.error, VERIFY_ERRORS.NETWORK);
  assert.equal(reported, VERIFY_ERRORS.NETWORK);
});

test('retry: a failed attempt can be followed by a successful one', async () => {
  let up = false;
  const deps = { onVerify: async () => { if (!up) throw new Error('fetch failed'); return true; } };
  assert.equal((await executeVerifyContract(deps, VALID_HASH)).error, VERIFY_ERRORS.NETWORK);
  up = true;
  assert.equal((await executeVerifyContract(deps, VALID_HASH)).success, true);
});

// ------------------------------------------------------------------ component

const PayVerifyPanel = loadComponent('components/PayVerifyPanel.tsx');
const render = (props) =>
  renderToHtml(PayVerifyPanel, {
    txHash: VALID_HASH,
    verifying: false,
    error: null,
    onChange() {},
    onVerify: async () => true,
    ...props,
  });

test('render: no error leaves the input valid and described by the hint only', () => {
  const html = render();
  assert.match(html, /aria-invalid="false"/);
  assert.match(html, /aria-describedby="tx-hash-hint"/);
  assert.doesNotMatch(html, new RegExp(`id="${PAY_FOCUS_IDS.verifyError}"`));
});

test('render: a page error is shown, linked to the input and marks it invalid', () => {
  const html = render({ error: 'Transaction hash must be 64 hex characters' });
  assert.match(html, /aria-invalid="true"/);
  assert.match(html, new RegExp(`aria-describedby="tx-hash-hint ${PAY_FOCUS_IDS.verifyError}"`));
  assert.match(html, /Transaction hash must be 64 hex characters/);
});

test('render: the busy button reports aria-busy and stays focusable', () => {
  const html = render({ verifying: true });
  assert.match(html, /<button type="submit" aria-disabled="true" aria-busy="true"/);
  assert.match(html, /Verifying\.\.\./);
});

test('wiring: a throwing onVerify is classified instead of escaping, and duplicates are ignored', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'components', 'PayVerifyPanel.tsx'), 'utf8');
  assert.match(src, /from '@\/lib\/pay-verify-panel-contract'/);
  assert.match(src, /return await verifyTransaction\(\);\s*\} catch \(failure\) \{\s*setLocalError\(classifyVerifyError\(failure\)\);\s*return false;/);
  assert.match(src, /if \(inFlight\.current\) return;/);
  assert.match(src, /const error = pageError \?\? localError;/);
});

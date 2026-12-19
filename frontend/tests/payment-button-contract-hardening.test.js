/**
 * PaymentButton contract hardening (issue #166).
 *
 * payment-button.test.js covers validation and the injected payment flow.
 * This file pins the edge cases fixed for #166: string rejections from
 * Freighter, blank or non-text errors, duplicate attempts, and the degraded
 * wallet paths, plus the rendered initial state of the real button.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  WALLET_ERRORS,
  classifyPaymentError,
  executePaymentContract,
} = require('../lib/payment-button-contract');
const { loadComponent, renderToHtml } = require('./support/render-tsx');

const PARAMS = {
  destination: 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5',
  amount: '25',
  memo: 'QT-PAY-166',
  assetCode: 'XLM',
  invoiceStatus: 'PENDING',
};

// -------------------------------------------------------------- classification

test('failure: string rejections from Freighter keep their message', () => {
  const c = classifyPaymentError('User declined access', 'XLM');
  assert.equal(c.title, 'Payment failed');
  assert.equal(c.description, 'User declined access');
  assert.equal(c.isTrustline, false);
});

test('failure: a string trustline rejection is classified as a trustline error', () => {
  const c = classifyPaymentError('op_no_trust: trustline missing', 'USDC');
  assert.equal(c.isTrustline, true);
  assert.equal(c.title, 'USDC trustline required');
  assert.equal(c.duration, 10000);
});

test('failure: blank or non-text errors fall back to "Try again"', () => {
  for (const error of [undefined, null, '', '   ', 42, {}, { message: 7 }, new Error('')]) {
    const c = classifyPaymentError(error, 'XLM');
    assert.equal(c.title, 'Payment failed');
    assert.equal(c.description, 'Try again');
  }
});

test('failure: Error messages are trimmed', () => {
  assert.equal(classifyPaymentError(new Error('  tx_bad_seq  ')).description, 'tx_bad_seq');
});

// ---------------------------------------------------------------- payment flow

function deps(overrides = {}) {
  const calls = { errors: [], successes: [], starts: 0 };
  return {
    calls,
    deps: {
      checkWalletConnection: async () => true,
      requestWalletAccess: async () => true,
      sendPayment: async () => 'f'.repeat(64),
      onStart: () => { calls.starts += 1; },
      onSuccess: (hash) => calls.successes.push(hash),
      onError: (message) => calls.errors.push(message),
      ...overrides,
    },
  };
}

test('success: a confirmed payment reports its hash once', async () => {
  const { calls, deps: d } = deps();
  const r = await executePaymentContract(d, PARAMS);
  assert.equal(r.success, true);
  assert.deepEqual(calls.successes, ['f'.repeat(64)]);
  assert.deepEqual(calls.errors, []);
});

test('validation: a non-pending invoice never opens the wallet', async () => {
  let opened = false;
  const { calls, deps: d } = deps({ checkWalletConnection: async () => { opened = true; return true; } });
  const r = await executePaymentContract(d, { ...PARAMS, invoiceStatus: 'EXPIRED' });
  assert.equal(r.success, false);
  assert.equal(opened, false);
  assert.equal(calls.starts, 0);
});

test('degraded dependency: a throwing wallet check ends with NOT_INSTALLED', async () => {
  const { calls, deps: d } = deps({ checkWalletConnection: async () => { throw new Error('extension crashed'); } });
  const r = await executePaymentContract(d, PARAMS);
  assert.equal(r.error, WALLET_ERRORS.NOT_INSTALLED);
  assert.deepEqual(calls.errors, [WALLET_ERRORS.NOT_INSTALLED]);
});

test('degraded dependency: a throwing access request ends with ACCESS_DENIED', async () => {
  const { deps: d } = deps({ requestWalletAccess: async () => { throw new Error('popup closed'); } });
  assert.equal((await executePaymentContract(d, PARAMS)).error, WALLET_ERRORS.ACCESS_DENIED);
});

test('failure: a string rejection from sendPayment reaches the payer as the toast description', async () => {
  const toasts = [];
  const { calls, deps: d } = deps({
    sendPayment: async () => { throw 'User declined access'; },
    toast: { error: (title, opts) => toasts.push({ title, ...opts }), loading() {} },
  });
  const r = await executePaymentContract(d, PARAMS);
  assert.equal(r.success, false);
  assert.deepEqual(calls.errors, ['Payment failed']);
  assert.equal(toasts.at(-1).description, 'User declined access');
});

test('retry: a failed attempt can be followed by a successful one', async () => {
  let declined = true;
  const { deps: d } = deps({
    sendPayment: async () => {
      if (declined) throw 'User declined access';
      return 'e'.repeat(64);
    },
  });
  assert.equal((await executePaymentContract(d, PARAMS)).success, false);
  declined = false;
  assert.equal((await executePaymentContract(d, PARAMS)).success, true);
});

// ------------------------------------------------------------------ component

const PaymentButton = loadComponent('components/PaymentButton.tsx');
const buttonTag = (props) => renderToHtml(PaymentButton, { ...PARAMS, ...props }).match(/<button[^>]*>/)[0];

test('render: a pending invoice renders an enabled, idle button', () => {
  const tag = buttonTag({});
  assert.doesNotMatch(tag, /\sdisabled=""/);
  assert.match(tag, /aria-busy="false"/);
  assert.match(tag, /data-payment-state="ready"/);
});

test('render: non-pending invoices and missing amounts render a disabled button', () => {
  for (const props of [{ invoiceStatus: 'PAID' }, { invoiceStatus: 'EXPIRED' }, { invoiceStatus: 'CANCELLED' }, { amount: '' }]) {
    assert.match(buttonTag(props), /\sdisabled=""/, JSON.stringify(props));
  }
});

test('wiring: a synchronous ref guard stops two clicks in one tick from starting two payments', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'components', 'PaymentButton.tsx'), 'utf8');
  assert.match(src, /if \(inFlightRef\.current\) return;/);
  assert.match(src, /inFlightRef\.current = true;\s*setLoading\(true\);/);
  assert.match(src, /finally \{\s*inFlightRef\.current = false;/);
  assert.match(src, /catch \(error: unknown\)/);
  assert.match(src, /classifyPaymentError\(error, assetCode\)/);
});

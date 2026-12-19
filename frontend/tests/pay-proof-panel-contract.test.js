/**
 * PayProofPanel contract (issue #164).
 *
 * Covers the pure rules in lib/pay-proof-panel-contract.js (validation,
 * success, failure, retry, degraded dependency), the rendered initial state of
 * the real component, and that the component's buttons are wired through the
 * contract executors rather than calling the raw props.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  PROOF_ERRORS,
  validateProofDownload,
  validateProofEmail,
  classifyProofError,
  executeProofDownload,
  executeProofEmail,
} = require('../lib/pay-proof-panel-contract');
const { loadComponent, renderToHtml } = require('./support/render-tsx');

const PAID = {
  id: 'inv_proof_164',
  amount: 25,
  assetCode: 'XLM',
  status: 'PAID',
  memo: 'QT-PROOF-164',
  customerEmail: 'client@example.com',
  sellerPublicKey: 'GA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJVSGZ',
  createdAt: '2026-01-01T00:00:00.000Z',
  expiresAt: '2026-01-02T00:00:00.000Z',
  paidAt: '2026-01-01T01:00:00.000Z',
  paymentTxHash: 'a'.repeat(64),
};

// ------------------------------------------------------------------ validation

test('validation: PAID invoices allow download and, with an email, email delivery', () => {
  assert.deepEqual(validateProofDownload(PAID), { ok: true });
  assert.deepEqual(validateProofEmail(PAID), { ok: true });
});

test('validation: unpaid, missing or malformed invoices refuse proof with UNPAID', () => {
  for (const invoice of [{ ...PAID, status: 'PENDING' }, { ...PAID, status: 'EXPIRED' }, null, undefined, {}]) {
    const download = validateProofDownload(invoice);
    const email = validateProofEmail(invoice);
    assert.equal(download.ok, false);
    assert.equal(download.code, 'UNPAID');
    assert.equal(email.ok, false);
    assert.equal(email.code, 'UNPAID');
  }
});

test('validation: email without a customer email is refused with NO_EMAIL', () => {
  const r = validateProofEmail({ ...PAID, customerEmail: '' });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'NO_EMAIL');
  assert.equal(r.error, PROOF_ERRORS.NO_EMAIL);
});

// ---------------------------------------------------------- success / failure

test('success: download and email call their handler once', async () => {
  let downloads = 0;
  let emails = 0;
  assert.deepEqual(await executeProofDownload({ onDownload: () => { downloads += 1; } }, PAID), { success: true });
  assert.deepEqual(await executeProofEmail({ onEmail: () => { emails += 1; } }, PAID), { success: true });
  assert.equal(downloads, 1);
  assert.equal(emails, 1);
});

test('validation failure never calls the handler and reports onError', async () => {
  let called = false;
  const reported = [];
  const r = await executeProofEmail(
    { onEmail: () => { called = true; }, onError: (e) => reported.push(e) },
    { ...PAID, customerEmail: undefined }
  );
  assert.equal(called, false);
  assert.equal(r.success, false);
  assert.equal(r.error, PROOF_ERRORS.NO_EMAIL);
  assert.ok(reported[0] instanceof Error);
});

test('failure: a synchronous throw is caught and its message returned', async () => {
  const reported = [];
  const r = await executeProofDownload(
    { onDownload: () => { throw new Error('Pop-up blocked'); }, onError: (e) => reported.push(e) },
    PAID
  );
  assert.deepEqual(r, { success: false, error: 'Pop-up blocked' });
  assert.equal(reported.length, 1);
});

test('degraded dependency: an async rejection is caught and its message returned', async () => {
  const r = await executeProofEmail({ onEmail: async () => { throw new Error('Mail client unavailable'); } }, PAID);
  assert.deepEqual(r, { success: false, error: 'Mail client unavailable' });
});

test('failure: blank or non-Error throws fall back to the stable action message', async () => {
  assert.equal(classifyProofError(new Error(''), 'download'), PROOF_ERRORS.DOWNLOAD_FAILED);
  assert.equal(classifyProofError('   ', 'email'), PROOF_ERRORS.EMAIL_FAILED);
  assert.equal(classifyProofError(undefined, 'email'), PROOF_ERRORS.EMAIL_FAILED);
  assert.equal(classifyProofError({ code: 500 }), PROOF_ERRORS.DOWNLOAD_FAILED);
  assert.equal(classifyProofError('Blocked by browser'), 'Blocked by browser');
  const r = await executeProofDownload({ onDownload: () => { throw new Error(''); } }, PAID);
  assert.equal(r.error, PROOF_ERRORS.DOWNLOAD_FAILED);
});

test('retry: a failed action succeeds on the next attempt', async () => {
  let fail = true;
  const deps = { onDownload: () => { if (fail) throw new Error('Temporary failure'); } };
  assert.equal((await executeProofDownload(deps, PAID)).success, false);
  fail = false;
  assert.equal((await executeProofDownload(deps, PAID)).success, true);
});

test('stable error messages are unchanged', () => {
  assert.equal(PROOF_ERRORS.UNPAID, 'Payment proof is available only after the invoice is paid');
  assert.equal(PROOF_ERRORS.NO_EMAIL, 'Client email is required to send proof');
});

// ------------------------------------------------------------------ component

const PayProofPanel = loadComponent('components/PayProofPanel.tsx');
const render = (invoice) => renderToHtml(PayProofPanel, { invoice, onDownload() {}, onEmail() {} });
// PaymentReceipt renders its own download button first; the panel's controls come last.
const buttonTag = (html, label) =>
  [...html.matchAll(new RegExp(`<button[^>]*aria-label="${label}"[^>]*>`, 'g'))].at(-1)[0];

test('render: a PAID invoice with an email enables both proof actions and shows no alert', () => {
  const html = render(PAID);
  assert.doesNotMatch(buttonTag(html, 'Download Payment Proof PDF'), /disabled/);
  assert.doesNotMatch(buttonTag(html, 'Email proof'), /disabled/);
  assert.doesNotMatch(html, /role="alert"/);
});

test('render: email is disabled when the invoice has no customer email', () => {
  const html = render({ ...PAID, customerEmail: undefined });
  assert.match(buttonTag(html, 'Email proof'), /disabled=""/);
  assert.doesNotMatch(buttonTag(html, 'Download Payment Proof PDF'), /disabled/);
});

test('render: both proof actions are disabled for an unpaid invoice', () => {
  const html = render({ ...PAID, status: 'PENDING' });
  assert.match(buttonTag(html, 'Download Payment Proof PDF'), /disabled=""/);
  assert.match(buttonTag(html, 'Email proof'), /disabled=""/);
});

test('wiring: buttons go through the contract executors, never the raw props', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'components', 'PayProofPanel.tsx'), 'utf8');
  assert.match(src, /from '@\/lib\/pay-proof-panel-contract'/);
  assert.match(src, /executeProofDownload\(\{ onDownload, onError \}, invoice\)/);
  assert.match(src, /executeProofEmail\(\{ onEmail, onError \}, invoice\)/);
  assert.doesNotMatch(src, /onClick=\{onDownload\}/);
  assert.doesNotMatch(src, /onClick=\{onEmail\}/);
  // In-flight guard so a repeat click does not run the action twice.
  assert.match(src, /if \(inFlight\.current\) return;/);
});

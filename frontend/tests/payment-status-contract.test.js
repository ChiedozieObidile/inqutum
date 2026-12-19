/**
 * PaymentStatus contract (issue #168).
 *
 * Covers lib/payment-status-contract.js and the real component's rendered
 * output: titles and descriptions per status, normalisation of API casing,
 * the safe fallback for unknown statuses, live-region semantics, and the
 * explorer-link guard.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  STATUS_DISPLAY,
  KNOWN_STATUSES,
  getStatusDisplayInfo,
  getStatusAccessibilityAttrs,
  explorerTxHash,
  shouldShowExplorerLink,
} = require('../lib/payment-status-contract');
const { loadComponent, renderToHtml } = require('./support/render-tsx');

const TX_HASH = 'd'.repeat(64);

// ---------------------------------------------------------------- display info

test('success: every known status has a title, description, colour and icon', () => {
  assert.deepEqual([...KNOWN_STATUSES].sort(), ['CANCELLED', 'EXPIRED', 'PAID', 'PENDING']);
  for (const status of KNOWN_STATUSES) {
    const info = getStatusDisplayInfo(status);
    assert.equal(info.isUnknown, false);
    assert.equal(info.status, status);
    assert.ok(info.title && info.description && info.icon, status);
    assert.match(info.color, /^text-/);
  }
});

test('validation: API casing and whitespace drift still resolve to the right status', () => {
  assert.equal(getStatusDisplayInfo('paid').title, STATUS_DISPLAY.PAID.title);
  assert.equal(getStatusDisplayInfo('  Expired ').status, 'EXPIRED');
});

test('degraded dependency: unknown or missing statuses fall back to PENDING, never PAID', () => {
  for (const status of ['REFUNDED', '', undefined, null, 42, 'constructor', '__proto__']) {
    const info = getStatusDisplayInfo(status);
    assert.equal(info.isUnknown, true, String(status));
    assert.equal(info.title, STATUS_DISPLAY.PENDING.title);
    assert.notEqual(info.title, STATUS_DISPLAY.PAID.title);
  }
});

test('display info is a copy, so callers cannot mutate the shared table', () => {
  const info = getStatusDisplayInfo('PAID');
  info.title = 'changed';
  assert.equal(STATUS_DISPLAY.PAID.title, 'Payment Successful!');
  assert.ok(Object.isFrozen(STATUS_DISPLAY.PAID));
});

// ---------------------------------------------------------------- a11y / links

test('accessibility: the full card is a polite atomic status region; compact is not', () => {
  assert.deepEqual(getStatusAccessibilityAttrs(false), { role: 'status', 'aria-live': 'polite', 'aria-atomic': 'true' });
  assert.deepEqual(getStatusAccessibilityAttrs(true), {});
});

test('validation: the explorer link needs a non-blank string hash, trimmed', () => {
  assert.equal(explorerTxHash(`  ${TX_HASH}\n`), TX_HASH);
  for (const value of [undefined, null, '', '   ', 1234, true]) {
    assert.equal(explorerTxHash(value), null, String(value));
    assert.equal(shouldShowExplorerLink('PAID', value), false, String(value));
  }
  assert.equal(shouldShowExplorerLink('CANCELLED', TX_HASH), true);
});

// ------------------------------------------------------------------ component

const PaymentStatus = loadComponent('components/PaymentStatus.tsx');
const render = (props) => renderToHtml(PaymentStatus, { status: 'PENDING', ...props });

test('render: each status shows its contract title and description', () => {
  for (const status of KNOWN_STATUSES) {
    const html = render({ status });
    assert.ok(html.includes(STATUS_DISPLAY[status].title), status);
    assert.ok(html.includes(STATUS_DISPLAY[status].description), status);
  }
});

test('render: an unknown status from API drift never shows "Payment Successful!"', () => {
  const html = render({ status: 'REFUNDED' });
  assert.ok(html.includes(STATUS_DISPLAY.PENDING.title));
  assert.ok(!html.includes(STATUS_DISPLAY.PAID.title));
});

test('render: a PAID status with a hash links to the explorer in a new tab, trimmed', () => {
  const html = render({ status: 'PAID', txHash: ` ${TX_HASH} ` });
  assert.match(html, new RegExp(`href="[^"]*/tx/${TX_HASH}"`));
  assert.match(html, /target="_blank" rel="noopener noreferrer"/);
  assert.match(html, /\(opens in a new tab\)/);
});

test('render: a blank or whitespace hash renders no explorer link', () => {
  for (const txHash of [undefined, '', '   ']) {
    assert.doesNotMatch(render({ status: 'PAID', txHash }), /View on Stellar Explorer/, JSON.stringify(txHash));
  }
});

test('render: the full card is a live region with a decorative icon; compact has neither', () => {
  const full = render({ status: 'PAID' });
  assert.match(full, /role="status" aria-live="polite" aria-atomic="true"/);
  assert.match(full, /<svg[^>]*aria-hidden="true"/);
  const compact = render({ status: 'PAID', compact: true });
  assert.doesNotMatch(compact, /role="status"/);
  assert.doesNotMatch(compact, /<svg/);
});

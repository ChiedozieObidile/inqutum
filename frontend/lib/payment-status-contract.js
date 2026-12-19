/**
 * PaymentStatus contract (issue #168).
 *
 * Maps invoice status values to what PaymentStatus renders:
 * - The four statuses (PAID, EXPIRED, CANCELLED, PENDING) have stable title,
 *   description, colour and icon values.
 * - Status is normalised (trimmed, upper-cased) before lookup, so API casing
 *   drift ("paid") still renders the right state.
 * - Unknown or missing values fall back to PENDING with `isUnknown: true`:
 *   the UI never claims a payment succeeded on a value it does not recognise.
 * - The full card is a polite, atomic status region; compact mode (embedded in
 *   the pay-page details) carries no live-region semantics.
 * - The explorer link renders only for a non-blank string txHash, whatever the
 *   status, so a recorded transaction stays inspectable after expiry or
 *   cancellation and the UI never links to an empty transaction.
 */

const STATUS_DISPLAY = Object.freeze({
  PAID: Object.freeze({
    title: 'Payment Successful!',
    description: 'This invoice has been paid.',
    color: 'text-green-600',
    iconColor: 'text-green-500',
    icon: 'check-circle',
  }),
  EXPIRED: Object.freeze({
    title: 'Invoice Expired',
    description: 'The payment window ended. This record remains available for reference.',
    color: 'text-red-600',
    iconColor: 'text-red-500',
    icon: 'x-circle',
  }),
  CANCELLED: Object.freeze({
    title: 'Invoice Cancelled',
    description: 'This invoice has been cancelled.',
    color: 'text-gray-600',
    iconColor: 'text-gray-500',
    icon: 'x-circle',
  }),
  PENDING: Object.freeze({
    title: 'Waiting for Payment',
    description: 'Complete the payment to proceed.',
    color: 'text-yellow-600',
    iconColor: 'text-yellow-500',
    icon: 'clock',
  }),
});

const KNOWN_STATUSES = Object.freeze(Object.keys(STATUS_DISPLAY));

/**
 * @param {unknown} status
 * @returns {string}
 */
function normalizeStatus(status) {
  return typeof status === 'string' ? status.trim().toUpperCase() : '';
}

/**
 * Returns display info for a status, falling back to PENDING for unknown values.
 * @param {unknown} status
 */
function getStatusDisplayInfo(status) {
  const normalized = normalizeStatus(status);
  const info = Object.prototype.hasOwnProperty.call(STATUS_DISPLAY, normalized)
    ? STATUS_DISPLAY[normalized]
    : null;
  if (!info) {
    return { ...STATUS_DISPLAY.PENDING, status: 'PENDING', isUnknown: true };
  }
  return { ...info, status: normalized, isUnknown: false };
}

/**
 * ARIA attributes for the wrapper element.
 * @param {boolean} compact
 */
function getStatusAccessibilityAttrs(compact) {
  if (compact) return {};
  return { role: 'status', 'aria-live': 'polite', 'aria-atomic': 'true' };
}

/**
 * Returns the trimmed hash when an explorer link should render, otherwise null.
 * @param {unknown} txHash
 * @returns {string | null}
 */
function explorerTxHash(txHash) {
  if (typeof txHash !== 'string') return null;
  const trimmed = txHash.trim();
  return trimmed ? trimmed : null;
}

/**
 * @param {unknown} _status
 * @param {unknown} txHash
 * @returns {boolean}
 */
function shouldShowExplorerLink(_status, txHash) {
  return explorerTxHash(txHash) !== null;
}

module.exports = {
  STATUS_DISPLAY,
  KNOWN_STATUSES,
  getStatusDisplayInfo,
  getStatusAccessibilityAttrs,
  explorerTxHash,
  shouldShowExplorerLink,
};

'use strict';

/**
 * Frontend End-to-End Request Correlation ID Helper (#466).
 *
 * Generates and validates safe correlation IDs matching the backend allow-list
 * (`^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$`), propagates `X-Correlation-ID` on
 * outbound requests (preserving the same ID across explicit retry attempts),
 * and extracts authoritative server correlation IDs from responses and errors.
 *
 * Complexity: O(L) time and O(1) space per request (L <= 64).
 */

const CORRELATION_ID_HEADER = 'X-Correlation-ID';
const MAX_CORRELATION_ID_LENGTH = 64;
const CORRELATION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

function isValidCorrelationId(value) {
  if (typeof value !== 'string') return false;
  if (value.length === 0 || value.length > MAX_CORRELATION_ID_LENGTH) return false;
  return CORRELATION_ID_PATTERN.test(value);
}

function generateCorrelationId(prefix = 'web') {
  const safePrefix = /^[A-Za-z0-9]{1,8}$/.test(prefix) ? prefix : 'web';
  const cryptoObj = typeof globalThis !== 'undefined' ? globalThis.crypto : undefined;
  if (cryptoObj && typeof cryptoObj.randomUUID === 'function') {
    return `${safePrefix}-${cryptoObj.randomUUID()}`;
  }
  const timePart = Date.now().toString(36);
  const randPart = Math.random().toString(36).slice(2, 10);
  const randPart2 = Math.random().toString(36).slice(2, 10);
  return `${safePrefix}-${timePart}-${randPart}${randPart2}`.slice(0, MAX_CORRELATION_ID_LENGTH);
}

function readHeaderCaseInsensitive(headers, name) {
  if (!headers || typeof headers !== 'object') return undefined;
  const target = name.toLowerCase();
  if (typeof headers.get === 'function') {
    const val = headers.get(name) ?? headers.get(target);
    return typeof val === 'string' ? val : undefined;
  }
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === target) {
      const value = headers[key];
      return typeof value === 'string' ? value : undefined;
    }
  }
  return undefined;
}

/**
 * Resolves a validated correlation ID from an Axios/fetch error or response object.
 * Precedence: response body `correlationId` > response header > request header.
 */
function extractCorrelationId(source) {
  if (!source || typeof source !== 'object') return undefined;

  const candidates = [
    source.correlationId,
    source.response?.data?.correlationId,
    readHeaderCaseInsensitive(source.response?.headers, 'x-correlation-id'),
    readHeaderCaseInsensitive(source.response?.headers, 'x-request-id'),
    readHeaderCaseInsensitive(source.headers, 'x-correlation-id'),
    readHeaderCaseInsensitive(source.headers, 'x-request-id'),
    readHeaderCaseInsensitive(source.config?.headers, 'x-correlation-id'),
    readHeaderCaseInsensitive(source.config?.headers, 'x-request-id'),
  ];

  for (const candidate of candidates) {
    if (typeof candidate === 'string') {
      const trimmed = candidate.trim();
      if (isValidCorrelationId(trimmed)) return trimmed;
    }
  }
  return undefined;
}

/**
 * Ensures an outbound request config carries a valid `X-Correlation-ID`.
 * Reuses an existing valid header (supporting retry correlation).
 */
function ensureRequestCorrelationId(config) {
  const next = config && typeof config === 'object' ? config : {};
  const headers = next.headers && typeof next.headers === 'object' ? next.headers : {};
  const existing =
    readHeaderCaseInsensitive(headers, 'x-correlation-id') ||
    readHeaderCaseInsensitive(headers, 'x-request-id');

  const trimmed = typeof existing === 'string' ? existing.trim() : '';
  const correlationId = isValidCorrelationId(trimmed) ? trimmed : generateCorrelationId('web');

  if (typeof headers.set === 'function') {
    headers.set(CORRELATION_ID_HEADER, correlationId);
  } else {
    headers[CORRELATION_ID_HEADER] = correlationId;
  }
  next.headers = headers;
  return correlationId;
}

module.exports = {
  CORRELATION_ID_HEADER,
  MAX_CORRELATION_ID_LENGTH,
  isValidCorrelationId,
  generateCorrelationId,
  extractCorrelationId,
  ensureRequestCorrelationId,
};

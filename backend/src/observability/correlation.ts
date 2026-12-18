/**
 * End-to-End Request Correlation ID Management (#466).
 *
 * Security & Architecture:
 *  - Incoming `X-Correlation-ID` / `X-Request-ID` headers are untrusted input.
 *    Every header is validated against a strict allow-list regex and max length
 *    (64 chars) to neutralize CRLF log injection, XSS reflection, and memory DoS.
 *  - Malformed or missing headers are transparently replaced with a server-generated
 *    cryptographically secure UUIDv4-backed identifier.
 *  - `AsyncLocalStorage` propagates the active correlation ID across async
 *    boundaries (service calls, telemetry, audit events, background job enqueues,
 *    worker retries, and downstream Horizon HTTP calls) without parameter drilling.
 *
 * Complexity:
 *  - Validation / normalization: O(L) time, O(1) space (L <= 64).
 *  - Context lookup / propagation: O(1) time, O(1) space per active async scope.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';

export const CORRELATION_ID_HEADER = 'X-Correlation-ID';
export const REQUEST_ID_HEADER = 'X-Request-ID';
export const MAX_CORRELATION_ID_LENGTH = 64;

/**
 * Strict allow-list: must start with alphanumeric and contain only safe URL/log
 * characters (alphanumerics, dot, underscore, colon, hyphen), max 64 chars.
 * Rejects whitespace, control chars (\r, \n), quotes, angle brackets, and slashes.
 */
const CORRELATION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

export type CorrelationSource = 'http' | 'job' | 'cli' | 'internal';

export interface CorrelationContext {
  correlationId: string;
  source: CorrelationSource;
  incomingAccepted?: boolean;
  jobId?: string;
  attempt?: number;
}

export interface NormalizedCorrelationId {
  correlationId: string;
  source: 'incoming' | 'generated';
  rejectedIncoming: boolean;
}

const correlationStorage = new AsyncLocalStorage<CorrelationContext>();

/** Returns true iff `value` is a safe, bounded correlation ID string. */
export function isValidCorrelationId(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (value.length === 0 || value.length > MAX_CORRELATION_ID_LENGTH) return false;
  return CORRELATION_ID_PATTERN.test(value);
}

/** Generates a cryptographically secure, bounded correlation ID (<= 64 chars). */
export function generateCorrelationId(prefix = 'req'): string {
  const safePrefix = /^[A-Za-z0-9]{1,8}$/.test(prefix) ? prefix : 'req';
  return `${safePrefix}-${randomUUID()}`;
}

/**
 * Validates an untrusted incoming correlation ID header or generates a safe replacement.
 * Time: O(L) with L <= 64; Space: O(1).
 */
export function normalizeCorrelationId(
  rawHeader?: unknown,
  prefix = 'req'
): NormalizedCorrelationId {
  if (rawHeader === undefined || rawHeader === null) {
    return {
      correlationId: generateCorrelationId(prefix),
      source: 'generated',
      rejectedIncoming: false,
    };
  }

  const candidate = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
  if (typeof candidate === 'string') {
    const trimmed = candidate.trim();
    if (trimmed.length === 0) {
      return {
        correlationId: generateCorrelationId(prefix),
        source: 'generated',
        rejectedIncoming: false,
      };
    }
    if (isValidCorrelationId(trimmed)) {
      return {
        correlationId: trimmed,
        source: 'incoming',
        rejectedIncoming: false,
      };
    }
  }

  return {
    correlationId: generateCorrelationId(prefix),
    source: 'generated',
    rejectedIncoming: true,
  };
}

/** Runs `fn` inside an AsyncLocalStorage correlation scope. */
export function runWithCorrelationContext<T>(
  context: CorrelationContext,
  fn: () => T
): T {
  const safeId = isValidCorrelationId(context.correlationId)
    ? context.correlationId
    : generateCorrelationId(context.source === 'job' ? 'job' : 'req');
  return correlationStorage.run({ ...context, correlationId: safeId }, fn);
}

/** Returns the active correlation context, or undefined outside a traced scope. */
export function getCorrelationContext(): CorrelationContext | undefined {
  return correlationStorage.getStore();
}

/** Returns the active correlation ID from AsyncLocalStorage, if present. */
export function getCorrelationId(): string | undefined {
  return correlationStorage.getStore()?.correlationId;
}

/**
 * Builds outbound propagation headers (e.g. for downstream services or Horizon)
 * carrying the explicit or active async-context correlation ID.
 */
export function createCorrelationHeaders(explicitCorrelationId?: string): Record<string, string> {
  const id = explicitCorrelationId ?? getCorrelationId();
  if (!id || !isValidCorrelationId(id)) {
    return {};
  }
  return { [CORRELATION_ID_HEADER]: id };
}

const { extractCorrelationId } = require('./correlation');

const LOCAL_API_URL = 'http://localhost:3001/api';
const UNCONFIGURED_API_URL = 'https://configuration.invalid/api';
const OFFLINE_MESSAGE = 'Quittance API is unreachable. Check your connection and try again.';

function parseRetryAfterSeconds(headers, responseData, nowMs = Date.now()) {
  const fromBody = Number(responseData?.retryAfter ?? responseData?.retryAfterSeconds);
  if (Number.isFinite(fromBody) && fromBody > 0) {
    return Math.min(Math.round(fromBody), 3600);
  }
  if (headers && typeof headers === 'object') {
    const rawHeader =
      typeof headers.get === 'function'
        ? headers.get('retry-after')
        : headers['retry-after'] ?? headers['Retry-After'];
    if (typeof rawHeader === 'string' || typeof rawHeader === 'number') {
      const trimmed = String(rawHeader).trim();
      // RFC 9110 §10.2.3: delay-seconds (non-negative integer)
      if (/^\d+$/.test(trimmed)) {
        const parsed = Number(trimmed);
        if (Number.isFinite(parsed) && parsed > 0) {
          return Math.min(Math.round(parsed), 3600);
        }
      } else if (trimmed.length > 0) {
        // RFC 9110 §10.2.3: HTTP-date (e.g. "Wed, 21 Oct 2026 07:28:00 GMT")
        const targetMs = Date.parse(trimmed);
        if (Number.isFinite(targetMs)) {
          const deltaSeconds = Math.ceil((targetMs - nowMs) / 1000);
          if (deltaSeconds > 0) {
            return Math.min(deltaSeconds, 3600);
          }
        }
      }
    }
  }
  return undefined;
}

function readHeader(headers, name) {
  if (!headers || typeof headers !== 'object') return undefined;
  if (typeof headers.get === 'function') {
    const val = headers.get(name);
    return typeof val === 'string' ? val : undefined;
  }
  const target = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === target && typeof headers[key] === 'string') {
      return headers[key];
    }
  }
  return undefined;
}

class ApiUnavailableError extends Error {
  constructor(message = OFFLINE_MESSAGE, cause, options = {}) {
    super(message, { cause });
    this.name = 'ApiUnavailableError';
    this.code = options.code || 'API_UNREACHABLE';
    this.retryable = true;
    this.status = options.status;
    this.correlationId = options.correlationId;
    this.degraded = Boolean(options.degraded);
    this.retryAfterSeconds = options.retryAfterSeconds;
    this.degradedDependency = options.degradedDependency;
    this.degradedCapability = options.degradedCapability;
  }
}

class ApiRequestError extends Error {
  constructor(message, options = {}) {
    super(message, { cause: options.cause });
    this.name = 'ApiRequestError';
    this.code = options.code || 'API_REQUEST_FAILED';
    this.status = options.status;
    this.retryable = Boolean(options.retryable);
    this.category = options.category;
    this.recoveryAction = options.recoveryAction;
    this.remediation = Array.isArray(options.remediation) ? options.remediation : undefined;
    this.correlationId = options.correlationId;
    this.retryAfterSeconds = options.retryAfterSeconds;
  }
}

function resolveApiConfig(configuredUrl, nodeEnv = 'development') {
  const raw = (configuredUrl || '').trim();
  if (!raw) {
    if (nodeEnv !== 'production') {
      return { baseUrl: LOCAL_API_URL, configured: true, error: null };
    }
    return {
      baseUrl: UNCONFIGURED_API_URL,
      configured: false,
      error: 'NEXT_PUBLIC_API_URL is not configured for this deployment.',
    };
  }

  try {
    const url = new URL(raw);
    const path = url.pathname.replace(/\/+$/, '');
    if (!['http:', 'https:'].includes(url.protocol) || !path.endsWith('/api')) {
      throw new Error('URL must be HTTP(S) and end in /api');
    }
    if (nodeEnv === 'production' && url.protocol !== 'https:') {
      throw new Error('Production API URL must use HTTPS');
    }
    url.pathname = path;
    url.search = '';
    url.hash = '';
    return { baseUrl: url.toString().replace(/\/$/, ''), configured: true, error: null };
  } catch (error) {
    return {
      baseUrl: UNCONFIGURED_API_URL,
      configured: false,
      error: `Invalid NEXT_PUBLIC_API_URL: ${error.message}`,
    };
  }
}

function toApiError(error) {
  if (error instanceof ApiUnavailableError || error instanceof ApiRequestError) return error;

  const status = error?.response?.status;
  const responseData = error?.response?.data;
  const responseHeaders = error?.response?.headers;
  const correlationId = extractCorrelationId(error);
  const retryAfterSeconds = parseRetryAfterSeconds(responseHeaders, responseData);
  const degraded =
    responseData?.degraded === true ||
    readHeader(responseHeaders, 'x-degraded-mode') === 'true';
  const degradedDependency = readHeader(responseHeaders, 'x-degraded-dependency');
  const degradedCapability = readHeader(responseHeaders, 'x-degraded-capability');
  const networkFailure =
    !error?.response ||
    ['ERR_NETWORK', 'ECONNABORTED', 'ETIMEDOUT'].includes(error?.code) ||
    Number(status) >= 500;

  if (networkFailure) {
    const safeDegradedMessage =
      degraded && typeof responseData?.error === 'string' && responseData.error.trim()
        ? responseData.error.trim()
        : OFFLINE_MESSAGE;
    return new ApiUnavailableError(safeDegradedMessage, error, {
      code: degraded && typeof responseData?.code === 'string' ? responseData.code : 'API_UNREACHABLE',
      status,
      correlationId,
      degraded,
      retryAfterSeconds,
      degradedDependency,
      degradedCapability,
    });
  }

  return new ApiRequestError(
    responseData?.error || error?.message || 'Quittance API request failed.',
    {
      cause: error,
      code: responseData?.code,
      status,
      retryable:
        typeof responseData?.retryable === 'boolean'
          ? responseData.retryable
          : status === 408 || status === 429,
      category: responseData?.category,
      recoveryAction: responseData?.recoveryAction,
      remediation: responseData?.remediation,
      correlationId,
      retryAfterSeconds,
    }
  );
}

function isApiUnavailableError(error) {
  return error?.code === 'API_UNREACHABLE' || error instanceof ApiUnavailableError;
}

function apiErrorMessage(error, fallback = 'Request failed. Please try again.') {
  return toApiError(error)?.message || fallback;
}

module.exports = {
  LOCAL_API_URL,
  OFFLINE_MESSAGE,
  ApiUnavailableError,
  ApiRequestError,
  resolveApiConfig,
  toApiError,
  isApiUnavailableError,
  apiErrorMessage,
};

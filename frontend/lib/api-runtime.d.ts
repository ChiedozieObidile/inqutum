export interface ApiConfig {
  baseUrl: string;
  configured: boolean;
  error: string | null;
}

export class ApiUnavailableError extends Error {
  code: string;
  retryable: true;
  status?: number;
  correlationId?: string;
  degraded?: boolean;
  retryAfterSeconds?: number;
  degradedDependency?: string;
  degradedCapability?: string;
}

export class ApiRequestError extends Error {
  code: string;
  status?: number;
  retryable: boolean;
  category?: string;
  recoveryAction?: string;
  remediation?: string[];
  correlationId?: string;
  retryAfterSeconds?: number;
}

export const LOCAL_API_URL: string;
export const OFFLINE_MESSAGE: string;
export function resolveApiConfig(configuredUrl?: string, nodeEnv?: string): ApiConfig;
export function toApiError(error: unknown): ApiUnavailableError | ApiRequestError;
export function isApiUnavailableError(error: unknown): boolean;
export function apiErrorMessage(error: unknown, fallback?: string): string;

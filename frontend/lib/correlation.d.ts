export const CORRELATION_ID_HEADER: 'X-Correlation-ID';
export const MAX_CORRELATION_ID_LENGTH: 64;

export function isValidCorrelationId(value: unknown): value is string;
export function generateCorrelationId(prefix?: string): string;
export function extractCorrelationId(source: unknown): string | undefined;
export function ensureRequestCorrelationId(config: Record<string, any>): string;

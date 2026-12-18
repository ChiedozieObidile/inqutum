export type RecoveryPhase = 'healthy' | 'degraded' | 'outage' | 'recovering' | 'recovered';

export type KnownDependency =
  | 'stellar_horizon'
  | 'postgres'
  | 'redis_queue'
  | 'email_provider'
  | 'api';

export interface DependencyRecoveryState {
  readonly phase: RecoveryPhase;
  readonly attempt: number;
  readonly maxAutoRetries: number;
  readonly nextRetryMs: number | null;
  readonly retryAfterSeconds: number;
  readonly dependency: KnownDependency | null;
  readonly correlationId: string | null;
  readonly canAutoRetry: boolean;
}

export type DependencyRecoveryEvent =
  | {
      type: 'OUTAGE_DETECTED';
      dependency?: string;
      retryAfterSeconds?: number;
      correlationId?: string;
    }
  | {
      type: 'DEGRADED_DETECTED';
      dependency?: string;
      retryAfterSeconds?: number;
      correlationId?: string;
    }
  | { type: 'RECOVERY_CHECK_STARTED' }
  | { type: 'RECOVERY_SUCCEEDED' }
  | { type: 'DISMISS_RECOVERED' };

export interface DependencyFallbackNotice {
  readonly dependency: KnownDependency;
  readonly title: string;
  readonly guidance: string;
  readonly availableActions: readonly string[];
  readonly retryAfterSeconds: number;
  readonly correlationId: string | null;
  readonly isDegraded: boolean;
}

export interface RetryDelayOptions {
  attempt?: number;
  retryAfterSeconds?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  jitterRatio?: number;
  random?: () => number;
}

export const RECOVERY_PHASES: readonly RecoveryPhase[];
export const DEFAULT_BASE_DELAY_MS: number;
export const DEFAULT_MAX_DELAY_MS: number;
export const DEFAULT_MAX_AUTO_RETRIES: number;

export function computeRetryDelayMs(options?: RetryDelayOptions): number;
export function initialDependencyRecoveryState(): DependencyRecoveryState;
export function nextDependencyRecoveryState(
  previous: DependencyRecoveryState | undefined,
  event: DependencyRecoveryEvent | null | undefined,
  options?: RetryDelayOptions & { maxAutoRetries?: number }
): DependencyRecoveryState;
export function authorizeDependencyControl(actor?: {
  role?: string;
  hasOperatorToken?: boolean;
}): { allowed: boolean; code: string; message: string | null };
export function resolveDependencyFallbackNotice(input?: {
  error?: unknown;
  dependency?: string;
  retryAfterSeconds?: number;
  degraded?: boolean;
  correlationId?: string;
}): DependencyFallbackNotice;

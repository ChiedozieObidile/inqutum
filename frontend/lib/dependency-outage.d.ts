export type OutageMode = 'defer' | 'serve_stale' | 'refuse';
export type RecoveryPhase = 'idle' | 'waiting' | 'retrying' | 'recovered' | 'exhausted';

export interface OutageInput {
  status?: number;
  code?: string;
  retryAfterSeconds?: number;
  retryAfterHeader?: string;
  serverMessage?: string;
}

export interface OutageViewModel {
  status: number;
  code: string | null;
  mode: OutageMode;
  title: string;
  message: string;
  keepWork: boolean;
  autoRetry: boolean;
  retryAfterSeconds: number;
  canRetry: boolean;
  role: 'status' | 'alert';
}

export interface RecoveryState {
  phase: RecoveryPhase;
  retryAfterSeconds: number;
  attempts: number;
  mode: OutageMode;
}

export type RecoveryAction =
  | { type: 'OUTAGE_DETECTED'; viewModel: OutageViewModel }
  | { type: 'TICK'; seconds?: number }
  | { type: 'RETRY_REQUESTED' }
  | { type: 'RETRY_SUCCEEDED' }
  | { type: 'RETRY_FAILED'; viewModel?: OutageViewModel }
  | { type: 'RESET' };

export declare const MAX_RETRY_SECONDS: number;
export declare const MAX_AUTO_ATTEMPTS: number;
export declare const OUTAGE_FALLBACKS: Readonly<Record<string, { mode: OutageMode; title: string; message: string; keepWork: boolean }>>;
export declare const INITIAL_RECOVERY_STATE: RecoveryState;
export function parseRetryAfter(value: unknown, now?: number): number;
export function resolveOutageViewModel(input?: OutageInput, now?: number): OutageViewModel;
export function nextRecoveryState(state?: RecoveryState, action?: RecoveryAction): RecoveryState;

'use client';

import { useCallback, useEffect, useReducer } from 'react';

import {
  MAX_AUTO_ATTEMPTS,
  nextRecoveryState,
  resolveOutageViewModel,
  type OutageInput,
  type OutageViewModel,
  type RecoveryAction,
  type RecoveryState,
} from '@/lib/dependency-outage';

interface DependencyOutageNoticeProps extends OutageInput {
  /** Called when the user (or the bounded auto-retry) asks to try again. */
  onRetry?: () => void | Promise<void>;
  className?: string;
}

const INITIAL = nextRecoveryState(undefined, {
  type: 'OUTAGE_DETECTED',
  viewModel: resolveOutageViewModel({}),
});

/**
 * Fallback + recovery notice for a degraded dependency (#415).
 *
 * Renders the safe copy for the backend's degradation code, counts down the
 * Retry-After hint, and retries bounded times before handing control back to
 * the user. Secrets and raw server messages never reach this component.
 */
export default function DependencyOutageNotice({
  onRetry,
  className = '',
  ...input
}: DependencyOutageNoticeProps) {
  const view: OutageViewModel = resolveOutageViewModel(input);
  const [state, dispatch] = useReducer(
    (current: RecoveryState, action: RecoveryAction) =>
      nextRecoveryState(current, action),
    INITIAL
  );

  // A new outage (different code/status/hint) restarts the recovery cycle.
  useEffect(() => {
    dispatch({ type: 'OUTAGE_DETECTED', viewModel: view });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view.code, view.status, view.mode, view.retryAfterSeconds]);

  // One tick per second while waiting; the reducer floors at zero.
  useEffect(() => {
    if (state.phase !== 'waiting' || state.retryAfterSeconds <= 0) return;
    const timer = setInterval(() => dispatch({ type: 'TICK' }), 1000);
    return () => clearInterval(timer);
  }, [state.phase, state.retryAfterSeconds]);

  const retry = useCallback(async () => {
    if (state.phase !== 'waiting') return;
    if (state.retryAfterSeconds > 0 && state.mode !== 'defer') return;
    if (state.attempts >= MAX_AUTO_ATTEMPTS) return;

    dispatch({ type: 'RETRY_REQUESTED' });
    try {
      await onRetry?.();
      dispatch({ type: 'RETRY_SUCCEEDED' });
    } catch {
      // The hint may have changed; a conservative short wait avoids a storm.
      dispatch({
        type: 'RETRY_FAILED',
        viewModel: resolveOutageViewModel({ status: 503, retryAfterSeconds: 10 }),
      });
    }
  }, [onRetry, state.attempts, state.mode, state.phase, state.retryAfterSeconds]);

  // Deferrals retry themselves once the hint expires, bounded by the reducer.
  useEffect(() => {
    if (!onRetry || !view.autoRetry) return;
    if (state.phase !== 'waiting' || state.retryAfterSeconds > 0) return;
    if (state.attempts >= MAX_AUTO_ATTEMPTS) return;
    const timer = setTimeout(() => void retry(), 0);
    return () => clearTimeout(timer);
  }, [onRetry, retry, state.attempts, state.phase, state.retryAfterSeconds, view.autoRetry]);

  const retryDisabled =
    state.phase === 'retrying' ||
    state.phase === 'exhausted' ||
    (state.phase === 'waiting' && state.retryAfterSeconds > 0 && state.mode !== 'defer');

  return (
    <section
      role={view.role}
      aria-live={view.role === 'alert' ? 'assertive' : 'polite'}
      aria-label={view.title}
      className={`rounded-2xl border p-4 ${
        view.mode === 'refuse'
          ? 'border-red-200 bg-red-50 text-red-950'
          : 'border-amber-200 bg-amber-50 text-amber-950'
      } ${className}`}
    >
      <h2 className="font-semibold">{view.title}</h2>
      <p className="mt-1 text-sm">{view.message}</p>
      {view.keepWork && (
        <p className="mt-1 text-sm font-medium">Your work has not been lost.</p>
      )}

      {state.phase === 'waiting' && state.retryAfterSeconds > 0 && (
        <p className="mt-2 text-xs" aria-live="off">
          {state.mode === 'defer' ? 'Retrying automatically in' : 'You can retry in'}{' '}
          {state.retryAfterSeconds}s.
        </p>
      )}
      {state.phase === 'retrying' && <p className="mt-2 text-xs">Retrying…</p>}
      {state.phase === 'recovered' && (
        <p className="mt-2 text-xs font-medium">Connection restored.</p>
      )}
      {state.phase === 'exhausted' && (
        <p className="mt-2 text-xs">
          Still unavailable. Please wait a moment and try again.
        </p>
      )}

      {onRetry && state.phase !== 'recovered' && (
        <button
          type="button"
          onClick={() => void retry()}
          aria-disabled={retryDisabled}
          disabled={retryDisabled}
          className="mt-3 rounded-lg border border-current px-3 py-1.5 text-sm font-medium disabled:opacity-60"
        >
          Try again
        </button>
      )}
    </section>
  );
}

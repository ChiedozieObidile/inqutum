'use client';

import { useRef, useState, type FormEvent } from 'react';
import { Loader2 } from 'lucide-react';
import { Boundary } from './Boundary';
import { PAY_FOCUS_IDS } from '@/lib/pay-status-a11y';
import { classifyVerifyError } from '@/lib/pay-verify-panel-contract';

interface PayVerifyPanelProps {
  txHash: string;
  verifying: boolean;
  /** Last verification failure, shown inline and linked to the input. */
  error: string | null;
  onChange: (value: string) => void;
  /** Resolves true when the transaction verified. */
  onVerify: () => Promise<boolean>;
}

/*
 * Contract (issue #165), shared with lib/pay-verify-panel-contract.js:
 * - Hash format and API rejections stay owned by the page (`error` prop), so
 *   the wording matches the rest of the pay flow.
 * - Degraded dependency: if onVerify throws or rejects instead of resolving
 *   false, the panel classifies it (service unavailable vs. not verified),
 *   shows it inline and keeps the form usable. It never becomes an unhandled
 *   rejection.
 * - Any failure moves focus back to the hash input so the payer can retry.
 * - A second submit while one is in flight is ignored, even before the page
 *   has flipped `verifying` (e.g. a fast double Enter).
 * - Editing the hash clears the panel's own error.
 */
function PayVerifyPanel({
  txHash,
  verifying,
  error: pageError,
  onChange,
  onVerify: verifyTransaction,
}: PayVerifyPanelProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const inFlight = useRef(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const error = pageError ?? localError;

  // Resolves false instead of rejecting, so a throwing dependency is a normal failure.
  const onVerify = async (): Promise<boolean> => {
    try {
      return await verifyTransaction();
    } catch (failure) {
      setLocalError(classifyVerifyError(failure));
      return false;
    }
  };

  // A form so Enter in the hash field submits, as it does in every other form.
  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (verifying) return;
    if (inFlight.current) return;
    inFlight.current = true;
    setLocalError(null);
    try {
      if (!(await onVerify())) inputRef.current?.focus();
    } finally {
      inFlight.current = false;
    }
  };

  return (
    <section aria-labelledby="verify-title" className="card">
      <h3 id="verify-title" className="text-lg font-semibold text-center mb-4">Already paid? Verify your transaction</h3>
      <form onSubmit={handleSubmit} noValidate>
        <p id="tx-hash-hint" className="text-sm text-gray-600 text-center mb-2">Enter the 64-character Stellar transaction hash.</p>
        <div className="flex items-center gap-2 mb-2">
          <input
            ref={inputRef}
            id={PAY_FOCUS_IDS.verifyInput}
            aria-label="Transaction hash"
            aria-invalid={Boolean(error)}
            aria-describedby={error ? `tx-hash-hint ${PAY_FOCUS_IDS.verifyError}` : 'tx-hash-hint'}
            value={txHash}
            onChange={(event) => {
              setLocalError(null);
              onChange(event.target.value);
            }}
            maxLength={64}
            className="input flex-1"
          />
          {/* aria-disabled, not disabled: some browsers (Chromium) move focus to <body> when the focused button is disabled. */}
          <button type="submit" aria-disabled={verifying} aria-busy={verifying} className="btn btn-primary flex items-center gap-2">
            {verifying && <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />}
            {verifying ? 'Verifying...' : 'Verify'}
          </button>
        </div>
        {error && (
          <p id={PAY_FOCUS_IDS.verifyError} className="field-error text-center mb-2">
            {error}
          </p>
        )}
      </form>
      <p className="text-xs text-gray-500 text-center">Manual verification remains available for QR and external-wallet payments.</p>
    </section>
  );
}

export default function BoundaryWrappedPayVerifyPanel(props: PayVerifyPanelProps) {
  return (
    <Boundary name="PayVerifyPanel" fallbackMessage="Failed to load verification panel">
      <PayVerifyPanel {...props} />
    </Boundary>
  );
}

'use client';

import { useState, useCallback, useRef } from 'react';
import { FileText, Mail, AlertTriangle } from 'lucide-react';
import PaymentReceipt from './PaymentReceipt';
import type { PayPageInvoice } from './pay-page.types';
import { PAY_FOCUS_IDS } from '@/lib/pay-status-a11y';
import { executeProofDownload, executeProofEmail } from '@/lib/pay-proof-panel-contract';

interface PayProofPanelProps {
  invoice: PayPageInvoice;
  /** May be async; a rejection is shown inline instead of escaping as an unhandled error. */
  onDownload: () => void | Promise<void>;
  /** May be async; a rejection is shown inline instead of escaping as an unhandled error. */
  onEmail: () => void | Promise<void>;
  onError?: (error: Error) => void;
}

type ProofAction = 'download' | 'email';

/*
 * Contract (issue #164), shared with lib/pay-proof-panel-contract.js:
 * - Both buttons run through the contract executors, so a sync throw or an
 *   async rejection from onDownload/onEmail becomes an inline alert plus an
 *   onError call, never an uncaught error that leaves the payer stuck.
 * - Proof actions are refused unless the invoice is PAID; email also needs a
 *   customer email. Each button is disabled in exactly the cases the
 *   contract would refuse.
 * - One action runs at a time; repeat clicks while it is in flight are ignored.
 * - Retrying either action clears the previous error first.
 */
export default function PayProofPanel({ invoice, onDownload, onEmail, onError }: PayProofPanelProps) {
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<ProofAction | null>(null);
  const inFlight = useRef(false);

  const run = useCallback(
    async (action: ProofAction) => {
      if (inFlight.current) return;
      inFlight.current = true;
      setPending(action);
      setError(null);
      try {
        const result =
          action === 'download'
            ? await executeProofDownload({ onDownload, onError }, invoice)
            : await executeProofEmail({ onEmail, onError }, invoice);
        if (!result.success && result.error) setError(result.error);
      } finally {
        inFlight.current = false;
        setPending(null);
      }
    },
    [invoice, onDownload, onEmail, onError]
  );

  const isPaid = invoice.status === 'PAID';
  const canEmail = isPaid && Boolean(invoice.customerEmail);

  return (
    // tabIndex -1: receives focus programmatically when a payment settles and the pay controls unmount.
    <section id={PAY_FOCUS_IDS.proof} tabIndex={-1} aria-label="Payment proof" className="space-y-4">
      <PaymentReceipt invoice={invoice} />

      {error && (
        <div role="alert" className="card bg-red-50 border border-red-200 p-4 flex gap-3">
          <AlertTriangle className="w-5 h-5 text-red-600 flex-shrink-0" aria-hidden="true" />
          <div className="text-sm">
            <p className="font-semibold text-red-900">Error</p>
            <p className="text-red-800 text-xs mt-1">{error}</p>
          </div>
        </div>
      )}

      <div className="card flex gap-2 print:hidden">
        <button
          type="button"
          onClick={() => void run('download')}
          disabled={!isPaid}
          aria-busy={pending === 'download'}
          className="btn btn-primary flex-1 flex items-center justify-center gap-2 focus-visible:ring-2 focus-visible:ring-cyan-500 focus-visible:ring-offset-2"
          aria-label="Download Payment Proof PDF"
          aria-haspopup="dialog"
        >
          <FileText className="w-4 h-4" aria-hidden="true" /> Download Proof
        </button>
        <button
          type="button"
          onClick={() => void run('email')}
          disabled={!canEmail}
          aria-busy={pending === 'email'}
          className="btn btn-outline px-4"
          aria-label="Email proof"
        >
          <Mail className="w-4 h-4" aria-hidden="true" />
        </button>
      </div>
    </section>
  );
}

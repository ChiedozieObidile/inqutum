'use client';

import { CheckCircle, XCircle, Clock } from 'lucide-react';
import { getExplorerTransactionUrl } from '@/lib/stellar';
import {
  getStatusDisplayInfo,
  getStatusAccessibilityAttrs,
  explorerTxHash,
  type PaymentStatusIcon,
} from '@/lib/payment-status-contract';
import { Boundary } from './Boundary';

interface PaymentStatusProps {
  status: 'PENDING' | 'PAID' | 'EXPIRED' | 'CANCELLED';
  txHash?: string;
  /** Removes the large card/icon treatment when embedded in payment details. */
  compact?: boolean;
}

const STATUS_ICONS: Record<PaymentStatusIcon, typeof CheckCircle> = {
  'check-circle': CheckCircle,
  'x-circle': XCircle,
  clock: Clock,
};

/*
 * Contract (issue #168), shared with lib/payment-status-contract.js:
 * - Title, description, colour and icon come from STATUS_DISPLAY, so the
 *   component and its regression tests cannot drift.
 * - Status is normalised first, so API casing drift ("paid") renders the
 *   right state. An unrecognised value renders the PENDING treatment and
 *   never claims the payment succeeded.
 * - The full card is a polite atomic status region; compact mode is not.
 * - The explorer link renders only for a non-blank string txHash.
 */
function PaymentStatus({ status, txHash, compact = false }: PaymentStatusProps) {
  const statusInfo = getStatusDisplayInfo(status);
  const Icon = STATUS_ICONS[statusInfo.icon];
  const linkHash = explorerTxHash(txHash);

  return (
    <div
      className={compact ? 'pay-status-compact text-center' : 'card text-center'}
      {...getStatusAccessibilityAttrs(compact)}
    >
      <div className="flex flex-col items-center gap-4">
        {!compact && <Icon className={`w-16 h-16 ${statusInfo.iconColor}`} aria-hidden="true" />}

        <div>
          <h2 className={`text-2xl font-bold ${statusInfo.color}`}>
            {statusInfo.title}
          </h2>
          <p className="text-gray-600 mt-2">{statusInfo.description}</p>
        </div>

        {linkHash && (
          <a
            href={getExplorerTransactionUrl(linkHash)}
            target="_blank"
            rel="noopener noreferrer"
            className="btn btn-outline mt-4"
          >
            View on Stellar Explorer
            <span className="sr-only"> (opens in a new tab)</span>
          </a>
        )}
      </div>
    </div>
  );
}

export default function BoundaryWrappedPaymentStatus(props: PaymentStatusProps) {
  return (
    <Boundary name="PaymentStatus" fallbackMessage="Failed to load payment status">
      <PaymentStatus {...props} />
    </Boundary>
  );
}

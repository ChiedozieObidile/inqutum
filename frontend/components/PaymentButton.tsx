'use client';

import { useRef, useState } from 'react';
import { sendPayment, checkWalletConnection, requestWalletAccess } from '@/lib/stellar';
import { toast } from 'sonner';
import { Wallet, Loader2 } from 'lucide-react';
import { invoiceApi } from '@/lib/api';
import { showFreighterInstallPrompt } from '@/components/FreighterInstallPrompt';
import { describeVerifyError } from '@/lib/payment-page-state';
import {
  WALLET_ERRORS,
  validatePaymentRequest,
  classifyPaymentError,
} from '@/lib/payment-button-contract';

interface PaymentButtonProps {
  destination: string;
  amount: string;
  memo: string;
  assetCode?: string;
  assetIssuer?: string;
  invoiceId?: string;
  payerName?: string;
  payerEmail?: string;
  invoiceStatus?: 'PENDING' | 'PAID' | 'EXPIRED' | 'CANCELLED';
  /** Fired when the payer commits to paying, before the wallet is opened. */
  onStart?: () => void;
  onSuccess?: (txHash: string) => void;
  /** Fired when the attempt ends without a confirmed payment. */
  onError?: (message: string) => void;
}

const PAY_TOAST_ID = 'payment-flow';

export default function PaymentButton({
  destination,
  amount,
  memo,
  assetCode = 'XLM',
  assetIssuer,
  invoiceId,
  payerName,
  payerEmail,
  invoiceStatus = 'PENDING',
  onStart,
  onSuccess,
  onError,
}: PaymentButtonProps) {
  const [loading, setLoading] = useState(false);
  // `loading` only updates on the next render, so two clicks in the same tick
  // could both start a payment. The ref closes that window synchronously.
  const inFlightRef = useRef(false);

  const handlePayment = async () => {
    if (loading) return;
    if (inFlightRef.current) return;

    const validation = validatePaymentRequest({
      destination,
      amount,
      memo,
      assetCode,
      invoiceStatus,
      payerName,
      payerEmail,
    });
    if (!validation.ok) {
      toast.error(validation.error);
      onError?.(validation.error);
      return;
    }

    inFlightRef.current = true;
    setLoading(true);
    onStart?.();

    try {
      let freighterInstalled = false;
      try {
        freighterInstalled = await checkWalletConnection();
      } catch {
        freighterInstalled = false;
      }
      if (!freighterInstalled) {
        showFreighterInstallPrompt();
        toast.info('Non-Freighter wallet? Use the QR code or manual payment details below.', {
          duration: 8000,
        });
        onError?.(WALLET_ERRORS.NOT_INSTALLED);
        return;
      }

      let allowed = false;
      try {
        allowed = await requestWalletAccess();
      } catch {
        allowed = false;
      }
      if (!allowed) {
        toast.error(WALLET_ERRORS.ACCESS_DENIED);
        onError?.(WALLET_ERRORS.ACCESS_DENIED);
        return;
      }

      toast.loading('Confirm in wallet...', { id: PAY_TOAST_ID });
      const txHash = await sendPayment(destination, amount, memo, assetCode, assetIssuer);

      if (invoiceId) {
        toast.loading('Verifying payment...', { id: PAY_TOAST_ID });
        try {
          await invoiceApi.verify(invoiceId, txHash, validation.payer);
          toast.success('Payment verified', {
            id: PAY_TOAST_ID,
            description: `TX: ${txHash.slice(0, 8)}...${txHash.slice(-8)}`,
          });
        } catch (error) {
          // The payment is on the ledger even though verification did not
          // complete, so this is a warning and the flow still reports success.
          console.error('Verification failed:', error);
          // Surface the shared rejection message rather than a generic warning.
          toast.warning('Payment sent but verification failed', {
            id: PAY_TOAST_ID,
            description: describeVerifyError(error, 'Refresh the page or wait for status to update'),
          });
        }
      } else {
        toast.success('Payment successful', {
          id: PAY_TOAST_ID,
          description: `TX: ${txHash.slice(0, 8)}...${txHash.slice(-8)}`,
        });
      }

      onSuccess?.(txHash);
    } catch (error: unknown) {
      // classifyPaymentError keeps string rejections (Freighter's usual shape)
      // as well as Error messages, so the payer sees why the attempt failed.
      const { title, description, duration } = classifyPaymentError(error, assetCode);
      toast.error(title, {
        id: PAY_TOAST_ID,
        description,
        duration,
      });
      onError?.(title);
    } finally {
      inFlightRef.current = false;
      setLoading(false);
    }
  };

  return (
    <button
      type="button"
      onClick={handlePayment}
      // While a payment is in flight the button stays focusable (aria-disabled, guarded in
      // handlePayment); `disabled` makes some browsers (Chromium) move focus to <body>.
      disabled={!destination || !amount || invoiceStatus !== 'PENDING'}
      aria-disabled={loading}
      aria-busy={loading}
      data-payment-state={loading ? 'processing' : 'ready'}
      className="btn btn-primary w-full flex items-center justify-center gap-2 text-lg py-4"
    >
      {loading ? (
        <>
          <Loader2 className="w-6 h-6 animate-spin" aria-hidden="true" />
          Processing...
        </>
      ) : (
        <>
          <Wallet className="w-6 h-6" aria-hidden="true" />
          Pay with Freighter
        </>
      )}
    </button>
  );
}

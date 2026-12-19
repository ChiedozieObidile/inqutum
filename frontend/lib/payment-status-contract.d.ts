export type KnownPaymentStatus = 'PAID' | 'EXPIRED' | 'CANCELLED' | 'PENDING';
export type PaymentStatusIcon = 'check-circle' | 'x-circle' | 'clock';

export interface StatusDisplay {
  readonly title: string;
  readonly description: string;
  readonly color: string;
  readonly iconColor: string;
  readonly icon: PaymentStatusIcon;
}

export declare const STATUS_DISPLAY: Readonly<Record<KnownPaymentStatus, StatusDisplay>>;
export declare const KNOWN_STATUSES: readonly KnownPaymentStatus[];

export function getStatusDisplayInfo(
  status: unknown
): StatusDisplay & { status: KnownPaymentStatus; isUnknown: boolean };

export function getStatusAccessibilityAttrs(
  compact: boolean
): { role?: 'status'; 'aria-live'?: 'polite'; 'aria-atomic'?: 'true' };

export function explorerTxHash(txHash: unknown): string | null;
export function shouldShowExplorerLink(status: unknown, txHash: unknown): boolean;

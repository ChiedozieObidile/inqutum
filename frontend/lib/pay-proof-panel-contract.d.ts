export declare const PROOF_ERRORS: {
  readonly NO_EMAIL: 'Client email is required to send proof';
  readonly UNPAID: 'Payment proof is available only after the invoice is paid';
  readonly DOWNLOAD_FAILED: 'Failed to download proof';
  readonly EMAIL_FAILED: 'Failed to send email';
};

export type ProofValidationResult = { ok: true } | { ok: false; error: string; code: string };

export interface ProofInvoiceLike {
  status?: unknown;
  customerEmail?: unknown;
}

export function validateProofDownload(invoice: ProofInvoiceLike | null | undefined): ProofValidationResult;
export function validateProofEmail(invoice: ProofInvoiceLike | null | undefined): ProofValidationResult;
export function classifyProofError(error: unknown, action?: 'download' | 'email'): string;

export interface ProofExecutionResult {
  success: boolean;
  error?: string;
}

export function executeProofDownload(
  deps: { onDownload: () => Promise<void> | void; onError?: (error: Error) => void },
  invoice: ProofInvoiceLike | null | undefined
): Promise<ProofExecutionResult>;

export function executeProofEmail(
  deps: { onEmail: () => Promise<void> | void; onError?: (error: Error) => void },
  invoice: ProofInvoiceLike | null | undefined
): Promise<ProofExecutionResult>;

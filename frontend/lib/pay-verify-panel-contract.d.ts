export declare const TX_HASH_LENGTH: 64;

export declare const VERIFY_ERRORS: {
  readonly EMPTY: 'Transaction hash is required';
  readonly WRONG_LENGTH: string;
  readonly INVALID_CHARS: 'Transaction hash must contain only hex characters (0-9, a-f)';
  readonly VERIFY_FAILED: 'Transaction could not be verified. Check the hash and try again.';
  readonly NETWORK: 'Verification service unavailable. Try again later.';
};

export declare const NETWORK_ERROR_FRAGMENTS: readonly string[];

export function validateTxHash(
  hash: unknown
): { ok: true; hash: string } | { ok: false; error: string; code: string };

export function classifyVerifyError(error: unknown): string;

export function executeVerifyContract(
  deps: { onVerify: () => Promise<boolean>; onError?: (message: string) => void },
  txHash: string
): Promise<{ success: boolean; error?: string; shouldFocusInput?: boolean }>;

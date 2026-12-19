# Pay-page component contracts

Issues #164, #165, #166 and #168 cover the four components a payer uses to pay,
verify and collect proof. Each component's rules live in a plain-JS module under
`frontend/lib/`, with a `.d.ts` file, and the component imports that module. So
the unit tests and the shipped UI run the same code.

| Component | Contract module | Tests |
|-----------|-----------------|-------|
| `PayProofPanel` | `lib/pay-proof-panel-contract.js` | `tests/pay-proof-panel-contract.test.js` |
| `PayVerifyPanel` | `lib/pay-verify-panel-contract.js` | `tests/pay-verify-panel-contract.test.js` |
| `PaymentButton` | `lib/payment-button-contract.js` | `tests/payment-button.test.js`, `tests/payment-button-contract-hardening.test.js` |
| `PaymentStatus` | `lib/payment-status-contract.js` | `tests/payment-status-contract.test.js` |

The tests render the real components to static markup through
`tests/support/render-tsx.js`, which compiles `.tsx` with the project's own
TypeScript and uses `react-dom/server`. No new dependencies are needed. No
component here accepts a secret key or signs anything. Signing stays in
Freighter, behind `sendPayment`.

## PayProofPanel (#164)

| Case | Behaviour |
|------|-----------|
| Success | Download and Email each call their handler once. No alert is shown. |
| Validation | Both actions need `status === 'PAID'`. Email also needs `customerEmail`. A button is disabled exactly when the contract would refuse. Messages: `PROOF_ERRORS.UNPAID`, `PROOF_ERRORS.NO_EMAIL`. |
| Failure | A synchronous throw or an async rejection from the handler shows an inline `role="alert"` and calls `onError(Error)`. It never escapes uncaught. A blank message falls back to "Failed to download proof" / "Failed to send email". |
| Retry | The next attempt clears the previous error first. A click while an action is in flight is ignored (`aria-busy` is set on that button). |

## PayVerifyPanel (#165)

| Case | Behaviour |
|------|-----------|
| Validation | Hash format and API rejections stay owned by the page (`error` prop), so the wording is unchanged. The input gets `aria-invalid` and `aria-describedby` pointing at the error. |
| Retry | Any failure returns focus to the hash input. A second submit before the first one settles is ignored, even before the page sets `verifying`. Editing the hash clears the panel's own error. |
| Degraded dependency | If `onVerify` throws or rejects, `classifyVerifyError` picks the message. Outages (`fetch failed`, `Failed to fetch`, `timed out`, `timeout`, `unavailable`, `network`, `ECONNREFUSED`, `ECONNRESET`, `ENOTFOUND`) show `VERIFY_ERRORS.NETWORK`, and anything else shows `VERIFY_ERRORS.VERIFY_FAILED`. The form stays usable. |

## PaymentButton (#166)

| Case | Behaviour |
|------|-----------|
| Validation | `validatePaymentRequest` runs before the wallet is touched. Non-`PENDING` invoices render a disabled button. |
| Retry | Two clicks in the same tick start only one attempt, through a synchronous ref guard (`loading` only updates on the next render). |
| Degraded dependency | No Freighter, or a throwing wallet check, gives `WALLET_ERRORS.NOT_INSTALLED`. A denied or throwing access request gives `WALLET_ERRORS.ACCESS_DENIED`. |
| Failure | `classifyPaymentError` keeps the message from both `Error` objects and string rejections (Freighter's usual shape), trimmed. A blank or non-text error falls back to "Try again". Trustline errors for non-XLM assets get the `<ASSET> trustline required` title in either shape. |

## PaymentStatus (#168)

| Case | Behaviour |
|------|-----------|
| Success | Title, description, colour and icon come from `STATUS_DISPLAY`. |
| Validation | Status is trimmed and upper-cased before lookup, so `"paid"` renders as PAID. The explorer link renders only for a non-blank string `txHash`, whatever the status, and uses the trimmed hash. |
| Degraded dependency | An unknown status renders the PENDING treatment. It never shows "Payment Successful!". |
| Accessibility | The full card is `role="status"`, `aria-live="polite"`, `aria-atomic="true"`, with a decorative (`aria-hidden`) icon. Compact mode has no live region and no icon. The explorer link says it opens in a new tab. |

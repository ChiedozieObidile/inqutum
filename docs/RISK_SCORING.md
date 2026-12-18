# Explainable invoice risk scoring

Issue #550. Code: `backend/src/ops/risk-scoring.ts`, route in
`backend/src/routes/risk.routes.ts`, tests in `backend/tests/risk-scoring.test.ts`.

## What it does

`scoreInvoiceRisk` scores one invoice from 0 to 100 and lists every signal that
contributed. Each signal has fixed points and a plain-language reason, so the
score can be explained in full. The function is pure: the same invoice, context
and time always give the same result.

The score is advisory. It does not block payments, change invoice state or
notify anyone.

## Signals

| Id | Points | Fires when |
| --- | --- | --- |
| `high_value` | 20 | Amount is at or above 10,000 |
| `prior_rejections` | 15 per rejection, max 30 | The caller reports rejected payments for the invoice |
| `unpaid_near_expiry` | 15 | Status is `PENDING` and it expires within 60 minutes |
| `stale_unpaid` | 10 | Status is `PENDING` and it was created more than 24 hours ago |
| `paid_without_payer` | 25 | Status is `PAID` and no payer wallet is recorded |
| `missing_memo` | 10 | Memo is empty or only whitespace |
| `asset_without_issuer` | 15 | Asset is not `XLM` and has no issuer |

The total is the sum of the fired signals, capped at 100.

## Levels

| Level | Score |
| --- | --- |
| `low` | 0 to 24 |
| `medium` | 25 to 49 |
| `high` | 50 to 74 |
| `critical` | 75 to 100 |

Weights, thresholds and level floors are exported as `RISK_WEIGHTS`,
`RISK_THRESHOLDS` and `RISK_LEVEL_FLOORS`. Changing any of them changes
existing scores, so update this document and the tests together.

## API

```
GET /api/risk/invoices/:id?recipient=<G...>&rejections=<n>
```

- `recipient` is required and must be a Stellar public key. It uses the same
  wallet-as-identity model as the invoice and notification routes.
- `rejections` is optional. It is a non-negative integer, default `0`. The
  server does not count rejections itself yet, so callers that know the count
  pass it in.
- Responses: `200` with the assessment; `400` for a bad `recipient` or
  `rejections`; `404` (`INVOICE_NOT_FOUND`) when the invoice is missing or
  belongs to another wallet. The two `404` cases look the same, so ids cannot be
  probed; `500` if storage fails.

Example response body (inside the standard success envelope):

```json
{
  "invoiceId": "inv-1",
  "score": 25,
  "level": "medium",
  "signals": [
    { "id": "high_value", "points": 20, "reason": "Amount 12000 is at or above the 10000 high-value threshold." },
    { "id": "missing_memo", "points": 10, "reason": "No memo, so incoming payments cannot be matched reliably." }
  ],
  "evaluatedAt": "2026-06-01T12:00:00.000Z"
}
```

## Edge cases

- **Expired, paid or cancelled invoices** skip the time signals. Their age is
  not a risk once they are no longer pending.
- **Rejection counts** below 0 are treated as 0. Fractions are rounded down.
  Counts are capped by `prior_rejection_cap`, so one bad integration cannot
  dominate the score.
- **Clock skew**: the score depends on the `now` value. The route uses the
  server clock. A skewed server can shift time-based signals near the
  thresholds.
- **Non-native assets** with an issuer recorded do not fire `asset_without_issuer`.
  The issuer is not checked against the network.

## Recovery and rollback

- The module has no storage of its own and writes nothing. Rolling back means
  removing the router mount in `backend/src/routes/index.ts`. No data migration
  is needed.
- A failing storage call returns a 500 and fires no signal. It never returns a
  partial score.

## Contract and migration

- This is a new endpoint. No existing route or response changes.
- The `RiskAssessment` shape is a public contract. Adding a signal id is safe;
  renaming or removing one is a breaking change for clients that match on it.

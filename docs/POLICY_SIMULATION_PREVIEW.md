# Policy Simulation Preview

## Overview
In financial infrastructure, committing sudden business policy changes (such as lowering invoice caps, raising minimums, altering expiry windows, or removing supported Stellar assets) without prior simulation risks breaking in-flight transactions, stranding pending invoices, and alienating merchants.

The **Policy Simulation Preview** engine (Issue #267) allows maintainers to dry-run proposed business policy changes against live pending and stored invoice state prior to deployment.

> For validated proposals, expiry rules and bounded, paginated previews on large
> datasets, use the dry-run evaluator: [POLICY_DRY_RUN.md](POLICY_DRY_RUN.md).

## Simulation Capabilities

1. **Affected Records Preview**: Identifies specific stored invoices that were compliant under the current policy but would become non-compliant under the proposed policy.
2. **Affected Merchant Scoping**: Correlates impact to specific seller public keys and computes total balance volume at risk per asset.
3. **Rollback Constraints & Risk Level**: Classifies overall operational risk (`NONE`, `LOW`, `MEDIUM`, `HIGH`, `CRITICAL`) and generates explicit rollback and grandfathering guidance.
4. **Read-Only Invariant**: The simulation operates strictly on immutable snapshots with zero writes or database side effects.

## API Usage

Maintainers can trigger a policy simulation via the admin-scoped endpoint:

```http
POST /api/ops/policy/simulate
Authorization: Bearer <JOBS_ADMIN_TOKEN>
Content-Type: application/json

{
  "proposedPolicy": {
    "maxAmount": 500,
    "allowedAssets": ["XLM"]
  }
}
```

### Example Response:

```json
{
  "success": true,
  "data": {
    "riskLevel": "HIGH",
    "totalRecordsEvaluated": 120,
    "totalAffectedRecords": 4,
    "totalAffectedSellers": 2,
    "expectedSideEffects": {
      "pendingInvoicesAtRisk": 3,
      "volumeAtRiskByAsset": { "USDC": 1500, "XLM": 650 },
      "newlyDisallowedAssets": ["USDC"],
      "summary": "3 active pending invoice(s) across 2 seller(s) will become non-compliant."
    },
    "rollbackConstraints": [
      {
        "id": "PENDING_INVOICE_INVARIANCE",
        "severity": "WARNING",
        "description": "3 currently pending invoice(s) will fail policy compliance...",
        "reversible": false,
        "recommendedMitigation": "Enforce policy transition using a grandfathering cut-off timestamp (created_at >= migration_time)."
      }
    ]
  }
}
```

## Operational Edge Cases & Failure Modes

- **Unsettled Transactions in Deprecated Assets**: When removing an asset from `allowedAssets`, the simulation explicitly calculates the unpaid volume at risk and warns against cutover without a grace period.
- **Irreversible Cutover Failure**: If an operator commits a policy restriction without grandfathering, existing checkout pages for pending invoices fail verification.
- **Rollback Procedure**: Policy updates in Inqutum are managed via environment configuration variables (`POLICY_MIN_INVOICE_AMOUNT`, `POLICY_MAX_INVOICE_AMOUNT`, `POLICY_ALLOWED_ASSETS`). Rolling back requires restoring the prior environment variables; if invoices were expired prematurely during the window, recovery jobs can inspect the simulation audit log to identify affected records for seller notification.

## Maintainer Policy Simulation Tool & CLI

`runMaintainerPolicySimulation` in `backend/src/domain/policy-simulation.ts` extends the preview engine with:
- **Strict Proposal Validation**: Rejects unknown policy keys, negative/NaN amounts, inconsistent bounds (`minAmount > maxAmount`, `minExpiryDays > maxExpiryDays`), and invalid asset codes with `400 INVALID_POLICY_PROPOSAL`.
- **Maintainer Authorization**: Enforces `role: 'maintainer' | 'admin'` (`403 POLICY_SIMULATION_FORBIDDEN`).
- **Selected Records & Fixtures**: Supports `fixtureName` (`standard`, `high-volume`, `multi-asset`, `active-workflows`) and `selection` (`recordIds`, `sellerPublicKeys`, `statuses`, `jobTypes`).
- **Active Workflow Simulation**: Evaluates queued and running background jobs (`maxRetryAttempts`, linked non-compliant invoices).
- **Cryptographic Read-Only Proof**: Computes pre/post SHA-256 dataset digests (`inputDigestHex`, `readOnlyVerified: true`).

```bash
cd backend
npm run policy:simulate -- --fixture standard --max-amount 500
npx tsx --test tests/policy-simulation.test.ts
npx tsx --test tests/policy-simulation-preview.test.ts
```

## Paginated Affected-Record Preview (`POST /api/ops/policy/simulate/preview`)

For large datasets, `POST /api/ops/policy/simulate/preview` layers keyset-paginated record previews on top of `runMaintainerPolicySimulation` (`backend/src/domain/policy-simulation-preview.ts`):

- **Policy Diff for Rollback (`summary.policyDiff`)**: Lists every changed policy knob (`{ field, previous, proposed }`) so maintainers can verify exact deltas and restore previous values during rollback.
- **HMAC-Signed Cursors**: Each `nextCursor` is HMAC-SHA256 signed with `POLICY_PREVIEW_CURSOR_SECRET` (minimum 32 characters) and binds `(version, offset, proposalDigest, datasetDigest)`.
- **Dataset-Drift & Cross-Proposal Protection**: If underlying invoices/workflows change mid-pagination or a cursor is reused against a different proposal, the endpoint rejects the stale cursor with HTTP `400`, `code: "INVALID_PREVIEW_CURSOR"`, and structured `retryGuidance` (`{ retryable: true, action: "RESTART_FROM_FIRST_PAGE", reason }`).
- **Actor Authorization**: Requires both the admin bearer token (`Authorization: Bearer <JOBS_ADMIN_TOKEN>`) and an authorized `actor.role` (`maintainer` or `admin`); non-maintainer roles fail closed with HTTP `403` (`POLICY_SIMULATION_FORBIDDEN`).
- **Read-Only Invariant**: Pre- and post-simulation SHA-256 dataset digests are verified on every page (`summary.readOnlyVerified === true`).



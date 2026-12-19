# Authorization for Hidden and Archived Records (#470)

Test suite: [`backend/tests/hidden-archived-authorization.test.ts`](../backend/tests/hidden-archived-authorization.test.ts).

Hidden, revoked, soft-deleted, and archived (`CANCELLED`, `EXPIRED`) records must enforce the same strict visibility and wallet-scoping boundaries as active records and must never leak record existence to unauthorized callers.

## Surfaces Verified

| Surface | Records Covered | Authorization Rules |
|---------|----------------|---------------------|
| `PermissionAwareSearchIndex` | Archived (`CANCELLED`, `EXPIRED`) records with `PUBLIC`, `INTERNAL`, `CONFIDENTIAL`, `REVOKED`, and `isDeleted = true` | `ANONYMOUS` sees `PUBLIC` only; `VIEWER` sees `PUBLIC` + `INTERNAL`; `SELLER` sees `PUBLIC`, `INTERNAL`, and own `CONFIDENTIAL`; `ADMIN` sees all non-revoked/non-deleted; `REVOKED` and `isDeleted` are hidden from every role (including `ADMIN`). |
| `buildActivityTimeline` | Archived (`INVOICE_CANCELLED`, `INVOICE_EXPIRED`) events on active, `restricted`, and `deleted` invoices | Only the owning wallet sees public lifecycle events; `restricted`, `deleted`, and non-existent invoices all yield identical empty pages (`{ entries: [], nextCursor: null }`). Maintainer-only events (`PAYMENT_REJECTED`) are never exposed to end users. |
| `POST /api/exports` & `GET /api/exports/:id` | Archived (`CANCELLED`, `EXPIRED`) invoice exports | Wallet-scoped: non-owners receive `403` before work starts and on artifact download; owners can export and retry idempotently. |

## Edge Cases and Recovery / Rollback

- **Non-existence oracle prevention:** Unauthorized queries for `CONFIDENTIAL`, `REVOKED`, `isDeleted`, or `restricted` archived records return the exact same empty result as queries for non-existent IDs.
- **Mid-session visibility changes:** Revoking or restricting a record between paginated requests immediately excludes it on retry; restoring visibility re-enables access only for permitted roles.
- **Stale index repair:** `PermissionAwareSearchIndex.repairStaleIndex` preserves existing `CONFIDENTIAL` and `REVOKED` visibility metadata and never widens access to archived records.
- **Contract & rollback:** Pure additive test and documentation coverage; no schema or API contract changes. Roll back by reverting the commit.

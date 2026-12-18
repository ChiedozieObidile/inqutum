# Security-Event Session Invalidation (#433 / #535)

## Overview
When a security-relevant event occurs (`credential_compromised`, `suspicious_activity`, `forced_signout`, `account_locked`, `mfa_bypass_detected`, `policy_violation`, or `external_alert`), `SecurityEventInvalidator` (`backend/src/security/security-event-invalidator.ts`) immediately tears down all in-process authority for the affected subject:

1. **Impersonation Sessions**: Terminates all open `ImpersonationService` sessions for `subjectId` via `endSessionForSecurityEvent` (`endReason = 'security_event'`, auditing `IMPERSONATION_REVOKED`).
2. **Capability Tokens**: Invokes `CapabilityTokenService.revokeSubject(subjectId)` so all short-lived `qcap.v1` tokens issued at or before the cutoff timestamp are rejected (`CAPABILITY_SUBJECT_REVOKED`).
3. **Audit Trail**: Records a structured `MAINTAINER_ACTION` audit event containing `securityEvent: true`, `kind`, `subjectId`, `invalidatedSessionIds`, and `capabilitiesRevoked`.

## Design Invariants
- **Idempotent Retries**: Passing `idempotencyKey` (or HTTP `Idempotency-Key` header) deduplicates repeated invalidation calls for the same `(subjectId, kind)` and returns `deduplicated: true` without emitting duplicate audit entries. Reusing the same key for a different `subjectId` or `kind` fails with HTTP `409`.
- **Fail-Open on Audit with Retry Buffer**: An audit store outage never blocks session or capability revocation. Failed audit payloads are buffered (`getPendingAuditCount()`) and can be flushed once the store recovers via `flushPendingAudits()`.
- **Fail-Closed on Revocation & Role Checks**: Malformed subjects, missing/short justifications (`< 10` chars), unauthorized `actorRole` values (`403`), or unconfigured invalidators (`403 SECURITY_INVALIDATION_DISABLED`) fail closed.

## Ops HTTP Endpoints
- `POST /api/ops/security/invalidate-sessions` — Admin-authenticated endpoint (`Authorization: Bearer <JOBS_ADMIN_TOKEN>`) accepting `{ subjectId, kind, reason, triggeredBy?, idempotencyKey?, actorRole? }` (also reads `Idempotency-Key` header).
- `GET /api/ops/security/invalidate-sessions/status?subjectId=<id>` — Returns `{ activeSessions, capabilityServiceAvailable }` for pre-flight checks.

## Verification
```bash
cd backend
npx tsx --test tests/security-event-invalidator.test.ts
```

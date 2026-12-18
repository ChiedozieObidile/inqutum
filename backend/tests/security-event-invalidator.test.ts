/**
 * Security-event session invalidation tests (Issues #433 / #535).
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import express from 'express';

import {
  SecurityEventInvalidator,
  SecurityEventInvalidationError,
  createSecurityEventInvalidator,
} from '../src/security/security-event-invalidator';
import { ImpersonationService } from '../src/audit/impersonation';
import { CapabilityTokenService } from '../src/security/capability-tokens';
import { MemoryAuditStore } from '../src/audit/audit-service';
import { createOpsRouter } from '../src/routes/ops.routes';

const CAP_SECRET = 'capability_secret_at_least_32_characters_long!';
const TARGET_KEY = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN';

function makeFixture(nowMs = Date.parse('2026-10-01T12:00:00.000Z')) {
  let currentMs = nowMs;
  const audit = new MemoryAuditStore();
  const impersonation = new ImpersonationService({
    audit,
    now: () => currentMs,
  });
  const capabilities = new CapabilityTokenService({
    secret: CAP_SECRET,
    now: () => new Date(currentMs),
  });
  const invalidator = new SecurityEventInvalidator({
    impersonation,
    capabilities,
    audit,
    now: () => new Date(currentMs),
  });
  return {
    audit,
    impersonation,
    capabilities,
    invalidator,
    advanceMs: (ms: number) => {
      currentMs += ms;
    },
  };
}

describe('SecurityEventInvalidator (#535)', () => {
  it('terminates active impersonation sessions, revokes capabilities, and writes audit trail', async () => {
    const { audit, impersonation, capabilities, invalidator, advanceMs } = makeFixture();

    const s1 = impersonation.startSession({
      maintainerId: 'maint-compromised',
      targetId: TARGET_KEY,
      permissions: ['read'],
      reason: 'Debugging seller payout issue',
    });
    const s2 = impersonation.startSession({
      maintainerId: 'maint-other',
      targetId: TARGET_KEY,
      permissions: ['read'],
      reason: 'Unrelated maintainer session',
    });

    const { token } = capabilities.issue({
      action: 'config.feature_flag.set',
      target: 'dark_mode',
      subject: 'maint-compromised',
    });

    const preStatus = invalidator.status('maint-compromised');
    assert.equal(preStatus.activeSessions, 1);
    assert.equal(preStatus.capabilityServiceAvailable, true);

    const res = invalidator.invalidate({
      subjectId: 'maint-compromised',
      kind: 'credential_compromised',
      reason: 'Detected leaked maintainer API token in CI logs',
      triggeredBy: 'sec-ops-1',
      correlationId: 'corr-sec-01',
      ip: '127.0.0.1',
      userAgent: 'security-scanner/1.0',
    });

    assert.equal(res.subjectId, 'maint-compromised');
    assert.equal(res.kind, 'credential_compromised');
    assert.equal(res.invalidatedSessions.length, 1);
    assert.equal(res.invalidatedSessions[0].sessionId, s1.id);
    assert.equal(res.capabilitiesRevoked, true);
    assert.equal(res.deduplicated, false);
    assert.ok(res.auditEventId.length > 0);

    // Other maintainer session remains untouched
    const postStatus = invalidator.status('maint-compromised');
    assert.equal(postStatus.activeSessions, 0);
    assert.equal(invalidator.status('maint-other').activeSessions, 1);
    assert.ok(s2.id);

    // Capability issued before invalidation is rejected
    advanceMs(1000);
    await assert.rejects(
      () =>
        capabilities.use(
          token,
          { action: 'config.feature_flag.set', target: 'dark_mode' },
          async () => 'should-not-run',
        ),
      (err: any) => err.code === 'CAPABILITY_SUBJECT_REVOKED',
    );

    const events = audit.listChronological();
    const secEvent = events.find((e) => e.id === res.auditEventId);
    assert.ok(secEvent);
    assert.equal(secEvent.metadata?.securityEvent, true);
    assert.equal(secEvent.metadata?.kind, 'credential_compromised');
  });

  it('supports null capability service and createSecurityEventInvalidator factory', () => {
    const audit = new MemoryAuditStore();
    const impersonation = new ImpersonationService({ audit });
    const inv = createSecurityEventInvalidator(impersonation, null, audit);

    assert.equal(inv.status('m1').capabilityServiceAvailable, false);
    const result = inv.invalidate({
      subjectId: 'm1',
      kind: 'forced_signout',
      reason: 'Operator requested immediate forced signout',
      triggeredBy: 'admin-1',
    });
    assert.equal(result.capabilitiesRevoked, false);
    assert.equal(result.invalidatedSessions.length, 0);
  });

  it('validates required fields, subject length, reason length, kind, and actorRole', () => {
    const { invalidator } = makeFixture();

    const badCases: Array<[Parameters<typeof invalidator.invalidate>[0], number, RegExp]> = [
      [
        { subjectId: '   ', kind: 'forced_signout', reason: 'Valid reason 123', triggeredBy: 'admin' },
        400,
        /subjectId is required/,
      ],
      [
        { subjectId: 'x'.repeat(257), kind: 'forced_signout', reason: 'Valid reason 123', triggeredBy: 'admin' },
        400,
        /must not exceed 256/,
      ],
      [
        { subjectId: 'm1', kind: 'forced_signout', reason: 'Valid reason 123', triggeredBy: '' },
        400,
        /triggeredBy is required/,
      ],
      [
        { subjectId: 'm1', kind: 'forced_signout', reason: 'too short', triggeredBy: 'admin' },
        400,
        /at least 10 characters/,
      ],
      [
        { subjectId: 'm1', kind: 'not_a_kind' as any, reason: 'Valid reason 123', triggeredBy: 'admin' },
        400,
        /kind must be one of/,
      ],
      [
        {
          subjectId: 'm1',
          kind: 'policy_violation',
          reason: 'Valid reason 123',
          triggeredBy: 'seller-1',
          actorRole: 'seller',
        },
        403,
        /not authorized/,
      ],
    ];

    for (const [input, expectedStatus, pattern] of badCases) {
      assert.throws(
        () => invalidator.invalidate(input),
        (err: unknown) =>
          err instanceof SecurityEventInvalidationError &&
          err.httpStatus === expectedStatus &&
          pattern.test(err.message),
      );
    }
  });

  it('deduplicates retries with idempotencyKey and rejects conflicting key reuse', () => {
    const { audit, impersonation, invalidator } = makeFixture();
    impersonation.startSession({
      maintainerId: 'm-idem',
      targetId: TARGET_KEY,
      reason: 'Debugging',
    });

    const first = invalidator.invalidate({
      subjectId: 'm-idem',
      kind: 'suspicious_activity',
      reason: 'Unusual API burst detected from maintainer',
      triggeredBy: 'sec-1',
      idempotencyKey: 'idem-key-1',
    });
    assert.equal(first.deduplicated, false);
    const countAfterFirst = audit.listChronological().length;

    const replay = invalidator.invalidate({
      subjectId: 'm-idem',
      kind: 'suspicious_activity',
      reason: 'Unusual API burst detected from maintainer',
      triggeredBy: 'sec-1',
      idempotencyKey: 'idem-key-1',
    });
    assert.equal(replay.deduplicated, true);
    assert.equal(replay.auditEventId, first.auditEventId);
    assert.equal(audit.listChronological().length, countAfterFirst);

    assert.throws(
      () =>
        invalidator.invalidate({
          subjectId: 'other-subject',
          kind: 'suspicious_activity',
          reason: 'Different subject with same key',
          triggeredBy: 'sec-1',
          idempotencyKey: 'idem-key-1',
        }),
      (err: unknown) => err instanceof SecurityEventInvalidationError && err.httpStatus === 409,
    );
  });

  it('fails open when audit write fails and recovers via flushPendingAudits()', () => {
    const audit = new MemoryAuditStore();
    const impersonation = new ImpersonationService({ audit });
    const capabilities = new CapabilityTokenService({ secret: CAP_SECRET });
    const invalidator = new SecurityEventInvalidator({ impersonation, capabilities, audit });

    impersonation.startSession({
      maintainerId: 'm-audit-fail',
      targetId: TARGET_KEY,
      reason: 'Session before audit outage',
    });

    const origRecord = audit.recordEvent.bind(audit);
    let failAudit = true;
    audit.recordEvent = ((event: any) => {
      if (failAudit && event.metadata?.securityEvent) {
        throw new Error('Audit storage offline');
      }
      return origRecord(event);
    }) as any;

    const res = invalidator.invalidate({
      subjectId: 'm-audit-fail',
      kind: 'account_locked',
      reason: 'Account locked during transient audit store outage',
      triggeredBy: 'sec-ops',
    });
    assert.equal(res.capabilitiesRevoked, true);
    assert.equal(res.invalidatedSessions.length, 1);
    assert.equal(res.auditEventId, '');
    assert.equal(invalidator.getPendingAuditCount(), 1);

    // Flushing while still failing keeps it buffered
    assert.deepEqual(invalidator.flushPendingAudits(), { flushed: 0, remaining: 1 });

    // Recover audit store and flush
    failAudit = false;
    assert.deepEqual(invalidator.flushPendingAudits(), { flushed: 1, remaining: 0 });
    assert.equal(invalidator.getPendingAuditCount(), 0);
  });

  it('fails closed when capability service rejects subject identifier', () => {
    const audit = new MemoryAuditStore();
    const impersonation = new ImpersonationService({ audit });
    const capabilities = new CapabilityTokenService({ secret: CAP_SECRET });
    const invalidator = new SecurityEventInvalidator({ impersonation, capabilities, audit });

    // CapabilityTokenService caps subject at 128 chars while invalidator allows 256
    assert.throws(
      () =>
        invalidator.invalidate({
          subjectId: 'm'.repeat(150),
          kind: 'external_alert',
          reason: 'External SIEM alert for oversized subject id',
          triggeredBy: 'siem',
        }),
      (err: unknown) =>
        err instanceof SecurityEventInvalidationError &&
        /Failed to revoke capabilities/.test(err.message),
    );
  });
});

describe('POST /api/ops/security/invalidate-sessions HTTP routes (#535)', () => {
  const ADMIN = 'sec-invalidate-admin-token';
  let server: Server;
  let base: string;
  let invalidator: SecurityEventInvalidator | null = null;
  let fixture: ReturnType<typeof makeFixture>;

  before(async () => {
    fixture = makeFixture();
    invalidator = fixture.invalidator;
    const app = express();
    app.use(express.json());
    app.use('/api', (req, res, next) =>
      createOpsRouter({
        storage: {} as any,
        adminToken: ADMIN,
        approvals: null,
        capabilities: fixture.capabilities,
        impersonation: fixture.impersonation,
        recoveryRunner: { runChecks: async () => ({ ok: true }) } as any,
        securityInvalidator: invalidator,
      })(req, res, next),
    );
    server = app.listen(0);
    await new Promise((resolve) => server.once('listening', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/ops/security/invalidate-sessions`;
  });

  after(() => new Promise((resolve) => server.close(resolve)));

  it('requires admin bearer token and fails closed (403) when disabled', async () => {
    const unauth = await fetch(base, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(unauth.status, 401);

    const saved = invalidator;
    invalidator = null;
    const disabledPost = await fetch(base, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${ADMIN}` },
      body: JSON.stringify({}),
    });
    assert.equal(disabledPost.status, 403);
    const disabledGet = await fetch(`${base}/status?subjectId=m1`, {
      headers: { authorization: `Bearer ${ADMIN}` },
    });
    assert.equal(disabledGet.status, 403);
    invalidator = saved;
  });

  it('invalidates sessions over HTTP, supports Idempotency-Key header, and serves status', async () => {
    fixture.impersonation.startSession({
      maintainerId: 'http-maint-1',
      targetId: TARGET_KEY,
      reason: 'HTTP test session',
    });

    const statusBefore = await fetch(`${base}/status?subjectId=http-maint-1`, {
      headers: { authorization: `Bearer ${ADMIN}` },
    });
    assert.equal(statusBefore.status, 200);
    const statusJson = (await statusBefore.json()) as any;
    assert.equal(statusJson.data.activeSessions, 1);

    const res1 = await fetch(base, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${ADMIN}`,
        'idempotency-key': 'http-idem-1',
      },
      body: JSON.stringify({
        subjectId: 'http-maint-1',
        kind: 'mfa_bypass_detected',
        reason: 'MFA anomaly detected on maintainer login',
        triggeredBy: 'ops-sec',
        actorRole: 'admin',
      }),
    });
    assert.equal(res1.status, 200);
    const body1 = (await res1.json()) as any;
    assert.equal(body1.data.invalidatedSessions.length, 1);
    assert.equal(body1.data.deduplicated, false);

    const res2 = await fetch(base, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${ADMIN}`,
        'idempotency-key': 'http-idem-1',
      },
      body: JSON.stringify({
        subjectId: 'http-maint-1',
        kind: 'mfa_bypass_detected',
        reason: 'MFA anomaly detected on maintainer login',
        triggeredBy: 'ops-sec',
      }),
    });
    assert.equal(res2.status, 200);
    const body2 = (await res2.json()) as any;
    assert.equal(body2.data.deduplicated, true);

    const badStatus = await fetch(`${base}/status`, {
      headers: { authorization: `Bearer ${ADMIN}` },
    });
    assert.equal(badStatus.status, 400);

    const badPost = await fetch(base, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${ADMIN}` },
      body: JSON.stringify({ subjectId: '', kind: 'forced_signout', reason: 'short' }),
    });
    assert.equal(badPost.status, 400);
  });
});

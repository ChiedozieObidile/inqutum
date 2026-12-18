/**
 * Expiring capability grants (#585).
 *
 * Covers normal, failure, retry, revocation, inspection, bounded multi-use,
 * Stellar timebounds-aligned nbf/exp windows, and HTTP authorization paths.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import express, { type Express } from 'express';

import {
  CapabilityError,
  CapabilityTokenService,
  SENSITIVE_ACTIONS,
} from '../src/security/capability-tokens';
import { createOpsRouter } from '../src/routes/ops.routes';
import { MemoryInvoiceStorage } from '../src/storage/memory-invoice-storage';

const SECRET = 'expiring-cap-grant-secret-0123456789abcdef';
const ADMIN_TOKEN = 'expiring-cap-admin-token-0123456789';

function createClock(start = Date.parse('2026-12-18T12:00:00.000Z')) {
  let nowMs = start;
  return {
    now: () => new Date(nowMs),
    advance: (ms: number) => {
      nowMs += ms;
    },
  };
}

function assertCapError(fn: () => unknown, code: string, status: number): void {
  assert.throws(fn, (err: unknown) => {
    assert.ok(err instanceof CapabilityError, `Expected CapabilityError, got ${err}`);
    assert.equal(err.code, code);
    assert.equal(err.httpStatus, status);
    return true;
  });
}

async function assertCapErrorAsync(promise: Promise<unknown>, code: string, status: number): Promise<void> {
  await assert.rejects(promise, (err: unknown) => {
    assert.ok(err instanceof CapabilityError, `Expected CapabilityError, got ${err}`);
    assert.equal(err.code, code);
    assert.equal(err.httpStatus, status);
    return true;
  });
}

describe('Expiring capability grants — timebounds, bounded multi-use, inspection & revocation (#585)', () => {
  it('normal + failure path: enforces nbf (not-before) and exp (expiry) timebounds strictly', async () => {
    const clock = createClock();
    const service = new CapabilityTokenService({ secret: SECRET, now: clock.now });
    const scope = { action: 'ops.event_replay.apply' as const, target: 'search_index' };

    const { token, claims } = service.issue({
      action: scope.action,
      target: scope.target,
      subject: 'maintainer-alice',
      ttlMs: 120_000,
      notBeforeOffsetMs: 30_000,
    });

    assert.equal(claims.nbf, claims.iat + 30_000);
    assert.equal(claims.exp, claims.iat + 120_000);

    // Before activation window -> CAPABILITY_NOT_YET_VALID (401)
    assert.equal(service.inspectGrant(token).status, 'not_yet_valid');
    assertCapError(() => service.verify(token, scope), 'CAPABILITY_NOT_YET_VALID', 401);

    // Advance to exact activation boundary -> active
    clock.advance(30_000);
    assert.equal(service.inspectGrant(token).status, 'active');
    assert.equal(service.verify(token, scope).id, claims.id);

    // Advance to exact expiry boundary -> expired
    clock.advance(90_000);
    assert.equal(service.inspectGrant(token).status, 'expired');
    assertCapError(() => service.verify(token, scope), 'CAPABILITY_EXPIRED', 401);
  });

  it('rejects invalid nbf or maxUses requests at issuance', () => {
    const clock = createClock();
    const service = new CapabilityTokenService({ secret: SECRET, now: clock.now });

    assertCapError(
      () =>
        service.issue({
          action: 'ops.event_replay.apply',
          target: 'search_index',
          subject: 'alice',
          ttlMs: 60_000,
          notBeforeOffsetMs: 60_000,
        }),
      'CAPABILITY_REQUEST_INVALID',
      400
    );
    assertCapError(
      () =>
        service.issue({
          action: 'ops.event_replay.apply',
          target: 'search_index',
          subject: 'alice',
          ttlMs: 60_000,
          notBeforeOffsetMs: -1,
        }),
      'CAPABILITY_REQUEST_INVALID',
      400
    );
    assertCapError(
      () =>
        service.issue({
          action: 'config.feature_flag.set',
          target: 'flag-a',
          subject: 'alice',
          maxUses: 2, // action caps maxUses at 1
        }),
      'CAPABILITY_REQUEST_INVALID',
      400
    );
    assertCapError(
      () =>
        service.issue({
          action: 'ops.operation.cancel',
          target: 'op-1',
          subject: 'alice',
          maxUses: SENSITIVE_ACTIONS['ops.operation.cancel'].maxUses + 1,
        }),
      'CAPABILITY_REQUEST_INVALID',
      400
    );
  });

  it('retry + bounded multi-use path: failed attempts do not consume uses; exhausts cleanly at maxUses', async () => {
    const clock = createClock();
    const service = new CapabilityTokenService({ secret: SECRET, now: clock.now });
    const scope = { action: 'ops.operation.cancel' as const, target: 'batch-42' };

    const { token } = service.issue({
      action: scope.action,
      target: scope.target,
      subject: 'operator-bob',
      ttlMs: 60_000,
      maxUses: 2,
    });

    assert.equal(service.inspectGrant(token).remainingUses, 2);

    // 1st attempt succeeds -> 1 use consumed, 1 remaining
    const r1 = await service.use(token, scope, () => 'first-ok');
    assert.equal(r1, 'first-ok');
    const afterFirst = service.inspectGrant(token);
    assert.equal(afterFirst.status, 'active');
    assert.equal(afterFirst.usedCount, 1);
    assert.equal(afterFirst.remainingUses, 1);

    // 2nd attempt throws transient failure -> reservation released, count stays 1
    await assert.rejects(
      service.use(token, scope, async () => {
        throw new Error('transient downstream timeout');
      }),
      /transient downstream timeout/
    );
    assert.equal(service.inspectGrant(token).usedCount, 1);
    assert.equal(service.inspectGrant(token).remainingUses, 1);

    // Retry of 2nd attempt succeeds -> grant is now exhausted
    const r2 = await service.use(token, scope, () => 'second-ok');
    assert.equal(r2, 'second-ok');
    const afterSecond = service.inspectGrant(token);
    assert.equal(afterSecond.status, 'exhausted');
    assert.equal(afterSecond.usedCount, 2);
    assert.equal(afterSecond.remainingUses, 0);

    // 3rd attempt refused with CAPABILITY_EXHAUSTED (409)
    await assertCapErrorAsync(service.use(token, scope, () => 'third'), 'CAPABILITY_EXHAUSTED', 409);
  });

  it('revocation by capabilityId without raw token + explicit pruneExpired frees memory', async () => {
    const clock = createClock();
    const service = new CapabilityTokenService({ secret: SECRET, now: clock.now });
    const scope = { action: 'ops.operation.cancel' as const, target: 'op-99' };

    const { token, claims } = service.issue({
      action: scope.action,
      target: scope.target,
      subject: 'maintainer-carol',
      ttlMs: 30_000,
      maxUses: 3,
    });

    assert.equal(service.revokeById(claims.id, claims.exp), true);
    assert.equal(service.revokeById(claims.id, claims.exp), false); // idempotent
    assert.equal(service.inspectGrant(token).status, 'revoked');
    await assertCapErrorAsync(service.use(token, scope, () => 'blocked'), 'CAPABILITY_REVOKED', 401);
    assert.equal(service.getStats().revokedCapabilities, 1);

    // Advance past expiry and prune -> bounded memory returns to 0
    clock.advance(31_000);
    const pruned = service.pruneExpired();
    assert.equal(pruned, 1);
    assert.equal(service.getStats().revokedCapabilities, 0);
  });

  it('authorization path: HTTP issue / inspect / revoke / stats routes enforce admin auth and fail closed when disabled', async () => {
    const dispatch = (
      app: Express,
      input: { method: string; path: string; headers?: Record<string, string>; body?: unknown }
    ): Promise<{ status: number; body: any }> =>
      new Promise((resolve, reject) => {
        const socket = Object.assign(new EventEmitter(), {
          remoteAddress: '127.0.0.1',
          writable: true,
          destroyed: false,
          cork() {},
          uncork() {},
          write(_c: unknown, _e?: unknown, cb?: () => void) {
            if (typeof cb === 'function') cb();
            return true;
          },
          end() {},
          destroy() {
            this.destroyed = true;
          },
        }) as unknown as Socket;
        const req = new IncomingMessage(socket);
        req.method = input.method;
        req.url = input.path;
        const headers: Record<string, string> = {};
        for (const [k, v] of Object.entries(input.headers ?? {})) headers[k.toLowerCase()] = v;
        const payload = input.body !== undefined ? JSON.stringify(input.body) : '';
        if (payload) {
          headers['content-type'] = 'application/json';
          headers['content-length'] = String(Buffer.byteLength(payload));
        }
        req.headers = headers;
        const res = new ServerResponse(req);
        const chunks: Buffer[] = [];
        const origWrite = res.write.bind(res);
        const origEnd = res.end.bind(res);
        res.write = ((chunk: any, ...rest: any[]) => {
          if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
          return origWrite(chunk, ...rest);
        }) as typeof res.write;
        res.end = ((chunk?: any, ...rest: any[]) => {
          if (chunk && typeof chunk !== 'function') {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
          }
          const out = origEnd(chunk, ...rest);
          const raw = Buffer.concat(chunks).toString('utf8');
          resolve({ status: res.statusCode, body: raw ? JSON.parse(raw) : null });
          return out;
        }) as typeof res.end;
        res.on('error', reject);
        app(req, res);
        if (payload) req.push(payload);
        req.push(null);
      });

    const clock = createClock();
    const capabilities = new CapabilityTokenService({ secret: SECRET, now: clock.now });
    const app = express();
    app.use(express.json());
    app.use(
      '/api',
      createOpsRouter({
        storage: new MemoryInvoiceStorage(),
        adminToken: ADMIN_TOKEN,
        capabilities,
      })
    );

    // Unauthenticated -> 401
    const noAuth = await dispatch(app, { method: 'GET', path: '/api/ops/capabilities/stats' });
    assert.equal(noAuth.status, 401);

    // Issue with nbf + maxUses -> 201
    const issueRes = await dispatch(app, {
      method: 'POST',
      path: '/api/ops/capabilities',
      headers: { Authorization: `Bearer ${ADMIN_TOKEN}` },
      body: {
        action: 'ops.operation.cancel',
        target: 'repair-1',
        subject: 'alice',
        ttlSeconds: 120,
        notBeforeSeconds: 10,
        maxUses: 2,
      },
    });
    assert.equal(issueRes.status, 201);
    const issued = issueRes.body;
    assert.equal(issued.data.maxUses, 2);
    assert.ok(issued.data.notBefore);

    // Inspect -> not_yet_valid
    const inspectRes = await dispatch(app, {
      method: 'POST',
      path: '/api/ops/capabilities/inspect',
      headers: { Authorization: `Bearer ${ADMIN_TOKEN}` },
      body: { token: issued.data.token },
    });
    assert.equal(inspectRes.status, 200);
    assert.equal(inspectRes.body.data.status, 'not_yet_valid');
    assert.equal(inspectRes.body.data.remainingUses, 2);

    // Revoke by capabilityId + expiresAt -> 200
    const revokeRes = await dispatch(app, {
      method: 'POST',
      path: '/api/ops/capabilities/revoke',
      headers: { Authorization: `Bearer ${ADMIN_TOKEN}` },
      body: {
        capabilityId: issued.data.capabilityId,
        expiresAt: issued.data.expiresAt,
        reason: 'compromised workstation',
      },
    });
    assert.equal(revokeRes.status, 200);
    assert.equal(revokeRes.body.data.revoked, true);

    // Inspect after revoke -> revoked
    const inspectAfter = await dispatch(app, {
      method: 'POST',
      path: '/api/ops/capabilities/inspect',
      headers: { Authorization: `Bearer ${ADMIN_TOKEN}` },
      body: { token: issued.data.token },
    });
    assert.equal(inspectAfter.body.data.status, 'revoked');

    // Stats reports revoked entry; after expiry + prune=true, returns 0
    const statsRes = await dispatch(app, {
      method: 'GET',
      path: '/api/ops/capabilities/stats',
      headers: { Authorization: `Bearer ${ADMIN_TOKEN}` },
    });
    assert.equal(statsRes.body.data.revokedCapabilities, 1);

    clock.advance(125_000);
    const pruneRes = await dispatch(app, {
      method: 'GET',
      path: '/api/ops/capabilities/stats?prune=true',
      headers: { Authorization: `Bearer ${ADMIN_TOKEN}` },
    });
    assert.equal(pruneRes.body.data.pruned, 1);
    assert.equal(pruneRes.body.data.revokedCapabilities, 0);

    // Fail-closed when capabilities are disabled -> 403 CAPABILITIES_DISABLED
    const disabledApp = express();
    disabledApp.use(express.json());
    disabledApp.use(
      '/api',
      createOpsRouter({
        storage: new MemoryInvoiceStorage(),
        adminToken: ADMIN_TOKEN,
        capabilities: null,
      })
    );
    const disabledRes = await dispatch(disabledApp, {
      method: 'POST',
      path: '/api/ops/capabilities',
      headers: { Authorization: `Bearer ${ADMIN_TOKEN}` },
      body: { action: 'ops.operation.cancel', target: 'x', subject: 'alice' },
    });
    assert.equal(disabledRes.status, 403);
    assert.equal(disabledRes.body.code, 'CAPABILITIES_DISABLED');
  });
});

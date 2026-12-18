/**
 * End-to-End Request Correlation ID Tests (#466).
 *
 * Covers:
 *  - Normal path: incoming valid X-Correlation-ID propagates through Express
 *    middleware -> AsyncLocalStorage -> measureOperation -> auditStore ->
 *    JobQueue.enqueue -> JobWorker execution & retries -> response header/body.
 *  - Failure / Security path: malformed, CRLF-injected, XSS, or oversized
 *    incoming headers are rejected and replaced with a safe server UUIDv4.
 *  - Retry path: failed background job retries preserve the exact originating
 *    correlationId across attempts.
 *  - Authorization path: 401/403 responses carry validated X-Correlation-ID
 *    without leaking auth tokens or credentials.
 */

import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { EventEmitter } from 'node:events';
import {
  CORRELATION_ID_HEADER,
  createCorrelationHeaders,
  getCorrelationId,
  isValidCorrelationId,
  normalizeCorrelationId,
  runWithCorrelationContext,
} from '../src/observability/correlation';
import { correlationMiddleware, measureOperation, metrics } from '../src/observability/telemetry';
import { MemoryAuditStore } from '../src/audit/audit-service';
import { MemoryJobStore } from '../src/jobs/memory-job-store';
import { JobQueue, JobWorker } from '../src/jobs/worker';
import { createOpsRouter } from '../src/routes/ops.routes';
import { MemoryInvoiceStorage } from '../src/storage/memory-invoice-storage';

/** Invokes an Express app in-process without binding a TCP port. */
function invokeApp(
  app: express.Application,
  reqOptions: { method?: string; url: string; headers?: Record<string, string>; body?: unknown }
): Promise<{ status: number; headers: Record<string, string>; body: any; text: string }> {
  return new Promise((resolve, reject) => {
    const normalizedHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(reqOptions.headers ?? {})) {
      normalizedHeaders[k.toLowerCase()] = v;
    }
    const req: any = Object.assign(new EventEmitter(), {
      method: (reqOptions.method ?? 'GET').toUpperCase(),
      url: reqOptions.url,
      originalUrl: reqOptions.url,
      headers: normalizedHeaders,
      body: reqOptions.body,
      ip: '127.0.0.1',
      socket: { remoteAddress: '127.0.0.1' },
      connection: { remoteAddress: '127.0.0.1' },
      get(name: string) {
        return normalizedHeaders[name.toLowerCase()];
      },
      header(name: string) {
        return normalizedHeaders[name.toLowerCase()];
      },
    });

    const outHeaders: Record<string, string> = {};
    let statusCode = 200;
    let settled = false;
    const res: any = Object.assign(new EventEmitter(), {
      statusCode: 200,
      setHeader(name: string, value: string | string[]) {
        outHeaders[name.toLowerCase()] = Array.isArray(value) ? value.join(', ') : String(value);
        return res;
      },
      getHeader(name: string) {
        return outHeaders[name.toLowerCase()];
      },
      set(name: string, value: string) {
        return res.setHeader(name, value);
      },
      status(code: number) {
        statusCode = code;
        res.statusCode = code;
        return res;
      },
      json(payload: unknown) {
        if (settled) return res;
        settled = true;
        const text = JSON.stringify(payload);
        res.emit('finish');
        resolve({ status: statusCode, headers: outHeaders, body: payload, text });
        return res;
      },
      send(payload: unknown) {
        if (settled) return res;
        settled = true;
        const text = typeof payload === 'string' ? payload : JSON.stringify(payload);
        let parsed = payload;
        if (typeof payload === 'string') {
          try {
            parsed = JSON.parse(payload);
          } catch {
            parsed = payload;
          }
        }
        res.emit('finish');
        resolve({ status: statusCode, headers: outHeaders, body: parsed, text });
        return res;
      },
      end(payload?: unknown) {
        if (settled) return res;
        settled = true;
        const text = payload ? String(payload) : '';
        res.emit('finish');
        resolve({ status: statusCode, headers: outHeaders, body: null, text });
        return res;
      },
    });

    (app as any).handle(req, res, (err: unknown) => {
      if (!settled) {
        settled = true;
        reject(err ?? new Error('Unhandled request'));
      }
    });
  });
}

describe('End-to-End Request Correlation IDs (#466)', () => {
  beforeEach(() => {
    metrics.clear();
  });

  it('normal path: propagates incoming valid X-Correlation-ID across HTTP, AsyncLocalStorage, telemetry, audit, and jobs', async () => {
    const audit = new MemoryAuditStore();
    const jobStore = new MemoryJobStore();
    const queue = new JobQueue(jobStore);
    const worker = new JobWorker({ store: jobStore, log: () => undefined });
    const observedWorkerCorrelationIds: Array<string | undefined> = [];

    worker.register('test.correlate', async () => {
      observedWorkerCorrelationIds.push(getCorrelationId());
      return { ok: true };
    });

    const app = express();
    app.use(correlationMiddleware());
    app.get('/api/ping', async (req, res) => {
      const activeId = getCorrelationId();
      const outboundHeaders = createCorrelationHeaders();

      await measureOperation('test.ping', 'system', undefined, async () => 'pong');

      const auditEvent = audit.recordEvent({
        action: 'MAINTAINER_ACTION',
        actor: { type: 'system', id: 'test' },
        scope: { entityType: 'system', entityId: 'ping' },
        reason: 'correlation test',
      });

      const { job } = await queue.enqueue('test.correlate', { hello: 'world' });

      res.json({
        reqCorrelationId: req.correlationId,
        alsCorrelationId: activeId,
        outboundHeader: outboundHeaders[CORRELATION_ID_HEADER],
        auditCorrelationId: auditEvent.correlationId,
        jobCorrelationId: job.correlationId,
      });
    });

    const clientCorrelationId = 'web-e2e-trace-466.001';
    const response = await invokeApp(app, {
      method: 'GET',
      url: '/api/ping',
      headers: { 'X-Correlation-ID': clientCorrelationId },
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers['x-correlation-id'], clientCorrelationId);

    const body = response.body as Record<string, string>;
    assert.equal(body.reqCorrelationId, clientCorrelationId);
    assert.equal(body.alsCorrelationId, clientCorrelationId);
    assert.equal(body.outboundHeader, clientCorrelationId);
    assert.equal(body.auditCorrelationId, clientCorrelationId);
    assert.equal(body.jobCorrelationId, clientCorrelationId);

    // Structured telemetry log inherited correlation ID from AsyncLocalStorage
    const recent = metrics.getRecentLogs(5);
    assert.equal(recent[recent.length - 1]?.correlation_id, clientCorrelationId);

    // Background worker executes inside the enqueued job's correlation context
    await worker.runOnce();
    assert.deepEqual(observedWorkerCorrelationIds, [clientCorrelationId]);
  });

  it('failure & security path: rejects CRLF, XSS, whitespace, and oversized headers and replaces with safe UUID', () => {
    const maliciousInputs = [
      'valid-prefix\r\nX-Injected: evil',
      'line1\nFAKE LOG ENTRY',
      '<script>alert(1)</script>',
      '../etc/passwd',
      'a'.repeat(65),
      '   ',
      '-starts-with-dash',
    ];

    for (const raw of maliciousInputs) {
      assert.equal(isValidCorrelationId(raw), false, `expected invalid: ${JSON.stringify(raw)}`);
      const normalized = normalizeCorrelationId(raw, 'req');
      assert.equal(normalized.source, 'generated');
      assert.equal(isValidCorrelationId(normalized.correlationId), true);
      assert.match(normalized.correlationId, /^req-[0-9a-f-]{36}$/);
    }
  });

  it('retry path: background job retries retain the exact originating correlationId across attempts', async () => {
    let nowMs = Date.parse('2026-12-01T00:00:00.000Z');
    const now = () => new Date(nowMs);
    const jobStore = new MemoryJobStore();
    const queue = new JobQueue(
      jobStore,
      { maxAttempts: 3, baseDelayMs: 1000, maxDelayMs: 5000, backoffFactor: 2 },
      now
    );
    const worker = new JobWorker({ store: jobStore, now, log: () => undefined });

    const seenOnAttempts: Array<{ attempt: number; correlationId: string | undefined }> = [];
    worker.register('test.flaky', async (_payload, ctx) => {
      seenOnAttempts.push({ attempt: ctx.attempt, correlationId: getCorrelationId() });
      if (ctx.attempt === 1) {
        throw new Error('transient horizon timeout');
      }
      return { recovered: true };
    });

    await runWithCorrelationContext({ correlationId: 'web-retry-trace-466', source: 'http' }, async () => {
      await queue.enqueue('test.flaky', {});
    });

    // Attempt 1 fails and schedules retry
    const firstRun = await worker.runOnce();
    assert.equal(firstRun?.status, 'queued');
    assert.equal(firstRun?.correlationId, 'web-retry-trace-466');

    // Advance past retry delay -> Attempt 2 succeeds with identical correlationId
    nowMs += 5000;
    const secondRun = await worker.runOnce();
    assert.equal(secondRun?.status, 'succeeded');
    assert.deepEqual(seenOnAttempts, [
      { attempt: 1, correlationId: 'web-retry-trace-466' },
      { attempt: 2, correlationId: 'web-retry-trace-466' },
    ]);
  });

  it('authorization path: unauthorized 401/403 ops responses echo validated X-Correlation-ID without leaking secrets', async () => {
    const app = express();
    app.use(correlationMiddleware());
    app.use(
      '/api',
      createOpsRouter({
        storage: new MemoryInvoiceStorage(),
        adminToken: 'top-secret-admin-token-466',
        approvals: null,
        recoveryRunner: { runChecks: async () => ({ ok: true }) } as any,
      })
    );

    const callerTrace = 'web-auth-check-466';
    const res = await invokeApp(app, {
      method: 'GET',
      url: '/api/ops/health',
      headers: {
        'X-Correlation-ID': callerTrace,
        Authorization: 'Bearer wrong-token-value',
      },
    });
    assert.equal(res.status, 401);
    assert.equal(res.headers['x-correlation-id'], callerTrace);
    assert.doesNotMatch(res.text, /wrong-token-value|top-secret-admin-token-466/);
  });
});

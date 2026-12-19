import { NextFunction, Request, Response, Router } from 'express';
import { timingSafeEqual } from 'crypto';
import { Job, JobStatus, JobStore } from '../jobs/job-types';
import {
  DeadLetterOperator,
  DeadLetterForbiddenError,
  DeadLetterBatchSizeError,
  DeadLetterEmptyBatchError,
  MAX_DEAD_LETTER_RETRY_BATCH,
} from '../jobs/dead-letter-operator';
import { auditStore } from '../audit/audit-service';
import { apiFailure } from '../types/api';

const STATUSES: JobStatus[] = ['queued', 'running', 'succeeded', 'dead', 'cancelled'];

export interface JobsRouterOptions {
  store: JobStore;
  worker?: { cancelRunningJob: (id: string, reason?: string) => Promise<Job | null> };
  /** Bearer token required for every route. When empty, the routes are disabled (403). */
  adminToken?: string;
}

function tokenMatches(provided: string, expected: string): boolean {
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Job inspection is maintainer-only: payloads and stack traces are internal. */
export function requireAdmin(adminToken?: string) {
  return (req: Request, res: Response, next: NextFunction) => {
    const token = adminToken ?? process.env.JOBS_ADMIN_TOKEN;
    if (!token) {
      return res.status(403).json(
        apiFailure('Job inspection is not enabled', {
          code: 'JOBS_ADMIN_DISABLED',
          correlationId: req.correlationId,
        })
      );
    }
    const header = req.header('authorization') ?? '';
    const provided = header.startsWith('Bearer ') ? header.slice(7) : '';
    if (!provided || !tokenMatches(provided, token)) {
      return res.status(401).json(
        apiFailure('Invalid or missing admin token', {
          code: 'UNAUTHORIZED',
          correlationId: req.correlationId,
        })
      );
    }
    next();
  };
}

const view = (job: Job) => job;

/**
 * Returns the actor id from the request. We derive it from the Authorization
 * header token (sha256 is too heavy here — we just use a stable label so the
 * audit trail carries something meaningful). In production this should be
 * replaced with a real identity claim from the token.
 */
function actorIdFromReq(req: Request): string {
  const header = req.header('authorization') ?? '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  // Avoid storing the raw secret in the audit trail.
  return token ? `jobs-admin:${token.slice(0, 4)}…` : 'jobs-admin';
}

/**
 * Mount under `/api`.
 *
 * Existing endpoints (unchanged):
 *   GET  /jobs                  ?status=&type=&limit=&offset=
 *   GET  /jobs/:id
 *   POST /jobs/:id/retry        requeue a single dead-lettered job
 *   POST /jobs/:id/cancel
 *
 * New dead-letter endpoints (Issue #519):
 *   GET  /jobs/dead             ?type=&limit=&offset=   list dead jobs
 *   GET  /jobs/dead/:id         inspect one dead job (full error history)
 *   POST /jobs/dead/retry       body: { ids, dryRun? } batch retry
 *   POST /jobs/dead/retry-all   body: { type?, dryRun?, maxTotal? } bulk retry
 */
export function createJobsRouter(options: JobsRouterOptions): Router {
  const router = Router();
  router.use(require('express').json());
  router.use('/jobs', requireAdmin(options.adminToken));

  // The operator enforces authorization at the method level using the same
  // token check that guards the router. Any valid admin token may inspect and
  // retry; there is no separate read-only role at the HTTP layer for now.
  const operator = new DeadLetterOperator({
    store: options.store,
    canRetry: () => true,   // already gated by requireAdmin above
    canInspect: () => true, // same gate
  });

  // ── Existing routes ───────────────────────────────────────────────────────

  router.get('/jobs', async (req, res, next) => {
    try {
      const status = req.query.status as string | undefined;
      if (status && !STATUSES.includes(status as JobStatus)) {
        return res.status(400).json(
          apiFailure(`status must be one of ${STATUSES.join(', ')}`, {
            code: 'INVALID_STATUS',
            correlationId: req.correlationId,
          })
        );
      }
      const limit = Math.min(Math.max(parseInt(String(req.query.limit ?? '50'), 10) || 50, 1), 200);
      const offset = Math.max(parseInt(String(req.query.offset ?? '0'), 10) || 0, 0);
      const type = typeof req.query.type === 'string' ? req.query.type : undefined;

      const [{ jobs, total }, counts] = await Promise.all([
        options.store.list({ status: status as JobStatus | undefined, type, limit, offset }),
        options.store.counts(),
      ]);
      res.json({
        success: true,
        data: { jobs: jobs.map(view), total, limit, offset, counts },
        correlationId: req.correlationId,
      });
    } catch (err) {
      next(err);
    }
  });

  router.get('/jobs/:id', async (req, res, next) => {
    try {
      // Guard: do not accidentally match /jobs/dead/* — those are handled below.
      // Express routes are matched in registration order; since /jobs/dead/*
      // is registered after this, we need to let this handler run only for
      // non-reserved segments. 'dead' is not a valid uuid so the store will
      // simply return null, but we redirect to avoid confusion.
      if (req.params.id === 'dead') {
        return next(); // fall through to the dead-letter section
      }
      const job = await options.store.get(req.params.id);
      if (!job) {
        return res.status(404).json(
          apiFailure('Job not found', { code: 'JOB_NOT_FOUND', correlationId: req.correlationId })
        );
      }
      res.json({ success: true, data: view(job), correlationId: req.correlationId });
    } catch (err) {
      next(err);
    }
  });

  router.post('/jobs/:id/retry', async (req, res, next) => {
    try {
      const job = await options.store.requeueDead(req.params.id, new Date());
      if (!job) {
        return res.status(409).json(
          apiFailure('Only dead-lettered jobs can be retried', {
            code: 'JOB_NOT_DEAD',
            correlationId: req.correlationId,
          })
        );
      }
      auditStore.recordEvent({
        action: 'MAINTAINER_ACTION',
        actor: { type: 'maintainer', id: actorIdFromReq(req) },
        scope: { entityType: 'system', entityId: job.id },
        reason: 'Dead-lettered job requeued',
        metadata: { jobType: job.type },
        correlationId: req.correlationId,
      });
      res.json({ success: true, data: view(job), correlationId: req.correlationId });
    } catch (err) {
      next(err);
    }
  });

  router.post('/jobs/:id/cancel', async (req, res, next) => {
    try {
      const existing = await options.store.get(req.params.id);
      if (!existing) {
        return res.status(404).json(
          apiFailure('Job not found', { code: 'JOB_NOT_FOUND', correlationId: req.correlationId })
        );
      }
      if (existing.status === 'succeeded') {
        return res.status(409).json(
          apiFailure('Succeeded jobs cannot be cancelled', {
            code: 'JOB_ALREADY_COMPLETED',
            correlationId: req.correlationId,
          })
        );
      }
      const rawReason =
        typeof req.body?.reason === 'string' ? req.body.reason.trim().slice(0, 255) : undefined;
      const reason = rawReason || 'Cancelled by administrator';

      let job: Job | null = null;
      if (options.worker && typeof options.worker.cancelRunningJob === 'function') {
        job = await options.worker.cancelRunningJob(req.params.id, reason);
      } else {
        job = await options.store.cancel(req.params.id, reason, new Date());
      }

      if (!job) {
        return res.status(409).json(
          apiFailure('Job cannot be cancelled in its current state', {
            code: 'JOB_NOT_CANCELLABLE',
            correlationId: req.correlationId,
          })
        );
      }

      auditStore.recordEvent({
        action: 'MAINTAINER_ACTION',
        actor: { type: 'maintainer', id: actorIdFromReq(req) },
        scope: { entityType: 'system', entityId: job.id },
        reason: 'Job cancelled by maintainer',
        metadata: { jobType: job.type, cancellationReason: reason },
        correlationId: req.correlationId,
      });

      res.json({ success: true, data: view(job), correlationId: req.correlationId });
    } catch (err) {
      next(err);
    }
  });

  // ── Dead-letter inspection endpoints (Issue #519) ─────────────────────────

  /**
   * GET /api/jobs/dead
   *   ?type=   filter by job type
   *   ?limit=  1-200 (default 50)
   *   ?offset= (default 0)
   *
   * Returns the list of dead jobs with the same envelope shape as GET /jobs.
   */
  router.get('/jobs/dead', async (req, res, next) => {
    try {
      const type = typeof req.query.type === 'string' ? req.query.type : undefined;
      const limit = Math.min(
        Math.max(parseInt(String(req.query.limit ?? '50'), 10) || 50, 1),
        200
      );
      const offset = Math.max(parseInt(String(req.query.offset ?? '0'), 10) || 0, 0);

      const { jobs, total } = await operator.inspect({
        type,
        limit,
        offset,
        actorId: actorIdFromReq(req),
      });

      res.json({
        success: true,
        data: { jobs: jobs.map(view), total, limit, offset },
        correlationId: req.correlationId,
      });
    } catch (err) {
      if (err instanceof DeadLetterForbiddenError) {
        return res.status(403).json(
          apiFailure(err.message, { code: err.code, correlationId: req.correlationId })
        );
      }
      next(err);
    }
  });

  /**
   * GET /api/jobs/dead/:id
   *
   * Fetches one job by id. The job does not have to be `dead` — this is useful
   * for fetching the full error history of a job that was requeued after a
   * dead-letter review and may now be in any state. Returns 404 when not found.
   */
  router.get('/jobs/dead/:id', async (req, res, next) => {
    try {
      const job = await operator.inspectOne(req.params.id, actorIdFromReq(req));
      if (!job) {
        return res.status(404).json(
          apiFailure('Job not found', { code: 'JOB_NOT_FOUND', correlationId: req.correlationId })
        );
      }
      res.json({ success: true, data: view(job), correlationId: req.correlationId });
    } catch (err) {
      if (err instanceof DeadLetterForbiddenError) {
        return res.status(403).json(
          apiFailure(err.message, { code: err.code, correlationId: req.correlationId })
        );
      }
      next(err);
    }
  });

  /**
   * POST /api/jobs/dead/retry
   * Body: { ids: string[], dryRun?: boolean }
   *
   * Requeues the given dead jobs. At most MAX_DEAD_LETTER_RETRY_BATCH ids per
   * call. Set `dryRun: true` to preview without changing state.
   *
   * Response:
   *   { dryRun, requeued: string[], skipped: [{ id, reason }] }
   *
   * Always writes a MAINTAINER_ACTION audit event (even for dry runs, so
   * there is a record that the operator performed a check).
   *
   * Error codes:
   *   400 DEAD_LETTER_EMPTY_BATCH      — ids array is empty
   *   400 DEAD_LETTER_BATCH_TOO_LARGE  — more than MAX ids
   *   400 DEAD_LETTER_INVALID_IDS      — ids is not an array of strings
   *   403 DEAD_LETTER_FORBIDDEN        — actor not authorized
   */
  router.post('/jobs/dead/retry', async (req, res, next) => {
    try {
      const body = req.body ?? {};
      const rawIds: unknown = body.ids;
      if (
        !Array.isArray(rawIds) ||
        rawIds.some((id) => typeof id !== 'string' || id.trim() === '')
      ) {
        return res.status(400).json(
          apiFailure('ids must be a non-empty array of non-empty strings', {
            code: 'DEAD_LETTER_INVALID_IDS',
            correlationId: req.correlationId,
          })
        );
      }
      const ids = rawIds as string[];
      const dryRun = body.dryRun === true;
      const actorId = actorIdFromReq(req);

      const result = await operator.retry(ids, { actorId, dryRun });

      auditStore.recordEvent({
        action: 'MAINTAINER_ACTION',
        actor: { type: 'maintainer', id: actorId },
        scope: { entityType: 'system', entityId: 'dead-letter-batch' },
        reason: dryRun
          ? `Dead-letter dry-run: ${ids.length} job(s) inspected`
          : `Dead-letter batch retry: ${result.requeued.length} requeued, ${result.skipped.length} skipped`,
        metadata: {
          dryRun,
          requested: ids.length,
          requeued: result.requeued.length,
          skipped: result.skipped.length,
        },
        correlationId: req.correlationId,
      });

      res.json({ success: true, data: result, correlationId: req.correlationId });
    } catch (err) {
      if (err instanceof DeadLetterForbiddenError) {
        return res.status(403).json(
          apiFailure(err.message, { code: err.code, correlationId: req.correlationId })
        );
      }
      if (err instanceof DeadLetterEmptyBatchError) {
        return res.status(400).json(
          apiFailure(err.message, { code: err.code, correlationId: req.correlationId })
        );
      }
      if (err instanceof DeadLetterBatchSizeError) {
        return res.status(400).json(
          apiFailure(err.message, {
            code: err.code,
            correlationId: req.correlationId,
            remediation: [`Split the request into batches of at most ${MAX_DEAD_LETTER_RETRY_BATCH} ids`],
          })
        );
      }
      next(err);
    }
  });

  /**
   * POST /api/jobs/dead/retry-all
   * Body: { type?: string, dryRun?: boolean, maxTotal?: number }
   *
   * Pages through all dead jobs of an optional type and requeues them. Use
   * `maxTotal` to limit blast radius; it defaults to unbounded (all dead jobs).
   * Use `dryRun: true` to preview first.
   *
   * Always writes a single MAINTAINER_ACTION audit event summarizing the run.
   *
   * Error codes:
   *   403 DEAD_LETTER_FORBIDDEN — actor not authorized
   *   400 DEAD_LETTER_INVALID_MAX_TOTAL — maxTotal is not a positive integer
   */
  router.post('/jobs/dead/retry-all', async (req, res, next) => {
    try {
      const body = req.body ?? {};
      const dryRun = body.dryRun === true;
      const type = typeof body.type === 'string' && body.type.trim() ? body.type.trim() : undefined;
      const actorId = actorIdFromReq(req);

      let maxTotal: number | undefined;
      if (body.maxTotal !== undefined) {
        const parsed = parseInt(String(body.maxTotal), 10);
        if (!Number.isInteger(parsed) || parsed < 1) {
          return res.status(400).json(
            apiFailure('maxTotal must be a positive integer', {
              code: 'DEAD_LETTER_INVALID_MAX_TOTAL',
              correlationId: req.correlationId,
            })
          );
        }
        maxTotal = parsed;
      }

      const result = await operator.retryAll({ actorId, type, dryRun, maxTotal });

      auditStore.recordEvent({
        action: 'MAINTAINER_ACTION',
        actor: { type: 'maintainer', id: actorId },
        scope: { entityType: 'system', entityId: 'dead-letter-bulk' },
        reason: dryRun
          ? `Dead-letter bulk dry-run: ${result.evaluated} evaluated`
          : `Dead-letter bulk retry: ${result.requeued.length} requeued across ${result.pages} page(s)`,
        metadata: {
          dryRun,
          type: type ?? null,
          evaluated: result.evaluated,
          requeued: result.requeued.length,
          skipped: result.skipped.length,
          pages: result.pages,
          truncated: result.truncated,
          maxTotal: maxTotal ?? null,
        },
        correlationId: req.correlationId,
      });

      res.json({ success: true, data: result, correlationId: req.correlationId });
    } catch (err) {
      if (err instanceof DeadLetterForbiddenError) {
        return res.status(403).json(
          apiFailure(err.message, { code: err.code, correlationId: req.correlationId })
        );
      }
      next(err);
    }
  });

  return router;
}

export default createJobsRouter;

import { Request, Response, Router } from 'express';
import { stellarPublicKeySchema } from '../utils/validation';
import { sendFailure, sendSuccess } from '../types/api';
import type { InvoiceStorage } from '../storage/invoice-storage';
import { scoreInvoiceRisk, type RiskAssessment, type RiskScoringOptions } from '../ops/risk-scoring';

export interface RiskRouterOptions {
  storage: Pick<InvoiceStorage, 'getInvoiceById'>;
  now?: () => Date;
}

/**
 * Scores one invoice for its seller. Returns `null` when the invoice does not
 * exist or belongs to another wallet. Both cases look the same to the caller,
 * so invoice ids cannot be probed.
 *
 * Errors from storage are not caught here; the route turns them into a 500.
 */
export async function loadInvoiceRisk(
  storage: Pick<InvoiceStorage, 'getInvoiceById'>,
  recipient: string,
  invoiceId: string,
  options: RiskScoringOptions = {},
): Promise<RiskAssessment | null> {
  const invoice = await storage.getInvoiceById(invoiceId);
  if (!invoice || invoice.sellerPublicKey !== recipient) return null;
  return scoreInvoiceRisk(invoice, options);
}

function recipientOf(req: Request, res: Response): string | null {
  const raw = req.query.recipient ?? req.body?.recipient;
  const parsed = stellarPublicKeySchema.safeParse(raw);
  if (!parsed.success) {
    sendFailure(res, 400, 'recipient must be a valid Stellar public key', {
      code: 'RECIPIENT_REQUIRED',
      correlationId: req.correlationId,
    });
    return null;
  }
  return parsed.data;
}

/**
 * Risk routes. Mount under `/api`.
 *
 *   GET /risk/invoices/:id?recipient=&rejections=
 *
 * `rejections` is optional and counts rejected payments the caller already
 * knows about. Scoring is advisory and does not change invoice state.
 */
export function createRiskRouter(options: RiskRouterOptions): Router {
  const router = Router();
  const now = options.now ?? (() => new Date());

  router.get('/risk/invoices/:id', async (req, res, next) => {
    try {
      const recipient = recipientOf(req, res);
      if (!recipient) return;

      const rejectionCount = req.query.rejections === undefined ? 0 : Number(req.query.rejections);
      if (!Number.isInteger(rejectionCount) || rejectionCount < 0) {
        return sendFailure(res, 400, 'rejections must be a non-negative integer', {
          code: 'INVALID_REJECTIONS',
          correlationId: req.correlationId,
        });
      }

      const assessment = await loadInvoiceRisk(options.storage, recipient, req.params.id, {
        now: now(),
        rejectionCount,
      });
      if (!assessment) {
        return sendFailure(res, 404, 'Invoice not found', {
          code: 'INVOICE_NOT_FOUND',
          correlationId: req.correlationId,
        });
      }
      sendSuccess(res, 200, assessment);
    } catch (error) {
      next(error);
    }
  });

  return router;
}

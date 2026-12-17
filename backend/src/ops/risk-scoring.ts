/**
 * Explainable invoice risk scoring (#550).
 *
 * The score is a sum of named signals. Each signal carries its points and a
 * plain reason, so a seller can see exactly why an invoice scored as it did.
 * The function is pure: the same invoice, context and `now` always give the
 * same assessment. Nothing here blocks a payment or changes an invoice; the
 * result is advisory.
 *
 * Only fields the seller already sees on the invoice are read.
 */

import type { StoredInvoice } from '../storage/invoice-storage';

export type RiskLevel = 'low' | 'medium' | 'high' | 'critical';

export type RiskSignalId =
  | 'high_value'
  | 'prior_rejections'
  | 'unpaid_near_expiry'
  | 'stale_unpaid'
  | 'paid_without_payer'
  | 'missing_memo'
  | 'asset_without_issuer';

export interface RiskSignal {
  id: RiskSignalId;
  points: number;
  reason: string;
}

export interface RiskAssessment {
  invoiceId: string;
  /** 0 to 100. Sum of signal points, capped at 100. */
  score: number;
  level: RiskLevel;
  /** Only the signals that fired, in the order they are evaluated. */
  signals: RiskSignal[];
  evaluatedAt: string;
}

export interface RiskScoringOptions {
  /** Evaluation time. Defaults to the current time. */
  now?: Date;
  /** Count of rejected payments recorded against this invoice. Defaults to 0. */
  rejectionCount?: number;
}

/** Points per signal. Changing a weight changes scores, so update the docs too. */
export const RISK_WEIGHTS = {
  high_value: 20,
  /** Points per rejected payment. */
  prior_rejection_each: 15,
  /** Cap on the total from rejected payments. */
  prior_rejection_cap: 30,
  unpaid_near_expiry: 15,
  stale_unpaid: 10,
  paid_without_payer: 25,
  missing_memo: 10,
  asset_without_issuer: 15,
} as const;

export const RISK_THRESHOLDS = {
  /** Invoice amounts at or above this value add the high_value signal. */
  highValueAmount: 10_000,
  /** Unpaid invoices expiring within this window add unpaid_near_expiry. */
  nearExpiryMs: 60 * 60 * 1000,
  /** Unpaid invoices older than this add stale_unpaid. */
  staleAgeMs: 24 * 60 * 60 * 1000,
} as const;

/** Lower bounds for each level. Scores below `medium` are `low`. */
export const RISK_LEVEL_FLOORS: Record<Exclude<RiskLevel, 'low'>, number> = {
  medium: 25,
  high: 50,
  critical: 75,
};

export function riskLevelFor(score: number): RiskLevel {
  if (score >= RISK_LEVEL_FLOORS.critical) return 'critical';
  if (score >= RISK_LEVEL_FLOORS.high) return 'high';
  if (score >= RISK_LEVEL_FLOORS.medium) return 'medium';
  return 'low';
}

type ScorableInvoice = Pick<
  StoredInvoice,
  'id' | 'amount' | 'assetCode' | 'assetIssuer' | 'memo' | 'status' | 'createdAt' | 'expiresAt' | 'payerPublicKey'
>;

export function scoreInvoiceRisk(invoice: ScorableInvoice, options: RiskScoringOptions = {}): RiskAssessment {
  const now = options.now ?? new Date();
  const nowMs = now.getTime();
  const signals: RiskSignal[] = [];
  const add = (id: RiskSignalId, points: number, reason: string) => signals.push({ id, points, reason });

  if (invoice.amount >= RISK_THRESHOLDS.highValueAmount) {
    add(
      'high_value',
      RISK_WEIGHTS.high_value,
      `Amount ${invoice.amount} is at or above the ${RISK_THRESHOLDS.highValueAmount} high-value threshold.`,
    );
  }

  const rejections = Math.max(0, Math.floor(options.rejectionCount ?? 0));
  if (rejections > 0) {
    const points = Math.min(rejections * RISK_WEIGHTS.prior_rejection_each, RISK_WEIGHTS.prior_rejection_cap);
    add('prior_rejections', points, `${rejections} payment(s) were rejected for this invoice.`);
  }

  if (invoice.status === 'PENDING') {
    const msLeft = new Date(invoice.expiresAt).getTime() - nowMs;
    if (msLeft <= RISK_THRESHOLDS.nearExpiryMs) {
      add('unpaid_near_expiry', RISK_WEIGHTS.unpaid_near_expiry, 'Still unpaid and expires within 60 minutes.');
    }
    const ageMs = nowMs - new Date(invoice.createdAt).getTime();
    if (ageMs > RISK_THRESHOLDS.staleAgeMs) {
      add('stale_unpaid', RISK_WEIGHTS.stale_unpaid, 'Unpaid for more than 24 hours.');
    }
  }

  if (invoice.status === 'PAID' && !invoice.payerPublicKey) {
    add('paid_without_payer', RISK_WEIGHTS.paid_without_payer, 'Marked paid, but no payer wallet is recorded.');
  }

  if (!invoice.memo || invoice.memo.trim() === '') {
    add('missing_memo', RISK_WEIGHTS.missing_memo, 'No memo, so incoming payments cannot be matched reliably.');
  }

  if (invoice.assetCode !== 'XLM' && !invoice.assetIssuer) {
    add('asset_without_issuer', RISK_WEIGHTS.asset_without_issuer, `Asset ${invoice.assetCode} has no issuer recorded.`);
  }

  const score = Math.min(100, signals.reduce((sum, signal) => sum + signal.points, 0));
  return {
    invoiceId: invoice.id,
    score,
    level: riskLevelFor(score),
    signals,
    evaluatedAt: now.toISOString(),
  };
}

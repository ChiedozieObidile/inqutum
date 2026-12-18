import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  RISK_WEIGHTS,
  riskLevelFor,
  scoreInvoiceRisk,
} from '../src/ops/risk-scoring';
import { loadInvoiceRisk } from '../src/routes/risk.routes';
import type { StoredInvoice } from '../src/storage/invoice-storage';

const NOW = new Date('2026-06-01T12:00:00.000Z');
const SELLER = 'GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN';
const OTHER = 'GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H';
const ISSUER = 'GDUKMGUGDZQK6YHYA5Z6AY2G4XDSZPSZ3SW5UN3ARVMO6QSRDWP5YLEX';

function invoice(overrides: Partial<StoredInvoice> = {}): StoredInvoice {
  return {
    id: 'inv-1',
    sellerPublicKey: SELLER,
    amount: 100,
    assetCode: 'XLM',
    memo: 'INV-1',
    status: 'PENDING',
    createdAt: new Date(NOW.getTime() - 60 * 60 * 1000),
    expiresAt: new Date(NOW.getTime() + 6 * 60 * 60 * 1000),
    ...overrides,
  };
}

function signalIds(a: ReturnType<typeof scoreInvoiceRisk>) {
  return a.signals.map((s) => s.id);
}

describe('scoreInvoiceRisk', () => {
  it('scores a clean recent invoice as low with no signals', () => {
    const a = scoreInvoiceRisk(invoice(), { now: NOW });
    assert.equal(a.score, 0);
    assert.equal(a.level, 'low');
    assert.deepEqual(a.signals, []);
    assert.equal(a.evaluatedAt, NOW.toISOString());
  });

  it('adds high_value at the threshold, not below it', () => {
    assert.deepEqual(signalIds(scoreInvoiceRisk(invoice({ amount: 9_999.99 }), { now: NOW })), []);
    const a = scoreInvoiceRisk(invoice({ amount: 10_000 }), { now: NOW });
    assert.deepEqual(signalIds(a), ['high_value']);
    assert.equal(a.score, RISK_WEIGHTS.high_value);
    assert.match(a.signals[0].reason, /high-value threshold/);
  });

  it('flags an unpaid invoice that expires within 60 minutes', () => {
    const a = scoreInvoiceRisk(
      invoice({ expiresAt: new Date(NOW.getTime() + 30 * 60 * 1000) }),
      { now: NOW },
    );
    assert.deepEqual(signalIds(a), ['unpaid_near_expiry']);
  });

  it('flags an unpaid invoice older than 24 hours as stale', () => {
    const a = scoreInvoiceRisk(
      invoice({ createdAt: new Date(NOW.getTime() - 25 * 60 * 60 * 1000) }),
      { now: NOW },
    );
    assert.deepEqual(signalIds(a), ['stale_unpaid']);
  });

  it('does not apply time signals to paid, expired or cancelled invoices', () => {
    for (const status of ['PAID', 'EXPIRED', 'CANCELLED'] as const) {
      const a = scoreInvoiceRisk(
        invoice({
          status,
          payerPublicKey: OTHER,
          createdAt: new Date(NOW.getTime() - 48 * 60 * 60 * 1000),
          expiresAt: new Date(NOW.getTime() - 1000),
        }),
        { now: NOW },
      );
      assert.ok(!signalIds(a).includes('stale_unpaid'), status);
      assert.ok(!signalIds(a).includes('unpaid_near_expiry'), status);
    }
  });

  it('flags an invoice marked paid with no recorded payer', () => {
    const a = scoreInvoiceRisk(invoice({ status: 'PAID' }), { now: NOW });
    assert.deepEqual(signalIds(a), ['paid_without_payer']);
    assert.equal(a.score, RISK_WEIGHTS.paid_without_payer);
  });

  it('flags a missing or blank memo, including whitespace-only memos', () => {
    assert.deepEqual(signalIds(scoreInvoiceRisk(invoice({ memo: '' }), { now: NOW })), ['missing_memo']);
    assert.deepEqual(signalIds(scoreInvoiceRisk(invoice({ memo: '   ' }), { now: NOW })), ['missing_memo']);
  });

  it('flags a non-native asset without an issuer, but not XLM', () => {
    assert.deepEqual(
      signalIds(scoreInvoiceRisk(invoice({ assetCode: 'USDC' }), { now: NOW })),
      ['asset_without_issuer'],
    );
    assert.deepEqual(
      signalIds(scoreInvoiceRisk(invoice({ assetCode: 'USDC', assetIssuer: ISSUER }), { now: NOW })),
      [],
    );
  });

  it('scales prior rejections and caps their contribution', () => {
    const one = scoreInvoiceRisk(invoice(), { now: NOW, rejectionCount: 1 });
    assert.equal(one.score, RISK_WEIGHTS.prior_rejection_each);
    const many = scoreInvoiceRisk(invoice(), { now: NOW, rejectionCount: 10 });
    assert.equal(many.score, RISK_WEIGHTS.prior_rejection_cap);
  });

  it('treats negative or fractional rejection counts safely', () => {
    assert.equal(scoreInvoiceRisk(invoice(), { now: NOW, rejectionCount: -3 }).score, 0);
    assert.equal(
      scoreInvoiceRisk(invoice(), { now: NOW, rejectionCount: 1.9 }).score,
      RISK_WEIGHTS.prior_rejection_each,
    );
  });

  it('caps the total at 100 and keeps every signal explained', () => {
    const a = scoreInvoiceRisk(
      invoice({
        amount: 50_000,
        memo: '',
        assetCode: 'USDC',
        expiresAt: new Date(NOW.getTime() + 60_000),
        createdAt: new Date(NOW.getTime() - 48 * 60 * 60 * 1000),
      }),
      { now: NOW, rejectionCount: 5 },
    );
    assert.equal(a.score, 100);
    assert.equal(a.level, 'critical');
    assert.ok(a.signals.every((s) => s.reason.length > 0 && s.points > 0));
  });

  it('is deterministic for the same input and time', () => {
    const input = invoice({ amount: 12_000, memo: '' });
    assert.deepEqual(scoreInvoiceRisk(input, { now: NOW }), scoreInvoiceRisk(input, { now: NOW }));
  });

  it('maps scores to levels at the documented floors', () => {
    assert.equal(riskLevelFor(0), 'low');
    assert.equal(riskLevelFor(24), 'low');
    assert.equal(riskLevelFor(25), 'medium');
    assert.equal(riskLevelFor(50), 'high');
    assert.equal(riskLevelFor(75), 'critical');
  });
});

describe('loadInvoiceRisk (route logic)', () => {
  const storageWith = (record: StoredInvoice | null) => ({
    getInvoiceById: async () => record,
  });

  it('returns the assessment for the seller who owns the invoice', async () => {
    const a = await loadInvoiceRisk(storageWith(invoice({ memo: '' })), SELLER, 'inv-1', { now: NOW });
    assert.ok(a);
    assert.equal(a.score, RISK_WEIGHTS.missing_memo);
  });

  it('returns null for another wallet, indistinguishable from a missing invoice', async () => {
    assert.equal(await loadInvoiceRisk(storageWith(invoice()), OTHER, 'inv-1', { now: NOW }), null);
    assert.equal(await loadInvoiceRisk(storageWith(null), SELLER, 'missing', { now: NOW }), null);
  });

  it('propagates storage failures instead of hiding them', async () => {
    const failing = { getInvoiceById: async () => { throw new Error('db down'); } };
    await assert.rejects(loadInvoiceRisk(failing, SELLER, 'inv-1', { now: NOW }), /db down/);
  });
});

/**
 * Fuzz coverage for the canonical Horizon payment-verification contract (Issue #604).
 *
 * The existing boundary fuzz tests (#304, #542) exercise the *input* layer —
 * the Zod request schemas and `checkTxHash`. They do not fuzz the deeper
 * boundary where untrusted Horizon JSON meets settlement: `verifyHorizonPayment`,
 * the single module that decides whether an on-chain transaction may flip an
 * invoice to PAID (backend/src/services/payment-verification.ts).
 *
 * That function is the product's security boundary, so this suite fuzzes it
 * directly against malformed and adversarial Horizon transaction/operation
 * payloads and pins two invariants:
 *
 *   1. Robustness: it never throws and always returns a result whose code is a
 *      declared VerificationCode (so a malformed Horizon response can never
 *      crash the verify route or produce an undefined rejection).
 *   2. Fail-closed settlement (the authorization boundary): a payment is
 *      accepted only when it matches the invoice on all four checks — memo,
 *      destination, amount and asset — against the configured network. Any
 *      single-field mismatch is rejected with the exact documented code.
 *
 * Fuzzing stays within the HorizonOperationLike / HorizonTransactionLike
 * contract (operations is an array of operation objects; asset_code/asset_issuer
 * are string|undefined as the type declares), so the no-throw guarantee is
 * asserted for inputs callers can actually produce from Horizon.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  VERIFICATION_MESSAGES,
  verifyHorizonPayment,
  type ExpectedPayment,
  type HorizonOperationLike,
  type VerificationCode,
} from '../src/services/payment-verification';

const VALID_CODES = new Set<string>(Object.keys(VERIFICATION_MESSAGES));

const DEST = 'G' + 'D'.repeat(55); // 56-char StrKey account address
const FROM = 'G' + 'F'.repeat(55);
const MUXED = 'M' + 'A'.repeat(68); // 69-char muxed (M) address: 32-byte key + 8-byte id
const TX = 'a'.repeat(64);
const MEMO = 'inv-memo-604';

/** A payment that settles the baseline invoice exactly. */
function matchingOp(): HorizonOperationLike {
  return { type: 'payment', from: FROM, to: DEST, amount: '100.0000000', asset_type: 'native' };
}

const EXPECTED: ExpectedPayment = {
  memo: MEMO,
  amount: 100,
  destination: DEST,
  assetCode: 'XLM',
  network: 'TESTNET',
};

// Field-value pools. Asset code/issuer are kept string|null|undefined to match
// the declared (string) contract; every other field tolerates any JS value.
const ANY = [
  null, undefined, '', ' ', 'payment', 'path_payment_strict_send', 'path_payment_strict_receive',
  'create_account', 'native', 'credit_alphanum4', 'credit_alphanum12', 'XLM', 'USDC',
  0, 1, -1, 1.5, NaN, Infinity, -Infinity, '100', '100.0000000', '99.9999999', '100.0000001',
  '\u0000', '‮', 'x'.repeat(300), true, false, DEST, MUXED, TX, '0x' + 'a'.repeat(62),
  {}, [], '  100  ',
];
const ASSET_STR = [undefined, null, '', 'XLM', 'USDC', 'G' + 'I'.repeat(55), 'x'.repeat(300), '‮'];

const pick = <T,>(arr: readonly T[], seed: number): T => arr[((seed % arr.length) + arr.length) % arr.length];

function fuzzOperation(seed: number): HorizonOperationLike {
  return {
    type: pick(ANY, seed) as any,
    from: pick(ANY, seed + 1) as any,
    to: pick(ANY, seed + 2) as any,
    amount: pick(ANY, seed + 3) as any,
    asset_type: pick(ANY, seed + 4) as any,
    asset_code: pick(ASSET_STR, seed + 5) as any,
    asset_issuer: pick(ASSET_STR, seed + 6) as any,
    to_muxed_id: pick(ANY, seed + 7) as any,
  };
}

describe('verifyHorizonPayment fuzz: malformed Horizon payloads (Issue #604)', () => {
  it('never throws and always returns a declared VerificationCode across 1000 malformed payloads', () => {
    let accepts = 0;
    for (let seed = 0; seed < 1000; seed++) {
      // Every 50th seed is a genuine full match, so the accept path is fuzzed
      // around too (not only rejections). The rest are malformed.
      const fullMatch = seed % 50 === 0;

      const opCount = seed % 4; // 0..3 malformed operations, including the empty-operation case
      const operations = Array.from({ length: opCount }, (_, i) => fuzzOperation(seed * 11 + i * 7));
      if (fullMatch) operations.push(matchingOp());

      const envelope = pick(['', 'v1', 'fee_bump', null, 'tx'], seed);
      const transaction = fullMatch
        ? { memo: MEMO, memo_type: 'text' }
        : seed % 17 === 0
          ? (pick([null, {}, undefined], seed) as any)
          : {
              memo: pick(ANY, seed + 2) as any,
              memo_type: pick(['text', 'id', 'hash', 'none', null], seed) as any,
              envelope_type: envelope as any,
              inner_transaction:
                envelope === 'fee_bump'
                  ? (pick([null, { memo: pick(ANY, seed) }, {}], seed) as any)
                  : null,
            };

      let result: ReturnType<typeof verifyHorizonPayment> | undefined;
      assert.doesNotThrow(() => {
        result = verifyHorizonPayment({
          txHash: fullMatch ? TX : (pick([TX, ...ANY], seed) as any),
          expected: EXPECTED,
          transaction,
          operations,
          network: fullMatch ? 'TESTNET' : (pick(['TESTNET', 'PUBLIC', undefined, null, '', 123], seed) as any),
        });
      }, `seed ${seed}`);

      assert.ok(result, `seed ${seed} produced no result`);
      if (result!.ok) {
        accepts++;
        // An accept is only reachable through a genuine full match.
        assert.equal(result!.value.memo, MEMO, `seed ${seed} settled with wrong memo`);
        assert.equal(result!.value.to, DEST, `seed ${seed} settled with wrong destination`);
        assert.equal(result!.value.assetCode, 'XLM', `seed ${seed} settled with wrong asset`);
      } else {
        assert.ok(VALID_CODES.has(result!.code), `seed ${seed} returned unknown code ${result!.code}`);
      }
    }
    // Guard against a vacuous test: the accept branch must actually be reached.
    assert.equal(accepts, 20, 'the 20 full-match seeds must settle');
  });

  it('normal path: an exact Horizon match settles the invoice', () => {
    const r = verifyHorizonPayment({
      txHash: TX,
      expected: EXPECTED,
      transaction: { memo: MEMO, memo_type: 'text' },
      operations: [matchingOp()],
      network: 'TESTNET',
    });
    assert.ok(r.ok);
    assert.equal(r.value.txHash, TX);
    assert.equal(r.value.amount, '100.0000000');
    assert.equal(r.value.memo, MEMO);
    assert.equal(r.value.to, DEST);
    assert.equal(r.value.assetCode, 'XLM');
  });

  it('fail-closed: any single-field mismatch is rejected with its documented code', () => {
    const base = () => ({
      txHash: TX,
      expected: EXPECTED,
      transaction: { memo: MEMO, memo_type: 'text' } as any,
      operations: [matchingOp()],
      network: 'TESTNET',
    });

    const cases: Array<{ label: string; mutate: (i: ReturnType<typeof base>) => void; code: VerificationCode }> = [
      { label: 'missing hash', mutate: (i) => { i.txHash = '' as any; }, code: 'MISSING_TX_HASH' },
      { label: 'malformed hash', mutate: (i) => { i.txHash = 'zz' as any; }, code: 'INVALID_TX_HASH' },
      { label: 'wrong network', mutate: (i) => { i.network = 'PUBLIC'; }, code: 'NETWORK_MISMATCH' },
      { label: 'no payment op', mutate: (i) => { i.operations = [{ type: 'create_account', to: DEST } as any]; }, code: 'NO_PAYMENT_OPERATION' },
      { label: 'wrong memo', mutate: (i) => { i.transaction = { memo: 'other', memo_type: 'text' }; }, code: 'MEMO_MISMATCH' },
      { label: 'wrong destination', mutate: (i) => { i.operations = [{ ...matchingOp(), to: FROM }]; }, code: 'DESTINATION_MISMATCH' },
      { label: 'wrong amount', mutate: (i) => { i.operations = [{ ...matchingOp(), amount: '99.0000000' }]; }, code: 'AMOUNT_MISMATCH' },
      { label: 'wrong asset (credit look-alike of XLM)', mutate: (i) => { i.operations = [{ type: 'payment', from: FROM, to: DEST, amount: '100.0000000', asset_type: 'credit_alphanum4', asset_code: 'XLM', asset_issuer: 'G' + 'I'.repeat(55) }]; }, code: 'ASSET_MISMATCH' },
    ];

    for (const { label, mutate, code } of cases) {
      const input = base();
      mutate(input);
      const r = verifyHorizonPayment(input);
      assert.equal(r.ok, false, `${label} should be rejected`);
      if (!r.ok) assert.equal(r.code, code, `${label}`);
    }
  });

  it('rejects a path payment even when destination, amount and asset would match', () => {
    const r = verifyHorizonPayment({
      txHash: TX,
      expected: EXPECTED,
      transaction: { memo: MEMO, memo_type: 'text' },
      operations: [{ type: 'path_payment_strict_receive', from: FROM, to: DEST, amount: '100.0000000', asset_type: 'native' }],
      network: 'TESTNET',
    });
    assert.equal(r.ok, false);
    if (!r.ok) assert.equal(r.code, 'NO_PAYMENT_OPERATION');
  });
});

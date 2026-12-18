/**
 * Cryptographic provenance for imported records tests (Issue #461).
 *
 * Covers:
 *  - Normal path: HMAC-SHA256, Ed25519, and Stellar SEP-53 batch/record signing,
 *    verification, metadata._provenance embedding, idempotent re-plan, and rollback.
 *  - Failure path: tampered fields, broken hash chain, wrong source digest,
 *    invalid signature, algorithm mismatch, post-dated/expired manifests, DB failure rollback.
 *  - Retry path: idempotent batch re-verification, conflict detection on mutated
 *    payload under same batchId, bounded FIFO replay cache eviction, recovery retry.
 *  - Authorization path: untrusted signer, revoked signer, expired signer,
 *    unauthorized role (import vs rollback), and unauthorized source scope.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import * as StellarSdk from '@stellar/stellar-sdk';

import { planImport, type ExistingInvoice } from '../src/imports/import-pipeline';
import { applyImport, rollbackImport, type ImportClient } from '../src/imports/import-executor';
import {
  PROVENANCE_VERSION,
  PROVENANCE_METADATA_KEY,
  ImportProvenanceError,
  ImportProvenanceVerifier,
  InMemoryProvenanceTrustStore,
  computeRecordDigest,
  computeSourceDigest,
  createImportProvenance,
  extractRecordProvenance,
  verifyRecordProvenance,
} from '../src/imports/import-provenance';

const SELLER = StellarSdk.Keypair.random().publicKey();
const HMAC_SECRET = '0123456789abcdef0123456789abcdef-provenance-key';
const SOURCE_CSV = `externalId,sellerPublicKey,amount,description,metadata\nEXT-1,${SELLER},100,Design work,"{""project"":""alpha""}"\nEXT-2,${SELLER},250,Audit work,"{""project"":""beta""}"\n`;

function makeRows() {
  return [
    {
      line: 2,
      values: {
        externalId: 'EXT-1',
        sellerPublicKey: SELLER,
        amount: '100',
        assetCode: '',
        assetIssuer: '',
        description: 'Design work',
        metadata: '{"project":"alpha"}',
      },
    },
    {
      line: 3,
      values: {
        externalId: 'EXT-2',
        sellerPublicKey: SELLER,
        amount: '250',
        assetCode: '',
        assetIssuer: '',
        description: 'Audit work',
        metadata: '{"project":"beta"}',
      },
    },
  ];
}

function makeRecordingClient(options: { failOnInsert?: number } = {}) {
  const insertedMetadata: Record<string, unknown>[] = [];
  const log: string[] = [];
  let inserts = 0;

  const client: ImportClient & {
    log: string[];
    insertedMetadata: Record<string, unknown>[];
    released: boolean;
  } = {
    log,
    insertedMetadata,
    released: false,
    async query(text: string, params: unknown[] = []) {
      const trimmed = text.trim();
      if (trimmed === 'BEGIN' || trimmed === 'COMMIT' || trimmed === 'ROLLBACK') {
        log.push(trimmed);
        return { rows: [], rowCount: 0 };
      }
      if (trimmed.startsWith('INSERT INTO invoices')) {
        inserts += 1;
        if (options.failOnInsert !== undefined && inserts > options.failOnInsert) {
          throw new Error('simulated transient db error');
        }
        log.push('INSERT');
        // metadata is param index 12 (id=0, seller=1..expires_at=11, metadata=12)
        const metaRaw = params[12];
        if (typeof metaRaw === 'string') {
          insertedMetadata.push(JSON.parse(metaRaw) as Record<string, unknown>);
        }
        return { rows: [{ id: params[0] }], rowCount: 1 };
      }
      if (trimmed.startsWith('SELECT * FROM invoices')) {
        log.push('SELECT FOR UPDATE');
        return { rows: [{ id: params[0], description: 'old', metadata: { existing: true }, version: 1 }], rowCount: 1 };
      }
      if (trimmed.startsWith('UPDATE invoices')) {
        log.push('UPDATE');
        return { rows: [], rowCount: 1 };
      }
      if (trimmed.startsWith('DELETE FROM invoices')) {
        log.push('DELETE');
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
    release() {
      client.released = true;
    },
  };
  return client;
}

describe('Import Cryptographic Provenance (#461)', () => {
  describe('Normal Path', () => {
    it('signs and verifies batch provenance using HMAC-SHA256, embeds metadata._provenance, and preserves user metadata', async () => {
      const now = new Date('2026-12-18T10:00:00.000Z');
      const plan = planImport(makeRows(), { now });
      const trustStore = new InMemoryProvenanceTrustStore([
        {
          signerId: 'maintainer-hmac-1',
          algorithm: 'hmac-sha256',
          verificationKey: HMAC_SECRET,
          roles: ['MAINTAINER'],
          allowedSources: ['imports/*'],
        },
      ]);
      const verifier = new ImportProvenanceVerifier({ trustStore });
      const bundle = createImportProvenance({
        batchId: 'batch-hmac-001',
        source: 'imports/december.csv',
        sourceContent: SOURCE_CSV,
        rows: plan.rows,
        signerId: 'maintainer-hmac-1',
        signerRole: 'MAINTAINER',
        algorithm: 'hmac-sha256',
        signingKey: HMAC_SECRET,
        signedAt: now,
      });

      const client = makeRecordingClient();
      const result = await applyImport({ connect: async () => client }, plan, {
        source: 'imports/december.csv',
        now: () => now,
        provenance: { bundle, verifier, sourceContent: SOURCE_CSV },
      });

      assert.equal(result.created.length, 2);
      assert.equal(result.provenance?.version, PROVENANCE_VERSION);
      assert.equal(result.provenance?.batchId, 'batch-hmac-001');
      assert.equal(result.provenance?.sourceDigest, computeSourceDigest(SOURCE_CSV));
      assert.deepEqual(result.snapshot.provenance, result.provenance);
      assert.equal(client.insertedMetadata.length, 2);

      // Verify user metadata preserved and _provenance embedded + cryptographically valid
      const firstMeta = client.insertedMetadata[0]!;
      assert.equal(firstMeta.project, 'alpha');
      assert.ok(PROVENANCE_METADATA_KEY in firstMeta);
      const firstProv = extractRecordProvenance(firstMeta);
      assert.ok(firstProv);
      assert.equal(firstProv.recordDigest, computeRecordDigest(plan.rows[0]!));
      verifyRecordProvenance(plan.rows[0]!, firstProv, result.provenance!);

      // Verify chain linkage between row 1 and row 2
      const secondProv = extractRecordProvenance(client.insertedMetadata[1]!)!;
      assert.equal(secondProv.previousChainHash, firstProv.chainHash);
      assert.equal(secondProv.chainHash, result.provenance!.rootChainHash);

      // Verify re-planning against existing row with embedded _provenance stays idempotent (skip)
      const existing: ExistingInvoice = {
        id: result.created[0]!.id,
        externalId: 'EXT-1',
        memo: result.created[0]!.memo,
        status: 'PENDING',
        amount: 100,
        assetCode: 'XLM',
        assetIssuer: null,
        sellerPublicKey: SELLER,
        sellerName: null,
        sellerEmail: null,
        customerName: null,
        customerEmail: null,
        description: 'Design work',
        expiresAt: new Date('2026-12-25T10:00:00.000Z'),
        metadata: firstMeta,
      };
      const replan = planImport([makeRows()[0]!], { existing: [existing], now });
      assert.equal(replan.counts.skip, 1);

      // Verify authorized rollback succeeds with provenance check
      const undoClient = makeRecordingClient();
      const rollback = await rollbackImport({ connect: async () => undoClient }, result.snapshot, undefined, {
        verifier,
        requireProvenance: true,
        now,
      });
      assert.equal(rollback.deleted, 2);
    });

    it('signs and verifies provenance using asymmetric Ed25519 keys', () => {
      const now = new Date('2026-12-18T10:00:00.000Z');
      const { publicKey, privateKey } = generateKeyPairSync('ed25519');
      const plan = planImport(makeRows(), { now });
      const trustStore = new InMemoryProvenanceTrustStore([
        {
          signerId: 'ed25519-operator-1',
          algorithm: 'ed25519',
          verificationKey: publicKey,
          roles: ['IMPORT_OPERATOR'],
        },
      ]);
      const verifier = new ImportProvenanceVerifier({ trustStore });
      const bundle = createImportProvenance({
        batchId: 'batch-ed25519-001',
        source: 'partner-export.ndjson',
        sourceContent: SOURCE_CSV,
        rows: plan.rows,
        signerId: 'ed25519-operator-1',
        signerRole: 'IMPORT_OPERATOR',
        algorithm: 'ed25519',
        signingKey: privateKey,
        signedAt: now,
      });

      const verified = verifier.verifyBundle(bundle, {
        now,
        expectedSourceContent: SOURCE_CSV,
        expectedRows: plan.rows,
      });
      assert.equal(verified.valid, true);
      assert.equal(verified.algorithm, 'ed25519');
      assert.equal(verified.replayed, false);
    });

    it('signs and verifies provenance using Stellar SEP-53 Ed25519 keypairs', () => {
      const now = new Date('2026-12-18T10:00:00.000Z');
      const kp = StellarSdk.Keypair.random();
      const plan = planImport(makeRows(), { now });
      const trustStore = new InMemoryProvenanceTrustStore([
        {
          signerId: kp.publicKey(),
          algorithm: 'stellar-sep53',
          verificationKey: kp.publicKey(),
          roles: ['OWNER'],
        },
      ]);
      const verifier = new ImportProvenanceVerifier({ trustStore });
      const bundle = createImportProvenance({
        batchId: 'batch-sep53-001',
        source: 'wallet-import.csv',
        sourceContent: SOURCE_CSV,
        rows: plan.rows,
        signerId: kp.publicKey(),
        signerRole: 'OWNER',
        algorithm: 'stellar-sep53',
        signingKey: kp.secret(),
        signedAt: now,
      });

      const verified = verifier.verifyBundle(bundle, {
        now,
        expectedSourceContent: SOURCE_CSV,
        expectedRows: plan.rows,
      });
      assert.equal(verified.valid, true);
      assert.equal(verified.algorithm, 'stellar-sep53');
      assert.equal(verified.signerId, kp.publicKey());
    });
  });

  describe('Failure Path', () => {
    it('rejects tampered record content before opening a DB transaction', async () => {
      const now = new Date('2026-12-18T10:00:00.000Z');
      const plan = planImport(makeRows(), { now });
      const trustStore = new InMemoryProvenanceTrustStore([
        { signerId: 'op-1', algorithm: 'hmac-sha256', verificationKey: HMAC_SECRET, roles: ['MAINTAINER'] },
      ]);
      const verifier = new ImportProvenanceVerifier({ trustStore });
      const bundle = createImportProvenance({
        batchId: 'batch-tamper-1',
        source: 'imports/a.csv',
        sourceContent: SOURCE_CSV,
        rows: plan.rows,
        signerId: 'op-1',
        signerRole: 'MAINTAINER',
        algorithm: 'hmac-sha256',
        signingKey: HMAC_SECRET,
        signedAt: now,
      });

      // Mutate amount after signing
      plan.rows[0]!.invoice!.amount = 9999;
      const client = makeRecordingClient();

      await assert.rejects(
        () =>
          applyImport({ connect: async () => client }, plan, {
            source: 'imports/a.csv',
            now: () => now,
            provenance: { bundle, verifier, sourceContent: SOURCE_CSV },
          }),
        (err: unknown) => err instanceof ImportProvenanceError && err.code === 'PROVENANCE_CHAIN_MISMATCH'
      );
      assert.deepEqual(client.log, [], 'DB transaction must never start when provenance fails');
    });

    it('rejects tampered manifest signature and source content mismatch', () => {
      const now = new Date('2026-12-18T10:00:00.000Z');
      const plan = planImport(makeRows(), { now });
      const trustStore = new InMemoryProvenanceTrustStore([
        { signerId: 'op-1', algorithm: 'hmac-sha256', verificationKey: HMAC_SECRET, roles: ['MAINTAINER'] },
      ]);
      const verifier = new ImportProvenanceVerifier({ trustStore });
      const bundle = createImportProvenance({
        batchId: 'batch-bad-sig',
        source: 'imports/a.csv',
        sourceContent: SOURCE_CSV,
        rows: plan.rows,
        signerId: 'op-1',
        signerRole: 'MAINTAINER',
        algorithm: 'hmac-sha256',
        signingKey: HMAC_SECRET,
        signedAt: now,
      });

      const badSigManifest = { ...bundle.manifest, signature: 'ff'.repeat(32) };
      assert.throws(
        () => verifier.verifyManifest(badSigManifest, { now }),
        (err: unknown) => err instanceof ImportProvenanceError && err.code === 'PROVENANCE_SIGNATURE_INVALID'
      );

      assert.throws(
        () => verifier.verifyManifest(bundle.manifest, { now, expectedSourceContent: SOURCE_CSV + '#tampered' }),
        (err: unknown) => err instanceof ImportProvenanceError && err.code === 'PROVENANCE_DIGEST_MISMATCH'
      );

      // Public-only Stellar Keypair cannot sign
      const pubOnly = StellarSdk.Keypair.fromPublicKey(StellarSdk.Keypair.random().publicKey());
      assert.throws(
        () =>
          createImportProvenance({
            batchId: 'batch-pubonly',
            source: 'imports/a.csv',
            sourceContent: SOURCE_CSV,
            rows: plan.rows,
            signerId: pubOnly.publicKey(),
            signerRole: 'OWNER',
            algorithm: 'stellar-sep53',
            signingKey: pubOnly,
            signedAt: now,
          }),
        (err: unknown) => err instanceof ImportProvenanceError && err.code === 'PROVENANCE_KEY_INVALID'
      );

      // Corrupted bundle.records must fail without polluting trackedBatches replay cache
      const brokenRecords = new Map(bundle.records);
      brokenRecords.delete(3);
      assert.throws(
        () => verifier.verifyBundle({ manifest: bundle.manifest, records: brokenRecords }, { now, expectedRows: plan.rows }),
        (err: unknown) => err instanceof ImportProvenanceError && err.code === 'PROVENANCE_CHAIN_MISMATCH'
      );
      assert.equal(verifier.trackedCount, 0);
    });

    it('rejects expired or post-dated provenance manifests', () => {
      const signedAt = new Date('2026-12-18T10:00:00.000Z');
      const plan = planImport(makeRows(), { now: signedAt });
      const trustStore = new InMemoryProvenanceTrustStore([
        { signerId: 'op-1', algorithm: 'hmac-sha256', verificationKey: HMAC_SECRET, roles: ['MAINTAINER'] },
      ]);
      const verifier = new ImportProvenanceVerifier({ trustStore, defaultMaxAgeMs: 60_000, defaultAllowedSkewMs: 5_000 });
      const bundle = createImportProvenance({
        batchId: 'batch-clock',
        source: 'imports/a.csv',
        sourceContent: SOURCE_CSV,
        rows: plan.rows,
        signerId: 'op-1',
        signerRole: 'MAINTAINER',
        algorithm: 'hmac-sha256',
        signingKey: HMAC_SECRET,
        signedAt,
      });

      // Expired
      assert.throws(
        () => verifier.verifyManifest(bundle.manifest, { now: new Date(signedAt.getTime() + 120_000) }),
        (err: unknown) => err instanceof ImportProvenanceError && err.code === 'PROVENANCE_STALE_OR_POSTDATED'
      );
      // Post-dated
      assert.throws(
        () => verifier.verifyManifest(bundle.manifest, { now: new Date(signedAt.getTime() - 30_000) }),
        (err: unknown) => err instanceof ImportProvenanceError && err.code === 'PROVENANCE_STALE_OR_POSTDATED'
      );
    });

    it('rolls back cleanly if a DB write fails mid-batch without committing partial provenance', async () => {
      const now = new Date('2026-12-18T10:00:00.000Z');
      const plan = planImport(makeRows(), { now });
      const trustStore = new InMemoryProvenanceTrustStore([
        { signerId: 'op-1', algorithm: 'hmac-sha256', verificationKey: HMAC_SECRET, roles: ['MAINTAINER'] },
      ]);
      const verifier = new ImportProvenanceVerifier({ trustStore });
      const bundle = createImportProvenance({
        batchId: 'batch-db-fail',
        source: 'imports/a.csv',
        sourceContent: SOURCE_CSV,
        rows: plan.rows,
        signerId: 'op-1',
        signerRole: 'MAINTAINER',
        algorithm: 'hmac-sha256',
        signingKey: HMAC_SECRET,
        signedAt: now,
      });
      const failingClient = makeRecordingClient({ failOnInsert: 1 });

      await assert.rejects(
        () =>
          applyImport({ connect: async () => failingClient }, plan, {
            source: 'imports/a.csv',
            now: () => now,
            provenance: { bundle, verifier, sourceContent: SOURCE_CSV },
          }),
        /simulated transient db error/
      );
      assert.ok(failingClient.log.includes('ROLLBACK'));
      assert.ok(!failingClient.log.includes('COMMIT'));
      assert.equal(failingClient.released, true);
    });
  });

  describe('Retry Path', () => {
    it('allows idempotent retry of identical batch and rejects conflicting retry under same batchId', async () => {
      const now = new Date('2026-12-18T10:00:00.000Z');
      const plan = planImport(makeRows(), { now });
      const trustStore = new InMemoryProvenanceTrustStore([
        { signerId: 'op-1', algorithm: 'hmac-sha256', verificationKey: HMAC_SECRET, roles: ['MAINTAINER'] },
      ]);
      const verifier = new ImportProvenanceVerifier({ trustStore, maxTrackedBatches: 2 });
      const bundle = createImportProvenance({
        batchId: 'batch-retry-1',
        source: 'imports/a.csv',
        sourceContent: SOURCE_CSV,
        rows: plan.rows,
        signerId: 'op-1',
        signerRole: 'MAINTAINER',
        algorithm: 'hmac-sha256',
        signingKey: HMAC_SECRET,
        signedAt: now,
      });

      const first = verifier.verifyBundle(bundle, { now, expectedRows: plan.rows });
      assert.equal(first.replayed, false);

      // Identical retry succeeds idempotently
      const second = verifier.verifyBundle(bundle, { now, expectedRows: plan.rows });
      assert.equal(second.replayed, true);
      assert.equal(second.rootChainHash, first.rootChainHash);

      // Mutated batch reusing same batchId is rejected with 409 PROVENANCE_CONFLICT
      const mutatedRows = makeRows();
      mutatedRows[0]!.values.amount = '500';
      const mutatedPlan = planImport(mutatedRows, { now });
      const mutatedBundle = createImportProvenance({
        batchId: 'batch-retry-1',
        source: 'imports/a.csv',
        sourceContent: SOURCE_CSV + '\n',
        rows: mutatedPlan.rows,
        signerId: 'op-1',
        signerRole: 'MAINTAINER',
        algorithm: 'hmac-sha256',
        signingKey: HMAC_SECRET,
        signedAt: now,
      });
      assert.throws(
        () => verifier.verifyBundle(mutatedBundle, { now, expectedRows: mutatedPlan.rows }),
        (err: unknown) =>
          err instanceof ImportProvenanceError && err.code === 'PROVENANCE_CONFLICT' && err.httpStatus === 409
      );

      // Bounded replay cache evicts oldest FIFO entry without unbounded memory growth
      for (const id of ['batch-retry-2', 'batch-retry-3']) {
        const b = createImportProvenance({
          batchId: id,
          source: 'imports/a.csv',
          sourceContent: SOURCE_CSV,
          rows: plan.rows,
          signerId: 'op-1',
          signerRole: 'MAINTAINER',
          algorithm: 'hmac-sha256',
          signingKey: HMAC_SECRET,
          signedAt: now,
        });
        verifier.verifyBundle(b, { now, expectedRows: plan.rows });
      }
      assert.equal(verifier.trackedCount, 2);
    });
  });

  describe('Authorization Path', () => {
    it('enforces signer trust, revocation, expiration, source scope, and import vs rollback roles', async () => {
      const now = new Date('2026-12-18T10:00:00.000Z');
      const plan = planImport(makeRows(), { now });
      const trustStore = new InMemoryProvenanceTrustStore([
        {
          signerId: 'partner-1',
          algorithm: 'hmac-sha256',
          verificationKey: HMAC_SECRET,
          roles: ['EXTERNAL_PARTNER'],
        },
        {
          signerId: 'import-op-1',
          algorithm: 'hmac-sha256',
          verificationKey: HMAC_SECRET,
          roles: ['IMPORT_OPERATOR'],
          allowedSources: ['imports/allowed-*'],
        },
        {
          signerId: 'expired-op',
          algorithm: 'hmac-sha256',
          verificationKey: HMAC_SECRET,
          roles: ['MAINTAINER'],
          expiresAt: '2026-12-17T00:00:00.000Z',
        },
      ]);
      const verifier = new ImportProvenanceVerifier({ trustStore });

      // Untrusted signer
      const untrusted = createImportProvenance({
        batchId: 'b-untrusted',
        source: 'imports/allowed-1.csv',
        sourceContent: SOURCE_CSV,
        rows: plan.rows,
        signerId: 'unknown-signer',
        signerRole: 'MAINTAINER',
        algorithm: 'hmac-sha256',
        signingKey: HMAC_SECRET,
        signedAt: now,
      });
      assert.throws(
        () => verifier.verifyBundle(untrusted, { now }),
        (e: unknown) => e instanceof ImportProvenanceError && e.code === 'PROVENANCE_UNTRUSTED_SIGNER' && e.httpStatus === 403
      );

      // EXTERNAL_PARTNER cannot execute import writes
      const partnerBundle = createImportProvenance({
        batchId: 'b-partner',
        source: 'imports/allowed-1.csv',
        sourceContent: SOURCE_CSV,
        rows: plan.rows,
        signerId: 'partner-1',
        signerRole: 'EXTERNAL_PARTNER',
        algorithm: 'hmac-sha256',
        signingKey: HMAC_SECRET,
        signedAt: now,
      });
      assert.throws(
        () => verifier.verifyBundle(partnerBundle, { now, operation: 'import' }),
        (e: unknown) => e instanceof ImportProvenanceError && e.code === 'PROVENANCE_UNAUTHORIZED_ROLE' && e.httpStatus === 403
      );

      // Source scope violation
      const wrongSource = createImportProvenance({
        batchId: 'b-scope',
        source: 'imports/forbidden.csv',
        sourceContent: SOURCE_CSV,
        rows: plan.rows,
        signerId: 'import-op-1',
        signerRole: 'IMPORT_OPERATOR',
        algorithm: 'hmac-sha256',
        signingKey: HMAC_SECRET,
        signedAt: now,
      });
      assert.throws(
        () => verifier.verifyBundle(wrongSource, { now, operation: 'import' }),
        (e: unknown) => e instanceof ImportProvenanceError && e.code === 'PROVENANCE_UNAUTHORIZED_SOURCE' && e.httpStatus === 403
      );

      // IMPORT_OPERATOR can import within scope, but CANNOT authorize rollback
      const validOpBundle = createImportProvenance({
        batchId: 'b-op-ok',
        source: 'imports/allowed-ok.csv',
        sourceContent: SOURCE_CSV,
        rows: plan.rows,
        signerId: 'import-op-1',
        signerRole: 'IMPORT_OPERATOR',
        algorithm: 'hmac-sha256',
        signingKey: HMAC_SECRET,
        signedAt: now,
      });
      const applyClient = makeRecordingClient();
      const applied = await applyImport({ connect: async () => applyClient }, plan, {
        source: 'imports/allowed-ok.csv',
        now: () => now,
        provenance: { bundle: validOpBundle, verifier },
      });

      const undoClient = makeRecordingClient();
      await assert.rejects(
        () =>
          rollbackImport({ connect: async () => undoClient }, applied.snapshot, undefined, {
            verifier,
            requireProvenance: true,
            now,
          }),
        (e: unknown) => e instanceof ImportProvenanceError && e.code === 'PROVENANCE_UNAUTHORIZED_ROLE'
      );
      assert.deepEqual(undoClient.log, []);

      // Revoked signer is rejected
      trustStore.revoke('import-op-1');
      assert.throws(
        () => verifier.verifyBundle(validOpBundle, { now }),
        (e: unknown) => e instanceof ImportProvenanceError && e.code === 'PROVENANCE_REVOKED_SIGNER' && e.httpStatus === 403
      );

      // Expired signer is rejected
      const expiredBundle = createImportProvenance({
        batchId: 'b-exp',
        source: 'imports/allowed-ok.csv',
        sourceContent: SOURCE_CSV,
        rows: plan.rows,
        signerId: 'expired-op',
        signerRole: 'MAINTAINER',
        algorithm: 'hmac-sha256',
        signingKey: HMAC_SECRET,
        signedAt: now,
      });
      assert.throws(
        () => verifier.verifyBundle(expiredBundle, { now }),
        (e: unknown) => e instanceof ImportProvenanceError && e.code === 'PROVENANCE_EXPIRED_SIGNER' && e.httpStatus === 403
      );
    });
  });
});

/**
 * Cryptographic provenance for import undo snapshots (#413).
 *
 * The snapshot is the only undo for a committed import, so it is treated as
 * data that may have been corrupted or edited between apply and rollback:
 * every replayable field is covered by a SHA-256 digest that rollback verifies
 * before opening a connection.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { planImport } from '../src/imports/import-pipeline';
import {
  applyImport,
  computeSnapshotDigest,
  rollbackImport,
  verifyImportSnapshot,
  withProvenance,
  ImportProvenanceError,
  type ImportClient,
  type ImportDatabase,
  type ImportSnapshot,
} from '../src/imports/import-executor';

const SELLER = `G${'A'.repeat(55)}`;

function row(overrides: Record<string, string> = {}, line = 2) {
  return {
    line,
    values: {
      externalId: '',
      sellerPublicKey: SELLER,
      amount: '100',
      assetCode: '',
      assetIssuer: '',
      description: '',
      ...overrides,
    },
  };
}

function existing(overrides: Record<string, unknown> = {}) {
  return {
    id: 'inv-1',
    externalId: 'SRC-1',
    memo: 'INV-ABC-DEF',
    status: 'PENDING',
    amount: 100,
    assetCode: 'XLM',
    assetIssuer: null,
    sellerPublicKey: SELLER,
    sellerName: null,
    sellerEmail: null,
    customerName: null,
    customerEmail: null,
    description: 'Order 1',
    expiresAt: new Date('2026-12-25T00:00:00.000Z'),
    metadata: null,
    ...overrides,
  };
}

function recordingClient() {
  const log: string[] = [];
  const state = {
    log,
    released: false,
    async query(text: string, params: unknown[] = []) {
      const trimmed = text.trim();
      if (trimmed === 'BEGIN' || trimmed === 'COMMIT' || trimmed === 'ROLLBACK') {
        log.push(trimmed);
        return { rows: [], rowCount: 0 };
      }
      log.push(trimmed.replace(/\s+/g, ' ').trim());
      if (trimmed.startsWith('INSERT INTO invoices')) {
        return { rows: [{ id: params[0] }], rowCount: 1 };
      }
      if (trimmed.startsWith('SELECT * FROM invoices')) {
        return { rows: [{ id: params[0], description: 'old', version: 1 }], rowCount: 1 };
      }
      if (trimmed.startsWith('DELETE FROM invoices')) {
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
    release() {
      state.released = true;
    },
  };
  return state as typeof state & ImportClient;
}

function database(client: ImportClient): ImportDatabase {
  return { connect: async () => client };
}

/** A database that fails the test if rollback touches it before verifying. */
function forbiddenDatabase(): ImportDatabase {
  return {
    connect: async () => {
      throw new Error('rollback must verify provenance before opening a connection');
    },
  };
}

async function appliedSnapshot(): Promise<ImportSnapshot> {
  const plan = planImport(
    [row({ externalId: 'A-1' }), row({ externalId: 'SRC-1', description: 'new' })],
    { existing: [existing()] }
  );
  const client = recordingClient();
  const result = await applyImport(database(client), plan, { source: 'invoices.csv' });
  return result.snapshot;
}

describe('Import provenance', () => {
  it('attaches a SHA-256 digest covering every replayable record', async () => {
    const snapshot = await appliedSnapshot();

    assert.deepEqual(snapshot.provenance, {
      algorithm: 'sha256',
      recordCount: 2,
      snapshotDigest: computeSnapshotDigest(snapshot),
    });
    assert.match(snapshot.provenance!.snapshotDigest, /^[0-9a-f]{64}$/);
    assert.deepEqual(verifyImportSnapshot(snapshot), { valid: true });
  });

  it('is deterministic and independent of object key order', async () => {
    const snapshot = await appliedSnapshot();
    const clone = JSON.parse(JSON.stringify(snapshot)) as ImportSnapshot;
    assert.equal(computeSnapshotDigest(clone), computeSnapshotDigest(snapshot));

    const reordered = JSON.parse(JSON.stringify(snapshot)) as ImportSnapshot;
    const before = reordered.updated[0]!.before;
    reordered.updated[0]!.before = Object.fromEntries(Object.entries(before).reverse());
    assert.equal(computeSnapshotDigest(reordered), computeSnapshotDigest(snapshot));
  });

  it('detects a tampered created record and refuses to touch the database', async () => {
    const snapshot = await appliedSnapshot();
    snapshot.created[0]!.id = 'attacker-controlled-id';

    assert.equal(verifyImportSnapshot(snapshot).valid, false);
    await assert.rejects(
      () => rollbackImport(forbiddenDatabase(), snapshot),
      (error: unknown) =>
        error instanceof ImportProvenanceError &&
        /snapshot digest does not match/.test(error.message)
    );
  });

  it('detects tampered restored values', async () => {
    const snapshot = await appliedSnapshot();
    snapshot.updated[0]!.before.description = 'tampered';

    await assert.rejects(
      () => rollbackImport(forbiddenDatabase(), snapshot),
      ImportProvenanceError
    );
  });

  it('detects a dropped or edited record count', async () => {
    const snapshot = await appliedSnapshot();
    snapshot.created.pop();
    assert.equal(verifyImportSnapshot(snapshot).valid, false);

    const forged = await appliedSnapshot();
    forged.provenance!.recordCount = 99;
    assert.equal(verifyImportSnapshot(forged).valid, false);
  });

  it('allows legacy snapshots by default but can require provenance', async () => {
    const legacy = await appliedSnapshot();
    delete legacy.provenance;
    assert.equal(verifyImportSnapshot(legacy).valid, false);

    await assert.rejects(
      () => rollbackImport(forbiddenDatabase(), legacy, undefined, { requireProvenance: true }),
      ImportProvenanceError
    );

    const client = recordingClient();
    const outcome = await rollbackImport(database(client), legacy);
    assert.deepEqual(outcome, { restored: 1, deleted: 1 });
  });

  it('rolls back an intact snapshot and can be retried after a rejected attempt', async () => {
    const snapshot = await appliedSnapshot();
    const tampered = JSON.parse(JSON.stringify(snapshot)) as ImportSnapshot;
    tampered.created[0]!.memo = 'CHANGED';

    await assert.rejects(() => rollbackImport(forbiddenDatabase(), tampered), ImportProvenanceError);

    // Re-provenancing the snapshot (an explicit recovery step) makes it valid.
    const repaired = withProvenance(tampered);
    assert.deepEqual(verifyImportSnapshot(repaired), { valid: true });

    const client = recordingClient();
    const outcome = await rollbackImport(database(client), repaired);
    assert.deepEqual(outcome, { restored: 1, deleted: 1 });
    assert.equal(client.log[0], 'BEGIN');
    assert.equal(client.log[client.log.length - 1], 'COMMIT');
  });

  it('still treats an empty legacy snapshot as a no-op', async () => {
    const outcome = await rollbackImport(
      forbiddenDatabase(),
      { version: 1, createdAt: '', created: [], updated: [] },
      undefined,
      { requireProvenance: true }
    );
    assert.deepEqual(outcome, { restored: 0, deleted: 0 });
  });
});

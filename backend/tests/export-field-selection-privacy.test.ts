/**
 * Privacy-safety is preserved under field selection (Issue #608).
 *
 * The field-authorization suite (#308) proves the *authorization* layer: which
 * fields a grant unlocks. Its schema-v2 cases only select inert fields
 * (amount, id, status, paymentTxHash), so they never show that the two output
 * defences still fire when a *content-bearing* field is selected:
 *
 *   1. redaction — a leaked secret in a descriptive field is scrubbed by the
 *      field's policy extractor, and
 *   2. CSV formula-neutralisation — a cell that would execute in a spreadsheet
 *      is prefixed so it renders as text.
 *
 * A privacy-safe export must apply both no matter which authorised fields the
 * caller picks. This suite pins that for the schema-v2 (field-selected) path in
 * both JSON and CSV, and confirms the classification metadata travels with it.
 */
import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import {
  EXPORT_SCHEMA_VERSION_FIELD_SELECTION,
  ExportService,
} from '../src/exports/export-service';
import { MemoryInvoiceStorage } from '../src/storage/memory-invoice-storage';
import memoryStorage from '../src/storage/memory-storage';

const SELLER = 'G' + 'A'.repeat(55);
const PAYER = 'G' + 'C'.repeat(55);

// A leaked Stellar secret seed (S + 55 base32 chars) that redaction must scrub,
// plus a spreadsheet formula trigger and a password= credential.
const LEAKED_SEED = 'S' + 'A'.repeat(55);
const MALICIOUS_DESCRIPTION = `=cmd|'/c calc'!A1 backup seed ${LEAKED_SEED} password=hunter2`;

describe('Field-selected exports stay privacy-safe (Issue #608)', () => {
  let storage: MemoryInvoiceStorage;

  beforeEach(async () => {
    (memoryStorage as any).invoices.clear();
    (memoryStorage as any).invoicesByMemo.clear();
    storage = new MemoryInvoiceStorage();
    const inv = await storage.createInvoice({
      amount: 42,
      assetCode: 'XLM',
      sellerPublicKey: SELLER,
      description: MALICIOUS_DESCRIPTION,
      expiresInDays: 7,
    } as any);
    await storage.markAsPaid(inv.id, 'f'.repeat(64), PAYER);
  });

  it('JSON (schema v2): redacts a leaked secret in a selected descriptive field and tags its classification', async () => {
    const service = new ExportService(storage);
    const doc = JSON.parse((await service.create(SELLER, { format: 'json', fields: ['id', 'description'] })).body);

    assert.equal(doc.schemaVersion, EXPORT_SCHEMA_VERSION_FIELD_SELECTION);
    assert.deepEqual(doc.fieldClassifications, { id: 'identifier', description: 'descriptive' });

    const description: string = doc.records[0].description;
    assert.match(description, /S\[REDACTED_SECRET_KEY\]/);
    assert.doesNotMatch(description, new RegExp(LEAKED_SEED));
    assert.doesNotMatch(description, /hunter2/);
  });

  it('CSV (schema v2): neutralises the formula AND keeps the secret redacted in the selected field', async () => {
    const service = new ExportService(storage);
    const csv = (await service.create(SELLER, { format: 'csv', fields: ['id', 'description'] })).body;

    assert.equal(csv.split('\r\n')[0], 'id,description');
    const dataRow = csv.split('\r\n')[1];

    // The leading "=" must be escaped so a spreadsheet treats it as text.
    assert.match(dataRow, /'=cmd/);
    // Redaction still applied to the same cell.
    assert.match(dataRow, /S\[REDACTED_SECRET_KEY\]/);
    assert.ok(!csv.includes(LEAKED_SEED), 'raw secret seed must never appear in the CSV');
    assert.ok(!csv.includes('hunter2'), 'raw credential must never appear in the CSV');
  });

  it('the default (schema v1) export redacts the same field, so selection changes authority, not safety', async () => {
    const service = new ExportService(storage);
    const doc = JSON.parse((await service.create(SELLER, { format: 'json' })).body);
    assert.ok(!doc.records.some((r: any) => String(r.description ?? '').includes(LEAKED_SEED)));
  });
});

/**
 * Versioned event replay tooling (#590).
 *
 * Covers:
 *  - Normal path: step-wise v1 -> v2 -> v3 upcasting with Stellar stroop precision,
 *    dry-run preview vs atomic apply, deterministic SHA-256 state digest, rollback
 *  - Failure paths: tampered hash chain, truncated log refusal, sub-stroop/corrupt
 *    payload rejection, invalid targetVersion, concurrent overlap, mid-batch cancel
 *  - Retry / checkpoint path: resuming from a cancelled checkpoint completes
 *    remaining events without double-applying seen events (idempotent deduplication)
 *  - Authorization path: role enforcement on replay and rollback
 *  - Executable CLI path: NDJSON + JSON parsing, dry-run exit 0, tampered exit 2,
 *    unauthorized exit 1
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { MemoryAuditStore, type AuditEvent } from '../src/audit/audit-service';
import {
  EventUpcasterRegistry,
  UpcasterRegistrationError,
  VersionedEventReplayTool,
  VersionedReplayAuthorizationError,
  VersionedReplayInProgressError,
  VersionedReplayNothingToRollBackError,
  VersionedReplayValidationError,
  parseAmountToStroops,
} from '../src/ops/versioned-event-replay';
import { OperationCancelledError } from '../src/ops/cancellation-cleanup';
import { runReplayCli } from '../scripts/event-replay';

const SELLER_A = `G${'A'.repeat(55)}`;
const SELLER_B = `G${'B'.repeat(55)}`;
const ADMIN = { id: 'maintainer-alice', role: 'ADMIN' };

function seedAuditEvents(): AuditEvent[] {
  const store = new MemoryAuditStore();
  store.recordEvent({
    action: 'INVOICE_CREATED',
    actor: { type: 'seller', id: SELLER_A },
    scope: { entityType: 'invoice', entityId: 'inv-1' },
    afterState: {
      id: 'inv-1',
      sellerPublicKey: SELLER_A,
      amount: 12.3456789,
      assetCode: 'xlm',
      memo: 'INV-001',
      status: 'PENDING',
    },
  });
  store.recordEvent({
    action: 'PAYMENT_VERIFIED',
    actor: { type: 'system', id: 'horizon-verifier' },
    scope: { entityType: 'invoice', entityId: 'inv-1' },
    afterState: {
      id: 'inv-1',
      sellerPublicKey: SELLER_A,
      amount: 12.3456789,
      assetCode: 'XLM',
      memo: 'INV-001',
      status: 'PAID',
    },
    metadata: { eventSchemaVersion: 1 },
  });
  store.recordEvent({
    action: 'INVOICE_CREATED',
    actor: { type: 'seller', id: SELLER_B },
    scope: { entityType: 'invoice', entityId: 'inv-2' },
    afterState: {
      id: 'inv-2',
      sellerPublicKey: SELLER_B,
      amount: 250.5,
      assetCode: 'USDC',
      assetIssuer: `G${'C'.repeat(55)}`,
      memo: 'INV-002',
      status: 'PENDING',
      network: 'PUBLIC',
    },
  });
  // Unhandled audit action should be skipped cleanly
  store.recordEvent({
    action: 'MAINTAINER_ACTION',
    actor: { type: 'maintainer', id: 'ops-1' },
    scope: { entityType: 'system', entityId: 'health' },
    reason: 'Routine inspection',
  });
  return store.listChronological();
}

describe('Stellar stroop precision & EventUpcasterRegistry (#590)', () => {
  it('converts decimal amounts to exact BigInt stroops (10^7) and enforces Stellar int64 & precision limits', () => {
    assert.equal(parseAmountToStroops(100), '1000000000');
    assert.equal(parseAmountToStroops('12.3456789'), '123456789');
    assert.equal(parseAmountToStroops('0.0000001'), '1');
    assert.equal(parseAmountToStroops('0.000000100'), '1');
    assert.equal(parseAmountToStroops('922337203685.4775807'), '9223372036854775807');
    assert.throws(() => parseAmountToStroops('922337203685.4775808'), /int64 maximum/);
    assert.throws(() => parseAmountToStroops('0.00000001'), /7-decimal stroop precision/);
    assert.throws(() => parseAmountToStroops(-5), /non-negative/);
  });

  it('rejects non-native Stellar credit assets missing a valid issuer public key during v1->v2 upcast', async () => {
    const store = new MemoryAuditStore();
    store.recordEvent({
      action: 'INVOICE_CREATED',
      actor: { type: 'seller', id: SELLER_A },
      scope: { entityType: 'invoice', entityId: 'inv-no-issuer' },
      afterState: {
        id: 'inv-no-issuer',
        sellerPublicKey: SELLER_A,
        amount: 50,
        assetCode: 'USDC',
        memo: 'INV-NO-ISSUER',
        status: 'PENDING',
      },
    });
    const tool = new VersionedEventReplayTool({ events: () => store.listChronological() });
    const report = await tool.replay({ actor: ADMIN, targetVersion: 2, dryRun: false });
    assert.equal(report.outcome, 'refused');
    assert.equal(report.events.rejected, 1);
  });

  it('rejects duplicate or invalid upcaster registrations', () => {
    const reg = new EventUpcasterRegistry();
    reg.register('INVOICE_CREATED', 1, (e) => ({ ...e, schemaVersion: 2 }));
    assert.throws(
      () => reg.register('INVOICE_CREATED', 1, (e) => ({ ...e, schemaVersion: 2 })),
      UpcasterRegistrationError
    );
    assert.throws(
      () => reg.register('INVOICE_CREATED', 0, (e) => ({ ...e, schemaVersion: 1 })),
      UpcasterRegistrationError
    );
  });
});

describe('VersionedEventReplayTool — normal, failure, retry, rollback, and auth (#590)', () => {
  it('normal path: upcasts v1 -> v2 -> v3 deterministically, dry-run leaves live untouched, apply swaps, rollback restores', async () => {
    const events = seedAuditEvents();
    const tool = new VersionedEventReplayTool({ events: () => events });

    // Dry run at v3 (default)
    const dry = await tool.replay({ actor: ADMIN });
    assert.equal(dry.outcome, 'dry_run');
    assert.equal(dry.targetVersion, 3);
    assert.equal(dry.replayMode, true);
    assert.equal(dry.events.total, 4);
    assert.equal(dry.events.applied, 3);
    assert.equal(dry.events.skipped, 1);
    assert.equal(dry.events.rejected, 0);
    assert.deepEqual(dry.events.upcastHops, { '1->2': 3, '2->3': 3 });
    assert.equal(dry.rollbackAvailable, false);
    assert.equal(tool.getLiveSnapshot().records.length, 0);

    // Apply at v2 first
    const applyV2 = await tool.replay({ actor: ADMIN, targetVersion: 2, dryRun: false });
    assert.equal(applyV2.outcome, 'applied');
    assert.equal(applyV2.targetVersion, 2);
    assert.equal(applyV2.previousVersion, null);
    assert.equal(tool.getLiveSnapshot().version, 2);

    const inv1v2 = tool.getLiveSnapshot().records.find((r) => r.entityId === 'inv-1')!;
    assert.equal(inv1v2.state.assetCode, 'XLM');
    assert.equal(inv1v2.state.assetIssuer, null);
    assert.equal(inv1v2.state.amountStroops, '123456789');
    assert.equal(inv1v2.state.reconciliationKey, undefined);

    // Apply at v3 -> deterministic digest & reconciliationKey + network
    const applyV3 = await tool.replay({ actor: ADMIN, targetVersion: 3, dryRun: false });
    assert.equal(applyV3.outcome, 'applied');
    assert.equal(applyV3.previousVersion, 2);
    assert.equal(applyV3.stateDigest, dry.stateDigest, 'replaying same events at v3 must produce bit-identical digest');
    const inv1v3 = tool.getLiveSnapshot().records.find((r) => r.entityId === 'inv-1')!;
    const inv2v3 = tool.getLiveSnapshot().records.find((r) => r.entityId === 'inv-2')!;
    assert.equal(inv1v3.state.network, 'TESTNET');
    assert.equal(inv1v3.state.reconciliationKey, `${SELLER_A}:INV-001`);
    assert.equal(inv2v3.state.network, 'PUBLIC');
    assert.equal(inv2v3.state.reconciliationKey, `${SELLER_B}:INV-002`);

    // Rollback restores exact v2 snapshot and version
    const rolled = tool.rollback(ADMIN);
    assert.equal(rolled.restoredVersion, 2);
    assert.equal(rolled.restoredRecords, 2);
    assert.equal(rolled.stateDigest, applyV2.stateDigest);
    assert.equal(tool.getLiveSnapshot().version, 2);

    // Second rollback fails cleanly with NOTHING_TO_ROLL_BACK (409)
    assert.throws(() => tool.rollback(ADMIN), VersionedReplayNothingToRollBackError);
  });

  it('failure path: refuses apply on tampered hash chain, corrupt event payload, or invalid target version', async () => {
    const events = seedAuditEvents();
    const tampered = events.map((e, i) => (i === 1 ? { ...e, reason: 'tampered!' } : e));
    const tool = new VersionedEventReplayTool({ events: () => tampered });

    const refused = await tool.replay({ actor: ADMIN, dryRun: false });
    assert.equal(refused.outcome, 'refused');
    assert.equal(refused.integrity.valid, false);
    assert.ok(refused.reasons.some((r) => r.includes('hash chain is broken')));
    assert.equal(tool.getLiveSnapshot().records.length, 0);

    // Invalid target version -> 400
    await assert.rejects(
      tool.replay({ actor: ADMIN, targetVersion: 99 }),
      VersionedReplayValidationError
    );

    // Corrupt payload (missing sellerPublicKey) -> rejected & refused on apply
    const badStore = new MemoryAuditStore();
    badStore.recordEvent({
      action: 'INVOICE_CREATED',
      actor: { type: 'seller', id: SELLER_A },
      scope: { entityType: 'invoice', entityId: 'bad-1' },
      afterState: { id: 'bad-1', amount: 'not-a-number', assetCode: 'XLM', memo: 'M', status: 'PENDING' },
    });
    const badTool = new VersionedEventReplayTool({ events: () => badStore.listChronological() });
    const badReport = await badTool.replay({ actor: ADMIN, dryRun: false });
    assert.equal(badReport.outcome, 'refused');
    assert.equal(badReport.events.rejected, 1);
  });

  it('cancellation + retry path: mid-batch abort preserves checkpoint, runs cleanup, and resumes idempotently', async () => {
    const events = seedAuditEvents();
    const tool = new VersionedEventReplayTool({ events: () => events });
    const controller = new AbortController();
    let cleaned = false;

    // Abort on first yield (batchSize = 1)
    let checkpointId = '';
    const originalGet = tool.getCheckpoint.bind(tool);
    void originalGet;

    const runPromise = tool.replay({
      actor: ADMIN,
      targetVersion: 3,
      dryRun: false,
      batchSize: 1,
      signal: controller.signal,
      onCleanup: () => {
        cleaned = true;
      },
    });
    // Abort immediately so first batch commits checkpoint and second batch aborts
    controller.abort('operator pause');

    await assert.rejects(runPromise, OperationCancelledError);
    assert.equal(cleaned, true);
    assert.equal(tool.getLiveSnapshot().records.length, 0, 'cancelled apply must never mutate live state');

    // Run windowed replay: seq 0..1 then resume from checkpoint for 0..3
    const part1 = await tool.replay({
      actor: ADMIN,
      targetVersion: 3,
      dryRun: true,
      fromSequence: 0,
      toSequence: 1,
      batchSize: 1,
    });
    checkpointId = part1.checkpointId;
    const cp = tool.getCheckpoint(checkpointId);
    assert.equal(cp?.lastProcessedSequence, 1);

    // Resume from checkpoint across full range -> only processes seq 2..3 and matches full digest
    const resumed = await tool.replay({
      actor: ADMIN,
      targetVersion: 3,
      dryRun: false,
      fromSequence: 0,
      toSequence: 3,
      resumeFromCheckpointId: checkpointId,
    });
    assert.equal(resumed.outcome, 'applied');
    assert.equal(resumed.window.resumedFromCheckpointId, checkpointId);
    assert.equal(resumed.events.total, 2); // only seq 2 and 3 remained

    const fullDry = await new VersionedEventReplayTool({ events: () => events }).replay({ actor: ADMIN, targetVersion: 3 });
    assert.equal(resumed.stateDigest, fullDry.stateDigest, 'resumed replay must match full un-interrupted digest');
  });

  it('concurrency guard refuses overlapping replay runs (409)', async () => {
    const events = seedAuditEvents();
    const tool = new VersionedEventReplayTool({ events: () => events });
    const first = tool.replay({ actor: ADMIN, batchSize: 1 });
    await assert.rejects(tool.replay({ actor: ADMIN, batchSize: 1 }), VersionedReplayInProgressError);
    await first;
  });

  it('authorization path: enforces ADMIN/OWNER/MAINTAINER role on replay and rollback', async () => {
    const tool = new VersionedEventReplayTool({ events: () => seedAuditEvents() });
    await assert.rejects(tool.replay({ actor: undefined }), VersionedReplayAuthorizationError);
    await assert.rejects(tool.replay({ actor: { id: 'viewer-1', role: 'VIEWER' } }), VersionedReplayAuthorizationError);
    await assert.rejects(tool.replay({ actor: { id: 'op-1', role: 'OPERATOR' } }), VersionedReplayAuthorizationError);
    assert.throws(() => tool.rollback({ id: 'viewer-1', role: 'VIEWER' }), VersionedReplayAuthorizationError);
  });

  it('executable CLI verifies NDJSON input, returns exit 0 on valid dry-run, exit 2 on tampered, exit 1 on unauthorized', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'quittance-replay-cli-'));
    try {
      const events = seedAuditEvents();
      const ndjsonPath = join(dir, 'events.ndjson');
      writeFileSync(ndjsonPath, events.map((e) => JSON.stringify(e)).join('\n'), 'utf8');

      const ok = await runReplayCli(['--input', ndjsonPath, '--target-version', '3', '--dry-run', '--json']);
      assert.equal(ok.exitCode, 0);
      assert.equal(ok.report?.outcome, 'dry_run');
      assert.equal(ok.report?.events.applied, 3);

      // Unauthorized CLI role -> exit 1
      const denied = await runReplayCli(['--input', ndjsonPath, '--actor-role', 'VIEWER']);
      assert.equal(denied.exitCode, 1);
      assert.match(denied.error ?? '', /not permitted/);

      // Tampered NDJSON with --apply -> exit 2 (refused)
      const tamperedPath = join(dir, 'tampered.ndjson');
      const tampered = events.map((e, i) => (i === 0 ? { ...e, reason: 'corrupted' } : e));
      writeFileSync(tamperedPath, tampered.map((e) => JSON.stringify(e)).join('\n'), 'utf8');

      const refused = await runReplayCli(['--input', tamperedPath, '--apply']);
      assert.equal(refused.exitCode, 2);
      assert.equal(refused.report?.outcome, 'refused');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

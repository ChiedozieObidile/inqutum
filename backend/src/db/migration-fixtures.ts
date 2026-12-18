/**
 * Schema Migration Compatibility Fixtures & In-Memory Fixture DB (Issue #460).
 *
 * Provides deterministic, executable fixtures covering every expand-contract
 * state (legacy v0, wallet-scoped v1 baseline, dual-write v2 overlap, converged
 * v3 current, and interrupted/partial migration failure) so the compatibility
 * matrix and `migration-safety.ts` post-checks run offline with zero external
 * PostgreSQL dependency.
 *
 * Complexity:
 *  - Catalog existence lookups (table/view/index/column): O(1) via Set.
 *  - Applying a fixture DDL script of S statements: O(S) time, O(S) space.
 */

import { parseSchemaSql, type MigrationDatabase } from './migration-safety';
import type { SchemaReleaseVersion } from './migration-compatibility-matrix';

export interface MigrationFixtureRecord {
  id: string;
  sellerPublicKey: string;
  amount: number;
  assetCode?: string;
  memo: string;
  status?: 'PENDING' | 'PAID' | 'EXPIRED' | 'CANCELLED';
  createdAt: string;
  expiresAt?: string | null;
  _schemaVersion?: string | null;
  userId?: string;
  externalId?: string | null;
  version?: number;
}

export interface MigrationFixtureState {
  name: string;
  schemaVersion: SchemaReleaseVersion;
  description: string;
  tables: readonly string[];
  views: readonly string[];
  indexes: readonly string[];
  columns: readonly string[]; // "table.column"
  nullExpiresAtRows: number;
  sampleRecords: readonly MigrationFixtureRecord[];
}

const DEMO_SELLER = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';

export const MIGRATION_FIXTURES: Readonly<Record<string, MigrationFixtureState>> = {
  v0_legacy_with_users: {
    name: 'v0_legacy_with_users',
    schemaVersion: 'v0_legacy',
    description: 'Pre-wallet-alignment schema with legacy users table, invoices.user_id, and unbackfilled NULL expires_at rows.',
    tables: ['users', 'invoices'],
    views: [],
    indexes: ['idx_invoices_memo'],
    columns: [
      'invoices.id',
      'invoices.user_id',
      'invoices.seller_public_key',
      'invoices.amount',
      'invoices.memo',
      'invoices.expires_at',
    ],
    nullExpiresAtRows: 3,
    sampleRecords: [
      {
        id: '00000000-0000-0000-0000-000000000001',
        sellerPublicKey: DEMO_SELLER,
        amount: 50,
        memo: 'INV-LEGACY-001',
        createdAt: '2025-10-01T00:00:00.000Z',
        expiresAt: null,
        userId: 'legacy-user-1',
      },
    ],
  },

  v1_baseline_wallet_scoped: {
    name: 'v1_baseline_wallet_scoped',
    schemaVersion: 'v1_baseline',
    description: 'Wallet-scoped baseline with invoices, transactions, and payment_events before jobs or optimistic locking.',
    tables: ['invoices', 'transactions', 'payment_events'],
    views: ['invoice_stats'],
    indexes: ['idx_invoices_seller_public_key', 'idx_invoices_memo', 'idx_invoices_status'],
    columns: [
      'invoices.id',
      'invoices.seller_public_key',
      'invoices.amount',
      'invoices.asset_code',
      'invoices.asset_issuer',
      'invoices.memo',
      'invoices.status',
      'invoices.expires_at',
      'invoices.metadata',
    ],
    nullExpiresAtRows: 0,
    sampleRecords: [
      {
        id: '00000000-0000-0000-0000-000000000002',
        sellerPublicKey: DEMO_SELLER,
        amount: 120,
        assetCode: 'XLM',
        memo: 'INV-BASE-002',
        status: 'PENDING',
        createdAt: '2026-01-10T00:00:00.000Z',
        expiresAt: '2026-01-17T00:00:00.000Z',
        _schemaVersion: null,
      },
    ],
  },

  v2_overlap_dual_write: {
    name: 'v2_overlap_dual_write',
    schemaVersion: 'v2_expanded',
    description: 'Mid-migration overlap state: expanded tables/columns exist alongside mixed v0/v1.0 records and unbackfilled rows.',
    tables: [
      'invoices',
      'transactions',
      'payment_events',
      'jobs',
      'side_effect_checkpoints',
      'record_repair_checkpoints',
      'email_deliveries',
    ],
    views: ['invoice_stats'],
    indexes: [
      'idx_jobs_idempotency_key',
      'idx_jobs_due',
      'idx_jobs_status_created',
      'idx_side_effect_checkpoints_open',
      'idx_repair_checkpoints_status',
      'idx_invoices_external_id',
      'idx_email_deliveries_dedupe_key',
    ],
    columns: [
      'invoices.id',
      'invoices.seller_public_key',
      'invoices.version',
      'invoices.external_id',
      'invoices.expires_at',
      'email_deliveries.dedupe_key',
    ],
    nullExpiresAtRows: 1,
    sampleRecords: [
      {
        id: '00000000-0000-0000-0000-000000000003',
        sellerPublicKey: DEMO_SELLER,
        amount: 75,
        memo: 'INV-OVLP-001',
        createdAt: '2026-03-01T00:00:00.000Z',
        expiresAt: null,
      },
      {
        id: '00000000-0000-0000-0000-000000000004',
        sellerPublicKey: DEMO_SELLER,
        amount: 200,
        assetCode: 'XLM',
        memo: 'INV-OVLP-002',
        status: 'PAID',
        createdAt: '2026-03-02T00:00:00.000Z',
        expiresAt: '2026-03-09T00:00:00.000Z',
        _schemaVersion: '1.0',
        externalId: 'ERP-004',
        version: 2,
      },
    ],
  },

  v3_current_converged: {
    name: 'v3_current_converged',
    schemaVersion: 'v3_current',
    description: 'Fully converged current schema matching db/schema.sql + incremental migrations 002 and 003.',
    tables: [
      'invoices',
      'transactions',
      'payment_events',
      'jobs',
      'side_effect_checkpoints',
      'record_repair_checkpoints',
      'email_deliveries',
    ],
    views: ['invoice_stats'],
    indexes: [
      'idx_jobs_idempotency_key',
      'idx_jobs_due',
      'idx_jobs_status_created',
      'idx_side_effect_checkpoints_open',
      'idx_repair_checkpoints_status',
      'idx_invoices_external_id',
      'idx_invoices_payment_tx_hash',
      'idx_invoices_seller',
      'idx_invoices_memo',
      'idx_invoices_status',
      'idx_invoices_created_at',
      'idx_invoices_seller_created_at',
      'idx_invoices_pending_expiry',
      'idx_transactions_invoice_id',
      'idx_transactions_tx_hash',
      'idx_email_deliveries_dedupe_key',
      'idx_email_deliveries_invoice',
      'idx_email_deliveries_sender',
      'idx_email_deliveries_pending',
    ],
    columns: [
      'invoices.id',
      'invoices.seller_public_key',
      'invoices.seller_name',
      'invoices.seller_email',
      'invoices.asset_issuer',
      'invoices.payer_name',
      'invoices.payer_email',
      'invoices.version',
      'invoices.external_id',
      'invoices.expires_at',
      'email_deliveries.dedupe_key',
    ],
    nullExpiresAtRows: 0,
    sampleRecords: [
      {
        id: '00000000-0000-0000-0000-000000000005',
        sellerPublicKey: DEMO_SELLER,
        amount: 310.5,
        assetCode: 'XLM',
        memo: 'INV-CURR-005',
        status: 'PENDING',
        createdAt: '2026-12-01T00:00:00.000Z',
        expiresAt: '2026-12-08T00:00:00.000Z',
        _schemaVersion: '1.0',
        externalId: 'ERP-005',
        version: 1,
      },
    ],
  },

  v3_partial_rollout_failure: {
    name: 'v3_partial_rollout_failure',
    schemaVersion: 'v3_current',
    description: 'Interrupted rollout: jobs table created but idx_invoices_external_id missing and NULL expires_at rows remain.',
    tables: ['invoices', 'transactions', 'payment_events', 'jobs'],
    views: [],
    indexes: ['idx_jobs_due'],
    columns: ['invoices.id', 'invoices.seller_public_key', 'invoices.expires_at'],
    nullExpiresAtRows: 4,
    sampleRecords: [],
  },
};

export interface FixtureDbOptions {
  /** Optional errors thrown on the first N DDL executions to test retry/recovery. */
  failDdlErrors?: Error[];
  /** Simulate an incomplete DDL run where the last N actions are silently dropped. */
  dropLastActions?: number;
}

/**
 * Lightweight in-memory `MigrationDatabase` backed by O(1) Sets that faithfully
 * serves `migration-safety.ts` catalog queries (`pg_class`, `information_schema`,
 * `COUNT(*)`) and applies DDL parsed by `parseSchemaSql`.
 */
export class FixtureMigrationDatabase implements MigrationDatabase {
  readonly tables: Set<string>;
  readonly views: Set<string>;
  readonly indexes: Set<string>;
  readonly columns: Set<string>;
  nullExpiresAtRows: number;
  ddlExecutions = 0;

  private readonly failQueue: Error[];
  private readonly dropLastActions: number;

  constructor(fixture: MigrationFixtureState, options: FixtureDbOptions = {}) {
    this.tables = new Set(fixture.tables.map((t) => t.toLowerCase()));
    this.views = new Set(fixture.views.map((v) => v.toLowerCase()));
    this.indexes = new Set(fixture.indexes.map((i) => i.toLowerCase()));
    this.columns = new Set(fixture.columns.map((c) => c.toLowerCase()));
    this.nullExpiresAtRows = fixture.nullExpiresAtRows;
    this.failQueue = [...(options.failDdlErrors ?? [])];
    this.dropLastActions = options.dropLastActions ?? 0;
  }

  async query(text: string, params: unknown[] = []): Promise<{ rows: any[] }> {
    const normalized = text.replace(/\s+/g, ' ').trim();

    // 1. pg_class existence check (tables, views, indexes)
    if (normalized.includes('FROM pg_class')) {
      const name = String(params[0] ?? '').toLowerCase();
      const kinds = Array.isArray(params[1]) ? (params[1] as string[]) : [];
      let exists = false;
      if (kinds.includes('r') || kinds.includes('p')) exists = this.tables.has(name);
      else if (kinds.includes('v')) exists = this.views.has(name);
      else if (kinds.includes('i')) exists = this.indexes.has(name);
      return { rows: exists ? [{ '?column?': 1 }] : [] };
    }

    // 2. information_schema.columns existence check
    if (normalized.includes('FROM information_schema.columns')) {
      const table = String(params[0] ?? '').toLowerCase();
      const col = String(params[1] ?? '').toLowerCase();
      return { rows: this.columns.has(`${table}.${col}`) ? [{ '?column?': 1 }] : [] };
    }

    // 3. Backfill verification query (NULL expires_at count)
    if (normalized.includes('WHERE expires_at IS NULL')) {
      return { rows: [{ count: this.nullExpiresAtRows }] };
    }

    // 4. Generic row count for previewMigration
    if (/^SELECT COUNT\(\*\)::int AS count FROM/i.test(normalized)) {
      return { rows: [{ count: Math.max(this.nullExpiresAtRows, 1) }] };
    }

    // 5. DDL execution path
    if (this.failQueue.length > 0) {
      throw this.failQueue.shift()!;
    }

    this.ddlExecutions += 1;
    const plan = parseSchemaSql(text);
    const limit = Math.max(0, plan.actions.length - this.dropLastActions);

    for (let i = 0; i < limit; i += 1) {
      const action = plan.actions[i]!;
      switch (action.kind) {
        case 'create-table':
          this.tables.add(action.name);
          break;
        case 'create-view':
          this.views.add(action.name);
          break;
        case 'create-index':
          this.indexes.add(action.name);
          break;
        case 'add-column':
          if (action.table && action.column) {
            this.columns.add(`${action.table}.${action.column}`);
          }
          break;
        case 'drop-column':
          if (action.table && action.column) {
            this.columns.delete(`${action.table}.${action.column}`);
          }
          break;
        case 'drop-table':
          this.tables.delete(action.name);
          break;
        case 'data-update':
          if (action.sql.toLowerCase().includes('expires_at')) {
            this.nullExpiresAtRows = 0;
          }
          break;
        default:
          break;
      }
    }

    return { rows: [] };
  }
}

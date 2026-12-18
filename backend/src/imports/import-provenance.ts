/**
 * Cryptographic Provenance for Imported Records (Issue #461).
 *
 * Establishes end-to-end tamper-evident provenance for bulk-imported invoice
 * records across CSV and NDJSON pipelines without altering the existing
 * PostgreSQL `invoices` schema (stored cleanly under `metadata._provenance`).
 *
 * Cryptographic Standards:
 *  - RFC 8785 (JCS) canonical JSON serialization via `canonical-serialization.ts`
 *    so logically identical records always hash to the exact same digest.
 *  - SHA-256 content addressing for raw source bytes (`sourceDigest`),
 *    per-row normalized payload (`recordDigest`), and sequential batch chaining
 *    (`chainHash = SHA256(prevChainHash || recordDigest || line)`).
 *  - Domain-separated signatures (`"iqp.v1\n"`) with three explicit algorithms
 *    bound strictly to signer registry entries (no untrusted `alg` negotiation):
 *      1. `hmac-sha256`   — symmetric MAC with >= 32-byte key & `timingSafeEqual`
 *      2. `ed25519`       — asymmetric Ed25519 PEM/DER/KeyObject signature
 *      3. `stellar-sep53` — Stellar SEP-53 off-chain signed message:
 *         `SHA256("Stellar Signed Message:\n" || utf8(domainPayload))`
 *         verified against StrKey-validated Ed25519 `G...` public key.
 *
 * Complexity:
 *  - Batch sign / verify of N rows (K avg fields): O(N * K log K) time, O(N) space.
 *  - Single-record verification: O(K log K) time, O(K) space.
 *  - Signer trust lookup: O(1) via Map.
 *  - Bounded replay tracking: O(1) amortized FIFO eviction, O(B) space (B <= maxTrackedBatches).
 */

import {
  createHash,
  createHmac,
  sign as cryptoSign,
  verify as cryptoVerify,
  timingSafeEqual,
  type KeyObject,
} from 'node:crypto';
import * as StellarSdk from '@stellar/stellar-sdk';
import { canonicalize } from '../security/canonical-serialization';
import type { PlannedRow } from './import-pipeline';

export const PROVENANCE_VERSION = 'iqp.v1' as const;
export const PROVENANCE_METADATA_KEY = '_provenance' as const;
export const MIN_HMAC_KEY_BYTES = 32;
const SEP53_PREFIX = Buffer.from('Stellar Signed Message:\n', 'utf8');
const GENESIS_CHAIN_HASH = '0'.repeat(64);
const SHA256_HEX = /^[0-9a-f]{64}$/;
const HEX_RE = /^[0-9a-f]+$/i;

export type ProvenanceAlgorithm = 'hmac-sha256' | 'ed25519' | 'stellar-sep53';

export type ImportSignerRole = 'OWNER' | 'MAINTAINER' | 'IMPORT_OPERATOR' | 'EXTERNAL_PARTNER';

export type ProvenanceOperation = 'import' | 'rollback';

export type ProvenanceErrorCode =
  | 'PROVENANCE_MALFORMED'
  | 'PROVENANCE_KEY_INVALID'
  | 'PROVENANCE_UNTRUSTED_SIGNER'
  | 'PROVENANCE_REVOKED_SIGNER'
  | 'PROVENANCE_EXPIRED_SIGNER'
  | 'PROVENANCE_UNAUTHORIZED_ROLE'
  | 'PROVENANCE_UNAUTHORIZED_SOURCE'
  | 'PROVENANCE_ALGORITHM_MISMATCH'
  | 'PROVENANCE_SIGNATURE_INVALID'
  | 'PROVENANCE_DIGEST_MISMATCH'
  | 'PROVENANCE_CHAIN_MISMATCH'
  | 'PROVENANCE_CONFLICT'
  | 'PROVENANCE_STALE_OR_POSTDATED';

export class ImportProvenanceError extends Error {
  readonly code: ProvenanceErrorCode;
  readonly httpStatus: number;

  constructor(code: ProvenanceErrorCode, message: string, httpStatus = 400) {
    super(message);
    this.name = 'ImportProvenanceError';
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

export interface TrustedProvenanceSigner {
  signerId: string;
  algorithm: ProvenanceAlgorithm;
  /**
   * Verification key material:
   *  - `hmac-sha256`: shared secret (>= 32 bytes)
   *  - `ed25519`: public key PEM/DER or KeyObject
   *  - `stellar-sep53`: 56-char Stellar StrKey `G...` Ed25519 public key
   */
  verificationKey: string | KeyObject;
  roles: readonly ImportSignerRole[];
  /** Optional glob/exact source prefixes this signer may attest for. */
  allowedSources?: readonly string[];
  revoked?: boolean;
  /** Optional ISO-8601 expiration timestamp for key rotation enforcement. */
  expiresAt?: string;
}

export interface ProvenanceTrustStore {
  getSigner(signerId: string): TrustedProvenanceSigner | null;
}

/**
 * In-memory trust store backed by a Map for O(1) signer lookup.
 */
export class InMemoryProvenanceTrustStore implements ProvenanceTrustStore {
  private readonly signers = new Map<string, TrustedProvenanceSigner>();

  constructor(initial: readonly TrustedProvenanceSigner[] = []) {
    for (const signer of initial) {
      this.register(signer);
    }
  }

  register(signer: TrustedProvenanceSigner): this {
    validateTrustedSigner(signer);
    this.signers.set(signer.signerId, { ...signer, roles: [...signer.roles] });
    return this;
  }

  revoke(signerId: string): boolean {
    const existing = this.signers.get(signerId);
    if (!existing) return false;
    this.signers.set(signerId, { ...existing, revoked: true });
    return true;
  }

  getSigner(signerId: string): TrustedProvenanceSigner | null {
    return this.signers.get(signerId) ?? null;
  }
}

export interface RecordProvenance {
  version: typeof PROVENANCE_VERSION;
  batchId: string;
  source: string;
  sourceDigest: string;
  line: number;
  externalId: string | null;
  recordDigest: string;
  previousChainHash: string;
  chainHash: string;
  signerId: string;
  signerRole: ImportSignerRole;
  algorithm: ProvenanceAlgorithm;
  signedAt: string;
}

export interface ImportProvenanceManifest {
  version: typeof PROVENANCE_VERSION;
  batchId: string;
  source: string;
  sourceDigest: string;
  recordCount: number;
  rootChainHash: string;
  signerId: string;
  signerRole: ImportSignerRole;
  algorithm: ProvenanceAlgorithm;
  signedAt: string;
  signature: string;
}

export interface ImportProvenanceBundle {
  manifest: ImportProvenanceManifest;
  records: ReadonlyMap<number, RecordProvenance>;
}

export interface CreateProvenanceOptions {
  batchId: string;
  source: string;
  /** Raw source file content used to compute content-addressed sourceDigest. */
  sourceContent: string | Uint8Array;
  rows: readonly PlannedRow[];
  signerId: string;
  signerRole: ImportSignerRole;
  algorithm: ProvenanceAlgorithm;
  /**
   * Signing key material:
   *  - `hmac-sha256`: shared secret string/Buffer (>= 32 bytes)
   *  - `ed25519`: private key PEM/DER or KeyObject
   *  - `stellar-sep53`: Stellar secret seed (`S...`) or `StellarSdk.Keypair`
   */
  signingKey: string | KeyObject | StellarSdk.Keypair;
  signedAt?: Date;
}

export interface VerifyProvenanceOptions {
  operation?: ProvenanceOperation;
  now?: Date;
  maxAgeMs?: number;
  allowedSkewMs?: number;
  /** Expected source bytes to cross-check `manifest.sourceDigest`. */
  expectedSourceContent?: string | Uint8Array;
  /** Expected rows to recompute and cross-check the full hash chain. */
  expectedRows?: readonly PlannedRow[];
}

export interface ProvenanceVerificationResult {
  valid: true;
  batchId: string;
  signerId: string;
  signerRole: ImportSignerRole;
  algorithm: ProvenanceAlgorithm;
  rootChainHash: string;
  recordCount: number;
  replayed: boolean;
  verifiedAt: string;
}

const IMPORT_ALLOWED_ROLES: ReadonlySet<ImportSignerRole> = new Set([
  'OWNER',
  'MAINTAINER',
  'IMPORT_OPERATOR',
]);

const ROLLBACK_ALLOWED_ROLES: ReadonlySet<ImportSignerRole> = new Set([
  'OWNER',
  'MAINTAINER',
]);

function validateTrustedSigner(signer: TrustedProvenanceSigner): void {
  if (!signer.signerId || typeof signer.signerId !== 'string') {
    throw new ImportProvenanceError('PROVENANCE_MALFORMED', 'signerId must be a non-empty string');
  }
  if (signer.algorithm === 'hmac-sha256') {
    if (typeof signer.verificationKey !== 'string' || Buffer.byteLength(signer.verificationKey, 'utf8') < MIN_HMAC_KEY_BYTES) {
      throw new ImportProvenanceError(
        'PROVENANCE_KEY_INVALID',
        `HMAC-SHA256 key must be at least ${MIN_HMAC_KEY_BYTES} bytes`
      );
    }
  } else if (signer.algorithm === 'stellar-sep53') {
    if (
      typeof signer.verificationKey !== 'string' ||
      !StellarSdk.StrKey.isValidEd25519PublicKey(signer.verificationKey)
    ) {
      throw new ImportProvenanceError(
        'PROVENANCE_KEY_INVALID',
        'stellar-sep53 verificationKey must be a valid Stellar Ed25519 StrKey public key (G...)'
      );
    }
  }
}

/**
 * Compute SHA-256 hex digest of raw import source bytes. O(B) in byte length.
 */
export function computeSourceDigest(content: string | Uint8Array): string {
  const bytes = typeof content === 'string' ? Buffer.from(content, 'utf8') : content;
  return createHash('sha256').update(bytes).digest('hex');
}

/**
 * Produce a normalized, provenance-stripped canonical representation of a
 * planned invoice row so hashing is deterministic and ignores `_provenance`.
 */
function canonicalRowPayload(row: PlannedRow): Record<string, unknown> {
  const inv = row.invoice;
  let cleanMetadata: Record<string, unknown> | null = null;
  if (inv?.metadata && typeof inv.metadata === 'object') {
    cleanMetadata = {};
    for (const [key, value] of Object.entries(inv.metadata)) {
      if (key !== PROVENANCE_METADATA_KEY) cleanMetadata[key] = value;
    }
    if (Object.keys(cleanMetadata).length === 0) cleanMetadata = null;
  }

  return {
    action: row.action,
    line: row.line,
    externalId: row.externalId,
    existingId: row.existingId ?? null,
    invoice: inv
      ? {
          sellerPublicKey: inv.sellerPublicKey,
          amount: inv.amount,
          assetCode: inv.assetCode,
          assetIssuer: inv.assetIssuer ?? null,
          description: inv.description ?? null,
          customerName: inv.customerName ?? null,
          customerEmail: inv.customerEmail ?? null,
          sellerName: inv.sellerName ?? null,
          sellerEmail: inv.sellerEmail ?? null,
          expiresInDays: inv.expiresInDays,
          createdAt: inv.createdAt ? inv.createdAt.toISOString() : null,
          expiresAt: inv.expiresAt ? inv.expiresAt.toISOString() : null,
          memo: inv.memo ?? null,
          metadata: cleanMetadata,
        }
      : null,
  };
}

/**
 * Compute RFC 8785 canonical SHA-256 digest of a single import record.
 * Time: O(K log K), Space: O(K).
 */
export function computeRecordDigest(row: PlannedRow): string {
  return createHash('sha256').update(canonicalize(canonicalRowPayload(row)), 'utf8').digest('hex');
}

function nextChainHash(previousHash: string, recordDigest: string, line: number): string {
  return createHash('sha256')
    .update(`${PROVENANCE_VERSION}:${previousHash}:${recordDigest}:${line}`, 'utf8')
    .digest('hex');
}

function manifestSigningBytes(manifest: Omit<ImportProvenanceManifest, 'signature'>): Buffer {
  const canonical = canonicalize({
    version: manifest.version,
    batchId: manifest.batchId,
    source: manifest.source,
    sourceDigest: manifest.sourceDigest,
    recordCount: manifest.recordCount,
    rootChainHash: manifest.rootChainHash,
    signerId: manifest.signerId,
    signerRole: manifest.signerRole,
    algorithm: manifest.algorithm,
    signedAt: manifest.signedAt,
  });
  return Buffer.from(`${PROVENANCE_VERSION}\n${canonical}`, 'utf8');
}

/**
 * SEP-53 domain-separated message hash:
 *   SHA-256("Stellar Signed Message:\n" || messageBytes)
 */
export function computeSep53MessageHash(message: Buffer): Buffer {
  return createHash('sha256').update(SEP53_PREFIX).update(message).digest();
}

function signBytes(
  message: Buffer,
  algorithm: ProvenanceAlgorithm,
  signingKey: string | KeyObject | StellarSdk.Keypair
): string {
  if (algorithm === 'hmac-sha256') {
    if (typeof signingKey !== 'string' || Buffer.byteLength(signingKey, 'utf8') < MIN_HMAC_KEY_BYTES) {
      throw new ImportProvenanceError(
        'PROVENANCE_KEY_INVALID',
        `HMAC-SHA256 signing key must be at least ${MIN_HMAC_KEY_BYTES} bytes`
      );
    }
    return createHmac('sha256', signingKey).update(message).digest('hex');
  }

  if (algorithm === 'ed25519') {
    if (signingKey instanceof StellarSdk.Keypair) {
      throw new ImportProvenanceError('PROVENANCE_KEY_INVALID', 'ed25519 expects a PEM/DER string or KeyObject');
    }
    return cryptoSign(null, message, signingKey).toString('hex');
  }

  // stellar-sep53
  let keypair: StellarSdk.Keypair;
  if (signingKey instanceof StellarSdk.Keypair) {
    if (!signingKey.canSign()) {
      throw new ImportProvenanceError(
        'PROVENANCE_KEY_INVALID',
        'stellar-sep53 Keypair must contain a private signing seed (canSign() === true)'
      );
    }
    keypair = signingKey;
  } else if (typeof signingKey === 'string' && StellarSdk.StrKey.isValidEd25519SecretSeed(signingKey)) {
    keypair = StellarSdk.Keypair.fromSecret(signingKey);
  } else {
    throw new ImportProvenanceError(
      'PROVENANCE_KEY_INVALID',
      'stellar-sep53 signing key must be a valid Stellar secret seed (S...) or Keypair'
    );
  }

  const sep53Hash = computeSep53MessageHash(message);
  return Buffer.from(keypair.sign(sep53Hash)).toString('hex');
}

function verifySignatureBytes(
  message: Buffer,
  signatureHex: string,
  algorithm: ProvenanceAlgorithm,
  verificationKey: string | KeyObject
): boolean {
  if (typeof signatureHex !== 'string' || signatureHex.length === 0 || signatureHex.length % 2 !== 0 || !HEX_RE.test(signatureHex)) {
    return false;
  }
  const sigBuf = Buffer.from(signatureHex, 'hex');

  if (algorithm === 'hmac-sha256') {
    if (typeof verificationKey !== 'string') return false;
    const expected = createHmac('sha256', verificationKey).update(message).digest();
    return sigBuf.length === expected.length && timingSafeEqual(sigBuf, expected);
  }

  if (algorithm === 'ed25519') {
    try {
      return cryptoVerify(null, message, verificationKey, sigBuf);
    } catch {
      return false;
    }
  }

  // stellar-sep53
  if (typeof verificationKey !== 'string' || !StellarSdk.StrKey.isValidEd25519PublicKey(verificationKey)) {
    return false;
  }
  try {
    const keypair = StellarSdk.Keypair.fromPublicKey(verificationKey);
    const sep53Hash = computeSep53MessageHash(message);
    return keypair.verify(sep53Hash, sigBuf);
  } catch {
    return false;
  }
}

function sourceAllowed(source: string, allowedSources: readonly string[] | undefined): boolean {
  if (!allowedSources || allowedSources.length === 0) return true;
  return allowedSources.some((rule) => {
    if (rule.endsWith('*')) return source.startsWith(rule.slice(0, -1));
    return source === rule;
  });
}

/**
 * Authorize a signer for an import or rollback provenance action.
 * O(1) trust store lookup + O(R + S) small role/source scope checks.
 */
export function authorizeProvenanceSigner(
  trustStore: ProvenanceTrustStore,
  params: {
    signerId: string;
    claimedRole: ImportSignerRole;
    algorithm: ProvenanceAlgorithm;
    source: string;
    operation: ProvenanceOperation;
    now?: Date;
  }
): TrustedProvenanceSigner {
  const now = params.now ?? new Date();
  const signer = trustStore.getSigner(params.signerId);
  if (!signer) {
    throw new ImportProvenanceError(
      'PROVENANCE_UNTRUSTED_SIGNER',
      `Signer "${params.signerId}" is not registered in the provenance trust store`,
      403
    );
  }
  if (signer.revoked) {
    throw new ImportProvenanceError(
      'PROVENANCE_REVOKED_SIGNER',
      `Signer "${params.signerId}" has been revoked`,
      403
    );
  }
  if (signer.expiresAt) {
    const expMs = Date.parse(signer.expiresAt);
    if (Number.isNaN(expMs) || now.getTime() > expMs) {
      throw new ImportProvenanceError(
        'PROVENANCE_EXPIRED_SIGNER',
        `Signer "${params.signerId}" expired at ${signer.expiresAt}`,
        403
      );
    }
  }
  if (signer.algorithm !== params.algorithm) {
    throw new ImportProvenanceError(
      'PROVENANCE_ALGORITHM_MISMATCH',
      `Signer "${params.signerId}" is bound to "${signer.algorithm}", not "${params.algorithm}"`,
      400
    );
  }
  if (!signer.roles.includes(params.claimedRole)) {
    throw new ImportProvenanceError(
      'PROVENANCE_UNAUTHORIZED_ROLE',
      `Signer "${params.signerId}" is not authorized for role "${params.claimedRole}"`,
      403
    );
  }
  const permittedRoles = params.operation === 'rollback' ? ROLLBACK_ALLOWED_ROLES : IMPORT_ALLOWED_ROLES;
  if (!permittedRoles.has(params.claimedRole)) {
    throw new ImportProvenanceError(
      'PROVENANCE_UNAUTHORIZED_ROLE',
      `Role "${params.claimedRole}" is not permitted to perform "${params.operation}"`,
      403
    );
  }
  if (!sourceAllowed(params.source, signer.allowedSources)) {
    throw new ImportProvenanceError(
      'PROVENANCE_UNAUTHORIZED_SOURCE',
      `Signer "${params.signerId}" is not authorized for source "${params.source}"`,
      403
    );
  }
  return signer;
}

/**
 * Filter planned rows that actually participate in provenance writes
 * (create and update rows), sorted deterministically by line number.
 */
function writableRows(rows: readonly PlannedRow[]): PlannedRow[] {
  return rows
    .filter((row) => row.action === 'create' || row.action === 'update')
    .sort((a, b) => a.line - b.line);
}

/**
 * Build a cryptographically signed provenance bundle (batch manifest + per-row
 * chained provenance records) for an import plan.
 *
 * Time: O(N * K log K) for N writable rows; Space: O(N).
 */
export function createImportProvenance(options: CreateProvenanceOptions): ImportProvenanceBundle {
  if (!options.batchId || typeof options.batchId !== 'string') {
    throw new ImportProvenanceError('PROVENANCE_MALFORMED', 'batchId is required');
  }
  if (!options.source || typeof options.source !== 'string') {
    throw new ImportProvenanceError('PROVENANCE_MALFORMED', 'source is required');
  }

  const signedAt = (options.signedAt ?? new Date()).toISOString();
  const sourceDigest = computeSourceDigest(options.sourceContent);
  const rows = writableRows(options.rows);

  const records = new Map<number, RecordProvenance>();
  let prevHash = GENESIS_CHAIN_HASH;

  for (const row of rows) {
    const recordDigest = computeRecordDigest(row);
    const chainHash = nextChainHash(prevHash, recordDigest, row.line);
    records.set(row.line, {
      version: PROVENANCE_VERSION,
      batchId: options.batchId,
      source: options.source,
      sourceDigest,
      line: row.line,
      externalId: row.externalId,
      recordDigest,
      previousChainHash: prevHash,
      chainHash,
      signerId: options.signerId,
      signerRole: options.signerRole,
      algorithm: options.algorithm,
      signedAt,
    });
    prevHash = chainHash;
  }

  const unsignedManifest: Omit<ImportProvenanceManifest, 'signature'> = {
    version: PROVENANCE_VERSION,
    batchId: options.batchId,
    source: options.source,
    sourceDigest,
    recordCount: rows.length,
    rootChainHash: prevHash,
    signerId: options.signerId,
    signerRole: options.signerRole,
    algorithm: options.algorithm,
    signedAt,
  };

  const signature = signBytes(manifestSigningBytes(unsignedManifest), options.algorithm, options.signingKey);

  return {
    manifest: { ...unsignedManifest, signature },
    records,
  };
}

/**
 * Attach per-row cryptographic provenance under `metadata._provenance` without
 * mutating or losing existing user metadata fields. O(M) in metadata key count.
 */
export function embedRecordProvenance(
  metadata: Record<string, unknown> | undefined | null,
  provenance: RecordProvenance
): Record<string, unknown> {
  return {
    ...(metadata ?? {}),
    [PROVENANCE_METADATA_KEY]: provenance,
  };
}

/**
 * Extract `RecordProvenance` from an invoice metadata object, or null if absent.
 */
export function extractRecordProvenance(
  metadata: Record<string, unknown> | undefined | null
): RecordProvenance | null {
  if (!metadata || typeof metadata !== 'object') return null;
  const raw = metadata[PROVENANCE_METADATA_KEY];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const candidate = raw as Record<string, unknown>;
  if (candidate.version !== PROVENANCE_VERSION) return null;
  return candidate as unknown as RecordProvenance;
}

/**
 * Verify a single imported row against its embedded `RecordProvenance` and the
 * batch `ImportProvenanceManifest`.
 * Time: O(K log K), Space: O(K).
 */
export function verifyRecordProvenance(
  row: PlannedRow,
  provenance: RecordProvenance,
  manifest: ImportProvenanceManifest
): void {
  if (provenance.version !== PROVENANCE_VERSION) {
    throw new ImportProvenanceError('PROVENANCE_MALFORMED', `Unsupported record provenance version "${provenance.version}"`);
  }
  if (
    provenance.batchId !== manifest.batchId ||
    provenance.source !== manifest.source ||
    provenance.sourceDigest !== manifest.sourceDigest ||
    provenance.signerId !== manifest.signerId ||
    provenance.signerRole !== manifest.signerRole ||
    provenance.algorithm !== manifest.algorithm
  ) {
    throw new ImportProvenanceError(
      'PROVENANCE_CHAIN_MISMATCH',
      `Row ${row.line} provenance header does not match batch manifest "${manifest.batchId}"`
    );
  }
  const actualDigest = computeRecordDigest(row);
  if (actualDigest !== provenance.recordDigest) {
    throw new ImportProvenanceError(
      'PROVENANCE_DIGEST_MISMATCH',
      `Row ${row.line} record digest mismatch (expected ${provenance.recordDigest}, got ${actualDigest})`
    );
  }
  const expectedChain = nextChainHash(provenance.previousChainHash, provenance.recordDigest, row.line);
  if (expectedChain !== provenance.chainHash) {
    throw new ImportProvenanceError(
      'PROVENANCE_CHAIN_MISMATCH',
      `Row ${row.line} chain hash mismatch`
    );
  }
}

export interface ProvenanceVerifierOptions {
  trustStore: ProvenanceTrustStore;
  /** Maximum replay-tracked batches before FIFO eviction (default 1000). */
  maxTrackedBatches?: number;
  /** Default freshness window for signed manifests (default 24h). */
  defaultMaxAgeMs?: number;
  /** Permitted future clock skew (default 60s). */
  defaultAllowedSkewMs?: number;
}

interface TrackedBatchEntry {
  fingerprint: string;
  result: ProvenanceVerificationResult;
}

/**
 * Stateful verifier with bounded O(B) replay/idempotency tracking.
 *
 * - Identical retry of the same `batchId` + fingerprint -> succeeds idempotently (`replayed: true`).
 * - Conflicting retry of the same `batchId` with a different source/root digest -> throws `PROVENANCE_CONFLICT` (409).
 */
export class ImportProvenanceVerifier {
  private readonly trustStore: ProvenanceTrustStore;
  private readonly maxTrackedBatches: number;
  private readonly defaultMaxAgeMs: number;
  private readonly defaultAllowedSkewMs: number;
  private readonly trackedBatches = new Map<string, TrackedBatchEntry>();

  constructor(options: ProvenanceVerifierOptions) {
    this.trustStore = options.trustStore;
    this.maxTrackedBatches = Math.max(1, options.maxTrackedBatches ?? 1_000);
    this.defaultMaxAgeMs = options.defaultMaxAgeMs ?? 24 * 60 * 60 * 1000;
    this.defaultAllowedSkewMs = options.defaultAllowedSkewMs ?? 60_000;
  }

  verifyManifest(
    manifest: ImportProvenanceManifest,
    options: VerifyProvenanceOptions = {}
  ): ProvenanceVerificationResult {
    const now = options.now ?? new Date();
    const operation = options.operation ?? 'import';
    const maxAgeMs = options.maxAgeMs ?? this.defaultMaxAgeMs;
    const allowedSkewMs = options.allowedSkewMs ?? this.defaultAllowedSkewMs;

    if (
      !manifest ||
      manifest.version !== PROVENANCE_VERSION ||
      !manifest.batchId ||
      !manifest.source ||
      !SHA256_HEX.test(manifest.sourceDigest) ||
      !SHA256_HEX.test(manifest.rootChainHash) ||
      !Number.isInteger(manifest.recordCount) ||
      manifest.recordCount < 0 ||
      !manifest.signature
    ) {
      throw new ImportProvenanceError('PROVENANCE_MALFORMED', 'Import provenance manifest is malformed');
    }

    const signedAtMs = Date.parse(manifest.signedAt);
    if (Number.isNaN(signedAtMs)) {
      throw new ImportProvenanceError('PROVENANCE_MALFORMED', 'Manifest signedAt must be a valid ISO-8601 timestamp');
    }
    if (signedAtMs > now.getTime() + allowedSkewMs) {
      throw new ImportProvenanceError(
        'PROVENANCE_STALE_OR_POSTDATED',
        'Provenance manifest timestamp is post-dated beyond allowed clock skew'
      );
    }
    if (operation === 'import' && now.getTime() - signedAtMs > maxAgeMs) {
      throw new ImportProvenanceError(
        'PROVENANCE_STALE_OR_POSTDATED',
        'Provenance manifest has expired beyond allowed freshness window'
      );
    }

    // 1. Authorization check against trust store (role, revocation, expiry, source scope, algorithm binding)
    const signer = authorizeProvenanceSigner(this.trustStore, {
      signerId: manifest.signerId,
      claimedRole: manifest.signerRole,
      algorithm: manifest.algorithm,
      source: manifest.source,
      operation,
      now,
    });

    // 2. Cryptographic signature verification
    const { signature, ...unsigned } = manifest;
    const verified = verifySignatureBytes(
      manifestSigningBytes(unsigned),
      signature,
      manifest.algorithm,
      signer.verificationKey
    );
    if (!verified) {
      throw new ImportProvenanceError(
        'PROVENANCE_SIGNATURE_INVALID',
        `Invalid ${manifest.algorithm} provenance signature for batch "${manifest.batchId}"`
      );
    }

    // 3. Optional source content digest cross-check
    if (options.expectedSourceContent !== undefined) {
      const actualSourceDigest = computeSourceDigest(options.expectedSourceContent);
      if (actualSourceDigest !== manifest.sourceDigest) {
        throw new ImportProvenanceError(
          'PROVENANCE_DIGEST_MISMATCH',
          'Source file content digest does not match manifest sourceDigest'
        );
      }
    }

    // 4. Optional full row chain verification
    if (options.expectedRows !== undefined) {
      const rows = writableRows(options.expectedRows);
      if (rows.length !== manifest.recordCount) {
        throw new ImportProvenanceError(
          'PROVENANCE_CHAIN_MISMATCH',
          `Manifest declares ${manifest.recordCount} row(s), but plan contains ${rows.length}`
        );
      }
      let prevHash = GENESIS_CHAIN_HASH;
      for (const row of rows) {
        const digest = computeRecordDigest(row);
        prevHash = nextChainHash(prevHash, digest, row.line);
      }
      if (prevHash !== manifest.rootChainHash) {
        throw new ImportProvenanceError(
          'PROVENANCE_CHAIN_MISMATCH',
          'Recomputed batch root chain hash does not match manifest rootChainHash'
        );
      }
    }

    // 5. Idempotency / replay conflict detection (for import operations)
    const fingerprint = `${manifest.sourceDigest}:${manifest.rootChainHash}:${manifest.recordCount}`;
    if (operation === 'import') {
      const tracked = this.trackedBatches.get(manifest.batchId);
      if (tracked) {
        if (tracked.fingerprint !== fingerprint) {
          throw new ImportProvenanceError(
            'PROVENANCE_CONFLICT',
            `Batch "${manifest.batchId}" was already verified with different content/chain digest`,
            409
          );
        }
        return { ...tracked.result, replayed: true, verifiedAt: now.toISOString() };
      }
    }

    const result: ProvenanceVerificationResult = {
      valid: true,
      batchId: manifest.batchId,
      signerId: manifest.signerId,
      signerRole: manifest.signerRole,
      algorithm: manifest.algorithm,
      rootChainHash: manifest.rootChainHash,
      recordCount: manifest.recordCount,
      replayed: false,
      verifiedAt: now.toISOString(),
    };

    if (operation === 'import') {
      this.rememberBatch(manifest.batchId, { fingerprint, result });
    }

    return result;
  }

  verifyBundle(
    bundle: ImportProvenanceBundle,
    options: VerifyProvenanceOptions = {}
  ): ProvenanceVerificationResult {
    // Validate per-row provenance chain before verifyManifest mutates replay tracking,
    // so a tampered/incomplete records map never poisons the trackedBatches cache.
    if (options.expectedRows !== undefined) {
      const rows = writableRows(options.expectedRows);
      let expectedPrev = GENESIS_CHAIN_HASH;
      for (const row of rows) {
        const recordProv = bundle.records.get(row.line);
        if (!recordProv) {
          throw new ImportProvenanceError(
            'PROVENANCE_CHAIN_MISMATCH',
            `Missing provenance record for row ${row.line}`
          );
        }
        if (recordProv.previousChainHash !== expectedPrev) {
          throw new ImportProvenanceError(
            'PROVENANCE_CHAIN_MISMATCH',
            `Row ${row.line} previousChainHash does not link to prior row`
          );
        }
        verifyRecordProvenance(row, recordProv, bundle.manifest);
        expectedPrev = recordProv.chainHash;
      }
      if (expectedPrev !== bundle.manifest.rootChainHash) {
        throw new ImportProvenanceError(
          'PROVENANCE_CHAIN_MISMATCH',
          'Recomputed record provenance chain does not match manifest rootChainHash'
        );
      }
    }
    return this.verifyManifest(bundle.manifest, options);
  }

  get trackedCount(): number {
    return this.trackedBatches.size;
  }

  private rememberBatch(batchId: string, entry: TrackedBatchEntry): void {
    if (this.trackedBatches.size >= this.maxTrackedBatches) {
      const oldestKey = this.trackedBatches.keys().next().value;
      if (oldestKey !== undefined) {
        this.trackedBatches.delete(oldestKey);
      }
    }
    this.trackedBatches.set(batchId, entry);
  }
}

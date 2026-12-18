/**
 * Expiring capability tokens for sensitive actions (#285).
 *
 * The admin bearer token (JOBS_ADMIN_TOKEN) is long lived and shared, so it is
 * a poor credential for actions whose effect is immediate and global. A
 * sensitive action additionally requires a capability: a short-lived, signed,
 * single-use grant for exactly one action on exactly one target, minted for a
 * named maintainer.
 *
 * Format: `qcap.v1.<base64url(claims JSON)>.<base64url(HMAC-SHA256)>`.
 *
 *  - One algorithm, fixed by the version prefix. There is no `alg` header to
 *    trust, which rules out the algorithm-substitution and `none` attacks
 *    described in RFC 8725 §2.1.
 *  - Explicit typing (`typ: 'qcap'`) and a key of its own
 *    (CAPABILITY_TOKEN_SECRET) keep these tokens from being confused with any
 *    other signed value in the system (RFC 8725 §3.11, §3.12).
 *  - The signature is checked with a constant-time compare before the claims
 *    are parsed, so unauthenticated input never reaches JSON.parse.
 *  - Scope (action + target) plays the role of a JWT audience: a capability for
 *    one flag cannot change another.
 *
 * Single use with safe retries: `use()` reserves the capability id, runs the
 * action, then commits (burned until expiry) on success or releases on failure.
 * A request that fails validation or hits a transient error can be retried with
 * the same capability; a concurrent duplicate is refused while the first is in
 * flight; a capability that already succeeded can never run again.
 *
 * Issuing is stateless. Only reserved/used ids are held, each until its expiry,
 * so memory is bounded by the issuance rate times the maximum TTL. When the
 * ledger is full of live entries the service fails closed instead of evicting:
 * evicting a used id would make it replayable.
 *
 * See docs/CAPABILITY_TOKENS.md.
 */
import { createHmac, randomUUID, timingSafeEqual } from 'crypto';

export interface SensitiveActionSpec {
  description: string;
  defaultTtlMs: number;
  maxTtlMs: number;
  /** Maximum uses permitted for one grant (default 1 = strict single-use). */
  maxUses?: number;
}

export const SENSITIVE_ACTIONS = {
  'config.feature_flag.set': {
    description: 'Set or clear a runtime feature-flag override (target: flag name)',
    defaultTtlMs: 5 * 60_000,
    maxTtlMs: 15 * 60_000,
    maxUses: 1,
  },
  'config.feature_flag.rollout': {
    description: 'Ramp a feature rollout or clear its kill switch (target: flag name). Emergency disable needs no capability.',
    defaultTtlMs: 5 * 60_000,
    maxTtlMs: 15 * 60_000,
    maxUses: 1,
  },
  'ops.event_replay.apply': {
    description: 'Apply a versioned event replay or rollback against a live projection (target: projection name)',
    defaultTtlMs: 5 * 60_000,
    maxTtlMs: 15 * 60_000,
    maxUses: 1,
  },
  'ops.operation.cancel': {
    description: 'Cancel a long-running operational task and trigger cleanup (target: operation id or *)',
    defaultTtlMs: 5 * 60_000,
    maxTtlMs: 15 * 60_000,
    maxUses: 5,
  },
} as const satisfies Record<string, SensitiveActionSpec>;

export type SensitiveAction = keyof typeof SENSITIVE_ACTIONS;

/** Own keys only, so inherited names like `__proto__` or `toString` are never actions. */
const actionSpec = (action: unknown): SensitiveActionSpec | undefined =>
  typeof action === 'string' && Object.hasOwn(SENSITIVE_ACTIONS, action)
    ? SENSITIVE_ACTIONS[action as SensitiveAction]
    : undefined;

export interface CapabilityClaims {
  typ: 'qcap';
  v: 1;
  /** Single-use or bounded-use identifier. Safe to log and audit; the token itself is not. */
  id: string;
  action: SensitiveAction;
  target: string;
  /** Maintainer the capability was minted for; recorded as the actor. */
  subject: string;
  /** Epoch milliseconds. */
  iat: number;
  /** Optional activation timestamp in epoch ms (RFC 8725 nbf / Stellar timebounds minTime). */
  nbf?: number;
  exp: number;
  /** Optional bounded use count (>1 for multi-use grants; omitted means 1). */
  maxUses?: number;
}

export interface CapabilityScope {
  action: SensitiveAction;
  target: string;
}

export type CapabilityErrorCode =
  | 'CAPABILITY_REQUEST_INVALID'
  | 'UNKNOWN_CAPABILITY_ACTION'
  | 'CAPABILITY_REQUIRED'
  | 'CAPABILITY_MALFORMED'
  | 'CAPABILITY_INVALID'
  | 'CAPABILITY_NOT_YET_VALID'
  | 'CAPABILITY_EXPIRED'
  | 'CAPABILITY_SCOPE_MISMATCH'
  | 'CAPABILITY_IN_USE'
  | 'CAPABILITY_ALREADY_USED'
  | 'CAPABILITY_EXHAUSTED'
  | 'CAPABILITY_LEDGER_FULL'
  | 'CAPABILITY_REVOKED'
  | 'CAPABILITY_SUBJECT_REVOKED';

const HTTP_STATUS: Record<CapabilityErrorCode, number> = {
  CAPABILITY_REQUEST_INVALID: 400,
  UNKNOWN_CAPABILITY_ACTION: 400,
  CAPABILITY_REQUIRED: 401,
  CAPABILITY_MALFORMED: 401,
  CAPABILITY_INVALID: 401,
  CAPABILITY_NOT_YET_VALID: 401,
  CAPABILITY_EXPIRED: 401,
  CAPABILITY_SCOPE_MISMATCH: 403,
  CAPABILITY_IN_USE: 409,
  CAPABILITY_ALREADY_USED: 409,
  CAPABILITY_EXHAUSTED: 409,
  CAPABILITY_LEDGER_FULL: 503,
  CAPABILITY_REVOKED: 401,
  CAPABILITY_SUBJECT_REVOKED: 401,
};

export class CapabilityError extends Error {
  readonly httpStatus: number;

  constructor(public readonly code: CapabilityErrorCode, message: string) {
    super(message);
    this.name = 'CapabilityError';
    this.httpStatus = HTTP_STATUS[code];
  }
}

/** RFC 2104: HMAC keys shorter than the hash output (32 bytes for SHA-256) are discouraged. */
export const MIN_CAPABILITY_SECRET_LENGTH = 32;
const PREFIX = 'qcap.v1';
const MAX_TOKEN_LENGTH = 1024;
const MAX_FIELD_LENGTH = 128;
const MIN_TTL_MS = 1_000;
/** Tolerated issuer/verifier clock difference when several instances share a secret. */
const CLOCK_SKEW_MS = 30_000;
const BASE64URL = /^[A-Za-z0-9_-]+$/;

export interface CapabilityServiceOptions {
  secret: string;
  now?: () => Date;
  /** Maximum reserved/used ids held at once. */
  ledgerCapacity?: number;
}

type LedgerEntry = {
  state: 'reserved' | 'used' | 'exhausted';
  exp: number;
  usedCount: number;
  maxUses: number;
};

export type CapabilityGrantStatus =
  | 'active'
  | 'not_yet_valid'
  | 'expired'
  | 'revoked'
  | 'in_use'
  | 'exhausted';

export interface CapabilityGrantInspection {
  id: string;
  action: SensitiveAction;
  target: string;
  subject: string;
  status: CapabilityGrantStatus;
  issuedAt: string;
  notBefore: string | null;
  expiresAt: string;
  usedCount: number;
  maxUses: number;
  remainingUses: number;
}

export interface CapabilityServiceStats {
  ledgerSize: number;
  ledgerCapacity: number;
  revokedCapabilities: number;
  revokedSubjects: number;
}

export class CapabilityTokenService {
  private readonly ledger = new Map<string, LedgerEntry>();
  /** Revoked token ids are retained only until their signed expiry. */
  private readonly revokedIds = new Map<string, number>();
  /** Subject cutoffs invalidate all capabilities issued at or before the cutoff. */
  private readonly revokedSubjects = new Map<string, { cutoff: number; expiresAt: number }>();
  private readonly now: () => Date;
  private readonly capacity: number;

  constructor(private readonly options: CapabilityServiceOptions) {
    if (!options.secret || options.secret.length < MIN_CAPABILITY_SECRET_LENGTH) {
      throw new Error(`CapabilityTokenService requires a secret of at least ${MIN_CAPABILITY_SECRET_LENGTH} characters`);
    }
    this.now = options.now ?? (() => new Date());
    this.capacity = options.ledgerCapacity ?? 10_000;
  }

  private sign(body: string): string {
    return createHmac('sha256', this.options.secret).update(body).digest('base64url');
  }

  /** O(1). Nothing is stored until the capability is used. */
  issue(input: {
    action: string;
    target: string;
    subject: string;
    ttlMs?: number;
    /** Optional delay (ms) from issuance before the grant becomes active (RFC 8725 nbf / Stellar minTime). */
    notBeforeOffsetMs?: number;
    /** Optional bounded use count (defaults to 1; capped by action spec). */
    maxUses?: number;
  }): { token: string; claims: CapabilityClaims } {
    const spec = actionSpec(input.action);
    if (!spec) {
      throw new CapabilityError('UNKNOWN_CAPABILITY_ACTION', `Unknown sensitive action "${input.action}". Use one of: ${Object.keys(SENSITIVE_ACTIONS).join(', ')}`);
    }
    const target = String(input.target ?? '').trim();
    const subject = String(input.subject ?? '').trim();
    if (!target || target.length > MAX_FIELD_LENGTH) {
      throw new CapabilityError('CAPABILITY_REQUEST_INVALID', `target is required (max ${MAX_FIELD_LENGTH} characters)`);
    }
    if (!subject || subject.length > MAX_FIELD_LENGTH) {
      throw new CapabilityError('CAPABILITY_REQUEST_INVALID', `subject is required (max ${MAX_FIELD_LENGTH} characters)`);
    }
    const ttlMs = input.ttlMs ?? spec.defaultTtlMs;
    if (!Number.isInteger(ttlMs) || ttlMs < MIN_TTL_MS || ttlMs > spec.maxTtlMs) {
      throw new CapabilityError('CAPABILITY_REQUEST_INVALID', `ttl must be between ${MIN_TTL_MS / 1000} and ${spec.maxTtlMs / 1000} seconds`);
    }
    const notBeforeOffsetMs = input.notBeforeOffsetMs ?? 0;
    if (!Number.isInteger(notBeforeOffsetMs) || notBeforeOffsetMs < 0 || notBeforeOffsetMs >= ttlMs) {
      throw new CapabilityError('CAPABILITY_REQUEST_INVALID', 'notBeforeOffsetMs must be a non-negative integer strictly less than ttlMs');
    }
    const specMaxUses = spec.maxUses ?? 1;
    const maxUses = input.maxUses ?? 1;
    if (!Number.isInteger(maxUses) || maxUses < 1 || maxUses > specMaxUses) {
      throw new CapabilityError('CAPABILITY_REQUEST_INVALID', `maxUses for ${input.action} must be an integer between 1 and ${specMaxUses}`);
    }

    const iat = this.now().getTime();
    const claims: CapabilityClaims = {
      typ: 'qcap',
      v: 1,
      id: randomUUID(),
      action: input.action as SensitiveAction,
      target,
      subject,
      iat,
      ...(notBeforeOffsetMs > 0 ? { nbf: iat + notBeforeOffsetMs } : {}),
      exp: iat + ttlMs,
      ...(maxUses > 1 ? { maxUses } : {}),
    };
    const body = `${PREFIX}.${Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url')}`;
    return { token: `${body}.${this.sign(body)}`, claims };
  }

  /**
   * Authenticates token shape, signature, and claim structure without evaluating
   * expiry/scope. Used by verify() and inspectGrant() so unauthenticated bytes
   * never reach JSON.parse. O(L) in token length (L <= 1024).
   */
  private authenticateToken(token: unknown): CapabilityClaims {
    if (typeof token !== 'string' || token.trim() === '') {
      throw new CapabilityError('CAPABILITY_REQUIRED', 'This action requires a capability token in the X-Capability-Token header');
    }
    const trimmed = token.trim();
    const parts = trimmed.split('.');
    if (
      trimmed.length > MAX_TOKEN_LENGTH ||
      parts.length !== 4 ||
      `${parts[0]}.${parts[1]}` !== PREFIX ||
      !BASE64URL.test(parts[2]) ||
      !BASE64URL.test(parts[3])
    ) {
      throw new CapabilityError('CAPABILITY_MALFORMED', 'Capability token is malformed');
    }

    const expected = Buffer.from(this.sign(`${PREFIX}.${parts[2]}`));
    const given = Buffer.from(parts[3]);
    if (expected.length !== given.length || !timingSafeEqual(expected, given)) {
      throw new CapabilityError('CAPABILITY_INVALID', 'Capability token signature does not verify');
    }

    const claims = parseClaims(parts[2]);
    const now = this.now().getTime();
    if (!claims || claims.iat - now > CLOCK_SKEW_MS) {
      throw new CapabilityError('CAPABILITY_INVALID', 'Capability token claims are invalid');
    }
    return claims;
  }

  /**
   * Stateless + revocation checks, in a fixed order so every caller reports the
   * same first failure: presence -> shape -> signature -> claims -> nbf -> exp -> scope -> revocation.
   */
  verify(token: unknown, scope: CapabilityScope): CapabilityClaims {
    const claims = this.authenticateToken(token);
    const now = this.now().getTime();
    if (claims.nbf !== undefined && now < claims.nbf) {
      throw new CapabilityError('CAPABILITY_NOT_YET_VALID', 'Capability grant is not active yet; retry after its activation time');
    }
    if (now >= claims.exp) {
      throw new CapabilityError('CAPABILITY_EXPIRED', 'Capability token has expired; issue a new one');
    }
    if (claims.action !== scope.action || claims.target !== scope.target) {
      throw new CapabilityError('CAPABILITY_SCOPE_MISMATCH', `Capability is for ${claims.action} on "${claims.target}", not ${scope.action} on "${scope.target}"`);
    }
    this.pruneRevocations(now);
    if (this.revokedIds.has(claims.id)) {
      throw new CapabilityError('CAPABILITY_REVOKED', 'Capability was revoked after a security event; issue a new one');
    }
    const subjectRevocation = this.revokedSubjects.get(claims.subject);
    if (subjectRevocation !== undefined && claims.iat <= subjectRevocation.cutoff) {
      throw new CapabilityError('CAPABILITY_SUBJECT_REVOKED', 'Capabilities for this subject were revoked after a security event; issue a new one');
    }
    return claims;
  }

  /**
   * Non-mutating, secret-free inspection of an authenticated capability grant.
   * O(L + R) worst-case when pruning revocations, O(L) steady-state.
   */
  inspectGrant(token: unknown): CapabilityGrantInspection {
    const claims = this.authenticateToken(token);
    const now = this.now().getTime();
    this.pruneRevocations(now);

    const maxUses = claims.maxUses ?? 1;
    const entry = this.ledger.get(claims.id);
    const usedCount = entry?.usedCount ?? 0;
    const subjectRev = this.revokedSubjects.get(claims.subject);

    let status: CapabilityGrantStatus = 'active';
    if (this.revokedIds.has(claims.id) || (subjectRev !== undefined && claims.iat <= subjectRev.cutoff)) {
      status = 'revoked';
    } else if (now >= claims.exp) {
      status = 'expired';
    } else if (claims.nbf !== undefined && now < claims.nbf) {
      status = 'not_yet_valid';
    } else if (entry?.state === 'reserved') {
      status = 'in_use';
    } else if (entry?.state === 'exhausted' || usedCount >= maxUses) {
      status = 'exhausted';
    }

    return {
      id: claims.id,
      action: claims.action,
      target: claims.target,
      subject: claims.subject,
      status,
      issuedAt: new Date(claims.iat).toISOString(),
      notBefore: claims.nbf !== undefined ? new Date(claims.nbf).toISOString() : null,
      expiresAt: new Date(claims.exp).toISOString(),
      usedCount,
      maxUses,
      remainingUses: status === 'active' || status === 'not_yet_valid' ? Math.max(0, maxUses - usedCount) : 0,
    };
  }

  /** Revoke one already-authenticated capability after a security event. */
  revokeCapability(claims: CapabilityClaims): boolean {
    if (!claims?.id || !Number.isSafeInteger(claims.exp) || claims.exp <= this.now().getTime()) return false;
    return this.revokeById(claims.id, claims.exp);
  }

  /**
   * Revoke a grant by its capabilityId and expiry timestamp (e.g., from audit logs)
   * without requiring the raw bearer token. Fail-closed; bounded until expiry.
   */
  revokeById(capabilityId: string, expiresAtMs: number): boolean {
    const id = String(capabilityId ?? '').trim();
    if (!id || id.length > MAX_FIELD_LENGTH || !Number.isSafeInteger(expiresAtMs)) {
      throw new CapabilityError('CAPABILITY_REQUEST_INVALID', 'capabilityId and numeric expiresAtMs are required');
    }
    const now = this.now().getTime();
    if (expiresAtMs <= now) return false;
    this.pruneRevocations(now);
    const maxTtl = Math.max(...Object.values(SENSITIVE_ACTIONS).map((spec) => spec.maxTtlMs));
    const boundedExp = Math.min(expiresAtMs, now + maxTtl + CLOCK_SKEW_MS);
    const existed = this.revokedIds.has(id);
    this.revokedIds.set(id, boundedExp);
    this.ledger.delete(id);
    return !existed;
  }

  /** Invalidate every capability issued to a subject at or before this cutoff. */
  revokeSubject(subject: string): boolean {
    const normalized = String(subject ?? '').trim();
    if (!normalized || normalized.length > MAX_FIELD_LENGTH) {
      throw new CapabilityError('CAPABILITY_REQUEST_INVALID', `subject is required (max ${MAX_FIELD_LENGTH} characters)`);
    }
    const cutoff = this.now().getTime();
    this.pruneRevocations(cutoff);
    const previous = this.revokedSubjects.get(normalized);
    if (previous !== undefined && previous.cutoff >= cutoff) return false;
    const maxTtl = Math.max(...Object.values(SENSITIVE_ACTIONS).map((spec) => spec.maxTtlMs));
    this.revokedSubjects.set(normalized, { cutoff, expiresAt: cutoff + maxTtl + CLOCK_SKEW_MS });
    return true;
  }

  /** Explicitly sweeps expired entries from both ledger and revocation maps. O(L + R). */
  pruneExpired(): number {
    const now = this.now().getTime();
    let removed = 0;
    for (const [id, entry] of this.ledger) {
      if (entry.exp <= now) {
        this.ledger.delete(id);
        removed += 1;
      }
    }
    for (const [id, exp] of this.revokedIds) {
      if (exp <= now) {
        this.revokedIds.delete(id);
        removed += 1;
      }
    }
    for (const [subject, revocation] of this.revokedSubjects) {
      if (revocation.expiresAt <= now) {
        this.revokedSubjects.delete(subject);
        removed += 1;
      }
    }
    return removed;
  }

  /** Bounded memory observability snapshot. O(1). */
  getStats(): CapabilityServiceStats {
    return {
      ledgerSize: this.ledger.size,
      ledgerCapacity: this.capacity,
      revokedCapabilities: this.revokedIds.size,
      revokedSubjects: this.revokedSubjects.size,
    };
  }

  private pruneRevocations(now: number): void {
    for (const [id, exp] of this.revokedIds) if (exp <= now) this.revokedIds.delete(id);
    for (const [subject, revocation] of this.revokedSubjects) {
      if (revocation.expiresAt <= now) this.revokedSubjects.delete(subject);
    }
  }

  /**
   * Verify, reserve, run, then commit on success or release on failure.
   * The reservation is taken synchronously, so two concurrent calls with the
   * same capability cannot both reach `action`.
   *
   * Bounded multi-use grants increment `usedCount` only on success; failures
   * restore the prior count so safe retries never burn a use.
   */
  async use<T>(token: unknown, scope: CapabilityScope, action: (claims: CapabilityClaims) => T | Promise<T>): Promise<T> {
    const claims = this.verify(token, scope);
    const previousUsedCount = this.reserve(claims);
    const maxUses = claims.maxUses ?? 1;
    try {
      const result = await action(claims);
      const nextUsedCount = previousUsedCount + 1;
      this.ledger.set(claims.id, {
        state: nextUsedCount >= maxUses ? 'exhausted' : 'used',
        exp: claims.exp,
        usedCount: nextUsedCount,
        maxUses,
      });
      return result;
    } catch (err) {
      if (previousUsedCount === 0) {
        this.ledger.delete(claims.id);
      } else {
        this.ledger.set(claims.id, {
          state: 'used',
          exp: claims.exp,
          usedCount: previousUsedCount,
          maxUses,
        });
      }
      throw err;
    }
  }

  /** Amortised O(1): the O(capacity) sweep runs only when the ledger is full. */
  private reserve(claims: CapabilityClaims): number {
    const maxUses = claims.maxUses ?? 1;
    const entry = this.ledger.get(claims.id);
    if (entry?.state === 'exhausted' || (entry && entry.usedCount >= maxUses)) {
      if (maxUses === 1) {
        throw new CapabilityError('CAPABILITY_ALREADY_USED', 'Capability was already used; issue a new one');
      }
      throw new CapabilityError('CAPABILITY_EXHAUSTED', `Capability grant exhausted all ${maxUses} uses; issue a new one`);
    }
    if (entry?.state === 'reserved') {
      throw new CapabilityError('CAPABILITY_IN_USE', 'Capability is being used by another request; retry when it completes');
    }
    if (!entry && this.ledger.size >= this.capacity) {
      const now = this.now().getTime();
      for (const [id, e] of this.ledger) {
        if (e.exp <= now) this.ledger.delete(id);
      }
      if (this.ledger.size >= this.capacity) {
        throw new CapabilityError('CAPABILITY_LEDGER_FULL', 'Too many live capabilities; retry after the oldest expire');
      }
    }
    const previousUsedCount = entry?.usedCount ?? 0;
    this.ledger.set(claims.id, { state: 'reserved', exp: claims.exp, usedCount: previousUsedCount, maxUses });
    return previousUsedCount;
  }
}

/** Shape check of signed claims; null means "signed by this key but not a capability". */
function parseClaims(encoded: string): CapabilityClaims | null {
  let raw: any;
  try {
    raw = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  const spec = actionSpec(raw?.action);
  const specMaxUses = spec?.maxUses ?? 1;
  const nbfValid =
    raw?.nbf === undefined ||
    (Number.isSafeInteger(raw.nbf) && raw.nbf >= raw.iat && raw.nbf < raw.exp);
  const maxUsesValid =
    raw?.maxUses === undefined ||
    (Number.isSafeInteger(raw.maxUses) && raw.maxUses >= 1 && raw.maxUses <= specMaxUses);
  const valid =
    raw?.typ === 'qcap' &&
    raw.v === 1 &&
    typeof raw.id === 'string' &&
    typeof raw.target === 'string' &&
    typeof raw.subject === 'string' &&
    Number.isSafeInteger(raw.iat) &&
    Number.isSafeInteger(raw.exp) &&
    spec !== undefined &&
    raw.exp > raw.iat &&
    raw.exp - raw.iat <= spec.maxTtlMs &&
    nbfValid &&
    maxUsesValid;
  return valid ? (raw as CapabilityClaims) : null;
}

/** Process capability service, or null when CAPABILITY_TOKEN_SECRET is unset or too short. */
export function capabilityServiceFromEnv(env: NodeJS.ProcessEnv = process.env): CapabilityTokenService | null {
  const secret = env.CAPABILITY_TOKEN_SECRET;
  return secret && secret.length >= MIN_CAPABILITY_SECRET_LENGTH ? new CapabilityTokenService({ secret }) : null;
}

/**
 * Strict destination and content allow-lists tests (Issue #475).
 *
 * Covers:
 *  - Normal path: O(L) CompiledHostAllowList matching, NAT64 public IPv4 pass-through,
 *    pinned DNS resolution, Stellar StrKey destination & asset allow-list,
 *    email domain allow-list, MIME Content-Type & structured content allow-list.
 *  - Failure path: NAT64 & 6to4 private/metadata IPv4 SSRF bypass rejection,
 *    invalid Stellar StrKey checksum, unlisted Stellar/email destinations,
 *    wildcard Content-Type, disallowed charset, oversized/over-deep/disallowed-field/
 *    active-markup/bidi content, and overly broad wildcard policy rules.
 *  - Retry path: transient DNS failure retried with backoff until pinned resolution
 *    succeeds; non-public IP / DNS rebinding fails closed immediately with zero retries.
 *  - Authorization & Rollback path: OWNER/MAINTAINER policy update and O(1) atomic
 *    rollback; USER/VIEWER/anonymous rejected with 403.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as StellarSdk from '@stellar/stellar-sdk';

import {
  AllowListPolicyRegistry,
  AllowListViolation,
  CompiledHostAllowList,
  checkAllowedContent,
  checkContentType,
  checkEmailDestination,
  checkStellarDestination,
  isPublicAddress,
  resolvePinnedDestination,
} from '../src/security/allow-list';

const ALLOWED_ACCOUNT = StellarSdk.Keypair.random().publicKey();
const OTHER_ACCOUNT = StellarSdk.Keypair.random().publicKey();
const USDC_ISSUER = StellarSdk.Keypair.random().publicKey();

describe('Strict Destination & Content Allow-Lists (#475)', () => {
  describe('Normal Path', () => {
    it('matches exact and subdomain wildcard hosts in O(L) label time', () => {
      const matcher = new CompiledHostAllowList(['api.quittance.example', '*.mail.quittance.example']);
      assert.equal(matcher.matches('api.quittance.example'), true);
      assert.equal(matcher.matches('API.QUITTANCE.EXAMPLE.'), true);
      assert.equal(matcher.matches('eu.mail.quittance.example'), true);
      assert.equal(matcher.matches('a.b.mail.quittance.example'), true);
      // Root domain does not match `*.` wildcard
      assert.equal(matcher.matches('mail.quittance.example'), false);
      assert.equal(matcher.matches('evil.example'), false);
    });

    it('permits NAT64 public IPv4 (64:ff9b::808:808) and resolves pinned public destinations', async () => {
      assert.equal(isPublicAddress('64:ff9b::808:808'), true);
      assert.equal(isPublicAddress('2002:0808:0808::1'), true);

      const pinned = await resolvePinnedDestination('https://api.mail.example/v1/send', {
        policy: { hosts: ['api.mail.example'] },
        lookup: async () => [{ address: '1.1.1.1' }, { address: '8.8.8.8' }],
      });
      assert.equal(pinned.pinnedAddress, '1.1.1.1');
      assert.equal(pinned.hostHeader, 'api.mail.example');
      assert.equal(pinned.attempts, 1);
    });

    it('validates Stellar StrKey destinations and asset pairs against default-deny allow-lists', () => {
      const policy = {
        allowedAccounts: [ALLOWED_ACCOUNT],
        allowedAssets: ['XLM', `USDC:${USDC_ISSUER}`],
      };
      assert.equal(checkStellarDestination(ALLOWED_ACCOUNT, policy, { code: 'XLM' }), ALLOWED_ACCOUNT);
      assert.equal(
        checkStellarDestination(ALLOWED_ACCOUNT, policy, { code: 'USDC', issuer: USDC_ISSUER }),
        ALLOWED_ACCOUNT
      );
    });

    it('validates email destinations, Content-Type headers, and structured content', () => {
      assert.equal(
        checkEmailDestination('client@billing.partner.example', {
          allowedDomains: ['quittance.example', '*.partner.example'],
        }),
        'client@billing.partner.example'
      );

      const ct = checkContentType('application/json; charset=utf-8', {
        allowedTypes: ['application/json', 'text/csv'],
      });
      assert.equal(ct.mediaType, 'application/json');
      assert.equal(ct.charset, 'utf-8');

      checkAllowedContent(
        { invoiceId: 'inv-1', amount: 100, note: 'Monthly retainer' },
        {
          maxBytes: 1024,
          maxDepth: 3,
          allowedFields: ['invoiceId', 'amount', 'note'],
        }
      );
    });
  });

  describe('Failure Path', () => {
    it('blocks NAT64 and 6to4 IPv6 addresses embedding private, loopback, or cloud metadata IPv4', () => {
      for (const ssrfIp of [
        '64:ff9b::7f00:1',        // NAT64 -> 127.0.0.1
        '64:ff9b::127.0.0.1',     // NAT64 dotted -> 127.0.0.1
        '64:ff9b::a9fe:a9fe',     // NAT64 -> 169.254.169.254 (cloud metadata)
        '64:ff9b::a00:1',         // NAT64 -> 10.0.0.1
        '64:ff9b::c0a8:101',      // NAT64 -> 192.168.1.1
        '2002:7f00:0001::1',      // 6to4 -> 127.0.0.1
        '2002:a9fe:a9fe::1',      // 6to4 -> 169.254.169.254
        '2002:0a00:0001::1',      // 6to4 -> 10.0.0.1
      ]) {
        assert.equal(isPublicAddress(ssrfIp), false, `expected ${ssrfIp} to be blocked`);
      }
    });

    it('rejects malformed Stellar StrKeys, bad checksums, unlisted accounts, and unlisted assets', () => {
      const policy = { allowedAccounts: [ALLOWED_ACCOUNT], allowedAssets: ['XLM'] };
      // Bad checksum (flip last char of a valid G-address)
      const corrupted =
        ALLOWED_ACCOUNT.slice(0, -1) + (ALLOWED_ACCOUNT.endsWith('A') ? 'B' : 'A');

      assert.throws(
        () => checkStellarDestination(corrupted, policy),
        (err: unknown) => err instanceof AllowListViolation && err.code === 'STELLAR_DESTINATION_INVALID'
      );
      assert.throws(
        () => checkStellarDestination(OTHER_ACCOUNT, policy),
        (err: unknown) =>
          err instanceof AllowListViolation &&
          err.code === 'STELLAR_DESTINATION_NOT_ALLOWED' &&
          err.httpStatus === 403
      );
      assert.throws(
        () => checkStellarDestination(ALLOWED_ACCOUNT, policy, { code: 'USDC', issuer: USDC_ISSUER }),
        (err: unknown) => err instanceof AllowListViolation && err.code === 'STELLAR_DESTINATION_NOT_ALLOWED'
      );
      // Credit asset named XLM with an issuer must NOT spoof native XLM
      assert.throws(
        () => checkStellarDestination(ALLOWED_ACCOUNT, policy, { code: 'XLM', issuer: USDC_ISSUER }),
        (err: unknown) => err instanceof AllowListViolation && err.code === 'STELLAR_DESTINATION_NOT_ALLOWED'
      );
      // Stellar asset codes are strictly case-sensitive
      assert.throws(
        () =>
          checkStellarDestination(
            ALLOWED_ACCOUNT,
            { allowedAccounts: [ALLOWED_ACCOUNT], allowedAssets: [`USDC:${USDC_ISSUER}`] },
            { code: 'usdc', issuer: USDC_ISSUER }
          ),
        (err: unknown) => err instanceof AllowListViolation && err.code === 'STELLAR_DESTINATION_NOT_ALLOWED'
      );
    });

    it('rejects CRLF-injected emails, unlisted domains, wildcard Content-Types, and disallowed content', () => {
      assert.throws(
        () => checkEmailDestination('victim@quittance.example\r\nBcc: evil@attacker.com', { allowedDomains: ['quittance.example'] }),
        (err: unknown) => err instanceof AllowListViolation && err.code === 'EMAIL_DESTINATION_INVALID'
      );
      assert.throws(
        () => checkEmailDestination('user@evil.example', { allowedDomains: ['quittance.example'] }),
        (err: unknown) => err instanceof AllowListViolation && err.code === 'EMAIL_DESTINATION_NOT_ALLOWED'
      );

      assert.throws(
        () => checkContentType('*/*', { allowedTypes: ['application/json'] }),
        (err: unknown) => err instanceof AllowListViolation && err.code === 'CONTENT_TYPE_NOT_ALLOWED'
      );
      assert.throws(
        () => checkContentType('text/html', { allowedTypes: ['application/json'] }),
        (err: unknown) => err instanceof AllowListViolation && err.code === 'CONTENT_TYPE_NOT_ALLOWED'
      );
      assert.throws(
        () => checkContentType('application/json; charset=iso-8859-1', { allowedTypes: ['application/json'] }),
        (err: unknown) => err instanceof AllowListViolation && err.code === 'CONTENT_CHARSET_NOT_ALLOWED'
      );

      // Content size, depth, disallowed field, prototype key, active markup, bidi override
      assert.throws(
        () => checkAllowedContent('x'.repeat(200), { maxBytes: 100 }),
        (err: unknown) => err instanceof AllowListViolation && err.code === 'CONTENT_TOO_LARGE'
      );
      assert.throws(
        () => checkAllowedContent({ a: { b: { c: { d: 1 } } } }, { maxDepth: 2 }),
        (err: unknown) => err instanceof AllowListViolation && err.code === 'CONTENT_DEPTH_EXCEEDED'
      );
      assert.throws(
        () => checkAllowedContent({ allowed: 'ok', secret: 'nope' }, { allowedFields: ['allowed'] }),
        (err: unknown) => err instanceof AllowListViolation && err.code === 'CONTENT_FIELD_NOT_ALLOWED'
      );
      assert.throws(
        () => checkAllowedContent(JSON.parse('{"__proto__":{"polluted":true}}')),
        (err: unknown) => err instanceof AllowListViolation && err.code === 'CONTENT_FIELD_NOT_ALLOWED'
      );
      assert.throws(
        () => checkAllowedContent('<script>alert(1)</script>'),
        (err: unknown) => err instanceof AllowListViolation && err.code === 'CONTENT_CHARACTER_NOT_ALLOWED'
      );
      assert.throws(
        () => checkAllowedContent('invoice {{7*7}}'),
        (err: unknown) => err instanceof AllowListViolation && err.code === 'CONTENT_CHARACTER_NOT_ALLOWED'
      );
      assert.throws(
        () => checkAllowedContent('pay\u202E100'),
        (err: unknown) => err instanceof AllowListViolation && err.code === 'CONTENT_CHARACTER_NOT_ALLOWED'
      );
      const circular: Record<string, unknown> = {};
      circular.self = circular;
      assert.throws(
        () => checkAllowedContent(circular),
        (err: unknown) => err instanceof AllowListViolation && err.code === 'CONTENT_CHARACTER_NOT_ALLOWED'
      );
    });

    it('rejects overly broad wildcard rules when compiling host allow-lists', () => {
      for (const badRule of ['*', '*.*', '*.com', 'api.*.example.com', '']) {
        assert.throws(
          () => new CompiledHostAllowList([badRule]),
          (err: unknown) => err instanceof AllowListViolation && err.code === 'ALLOW_LIST_POLICY_INVALID'
        );
      }
    });
  });

  describe('Retry Path', () => {
    it('retries transient DNS lookup failures with backoff and fails fast on non-public IP rebinding', async () => {
      let calls = 0;
      const delays: number[] = [];
      const pinned = await resolvePinnedDestination('https://api.mail.example/send', {
        policy: { hosts: ['api.mail.example'] },
        maxDnsAttempts: 3,
        baseRetryDelayMs: 25,
        sleep: async (ms) => {
          delays.push(ms);
        },
        lookup: async () => {
          calls += 1;
          if (calls < 3) throw new Error('EAI_AGAIN');
          return [{ address: '93.184.216.34' }];
        },
      });
      assert.equal(pinned.attempts, 3);
      assert.equal(pinned.pinnedAddress, '93.184.216.34');
      assert.deepEqual(delays, [25, 50]);

      // DNS rebinding to cloud metadata (or NAT64 metadata) must fail immediately with 0 retries
      let rebindCalls = 0;
      await assert.rejects(
        () =>
          resolvePinnedDestination('https://api.mail.example/send', {
            policy: { hosts: ['api.mail.example'] },
            maxDnsAttempts: 3,
            baseRetryDelayMs: 10,
            sleep: async () => {},
            lookup: async () => {
              rebindCalls += 1;
              return [{ address: '64:ff9b::a9fe:a9fe' }];
            },
          }),
        (err: unknown) => err instanceof AllowListViolation && err.code === 'DESTINATION_NOT_PUBLIC'
      );
      assert.equal(rebindCalls, 1, 'SSRF violation must never be retried');
    });
  });

  describe('Authorization & Rollback Path', () => {
    it('enforces OWNER/MAINTAINER authorization for policy mutations and supports atomic O(1) rollback', () => {
      const initial = {
        outboundHosts: ['api.mail.example'],
        stellarAccounts: [ALLOWED_ACCOUNT],
        stellarAssets: ['XLM'],
        emailDomains: ['quittance.example'],
        contentTypes: ['application/json'],
      };
      const registry = new AllowListPolicyRegistry(initial);

      const updated = {
        ...initial,
        outboundHosts: ['api.mail.example', '*.eu.mail.example'],
      };

      // Unauthorized roles rejected with 403
      for (const badActor of [
        undefined,
        { actorId: 'u1', role: 'USER' as const },
        { actorId: 'v1', role: 'VIEWER' as const },
      ]) {
        assert.throws(
          () => registry.updatePolicy(updated, badActor),
          (err: unknown) =>
            err instanceof AllowListViolation &&
            err.code === 'ALLOW_LIST_AUTHORIZATION_DENIED' &&
            err.httpStatus === 403
        );
      }

      // Invalid policy rejected even for OWNER without mutating active revision
      assert.throws(
        () =>
          registry.updatePolicy(
            { ...initial, outboundHosts: ['*.com'] },
            { actorId: 'owner-1', role: 'OWNER' }
          ),
        (err: unknown) => err instanceof AllowListViolation && err.code === 'ALLOW_LIST_POLICY_INVALID'
      );
      assert.equal(registry.current().version, 1);

      // Authorized MAINTAINER updates to v2
      const v2 = registry.updatePolicy(updated, { actorId: 'maint-1', role: 'MAINTAINER' });
      assert.equal(v2.version, 2);
      assert.equal(registry.current().policy.outboundHosts.length, 2);

      // Unauthorized rollback denied
      assert.throws(
        () => registry.rollbackPolicy({ actorId: 'u1', role: 'USER' }),
        (err: unknown) => err instanceof AllowListViolation && err.code === 'ALLOW_LIST_AUTHORIZATION_DENIED'
      );

      // Authorized OWNER rolls back atomically to v1 rules (recorded as revision v3)
      const v3 = registry.rollbackPolicy({ actorId: 'owner-1', role: 'OWNER' });
      assert.equal(v3.version, 3);
      assert.deepEqual(v3.policy.outboundHosts, ['api.mail.example']);
    });
  });
});

/**
 * Strict URL and content allow-lists (#529).
 *
 * Covers normal, failure, retry, and authorization paths for:
 *   - URL allow-list (outbound URL policy, public destination checks)
 *   - Content-type allow-list (MIME validation, dangerous type blocking,
 *     extension/MIME agreement, JSON preamble guard)
 *   - Edge cases: case normalisation, parameter stripping, truncated headers
 *
 * All allow-list checks are default-deny: a value passes only when it matches
 * an explicit entry, never because it fails to match a block-list.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  AllowListViolation,
  checkOutboundUrl,
  checkPublicDestination,
  isPublicAddress,
} from '../src/security/allow-list';

import {
  ContentAllowListViolation,
  ALWAYS_BLOCKED_MIME_TYPES,
  DEFAULT_API_CONTENT_TYPES,
  DEFAULT_IMPORT_CONTENT_TYPES,
  DEFAULT_WEBHOOK_RESPONSE_CONTENT_TYPES,
  checkContentType,
  checkContentTypeMatchesExtension,
  checkJsonPayloadPreamble,
  parseContentType,
  EXTENSION_TO_MIME,
} from '../src/security/content-allow-list';

// ─── helpers ──────────────────────────────────────────────────────────────────

const urlCode = (fn: () => unknown): string => {
  try { fn(); } catch (e) { return (e as AllowListViolation).code; }
  return 'passed';
};

const ctCode = (fn: () => unknown): string => {
  try { fn(); } catch (e) { return (e as ContentAllowListViolation).code; }
  return 'passed';
};

const POLICY = { hosts: ['api.mail.example', '*.provider.example'] };
const API_POLICY = { allowed: DEFAULT_API_CONTENT_TYPES };
const IMPORT_POLICY = { allowed: DEFAULT_IMPORT_CONTENT_TYPES };
const WEBHOOK_POLICY = { allowed: DEFAULT_WEBHOOK_RESPONSE_CONTENT_TYPES };

// ─── 1. Outbound URL allow-list ───────────────────────────────────────────────

describe('Content allow-list — outbound URL policy (#529)', () => {
  it('normal path: accepts exact hosts and wildcard subdomains over https', () => {
    assert.equal(checkOutboundUrl('https://api.mail.example/v1/send', POLICY).hostname, 'api.mail.example');
    assert.equal(checkOutboundUrl('https://eu.provider.example/send', POLICY).hostname, 'eu.provider.example');
    assert.equal(checkOutboundUrl('https://deep.sub.provider.example/x', POLICY).hostname, 'deep.sub.provider.example');
  });

  it('normal path: trailing dot in hostname is normalised and accepted', () => {
    assert.equal(checkOutboundUrl('https://API.Mail.Example./send', POLICY).hostname, 'api.mail.example.');
  });

  it('normal path: port 443 is the scheme default and must not trigger URL_PORT_NOT_ALLOWED', () => {
    assert.equal(urlCode(() => checkOutboundUrl('https://api.mail.example:443/send', POLICY)), 'passed');
  });

  it('failure path: http scheme is refused', () => {
    assert.equal(urlCode(() => checkOutboundUrl('http://api.mail.example/send', POLICY)), 'URL_SCHEME_NOT_ALLOWED');
  });

  it('failure path: javascript and data schemes are refused', () => {
    assert.equal(urlCode(() => checkOutboundUrl('javascript:alert(1)', POLICY)), 'URL_SCHEME_NOT_ALLOWED');
    assert.equal(urlCode(() => checkOutboundUrl('data:text/html,<h1>x</h1>', POLICY)), 'URL_SCHEME_NOT_ALLOWED');
  });

  it('failure path: embedded credentials are refused', () => {
    assert.equal(urlCode(() => checkOutboundUrl('https://user:pass@api.mail.example/', POLICY)), 'URL_CREDENTIALS_NOT_ALLOWED');
    assert.equal(urlCode(() => checkOutboundUrl('https://user@api.mail.example/', POLICY)), 'URL_CREDENTIALS_NOT_ALLOWED');
  });

  it('failure path: non-default port is refused', () => {
    assert.equal(urlCode(() => checkOutboundUrl('https://api.mail.example:8443/', POLICY)), 'URL_PORT_NOT_ALLOWED');
  });

  it('failure path: unlisted hosts are refused', () => {
    assert.equal(urlCode(() => checkOutboundUrl('https://evil.example/', POLICY)), 'URL_HOST_NOT_ALLOWED');
    // parent domain of a wildcard rule does not match
    assert.equal(urlCode(() => checkOutboundUrl('https://provider.example/', POLICY)), 'URL_HOST_NOT_ALLOWED');
    // suffix spoofing
    assert.equal(urlCode(() => checkOutboundUrl('https://api.mail.example.evil.example/', POLICY)), 'URL_HOST_NOT_ALLOWED');
    // IP literals not in host list
    assert.equal(urlCode(() => checkOutboundUrl('https://127.0.0.1/', POLICY)), 'URL_HOST_NOT_ALLOWED');
  });

  it('failure path: malformed and non-string values are invalid', () => {
    assert.equal(urlCode(() => checkOutboundUrl('not a url', POLICY)), 'URL_INVALID');
    assert.equal(urlCode(() => checkOutboundUrl('https://api.mail.example/ send', POLICY)), 'URL_INVALID');
    assert.equal(urlCode(() => checkOutboundUrl('', POLICY)), 'URL_INVALID');
    assert.equal(urlCode(() => checkOutboundUrl(null, POLICY)), 'URL_INVALID');
    assert.equal(urlCode(() => checkOutboundUrl(42, POLICY)), 'URL_INVALID');
  });

  it('authorization path: an empty allow-list denies everything', () => {
    assert.equal(urlCode(() => checkOutboundUrl('https://api.mail.example/', { hosts: [] })), 'URL_HOST_NOT_ALLOWED');
  });

  it('retry path: same URL always returns the same result (pure function)', () => {
    const url = 'https://api.mail.example/send';
    const r1 = checkOutboundUrl(url, POLICY);
    const r2 = checkOutboundUrl(url, POLICY);
    assert.equal(r1.href, r2.href);
  });
});

// ─── 2. Public destination checks ─────────────────────────────────────────────

describe('Content allow-list — public destination validation (#529)', () => {
  it('normal path: a public address passes', async () => {
    const addrs = await checkPublicDestination('api.example.com', async () => [{ address: '8.8.8.8' }]);
    assert.deepEqual(addrs, ['8.8.8.8']);
  });

  it('failure path: ANY private address in a round-robin set causes rejection', async () => {
    await assert.rejects(
      checkPublicDestination('mixed.example.com', async () => [{ address: '1.1.1.1' }, { address: '10.0.0.5' }]),
      (e: AllowListViolation) => e.code === 'DESTINATION_NOT_PUBLIC'
    );
  });

  it('failure path: DNS outage is classified as transient DESTINATION_UNRESOLVABLE', async () => {
    await assert.rejects(
      checkPublicDestination('down.example.com', async () => { throw new Error('EAI_AGAIN'); }),
      (e: AllowListViolation) => e.code === 'DESTINATION_UNRESOLVABLE'
    );
  });

  it('failure path: empty DNS response is DESTINATION_UNRESOLVABLE, not silently allowed', async () => {
    await assert.rejects(
      checkPublicDestination('nxdomain.example.com', async () => []),
      (e: AllowListViolation) => e.code === 'DESTINATION_UNRESOLVABLE'
    );
  });

  it('classifies every IANA special-purpose IPv4 range as non-public', () => {
    const privateIPs = [
      '10.0.0.1', '10.255.255.255',          // RFC 1918 10/8
      '172.16.0.1', '172.31.255.255',          // RFC 1918 172.16/12
      '192.168.0.1', '192.168.255.255',        // RFC 1918 192.168/16
      '127.0.0.1', '127.255.255.255',          // loopback
      '169.254.0.1', '169.254.169.254',        // link-local / cloud metadata
      '100.64.0.1', '100.127.255.255',         // CGNAT
      '0.0.0.1',                               // "this network"
      '224.0.0.1', '239.255.255.255',          // multicast
      '240.0.0.1', '255.255.255.255',          // reserved
      '192.0.2.1',                             // TEST-NET-1
      '198.51.100.1',                          // TEST-NET-2
      '203.0.113.1',                           // TEST-NET-3
    ];
    for (const ip of privateIPs) {
      assert.equal(isPublicAddress(ip), false, `Expected ${ip} to be non-public`);
    }
  });

  it('classifies globally routable IPv4 addresses as public', () => {
    const publicIPs = ['8.8.8.8', '1.1.1.1', '104.21.0.1', '151.101.0.1'];
    for (const ip of publicIPs) {
      assert.equal(isPublicAddress(ip), true, `Expected ${ip} to be public`);
    }
  });

  it('classifies every IANA special-purpose IPv6 range as non-public', () => {
    const privateIPv6 = ['::1', '::', 'fc00::1', 'fd00::1', 'fe80::1', 'ff00::1', '2001:db8::1', '::ffff:10.0.0.1'];
    for (const ip of privateIPv6) {
      assert.equal(isPublicAddress(ip), false, `Expected ${ip} to be non-public`);
    }
  });

  it('classifies globally routable IPv6 as public', () => {
    assert.equal(isPublicAddress('2606:4700:4700::1111'), true);
    assert.equal(isPublicAddress('2001:4860:4860::8888'), true);
  });

  it('rejects syntactically invalid inputs', () => {
    assert.equal(isPublicAddress('not-an-ip'), false);
    assert.equal(isPublicAddress(''), false);
  });
});

// ─── 3. MIME content-type allow-list ──────────────────────────────────────────

describe('Content allow-list — MIME type validation (#529)', () => {
  it('normal path: accepted API content types pass', () => {
    for (const ct of DEFAULT_API_CONTENT_TYPES) {
      assert.equal(ctCode(() => checkContentType(ct, API_POLICY)), 'passed', ct);
    }
  });

  it('normal path: content type with charset parameter passes when base type is allowed', () => {
    assert.equal(checkContentType('application/json; charset=utf-8', API_POLICY), 'application/json');
    assert.equal(checkContentType('application/json;charset=UTF-8', API_POLICY), 'application/json');
  });

  it('normal path: case-insensitive base type comparison', () => {
    assert.equal(checkContentType('Application/JSON', API_POLICY), 'application/json');
    assert.equal(checkContentType('TEXT/CSV', IMPORT_POLICY), 'text/csv');
  });

  it('normal path: webhook response types are accepted', () => {
    for (const ct of DEFAULT_WEBHOOK_RESPONSE_CONTENT_TYPES) {
      assert.equal(ctCode(() => checkContentType(ct, WEBHOOK_POLICY)), 'passed', ct);
    }
  });

  it('failure path: missing or empty Content-Type is rejected', () => {
    assert.equal(ctCode(() => checkContentType(undefined, API_POLICY)), 'CONTENT_TYPE_MISSING');
    assert.equal(ctCode(() => checkContentType(null, API_POLICY)), 'CONTENT_TYPE_MISSING');
    assert.equal(ctCode(() => checkContentType('', API_POLICY)), 'CONTENT_TYPE_MISSING');
  });

  it('failure path: non-string Content-Type is invalid', () => {
    assert.equal(ctCode(() => checkContentType(42, API_POLICY)), 'CONTENT_TYPE_INVALID');
    assert.equal(ctCode(() => checkContentType([], API_POLICY)), 'CONTENT_TYPE_INVALID');
  });

  it('failure path: malformed MIME type (no slash, control chars) is invalid', () => {
    assert.equal(ctCode(() => checkContentType('application', API_POLICY)), 'CONTENT_TYPE_INVALID');
    assert.equal(ctCode(() => checkContentType('application/', API_POLICY)), 'CONTENT_TYPE_INVALID');
    assert.equal(ctCode(() => checkContentType('app lication/json', API_POLICY)), 'CONTENT_TYPE_INVALID');
  });

  it('failure path: type not in allow-list is refused even when syntactically valid', () => {
    assert.equal(ctCode(() => checkContentType('image/png', API_POLICY)), 'CONTENT_TYPE_NOT_ALLOWED');
    assert.equal(ctCode(() => checkContentType('application/pdf', API_POLICY)), 'CONTENT_TYPE_NOT_ALLOWED');
    assert.equal(ctCode(() => checkContentType('text/plain', API_POLICY)), 'CONTENT_TYPE_NOT_ALLOWED');
  });

  it('failure path: intrinsically dangerous types are always blocked (CONTENT_TYPE_DANGEROUS)', () => {
    const dangerous = [
      'text/html',
      'text/javascript',
      'application/javascript',
      'application/x-sh',
      'application/xhtml+xml',
      'application/xml',
      'application/octet-stream',
      'application/vnd.microsoft.portable-executable',
      'application/x-msdownload',
    ];
    // Add dangerous types to allow-list to prove the hard-block is not bypassable
    const permissivePolicy = { allowed: [...DEFAULT_API_CONTENT_TYPES, ...dangerous] };
    for (const ct of dangerous) {
      assert.equal(ctCode(() => checkContentType(ct, permissivePolicy)), 'CONTENT_TYPE_DANGEROUS', ct);
    }
  });

  it('authorization path: empty allow-list denies all non-dangerous types', () => {
    assert.equal(ctCode(() => checkContentType('application/json', { allowed: [] })), 'CONTENT_TYPE_NOT_ALLOWED');
  });

  it('retry path: same input returns the same result each call (pure function)', () => {
    const r1 = checkContentType('application/json', API_POLICY);
    const r2 = checkContentType('application/json', API_POLICY);
    assert.equal(r1, r2);
  });
});

// ─── 4. parseContentType ──────────────────────────────────────────────────────

describe('Content allow-list — parseContentType (#529)', () => {
  it('extracts base type and parameters correctly', () => {
    assert.deepEqual(parseContentType('application/json; charset=utf-8'), {
      base: 'application/json',
      params: { charset: 'utf-8' },
    });
    assert.deepEqual(parseContentType('text/csv; charset=utf-8; header=present'), {
      base: 'text/csv',
      params: { charset: 'utf-8', header: 'present' },
    });
  });

  it('strips surrounding quotes from parameter values', () => {
    const { params } = parseContentType('application/json; charset="utf-8"');
    assert.equal(params.charset, 'utf-8');
  });

  it('lowercases the base type but preserves parameter values', () => {
    const { base, params } = parseContentType('Application/JSON; Charset=UTF-8');
    assert.equal(base, 'application/json');
    assert.equal(params.charset, 'UTF-8');
  });

  it('handles missing parameters gracefully', () => {
    assert.deepEqual(parseContentType('text/plain'), { base: 'text/plain', params: {} });
  });
});

// ─── 5. Extension / MIME agreement ───────────────────────────────────────────

describe('Content allow-list — extension/MIME agreement (#529)', () => {
  it('normal path: matching extension and content type passes', () => {
    assert.doesNotThrow(() => checkContentTypeMatchesExtension('invoices.csv', 'text/csv'));
    assert.doesNotThrow(() => checkContentTypeMatchesExtension('data.json', 'application/json'));
    assert.doesNotThrow(() => checkContentTypeMatchesExtension('stream.ndjson', 'application/x-ndjson'));
    assert.doesNotThrow(() => checkContentTypeMatchesExtension('stream.jsonl', 'application/x-ndjson'));
  });

  it('normal path: text/plain is acceptable for .csv (spreadsheet export compatibility)', () => {
    assert.doesNotThrow(() => checkContentTypeMatchesExtension('export.csv', 'text/plain'));
    assert.doesNotThrow(() => checkContentTypeMatchesExtension('data.CSV', 'text/plain; charset=utf-8'));
  });

  it('normal path: unknown extension skips the check (no false positives)', () => {
    assert.doesNotThrow(() => checkContentTypeMatchesExtension('report.xlsx', 'application/json'));
    assert.doesNotThrow(() => checkContentTypeMatchesExtension('data', 'application/json'));
  });

  it('failure path: .json file declared as text/csv is rejected', () => {
    assert.throws(
      () => checkContentTypeMatchesExtension('data.json', 'text/csv'),
      (e: ContentAllowListViolation) => e.code === 'CONTENT_TYPE_MISMATCH'
    );
  });

  it('failure path: .csv file declared as application/json is rejected', () => {
    assert.throws(
      () => checkContentTypeMatchesExtension('invoices.csv', 'application/json'),
      (e: ContentAllowListViolation) => e.code === 'CONTENT_TYPE_MISMATCH'
    );
  });

  it('failure path: .ndjson declared as text/plain is rejected', () => {
    assert.throws(
      () => checkContentTypeMatchesExtension('stream.ndjson', 'text/plain'),
      (e: ContentAllowListViolation) => e.code === 'CONTENT_TYPE_MISMATCH'
    );
  });

  it('extension -> MIME mapping table is complete for all import file types', () => {
    const expected: Record<string, string> = {
      '.json': 'application/json',
      '.ndjson': 'application/x-ndjson',
      '.jsonl': 'application/x-ndjson',
      '.csv': 'text/csv',
      '.txt': 'text/plain',
    };
    for (const [ext, mime] of Object.entries(expected)) {
      assert.equal(EXTENSION_TO_MIME[ext], mime, `Extension ${ext}`);
    }
  });
});

// ─── 6. JSON payload preamble guard ──────────────────────────────────────────

describe('Content allow-list — JSON payload preamble guard (#529)', () => {
  it('normal path: valid application/json with acceptable length passes', () => {
    assert.doesNotThrow(() => checkJsonPayloadPreamble('application/json', 100, 102_400));
    assert.doesNotThrow(() => checkJsonPayloadPreamble('application/json; charset=utf-8', 100, 102_400));
  });

  it('normal path: missing content-length is accepted (length checked later by body parser)', () => {
    assert.doesNotThrow(() => checkJsonPayloadPreamble('application/json', undefined, 102_400));
  });

  it('failure path: missing Content-Type header is rejected', () => {
    assert.throws(
      () => checkJsonPayloadPreamble(undefined, 100, 102_400),
      (e: ContentAllowListViolation) => e.code === 'CONTENT_TYPE_MISSING'
    );
  });

  it('failure path: wrong content type is rejected even when size is small', () => {
    assert.throws(
      () => checkJsonPayloadPreamble('text/plain', 10, 102_400),
      (e: ContentAllowListViolation) => e.code === 'CONTENT_TYPE_NOT_ALLOWED'
    );
    assert.throws(
      () => checkJsonPayloadPreamble('text/html', 10, 102_400),
      (e: ContentAllowListViolation) => e.code === 'CONTENT_TYPE_NOT_ALLOWED'
    );
  });

  it('failure path: oversized payload is rejected before body is parsed', () => {
    assert.throws(
      () => checkJsonPayloadPreamble('application/json', 200_000, 102_400),
      (e: ContentAllowListViolation) => e.code === 'CONTENT_TYPE_INVALID'
    );
  });

  it('retry path: boundary size (exactly at limit) is accepted', () => {
    assert.doesNotThrow(() => checkJsonPayloadPreamble('application/json', 102_400, 102_400));
  });

  it('failure path: one byte over the limit is rejected', () => {
    assert.throws(
      () => checkJsonPayloadPreamble('application/json', 102_401, 102_400),
      (e: ContentAllowListViolation) => e.code === 'CONTENT_TYPE_INVALID'
    );
  });
});

// ─── 7. ALWAYS_BLOCKED_MIME_TYPES invariants ──────────────────────────────────

describe('Content allow-list — always-blocked MIME types catalogue (#529)', () => {
  it('the blocked set is non-empty and contains the expected high-risk types', () => {
    assert.ok(ALWAYS_BLOCKED_MIME_TYPES.size > 0);
    for (const dangerous of [
      'text/html',
      'text/javascript',
      'application/javascript',
      'application/octet-stream',
      'application/xml',
      'application/x-sh',
    ]) {
      assert.ok(ALWAYS_BLOCKED_MIME_TYPES.has(dangerous), `Expected ${dangerous} to be blocked`);
    }
  });

  it('none of the default allow-list entries are in the blocked set', () => {
    const allDefaults = [
      ...DEFAULT_API_CONTENT_TYPES,
      ...DEFAULT_IMPORT_CONTENT_TYPES,
      ...DEFAULT_WEBHOOK_RESPONSE_CONTENT_TYPES,
    ];
    for (const ct of allDefaults) {
      assert.ok(!ALWAYS_BLOCKED_MIME_TYPES.has(ct), `${ct} should not be in the blocked set`);
    }
  });
});

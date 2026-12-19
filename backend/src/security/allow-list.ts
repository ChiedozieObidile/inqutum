/**
 * Strict allow-list validation for URLs, file types and destinations (#291).
 *
 * Everything here is default-deny: a value passes only when it matches an
 * explicit entry, never because it fails to match a block-list.
 *
 *  - URLs: an outbound URL must be https, carry no credentials, use the default
 *    port and name a host that is on the configured allow-list. An IP literal
 *    passes only when that exact literal is listed.
 *  - Destinations: the addresses a hostname resolves to must all be publicly
 *    routable. This is checked at send time, so a listed hostname whose DNS is
 *    later pointed at 127.0.0.1 or a cloud metadata address is still refused.
 *  - File types: an import file must be a regular file with an allow-listed
 *    extension, within the size cap, valid UTF-8 with no NUL bytes, and its
 *    content must agree with its extension.
 */

import { BlockList, isIP } from 'node:net';
import { promises as dns } from 'node:dns';
import * as StellarSdk from '@stellar/stellar-sdk';
import {
  NATIVE_ASSET_CODE,
  formatAssetIdentity,
  resolveInvoiceAsset,
} from '../utils/asset-helpers';

export type AllowListCode =
  | 'URL_INVALID'
  | 'URL_SCHEME_NOT_ALLOWED'
  | 'URL_CREDENTIALS_NOT_ALLOWED'
  | 'URL_PORT_NOT_ALLOWED'
  | 'URL_HOST_NOT_ALLOWED'
  | 'DESTINATION_UNRESOLVABLE'
  | 'DESTINATION_NOT_PUBLIC'
  | 'STELLAR_DESTINATION_INVALID'
  | 'STELLAR_DESTINATION_NOT_ALLOWED'
  | 'EMAIL_DESTINATION_INVALID'
  | 'EMAIL_DESTINATION_NOT_ALLOWED'
  | 'FILE_NOT_REGULAR'
  | 'FILE_TYPE_NOT_ALLOWED'
  | 'FILE_TOO_LARGE'
  | 'FILE_NOT_TEXT'
  | 'FILE_CONTENT_MISMATCH'
  | 'CONTENT_TYPE_NOT_ALLOWED'
  | 'CONTENT_CHARSET_NOT_ALLOWED'
  | 'CONTENT_TOO_LARGE'
  | 'CONTENT_DEPTH_EXCEEDED'
  | 'CONTENT_FIELD_NOT_ALLOWED'
  | 'CONTENT_CHARACTER_NOT_ALLOWED'
  | 'ALLOW_LIST_POLICY_INVALID'
  | 'ALLOW_LIST_AUTHORIZATION_DENIED';

export class AllowListViolation extends Error {
  readonly httpStatus: number;

  constructor(readonly code: AllowListCode, message: string, httpStatus = 400) {
    super(message);
    this.name = 'AllowListViolation';
    this.httpStatus = httpStatus;
  }
}

// ── URLs ──────────────────────────────────────────────────────────────────

/**
 * Host entries are exact hostnames (`api.example.com`) or a subdomain wildcard
 * (`*.example.com`, which matches `a.example.com` but not `example.com`).
 */
export interface OutboundUrlPolicy {
  hosts: readonly string[];
}

const stripTrailingDot = (host: string): string => (host.endsWith('.') ? host.slice(0, -1) : host);

function hostAllowed(hostname: string, hosts: readonly string[]): boolean {
  const host = stripTrailingDot(hostname.toLowerCase());
  return hosts.some((entry) => {
    const rule = stripTrailingDot(entry.trim().toLowerCase());
    if (rule.startsWith('*.')) return host.endsWith(rule.slice(1));
    return rule !== '' && host === rule;
  });
}

/**
 * Returns the parsed URL when it satisfies the policy, otherwise throws.
 * O(H) in the number of allow-list entries; O(1) extra space.
 */
export function checkOutboundUrl(value: unknown, policy: OutboundUrlPolicy): URL {
  if (typeof value !== 'string' || /[\u0000-\u001F\u007F\s\\]/.test(value.trim()) || value.trim() === '') {
    throw new AllowListViolation('URL_INVALID', 'URL must be a non-empty string without whitespace or control characters');
  }
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new AllowListViolation('URL_INVALID', 'URL could not be parsed');
  }
  if (url.protocol !== 'https:') {
    throw new AllowListViolation('URL_SCHEME_NOT_ALLOWED', `URL scheme ${url.protocol} is not allowed; use https:`);
  }
  if (url.username || url.password) {
    throw new AllowListViolation('URL_CREDENTIALS_NOT_ALLOWED', 'URL must not embed credentials');
  }
  // WHATWG URL drops a port equal to the scheme default, so '' means 443 here.
  if (url.port !== '') {
    throw new AllowListViolation('URL_PORT_NOT_ALLOWED', `URL port ${url.port} is not allowed; only the default https port is`);
  }
  if (!hostAllowed(url.hostname, policy.hosts)) {
    throw new AllowListViolation('URL_HOST_NOT_ALLOWED', `Host ${url.hostname} is not on the outbound allow-list`);
  }
  return url;
}

// ── Destinations ──────────────────────────────────────────────────────────

/**
 * Blocks the IANA IPv4 and IPv6 Special-Purpose Address Registries mark as not
 * globally reachable, plus multicast. 192.0.0.0/24 also covers two anycast /32s
 * IANA lists as reachable; no email API lives there. 64:ff9b::/96 (NAT64) is
 * deliberately absent: IANA lists it as reachable, DNS64 networks reach public
 * hosts through it, and RFC 6052 s3.1 requires translators to drop it when it
 * embeds a non-global IPv4 address.
 */
const NON_PUBLIC = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8], // "this network"
  ['10.0.0.0', 8], // RFC 1918
  ['100.64.0.0', 10], // shared address space (CGNAT)
  ['127.0.0.0', 8], // loopback
  ['169.254.0.0', 16], // link-local, includes 169.254.169.254 cloud metadata
  ['172.16.0.0', 12], // RFC 1918
  ['192.0.0.0', 24], // IETF protocol assignments
  ['192.0.2.0', 24], // TEST-NET-1
  ['192.168.0.0', 16], // RFC 1918
  ['198.18.0.0', 15], // benchmarking
  ['192.88.99.0', 24], // deprecated 6to4 relay anycast (RFC 7526)
  ['198.51.100.0', 24], // TEST-NET-2
  ['203.0.113.0', 24], // TEST-NET-3
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved, includes 255.255.255.255
] as const) {
  NON_PUBLIC.addSubnet(network, prefix, 'ipv4');
}
for (const [network, prefix] of [
  ['::', 128], // unspecified
  ['::1', 128], // loopback
  ['64:ff9b:1::', 48], // local-use IPv4/IPv6 translation (RFC 8215)
  ['100::', 64], // discard-only
  ['100:0:0:1::', 64], // dummy prefix
  ['2001:2::', 48], // benchmarking
  ['2001:db8::', 32], // documentation
  ['3fff::', 20], // documentation
  ['5f00::', 16], // SRv6 SIDs
  ['fc00::', 7], // unique local
  ['fe80::', 10], // link-local
  ['ff00::', 8], // multicast
] as const) {
  NON_PUBLIC.addSubnet(network, prefix, 'ipv6');
}

/**
 * Parse a valid IPv6 address string into 8 16-bit unsigned integers. O(1).
 * Handles `::` zero-compression and trailing dotted-quad IPv4 form.
 */
function parseIpv6Groups(address: string): number[] | null {
  const lower = address.toLowerCase();
  const zoneIdx = lower.indexOf('%');
  const clean = zoneIdx === -1 ? lower : lower.slice(0, zoneIdx);

  const halves = clean.split('::');
  if (halves.length > 2) return null;

  const parseSide = (part: string): number[] | null => {
    if (part === '') return [];
    const tokens = part.split(':');
    const out: number[] = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i]!;
      if (tok.includes('.')) {
        if (i !== tokens.length - 1) return null;
        const octets = tok.split('.');
        if (octets.length !== 4) return null;
        const nums = octets.map((o) => Number(o));
        if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
        out.push((nums[0]! << 8) | nums[1]!, (nums[2]! << 8) | nums[3]!);
      } else {
        const val = parseInt(tok, 16);
        if (!Number.isInteger(val) || val < 0 || val > 0xffff) return null;
        out.push(val);
      }
    }
    return out;
  };

  const left = parseSide(halves[0]!);
  if (!left) return null;
  if (halves.length === 1) {
    return left.length === 8 ? left : null;
  }
  const right = parseSide(halves[1]!);
  if (!right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 0) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function groupsToIpv4(hi: number, lo: number): string {
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
}

/**
 * True only for a syntactically valid, globally routable IP address. BlockList
 * matches IPv4-mapped IPv6 (`::ffff:10.0.0.1`, `::ffff:a00:1`) against the IPv4
 * rules itself. Additionally inspects NAT64 well-known prefix (`64:ff9b::/96`,
 * RFC 6052) and 6to4 (`2002::/16`) so embedded non-public IPv4 addresses cannot
 * bypass SSRF protections (#475). O(1) time and space.
 */
export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 0) return false;
  if (NON_PUBLIC.check(address, family === 4 ? 'ipv4' : 'ipv6')) {
    return false;
  }
  if (family === 6) {
    const groups = parseIpv6Groups(address);
    if (!groups) return false;
    // NAT64 well-known prefix 64:ff9b::/96 -> embedded IPv4 in groups[6..7]
    if (
      groups[0] === 0x0064 &&
      groups[1] === 0xff9b &&
      groups[2] === 0 &&
      groups[3] === 0 &&
      groups[4] === 0 &&
      groups[5] === 0
    ) {
      return isPublicAddress(groupsToIpv4(groups[6]!, groups[7]!));
    }
    // 6to4 2002::/16 -> embedded IPv4 in groups[1..2]
    if (groups[0] === 0x2002) {
      return isPublicAddress(groupsToIpv4(groups[1]!, groups[2]!));
    }
  }
  return true;
}

export type AddressLookup = (hostname: string) => Promise<Array<{ address: string }>>;

const systemLookup: AddressLookup = (hostname) => dns.lookup(hostname, { all: true, verbatim: true });

/**
 * Resolves the hostname and requires every returned address to be public, so
 * one private record in a round-robin set cannot slip through.
 * O(A) in the number of resolved addresses.
 */
export async function checkPublicDestination(hostname: string, lookup: AddressLookup = systemLookup): Promise<string[]> {
  const host = stripTrailingDot(hostname.replace(/^\[|\]$/g, ''));
  let addresses: string[];
  if (isIP(host)) {
    addresses = [host];
  } else {
    try {
      addresses = (await lookup(host)).map((entry) => entry.address);
    } catch (error) {
      throw new AllowListViolation('DESTINATION_UNRESOLVABLE', `Could not resolve ${host}: ${(error as Error).message}`);
    }
  }
  if (addresses.length === 0) {
    throw new AllowListViolation('DESTINATION_UNRESOLVABLE', `${host} resolved to no addresses`);
  }
  const blocked = addresses.find((address) => !isPublicAddress(address));
  if (blocked) {
    throw new AllowListViolation('DESTINATION_NOT_PUBLIC', `${host} resolves to non-public address ${blocked}`);
  }
  return addresses;
}

// ── File types ────────────────────────────────────────────────────────────

/** Extension → import encoding. Anything else is refused, never sniffed. */
export const IMPORT_FILE_TYPES: Readonly<Record<string, 'csv' | 'ndjson'>> = {
  '.csv': 'csv',
  '.ndjson': 'ndjson',
  '.jsonl': 'ndjson',
};

export const DEFAULT_IMPORT_MAX_BYTES = 10 * 1024 * 1024;

export interface ImportFileCheck {
  encoding: 'csv' | 'ndjson';
  text: string;
}

/** Called before the file is read, so an oversized or special file is never loaded. O(1). */
export function checkImportFileStat(
  fileName: string,
  stat: { isFile(): boolean; size: number },
  maxBytes = DEFAULT_IMPORT_MAX_BYTES
): 'csv' | 'ndjson' {
  if (!stat.isFile()) {
    throw new AllowListViolation('FILE_NOT_REGULAR', `${fileName} is not a regular file`);
  }
  const extension = /\.[^./\\]+$/.exec(fileName.toLowerCase())?.[0] ?? '';
  const encoding = IMPORT_FILE_TYPES[extension];
  if (!encoding) {
    throw new AllowListViolation(
      'FILE_TYPE_NOT_ALLOWED',
      `File type "${extension || '(none)'}" is not allowed; use ${Object.keys(IMPORT_FILE_TYPES).join(', ')}`
    );
  }
  if (stat.size > maxBytes) {
    throw new AllowListViolation('FILE_TOO_LARGE', `File is ${stat.size} bytes; the limit is ${maxBytes}`);
  }
  return encoding;
}

/**
 * Decodes the bytes and checks they agree with the declared encoding.
 * O(n) time and O(n) space in the file size.
 */
export function checkImportFileContent(encoding: 'csv' | 'ndjson', bytes: Uint8Array): ImportFileCheck {
  if (bytes.includes(0)) {
    throw new AllowListViolation('FILE_NOT_TEXT', 'File contains NUL bytes; it is not a text file');
  }
  let text: string;
  try {
    // ignoreBOM: false strips a leading UTF-8 BOM, which spreadsheet exports add.
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new AllowListViolation('FILE_NOT_TEXT', 'File is not valid UTF-8');
  }
  const first = text.split('\n').find((line) => line.trim() !== '')?.trim() ?? '';
  if (encoding === 'ndjson' && first !== '' && !first.startsWith('{')) {
    throw new AllowListViolation('FILE_CONTENT_MISMATCH', 'An NDJSON file must start with a JSON object');
  }
  if (encoding === 'csv' && first.startsWith('{')) {
    throw new AllowListViolation('FILE_CONTENT_MISMATCH', 'A .csv file must start with a header row, not JSON');
  }
  return { encoding, text };
}

// ── Strict Destination & Content Allow-Lists (#475) ───────────────────────

/**
 * Compiled O(1)/O(L) host allow-list where L is DNS label count (<= 127),
 * independent of the number of allow-list entries H.
 * Rejects unsafe wildcards (`*`, `*.com`, single-label suffixes).
 */
export class CompiledHostAllowList {
  private readonly exactHosts = new Set<string>();
  private readonly wildcardSuffixes = new Set<string>();

  constructor(entries: readonly string[]) {
    for (const raw of entries) {
      const rule = stripTrailingDot(raw.trim().toLowerCase());
      if (!rule) {
        throw new AllowListViolation('ALLOW_LIST_POLICY_INVALID', 'Allow-list host entry must not be empty');
      }
      if (rule === '*' || rule === '*.*') {
        throw new AllowListViolation('ALLOW_LIST_POLICY_INVALID', `Overly broad wildcard "${raw}" is not allowed`);
      }
      if (rule.startsWith('*.')) {
        const suffix = rule.slice(2);
        // Require at least two labels after `*.` (e.g. `*.example.com`, never `*.com`)
        if (!suffix || suffix.includes('*') || suffix.split('.').length < 2) {
          throw new AllowListViolation(
            'ALLOW_LIST_POLICY_INVALID',
            `Wildcard host rule "${raw}" must specify at least a two-label domain suffix`
          );
        }
        this.wildcardSuffixes.add(suffix);
      } else {
        if (rule.includes('*')) {
          throw new AllowListViolation(
            'ALLOW_LIST_POLICY_INVALID',
            `Invalid wildcard placement in host rule "${raw}"`
          );
        }
        this.exactHosts.add(rule);
      }
    }
  }

  /**
   * Matches hostname in O(L) time (L = label count), O(1) space.
   */
  matches(hostname: string): boolean {
    const normalized = stripTrailingDot(hostname.trim().toLowerCase());
    if (!normalized) return false;
    if (this.exactHosts.has(normalized)) return true;

    let dotIdx = normalized.indexOf('.');
    while (dotIdx !== -1) {
      const suffix = normalized.slice(dotIdx + 1);
      if (this.wildcardSuffixes.has(suffix)) return true;
      dotIdx = normalized.indexOf('.', dotIdx + 1);
    }
    return false;
  }

  get size(): number {
    return this.exactHosts.size + this.wildcardSuffixes.size;
  }
}

export interface PinnedDestinationOptions {
  policy: OutboundUrlPolicy;
  lookup?: AddressLookup;
  /** Retry attempts for transient DNS resolution errors (default 2). Non-public IPs never retry. */
  maxDnsAttempts?: number;
  baseRetryDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

export interface PinnedDestination {
  url: URL;
  hostname: string;
  pinnedAddress: string;
  resolvedAddresses: readonly string[];
  hostHeader: string;
  attempts: number;
}

/**
 * Validates an outbound URL against the allow-list and resolves DNS to public
 * IP addresses with bounded retry for transient DNS failures. Returns a pinned
 * IP + Host header so HTTP clients avoid DNS rebinding TOCTOU races (#475).
 */
export async function resolvePinnedDestination(
  value: unknown,
  options: PinnedDestinationOptions
): Promise<PinnedDestination> {
  const url = checkOutboundUrl(value, options.policy);
  const maxAttempts = Math.max(1, options.maxDnsAttempts ?? 2);
  const baseDelay = Math.max(0, options.baseRetryDelayMs ?? 50);
  const sleep =
    options.sleep ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  let lastError: AllowListViolation | undefined;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const addresses = await checkPublicDestination(url.hostname, options.lookup);
      return {
        url,
        hostname: stripTrailingDot(url.hostname),
        pinnedAddress: addresses[0]!,
        resolvedAddresses: addresses,
        hostHeader: url.host,
        attempts: attempt,
      };
    } catch (error) {
      if (error instanceof AllowListViolation && error.code === 'DESTINATION_UNRESOLVABLE') {
        lastError = error;
        if (attempt < maxAttempts && baseDelay > 0) {
          await sleep(baseDelay * Math.pow(2, attempt - 1));
        }
        continue;
      }
      // DESTINATION_NOT_PUBLIC and any other violation fail closed immediately (no retry)
      throw error;
    }
  }
  throw lastError!;
}

export interface StellarDestinationPolicy {
  /** Default-deny allow-list of permitted Stellar G... public keys. */
  allowedAccounts: readonly string[];
  /** Optional allow-list of assets (`XLM` or `CODE:ISSUER`). */
  allowedAssets?: readonly string[];
}

const STELLAR_ASSET_CODE_RE = /^[A-Za-z0-9]{1,12}$/;

/**
 * Validates a Stellar destination account using Stellar StrKey Ed25519
 * checksum verification (SEP-23) and enforces a strict default-deny allow-list.
 *
 * Asset codes are strictly case-sensitive per Stellar protocol (1-12 ASCII
 * alphanumeric), and credit assets named `XLM` with an issuer are NEVER
 * conflated with native `XLM` (reuses `resolveInvoiceAsset` from asset-helpers).
 */
export function checkStellarDestination(
  account: unknown,
  policy: StellarDestinationPolicy,
  asset?: { code: string; issuer?: string | null }
): string {
  if (typeof account !== 'string' || !StellarSdk.StrKey.isValidEd25519PublicKey(account.trim())) {
    throw new AllowListViolation(
      'STELLAR_DESTINATION_INVALID',
      'Stellar destination must be a valid StrKey Ed25519 public key (G...)'
    );
  }
  const normalized = account.trim();
  const allowedSet = new Set(policy.allowedAccounts.map((a) => a.trim()));
  if (!allowedSet.has(normalized)) {
    throw new AllowListViolation(
      'STELLAR_DESTINATION_NOT_ALLOWED',
      `Stellar destination ${normalized} is not on the destination allow-list`,
      403
    );
  }

  if (asset) {
    const rawCode = typeof asset.code === 'string' ? asset.code.trim() : '';
    const rawIssuer = typeof asset.issuer === 'string' ? asset.issuer.trim() : '';
    if (!STELLAR_ASSET_CODE_RE.test(rawCode)) {
      throw new AllowListViolation(
        'STELLAR_DESTINATION_INVALID',
        `Invalid Stellar asset code "${rawCode}"; must be 1-12 ASCII alphanumeric characters`
      );
    }
    const resolved = resolveInvoiceAsset({ assetCode: rawCode, assetIssuer: rawIssuer || undefined });
    if (resolved.kind === 'unpinned') {
      throw new AllowListViolation(
        'STELLAR_DESTINATION_INVALID',
        `Credit asset "${rawCode}" requires a valid StrKey Ed25519 issuer public key`
      );
    }
    if (resolved.kind === 'credit' && !StellarSdk.StrKey.isValidEd25519PublicKey(resolved.issuer)) {
      throw new AllowListViolation(
        'STELLAR_DESTINATION_INVALID',
        `Asset "${rawCode}" issuer must be a valid StrKey Ed25519 public key (G...)`
      );
    }
    if (policy.allowedAssets) {
      const assetKey = formatAssetIdentity(resolved);
      const allowedAssets = new Set(policy.allowedAssets.map((a) => a.trim()));
      if (!allowedAssets.has(assetKey)) {
        throw new AllowListViolation(
          'STELLAR_DESTINATION_NOT_ALLOWED',
          `Stellar asset "${assetKey}" is not on the destination allow-list`,
          403
        );
      }
    }
  }

  return normalized;
}

export interface EmailDestinationPolicy {
  /** Default-deny recipient domains (`example.com` or `*.partner.example`). */
  allowedDomains: readonly string[];
}

const SIMPLE_EMAIL_RE = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)$/;

/**
 * Validates an email recipient against CRLF injection and a strict default-deny
 * domain allow-list. O(L) in domain labels.
 */
export function checkEmailDestination(recipient: unknown, policy: EmailDestinationPolicy): string {
  if (typeof recipient !== 'string') {
    throw new AllowListViolation('EMAIL_DESTINATION_INVALID', 'Email recipient must be a string');
  }
  const trimmed = recipient.trim();
  if (!trimmed || trimmed.length > 320 || /[\r\n\u0000-\u001F\u007F]/.test(trimmed)) {
    throw new AllowListViolation('EMAIL_DESTINATION_INVALID', 'Email recipient contains invalid characters');
  }
  const match = SIMPLE_EMAIL_RE.exec(trimmed);
  if (!match) {
    throw new AllowListViolation('EMAIL_DESTINATION_INVALID', 'Email recipient is malformed');
  }
  const domain = match[1]!.toLowerCase();
  const matcher = new CompiledHostAllowList(policy.allowedDomains);
  if (!matcher.matches(domain)) {
    throw new AllowListViolation(
      'EMAIL_DESTINATION_NOT_ALLOWED',
      `Email recipient domain "${domain}" is not on the destination allow-list`,
      403
    );
  }
  return trimmed;
}

// ── Strict Content Allow-Lists (#475) ─────────────────────────────────────

export const DEFAULT_ALLOWED_CONTENT_TYPES: readonly string[] = [
  'application/json',
  'text/csv',
  'application/x-ndjson',
  'text/plain',
];

export interface ContentTypePolicy {
  allowedTypes: readonly string[];
  /** Permitted charsets when a charset parameter is specified (default `['utf-8']`). */
  allowedCharsets?: readonly string[];
}

/**
 * Enforces a strict default-deny MIME Content-Type allow-list with charset check.
 * Rejects wildcards (`*/*`), missing headers, and disallowed charsets. O(1).
 */
export function checkContentType(
  headerValue: unknown,
  policy: ContentTypePolicy = { allowedTypes: DEFAULT_ALLOWED_CONTENT_TYPES }
): { mediaType: string; charset: string | null } {
  if (typeof headerValue !== 'string' || headerValue.trim() === '') {
    throw new AllowListViolation('CONTENT_TYPE_NOT_ALLOWED', 'Content-Type header is required');
  }
  const parts = headerValue.split(';').map((p) => p.trim());
  const mediaType = (parts[0] ?? '').toLowerCase();
  if (!mediaType || mediaType.includes('*') || !/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(mediaType)) {
    throw new AllowListViolation('CONTENT_TYPE_NOT_ALLOWED', `Malformed or wildcard Content-Type "${headerValue}"`);
  }

  const allowedSet = new Set(policy.allowedTypes.map((t) => t.trim().toLowerCase()));
  if (!allowedSet.has(mediaType)) {
    throw new AllowListViolation(
      'CONTENT_TYPE_NOT_ALLOWED',
      `Content-Type "${mediaType}" is not on the content allow-list`,
      415
    );
  }

  let charset: string | null = null;
  for (let i = 1; i < parts.length; i += 1) {
    const param = parts[i]!;
    const eq = param.indexOf('=');
    if (eq === -1) continue;
    const key = param.slice(0, eq).trim().toLowerCase();
    if (key === 'charset') {
      charset = param.slice(eq + 1).trim().replace(/^"|"$/g, '').toLowerCase();
      const allowedCharsets = new Set((policy.allowedCharsets ?? ['utf-8', 'utf8']).map((c) => c.toLowerCase()));
      if (!allowedCharsets.has(charset)) {
        throw new AllowListViolation(
          'CONTENT_CHARSET_NOT_ALLOWED',
          `Charset "${charset}" is not allowed; use utf-8`,
          415
        );
      }
    }
  }

  return { mediaType, charset };
}

export interface ContentAllowListPolicy {
  /** Maximum UTF-8 byte size of serialized content (default 64 KiB). */
  maxBytes?: number;
  /** Maximum object/array nesting depth (default 6). */
  maxDepth?: number;
  /** Default-deny top-level/nested object field names when validating structured payloads. */
  allowedFields?: readonly string[];
  /** Permit newlines/tabs in string values (default false). */
  allowMultiline?: boolean;
  /** Reject active HTML tags and template delimiters (default true). */
  rejectActiveMarkup?: boolean;
}

const DISALLOWED_SINGLELINE_CTRL = /[\u0000-\u001F\u007F-\u009F]/;
const DISALLOWED_MULTILINE_CTRL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/;
const DISALLOWED_BIDI = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/;
const DISALLOWED_ACTIVE_MARKUP = /<[a-zA-Z/!?][^>]*>?|<!--|(?:\{\{|\}\}|\$\{|<%(?:=|-)?|%>)/;
const FORBIDDEN_PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * Validates untrusted string or structured object content against strict
 * default-deny size, nesting depth, allowed field names, and safe character rules.
 *
 * Complexity: O(N) linear single-pass in serialized bytes/nodes, O(D) stack depth.
 */
export function checkAllowedContent(value: unknown, policy: ContentAllowListPolicy = {}): void {
  const maxBytes = policy.maxBytes ?? 64 * 1024;
  const maxDepth = policy.maxDepth ?? 6;
  const allowMultiline = policy.allowMultiline ?? false;
  const rejectActiveMarkup = policy.rejectActiveMarkup ?? true;
  const allowedFieldSet = policy.allowedFields ? new Set(policy.allowedFields) : null;

  let serializedBytes: number;
  try {
    serializedBytes =
      typeof value === 'string'
        ? Buffer.byteLength(value, 'utf8')
        : Buffer.byteLength(JSON.stringify(value ?? null), 'utf8');
  } catch {
    throw new AllowListViolation(
      'CONTENT_CHARACTER_NOT_ALLOWED',
      'Content cannot be serialized (circular or unsupported value)'
    );
  }
  if (serializedBytes > maxBytes) {
    throw new AllowListViolation(
      'CONTENT_TOO_LARGE',
      `Content size ${serializedBytes} bytes exceeds maximum allowed ${maxBytes} bytes`,
      413
    );
  }

  const ctrlPattern = allowMultiline ? DISALLOWED_MULTILINE_CTRL : DISALLOWED_SINGLELINE_CTRL;

  const inspect = (node: unknown, depth: number): void => {
    if (depth > maxDepth) {
      throw new AllowListViolation(
        'CONTENT_DEPTH_EXCEEDED',
        `Content nesting depth exceeds maximum allowed depth of ${maxDepth}`
      );
    }
    if (typeof node === 'string') {
      if (ctrlPattern.test(node) || DISALLOWED_BIDI.test(node)) {
        throw new AllowListViolation(
          'CONTENT_CHARACTER_NOT_ALLOWED',
          'Content contains disallowed control or bidirectional override characters'
        );
      }
      if (rejectActiveMarkup && DISALLOWED_ACTIVE_MARKUP.test(node)) {
        throw new AllowListViolation(
          'CONTENT_CHARACTER_NOT_ALLOWED',
          'Content contains disallowed HTML markup or template injection delimiters'
        );
      }
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) {
        inspect(item, depth + 1);
      }
      return;
    }
    if (node && typeof node === 'object') {
      for (const key of Object.keys(node as Record<string, unknown>)) {
        if (FORBIDDEN_PROTO_KEYS.has(key)) {
          throw new AllowListViolation(
            'CONTENT_FIELD_NOT_ALLOWED',
            `Forbidden object key "${key}" is not allowed`
          );
        }
        if (allowedFieldSet && !allowedFieldSet.has(key)) {
          throw new AllowListViolation(
            'CONTENT_FIELD_NOT_ALLOWED',
            `Field "${key}" is not on the content allow-list`
          );
        }
        inspect((node as Record<string, unknown>)[key], depth + 1);
      }
    }
  };

  inspect(value, 0);
}

// ── Authorized Policy Registry with Atomic Rollback (#475) ────────────────

export type AllowListPolicyRole = 'OWNER' | 'MAINTAINER' | 'USER' | 'VIEWER';

export interface AllowListPolicyActor {
  actorId: string;
  role: AllowListPolicyRole;
}

export interface StrictAllowListPolicy {
  outboundHosts: readonly string[];
  stellarAccounts: readonly string[];
  stellarAssets?: readonly string[];
  emailDomains: readonly string[];
  contentTypes: readonly string[];
  contentRules?: ContentAllowListPolicy;
}

export interface AllowListPolicyRevision {
  version: number;
  updatedAt: string;
  updatedBy: string;
  policy: StrictAllowListPolicy;
}

const POLICY_ADMIN_ROLES: ReadonlySet<AllowListPolicyRole> = new Set(['OWNER', 'MAINTAINER']);

function validateStrictPolicy(policy: StrictAllowListPolicy): void {
  // Validates host wildcard syntax via CompiledHostAllowList
  new CompiledHostAllowList(policy.outboundHosts);
  new CompiledHostAllowList(policy.emailDomains);

  for (const account of policy.stellarAccounts) {
    if (!StellarSdk.StrKey.isValidEd25519PublicKey(account.trim())) {
      throw new AllowListViolation(
        'ALLOW_LIST_POLICY_INVALID',
        `Invalid Stellar StrKey public key in policy: "${account}"`
      );
    }
  }
  if (policy.stellarAssets) {
    for (const entry of policy.stellarAssets) {
      const trimmed = entry.trim();
      if (trimmed === NATIVE_ASSET_CODE) continue;
      const parts = trimmed.split(':');
      if (
        parts.length !== 2 ||
        !STELLAR_ASSET_CODE_RE.test(parts[0]!) ||
        !StellarSdk.StrKey.isValidEd25519PublicKey(parts[1]!)
      ) {
        throw new AllowListViolation(
          'ALLOW_LIST_POLICY_INVALID',
          `Invalid Stellar asset rule in policy: "${entry}" (expected "XLM" or "CODE:G...")`
        );
      }
    }
  }
  for (const ct of policy.contentTypes) {
    const clean = ct.trim().toLowerCase();
    if (!clean || clean.includes('*') || !clean.includes('/')) {
      throw new AllowListViolation(
        'ALLOW_LIST_POLICY_INVALID',
        `Invalid or wildcard content type in policy: "${ct}"`
      );
    }
  }
}

function freezePolicy(policy: StrictAllowListPolicy): StrictAllowListPolicy {
  return {
    outboundHosts: [...policy.outboundHosts],
    stellarAccounts: [...policy.stellarAccounts],
    ...(policy.stellarAssets ? { stellarAssets: [...policy.stellarAssets] } : {}),
    emailDomains: [...policy.emailDomains],
    contentTypes: [...policy.contentTypes],
    ...(policy.contentRules ? { contentRules: { ...policy.contentRules } } : {}),
  };
}

/**
 * Versioned, authorization-gated policy registry for strict destination and
 * content allow-lists with O(1) atomic rollback to previous revisions.
 */
export class AllowListPolicyRegistry {
  private readonly history: AllowListPolicyRevision[] = [];
  private readonly maxHistory: number;
  private versionCounter = 1;

  constructor(initialPolicy: StrictAllowListPolicy, options: { maxHistory?: number; actorId?: string } = {}) {
    validateStrictPolicy(initialPolicy);
    this.maxHistory = Math.max(2, options.maxHistory ?? 20);
    this.history.push({
      version: 1,
      updatedAt: new Date().toISOString(),
      updatedBy: options.actorId ?? 'system-init',
      policy: freezePolicy(initialPolicy),
    });
  }

  current(): AllowListPolicyRevision {
    return this.history[this.history.length - 1]!;
  }

  updatePolicy(
    nextPolicy: StrictAllowListPolicy,
    actor: AllowListPolicyActor | undefined,
    now: Date = new Date()
  ): AllowListPolicyRevision {
    if (!actor || !actor.actorId || !POLICY_ADMIN_ROLES.has(actor.role)) {
      throw new AllowListViolation(
        'ALLOW_LIST_AUTHORIZATION_DENIED',
        `Role "${actor?.role ?? 'anonymous'}" is not authorized to update allow-list policy`,
        403
      );
    }
    validateStrictPolicy(nextPolicy);

    this.versionCounter += 1;
    const rev: AllowListPolicyRevision = {
      version: this.versionCounter,
      updatedAt: now.toISOString(),
      updatedBy: actor.actorId,
      policy: freezePolicy(nextPolicy),
    };
    this.history.push(rev);
    if (this.history.length > this.maxHistory) {
      this.history.shift();
    }
    return rev;
  }

  /**
   * Atomically roll back to the previous revision (O(1)) or a specific retained
   * version (O(H)), recording a new revision entry for auditability.
   */
  rollbackPolicy(
    actor: AllowListPolicyActor | undefined,
    targetVersion?: number,
    now: Date = new Date()
  ): AllowListPolicyRevision {
    if (!actor || !actor.actorId || !POLICY_ADMIN_ROLES.has(actor.role)) {
      throw new AllowListViolation(
        'ALLOW_LIST_AUTHORIZATION_DENIED',
        `Role "${actor?.role ?? 'anonymous'}" is not authorized to roll back allow-list policy`,
        403
      );
    }
    if (this.history.length < 2) {
      throw new AllowListViolation(
        'ALLOW_LIST_POLICY_INVALID',
        'No prior allow-list policy revision available to roll back to'
      );
    }

    const target =
      targetVersion !== undefined
        ? this.history.find((r) => r.version === targetVersion)
        : this.history[this.history.length - 2];
    if (!target) {
      throw new AllowListViolation(
        'ALLOW_LIST_POLICY_INVALID',
        `Policy revision ${targetVersion} was not found in retained history`
      );
    }

    this.versionCounter += 1;
    const restored: AllowListPolicyRevision = {
      version: this.versionCounter,
      updatedAt: now.toISOString(),
      updatedBy: actor.actorId,
      policy: freezePolicy(target.policy),
    };
    this.history.push(restored);
    if (this.history.length > this.maxHistory) {
      this.history.shift();
    }
    return restored;
  }
}

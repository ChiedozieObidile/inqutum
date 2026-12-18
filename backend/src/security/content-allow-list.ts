/**
 * Strict content allow-lists for MIME types, media types and inbound payloads (#529).
 *
 * Everything here is default-deny: a content type or media value passes only
 * when it matches an explicit allow-list entry. The motivation is the same as
 * the outbound URL allow-list: an attacker who can influence the declared type
 * of a payload (e.g. upload endpoints, webhook receivers, import pipelines)
 * should never be able to cause the backend to interpret arbitrary bytes as a
 * trusted format.
 *
 * Rules enforced per content type:
 *  - Only explicitly listed MIME types are accepted.
 *  - The base MIME type (before `;`) is normalised to lowercase before checking.
 *  - Dangerous MIME types (executable, scripting, HTML, XML-with-DTD) are
 *    blocked even if someone adds them to the allow-list by accident; this
 *    is a defence-in-depth hard-block that cannot be bypassed by configuration.
 *  - `charset` parameters are accepted as-is; unknown parameters are stripped.
 *  - File extension and content MIME must agree when both are known.
 */

export type ContentAllowListCode =
  | 'CONTENT_TYPE_MISSING'
  | 'CONTENT_TYPE_INVALID'
  | 'CONTENT_TYPE_NOT_ALLOWED'
  | 'CONTENT_TYPE_DANGEROUS'
  | 'CONTENT_TYPE_MISMATCH';

export class ContentAllowListViolation extends Error {
  constructor(readonly code: ContentAllowListCode, message: string) {
    super(message);
    this.name = 'ContentAllowListViolation';
  }
}

/**
 * MIME types that are intrinsically dangerous and must never be accepted even
 * if the caller configures an overly broad allow-list.
 *
 * The list covers executable formats, HTML/XML with active scripting potential,
 * and formats that many parsers silently promote to executable contexts.
 */
export const ALWAYS_BLOCKED_MIME_TYPES = new Set([
  'text/html',
  'text/xml',
  'application/xml',
  'application/xhtml+xml',
  'application/x-httpd-php',
  'application/x-php',
  'application/javascript',
  'text/javascript',
  'application/x-javascript',
  'application/x-sh',
  'application/x-shellscript',
  'application/vnd.microsoft.portable-executable',
  'application/x-msdownload',
  'application/x-msdos-program',
  'application/x-dosexec',
  'application/octet-stream', // too broad; require a specific subtype
  'multipart/mixed', // reject multipart; each part must be validated independently
]);

/**
 * Default allow-list for inbound API request bodies.
 * Covers JSON (with and without explicit charset), form submissions, and
 * the NDJSON streaming format used by imports.
 */
export const DEFAULT_API_CONTENT_TYPES: readonly string[] = [
  'application/json',
  'application/x-ndjson',
  'application/x-www-form-urlencoded',
];

/**
 * Default allow-list for file imports (CSV / NDJSON uploads).
 */
export const DEFAULT_IMPORT_CONTENT_TYPES: readonly string[] = [
  'text/csv',
  'text/plain',           // .txt files exported from some spreadsheet tools as "CSV"
  'application/x-ndjson',
  'application/json',
];

/**
 * Default allow-list for webhook delivery responses.
 * Webhooks may respond with JSON or plain-text acknowledgements.
 */
export const DEFAULT_WEBHOOK_RESPONSE_CONTENT_TYPES: readonly string[] = [
  'application/json',
  'text/plain',
];

export interface ContentTypePolicy {
  /** MIME base types that are accepted. Comparisons are case-insensitive. */
  allowed: readonly string[];
}

/** Parses a raw Content-Type header into base type + parameters map. O(n). */
export function parseContentType(raw: string): { base: string; params: Record<string, string> } {
  const [rawBase, ...parts] = raw.split(';');
  const base = (rawBase ?? '').trim().toLowerCase();
  const params: Record<string, string> = {};
  for (const part of parts) {
    const eqIdx = part.indexOf('=');
    if (eqIdx === -1) continue;
    const pKey = part.slice(0, eqIdx).trim().toLowerCase();
    const pVal = part.slice(eqIdx + 1).trim().replace(/^"(.*)"$/, '$1');
    if (pKey) params[pKey] = pVal;
  }
  return { base, params };
}

/**
 * Validates that the given Content-Type value satisfies the policy.
 *
 * Returns the parsed base MIME type on success. Throws `ContentAllowListViolation`
 * on any failure, with a stable error code and a human-readable message that
 * does not echo back the raw caller-supplied value (to avoid header injection
 * in error messages).
 *
 * O(A) in the number of allow-list entries.
 */
export function checkContentType(value: unknown, policy: ContentTypePolicy): string {
  if (value === undefined || value === null || value === '') {
    throw new ContentAllowListViolation('CONTENT_TYPE_MISSING', 'Content-Type header is required');
  }
  if (typeof value !== 'string') {
    throw new ContentAllowListViolation('CONTENT_TYPE_INVALID', 'Content-Type must be a string');
  }
  const { base } = parseContentType(value);
  if (!base || !/^[a-z0-9!#$&\-^_.]+\/[a-z0-9!#$&\-^_.+]+$/.test(base)) {
    throw new ContentAllowListViolation('CONTENT_TYPE_INVALID', 'Content-Type is not a valid MIME type');
  }
  if (ALWAYS_BLOCKED_MIME_TYPES.has(base)) {
    throw new ContentAllowListViolation(
      'CONTENT_TYPE_DANGEROUS',
      `Content-Type is not permitted for security reasons`
    );
  }
  const allowed = policy.allowed.map((t) => t.trim().toLowerCase());
  if (!allowed.includes(base)) {
    throw new ContentAllowListViolation('CONTENT_TYPE_NOT_ALLOWED', `Content-Type is not on the allow-list`);
  }
  return base;
}

/** Maps canonical file extensions to their expected MIME base types. */
export const EXTENSION_TO_MIME: Readonly<Record<string, string>> = {
  '.json': 'application/json',
  '.ndjson': 'application/x-ndjson',
  '.jsonl': 'application/x-ndjson',
  '.csv': 'text/csv',
  '.txt': 'text/plain',
};

/**
 * Checks that the declared Content-Type is consistent with a known file extension.
 * When the extension is not in `EXTENSION_TO_MIME`, the check passes (we do not
 * know what the type should be, so we cannot refuse it here).
 *
 * Throws `ContentAllowListViolation` with code `CONTENT_TYPE_MISMATCH` when
 * the extension and MIME type are both known but disagree.
 *
 * O(1).
 */
export function checkContentTypeMatchesExtension(fileName: string, contentType: string): void {
  const ext = /\.[^./\\]+$/.exec(fileName.toLowerCase())?.[0];
  if (!ext) return;
  const expected = EXTENSION_TO_MIME[ext];
  if (!expected) return;
  const { base } = parseContentType(contentType);
  // text/plain is accepted as a declared type for .csv even when the canonical
  // is text/csv, because spreadsheet apps routinely declare it that way.
  const acceptable = ext === '.csv' ? [expected, 'text/plain'] : [expected];
  if (!acceptable.includes(base)) {
    throw new ContentAllowListViolation(
      'CONTENT_TYPE_MISMATCH',
      `File extension and Content-Type disagree`
    );
  }
}

/**
 * Validates JSON body size and structure before parsing.
 *
 * Returns the byte length when the body passes validation; throws when
 * the body exceeds the limit or the declared type is not JSON.
 *
 * This is a lightweight defence-in-depth check; the main JSON parsing
 * happens downstream in `express.json()`.
 */
export function checkJsonPayloadPreamble(
  contentType: string | undefined,
  contentLength: number | undefined,
  maxBytes: number
): void {
  if (!contentType) {
    throw new ContentAllowListViolation('CONTENT_TYPE_MISSING', 'Content-Type is required for this endpoint');
  }
  const { base } = parseContentType(contentType);
  if (base !== 'application/json') {
    throw new ContentAllowListViolation('CONTENT_TYPE_NOT_ALLOWED', 'This endpoint requires application/json');
  }
  if (contentLength !== undefined && contentLength > maxBytes) {
    throw new ContentAllowListViolation(
      'CONTENT_TYPE_INVALID',
      `Request body exceeds the maximum allowed size`
    );
  }
}

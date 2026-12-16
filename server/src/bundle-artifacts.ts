/**
 * Private immutable multi-file Artifact Bundles stored encrypted in each author's own TinyCloud space under
 * `bundles/<root_sha256>` (manifests) and `bundles/blob-<file_sha256>` (content-addressed file blobs),
 * fetched strictly on demand (never loaded into Router's feed index).
 *
 * Security & privacy invariants:
 * - Content-addressed by SHA-256 at both the file level and the bundle root level (`root_sha256` commits to
 *   `entry` and every `{ path, sha256, size, content_type }`), verified on every read.
 * - Strict relative path validation rejecting `..`, backslashes, NUL/control bytes, leading/trailing slashes,
 *   dotfiles, and reserved `manifest.json`.
 * - Explicit MIME allowlist covering interactive HTML/CSS/JS/JSON/media dashboards plus PDFs and text formats.
 * - Encrypted at rest in the author's TinyCloud space with `recordCodec` (AES-256-GCM + Router MAC + owner
 *   recovery), using the same revocable grant the author already gave Router.
 * - Private audiences only (`#group` for invite-only groups the author belongs to, or `@handle`; omitted/empty
 *   defaults to private to the author alone). Live membership enforcement on every read via `canViewArtifact`.
 * - Served HTML/SVG carry a strict `sandbox` CSP (without `allow-same-origin`) so untrusted bundle scripts run
 *   in an opaque origin and cannot access Router's `localStorage` key, cookies, or API endpoints.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Storage } from './storage.js';
import type { AuthorBinding } from './author-store.js';
import type { GroupStore } from './group-store.js';
import type { recordCodec } from './author-records.js';
import type { Room } from './room.js';
import { oneLine } from './skill-notes.js';
import {
  ArtifactError,
  normalizeArtifactAudience,
  validateArtifactGroupDestinations,
  canViewArtifact,
  sha256Text,
  sha256Bytes,
} from './note-artifacts.js';

export type BundleMimeType =
  | 'text/html'
  | 'text/css'
  | 'application/javascript'
  | 'application/json'
  | 'video/mp4'
  | 'audio/mpeg'
  | 'image/png'
  | 'image/jpeg'
  | 'image/svg+xml'
  | 'application/pdf'
  | 'text/plain'
  | 'text/csv'
  | 'text/markdown';

export const BUNDLE_MIME_TYPES: BundleMimeType[] = [
  'text/html',
  'text/css',
  'application/javascript',
  'application/json',
  'video/mp4',
  'audio/mpeg',
  'image/png',
  'image/jpeg',
  'image/svg+xml',
  'application/pdf',
  'text/plain',
  'text/csv',
  'text/markdown',
];

const TEXT_BUNDLE_MIME_TYPES = new Set<BundleMimeType>([
  'text/html',
  'text/css',
  'application/javascript',
  'application/json',
  'image/svg+xml',
  'text/plain',
  'text/csv',
  'text/markdown',
]);

const MIME_ALIASES: Record<string, BundleMimeType> = {
  'text/html': 'text/html',
  'text/css': 'text/css',
  'application/javascript': 'application/javascript',
  'text/javascript': 'application/javascript',
  'application/x-javascript': 'application/javascript',
  'application/json': 'application/json',
  'text/json': 'application/json',
  'video/mp4': 'video/mp4',
  'audio/mpeg': 'audio/mpeg',
  'audio/mp3': 'audio/mpeg',
  'image/png': 'image/png',
  'image/jpeg': 'image/jpeg',
  'image/jpg': 'image/jpeg',
  'image/svg+xml': 'image/svg+xml',
  'application/pdf': 'application/pdf',
  'text/plain': 'text/plain',
  'text/csv': 'text/csv',
  'text/markdown': 'text/markdown',
  'text/x-markdown': 'text/markdown',
};

const EXT_TO_MIME: Record<string, BundleMimeType> = {
  '.html': 'text/html',
  '.htm': 'text/html',
  '.css': 'text/css',
  '.js': 'application/javascript',
  '.mjs': 'application/javascript',
  '.json': 'application/json',
  '.mp4': 'video/mp4',
  '.mp3': 'audio/mpeg',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.csv': 'text/csv',
  '.md': 'text/markdown',
  '.markdown': 'text/markdown',
};

export const MAX_BUNDLE_FILE_BYTES = 10 * 1024 * 1024; // 10 MiB per file (fits under Phala 13 MiB ingress limit)
export const MAX_BUNDLE_TOTAL_BYTES = 50 * 1024 * 1024; // 50 MiB total per bundle
export const MAX_BUNDLE_INLINE_REQUEST_BYTES = 12 * 1024 * 1024; // 12 MiB for single-POST JSON bundle upload
export const MAX_BUNDLE_FILES = 200;
export const MAX_BUNDLE_PATH_LENGTH = 240;
export const MAX_BUNDLE_TITLE = 200;

/** Strict sandbox CSP for served HTML/SVG bundle pages: isolates origin (no allow-same-origin),
 * preventing scripts from reading Router localStorage keys, cookies, or calling Router APIs. */
export const BUNDLE_HTML_CSP = [
  'sandbox allow-scripts allow-forms allow-downloads',
  "default-src 'self' data: blob:",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "media-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "frame-ancestors 'self'",
].join('; ');

export const BUNDLE_ASSET_CSP = "sandbox; default-src 'none'";

const HANDLE = /^[a-z][a-z0-9_]{2,14}$/;
const SHA256 = /^[a-f0-9]{64}$/;
const PDF_MAGIC = Buffer.from('%PDF-', 'latin1');
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_MAGIC = Buffer.from([0xff, 0xd8, 0xff]);
// Each path segment: starts with ASCII alphanumeric or underscore (no dotfiles), only safe filename chars.
const SAFE_SEGMENT = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,119}$/;

export interface BundleFileEntry {
  path: string;
  sha256: string;
  size: number;
  content_type: BundleMimeType;
}

export interface BundleManifest {
  root_sha256: string;
  title: string;
  entry: string;
  files: BundleFileEntry[];
  to: string[];
}

export interface StoredBundleManifestRecord {
  id: string;
  recordType: 'manifest';
  root_sha256: string;
  handle: string;
  pseudonym: string;
  title: string;
  entry: string;
  files: BundleFileEntry[];
  totalBytes: number;
  to: string[];
  /** Canonical JSON string of the manifest (satisfies author-records string content invariant). */
  content: string;
  timestamp: number;
  updatedAt?: number;
}

export interface StoredBundleBlobRecord {
  id: string;
  recordType: 'blob';
  sha256: string;
  handle: string;
  pseudonym: string;
  contentType: BundleMimeType;
  encoding: 'utf8' | 'base64';
  content: string;
  size: number;
  timestamp: number;
}

export type BundleStoredRecord = StoredBundleManifestRecord | StoredBundleBlobRecord;

export interface BundleFileInput {
  path: unknown;
  content_type?: unknown;
  contentType?: unknown;
  content?: unknown;
  content_base64?: unknown;
  contentBase64?: unknown;
  bytes?: unknown;
  sha256?: unknown;
  size?: unknown;
}

export function isTextBundleMimeType(mime: BundleMimeType): boolean {
  return TEXT_BUNDLE_MIME_TYPES.has(mime);
}

export function bundleUrl(handle: string, rootSha256: string): string {
  return `router://bundle/${handle.toLowerCase()}/${rootSha256.toLowerCase()}/`;
}

export function bundleBlobRecordId(sha256: string): string {
  return `blob-${sha256.toLowerCase()}`;
}

export function mimeTypeForPath(filePath: string): BundleMimeType | null {
  const lower = filePath.toLowerCase();
  const dot = lower.lastIndexOf('.');
  if (dot < 0) return null;
  return EXT_TO_MIME[lower.slice(dot)] ?? null;
}

export function normalizeBundleMimeType(input: unknown, fallbackPath?: string): BundleMimeType {
  if (input === undefined || input === null || input === '') {
    if (fallbackPath) {
      const inferred = mimeTypeForPath(fallbackPath);
      if (inferred) return inferred;
    }
    throw new ArtifactError(`Unsupported or missing content_type. Allowed types: ${BUNDLE_MIME_TYPES.join(', ')}.`);
  }
  if (typeof input !== 'string') {
    throw new ArtifactError(`content_type must be one of: ${BUNDLE_MIME_TYPES.join(', ')}.`);
  }
  const base = input.trim().toLowerCase().split(';')[0].trim();
  const mapped = MIME_ALIASES[base];
  if (!mapped) {
    throw new ArtifactError(`Unsupported content_type "${input}". Allowed types: ${BUNDLE_MIME_TYPES.join(', ')}.`);
  }
  return mapped;
}

/**
 * Validates and normalizes a relative path inside a bundle.
 * Rejects path traversal (`..`, `.`), backslashes, leading/trailing slashes, dotfiles, NUL/control chars,
 * percent-encoded characters, and the reserved root `manifest.json` path.
 */
export function normalizeBundleFilePath(raw: unknown, { allowManifest = false }: { allowManifest?: boolean } = {}): string {
  if (typeof raw !== 'string') {
    throw new ArtifactError('Each bundle file must have a string path.');
  }
  if (raw.length === 0 || raw.length > MAX_BUNDLE_PATH_LENGTH) {
    throw new ArtifactError(`Bundle file path must be 1..${MAX_BUNDLE_PATH_LENGTH} characters.`);
  }
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f\\?#$%:]/.test(raw)) {
    throw new ArtifactError(`Invalid characters in bundle file path: "${raw}".`);
  }
  if (raw.startsWith('/') || raw.endsWith('/')) {
    throw new ArtifactError(`Bundle file path must be relative without leading or trailing slash: "${raw}".`);
  }
  const segments = raw.split('/');
  if (segments.length > 16) {
    throw new ArtifactError('Bundle file path nesting is too deep (max 16 levels).');
  }
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..' || !SAFE_SEGMENT.test(seg)) {
      throw new ArtifactError(`Invalid bundle file path segment in "${raw}".`);
    }
  }
  const normalized = segments.join('/');
  if (!allowManifest && normalized.toLowerCase() === 'manifest.json') {
    throw new ArtifactError('"manifest.json" is reserved for the bundle manifest.');
  }
  return normalized;
}

/**
 * Checks a raw HTTP request URL path (before `new URL()` collapses `..`) for traversal attempts.
 * Returns true if the raw path contains any traversal or unsafe encoding patterns.
 */
export function hasRawPathTraversal(rawPathname: string): boolean {
  // Check encoded traversal / slash / backslash / NUL before any decoding.
  if (/(?:%2e|%2f|%5c|%00|\\|\u0000)/i.test(rawPathname)) return true;
  const segments = rawPathname.split('/');
  return segments.some(seg => seg === '..' || seg === '.');
}

/** Validates file bytes against basic magic-byte / encoding invariants for the given MIME type. */
export function validateBundleFileBytes(bytes: Buffer, contentType: BundleMimeType, label = 'File'): void {
  if (bytes.length === 0) {
    throw new ArtifactError(`${label} is empty.`);
  }
  if (bytes.length > MAX_BUNDLE_FILE_BYTES) {
    throw new ArtifactError(
      `${label} exceeds the ${MAX_BUNDLE_FILE_BYTES / (1024 * 1024)} MB per-file limit (${bytes.length} bytes).`,
      413,
    );
  }
  if (isTextBundleMimeType(contentType)) {
    if (bytes.includes(0)) {
      throw new ArtifactError(`${label} (${contentType}) must be UTF-8 text without NUL bytes.`);
    }
    return;
  }
  if (contentType === 'application/pdf' && !bytes.subarray(0, PDF_MAGIC.length).equals(PDF_MAGIC)) {
    throw new ArtifactError(`${label} is not a valid PDF (must start with "%PDF-").`);
  }
  if (contentType === 'image/png' && !bytes.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC)) {
    throw new ArtifactError(`${label} is not a valid PNG.`);
  }
  if (contentType === 'image/jpeg' && !bytes.subarray(0, JPEG_MAGIC.length).equals(JPEG_MAGIC)) {
    throw new ArtifactError(`${label} is not a valid JPEG.`);
  }
}

/** Deterministic SHA-256 over the sorted file table + entry path. Independent of mutable `title` / `to`. */
export function computeBundleRootSha256(entry: string, files: BundleFileEntry[]): string {
  const sorted = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const canonicalTree = JSON.stringify({
    version: 1,
    entry,
    files: sorted.map(f => ({
      path: f.path,
      sha256: f.sha256.toLowerCase(),
      size: f.size,
      content_type: f.content_type,
    })),
  });
  return sha256Text(canonicalTree);
}

export function publicBundleManifest(record: StoredBundleManifestRecord): BundleManifest {
  return {
    root_sha256: record.root_sha256,
    title: record.title,
    entry: record.entry,
    files: record.files.map(f => ({
      path: f.path,
      sha256: f.sha256,
      size: f.size,
      content_type: f.content_type,
    })),
    to: [...record.to],
  };
}

/** Parses `router://bundle/<handle>/<sha256>/` (with or without trailing slash), `/api/bundles/...`, or explicit handle + sha256. */
export function parseBundleRef(input: { url?: unknown; handle?: unknown; sha256?: unknown }): { handle: string; rootSha256: string } {
  if (typeof input.url === 'string' && input.url.trim()) {
    const raw = input.url.trim();
    const m = /^(?:router:\/\/bundle\/|\/(?:api\/)?bundles\/)([a-z][a-z0-9_]{2,14})\/([a-f0-9]{64})\/?$/i.exec(raw);
    if (!m) {
      throw new ArtifactError('Bundle reference must be "router://bundle/<handle>/<root_sha256>/".');
    }
    return { handle: m[1].toLowerCase(), rootSha256: m[2].toLowerCase() };
  }
  const handle = typeof input.handle === 'string' ? input.handle.trim().replace(/^@/, '').toLowerCase() : '';
  const rootSha256 = typeof input.sha256 === 'string' ? input.sha256.trim().toLowerCase() : '';
  if (!HANDLE.test(handle)) throw new ArtifactError('Valid author handle is required.');
  if (!SHA256.test(rootSha256)) throw new ArtifactError('sha256 must be a 64-character lowercase hex SHA-256.');
  return { handle, rootSha256 };
}

/**
 * RFC 9110 single byte-range parser for HTTP `Range: bytes=...`.
 * Returns:
 * - `{ kind: 'none' }` when no Range header or non-bytes / multi-range (serve full 200)
 * - `{ kind: 'range', start, end }` (inclusive bounds) for a satisfiable single range (serve 206)
 * - `{ kind: 'unsatisfiable' }` when the requested byte range cannot be satisfied (serve 416)
 */
export function parseHttpByteRange(
  rangeHeader: string | undefined,
  totalLength: number,
): { kind: 'none' } | { kind: 'range'; start: number; end: number } | { kind: 'unsatisfiable' } {
  if (!rangeHeader || typeof rangeHeader !== 'string') return { kind: 'none' };
  const trimmed = rangeHeader.trim();
  if (!trimmed.toLowerCase().startsWith('bytes=')) return { kind: 'none' };
  const spec = trimmed.slice(6).trim();
  if (!spec) return { kind: 'unsatisfiable' };
  // Multi-range requests fall back to full 200 per RFC 9110 §14.2 (browsers only use single ranges for media).
  if (spec.includes(',')) return { kind: 'none' };
  if (totalLength <= 0) return { kind: 'unsatisfiable' };

  const match = /^(\d*)-(\d*)$/.exec(spec);
  if (!match) return { kind: 'unsatisfiable' };
  const [, startStr, endStr] = match;
  if (!startStr && !endStr) return { kind: 'unsatisfiable' };

  if (!startStr) {
    // Suffix byte range: bytes=-<suffix>
    const suffix = Number(endStr);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return { kind: 'unsatisfiable' };
    const start = Math.max(0, totalLength - suffix);
    return { kind: 'range', start, end: totalLength - 1 };
  }

  const start = Number(startStr);
  if (!Number.isSafeInteger(start) || start < 0 || start >= totalLength) {
    return { kind: 'unsatisfiable' };
  }
  if (!endStr) {
    return { kind: 'range', start, end: totalLength - 1 };
  }
  const requestedEnd = Number(endStr);
  if (!Number.isSafeInteger(requestedEnd) || requestedEnd < start) {
    return { kind: 'unsatisfiable' };
  }
  return { kind: 'range', start, end: Math.min(requestedEnd, totalLength - 1) };
}

/** Decodes strict base64 string to Buffer; throws ArtifactError if malformed. */
function decodeStrictBase64(raw: string, label: string): Buffer {
  const cleaned = raw.replace(/\s+/g, '');
  if (cleaned.length === 0 || cleaned.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned)) {
    throw new ArtifactError(`${label} has invalid base64 content.`);
  }
  return Buffer.from(cleaned, 'base64');
}

export function buildBundleBlobRecord(
  bytes: Buffer,
  contentType: BundleMimeType,
  author: { handle: string; pseudonym: string },
  now = Date.now(),
): StoredBundleBlobRecord {
  if (!HANDLE.test(author.handle)) throw new ArtifactError('A valid handle is required to store a bundle.');
  validateBundleFileBytes(bytes, contentType);
  const sha256 = sha256Bytes(bytes);
  const isText = isTextBundleMimeType(contentType);
  return {
    id: bundleBlobRecordId(sha256),
    recordType: 'blob',
    sha256,
    handle: author.handle.toLowerCase(),
    pseudonym: author.pseudonym,
    contentType,
    encoding: isText ? 'utf8' : 'base64',
    content: isText ? bytes.toString('utf8') : bytes.toString('base64'),
    size: bytes.length,
    timestamp: now,
  };
}

export function verifyBundleBlobRecord(
  raw: unknown,
  expectedHandle: string,
  expectedSha256: string,
): { record: StoredBundleBlobRecord; bytes: Buffer } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ArtifactError('Stored bundle blob is malformed.', 500);
  }
  const r = raw as Record<string, unknown>;
  const handle = typeof r.handle === 'string' ? r.handle.toLowerCase() : '';
  const sha = typeof r.sha256 === 'string' ? r.sha256.toLowerCase() : '';
  const expectedId = bundleBlobRecordId(expectedSha256);
  if (r.recordType !== 'blob' || handle !== expectedHandle.toLowerCase() || r.id !== expectedId || sha !== expectedSha256.toLowerCase()) {
    throw new ArtifactError('Bundle blob identity or digest mismatch.', 500);
  }
  const contentType = normalizeBundleMimeType(r.contentType);
  if (typeof r.content !== 'string' || r.content.length === 0) {
    throw new ArtifactError('Stored bundle blob content is invalid.', 500);
  }
  const encoding = r.encoding === 'utf8' ? 'utf8' : r.encoding === 'base64' ? 'base64' : null;
  if (!encoding) throw new ArtifactError('Stored bundle blob encoding is invalid.', 500);
  const bytes = encoding === 'utf8' ? Buffer.from(r.content, 'utf8') : decodeStrictBase64(r.content, 'Stored bundle blob');
  if (sha256Bytes(bytes) !== expectedSha256.toLowerCase()) {
    throw new ArtifactError('Bundle blob SHA-256 integrity check failed.', 500);
  }
  if (bytes.length > MAX_BUNDLE_FILE_BYTES) {
    throw new ArtifactError('Stored bundle blob exceeds maximum allowed size.', 500);
  }
  const record: StoredBundleBlobRecord = {
    id: expectedId,
    recordType: 'blob',
    sha256: sha,
    handle,
    pseudonym: typeof r.pseudonym === 'string' ? r.pseudonym : '',
    contentType,
    encoding,
    content: r.content,
    size: bytes.length,
    timestamp: typeof r.timestamp === 'number' && Number.isFinite(r.timestamp) ? r.timestamp : 0,
  };
  return { record, bytes };
}

export function verifyBundleManifestRecord(
  raw: unknown,
  expectedHandle: string,
  expectedRootSha256: string,
): StoredBundleManifestRecord {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ArtifactError('Stored bundle manifest is malformed.', 500);
  }
  const r = raw as Record<string, unknown>;
  const handle = typeof r.handle === 'string' ? r.handle.toLowerCase() : '';
  const rootSha = typeof r.root_sha256 === 'string' ? r.root_sha256.toLowerCase() : '';
  const id = typeof r.id === 'string' ? r.id.toLowerCase() : '';
  if (
    r.recordType !== 'manifest'
    || handle !== expectedHandle.toLowerCase()
    || id !== expectedRootSha256.toLowerCase()
    || rootSha !== expectedRootSha256.toLowerCase()
  ) {
    throw new ArtifactError('Bundle manifest identity or digest mismatch.', 500);
  }
  if (!Array.isArray(r.files) || r.files.length === 0 || r.files.length > MAX_BUNDLE_FILES) {
    throw new ArtifactError('Stored bundle manifest has invalid file list.', 500);
  }
  const files: BundleFileEntry[] = [];
  const seen = new Set<string>();
  let totalBytes = 0;
  for (const item of r.files) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new ArtifactError('Stored bundle manifest file entry is malformed.', 500);
    }
    const f = item as Record<string, unknown>;
    const filePath = normalizeBundleFilePath(f.path);
    const key = filePath.toLowerCase();
    if (seen.has(key)) throw new ArtifactError('Stored bundle manifest has duplicate file paths.', 500);
    seen.add(key);
    const fileSha = typeof f.sha256 === 'string' ? f.sha256.trim().toLowerCase() : '';
    if (!SHA256.test(fileSha)) throw new ArtifactError('Stored bundle manifest file sha256 is invalid.', 500);
    const size = typeof f.size === 'number' && Number.isSafeInteger(f.size) && f.size > 0 && f.size <= MAX_BUNDLE_FILE_BYTES ? f.size : 0;
    if (!size) throw new ArtifactError('Stored bundle manifest file size is invalid.', 500);
    const contentType = normalizeBundleMimeType(f.content_type);
    totalBytes += size;
    files.push({ path: filePath, sha256: fileSha, size, content_type: contentType });
  }
  if (totalBytes > MAX_BUNDLE_TOTAL_BYTES) {
    throw new ArtifactError('Stored bundle exceeds maximum total size.', 500);
  }
  const entry = normalizeBundleFilePath(r.entry);
  if (!files.some(f => f.path === entry)) {
    throw new ArtifactError('Stored bundle entry file is missing from files[].', 500);
  }
  const recomputed = computeBundleRootSha256(entry, files);
  if (recomputed !== expectedRootSha256.toLowerCase()) {
    throw new ArtifactError('Bundle root_sha256 integrity check failed.', 500);
  }
  if (!Array.isArray(r.to) || r.to.length === 0) {
    throw new ArtifactError('Stored bundle has no private audience.', 500);
  }
  const to = normalizeArtifactAudience(r.to, handle);
  const title = oneLine(r.title, MAX_BUNDLE_TITLE) || 'Untitled bundle';
  const sortedFiles = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const record: StoredBundleManifestRecord = {
    id: rootSha,
    recordType: 'manifest',
    root_sha256: rootSha,
    handle,
    pseudonym: typeof r.pseudonym === 'string' ? r.pseudonym : '',
    title,
    entry,
    files: sortedFiles,
    totalBytes,
    to,
    content: JSON.stringify({ root_sha256: rootSha, title, entry, files: sortedFiles, to }),
    timestamp: typeof r.timestamp === 'number' && Number.isFinite(r.timestamp) ? r.timestamp : 0,
    ...(typeof r.updatedAt === 'number' && Number.isFinite(r.updatedAt) ? { updatedAt: r.updatedAt } : {}),
  };
  return record;
}

/**
 * Short-lived HMAC-signed viewer token scoped strictly to one `(viewerHandle, bundleHandle, rootSha256)`.
 * Never carries a Router key, never authorizes writes or other bundles, and live membership is still re-checked
 * on every GET request. Enables sandboxed browser HTML pages to load `<video>`, `<script>`, and linked pages.
 */
export function createBundleViewToken(
  secret: Uint8Array,
  payload: { viewerHandle: string; bundleHandle: string; rootSha256: string },
  ttlMs = 15 * 60 * 1000,
  now = Date.now(),
): string {
  const body = Buffer.from(JSON.stringify({
    v: 1,
    vh: payload.viewerHandle.toLowerCase(),
    bh: payload.bundleHandle.toLowerCase(),
    r: payload.rootSha256.toLowerCase(),
    exp: now + ttlMs,
  })).toString('base64url');
  const sig = createHmac('sha256', secret).update(`bundle-view-v1\0${body}`).digest('base64url');
  return `${body}.${sig}`;
}

export function verifyBundleViewToken(
  secret: Uint8Array,
  token: string,
  expected: { bundleHandle: string; rootSha256: string },
  now = Date.now(),
): { viewerHandle: string } | null {
  if (typeof token !== 'string') return null;
  const dot = token.indexOf('.');
  if (dot <= 0 || dot !== token.lastIndexOf('.')) return null;
  const body = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  if (!/^[A-Za-z0-9_-]+$/.test(body) || !/^[A-Za-z0-9_-]+$/.test(sig)) return null;
  const expectedSig = createHmac('sha256', secret).update(`bundle-view-v1\0${body}`).digest('base64url');
  const a = Buffer.from(sig, 'utf8');
  const b = Buffer.from(expectedSig, 'utf8');
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as Record<string, unknown>;
    if (parsed.v !== 1) return null;
    if (typeof parsed.vh !== 'string' || !HANDLE.test(parsed.vh)) return null;
    if (typeof parsed.bh !== 'string' || parsed.bh !== expected.bundleHandle.toLowerCase()) return null;
    if (typeof parsed.r !== 'string' || parsed.r !== expected.rootSha256.toLowerCase()) return null;
    if (typeof parsed.exp !== 'number' || !Number.isFinite(parsed.exp) || parsed.exp <= now) return null;
    return { viewerHandle: parsed.vh };
  } catch {
    return null;
  }
}

export interface BundleServiceOptions {
  storage: Storage;
  authorStoreFor?: (binding: AuthorBinding) => Promise<GroupStore>;
  authorCodec?: ReturnType<typeof recordCodec> | null;
  requireAuthorTinyCloud?: boolean;
}

export interface BundleService {
  putBlob(
    author: { handle: string; pseudonym: string },
    input: { bytes: Buffer; contentType: unknown },
  ): Promise<{ sha256: string; size: number; content_type: BundleMimeType; created: boolean }>;

  putBundle(
    author: { handle: string; pseudonym: string },
    input: { title?: unknown; entry?: unknown; to?: unknown; files?: unknown },
  ): Promise<{ manifest: StoredBundleManifestRecord; url: string; created: boolean }>;

  setAccess(
    author: { handle: string; pseudonym: string },
    rootSha256: string,
    input: { to?: unknown; title?: unknown },
  ): Promise<{ manifest: StoredBundleManifestRecord; url: string }>;

  getManifest(
    ref: { handle: string; rootSha256: string },
    viewer: { handle?: string; email?: string; pseudonym?: string; room?: Room | null },
  ): Promise<StoredBundleManifestRecord | null>;

  getFileBytes(
    manifest: StoredBundleManifestRecord,
    filePath: string,
  ): Promise<{ file: BundleFileEntry; bytes: Buffer } | null>;

  remove(author: { handle: string }, rootSha256: string): Promise<boolean>;
}

/**
 * Lazy encrypted multi-file bundle storage backed by each author's TinyCloud space (`bundles/<root_sha256>`
 * and `bundles/blob-<sha256>`), with an in-memory fallback when TinyCloud author storage is disabled.
 */
export function createBundleService(opts: BundleServiceOptions): BundleService {
  const memoryManifests = new Map<string, StoredBundleManifestRecord>();
  const memoryBlobs = new Map<string, StoredBundleBlobRecord>();
  const useTinyCloud = !!(opts.authorStoreFor && opts.authorCodec);

  async function resolveAuthorBackend(handle: string): Promise<
    | { mode: 'tinycloud'; binding: AuthorBinding; store: GroupStore }
    | { mode: 'memory' }
  > {
    if (!useTinyCloud) {
      if (opts.requireAuthorTinyCloud) {
        throw new ArtifactError('Author storage keys are unavailable on this server.', 503);
      }
      return { mode: 'memory' };
    }
    const user = await opts.storage.getUser(handle);
    if (!user?.tinycloud) {
      if (opts.requireAuthorTinyCloud) {
        throw new ArtifactError('Link your encrypted TinyCloud storage first to store private artifact bundles.', 409);
      }
      return { mode: 'memory' };
    }
    if (user.tinycloud.minRecordVersion !== 2) {
      throw new ArtifactError('Re-link TinyCloud with your owner key to enable encrypted bundle writes.', 409);
    }
    const store = await opts.authorStoreFor!(user.tinycloud);
    return { mode: 'tinycloud', binding: user.tinycloud, store };
  }

  async function readManifestRaw(handle: string, rootSha256: string): Promise<StoredBundleManifestRecord | null> {
    const h = handle.toLowerCase();
    const sha = rootSha256.toLowerCase();
    const key = `${h}/${sha}`;
    if (!useTinyCloud) {
      const mem = memoryManifests.get(key);
      return mem ? verifyBundleManifestRecord(mem, h, sha) : null;
    }
    const user = await opts.storage.getUser(h);
    if (!user?.tinycloud) {
      if (opts.requireAuthorTinyCloud) return null;
      const mem = memoryManifests.get(key);
      return mem ? verifyBundleManifestRecord(mem, h, sha) : null;
    }
    const store = await opts.authorStoreFor!(user.tinycloud);
    const raw = await store.get(`bundles/${sha}`);
    if (raw === null) return null;
    const decoded = opts.authorCodec!.decode(raw, user.tinycloud, 'bundles', sha, user.tinycloud.minRecordVersion || 1);
    return verifyBundleManifestRecord(decoded, h, sha);
  }

  async function writeManifestRaw(handle: string, manifest: StoredBundleManifestRecord): Promise<void> {
    const backend = await resolveAuthorBackend(handle);
    if (backend.mode === 'memory') {
      memoryManifests.set(`${handle.toLowerCase()}/${manifest.root_sha256}`, manifest);
      return;
    }
    const wire = opts.authorCodec!.encode(backend.binding, 'bundles', manifest);
    await backend.store.put(`bundles/${manifest.root_sha256}`, wire);
  }

  async function readBlobRaw(handle: string, fileSha256: string): Promise<{ record: StoredBundleBlobRecord; bytes: Buffer } | null> {
    const h = handle.toLowerCase();
    const sha = fileSha256.toLowerCase();
    const key = `${h}/${sha}`;
    if (!useTinyCloud) {
      const mem = memoryBlobs.get(key);
      return mem ? verifyBundleBlobRecord(mem, h, sha) : null;
    }
    const user = await opts.storage.getUser(h);
    if (!user?.tinycloud) {
      if (opts.requireAuthorTinyCloud) return null;
      const mem = memoryBlobs.get(key);
      return mem ? verifyBundleBlobRecord(mem, h, sha) : null;
    }
    const store = await opts.authorStoreFor!(user.tinycloud);
    const recordId = bundleBlobRecordId(sha);
    const raw = await store.get(`bundles/${recordId}`);
    if (raw === null) return null;
    const decoded = opts.authorCodec!.decode(raw, user.tinycloud, 'bundles', recordId, user.tinycloud.minRecordVersion || 1);
    return verifyBundleBlobRecord(decoded, h, sha);
  }

  async function writeBlobRaw(handle: string, blob: StoredBundleBlobRecord): Promise<void> {
    const backend = await resolveAuthorBackend(handle);
    if (backend.mode === 'memory') {
      memoryBlobs.set(`${handle.toLowerCase()}/${blob.sha256}`, blob);
      return;
    }
    const wire = opts.authorCodec!.encode(backend.binding, 'bundles', blob);
    await backend.store.put(`bundles/${blob.id}`, wire);
  }

  return {
    async putBlob(author, input) {
      const contentType = normalizeBundleMimeType(input.contentType);
      const record = buildBundleBlobRecord(input.bytes, contentType, author);
      const existing = await readBlobRaw(author.handle, record.sha256).catch(() => null);
      if (existing) {
        return { sha256: record.sha256, size: record.size, content_type: contentType, created: false };
      }
      await writeBlobRaw(author.handle, record);
      return { sha256: record.sha256, size: record.size, content_type: contentType, created: true };
    },

    async putBundle(author, input) {
      if (!HANDLE.test(author.handle)) throw new ArtifactError('A valid handle is required to store a bundle.');
      const title = oneLine(input.title, MAX_BUNDLE_TITLE);
      if (!title) {
        throw new ArtifactError('title is required: a short one-line title for the bundle.');
      }
      if (!Array.isArray(input.files) || input.files.length === 0) {
        throw new ArtifactError('files must be a non-empty array of bundle files.');
      }
      if (input.files.length > MAX_BUNDLE_FILES) {
        throw new ArtifactError(`A bundle may contain at most ${MAX_BUNDLE_FILES} files.`);
      }

      const to = normalizeArtifactAudience(input.to, author.handle);
      await validateArtifactGroupDestinations(to, author.handle.toLowerCase(), opts.storage);

      const seenPaths = new Set<string>();
      const entries: BundleFileEntry[] = [];
      const blobsToWrite: StoredBundleBlobRecord[] = [];
      let totalBytes = 0;
      const now = Date.now();

      for (const rawFile of input.files) {
        if (!rawFile || typeof rawFile !== 'object' || Array.isArray(rawFile)) {
          throw new ArtifactError('Each entry in files must be an object with path and content/content_base64 or sha256.');
        }
        const f = rawFile as BundleFileInput;
        const filePath = normalizeBundleFilePath(f.path);
        const pathKey = filePath.toLowerCase();
        if (seenPaths.has(pathKey)) {
          throw new ArtifactError(`Duplicate bundle file path: "${filePath}".`);
        }
        seenPaths.add(pathKey);

        const contentType = normalizeBundleMimeType(f.content_type ?? f.contentType, filePath);

        const hasInlineText = typeof f.content === 'string';
        const hasInlineB64 = typeof (f.content_base64 ?? f.contentBase64) === 'string';
        const hasInlineBytes = f.bytes instanceof Uint8Array;
        const hasBlobRef = typeof f.sha256 === 'string' && f.sha256.trim().length > 0 && !hasInlineText && !hasInlineB64 && !hasInlineBytes;

        if (hasBlobRef) {
          const refSha = (f.sha256 as string).trim().toLowerCase();
          if (!SHA256.test(refSha)) {
            throw new ArtifactError(`Invalid sha256 for "${filePath}".`);
          }
          const existingBlob = await readBlobRaw(author.handle, refSha).catch(() => null);
          if (!existingBlob) {
            throw new ArtifactError(`Referenced blob ${refSha} for "${filePath}" was not found. Upload it first via POST /api/bundles/blobs.`, 400);
          }
          validateBundleFileBytes(existingBlob.bytes, contentType, `"${filePath}"`);
          if (f.size !== undefined && f.size !== existingBlob.bytes.length) {
            throw new ArtifactError(`Size mismatch for "${filePath}": expected ${existingBlob.bytes.length} bytes.`);
          }
          totalBytes += existingBlob.bytes.length;
          entries.push({ path: filePath, sha256: refSha, size: existingBlob.bytes.length, content_type: contentType });
        } else {
          let bytes: Buffer;
          if (hasInlineBytes) {
            const raw = f.bytes as Uint8Array;
            bytes = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
          } else if (hasInlineB64) {
            bytes = decodeStrictBase64((f.content_base64 ?? f.contentBase64) as string, `"${filePath}"`);
          } else if (hasInlineText) {
            if (!isTextBundleMimeType(contentType)) {
              throw new ArtifactError(`Binary file "${filePath}" (${contentType}) must be sent as content_base64 or uploaded via POST /api/bundles/blobs.`);
            }
            bytes = Buffer.from(f.content as string, 'utf8');
          } else {
            throw new ArtifactError(`File "${filePath}" must provide content, content_base64, or a pre-uploaded blob sha256.`);
          }
          validateBundleFileBytes(bytes, contentType, `"${filePath}"`);
          const blob = buildBundleBlobRecord(bytes, contentType, author, now);
          if (typeof f.sha256 === 'string' && f.sha256.trim() && f.sha256.trim().toLowerCase() !== blob.sha256) {
            throw new ArtifactError(`SHA-256 mismatch for "${filePath}".`);
          }
          totalBytes += blob.size;
          blobsToWrite.push(blob);
          entries.push({ path: filePath, sha256: blob.sha256, size: blob.size, content_type: contentType });
        }

        if (totalBytes > MAX_BUNDLE_TOTAL_BYTES) {
          throw new ArtifactError(
            `Bundle exceeds the ${MAX_BUNDLE_TOTAL_BYTES / (1024 * 1024)} MB total limit (${totalBytes} bytes).`,
            413,
          );
        }
      }

      const sortedFiles = [...entries].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
      const requestedEntry = input.entry !== undefined && input.entry !== null && input.entry !== ''
        ? normalizeBundleFilePath(input.entry)
        : (sortedFiles.some(f => f.path === 'index.html') ? 'index.html' : sortedFiles[0].path);
      if (!sortedFiles.some(f => f.path === requestedEntry)) {
        throw new ArtifactError(`Bundle entry "${requestedEntry}" is not in files[].`);
      }

      // Deduplicate blobs to write by sha256 before writing.
      const uniqueBlobs = new Map<string, StoredBundleBlobRecord>();
      for (const blob of blobsToWrite) {
        if (!uniqueBlobs.has(blob.sha256)) uniqueBlobs.set(blob.sha256, blob);
      }
      for (const blob of uniqueBlobs.values()) {
        const existingBlob = await readBlobRaw(author.handle, blob.sha256).catch(() => null);
        if (!existingBlob) {
          await writeBlobRaw(author.handle, blob);
        }
      }

      const rootSha256 = computeBundleRootSha256(requestedEntry, sortedFiles);
      const existing = await readManifestRaw(author.handle, rootSha256).catch(() => null);
      const manifestContent = JSON.stringify({
        root_sha256: rootSha256,
        title,
        entry: requestedEntry,
        files: sortedFiles,
        to,
      });

      if (existing) {
        const merged: StoredBundleManifestRecord = {
          ...existing,
          title,
          to,
          content: manifestContent,
          updatedAt: now,
        };
        await writeManifestRaw(author.handle, merged);
        return { manifest: merged, url: bundleUrl(merged.handle, merged.root_sha256), created: false };
      }

      const record: StoredBundleManifestRecord = {
        id: rootSha256,
        recordType: 'manifest',
        root_sha256: rootSha256,
        handle: author.handle.toLowerCase(),
        pseudonym: author.pseudonym,
        title,
        entry: requestedEntry,
        files: sortedFiles,
        totalBytes,
        to,
        content: manifestContent,
        timestamp: now,
      };
      await writeManifestRaw(author.handle, record);
      return { manifest: record, url: bundleUrl(record.handle, record.root_sha256), created: true };
    },

    async setAccess(author, rawSha256, input) {
      const sha256 = rawSha256.trim().toLowerCase();
      if (!SHA256.test(sha256)) throw new ArtifactError('sha256 must be a 64-character lowercase hex SHA-256.');
      const existing = await readManifestRaw(author.handle, sha256);
      if (!existing) throw new ArtifactError('Bundle not found in your storage.', 404);
      const to = input.to !== undefined ? normalizeArtifactAudience(input.to, author.handle) : existing.to;
      if (input.to !== undefined) {
        await validateArtifactGroupDestinations(to, author.handle.toLowerCase(), opts.storage);
      }
      const title = input.title !== undefined
        ? (oneLine(input.title, MAX_BUNDLE_TITLE) || existing.title)
        : existing.title;
      const updated: StoredBundleManifestRecord = {
        ...existing,
        title,
        to,
        content: JSON.stringify({
          root_sha256: existing.root_sha256,
          title,
          entry: existing.entry,
          files: existing.files,
          to,
        }),
        updatedAt: Date.now(),
      };
      await writeManifestRaw(author.handle, updated);
      return { manifest: updated, url: bundleUrl(updated.handle, updated.root_sha256) };
    },

    async getManifest(ref, viewer) {
      const manifest = await readManifestRaw(ref.handle, ref.rootSha256);
      if (!manifest) return null;
      const isAuthor = !viewer.room && (
        (!!viewer.handle && viewer.handle.toLowerCase() === manifest.handle.toLowerCase())
        || (!!viewer.pseudonym && !!manifest.pseudonym && viewer.pseudonym === manifest.pseudonym)
      );
      const allowed = await canViewArtifact(manifest, {
        handle: viewer.handle,
        email: viewer.email,
        isAuthor,
        room: viewer.room,
      }, opts.storage);
      if (!allowed) return null;
      return manifest;
    },

    async getFileBytes(manifest, filePath) {
      const normalized = normalizeBundleFilePath(filePath);
      const file = manifest.files.find(f => f.path === normalized);
      if (!file) return null;
      const blob = await readBlobRaw(manifest.handle, file.sha256);
      if (!blob) return null;
      if (blob.bytes.length !== file.size) {
        throw new ArtifactError('Stored bundle file size mismatch.', 500);
      }
      return { file, bytes: blob.bytes };
    },

    async remove(author, rawSha256) {
      const sha256 = rawSha256.trim().toLowerCase();
      if (!SHA256.test(sha256)) throw new ArtifactError('sha256 must be a 64-character lowercase hex SHA-256.');
      const existing = await readManifestRaw(author.handle, sha256);
      if (!existing) return false;
      const backend = await resolveAuthorBackend(author.handle);
      const handleLower = author.handle.toLowerCase();

      if (backend.mode === 'memory') {
        memoryManifests.delete(`${handleLower}/${sha256}`);
        // Garbage-collect blobs no longer referenced by any remaining manifest of this author.
        const stillUsed = new Set<string>();
        for (const [k, m] of memoryManifests) {
          if (k.startsWith(`${handleLower}/`)) {
            for (const f of m.files) stillUsed.add(f.sha256);
          }
        }
        for (const f of existing.files) {
          if (!stillUsed.has(f.sha256)) memoryBlobs.delete(`${handleLower}/${f.sha256}`);
        }
        return true;
      }

      await backend.store.delete(`bundles/${sha256}`);
      // Best-effort garbage-collection of orphaned blobs in TinyCloud.
      try {
        const keys = await backend.store.list('bundles/');
        const stillUsed = new Set<string>();
        for (const k of keys) {
          const id = k.slice('bundles/'.length);
          if (!SHA256.test(id)) continue;
          const m = await readManifestRaw(author.handle, id).catch(() => null);
          if (m) for (const f of m.files) stillUsed.add(f.sha256);
        }
        for (const f of existing.files) {
          if (!stillUsed.has(f.sha256)) {
            await backend.store.delete(`bundles/${bundleBlobRecordId(f.sha256)}`).catch(() => {});
          }
        }
      } catch {
        // Manifest deletion already cut off all access; blob GC failure is non-fatal.
      }
      return true;
    },
  };
}

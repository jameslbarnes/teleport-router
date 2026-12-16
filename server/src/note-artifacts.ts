/**
 * Private UTF-8 text artifacts and PDFs stored encrypted in each author's own TinyCloud space under
 * `artifacts/<sha256>`, fetched strictly on demand (never loaded into Router's feed index).
 *
 * A PDF uses the same record, codec, access rules and reference as a text artifact. Its `content` holds the base64
 * of the file's bytes, and its `sha256` and `bytes` are those of the file itself. A PDF arrives as raw bytes over
 * REST (POST /api/artifacts with Content-Type: application/pdf), never through an agent's context, and leaves only
 * as a download: Router never renders one on its own origin, since a PDF can carry scripts.
 *
 * Security & privacy invariants:
 * - Content-addressed by SHA-256: immutable bytes, verified on every read so an artifact can
 *   never silently diverge from the `sha256` cited in a note or audited in a peer `check`.
 * - Encrypted at rest in the author's TinyCloud space with `recordCodec` (AES-256-GCM + Router MAC
 *   + owner recovery), using the same revocable grant the author already gave Router.
 * - Private audiences only (`#group` for invite-only groups the author belongs to, or `@handle`;
 *   omitted defaults to private to the author alone). Never public, never emailed or sent to webhooks.
 * - Live group-membership enforcement on every read via `canView`; leaving a group or revoking the
 *   author's TinyCloud grant cuts off access immediately.
 */
import { createHash } from 'node:crypto';
import type { Storage } from './storage.js';
import type { AuthorBinding } from './author-store.js';
import type { GroupStore } from './group-store.js';
import type { recordCodec } from './author-records.js';
import { isValidChannelId } from './storage.js';
import { oneLine } from './skill-notes.js';
import type { Room } from './room.js';

export type TextArtifactContentType = 'text/markdown' | 'text/csv' | 'application/json' | 'text/plain';
export type ArtifactContentType = TextArtifactContentType | 'application/pdf';
/** The text types, which router_put_artifact takes as `content`. A PDF (PDF_CONTENT_TYPE) arrives as bytes over REST. */
export const ARTIFACT_CONTENT_TYPES: TextArtifactContentType[] = [
  'text/markdown',
  'text/csv',
  'application/json',
  'text/plain',
];
export const PDF_CONTENT_TYPE = 'application/pdf';

export const MAX_ARTIFACT_BYTES = 2 * 1024 * 1024; // 2 MiB UTF-8
/** 10 MiB of PDF. Stored as base64 inside the encrypted record, a PDF takes about 1.8 times its size in the author's
 * TinyCloud space, which also holds their published notes; a free account showed a 100 MB limit (Dec 2026). */
export const MAX_PDF_BYTES = 10 * 1024 * 1024;
const PDF_MAGIC = Buffer.from('%PDF-', 'latin1');
export const MAX_ARTIFACT_TITLE = 200;
export const MAX_ARTIFACT_AUDIENCE = 20;
export const DEFAULT_ARTIFACT_READ_LIMIT = 12_000; // characters per chunk for agents
export const MAX_ARTIFACT_READ_LIMIT = 50_000;

export interface NoteArtifact {
  /** Content-addressed ID: equals `sha256` (64 lowercase hex chars). */
  id: string;
  sha256: string;
  handle: string;
  pseudonym: string;
  title: string;
  contentType: ArtifactContentType;
  /** UTF-8 text payload; for a PDF, the base64 of the file's bytes. */
  content: string;
  /** Size of the file itself: UTF-8 bytes of the text, or the PDF's bytes. */
  bytes: number;
  /** Private destinations (`#group` or `@handle`). Never empty/public. */
  to: string[];
  timestamp: number;
  updatedAt?: number;
}

export class ArtifactError extends Error {
  constructor(message: string, public status = 400) {
    super(message);
    this.name = 'ArtifactError';
  }
}

const HANDLE = /^[a-z][a-z0-9_]{2,14}$/;
const SHA256 = /^[a-f0-9]{64}$/;

export function sha256Text(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

export function sha256Bytes(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** True when `input` names the PDF type (`application/pdf` or `pdf`, any case, parameters ignored). */
export function isPdfContentType(input: unknown): boolean {
  if (typeof input !== 'string') return false;
  const base = input.trim().toLowerCase().split(';')[0].trim();
  return base === PDF_CONTENT_TYPE || base === 'pdf';
}

/** The exact bytes of an artifact's file: the decoded PDF, or the UTF-8 of a text artifact. */
export function artifactBytes(artifact: Pick<NoteArtifact, 'content' | 'contentType'>): Buffer {
  return artifact.contentType === PDF_CONTENT_TYPE ? Buffer.from(artifact.content, 'base64') : Buffer.from(artifact.content, 'utf8');
}

/** Checks an uploaded PDF: raw bytes, not empty, at most MAX_PDF_BYTES, starting with `%PDF-`. */
function checkPdfUpload(raw: unknown): Buffer {
  if (!(raw instanceof Uint8Array)) {
    throw new ArtifactError('A PDF must be sent as the file itself: POST /api/artifacts with Content-Type: application/pdf, or the Router plugin\'s scripts/router-attach.mjs.');
  }
  const bytes = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
  if (bytes.length === 0) throw new ArtifactError('The PDF is empty.');
  if (bytes.length > MAX_PDF_BYTES) {
    throw new ArtifactError(`The PDF is larger than the ${MAX_PDF_BYTES / (1024 * 1024)} MB limit (${bytes.length} bytes). Host it at an https:// URL and cite it with its sha256 instead.`, 413);
  }
  if (!bytes.subarray(0, PDF_MAGIC.length).equals(PDF_MAGIC)) {
    throw new ArtifactError('This file is not a PDF: a PDF starts with "%PDF-".');
  }
  return bytes;
}

/** Decodes a stored PDF's base64 strictly. Null when it is not well-formed base64. */
function storedPdfBytes(content: unknown): Buffer | null {
  if (typeof content !== 'string' || content.length === 0 || content.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(content)) return null;
  return Buffer.from(content, 'base64');
}

export function artifactUrl(handle: string, sha256: string): string {
  return `router://artifact/${handle.toLowerCase()}/${sha256.toLowerCase()}`;
}

/** Parses `router://artifact/<handle>/<sha256>`, `/api/artifacts/<handle>/<sha256>`, or explicit handle + sha256. */
export function parseArtifactRef(input: { url?: unknown; handle?: unknown; sha256?: unknown }): { handle: string; sha256: string } {
  if (typeof input.url === 'string' && input.url.trim()) {
    const raw = input.url.trim();
    const m = /^(?:router:\/\/artifact\/|\/api\/artifacts\/)([a-z][a-z0-9_]{2,14})\/([a-f0-9]{64})$/i.exec(raw);
    if (!m) {
      throw new ArtifactError('Artifact reference must be "router://artifact/<handle>/<sha256>".');
    }
    return { handle: m[1].toLowerCase(), sha256: m[2].toLowerCase() };
  }
  const handle = typeof input.handle === 'string' ? input.handle.trim().replace(/^@/, '').toLowerCase() : '';
  const sha256 = typeof input.sha256 === 'string' ? input.sha256.trim().toLowerCase() : '';
  if (!HANDLE.test(handle)) throw new ArtifactError('Valid author handle is required.');
  if (!SHA256.test(sha256)) throw new ArtifactError('sha256 must be a 64-character lowercase hex SHA-256.');
  return { handle, sha256 };
}

const CONTENT_TYPE_ALIASES: Record<string, ArtifactContentType> = {
  'text/markdown': 'text/markdown',
  'text/x-markdown': 'text/markdown',
  markdown: 'text/markdown',
  md: 'text/markdown',
  'text/csv': 'text/csv',
  csv: 'text/csv',
  'application/json': 'application/json',
  'text/json': 'application/json',
  json: 'application/json',
  'text/plain': 'text/plain',
  text: 'text/plain',
  txt: 'text/plain',
  'application/pdf': PDF_CONTENT_TYPE,
  pdf: PDF_CONTENT_TYPE,
};

export function normalizeArtifactContentType(input: unknown): ArtifactContentType {
  if (input === undefined || input === null || input === '') return 'text/markdown';
  if (typeof input !== 'string') {
    throw new ArtifactError(`content_type must be one of ${ARTIFACT_CONTENT_TYPES.join(', ')} (or ${PDF_CONTENT_TYPE}, sent as a file).`);
  }
  const base = input.trim().toLowerCase().split(';')[0].trim();
  const mapped = CONTENT_TYPE_ALIASES[base];
  if (!mapped) {
    throw new ArtifactError(`Unsupported content_type. Use one of: ${ARTIFACT_CONTENT_TYPES.join(', ')}, or ${PDF_CONTENT_TYPE} for a PDF sent as a file.`);
  }
  return mapped;
}

/**
 * Validates private artifact audience destinations (`#group` or `@handle`).
 * Omitted or empty array defaults to private to the author (`["@<author>"]`).
 * Never allows public/empty audiences, email addresses, or webhook URLs.
 */
export function normalizeArtifactAudience(input: unknown, authorHandle: string): string[] {
  const self = `@${authorHandle.toLowerCase()}`;
  if (input === undefined || input === null) return [self];
  if (!Array.isArray(input)) {
    throw new ArtifactError('to must be an array of private #groups or @handles.');
  }
  if (input.length === 0) return [self];
  if (input.length > MAX_ARTIFACT_AUDIENCE) {
    throw new ArtifactError(`to may list at most ${MAX_ARTIFACT_AUDIENCE} groups or people.`);
  }
  const out: string[] = [];
  for (const item of input) {
    if (typeof item !== 'string' || !item.trim()) {
      throw new ArtifactError('Each destination in to must be a #group or @handle.');
    }
    const raw = item.trim().toLowerCase();
    if (raw.startsWith('#')) {
      const slug = raw.slice(1);
      if (!isValidChannelId(slug)) throw new ArtifactError(`Invalid group in to: "${item}".`);
      if (!out.includes(raw)) out.push(raw);
    } else if (raw.startsWith('@')) {
      const h = raw.slice(1);
      if (!HANDLE.test(h)) throw new ArtifactError(`Invalid handle in to: "${item}".`);
      if (!out.includes(raw)) out.push(raw);
    } else {
      throw new ArtifactError('Private artifacts can only be shared with #groups or @handles (never emails, webhooks, or public feeds).');
    }
  }
  return out.length ? out : [self];
}

/** Validates a PDF upload: `bytes` holds the file. SHA-256 and size are those of the file's exact bytes. */
function buildPdfRecord(
  input: { content?: unknown; bytes?: unknown; title?: unknown; to?: unknown },
  author: { handle: string; pseudonym: string },
  now: number,
): NoteArtifact {
  if (input.content !== undefined && input.content !== null) {
    throw new ArtifactError('A PDF cannot be sent as text content. Send the file itself: POST /api/artifacts with Content-Type: application/pdf, or the Router plugin\'s scripts/router-attach.mjs.');
  }
  const bytes = checkPdfUpload(input.bytes);
  const title = oneLine(input.title, MAX_ARTIFACT_TITLE);
  if (!title) {
    throw new ArtifactError('title is required: a short one-line title for the PDF.');
  }
  const to = normalizeArtifactAudience(input.to, author.handle);
  const sha256 = sha256Bytes(bytes);
  return {
    id: sha256,
    sha256,
    handle: author.handle.toLowerCase(),
    pseudonym: author.pseudonym,
    title,
    contentType: PDF_CONTENT_TYPE,
    content: bytes.toString('base64'),
    bytes: bytes.length,
    to,
    timestamp: now,
  };
}

/** Validates an artifact upload payload and computes its content-addressed SHA-256. Text arrives as `content`; a PDF
 * (content type application/pdf) arrives as `bytes`. */
export function buildArtifactRecord(
  input: { content?: unknown; bytes?: unknown; title?: unknown; contentType?: unknown; to?: unknown },
  author: { handle: string; pseudonym: string },
  now = Date.now(),
): NoteArtifact {
  if (!HANDLE.test(author.handle)) throw new ArtifactError('A valid handle is required to store an artifact.');
  if (isPdfContentType(input.contentType)) return buildPdfRecord(input, author, now);
  if (input.bytes !== undefined) {
    throw new ArtifactError('Only a PDF is sent as a file. Send a text artifact as content.');
  }
  if (typeof input.content !== 'string' || input.content.length === 0) {
    throw new ArtifactError('content is required and must be non-empty UTF-8 text.');
  }
  if (input.content.includes('\u0000')) {
    throw new ArtifactError('Artifact content must be UTF-8 text without NUL bytes.');
  }
  const bytes = Buffer.byteLength(input.content, 'utf8');
  if (bytes > MAX_ARTIFACT_BYTES) {
    throw new ArtifactError(`Artifact exceeds the ${Math.round(MAX_ARTIFACT_BYTES / (1024 * 1024))} MB text limit (${bytes} bytes). Host larger files externally and cite by https:// URL + sha256.`, 413);
  }
  const title = oneLine(input.title, MAX_ARTIFACT_TITLE);
  if (!title) {
    throw new ArtifactError('title is required: a short one-line title for the artifact.');
  }
  const contentType = normalizeArtifactContentType(input.contentType);
  const to = normalizeArtifactAudience(input.to, author.handle);
  const sha256 = sha256Text(input.content);
  return {
    id: sha256,
    sha256,
    handle: author.handle.toLowerCase(),
    pseudonym: author.pseudonym,
    title,
    contentType,
    content: input.content,
    bytes,
    to,
    timestamp: now,
  };
}

/** Defense-in-depth verification on read: checks schema, owner match, private audience, and SHA-256 digest. */
export function verifyArtifactRecord(raw: unknown, expectedHandle: string, expectedSha256: string): NoteArtifact {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ArtifactError('Stored artifact record is malformed.', 500);
  }
  const r = raw as Record<string, unknown>;
  const handle = typeof r.handle === 'string' ? r.handle.toLowerCase() : '';
  const sha = typeof r.sha256 === 'string' ? r.sha256.toLowerCase() : '';
  const id = typeof r.id === 'string' ? r.id.toLowerCase() : '';
  if (handle !== expectedHandle.toLowerCase() || id !== expectedSha256.toLowerCase() || sha !== expectedSha256.toLowerCase()) {
    throw new ArtifactError('Artifact identity or digest mismatch.', 500);
  }
  let contentType: ArtifactContentType;
  let content: string;
  let bytes: number;
  if (r.contentType === PDF_CONTENT_TYPE) {
    // A PDF: the SHA-256, size and magic are checked on the decoded file, exactly as on upload.
    const file = storedPdfBytes(r.content);
    if (!file || file.length === 0 || !file.subarray(0, PDF_MAGIC.length).equals(PDF_MAGIC)) {
      throw new ArtifactError('Stored artifact content is invalid.', 500);
    }
    if (sha256Bytes(file) !== expectedSha256.toLowerCase()) {
      throw new ArtifactError('Artifact SHA-256 integrity check failed.', 500);
    }
    if (file.length > MAX_PDF_BYTES) {
      throw new ArtifactError('Stored artifact exceeds maximum allowed size.', 500);
    }
    contentType = PDF_CONTENT_TYPE;
    content = r.content as string;
    bytes = file.length;
  } else {
    if (typeof r.content !== 'string' || r.content.length === 0 || r.content.includes('\u0000')) {
      throw new ArtifactError('Stored artifact content is invalid.', 500);
    }
    const actualSha = sha256Text(r.content);
    if (actualSha !== expectedSha256.toLowerCase()) {
      throw new ArtifactError('Artifact SHA-256 integrity check failed.', 500);
    }
    bytes = Buffer.byteLength(r.content, 'utf8');
    if (bytes > MAX_ARTIFACT_BYTES) {
      throw new ArtifactError('Stored artifact exceeds maximum allowed size.', 500);
    }
    contentType = normalizeArtifactContentType(r.contentType);
    // Only a record stored as a PDF is decoded as one.
    if (contentType === PDF_CONTENT_TYPE) throw new ArtifactError('Stored artifact content is invalid.', 500);
    content = r.content;
  }
  const title = oneLine(r.title, MAX_ARTIFACT_TITLE) || 'Untitled artifact';
  // Fail closed if `to` is missing or empty on a stored artifact (never treat an artifact as public).
  if (!Array.isArray(r.to) || r.to.length === 0) {
    throw new ArtifactError('Stored artifact has no private audience.', 500);
  }
  const to = normalizeArtifactAudience(r.to, handle);
  return {
    id: sha,
    sha256: sha,
    handle,
    pseudonym: typeof r.pseudonym === 'string' ? r.pseudonym : '',
    title,
    contentType,
    content,
    bytes,
    to,
    timestamp: typeof r.timestamp === 'number' && Number.isFinite(r.timestamp) ? r.timestamp : 0,
    ...(typeof r.updatedAt === 'number' && Number.isFinite(r.updatedAt) ? { updatedAt: r.updatedAt } : {}),
  };
}

/** Slices a long UTF-8 artifact cleanly for chunked agent reading without blowing context windows. */
export function sliceArtifactContent(
  content: string,
  offsetRaw?: unknown,
  limitRaw?: unknown,
): { chunk: string; offset: number; nextOffset: number | null; totalChars: number; truncated: boolean } {
  const totalChars = content.length;
  const parsedOffset = typeof offsetRaw === 'number' && Number.isFinite(offsetRaw) ? Math.floor(offsetRaw) : 0;
  const offset = Math.max(0, Math.min(parsedOffset, totalChars));
  const parsedLimit = typeof limitRaw === 'number' && Number.isFinite(limitRaw) ? Math.floor(limitRaw) : DEFAULT_ARTIFACT_READ_LIMIT;
  const limit = Math.max(100, Math.min(parsedLimit, MAX_ARTIFACT_READ_LIMIT));
  const chunk = content.slice(offset, offset + limit);
  const end = offset + chunk.length;
  const truncated = end < totalChars;
  return {
    chunk,
    offset,
    nextOffset: truncated ? end : null,
    totalChars,
    truncated,
  };
}

const EXT_FOR_TYPE: Record<ArtifactContentType, string> = {
  'text/markdown': 'md',
  'text/csv': 'csv',
  'application/json': 'json',
  'text/plain': 'txt',
  'application/pdf': 'pdf',
};

/** Safe ASCII download filename for Content-Disposition: attachment. */
export function artifactFilename(title: string, contentType: ArtifactContentType, sha256: string): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  const stem = slug || `artifact-${sha256.slice(0, 12)}`;
  return `${stem}.${EXT_FOR_TYPE[contentType]}`;
}

/** Verifies every `#group` in `to` exists, is invite-only private, and the author is a current member. */
export async function validateArtifactGroupDestinations(
  to: string[],
  authorHandle: string,
  storage: Storage,
): Promise<void> {
  for (const dest of to) {
    if (!dest.startsWith('#')) continue;
    const groupId = dest.slice(1).toLowerCase();
    const channel = await storage.getChannel(groupId);
    const isInviteOnly = channel && (channel.joinRule || (channel.visibility === 'private' ? 'invite' : 'open')) === 'invite';
    if (!channel || !channel.subscribers.some(s => s.handle === authorHandle)) {
      throw new ArtifactError(`You must be a current member of #${groupId} to share an artifact there.`, 403);
    }
    if (!isInviteOnly) {
      throw new ArtifactError(`#${groupId} is an open group. Private artifacts can only be shared with invite-only groups or @handles; host public files at an https:// URL and cite them in sources.`, 400);
    }
  }
}

/**
 * Checks whether `viewer` may read `artifact`.
 * Enforces live private-group membership and strict room-session boundaries.
 */
export async function canViewArtifact(
  artifact: Pick<NoteArtifact, 'to'>,
  viewer: { handle?: string; email?: string; isAuthor: boolean; room?: Room | null },
  storage: Storage,
): Promise<boolean> {
  if (!artifact.to || artifact.to.length === 0) return false;
  if (viewer.room) {
    if (viewer.room.kind !== 'group') return false;
    const wanted = `#${viewer.room.groupId.toLowerCase()}`;
    return artifact.to.some(d => d.toLowerCase() === wanted);
  }
  if (viewer.isAuthor) return true;
  if (!viewer.handle) return false;

  // Check @handle match or current membership in an invite-only #group listed in `to`.
  for (const dest of artifact.to) {
    const lower = dest.toLowerCase();
    if (lower.startsWith('@') && lower.slice(1) === viewer.handle.toLowerCase()) return true;
    if (lower.startsWith('#')) {
      const groupId = lower.slice(1);
      const channel = await storage.getChannel(groupId).catch(() => null);
      const isInviteOnly = channel && (channel.joinRule || (channel.visibility === 'private' ? 'invite' : 'open')) === 'invite';
      if (isInviteOnly && channel.subscribers.some(s => s.handle === viewer.handle)) return true;
    }
  }
  return false;
}

export interface ArtifactServiceOptions {
  storage: Storage;
  authorStoreFor?: (binding: AuthorBinding) => Promise<GroupStore>;
  authorCodec?: ReturnType<typeof recordCodec> | null;
  /** When true, authors must have linked encrypted TinyCloud storage (production mode). */
  requireAuthorTinyCloud?: boolean;
}

export interface ArtifactService {
  /** Text as `content`; a PDF (contentType application/pdf) as `bytes`. */
  put(
    author: { handle: string; pseudonym: string },
    input: { content?: unknown; bytes?: unknown; title?: unknown; contentType?: unknown; to?: unknown },
  ): Promise<{ artifact: NoteArtifact; url: string; created: boolean }>;
  setAccess(
    author: { handle: string; pseudonym: string },
    sha256: string,
    to: unknown,
  ): Promise<{ artifact: NoteArtifact; url: string }>;
  get(
    ref: { handle: string; sha256: string },
    viewer: { handle?: string; email?: string; pseudonym?: string; room?: Room | null },
  ): Promise<NoteArtifact | null>;
  remove(author: { handle: string }, sha256: string): Promise<boolean>;
}

/**
 * Lazy encrypted artifact storage backed by each author's TinyCloud space (`artifacts/<sha256>`),
 * with an in-memory fallback when TinyCloud author storage is disabled (local dev / MemoryStorage tests).
 */
export function createArtifactService(opts: ArtifactServiceOptions): ArtifactService {
  const memory = new Map<string, NoteArtifact>();
  const useTinyCloud = !!(opts.authorStoreFor && opts.authorCodec);

  async function resolveAuthorBackend(handle: string): Promise<
    | { mode: 'tinycloud'; binding: AuthorBinding; store: GroupStore }
    | { mode: 'memory' }
    | null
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
        throw new ArtifactError('Link your encrypted TinyCloud storage first to store private artifacts, or host the file at an https:// URL and cite it with sha256.', 409);
      }
      return { mode: 'memory' };
    }
    if (user.tinycloud.minRecordVersion !== 2) {
      throw new ArtifactError('Re-link TinyCloud with your owner key to enable encrypted artifact writes.', 409);
    }
    const store = await opts.authorStoreFor!(user.tinycloud);
    return { mode: 'tinycloud', binding: user.tinycloud, store };
  }

  async function readRaw(handle: string, sha256: string): Promise<NoteArtifact | null> {
    const key = `${handle.toLowerCase()}/${sha256.toLowerCase()}`;
    if (!useTinyCloud) {
      const mem = memory.get(key);
      return mem ? verifyArtifactRecord(mem, handle, sha256) : null;
    }
    const user = await opts.storage.getUser(handle);
    if (!user?.tinycloud) {
      if (opts.requireAuthorTinyCloud) return null;
      const mem = memory.get(key);
      return mem ? verifyArtifactRecord(mem, handle, sha256) : null;
    }
    const store = await opts.authorStoreFor!(user.tinycloud);
    const raw = await store.get(`artifacts/${sha256.toLowerCase()}`);
    if (raw === null) return null;
    const decoded = opts.authorCodec!.decode(raw, user.tinycloud, 'artifacts', sha256.toLowerCase(), user.tinycloud.minRecordVersion || 1);
    return verifyArtifactRecord(decoded, handle, sha256);
  }

  async function writeRaw(handle: string, artifact: NoteArtifact): Promise<void> {
    const backend = await resolveAuthorBackend(handle);
    if (!backend) throw new ArtifactError('Author storage is unavailable.', 503);
    if (backend.mode === 'memory') {
      memory.set(`${handle.toLowerCase()}/${artifact.sha256}`, artifact);
      return;
    }
    const wire = opts.authorCodec!.encode(backend.binding, 'artifacts', artifact);
    await backend.store.put(`artifacts/${artifact.sha256}`, wire);
  }

  return {
    async put(author, input) {
      const record = buildArtifactRecord(input, author);
      await validateArtifactGroupDestinations(record.to, author.handle.toLowerCase(), opts.storage);
      const existing = await readRaw(author.handle, record.sha256).catch(() => null);
      if (existing) {
        // Same SHA-256, so the same file. The content goes with the type: the same bytes saved first as plain text and
        // then as a PDF are stored as base64 from then on, and the other way round.
        const merged: NoteArtifact = {
          ...existing,
          title: record.title,
          contentType: record.contentType,
          content: record.content,
          bytes: record.bytes,
          to: record.to,
          updatedAt: Date.now(),
        };
        await writeRaw(author.handle, merged);
        return { artifact: merged, url: artifactUrl(merged.handle, merged.sha256), created: false };
      }
      await writeRaw(author.handle, record);
      return { artifact: record, url: artifactUrl(record.handle, record.sha256), created: true };
    },

    async setAccess(author, rawSha256, rawTo) {
      const sha256 = rawSha256.trim().toLowerCase();
      if (!SHA256.test(sha256)) throw new ArtifactError('sha256 must be a 64-character lowercase hex SHA-256.');
      const existing = await readRaw(author.handle, sha256);
      if (!existing) throw new ArtifactError('Artifact not found in your storage.', 404);
      const to = normalizeArtifactAudience(rawTo, author.handle);
      await validateArtifactGroupDestinations(to, author.handle.toLowerCase(), opts.storage);
      const updated: NoteArtifact = { ...existing, to, updatedAt: Date.now() };
      await writeRaw(author.handle, updated);
      return { artifact: updated, url: artifactUrl(updated.handle, updated.sha256) };
    },

    async get(ref, viewer) {
      const artifact = await readRaw(ref.handle, ref.sha256);
      if (!artifact) return null;
      const isAuthor = !viewer.room && (
        (!!viewer.handle && viewer.handle.toLowerCase() === artifact.handle.toLowerCase())
        || (!!viewer.pseudonym && !!artifact.pseudonym && viewer.pseudonym === artifact.pseudonym)
      );
      const allowed = await canViewArtifact(artifact, {
        handle: viewer.handle,
        email: viewer.email,
        isAuthor,
        room: viewer.room,
      }, opts.storage);
      if (!allowed) return null;
      return artifact;
    },

    async remove(author, rawSha256) {
      const sha256 = rawSha256.trim().toLowerCase();
      if (!SHA256.test(sha256)) throw new ArtifactError('sha256 must be a 64-character lowercase hex SHA-256.');
      const existing = await readRaw(author.handle, sha256);
      if (!existing) return false;
      const backend = await resolveAuthorBackend(author.handle);
      if (!backend) throw new ArtifactError('Author storage is unavailable.', 503);
      if (backend.mode === 'memory') {
        return memory.delete(`${author.handle.toLowerCase()}/${sha256}`);
      }
      await backend.store.delete(`artifacts/${sha256}`);
      return true;
    },
  };
}

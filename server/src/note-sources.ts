/**
 * Structured `sources` on any Router note: papers, repositories, public web pages, datasets,
 * group/TinyCloud artifacts, and references to other Router notes.
 *
 * Any note (plain note, quest mark, skill, map note, peer check) may carry up to MAX_SOURCES
 * normalized source items. Paper and GitHub repo normalization stays consistent with
 * `trace-links.ts` and the plugin's `trace-lib.mjs`, while generalizing to public `https://`
 * URLs and safe internal artifact/note references.
 *
 * Defense in depth: sources are normalized and validated on write AND re-checked on read
 * (`sourcesOf`), so records loaded from author-owned or group-owned storage can never carry
 * unsafe schemes, internal network addresses, or unescaped control characters.
 */
import type { JournalEntry } from './storage.js';
import { isInternalUrl } from './delivery.js';
import { oneLine } from './skill-notes.js';
import { isNormalLink } from './trace-links.js';

export type SourceKind = 'paper' | 'repo' | 'web' | 'dataset' | 'artifact' | 'note';
export const SOURCE_KINDS: SourceKind[] = ['paper', 'repo', 'web', 'dataset', 'artifact', 'note'];

export type SourceStatus = 'cited' | 'unread';
export const SOURCE_STATUSES: SourceStatus[] = ['cited', 'unread'];

export interface NoteSource {
  /** Normalized canonical URL or safe internal reference (router://note/<id>, tinycloud://..., group://...). */
  url: string;
  kind: SourceKind;
  /** Optional one-line title. */
  title?: string;
  /** Optional verbatim excerpt from the source, sanitized to one safe line. */
  quote?: string;
  /** Optional 64-char lowercase hex SHA-256 pinning a saved page snapshot or dataset artifact. */
  sha256?: string;
  /** 'cited' (default) or 'unread' (e.g. reading-list items sharing the same citation graph). */
  status: SourceStatus;
}

export const MAX_SOURCES = 20;
export const MAX_SOURCE_URL = 600;
export const MAX_SOURCE_TITLE = 200;
export const MAX_SOURCE_QUOTE = 500;

const SHA256 = /^[a-f0-9]{64}$/;
const NOTE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const CHANNEL_SLUG = /^[a-z0-9][a-z0-9-]{0,28}[a-z0-9]$/;
const GITHUB_OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const GITHUB_REPO = /^[A-Za-z0-9._-]{1,100}$/;
const GITHUB_NOT_OWNERS = new Set([
  'orgs', 'settings', 'features', 'marketplace', 'apps', 'sponsors', 'topics', 'collections',
  'login', 'logout', 'about', 'pricing', 'enterprise', 'explore', 'notifications', 'new',
  'organizations', 'search', 'site', 'security', 'trending', 'pulls', 'issues', 'codespaces',
  'users', 'account', 'join', 'signup', 'contact', 'customer-stories', 'readme', 'events',
  'team', 'blog',
]);

const ARXIV_ID = /^(\d{4}\.\d{4,5}|[a-z-]{2,20}(?:\.[A-Z]{2})?\/\d{7})(?:v\d{1,3})?$/;
const DOI = /^10\.\d{4,9}\/[-._;()/:A-Za-z0-9]{1,200}$/;
// Tracking parameters dropped during general HTTPS normalization so citations to the same page match.
const TRACKING_PARAMS = new Set(['fbclid', 'gclid', 'mc_cid', 'mc_eid', 'yclid', 'msclkid']);

// eslint-disable-next-line no-control-regex
const UNSAFE_URL_CHARS = /[\u0000-\u001f\u007f\s"'<>`\\]/;

function cleanTail(raw: string): string {
  let s = raw.replace(/[.,;:!?'"*>\]}`]+$/, '');
  while (s.endsWith(')') && (s.match(/\(/g) || []).length < (s.match(/\)/g) || []).length) {
    s = s.slice(0, -1).replace(/[.,;:!?'"*>\]}`]+$/, '');
  }
  return s;
}

/**
 * Checks whether an HTTP(S) URL points to a localhost, private, link-local, CGNAT, ULA,
 * IPv4-mapped IPv6, single-label, or reserved internal hostname. Extends `isInternalUrl`.
 */
export function isPrivateOrInternalUrl(urlString: string): boolean {
  if (isInternalUrl(urlString)) return true;
  try {
    const u = new URL(urlString);
    const rawHost = u.hostname.toLowerCase().replace(/\.+$/, '');
    if (!rawHost) return true;
    // Strip IPv6 brackets
    const host = rawHost.startsWith('[') && rawHost.endsWith(']') ? rawHost.slice(1, -1) : rawHost;
    // IPv6 checks
    if (host.includes(':')) {
      if (host === '::1' || host === '::' || host === '0:0:0:0:0:0:0:1' || host === '0:0:0:0:0:0:0:0') return true;
      // ULA fc00::/7 (fc.. or fd..), link-local fe80::/10 (fe8..feb..), multicast ff..
      if (/^(?:fc|fd|fe[89ab]|ff)/i.test(host)) return true;
      // IPv4-mapped IPv6 (e.g. ::ffff:127.0.0.1 or ::ffff:7f00:1)
      if (host.startsWith('::ffff:')) return true;
      return false;
    }
    // Single-label hostnames (no dot) and reserved internal suffixes
    if (!host.includes('.')) return true;
    if (
      host.endsWith('.localhost')
      || host.endsWith('.local')
      || host.endsWith('.internal')
      || host.endsWith('.home.arpa')
      || host.endsWith('.arpa')
      || host.endsWith('.intranet')
      || host.endsWith('.lan')
    ) {
      return true;
    }
    // IPv4 checks beyond delivery.ts (0.0.0.0/8, 100.64.0.0/10 CGNAT/Tailscale, multicast/reserved >= 224)
    const ipMatch = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (ipMatch) {
      const octets = ipMatch.slice(1).map(Number);
      if (octets.some(n => n > 255)) return true;
      const [a, b] = octets;
      if (a === 0 || a === 10 || a === 127 || a >= 224) return true;
      if (a === 100 && b >= 64 && b <= 127) return true;
      if (a === 169 && b === 254) return true;
      if (a === 172 && b >= 16 && b <= 31) return true;
      if (a === 192 && b === 168) return true;
    }
    // Integer / hex / octal IP representations (e.g. http://2130706433 or 0x7f000001)
    if (/^(?:0x[0-9a-f]+|\d+)$/i.test(host)) return true;
    return false;
  } catch {
    return true;
  }
}

/**
 * Normalizes a paper URL across the 10 hosts supported by `trace-links.ts` / `trace-lib.mjs`,
 * plus `doi:10....` and `arxiv:<id>` shorthand. Returns null when `raw` is not a recognized paper URL.
 */
export function normalizePaperUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_SOURCE_URL) return null;

  // Shorthand prefixes: doi:10.xxxx/... and arxiv:2401.01234
  const doiShort = /^doi:\s*(.+)$/i.exec(trimmed);
  if (doiShort) {
    const doi = cleanTail(doiShort[1].trim());
    const url = `https://doi.org/${doi}`;
    return DOI.test(doi) && url.length <= MAX_SOURCE_URL ? url : null;
  }
  const arxivShort = /^arxiv:\s*(.+)$/i.exec(trimmed);
  if (arxivShort) {
    const id = ARXIV_ID.exec(cleanTail(arxivShort[1].trim()));
    return id ? `https://arxiv.org/abs/${id[1]}` : null;
  }

  let u: URL;
  try { u = new URL(cleanTail(trimmed)); } catch { return null; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  if (u.username || u.password || (u.port && u.port !== '443' && u.port !== '80')) return null;

  const host = u.hostname.toLowerCase().replace(/^www\./, '');
  const path = u.pathname.replace(/\/+$/, '');
  let m: RegExpExecArray | null;

  if (host === 'arxiv.org' || host === 'export.arxiv.org') {
    if (!(m = /^\/(?:abs|pdf|html)\/(.+?)(?:\.pdf)?$/.exec(path))) return null;
    const id = ARXIV_ID.exec(m[1]);
    return id ? `https://arxiv.org/abs/${id[1]}` : null;
  }
  if (host === 'doi.org' || host === 'dx.doi.org') {
    let doi: string;
    try { doi = cleanTail(decodeURIComponent(path.slice(1))); } catch { return null; }
    const url = `https://doi.org/${doi}`;
    return DOI.test(doi) && url.length <= MAX_SOURCE_URL ? url : null;
  }
  if (host === 'openreview.net') {
    const id = u.searchParams.get('id');
    return /^\/(?:forum|pdf)$/.test(path) && /^[A-Za-z0-9_-]{5,40}$/.test(id || '')
      ? `https://openreview.net/forum?id=${id}` : null;
  }
  if (host === 'aclanthology.org') {
    m = /^\/([A-Za-z0-9][A-Za-z0-9.-]{2,60}[A-Za-z0-9])$/.exec(path.replace(/\.pdf$/i, ''));
    return m ? `https://aclanthology.org/${m[1]}` : null;
  }
  if (host === 'biorxiv.org' || host === 'medrxiv.org') {
    m = /^\/content\/10\.1101\/((?:\d{4}\.\d{2}\.\d{2}\.)?\d{6,9}(?:v\d{1,3})?)(?:\.full|\.abstract|\.full\.pdf|\.pdf|\.full-text|\.supplementary-material)?$/.exec(path);
    return m ? `https://www.${host}/content/10.1101/${m[1]}` : null;
  }
  if (host === 'semanticscholar.org') {
    m = /^\/paper\/(?:[^/]+\/)?([0-9a-f]{40})$/.exec(path);
    return m ? `https://www.semanticscholar.org/paper/${m[1]}` : null;
  }
  if (host === 'pubmed.ncbi.nlm.nih.gov') {
    m = /^\/(\d{1,9})$/.exec(path);
    return m ? `https://pubmed.ncbi.nlm.nih.gov/${m[1]}` : null;
  }
  if (host === 'pmc.ncbi.nlm.nih.gov' || host === 'ncbi.nlm.nih.gov') {
    m = (host === 'ncbi.nlm.nih.gov' ? /^\/pmc\/articles\/(PMC\d{1,9})$/ : /^\/articles\/(PMC\d{1,9})$/).exec(path);
    return m ? `https://pmc.ncbi.nlm.nih.gov/articles/${m[1]}` : null;
  }
  if (host === 'proceedings.mlr.press') {
    m = /^\/(v\d{1,4})\/(?:([A-Za-z0-9_-]{1,80})\/)?([A-Za-z0-9_-]{1,80})\.(?:html|pdf)$/.exec(path);
    return m && (!m[2] || m[2] === m[3]) ? `https://proceedings.mlr.press/${m[1]}/${m[3]}.html` : null;
  }
  if (host === 'papers.nips.cc' || host === 'proceedings.neurips.cc') {
    return /^\/paper(?:_files)?\/(?:paper\/)?\d{4}\/(?:hash|file)\/[A-Za-z0-9_.-]{1,120}$/.test(path)
      ? `https://${host}${path}` : null;
  }
  return null;
}

/**
 * Normalizes a GitHub repository URL (HTTPS, HTTP, git@, ssh://git@).
 * Root repo URLs normalize to `https://github.com/<owner>/<repo>` (exact parity with `trace-links.ts`).
 * Deep links (blob/tree/issues/pull/commit/releases) keep their normalized HTTPS path so specific files or PRs can be cited.
 */
export function normalizeGitHubUrl(raw: string): { url: string; isRoot: boolean } | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_SOURCE_URL) return null;

  // git@github.com:owner/repo(.git) or ssh://git@github.com/owner/repo(.git)
  const ssh = /^(?:ssh:\/\/git@|git@)github\.com[/:]([A-Za-z0-9-]{1,39})\/([A-Za-z0-9._-]{1,100})$/.exec(trimmed);
  if (ssh) {
    const owner = ssh[1];
    const repo = ssh[2].replace(/\.git$/i, '').replace(/\.+$/, '');
    if (!GITHUB_OWNER.test(owner) || !GITHUB_REPO.test(repo) || repo === '.' || repo === '..' || /\.git$/i.test(repo)) return null;
    if (GITHUB_NOT_OWNERS.has(owner.toLowerCase())) return null;
    const url = `https://github.com/${owner}/${repo}`;
    return isNormalLink('repo', url) ? { url, isRoot: true } : null;
  }

  let u: URL;
  try { u = new URL(trimmed); } catch { return null; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  if (u.username || u.password || (u.port && u.port !== '443' && u.port !== '80')) return null;
  const host = u.hostname.toLowerCase();
  if (host !== 'github.com' && host !== 'www.github.com') return null;

  const segments = u.pathname.replace(/\/+$/, '').split('/').filter(Boolean);
  if (segments.length < 2) return null;
  const [owner, rawRepo, ...rest] = segments;
  if (GITHUB_NOT_OWNERS.has(owner.toLowerCase())) return null;
  const repo = rest.length === 0 ? rawRepo.replace(/\.git$/i, '').replace(/\.+$/, '') : rawRepo;
  if (!GITHUB_OWNER.test(owner) || !GITHUB_REPO.test(repo) || repo === '.' || repo === '..' || /\.git$/i.test(repo)) return null;

  if (rest.length === 0) {
    const url = `https://github.com/${owner}/${repo}`;
    return isNormalLink('repo', url) ? { url, isRoot: true } : null;
  }
  // Keep deep GitHub paths (e.g. /blob/main/file.ts, /pull/12, /issues/3, /commit/<sha>) normalized as https://github.com/...
  const deep = `https://github.com/${owner}/${repo}/${rest.join('/')}`;
  if (deep.length > MAX_SOURCE_URL || UNSAFE_URL_CHARS.test(deep)) return null;
  return { url: deep, isRoot: false };
}

/** Whether an HTTPS URL clearly points to a public dataset repository. */
function isDatasetUrl(u: URL): boolean {
  const host = u.hostname.toLowerCase().replace(/^www\./, '');
  const path = u.pathname.toLowerCase();
  if (host === 'huggingface.co' && path.startsWith('/datasets/')) return true;
  if (host === 'kaggle.com' && path.startsWith('/datasets/')) return true;
  if (host === 'zenodo.org' && /^\/records?\/\d+/.test(path)) return true;
  if (host === 'dataverse.harvard.edu' || host.endsWith('.dataverse.org')) return true;
  if (host === 'figshare.com' || host === 'datadryad.org' || host === 'osf.io') return true;
  return false;
}

/** Normalizes a Router note reference (`router://note/<id>`, `note:<id>`, or a `/e/<id>` URL on router.teleport.computer). */
function normalizeNoteRef(raw: string): string | null {
  const trimmed = raw.trim();
  const ref = /^(?:router:\/\/note\/|note:)([A-Za-z0-9_-]{1,64})$/i.exec(trimmed);
  if (ref && NOTE_ID.test(ref[1])) return `router://note/${ref[1]}`;
  return null;
}

/** Normalizes a Router, TinyCloud, or group artifact reference (`router://artifact/<handle>/<sha256>`, `router://bundle/<handle>/<sha256>/`, `tinycloud://...`, or `group://<channel>/<path>`). */
function normalizeArtifactRef(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.length > MAX_SOURCE_URL || UNSAFE_URL_CHARS.test(trimmed)) return null;
  const routerArtifact = /^router:\/\/artifact\/([a-z][a-z0-9_]{2,14})\/([a-f0-9]{64})$/i.exec(trimmed);
  if (routerArtifact) {
    return `router://artifact/${routerArtifact[1].toLowerCase()}/${routerArtifact[2].toLowerCase()}`;
  }
  const routerBundle = /^router:\/\/bundle\/([a-z][a-z0-9_]{2,14})\/([a-f0-9]{64})(?:\/(.*))?$/i.exec(trimmed);
  if (routerBundle) {
    const handle = routerBundle[1].toLowerCase();
    const sha = routerBundle[2].toLowerCase();
    const sub = routerBundle[3] ?? '';
    if (!sub) return `router://bundle/${handle}/${sha}/`;
    const cleanSub = sub.replace(/\/+$/, '');
    if (!cleanSub) return `router://bundle/${handle}/${sha}/`;
    const segments = cleanSub.split('/');
    if (segments.some(s => !s || s === '.' || s === '..' || !/^[A-Za-z0-9_][A-Za-z0-9._-]{0,119}$/.test(s))) return null;
    return `router://bundle/${handle}/${sha}/${segments.join('/')}`;
  }
  if (/^tinycloud:\/\//i.test(trimmed)) {
    const rest = trimmed.slice('tinycloud://'.length).replace(/\/+$/, '');
    if (!rest || rest.includes('..') || !/^[A-Za-z0-9._:@/-]{1,500}$/.test(rest)) return null;
    return `tinycloud://${rest}`;
  }
  if (/^group:\/\//i.test(trimmed)) {
    const rest = trimmed.slice('group://'.length).replace(/\/+$/, '');
    const slash = rest.indexOf('/');
    if (slash <= 0) return null;
    const channel = rest.slice(0, slash).toLowerCase();
    const path = rest.slice(slash + 1);
    if (!CHANNEL_SLUG.test(channel) || !path || path.includes('..') || !/^[A-Za-z0-9._/@:-]{1,450}$/.test(path)) return null;
    return `group://${channel}/${path}`;
  }
  return null;
}

/**
 * Normalizes any general public `https://` URL.
 * Rejects non-https schemes, credentials, non-443 ports, internal/private hosts/IPs, and unsafe characters.
 */
function normalizePublicHttpsUrl(raw: string): { url: string; parsed: URL } | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_SOURCE_URL || UNSAFE_URL_CHARS.test(trimmed)) return null;
  let u: URL;
  try { u = new URL(trimmed); } catch { return null; }
  if (u.protocol !== 'https:') return null;
  if (u.username || u.password) return null;
  if (u.port && u.port !== '443') return null;
  if (isPrivateOrInternalUrl(u.href)) return null;

  // Drop hash fragment and common tracking params for canonical matching.
  u.hash = '';
  const keptParams = new URLSearchParams();
  for (const [k, v] of u.searchParams.entries()) {
    const lk = k.toLowerCase();
    if (lk.startsWith('utm_') || TRACKING_PARAMS.has(lk)) continue;
    keptParams.append(k, v);
  }
  const search = keptParams.toString();
  const host = u.hostname.toLowerCase();
  const path = u.pathname.length > 1 ? u.pathname.replace(/\/+$/, '') : u.pathname;
  const normalized = `https://${host}${path === '/' && !search ? '' : path}${search ? `?${search}` : ''}`;
  if (normalized.length > MAX_SOURCE_URL || UNSAFE_URL_CHARS.test(normalized)) return null;
  return { url: normalized, parsed: u };
}

export interface NormalizedSourceUrl {
  url: string;
  inferredKind: SourceKind;
}

/**
 * Normalizes a source URL or reference and infers its kind.
 * Throws a readable Error when the URL is malformed, uses an unsafe scheme, or targets an internal/private host.
 */
export function normalizeSourceUrl(raw: unknown, explicitKind?: SourceKind): NormalizedSourceUrl {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new Error('Each source must include a non-empty url.');
  }
  const trimmed = raw.trim();
  if (trimmed.length > MAX_SOURCE_URL) {
    throw new Error(`source.url must be at most ${MAX_SOURCE_URL} characters.`);
  }
  if (UNSAFE_URL_CHARS.test(trimmed)) {
    throw new Error('source.url contains whitespace or unsafe characters.');
  }

  // 1. Safe internal note references: router://note/<id> or note:<id> (or bare ID when kind === 'note')
  const noteRef = normalizeNoteRef(trimmed);
  if (noteRef) return { url: noteRef, inferredKind: 'note' };
  if (explicitKind === 'note' && NOTE_ID.test(trimmed)) {
    return { url: `router://note/${trimmed}`, inferredKind: 'note' };
  }

  // 2. Safe TinyCloud / group artifact references: tinycloud://... or group://<channel>/<path>
  const artifactRef = normalizeArtifactRef(trimmed);
  if (artifactRef) return { url: artifactRef, inferredKind: 'artifact' };

  // 3. Recognized paper URLs (10 hosts from trace-links.ts + doi:/arxiv: shorthand; upgrades http -> https)
  const paper = normalizePaperUrl(trimmed);
  if (paper) return { url: paper, inferredKind: 'paper' };

  // 4. GitHub repository URLs (upgrades http/git@/ssh -> https)
  const github = normalizeGitHubUrl(trimmed);
  if (github) return { url: github.url, inferredKind: 'repo' };

  // 5. General public https:// URLs
  let scheme = '';
  const schemeMatch = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(trimmed);
  if (schemeMatch) scheme = schemeMatch[1].toLowerCase();
  if (scheme !== 'https') {
    if (scheme === 'http') {
      throw new Error('source.url must use https:// (plain http:// is only upgraded for recognized paper hosts and GitHub).');
    }
    throw new Error('source.url must be a public https:// URL, a recognized paper/repo link, or a router://artifact/, router://bundle/, router://note/, tinycloud://, or group:// reference.');
  }

  const general = normalizePublicHttpsUrl(trimmed);
  if (!general) {
    throw new Error('source.url must be a valid public https:// URL (internal, private, or credentialed URLs are not allowed).');
  }

  let inferredKind: SourceKind = 'web';
  const host = general.parsed.hostname.toLowerCase();
  if (host === 'router.teleport.computer' && /^\/e\/[A-Za-z0-9_-]{1,64}$/.test(general.parsed.pathname.replace(/\/+$/, ''))) {
    inferredKind = 'note';
  } else if (isDatasetUrl(general.parsed)) {
    inferredKind = 'dataset';
  }

  return { url: general.url, inferredKind };
}

/** Parse a JSON array if an older client stringified `sources`. */
function parseArrayText(input: unknown): unknown {
  if (typeof input !== 'string') return input;
  const text = input.trim();
  if (!text.startsWith('[')) return input;
  try { return JSON.parse(text); } catch { throw new Error('sources looks like JSON but could not be read; send it as an array.'); }
}

function normalizeOneSource(item: unknown, index: number): NoteSource {
  if (!item || typeof item !== 'object' || Array.isArray(item)) {
    throw new Error(`sources[${index}] must be an object with at least a url.`);
  }
  const raw = item as Record<string, unknown>;
  let explicitKind: SourceKind | undefined;
  if (raw.kind !== undefined && raw.kind !== null && raw.kind !== '') {
    if (typeof raw.kind !== 'string' || !SOURCE_KINDS.includes(raw.kind as SourceKind)) {
      throw new Error(`sources[${index}].kind must be one of ${SOURCE_KINDS.join(', ')}.`);
    }
    explicitKind = raw.kind as SourceKind;
  }

  const { url, inferredKind } = normalizeSourceUrl(raw.url, explicitKind);
  const kind: SourceKind = explicitKind ?? inferredKind;

  let status: SourceStatus = 'cited';
  if (raw.status !== undefined && raw.status !== null && raw.status !== '') {
    if (typeof raw.status !== 'string' || !SOURCE_STATUSES.includes(raw.status as SourceStatus)) {
      throw new Error(`sources[${index}].status must be "cited" or "unread".`);
    }
    status = raw.status as SourceStatus;
  }

  const source: NoteSource = { url, kind, status };

  if (raw.title !== undefined && raw.title !== null && raw.title !== '') {
    if (typeof raw.title !== 'string') throw new Error(`sources[${index}].title must be text.`);
    const title = oneLine(raw.title, MAX_SOURCE_TITLE);
    if (title) source.title = title;
  }

  if (raw.quote !== undefined && raw.quote !== null && raw.quote !== '') {
    if (typeof raw.quote !== 'string') throw new Error(`sources[${index}].quote must be text.`);
    const quote = oneLine(raw.quote, MAX_SOURCE_QUOTE);
    if (quote) source.quote = quote;
  }

  if (raw.sha256 !== undefined && raw.sha256 !== null && raw.sha256 !== '') {
    const sha = typeof raw.sha256 === 'string' ? raw.sha256.trim().toLowerCase() : '';
    if (!SHA256.test(sha)) {
      throw new Error(`sources[${index}].sha256 must be a 64-character lowercase hex SHA-256.`);
    }
    source.sha256 = sha;
  }

  return source;
}

/**
 * Validates and normalizes the `sources` array on write.
 * Returns undefined when absent or empty; throws a readable Error when malformed.
 * Deduplicates repeated canonical URLs (keeping the first).
 */
export function normalizeNoteSources(input: unknown): NoteSource[] | undefined {
  if (input === undefined || input === null) return undefined;
  const parsed = parseArrayText(input);
  if (!Array.isArray(parsed)) throw new Error('sources must be an array of source objects.');
  if (parsed.length === 0) return undefined;
  if (parsed.length > MAX_SOURCES) {
    throw new Error(`sources may hold at most ${MAX_SOURCES} items per note.`);
  }
  const out: NoteSource[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < parsed.length; i++) {
    const normalized = normalizeOneSource(parsed[i], i);
    const key = normalized.url.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(normalized);
  }
  return out.length ? out : undefined;
}

/**
 * Defense-in-depth read validator for `entry.sources` on stored records (including author-owned
 * TinyCloud records). Never throws; silently skips any malformed or unsafe source items.
 */
export function sourcesOf(entry: Pick<JournalEntry, 'sources'>): NoteSource[] {
  if (!Array.isArray(entry.sources) || entry.sources.length === 0) return [];
  const out: NoteSource[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < Math.min(entry.sources.length, MAX_SOURCES); i++) {
    try {
      const normalized = normalizeOneSource(entry.sources[i], i);
      const key = normalized.url.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(normalized);
    } catch {
      // Skip malformed/unsafe source records on read.
    }
  }
  return out;
}

export interface SourceFilter {
  /** Normalized canonical URL (when parseable) and raw lowercase needle for host/ID/hash matching. */
  normalizedUrl?: string;
  needle?: string;
  status?: SourceStatus;
}

/** Parses `source` and `source_status` search/query parameters. Throws on invalid `source_status`. */
export function parseSourceFilter(input: { source?: unknown; sourceStatus?: unknown }): SourceFilter | undefined {
  let normalizedUrl: string | undefined;
  let needle: string | undefined;
  let status: SourceStatus | undefined;

  if (input.source !== undefined && input.source !== null && input.source !== '') {
    if (typeof input.source !== 'string') throw new Error('source filter must be a string.');
    const raw = input.source.trim();
    if (raw) {
      needle = raw.toLowerCase();
      try {
        normalizedUrl = normalizeSourceUrl(raw).url;
      } catch {
        // Also try prefixing https:// for bare domains/paths like "github.com/owner/repo" or "arxiv.org/abs/2401.01234"
        if (!/^[a-z][a-z0-9+.-]*:/i.test(raw) && raw.includes('.')) {
          try { normalizedUrl = normalizeSourceUrl(`https://${raw}`).url; } catch { /* fall back to substring needle */ }
        }
      }
    }
  }

  if (input.sourceStatus !== undefined && input.sourceStatus !== null && input.sourceStatus !== '') {
    if (typeof input.sourceStatus !== 'string' || !SOURCE_STATUSES.includes(input.sourceStatus as SourceStatus)) {
      throw new Error('source_status must be "cited" or "unread".');
    }
    status = input.sourceStatus as SourceStatus;
  }

  if (!normalizedUrl && !needle && !status) return undefined;
  return { normalizedUrl, needle, status };
}

function sourceMatchesOne(source: NoteSource, filter: SourceFilter): boolean {
  if (filter.status && source.status !== filter.status) return false;
  if (!filter.normalizedUrl && !filter.needle) return true;

  const urlLower = source.url.toLowerCase();
  if (filter.normalizedUrl) {
    const targetLower = filter.normalizedUrl.toLowerCase();
    if (urlLower === targetLower) return true;
    // Allow searching a GitHub repo root to match citations to deep files/PRs inside that repo.
    if (isNormalLink('repo', filter.normalizedUrl) && urlLower.startsWith(`${targetLower}/`)) return true;
    return false;
  }

  if (filter.needle) {
    if (urlLower.includes(filter.needle)) return true;
    if (source.sha256 && source.sha256.startsWith(filter.needle)) return true;
    if (source.title && source.title.toLowerCase().includes(filter.needle)) return true;
  }
  return false;
}

/** True when `entry` has at least one valid source matching `filter`. */
export function matchesSourceFilter(entry: Pick<JournalEntry, 'sources'>, filter: SourceFilter): boolean {
  const sources = sourcesOf(entry);
  if (sources.length === 0) return false;
  return sources.some(s => sourceMatchesOne(s, filter));
}

/** Formats sources for agent-readable text (e.g. `router_get_entry` and `router_search`). */
export function formatSourcesText(sources: NoteSource[], opts: { verbose?: boolean } = {}): string {
  if (sources.length === 0) return '';
  if (!opts.verbose) {
    const shown = sources.slice(0, 4).map(s => {
      const tag = s.status === 'unread' ? `${s.kind}, unread` : s.kind;
      const label = s.title ? `${s.title} (${s.url})` : s.url;
      return `[${tag}] ${label}`;
    });
    const more = sources.length > 4 ? ` (+${sources.length - 4} more)` : '';
    return `\nSources: ${shown.join('; ')}${more}`;
  }
  const lines = sources.map(s => {
    const meta = [s.kind, s.status === 'unread' ? 'unread' : ''].filter(Boolean).join(', ');
    const head = s.title ? `  - [${meta}] ${s.title} — ${s.url}` : `  - [${meta}] ${s.url}`;
    const extra: string[] = [];
    if (s.sha256) extra.push(`sha256:${s.sha256.slice(0, 12)}`);
    if (s.quote) extra.push(`quote: "${s.quote}"`);
    return extra.length ? `${head}\n    ${extra.join(' · ')}` : head;
  });
  return `\n\nSources (${sources.length}):\n${lines.join('\n')}`;
}

/**
 * Links on a trace pointer: the public GitHub repository a post's session worked in, and the papers it opened.
 *
 * The author's capture script finds them in the session behind a post and checks, with an unauthenticated
 * request, that each repository is public. Router checks again before storing one, the same way, and drops a
 * repository it cannot confirm. Only two kinds exist, and each URL must already be in its normal form:
 *   repo   https://github.com/<owner>/<name>
 *   paper  https://arxiv.org/abs/<id>, https://doi.org/<doi>, or a paper page on a short list of hosts
 * The plugin's own copy of these rules is in plugins/teleport-router/scripts/trace-lib.mjs; trace-links.test.ts
 * checks that the two agree.
 */
export type TraceLinkKind = 'repo' | 'paper';
export interface TraceLink { kind: TraceLinkKind; url: string }

export const MAX_REPOS = 2;
export const MAX_PAPERS = 6;
const MAX_URL = 300;

const REPO = /^https:\/\/github\.com\/([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9._-]{1,100})$/;
const PAPERS = [
  /^https:\/\/arxiv\.org\/abs\/(?:\d{4}\.\d{4,5}|[a-z-]{2,20}(?:\.[A-Z]{2})?\/\d{7})$/,
  /^https:\/\/doi\.org\/10\.\d{4,9}\/[-._;()/:A-Za-z0-9]{1,200}$/,
  /^https:\/\/openreview\.net\/forum\?id=[A-Za-z0-9_-]{5,40}$/,
  /^https:\/\/aclanthology\.org\/[A-Za-z0-9][A-Za-z0-9.-]{2,60}[A-Za-z0-9]$/,
  /^https:\/\/www\.(?:biorxiv|medrxiv)\.org\/content\/10\.1101\/(?:\d{4}\.\d{2}\.\d{2}\.)?\d{6,9}(?:v\d{1,3})?$/,
  /^https:\/\/www\.semanticscholar\.org\/paper\/[0-9a-f]{40}$/,
  /^https:\/\/pubmed\.ncbi\.nlm\.nih\.gov\/\d{1,9}$/,
  /^https:\/\/pmc\.ncbi\.nlm\.nih\.gov\/articles\/PMC\d{1,9}$/,
  /^https:\/\/proceedings\.mlr\.press\/v\d{1,4}\/[A-Za-z0-9_-]{1,80}\.html$/,
  /^https:\/\/(?:papers\.nips\.cc|proceedings\.neurips\.cc)\/paper(?:_files)?\/(?:paper\/)?\d{4}\/(?:hash|file)\/[A-Za-z0-9_.-]{1,120}$/,
];

/** Whether `url` is a link of this kind, in its normal form. */
export function isNormalLink(kind: unknown, url: unknown): boolean {
  if (typeof url !== 'string' || url.length > MAX_URL) return false;
  if (kind === 'repo') {
    const m = REPO.exec(url);
    return !!m && m[2] !== '.' && m[2] !== '..' && !/\.git$/i.test(m[2]);
  }
  return kind === 'paper' && PAPERS.some(p => p.test(url));
}

export class TraceLinkError extends Error {}

/**
 * Checks a `links` array as sent by an author's script. Throws on anything that is not exactly the expected shape:
 * other kinds or fields, URLs not in normal form, repeats, more than the caps. Returns the links unchanged.
 */
export function validateLinks(input: unknown): TraceLink[] {
  if (!Array.isArray(input)) throw new TraceLinkError('links must be an array.');
  if (input.length > MAX_REPOS + MAX_PAPERS) throw new TraceLinkError(`links may hold at most ${MAX_REPOS} repositories and ${MAX_PAPERS} papers.`);
  const out: TraceLink[] = [], seen = new Set<string>();
  for (const item of input) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new TraceLinkError('Each link must be an object with kind and url.');
    const keys = Object.keys(item);
    if (keys.length !== 2 || !keys.includes('kind') || !keys.includes('url')) throw new TraceLinkError('Each link must have exactly kind and url.');
    const { kind, url } = item as Record<string, unknown>;
    if (kind !== 'repo' && kind !== 'paper') throw new TraceLinkError('A link\'s kind must be repo or paper.');
    if (!isNormalLink(kind, url)) throw new TraceLinkError(`Not an accepted ${kind} link.`);
    const key = (url as string).toLowerCase();
    if (seen.has(key)) throw new TraceLinkError('links holds the same URL twice.');
    seen.add(key);
    out.push({ kind, url: url as string });
  }
  if (out.filter(l => l.kind === 'repo').length > MAX_REPOS) throw new TraceLinkError(`links may hold at most ${MAX_REPOS} repositories.`);
  if (out.filter(l => l.kind === 'paper').length > MAX_PAPERS) throw new TraceLinkError(`links may hold at most ${MAX_PAPERS} papers.`);
  return out;
}

/** Answers whether a repository link is public. Must resolve false, never throw, when it cannot tell. */
export type PublicRepoCheck = (url: string) => Promise<boolean>;

/**
 * GitHub's own answer, asked without any credential: public only on HTTP 200 with "private": false. Answers are
 * remembered for a while, since an unauthenticated caller may ask 60 times an hour; once GitHub says the limit is
 * reached, nothing more is asked until it resets. Repository names that are not confirmed are not logged.
 */
export function githubPublicRepoCheck({ fetchImpl = fetch, now = Date.now, publicTtlMs = 24 * 3600_000, otherTtlMs = 10 * 60_000 } = {}): PublicRepoCheck {
  const cache = new Map<string, { public: boolean; until: number }>();
  let pausedUntil = 0;
  return async url => {
    const m = REPO.exec(url);
    if (!m || !isNormalLink('repo', url)) return false;
    const key = `${m[1]}/${m[2]}`.toLowerCase();
    const known = cache.get(key);
    if (known && known.until > now()) return known.public;
    if (pausedUntil > now()) return false;
    try {
      const r = await fetchImpl(`https://api.github.com/repos/${m[1]}/${m[2]}`, {
        headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'link-check' }, redirect: 'manual', signal: AbortSignal.timeout(8000) });
      if ((r.status === 403 || r.status === 429) && r.headers.get('x-ratelimit-remaining') === '0') {
        const reset = Number(r.headers.get('x-ratelimit-reset')) * 1000;
        pausedUntil = reset > now() ? Math.min(reset, now() + 3600_000) : now() + 15 * 60_000;
        return false;
      }
      const data: any = r.status === 200 ? await r.json().catch(() => null) : null;
      const ok = r.status === 200 && data?.private === false && typeof data?.full_name === 'string' && data.full_name.toLowerCase() === key;
      if (cache.size > 5000) cache.clear();
      cache.set(key, { public: ok, until: now() + (ok ? publicTtlMs : otherTtlMs) });
      return ok;
    } catch { return false; }
  };
}

/** Keeps the papers, and the repositories `publicRepo` confirms. Never throws. */
export async function confirmLinks(links: TraceLink[], publicRepo?: PublicRepoCheck): Promise<{ kept: TraceLink[]; dropped: number }> {
  const kept: TraceLink[] = [];
  let dropped = 0;
  for (const link of links) {
    if (link.kind === 'paper') { kept.push(link); continue; }
    const ok = publicRepo ? await publicRepo(link.url).catch(() => false) : false;
    if (ok) kept.push(link); else dropped++;
  }
  return { kept, dropped };
}

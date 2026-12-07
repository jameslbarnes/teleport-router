import { describe, it, expect } from 'vitest';
import { randomBytes } from 'node:crypto';
import {
  normalizeSourceUrl, normalizeNoteSources, sourcesOf, parseSourceFilter,
  matchesSourceFilter, formatSourcesText, isPrivateOrInternalUrl, MAX_SOURCES,
} from './note-sources.js';
import { isNormalLink } from './trace-links.js';
import { MemoryStorage, type JournalEntry } from './storage.js';
import { recordCodec, type RecordContext } from './author-records.js';

const SHA_A = 'a'.repeat(64);
const SHA_B = '0123456789abcdef'.repeat(4);

describe('note-sources URL normalization and SSRF/scheme rejection', () => {
  it('normalizes all 10 paper hosts consistently with trace-links and supports shorthand', () => {
    const cases: Array<[string, string]> = [
      ['https://arxiv.org/pdf/2401.01234v3.pdf', 'https://arxiv.org/abs/2401.01234'],
      ['http://export.arxiv.org/abs/2401.01234?context=cs#abstract', 'https://arxiv.org/abs/2401.01234'],
      ['arxiv:2312.11805v2', 'https://arxiv.org/abs/2312.11805'],
      ['https://dx.doi.org/10.1038/nature14539.', 'https://doi.org/10.1038/nature14539'],
      ['doi:10.1145/3292500.3330701', 'https://doi.org/10.1145/3292500.3330701'],
      ['https://openreview.net/pdf?id=abcDEF123&noteId=zz', 'https://openreview.net/forum?id=abcDEF123'],
      ['https://aclanthology.org/2023.acl-long.12.pdf', 'https://aclanthology.org/2023.acl-long.12'],
      ['https://www.biorxiv.org/content/10.1101/2023.01.05.522909v1.full.pdf', 'https://www.biorxiv.org/content/10.1101/2023.01.05.522909v1'],
      ['https://medrxiv.org/content/10.1101/2021.02.03.21250974v2.full', 'https://www.medrxiv.org/content/10.1101/2021.02.03.21250974v2'],
      ['https://www.semanticscholar.org/paper/Attention-is-All-you-Need/' + 'b'.repeat(40), 'https://www.semanticscholar.org/paper/' + 'b'.repeat(40)],
      ['https://pubmed.ncbi.nlm.nih.gov/12345678/', 'https://pubmed.ncbi.nlm.nih.gov/12345678'],
      ['https://www.ncbi.nlm.nih.gov/pmc/articles/PMC1234567/', 'https://pmc.ncbi.nlm.nih.gov/articles/PMC1234567'],
      ['https://proceedings.mlr.press/v202/smith23a/smith23a.pdf', 'https://proceedings.mlr.press/v202/smith23a.html'],
      ['https://proceedings.neurips.cc/paper_files/paper/2023/hash/abc123-Abstract-Conference.html', 'https://proceedings.neurips.cc/paper_files/paper/2023/hash/abc123-Abstract-Conference.html'],
    ];
    for (const [raw, expected] of cases) {
      const normalized = normalizeSourceUrl(raw);
      expect(normalized, raw).toEqual({ url: expected, inferredKind: 'paper' });
      expect(isNormalLink('paper', normalized.url), normalized.url).toBe(true);
    }
  });

  it('normalizes GitHub repositories and deep links', () => {
    expect(normalizeSourceUrl('https://github.com/Octo-Org/Hello.World.git')).toEqual({
      url: 'https://github.com/Octo-Org/Hello.World', inferredKind: 'repo',
    });
    expect(normalizeSourceUrl('git@github.com:octo/thing.git')).toEqual({
      url: 'https://github.com/octo/thing', inferredKind: 'repo',
    });
    expect(normalizeSourceUrl('ssh://git@github.com/octo/thing.git')).toEqual({
      url: 'https://github.com/octo/thing', inferredKind: 'repo',
    });
    expect(normalizeSourceUrl('https://www.github.com/octo/thing/blob/main/README.md#top')).toEqual({
      url: 'https://github.com/octo/thing/blob/main/README.md', inferredKind: 'repo',
    });
    expect(isNormalLink('repo', normalizeSourceUrl('git@github.com:octo/thing.git').url)).toBe(true);
  });

  it('normalizes general public https pages, datasets, artifacts and note references', () => {
    expect(normalizeSourceUrl('https://Example.COM/docs/policy/?utm_source=x&fbclid=1&page=2#sec')).toEqual({
      url: 'https://example.com/docs/policy?page=2', inferredKind: 'web',
    });
    expect(normalizeSourceUrl('https://huggingface.co/datasets/org/my-data/')).toEqual({
      url: 'https://huggingface.co/datasets/org/my-data', inferredKind: 'dataset',
    });
    expect(normalizeSourceUrl('https://zenodo.org/records/1234567')).toEqual({
      url: 'https://zenodo.org/records/1234567', inferredKind: 'dataset',
    });
    expect(normalizeSourceUrl('tinycloud://space_1/artifacts/universities.csv')).toEqual({
      url: 'tinycloud://space_1/artifacts/universities.csv', inferredKind: 'artifact',
    });
    expect(normalizeSourceUrl('group://research-lab/datasets/v1.json')).toEqual({
      url: 'group://research-lab/datasets/v1.json', inferredKind: 'artifact',
    });
    expect(normalizeSourceUrl('note:m5abc123-x7y8z9')).toEqual({
      url: 'router://note/m5abc123-x7y8z9', inferredKind: 'note',
    });
    expect(normalizeSourceUrl('m5abc123-x7y8z9', 'note')).toEqual({
      url: 'router://note/m5abc123-x7y8z9', inferredKind: 'note',
    });
    expect(normalizeSourceUrl('https://router.teleport.computer/e/m5abc123-x7y8z9')).toEqual({
      url: 'https://router.teleport.computer/e/m5abc123-x7y8z9', inferredKind: 'note',
    });
  });

  it('rejects unsafe schemes, credentials, non-443 ports, traversal, and internal/private IPs', () => {
    const rejected = [
      'javascript:alert(1)',
      'JAVASCRIPT:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'vbscript:msgbox(1)',
      'file:///etc/passwd',
      'ftp://example.com/file.csv',
      'http://example.com/not-https',
      'https://localhost/admin',
      'https://sub.localhost/admin',
      'https://127.0.0.1/secret',
      'https://127.0.0.2/secret',
      'https://10.0.0.1/internal',
      'https://172.16.5.4/internal',
      'https://192.168.1.1/router',
      'https://169.254.169.254/latest/meta-data/',
      'https://100.64.0.1/tailscale',
      'https://0.0.0.0/',
      'https://[::1]/secret',
      'https://[fe80::1]/secret',
      'https://[fc00::1]/secret',
      'https://[::ffff:127.0.0.1]/secret',
      'https://metadata/computeMetadata',
      'https://printer.local/status',
      'https://service.internal/api',
      'https://user:pass@example.com/private',
      'https://example.com:8443/port',
      'https://example.com/"onmouseover="alert(1)',
      'https://example.com/has space',
      'tinycloud://space/../escape',
      'group://bad_group_slug/file.csv',
      'group://lab/../escape',
      'router://note/../bad',
    ];
    for (const url of rejected) {
      expect(() => normalizeSourceUrl(url), url).toThrow();
    }
    expect(isPrivateOrInternalUrl('https://100.100.100.100/')).toBe(true);
    expect(isPrivateOrInternalUrl('https://1.1.1.1/')).toBe(false);
    expect(isPrivateOrInternalUrl('https://arxiv.org/abs/2401.01234')).toBe(false);
  });
});

describe('normalizeNoteSources, sourcesOf and source filtering', () => {
  it('validates, deduplicates, defaults status to cited, and sanitizes title/quote', () => {
    const normalized = normalizeNoteSources([
      {
        url: 'https://arxiv.org/pdf/2401.01234v2.pdf',
        title: 'Line 1\nLine 2\t  extra',
        quote: 'Quoted\r\nverbatim\u0007 excerpt.',
        sha256: SHA_A.toUpperCase(),
      },
      // Duplicate canonical URL should be deduplicated
      { url: 'https://arxiv.org/abs/2401.01234', title: 'Duplicate' },
      { url: 'https://example.org/report', status: 'unread', kind: 'artifact', sha256: SHA_B },
    ]);
    expect(normalized).toEqual([
      {
        url: 'https://arxiv.org/abs/2401.01234',
        kind: 'paper',
        status: 'cited',
        title: 'Line 1 Line 2 extra',
        quote: 'Quoted verbatim excerpt.',
        sha256: SHA_A,
      },
      {
        url: 'https://example.org/report',
        kind: 'artifact',
        status: 'unread',
        sha256: SHA_B,
      },
    ]);
  });

  it('accepts JSON-stringified arrays from older MCP clients and enforces caps/validation', () => {
    const parsed = normalizeNoteSources(JSON.stringify([{ url: 'https://example.org/a' }]));
    expect(parsed).toEqual([{ url: 'https://example.org/a', kind: 'web', status: 'cited' }]);
    expect(normalizeNoteSources([])).toBeUndefined();
    expect(normalizeNoteSources(undefined)).toBeUndefined();

    const tooMany = Array.from({ length: MAX_SOURCES + 1 }, (_, i) => ({ url: `https://example.org/${i}` }));
    expect(() => normalizeNoteSources(tooMany)).toThrow(/at most 20/);
    expect(() => normalizeNoteSources([{ url: 'https://example.org/a', kind: 'blog' }])).toThrow(/kind/);
    expect(() => normalizeNoteSources([{ url: 'https://example.org/a', status: 'maybe' }])).toThrow(/status/);
    expect(() => normalizeNoteSources([{ url: 'https://example.org/a', sha256: 'not-a-hash' }])).toThrow(/sha256/);
  });

  it('re-validates stored records on read and drops tampered/unsafe entries without throwing', () => {
    const tampered = {
      sources: [
        { url: 'javascript:alert(1)', kind: 'web', status: 'cited' },
        { url: 'https://127.0.0.1/secret', kind: 'web', status: 'cited' },
        { url: 'https://arxiv.org/pdf/2401.01234v2.pdf', kind: 'paper', title: 'Safe\nPaper' },
      ],
    } as unknown as JournalEntry;
    expect(sourcesOf(tampered)).toEqual([
      { url: 'https://arxiv.org/abs/2401.01234', kind: 'paper', status: 'cited', title: 'Safe Paper' },
    ]);
  });

  it('filters notes by normalized source URL, repo prefix, sha256, and source_status', () => {
    const entryA = {
      sources: normalizeNoteSources([
        { url: 'https://arxiv.org/abs/2401.01234', status: 'cited', title: 'Scaling Study', sha256: SHA_B },
        { url: 'https://github.com/org/repo/blob/main/eval.py', status: 'unread' },
      ]),
    };
    const entryB = {
      sources: normalizeNoteSources([
        { url: 'https://example.org/other', status: 'unread' },
      ]),
    };

    // Normalized arXiv PDF URL finds stored /abs/ URL
    const paperFilter = parseSourceFilter({ source: 'https://arxiv.org/pdf/2401.01234v3.pdf' })!;
    expect(matchesSourceFilter(entryA, paperFilter)).toBe(true);
    expect(matchesSourceFilter(entryB, paperFilter)).toBe(false);

    // GitHub repo root filter matches deep file citation in that repo
    const repoFilter = parseSourceFilter({ source: 'github.com/org/repo' })!;
    expect(matchesSourceFilter(entryA, repoFilter)).toBe(true);

    // Combined source + status filter
    expect(matchesSourceFilter(entryA, parseSourceFilter({ source: 'arxiv:2401.01234', sourceStatus: 'cited' })!)).toBe(true);
    expect(matchesSourceFilter(entryA, parseSourceFilter({ source: 'arxiv:2401.01234', sourceStatus: 'unread' })!)).toBe(false);
    expect(matchesSourceFilter(entryA, parseSourceFilter({ sourceStatus: 'unread' })!)).toBe(true);
    expect(matchesSourceFilter(entryB, parseSourceFilter({ sourceStatus: 'cited' })!)).toBe(false);

    // SHA-256 prefix match
    expect(matchesSourceFilter(entryA, parseSourceFilter({ source: SHA_B.slice(0, 12) })!)).toBe(true);
    expect(() => parseSourceFilter({ sourceStatus: 'bogus' })).toThrow(/source_status/);

    expect(formatSourcesText(entryA.sources!, { verbose: true })).toContain('sha256:0123456789ab');
  });

  it('round-trips sources through MemoryStorage and encrypted TinyCloud author records', async () => {
    const sources = normalizeNoteSources([
      { url: 'https://arxiv.org/abs/2401.01234', title: 'Attention', quote: 'Short excerpt', sha256: SHA_A, status: 'cited' },
      { url: 'tinycloud://space1/snapshots/table.csv', kind: 'artifact', status: 'unread', sha256: SHA_B },
    ]);
    const storage = new MemoryStorage();
    const saved = await storage.addEntry({
      pseudonym: 'Bright Pine#123456',
      handle: 'alice',
      client: 'code',
      content: 'Summary of study.',
      timestamp: Date.now(),
      sources,
    });
    const loaded = await storage.getEntry(saved.id);
    expect(loaded?.sources).toEqual(sources);

    const codec = recordCodec(randomBytes(32), randomBytes(32));
    const ctx: RecordContext = { ownerDid: 'did:pkh:eip155:1:0x1111111111111111111111111111111111111111', space: 'sp1', prefix: 'router/' };
    const encoded = codec.encode(ctx, 'posts', saved);
    const decoded = codec.decode(encoded, ctx, 'posts', saved.id) as JournalEntry;
    expect(decoded.sources).toEqual(sources);
    expect(sourcesOf(decoded)).toEqual(sources);
  });
});

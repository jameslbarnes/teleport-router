import { describe, it, expect } from 'vitest';
import { validateLinks, isNormalLink, githubPublicRepoCheck, confirmLinks, TraceLinkError } from './trace-links.js';
// @ts-ignore: the plugin's script has no type declarations
import { normaliseLink, paperUrl, githubRepos } from '../../plugins/teleport-router/scripts/trace-lib.mjs';

// Router's side of pointer links: what it accepts, and its own check that a repository is public.
const repo = (url: string) => ({ kind: 'repo', url });
const paper = (url: string) => ({ kind: 'paper', url });

function fakeGitHub(answers: Record<string, { status: number; body?: unknown; headers?: Record<string, string> } | 'network'>) {
  const calls: { url: string; init: any }[] = [];
  const fetchImpl = (async (url: string, init: any) => {
    calls.push({ url, init });
    const a = answers[url.replace('https://api.github.com/repos/', '')];
    if (!a || a === 'network') throw new Error('network down');
    return new Response(a.body === undefined ? '' : JSON.stringify(a.body), { status: a.status, headers: a.headers });
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

describe('validateLinks', () => {
  it('accepts the normal forms of both kinds', () => {
    const links = [repo('https://github.com/octo-org/hello.world'), paper('https://arxiv.org/abs/2401.01234'), paper('https://arxiv.org/abs/hep-th/9901001'),
      paper('https://doi.org/10.1145/3292500.3330701'), paper('https://openreview.net/forum?id=abcDEF123'), paper('https://aclanthology.org/2023.acl-long.12')];
    expect(validateLinks(links)).toEqual(links);
    for (const url of ['https://www.biorxiv.org/content/10.1101/2023.01.05.522909v1', 'https://www.semanticscholar.org/paper/' + 'a'.repeat(40),
      'https://pubmed.ncbi.nlm.nih.gov/12345678', 'https://pmc.ncbi.nlm.nih.gov/articles/PMC1234567', 'https://proceedings.mlr.press/v202/smith23a.html',
      'https://proceedings.neurips.cc/paper_files/paper/2023/hash/abc123-Abstract-Conference.html', 'https://papers.nips.cc/paper/2020/file/abc-Paper.pdf'])
      expect(isNormalLink('paper', url), url).toBe(true);
  });

  it('refuses other kinds, other fields, other hosts and addresses not in normal form', () => {
    const bad: unknown[] = [
      'not an array', [{ kind: 'site', url: 'https://example.com/' }], [{ kind: 'paper', url: 'https://example.com/paper.pdf' }],
      [{ kind: 'paper', url: 'https://arxiv.org/abs/2401.01234', note: 'x' }], [{ kind: 'paper' }], [null], ['https://arxiv.org/abs/2401.01234'],
      [paper('http://arxiv.org/abs/2401.01234')], [paper('https://arxiv.org/pdf/2401.01234')], [paper('https://arxiv.org/abs/2401.01234v2')],
      [paper('https://arxiv.org/abs/2401.01234?context=cs')], [paper('https://arxiv.org/abs/2401.01234#x')], [paper('javascript:alert(1)')],
      [repo('https://github.com/o/n.git')], [repo('https://github.com/o/n/pull/1')], [repo('https://github.com/o')], [repo('https://gist.github.com/o/n')],
      [repo('https://github.com/-o/n')], [repo('https://github.com/o/..')], [repo('https://arxiv.org/abs/2401.01234')], [paper('https://github.com/o/n')],
      [paper('https://doi.org/' + '10.1000/' + 'x'.repeat(400))],
      [paper('https://arxiv.org/abs/2401.01234'), paper('https://arxiv.org/abs/2401.01234')],
      [repo('https://github.com/a/b'), repo('https://github.com/a/c'), repo('https://github.com/a/d')],
      Array.from({ length: 7 }, (_, i) => paper(`https://arxiv.org/abs/2401.0123${i}`)),
    ];
    for (const input of bad) expect(() => validateLinks(input), JSON.stringify(input).slice(0, 120)).toThrow(TraceLinkError);
  });

  it('accepts exactly what the plugin produces, and the plugin produces nothing the server refuses', () => {
    const raw = ['https://arxiv.org/pdf/2401.01234v3.pdf', 'http://export.arxiv.org/abs/2401.01234', 'https://www.arxiv.org/html/2312.11805v2#S3', 'https://arxiv.org/abs/math.GT/0309136',
      'https://dx.doi.org/10.1038/nature14539.', 'https://doi.org/10.1016/S0140-6736(20)30183-5)', 'https://openreview.net/pdf?id=abcDEF123&noteId=zz', 'https://aclanthology.org/2023.acl-long.12.pdf',
      'https://www.biorxiv.org/content/10.1101/2023.01.05.522909v1.full.pdf', 'https://medrxiv.org/content/10.1101/2021.02.03.21250974v2.full',
      'https://www.semanticscholar.org/paper/Attention-is-All-you-Need-Vaswani/' + 'b'.repeat(40), 'https://pubmed.ncbi.nlm.nih.gov/12345678/',
      'https://www.ncbi.nlm.nih.gov/pmc/articles/PMC1234567/', 'https://proceedings.mlr.press/v202/smith23a/smith23a.pdf',
      'https://proceedings.neurips.cc/paper_files/paper/2023/hash/abc123-Abstract-Conference.html', 'https://github.com/Octo-Org/Hello.World.git',
      'git@github.com:octo/thing.git', 'https://www.github.com/octo/thing/tree/main/src?x=1'];
    for (const r of raw) {
      const link = normaliseLink(r);
      expect(link, r).not.toBeNull();
      expect(isNormalLink(link.kind, link.url), `${r} -> ${link.url}`).toBe(true);
    }
    expect(normaliseLink('https://arxiv.org/pdf/2401.01234v3.pdf').url).toBe('https://arxiv.org/abs/2401.01234');
    expect(normaliseLink('https://openreview.net/pdf?id=abcDEF123&noteId=zz').url).toBe('https://openreview.net/forum?id=abcDEF123');
    expect(normaliseLink('https://doi.org/10.1016/S0140-6736(20)30183-5)').url).toBe('https://doi.org/10.1016/S0140-6736(20)30183-5');
    expect(normaliseLink('https://github.com/Octo-Org/Hello.World.git').url).toBe('https://github.com/Octo-Org/Hello.World');
    for (const r of ['https://example.com/paper.pdf', 'https://arxiv.org/list/cs.AI/recent', 'https://scholar.google.com/scholar?q=x', 'ftp://arxiv.org/abs/2401.01234',
      'https://arxiv.org.evil.example/abs/2401.01234', 'https://gist.github.com/o/n', 'https://api.github.com/repos/o/n', 'https://github.com/settings/tokens',
      'https://raw.githubusercontent.com/o/n/main/x', 'https://user:pw@arxiv.org/abs/2401.01234', 'https://openreview.net/group?id=ICLR.cc'])
      expect(normaliseLink(r), r).toBeNull();
    expect(paperUrl('https://arxiv.org/abs/2401.01234?context=cs.LG#abstract')).toBe('https://arxiv.org/abs/2401.01234');
    expect(githubRepos('To github.com:octo/thing.git\n   abc..def  main -> main')).toEqual(['https://github.com/octo/thing']);
  });
});

describe('Router\'s own check that a repository is public', () => {
  it('counts only HTTP 200 with "private": false, asks without credentials, and remembers answers', async () => {
    const gh = fakeGitHub({ 'octo/pub': { status: 200, body: { full_name: 'octo/pub', private: false } }, 'octo/priv': { status: 200, body: { full_name: 'octo/priv', private: true } },
      'octo/gone': { status: 404, body: { message: 'Not Found' } }, 'octo/odd': { status: 200, body: { full_name: 'other/name', private: false } }, 'octo/down': 'network' });
    const check = githubPublicRepoCheck({ fetchImpl: gh.fetchImpl });
    expect(await check('https://github.com/octo/pub')).toBe(true);
    for (const name of ['priv', 'gone', 'odd', 'down']) expect(await check(`https://github.com/octo/${name}`), name).toBe(false);
    expect(await check('https://github.com/octo/pub.git')).toBe(false);
    expect(await check('https://github.com/octo/pub')).toBe(true);
    expect(gh.calls.filter(c => c.url.endsWith('/octo/pub'))).toHaveLength(1);
    for (const c of gh.calls) {
      const headers = Object.fromEntries(Object.entries(c.init.headers).map(([k, v]) => [k.toLowerCase(), v]));
      expect(headers).not.toHaveProperty('authorization');
      expect(headers['user-agent']).toBe('link-check');
    }
  });

  it('stops asking once GitHub says the anonymous limit is reached', async () => {
    let t = 1_000_000;
    const gh = fakeGitHub({ 'octo/a': { status: 403, body: {}, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(Math.floor((t + 600_000) / 1000)) } },
      'octo/b': { status: 200, body: { full_name: 'octo/b', private: false } } });
    const check = githubPublicRepoCheck({ fetchImpl: gh.fetchImpl, now: () => t });
    expect(await check('https://github.com/octo/a')).toBe(false);
    expect(await check('https://github.com/octo/b')).toBe(false);
    expect(gh.calls).toHaveLength(1);
    t += 601_000;
    expect(await check('https://github.com/octo/b')).toBe(true);
  });

  it('keeps papers and drops a repository it cannot confirm, without failing', async () => {
    const links = [repo('https://github.com/octo/pub'), repo('https://github.com/octo/priv'), paper('https://arxiv.org/abs/2401.01234')] as any;
    expect(await confirmLinks(links, async url => url.endsWith('/pub'))).toEqual({ kept: [links[0], links[2]], dropped: 1 });
    expect(await confirmLinks(links, async () => { throw new Error('x'); })).toEqual({ kept: [links[2]], dropped: 2 });
    expect(await confirmLinks(links)).toEqual({ kept: [links[2]], dropped: 2 });
  });
});

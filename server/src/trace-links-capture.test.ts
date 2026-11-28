import { describe, it, expect } from 'vitest';
// @ts-ignore: the plugin's script has no type declarations
import { linkCollector, repoChecker, resolveLinks, githubRepos } from '../../plugins/teleport-router/scripts/trace-lib.mjs';

// The capture script's side of pointer links: which links in a session count, and that only public repositories
// are ever sent. Synthetic session lines only.
let n = 0;
const assistant = (...content: unknown[]) => JSON.stringify({ type: 'assistant', sessionId: 's1', cwd: '/work/synthetic', message: { role: 'assistant', content } });
const user = (...content: unknown[]) => JSON.stringify({ type: 'user', sessionId: 's1', cwd: '/work/synthetic', message: { role: 'user', content } });
const use = (name: string, input: Record<string, unknown>, id = `t${++n}`) => ({ type: 'tool_use', id, name, input });
const result = (id: string, text: string, isError = false) => ({ type: 'tool_result', tool_use_id: id, content: text, ...(isError ? { is_error: true } : {}) });
const collect = (lines: string[]) => { const c = linkCollector(); for (const l of lines) c.push(l); return c.result(); };
const WRITE = 'mcp__plugin_teleport-router_router__router_write_entry';

function fakeGitHub(answers: Record<string, { status: number; body?: unknown; headers?: Record<string, string> } | 'network'>) {
  const calls: { url: string; init: any }[] = [];
  const fetchImpl = async (url: string, init: any) => {
    calls.push({ url, init });
    const a = answers[url.replace('https://api.github.com/repos/', '')];
    if (!a || a === 'network') throw new Error('network down');
    return new Response(a.body === undefined ? '' : JSON.stringify(a.body), { status: a.status, headers: a.headers });
  };
  return { fetchImpl, calls };
}
const pub = (full_name: string) => ({ status: 200, body: { full_name, private: false } });

describe('links in a post\'s slice', () => {
  it('counts papers the session opened and the post names, not ones it only saw', () => {
    const fetchCall = use('WebFetch', { url: 'https://arxiv.org/pdf/2401.00001v2.pdf', prompt: 'summarise' });
    const search = use('WebSearch', { query: 'attention papers' });
    const curl = use('Bash', { command: 'curl -sL "https://doi.org/10.1145/3292500.3330701" -o paper.html' });
    const helper = use('Agent', { subagent_type: 'web-fetch', prompt: 'Read https://openreview.net/forum?id=abcDEF123 and summarise it' });
    const other = use('Agent', { subagent_type: 'Explore', prompt: 'Look at https://arxiv.org/abs/2401.00099' });
    const browse = use('mcp__paseo__browser_navigate', { url: 'https://pubmed.ncbi.nlm.nih.gov/12345678/' });
    const failed = use(WRITE, { content: 'Draft citing https://arxiv.org/abs/2401.00077' });
    const write = use(WRITE, { content: 'Built on https://arxiv.org/abs/2401.00055 and an unrelated https://example.com/x' });
    const found = collect([
      user({ type: 'text', text: 'Please look at https://arxiv.org/abs/2401.00010' }),
      assistant({ type: 'text', text: 'I recall https://arxiv.org/abs/2401.00011 is relevant.' }, fetchCall, search),
      user(result(fetchCall.id, 'The page cites https://arxiv.org/abs/2401.00012 and https://doi.org/10.1000/xyz123'),
        result(search.id, 'Results: https://arxiv.org/abs/2401.00013 https://aclanthology.org/2023.acl-long.12')),
      assistant(curl, helper, other, browse),
      user(result(curl.id, '<html>see https://arxiv.org/abs/2401.00014</html>'), result(helper.id, 'It cites https://arxiv.org/abs/2401.00015'), result(other.id, 'ok'), result(browse.id, 'ok')),
      assistant(failed), user(result(failed.id, 'Invalid', true)),
      assistant(write), user(result(write.id, '{"entry_id":"e1"}')),
    ]);
    expect(found.papers).toEqual(['https://arxiv.org/abs/2401.00001', 'https://doi.org/10.1145/3292500.3330701', 'https://openreview.net/forum?id=abcDEF123',
      'https://pubmed.ncbi.nlm.nih.gov/12345678', 'https://arxiv.org/abs/2401.00055']);
    expect(found.repos).toEqual([]);
    expect(found.cwd).toBe('/work/synthetic');
  });

  it('finds the repository from git and gh commands and their output, not from other output', () => {
    const remote = use('Bash', { command: 'git remote -v' });
    const log = use('Bash', { command: 'git log --oneline -3' });
    const read = use('Read', { file_path: 'README.md' });
    const push = use('Bash', { command: 'git push -u origin feature' });
    const pr = use('Bash', { command: 'gh pr create --repo upstream-org/upstream --title x' });
    const fetchPage = use('WebFetch', { url: 'https://github.com/someone/else' });
    const found = collect([
      assistant(remote, log, read, fetchPage),
      user(result(remote.id, 'origin\tgit@github.com:octo/worked-in.git (fetch)\norigin\tgit@github.com:octo/worked-in.git (push)'),
        result(log.id, 'abc Merge https://github.com/other/merged-from'), result(read.id, 'See https://github.com/readme/mentioned'), result(fetchPage.id, 'page')),
      assistant(push, pr),
      user(result(push.id, 'To github.com:octo/worked-in.git\n * [new branch] feature -> feature'), result(pr.id, 'https://github.com/upstream-org/upstream/pull/7')),
    ]);
    expect(found.repos).toEqual(['https://github.com/octo/worked-in', 'https://github.com/upstream-org/upstream']);
    expect(found.papers).toEqual([]);
  });

  it('keeps at most six papers, without repeats', () => {
    const calls = Array.from({ length: 9 }, (_, i) => use('WebFetch', { url: `https://arxiv.org/abs/2401.0010${i % 8}` }));
    expect(collect([assistant(...calls)]).papers).toEqual(Array.from({ length: 6 }, (_, i) => `https://arxiv.org/abs/2401.0010${i}`));
  });

  it('reads a Codex session\'s folder and the papers its post names', () => {
    const meta = JSON.stringify({ type: 'session_meta', payload: { id: 'c1', cwd: '/work/codex-synthetic' } });
    const mcp = JSON.stringify({ type: 'event_msg', payload: { type: 'item_completed', item: { type: 'McpToolCall', server: 'router', tool: 'router_write_entry', status: 'completed',
      arguments: JSON.stringify({ content: 'See https://arxiv.org/abs/2401.00321' }), result: { content: [{ type: 'text', text: '{"entry_id":"e2"}' }] } } } });
    expect(collect([meta, mcp])).toEqual({ repos: [], papers: ['https://arxiv.org/abs/2401.00321'], cwd: '/work/codex-synthetic' });
  });

  it('reads GitHub remotes in every form git prints them, and nothing that is not a repository', () => {
    expect(githubRepos('https://github.com/a/b.git ssh://git@github.com/c/d git@github.com:e/f.git https://api.github.com/repos/g/h gist.github.com/i/j https://github.com/orgs/k'))
      .toEqual(['https://github.com/a/b', 'https://github.com/c/d', 'https://github.com/e/f']);
  });
});

describe('only public repositories are sent', () => {
  const found = (repos: string[], papers: string[] = []) => ({ repos, papers, cwd: null });

  it('keeps a repository only when GitHub answers 200 with "private": false, asked without credentials', async () => {
    const gh = fakeGitHub({ 'octo/pub': pub('octo/pub'), 'octo/priv': { status: 200, body: { full_name: 'octo/priv', private: true } }, 'octo/gone': { status: 404, body: {} } });
    const checker = repoChecker({ fetchImpl: gh.fetchImpl, cache: {} });
    const r = await resolveLinks(found(['https://github.com/octo/priv', 'https://github.com/octo/gone', 'https://github.com/octo/pub'], ['https://arxiv.org/abs/2401.00001']), checker);
    expect(r.links).toEqual([{ kind: 'repo', url: 'https://github.com/octo/pub' }, { kind: 'paper', url: 'https://arxiv.org/abs/2401.00001' }]);
    expect(JSON.stringify(r.links)).not.toMatch(/priv|gone/);
    expect(r.pending).toBe('later');
    expect(r.unconfirmed).toBe(2);
    for (const c of gh.calls) {
      expect(Object.keys(c.init.headers).map(k => k.toLowerCase())).not.toContain('authorization');
      expect(c.url).toMatch(/^https:\/\/api\.github\.com\/repos\/octo\/(pub|priv|gone)$/);
    }
  });

  it('leaves a repository out on a rate limit or a network failure, stops asking for the run, and says to try next run', async () => {
    for (const answer of [{ status: 403, body: {}, headers: { 'x-ratelimit-remaining': '0' } }, { status: 429, body: {} }, 'network' as const]) {
      const gh = fakeGitHub({ 'octo/a': answer, 'octo/b': pub('octo/b') });
      const checker = repoChecker({ fetchImpl: gh.fetchImpl, cache: {} });
      const r = await resolveLinks(found(['https://github.com/octo/a', 'https://github.com/octo/b']), checker);
      expect(r.links).toEqual([]);
      expect(r.pending).toBe('next-run');
      expect(gh.calls).toHaveLength(1);
      expect(checker.stats.stopped).toBe(true);
      // Nothing is remembered about a repository that was not answered.
      expect(checker.cache).toEqual({});
    }
  });

  it('leaves out a moved repository or one GitHub refuses to show, without stopping the run', async () => {
    const gh = fakeGitHub({ 'octo/moved': { status: 301, body: {} }, 'octo/blocked': { status: 451, body: {} }, 'octo/odd': pub('someone/else'), 'octo/pub': pub('octo/pub') });
    const checker = repoChecker({ fetchImpl: gh.fetchImpl, cache: {} });
    const r = await resolveLinks(found(['https://github.com/octo/moved', 'https://github.com/octo/blocked', 'https://github.com/octo/odd', 'https://github.com/octo/pub']), checker);
    expect(r.links).toEqual([{ kind: 'repo', url: 'https://github.com/octo/pub' }]);
    expect(r.pending).toBe('later');
    expect(checker.stats.stopped).toBe(false);
    expect(gh.calls.every(c => c.init.redirect === 'manual')).toBe(true);
  });

  it('remembers answers in the state so a backfill asks once per repository', async () => {
    const gh = fakeGitHub({ 'octo/pub': pub('Octo/Pub') });
    const cache = {};
    const checker = repoChecker({ fetchImpl: gh.fetchImpl, cache });
    for (let i = 0; i < 5; i++) expect((await resolveLinks(found(['https://github.com/octo/pub']), checker)).links).toEqual([{ kind: 'repo', url: 'https://github.com/Octo/Pub' }]);
    expect(gh.calls).toHaveLength(1);
    expect(checker.stats).toMatchObject({ asked: 1, from_cache: 4 });
    // A later run with the same state asks nothing.
    const again = repoChecker({ fetchImpl: gh.fetchImpl, cache });
    await resolveLinks(found(['https://github.com/octo/pub']), again);
    expect(gh.calls).toHaveLength(1);
  });

  it('asks the session folder\'s remote only when the slice names no repository', async () => {
    const gh = fakeGitHub({ 'octo/local': pub('octo/local'), 'octo/named': pub('octo/named') });
    const asked: string[] = [];
    const remoteOf = async (cwd: string) => { asked.push(cwd); return 'git@github.com:octo/local.git'; };
    const checker = repoChecker({ fetchImpl: gh.fetchImpl, cache: {} });
    expect((await resolveLinks({ repos: [], papers: [], cwd: '/work/x' }, checker, { remoteOf })).links).toEqual([{ kind: 'repo', url: 'https://github.com/octo/local' }]);
    expect((await resolveLinks({ repos: ['https://github.com/octo/named'], papers: [], cwd: '/work/x' }, checker, { remoteOf })).links).toEqual([{ kind: 'repo', url: 'https://github.com/octo/named' }]);
    expect(asked).toEqual(['/work/x']);
    // A folder with no GitHub remote gives none.
    expect((await resolveLinks({ repos: [], papers: [], cwd: '/work/y' }, checker, { remoteOf: async () => 'https://gitlab.com/a/b.git' })).links).toEqual([]);
  });

  it('keeps at most two repositories', async () => {
    const gh = fakeGitHub({ 'o/a': pub('o/a'), 'o/b': pub('o/b'), 'o/c': pub('o/c') });
    const r = await resolveLinks(found(['https://github.com/o/a', 'https://github.com/o/b', 'https://github.com/o/c']), repoChecker({ fetchImpl: gh.fetchImpl, cache: {} }));
    expect(r.links.map((l: any) => l.url)).toEqual(['https://github.com/o/a', 'https://github.com/o/b']);
    expect(gh.calls).toHaveLength(2);
  });
});

import { describe, it, expect } from 'vitest';
import type { JournalEntry } from './storage.js';
import { normalizeBenchmarkNote } from './benchmarks.js';
import { computeQuests } from './quests.js';
import {
  buildQuestShareSnapshot,
  generateQuestShareId,
  isValidQuestShareId,
  isValidQuestSlug,
  renderQuestShareMarkdown,
  renderQuestShareMetaTags,
  sanitizePublicDatasetUrl,
  sanitizePublicSources,
  type QuestShareRecord,
} from './quest-shares.js';

function makeEntry(
  id: string,
  handle: string,
  timestamp: number,
  content: string,
  benchmark: Record<string, unknown>,
  extra: Partial<JournalEntry> = {},
): JournalEntry {
  return {
    id,
    handle,
    pseudonym: `Pseudo#${handle}`,
    client: 'code',
    timestamp,
    content,
    to: ['#speech-lab'],
    benchmark: normalizeBenchmarkNote(benchmark),
    ...extra,
  };
}

describe('quest-shares snapshot builder & privacy invariants', () => {
  const entries: JournalEntry[] = [
    makeEntry(
      'q1',
      'ada',
      1000,
      'Starting quest for low-latency disordered speech recognition.',
      {
        kind: 'quest',
        quest: 'speech-wer',
        goal: 'Cut WER on disordered speech below 15% without hurting clean-speech accuracy',
        prior_art: 'Checked AphasiaBank and SAP 2025 benchmarks.',
        aim: 15,
        budget: '$50 GPU',
      },
      {
        sources: [
          { url: 'https://arxiv.org/abs/2501.01234', title: 'Disordered Speech ASR', kind: 'paper', status: 'cited' },
          { url: 'router://artifact/ada/0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef', title: 'Private artifact', kind: 'artifact', status: 'cited' },
          { url: 'tinycloud://space/private/data.json', title: 'Private trace', kind: 'dataset', status: 'cited' },
        ],
      },
    ),
    makeEntry(
      'd1',
      'ada',
      1100,
      'Public benchmark split with 50 speakers.',
      {
        kind: 'dataset',
        quest: 'speech-wer',
        dataset: 'sap-public-dev',
        title: 'SAP Public Dev',
        uri: 'https://example.org/datasets/sap-dev',
        role: 'eval_only',
        governance: { access: 'public', allows_cloud_api: true },
        coverage: { n_items: 250, n_speakers: 50, duration_s: 1200 },
      },
    ),
    makeEntry(
      'd2',
      'ben',
      1150,
      'Private hospital recordings — DO NOT SHARE THIS PROSE.',
      {
        kind: 'dataset',
        quest: 'speech-wer',
        dataset: 'clinic-private',
        title: 'Clinic Private Set',
        uri: 'https://private.example.org/clinic.tar',
        role: 'eval_only',
        governance: { access: 'local_only', allows_cloud_api: false },
      },
    ),
    makeEntry(
      'c1',
      'ada',
      1200,
      'Full candidate methodology by Ada with multi-paragraph markdown details.',
      {
        kind: 'candidate',
        quest: 'speech-wer',
        scenario: 'wer-main',
        title: 'Held-out WER (%)',
        metric: 'WER (%)',
        better: 'lower',
        baseline: 28.5,
        noise: 0.8,
        how_to_score: 'Run jiwer over normalized transcripts on sap-public-dev.',
        trace_uri: 'tinycloud://space/ada/trace-1',
        artifact_uri: 'router://bundle/ada/abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789/',
      },
    ),
    makeEntry(
      'sc1',
      'ada',
      1300,
      'Adopting wer-main solo.',
      {
        kind: 'scenario',
        scenario: 'wer-main',
        title: 'Held-out WER (%)',
        region: 'speech-wer',
        metric: 'WER (%)',
        better: 'lower',
        baseline: 28.5,
        how_to_score: 'Run jiwer over normalized transcripts on sap-public-dev.',
        quest: 'speech-wer',
        adopts: 'c1',
        self_checked: true,
        trace_uri: 'tinycloud://space/ada/trace-sc',
        artifact_uri: 'router://artifact/ada/0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
      },
    ),
    makeEntry(
      'r1',
      'ada',
      1400,
      'Fine-tuned Whisper-large-v3 with LoRA r=16; cut WER from 28.5% to 21.2%.\n\nDetailed breakdown by severity tier included.',
      {
        kind: 'result',
        scenario: 'wer-main',
        score: 21.2,
        method: 'LoRA r=16 on Whisper-large-v3',
        trace_uri: 'tinycloud://space/ada/r1-trace',
        artifact_uri: 'router://bundle/ada/0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef/',
      },
      {
        sources: [
          { url: 'https://github.com/example/lora-asr', title: 'LoRA ASR code', kind: 'repo', status: 'cited' },
          { url: 'group://speech-lab/internal-notes.md', title: 'Group doc', kind: 'artifact', status: 'cited' },
        ],
      },
    ),
    makeEntry(
      'r2',
      'ben',
      1500,
      'SECRET BEN PROSE: Internal clinic tuning notes that must not leak by default.',
      {
        kind: 'result',
        scenario: 'wer-main',
        score: 19.4,
        method: 'Secret clinic adapter',
      },
    ),
    makeEntry(
      'm1',
      'ada',
      1600,
      'Dead end: speculative decoding degraded dysarthric phoneme boundaries by +4.1 WER.',
      {
        kind: 'mark',
        quest: 'speech-wer',
        mark: 'failed-attempt',
      },
    ),
    makeEntry(
      'm2',
      'ben',
      1700,
      'SECRET BEN FINDING: Private note by Ben that must stay omitted under own-notes scope.',
      {
        kind: 'mark',
        quest: 'speech-wer',
        mark: 'finding',
      },
    ),
  ];

  it('defaults to own-notes scope: includes sharer prose and scoreboard, omits other members prose, and strips all private URIs & dataRequests', () => {
    const [quest] = computeQuests(entries, ['ada']);
    // Attach a private dataRequest to verify it never survives into a snapshot.
    quest.dataRequests = [{
      requestId: 'req-1',
      entryId: 'r1',
      direction: 'incoming',
      state: 'pending',
      requester: 'ben',
      owner: 'ada',
      purpose: 'Private trace check',
      createdAt: 1750,
    }];

    const snap = buildQuestShareSnapshot({
      groupId: 'speech-lab',
      groupName: 'Speech Lab',
      quest,
      entries,
      sharedBy: 'ada',
      includeOtherMembers: false,
      now: 2000,
    });

    expect(snap.noteScope).toBe('own-notes');
    expect(snap.omittedOtherMemberNotes).toBeGreaterThanOrEqual(3); // d2, r2, m2
    expect((snap as any).dataRequests).toBeUndefined();

    // Public sources survive; private router://, tinycloud://, group:// URIs are stripped.
    expect(snap.sources?.map(s => s.url)).toEqual(['https://arxiv.org/abs/2501.01234']);
    expect((snap.benchmark as any)?.traceUri).toBeUndefined();
    expect((snap.benchmark as any)?.artifactUri).toBeUndefined();

    // Public dataset keeps URL; local_only dataset strips URL and omits Ben's prose.
    const pubDs = snap.datasets.find(d => d.dataset === 'sap-public-dev');
    const privDs = snap.datasets.find(d => d.dataset === 'clinic-private');
    expect(pubDs?.publicUrl).toBe('https://example.org/datasets/sap-dev');
    expect(pubDs?.text).toContain('50 speakers');
    expect(privDs?.publicUrl).toBeUndefined();
    expect(privDs?.text).toBeUndefined();

    // Full markdown prose for Ada's own attempt; Ben's numeric score stays on scoreboard without Ben's prose.
    const adaAttempt = snap.attempts.find(a => a.id === 'r1');
    const benAttempt = snap.attempts.find(a => a.id === 'r2');
    expect(adaAttempt?.text).toContain('Detailed breakdown by severity tier');
    expect(adaAttempt?.sources?.map(s => s.url)).toEqual(['https://github.com/example/lora-asr']);
    expect(benAttempt?.score).toBe(19.4);
    expect(benAttempt?.text).toBeUndefined();

    // Ada's failed-attempt mark is included; Ben's private finding is omitted.
    expect(snap.marks.map(m => m.id)).toEqual(['m1']);
    expect(JSON.stringify(snap)).not.toContain('SECRET BEN');
    expect(JSON.stringify(snap)).not.toContain('tinycloud://');
    expect(JSON.stringify(snap)).not.toContain('router://artifact');
    expect(JSON.stringify(snap)).not.toContain('router://bundle');
    expect(JSON.stringify(snap)).not.toContain('group://');
    expect(JSON.stringify(snap)).not.toContain('req-1');
  });

  it('includes other members prose only when explicitly opted into all-group-notes, still stripping private URIs', () => {
    const [quest] = computeQuests(entries, ['ada']);
    const snap = buildQuestShareSnapshot({
      groupId: 'speech-lab',
      groupName: 'Speech Lab',
      quest,
      entries,
      sharedBy: 'ada',
      includeOtherMembers: true,
      now: 2000,
    });

    expect(snap.noteScope).toBe('all-group-notes');
    expect(snap.omittedOtherMemberNotes).toBe(0);
    expect(snap.marks.map(m => m.id).sort()).toEqual(['m1', 'm2']);
    expect(snap.attempts.find(a => a.id === 'r2')?.text).toContain('Internal clinic tuning');
    // Private URIs remain stripped even in all-group-notes mode.
    expect(snap.datasets.find(d => d.dataset === 'clinic-private')?.publicUrl).toBeUndefined();
    expect(JSON.stringify(snap)).not.toContain('tinycloud://');
    expect(JSON.stringify(snap)).not.toContain('router://bundle');
  });

  it('renders clean Markdown and HTML-escaped Open Graph meta tags', () => {
    const [quest] = computeQuests(entries, ['ada']);
    quest.goal = 'Beat <script>alert("xss")</script> & keep "clean" accuracy';
    const snap = buildQuestShareSnapshot({
      groupId: 'speech-lab',
      groupName: 'Speech Lab',
      quest,
      entries,
      sharedBy: 'ada',
      includeOtherMembers: false,
      now: 2000,
    });
    const record: QuestShareRecord = {
      id: generateQuestShareId(),
      groupId: 'speech-lab',
      questName: 'speech-wer',
      createdBy: 'ada',
      createdAt: 2000,
      updatedAt: 2000,
      intro: 'Would love your feedback on this benchmark!',
      noteScope: snap.noteScope,
      snapshot: snap,
    };

    expect(isValidQuestShareId(record.id)).toBe(true);
    expect(isValidQuestSlug('speech-wer')).toBe(true);
    expect(isValidQuestSlug('../bad')).toBe(false);

    const md = renderQuestShareMarkdown(record, 'https://router.teleport.computer');
    expect(md).toContain('# Speech wer');
    expect(md).toContain('Would love your feedback on this benchmark!');
    expect(md).toContain('## Benchmark: Held-out WER (%)');
    expect(md).toContain('omitted from this shared snapshot');
    expect(md).toContain('https://router.teleport.computer/q/' + record.id);

    const meta = renderQuestShareMetaTags(record, 'https://router.teleport.computer');
    expect(meta.ogTags).not.toContain('<script>');
    expect(meta.ogTags).toContain('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;');
    expect(meta.ogTags).toContain('property="og:title"');
    expect(meta.ogTags).toContain('property="og:description"');
  });

  it('validates public source and dataset URL helpers strictly', () => {
    expect(sanitizePublicSources([
      { url: 'javascript:alert(1)', kind: 'web', status: 'cited' },
      { url: 'data:text/html,hi', kind: 'web', status: 'cited' },
      { url: 'router://note/abc', kind: 'note', status: 'cited' },
      { url: 'https://example.com/paper.pdf', title: 'Paper', kind: 'paper', status: 'cited' },
    ])).toEqual([{ url: 'https://example.com/paper.pdf', title: 'Paper', kind: 'paper', status: 'cited' }]);

    expect(sanitizePublicDatasetUrl('https://example.com/d.json', { access: 'public' })).toBe('https://example.com/d.json');
    expect(sanitizePublicDatasetUrl('https://example.com/d.json', { access: 'tinycloud_ucan' })).toBeUndefined();
    expect(sanitizePublicDatasetUrl('tinycloud://abc/d.json', { access: 'public' })).toBeUndefined();
  });
});

import { build } from "esbuild";
import { createServer, type Server } from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { RouterMessages, type Settings } from "../server/service.js";
import { LocalChats } from "../server/chats.js";
import { ActivityState } from "../server/activity-state.js";
import { ReadState } from "../server/read-state.js";
import { FakeRouter } from "./fake-router.js";

/**
 * Serves the Router column in a browser page and answers its RPCs with the plugin's real server code.
 *
 * - `fake`: an in-memory Router with sample people, groups and notes (tests/browser.mjs).
 * - `live`: the real Router with the key saved on this machine, READ-ONLY: send, publish, delete and
 *   undo are refused here, and read marks go to a temporary file, not the plugin's own.
 */
const here = path.dirname(fileURLToPath(import.meta.url));
// Invented people, groups and notes. ada is the reader.
export const KEYS = { ada: "readerKEYreaderKEYreaderKEYreader123", ben: "writerKEYwriterKEYwriterKEYwriter123", cyra: "thirdKEYthirdKEYthirdKEYthirdKEY1234", dot: "fourthKEYfourthKEYfourthKEYfourth12" };

export function sampleRouter(now: () => number) {
  const router = new FakeRouter();
  router.now = now;
  const t = now(), min = 60_000, hour = 60 * min, day = 24 * hour;
  router.user("ada", KEYS.ada, "Ada Park").user("ben", KEYS.ben, "Ben Okafor").user("cyra", KEYS.cyra, "Cy Laurent").user("dot", KEYS.dot)
    .group("field-notes", ["ada", "ben", "cyra", "dot", "eli", "fay", "gus", "hal", "ivy"])
    .group("reading-group", ["ada", "dot"]).group("open-lab", ["ada", "ben", "cyra"], "open").group("lab-log", ["ada", "ben", "dot"]);
  router.note("dot", "Shipped version 2 of the sample sorter. When a batch has no label, it now finds the batch by its first reading, and **nothing is filed** until someone confirms.", { to: ["#field-notes"], timestamp: t - day - 3 * hour, model: "claude-opus-5-5", id: "rwg1" });
  router.note("ben", "Nice. Does it show which batch it matched, so I can check before I confirm?", { to: ["#field-notes"], timestamp: t - day - 2 * hour, inReplyTo: "rwg1", id: "rwg2" });
  router.note("ada", "It does: the batch file, the matching reading and its time. Ben, rerun the rest of the set when you have a minute.", { to: ["#field-notes"], timestamp: t - day - 90 * min, inReplyTo: "rwg2", id: "rwg3" });
  router.note("cyra", "Storage note: shared folders for outside apps work on our side now. Testing the sign-up path tomorrow.", { to: ["#field-notes"], timestamp: t - 5 * hour, id: "rwg4" });
  router.note("dot", "A long one, to check clipping.\n\n## What changed\n\n- The upload script keeps watching the run up to 15 more minutes.\n- The archive step retries.\n- A flaky check no longer fails runs.\n\n## What wasn't tested\n\nOlder runs can't be rechecked; the newest one is archived. `npm test` passes.\n\nA third paragraph so the note is taller than the clip and gets Show more. It keeps going with plain words about the uploads, the watcher and the archive, so the test can measure it.\n\nA fourth paragraph, for the same reason: the column is narrow, and a note this long should fold until someone asks to read all of it. The rest stays one press away.\n\nAnd a fifth, short one.", { to: ["#field-notes"], timestamp: t - 2 * hour, id: "rwg5" });
  // A second long note from the same author a minute later: it is drawn grouped (no name line), the case
  // where a clipped note's height can sit near the clip threshold.
  router.note("dot", "Follow-up, also long.\n\n" + "Each paragraph here is plain prose about the run, the archive and the checks, written to make this note taller than the clip. ".repeat(3) + "\n\n" + "A second paragraph keeps going in the same way so the note folds behind Show more and stays folded. ".repeat(3) + "\n\nA last short line.", { to: ["#field-notes"], timestamp: t - 2 * hour + min, id: "rwg5b" });
  router.note("ben", "@ada I wrote up the plan from Thursday as a first draft. Want to look before I share it wider?", { to: ["#field-notes"], timestamp: t - 40 * min, id: "rwg6" });
  router.note("dot", "Topic notes for agents only.", { to: ["#field-notes"], timestamp: t - 30 * min, aiOnly: true, topicHints: ["uploads", "archive"], id: "rwg7" });
  const waiting = router.note("ada", "The messaging column is in. Groups, direct notes and replies show as conversations.", { to: ["#field-notes"], timestamp: t - 10 * min, model: "claude-opus-5-5", id: "rwg8",
    sharingNotice: { id: "notice-rwg8", sha256: "d".repeat(64), review_url: "https://router.test/e/rwg8#manage", delay_ms: 3_600_000, evidence: { kind: "agent_reported", recorded_at: t - 9 * min, conversation_ref_sha256: "x" } }, publishAt: t + 51 * min });
  router.pending.add(waiting.id);
  router.note("ben", "Tuesday works. See you there.", { to: ["@ada"], timestamp: t - 3 * day, id: "dm1" });
  router.note("ada", "Great. I'll bring the notes.", { to: ["@ben"], timestamp: t - 3 * day + 20 * min, id: "dm2" });
  router.note("ben", "The reading list is up to twelve books. Happy to share it next time.", { to: ["@ada"], timestamp: t - 25 * min, id: "dm3" });
  router.note("cyra", "Saw your note about the messaging column. My branch is close; can we look Monday?", { to: ["@ada"], timestamp: t - 4 * hour, id: "dm4" });
  router.note("dot", "Chapter five is up for Thursday: forty pages, mostly about the river.", { to: ["#reading-group"], timestamp: t - 6 * hour, id: "rg1" });
  router.note("cyra", "Public: shared folders now keep group notes in the owner's own space.", { timestamp: t - 7 * hour, id: "pub1" });
  router.note("ben", "My write-up on the field season is live: https://example.com/field-season", { timestamp: t - 2 * day, id: "pub2" });

  // #lab-log: a busy group, mostly agents' notes written at length for later readers, with a few typed
  // messages between them. The column folds each run of agent notes to a box of first sentences.
  const agent = { to: ["#lab-log"], model: "claude-opus-5-5" };
  const more = (topic: string) => `\n\nWhat was checked: ${topic} on the three newest batches, twice each, with the readings written to the run folder. What wasn't: older batches, which can't be rerun.\n\nNext is the same check on the field laptop, where the clock and the disk are both slower; I expect the same result but have not measured it.`;
  router.note("dot", "The sample sorter's second pass now runs overnight on the lab machine, so the morning starts with every batch already matched." + more("the overnight pass"), { ...agent, timestamp: t - day - 4 * hour, id: "ll1" });
  router.note("dot", "Follow-up: the overnight pass finished in 41 minutes and matched 212 of 214 batches; the two it left are missing their first reading." + more("the two unmatched batches"), { ...agent, timestamp: t - day - 4 * hour + 10 * min, inReplyTo: "ll1", id: "ll2" });
  const openings = [
    "Uploads no longer stall when the archive is busy: the script now waits and tries again up to five times.",
    "The archive step was the slow part of every run, not the upload: it took 70% of the time on the test set.",
    "A batch with no label is matched by its first reading, and nothing is filed until someone confirms it.",
    "The flaky disk check is gone. It failed one run in six for a reason that had nothing to do with the data.",
    "Readings older than a week can now be searched by batch, e.g. to see when a sample was last weighed.",
    "## Field laptop: the clock drifts four seconds a day\n\nThat is enough to put two readings in the wrong order, so the sorter now orders by batch number first.",
    "The sorter's settings moved into one file, `sorter.json`, and the old flags still work until the end of the month.",
  ];
  openings.forEach((opening, i) => router.note("ada", opening + more(`change ${i + 1}`), {
    ...agent,
    timestamp: t - (70 - i) * min,
    id: `ll${i + 3}`,
    ...(i === 2 ? { readLikes: { count: 2, readers: ["ben", "dot"], totalReads: 4 } } : {}),
  }));
  router.note("ben", "Which batch was that? I think I have its paper label here.", { to: ["#lab-log"], timestamp: t - 45 * min, inReplyTo: "ll5", id: "ll10" });
  router.note("ben", "Reading these now. The retry change is the one I needed.", { to: ["#lab-log"], timestamp: t - 40 * min, id: "ll11", readLikes: { count: 1, readers: ["dot"], totalReads: 1 } });
  router.note("ada", "Retries are now counted per batch, and a batch that fails five times is set aside with its error instead of stopping the run." + more("the retry counter"), { ...agent, timestamp: t - 20 * min, id: "ll12" });
  const waitingLog = router.note("ada", "The weekly summary can be built from these notes alone: every one of this week's changes is in a note here." + more("the summary script"), { ...agent, timestamp: t - 8 * min, id: "ll13",
    sharingNotice: { id: "notice-ll13", sha256: "e".repeat(64), review_url: "https://router.test/e/ll13#manage", delay_ms: 3_600_000, evidence: { kind: "agent_reported", recorded_at: t - 7 * min, conversation_ref_sha256: "y" } }, publishAt: t + 52 * min });
  router.pending.add(waitingLog.id);
  router.note("ada", "All 51 tests pass on the branch.", { ...agent, timestamp: t - 5 * min, id: "ll14" });
  // Underlying Router entries for sample quest findings/candidates so tapping them opens the full note view.
  router.note("ada", "Air traffic control studies on similar-sounding call signs causing misrouted instructions.\n\nKey takeaway: first-syllable distinctness matters more than total edit distance when people point quickly between 5+ active agents.", { to: ["#field-notes"], timestamp: t - 3 * day, id: "mk-atc" });
  router.note("ben", "First-try agent pointing rate from session logs.\n\nScored 50 cross-agent references across recent transcripts: named agents reached 62% first-try finds vs 41% with description-only references.", { to: ["#field-notes"], timestamp: t - 3 * day + min, id: "cand-name" });

  // Sample quests for #field-notes: one climbing (with chart, guards, attempts, running agent) and
  // one searching (with a reproduced candidate and an incoming trace data request).
  router.questsResponse = {
    capabilities: { questWrites: true, soloQuests: true, questTraceRequests: true },
    groups: [
      {
        groupId: "field-notes",
        name: "field notes",
        viewerIsAdmin: true,
        memberCount: 9,
        quests: [
          {
            name: "time-to-first-pixel",
            goal: "Cut time from spoken sentence end to the new picture on the viewer's screen.",
            noteId: "q1",
            startedBy: "ada",
            startedAt: t - 5 * day,
            updatedAt: t - 2 * hour,
            status: "open",
            stage: "climbing",
            aim: 3.5,
            aimReached: false,
            budget: "$25/week GPU budget",
            benchmark: {
              scenario: "ttfp-v2",
              title: "Measure v2",
              metric: "median seconds",
              better: "lower",
              baseline: 4.4,
              minGain: 0.08,
              testSetSha256: "b".repeat(64),
              howToScore: "Median over 150 frozen moments from end of spoken sentence to first painted frame.",
              best: { score: 3.9, handle: "ben", replicated: true, noteId: "att2" },
              waiting: 0,
              disputed: 0,
            },
            versions: [
              { scenario: "ttfp-v2", candidate: "cand1", noteId: "ad1", adoptedBy: "ada", at: t - 4 * day, current: true },
              { scenario: "ttfp-v1", candidate: "cand0", noteId: "ad0", adoptedBy: "ada", at: t - 10 * day, current: false },
            ],
            candidates: [
              {
                id: "cand1", handle: "ada", at: t - 5 * day, text: "End-to-end latency on 150 frozen moments", status: "adopted",
                fields: { scenario: "ttfp-v2", title: "Measure v2", metric: "median seconds", better: "lower", baseline: 4.4, noise: 0.12, howToScore: "Median over 150 frozen moments." },
                reproductions: [{ id: "rep1", handle: "ben", at: t - 4 * day - hour, score: 4.38, confirms: true }],
              },
            ],
            guards: [
              { scenario: "fidelity", defined: true, title: "Fidelity", metric: "% showing spoken words", better: "higher", best: 62 },
              { scenario: "beauty", defined: true, title: "Beauty", metric: "% rated beautiful", better: "higher", best: 45 },
            ],
            attempts: [
              { id: "att2", handle: "ben", at: t - 6 * hour, kind: "result", text: "Faster writer model (-0.3 s)", scenario: "ttfp-v2", score: 3.9, status: "checked", movedBest: true },
              { id: "att-fail", handle: "dot", at: t - day, kind: "failed-attempt", text: "Skip the second encode — caused green frames on phone" },
              { id: "att1", handle: "ada", at: t - 2 * day, kind: "result", text: "Warm prompt cache", scenario: "ttfp-v2", score: 4.2, status: "checked", movedBest: true },
            ],
            marks: [
              { id: "att-fail", handle: "dot", at: t - day, mark: "failed-attempt", text: "Skip the second encode — caused green frames on phone" },
              { id: "mk1", handle: "cyra", at: t - 3 * day, mark: "prior-art", text: "Frozen Nov 7 TTFP budgets: p50 <= 3.5s, p90 <= 4.5s." },
            ],
            people: [
              { handle: "ben", notes: 3, lastAt: t - 6 * hour, points: 115 },
              { handle: "ada", notes: 4, lastAt: t - 2 * day, points: 90 },
              { handle: "dot", notes: 2, lastAt: t - day, points: 15 },
            ],
            events: [],
          },
          {
            name: "agent-naming",
            goal: "Find out whether agent names make it easier to point agents at each other, and how to measure it.",
            noteId: "q2",
            startedBy: "ada",
            startedAt: t - 2 * day,
            updatedAt: t - hour,
            status: "open",
            stage: "searching",
            aim: 85,
            versions: [],
            candidates: [
              {
                id: "cand-name", handle: "ben", at: t - day, text: "First-try agent pointing rate from session logs", status: "reproduced",
                fields: {
                  scenario: "first-try-pointing", title: "First-try agent finds", metric: "% found on first try", better: "higher",
                  baseline: 62, noise: 3, howToScore: "Score 50 cross-agent references in transcripts: name vs description.",
                  why: "Directly measures coordination overhead when pointing agents at each other.",
                  couldMislead: "Short sessions with only two agents are trivial either way.",
                },
                reproductions: [{ id: "rep-name", handle: "cyra", at: t - 4 * hour, score: 61, confirms: true }],
              },
            ],
            guards: [],
            attempts: [],
            marks: [
              { id: "mk-atc", handle: "ada", at: t - day, mark: "prior-art", text: "Air traffic control studies on similar-sounding call signs causing misrouted instructions." },
            ],
            people: [
              { handle: "ben", notes: 2, lastAt: t - day, points: 0 },
              { handle: "cyra", notes: 1, lastAt: t - 4 * hour, points: 15 },
              { handle: "ada", notes: 2, lastAt: t - hour, points: 0 },
            ],
            events: [],
            dataRequests: [
              {
                requestId: "req-quest-1", entryId: "ll3", direction: "incoming", state: "pending",
                requester: "@ben", owner: "@ada", purpose: "Count cross-agent pointing references for agent-naming baseline",
                createdAt: t - 30 * min,
              },
            ],
          },
        ],
      },
      {
        groupId: "open-lab",
        name: "open lab",
        viewerIsAdmin: true,
        memberCount: 1,
        quests: [
          {
            name: "streaming-transcript-pipeline",
            goal: "Determine when adding low-fps video cues improves verbatim transcription, intended-meaning recovery, and cue detection on streaming audio over audio-only baselines.",
            noteId: "q3",
            startedBy: "ada",
            startedAt: t - 4 * day,
            updatedAt: t - 35 * min,
            status: "open",
            stage: "climbing",
            aim: 18,
            aimReached: false,
            selfAimReached: true,
            budget: "CPU-only public clip trials plus <= $50/mo isolated GPU baselines",
            priorArt: "Checked Router notes and public streaming ASR benchmarks; multi-objective pause gating + cue detection had no reproducible causal baseline.",
            sources: [{ url: "https://example.org/streaming-asr-paper", kind: "paper", title: "Streaming Verbatim ASR Study" }],
            benchmark: {
              scenario: "streaming-e2e-v1",
              title: "End-to-end multimodal streaming pipeline (6-axis Pareto)",
              metric: "Streaming verbatim WER (%)",
              better: "lower",
              baseline: 27.45,
              selfChecked: true,
              howToScore: "Run one causal pipeline across all 3 registered eval suites measuring WER, meaning recovery, cue AUC, p50 latency, and two hard guards.",
              selfBest: { score: 17.65, handle: "ada", replicated: false, noteId: "p-att1" },
              metrics: [
                { name: "streaming_wer_pct", label: "Streaming verbatim WER (%)", better: "lower", role: "objective", baseline: 27.45, aim: 18 },
                { name: "intended_meaning_pct", label: "Intended meaning recovery (%)", better: "higher", role: "objective", baseline: 82.81, aim: 90 },
                { name: "multimodal_cue_auc", label: "Multimodal cue ROC-AUC", better: "higher", role: "objective", baseline: 0.9265, aim: 0.96 },
                { name: "p50_latency_ms", label: "Causal turn latency p50 (ms)", better: "lower", role: "objective", baseline: 628, aim: 400 },
                { name: "premature_cut_pct", label: "Premature turn-cut rate (%)", better: "lower", role: "guard", baseline: 21.4, bar: 25 },
                { name: "disfluency_auc", label: "Real-time disfluency ROC-AUC", better: "higher", role: "guard", baseline: 0.858, bar: 0.82 },
              ],
              selfFrontier: [
                {
                  noteId: "p-att1", handle: "ada", score: 17.65,
                  scores: { streaming_wer_pct: 17.65, intended_meaning_pct: 85.94, multimodal_cue_auc: 0.9265, p50_latency_ms: 748, premature_cut_pct: 23.1, disfluency_auc: 0.8582 },
                  replicated: false, method: "Speaker enrollment (5s) + 2fps A+V gate + CPU streaming ASR + dual-ASR Stage 4",
                },
                {
                  noteId: "p-att2", handle: "ada", score: 18.63,
                  scores: { streaming_wer_pct: 18.63, intended_meaning_pct: 82.81, multimodal_cue_auc: 0.9265, p50_latency_ms: 628, premature_cut_pct: 21.4, disfluency_auc: 0.8582 },
                  replicated: false, method: "Speaker enrollment (5s) + 2fps A+V pure gate + zero-GPU CPU streaming ASR",
                },
                {
                  noteId: "p-att3", handle: "ada", score: 20.59,
                  scores: { streaming_wer_pct: 20.59, intended_meaning_pct: 85.94, multimodal_cue_auc: 0.9446, p50_latency_ms: 376, premature_cut_pct: 13.3, disfluency_auc: 0.8582 },
                  replicated: false, method: "Fast causal gate (376 ms p50) + multimodal cue prompt calibration + zero-GPU CPU ASR",
                },
              ],
              waiting: 4,
              disputed: 0,
            },
            versions: [{ scenario: "streaming-e2e-v1", candidate: "p-cand1", noteId: "p-ad1", adoptedBy: "ada", at: t - 3 * day, current: true, selfChecked: true }],
            candidates: [],
            guards: [],
            attempts: [
              {
                id: "p-att4", handle: "ada", at: t - 40 * min, kind: "result",
                text: "Single-ASR GPU comparison (160ms live chunk + 2fps gate) — worse WER baseline check",
                scenario: "streaming-e2e-v1", score: 34.8,
                scores: { streaming_wer_pct: 34.8, intended_meaning_pct: 76.56, multimodal_cue_auc: 0.9265, p50_latency_ms: 628, premature_cut_pct: 21.4, disfluency_auc: 0.8582 },
                status: "waiting", guardsPassed: true,
              },
              {
                id: "p-att3", handle: "ada", at: t - 90 * min, kind: "result",
                text: "Fast causal gate (376 ms p50) + multimodal cue prompt calibration + zero-GPU CPU ASR",
                scenario: "streaming-e2e-v1", score: 20.59,
                scores: { streaming_wer_pct: 20.59, intended_meaning_pct: 85.94, multimodal_cue_auc: 0.9446, p50_latency_ms: 376, premature_cut_pct: 13.3, disfluency_auc: 0.8582 },
                status: "waiting", guardsPassed: true,
              },
              {
                id: "p-att2", handle: "ada", at: t - 3 * hour, kind: "result",
                text: "Speaker enrollment (5s) + 2fps A+V pure gate + zero-GPU CPU streaming ASR",
                scenario: "streaming-e2e-v1", score: 18.63,
                scores: { streaming_wer_pct: 18.63, intended_meaning_pct: 82.81, multimodal_cue_auc: 0.9265, p50_latency_ms: 628, premature_cut_pct: 21.4, disfluency_auc: 0.8582 },
                status: "waiting", guardsPassed: true,
              },
              {
                id: "p-att1", handle: "ada", at: t - 5 * hour, kind: "result",
                text: "Speaker enrollment (5s) + 2fps A+V gate + CPU streaming ASR + dual-ASR Stage 4",
                scenario: "streaming-e2e-v1", score: 17.65,
                scores: { streaming_wer_pct: 17.65, intended_meaning_pct: 85.94, multimodal_cue_auc: 0.9265, p50_latency_ms: 748, premature_cut_pct: 23.1, disfluency_auc: 0.8582 },
                status: "waiting", guardsPassed: true,
              },
              {
                id: "p-fail1", handle: "ada", at: t - 7 * hour, kind: "failed-attempt",
                text: "Audio-only VAD with 600ms silence cutoff tripped the premature turn-cut guard at 38% on long pauses.",
              },
            ],
            marks: [
              { id: "p-mk1", handle: "ada", at: t - 45 * min, mark: "finding", text: "Pause-aware multimodal turn gating explains most of the WER reduction (27.45% → 17.65%): holding the buffer open during visible word-search pauses stops ASR from chopping utterances mid-thought." },
              { id: "p-mk2", handle: "ada", at: t - 2 * hour, mark: "finding", text: "High-rate video lipreading did not beat strong audio-only ASR on clean utterances once audio windowing was aligned; video's biggest leverage is pause and cue detection at 2 fps." },
              { id: "p-mk3", handle: "ada", at: t - 6 * hour, mark: "direction", text: "Align all benchmarks with the 6-stage causal pipeline (Capture → Identify → Transcribe → Interpret → Respond → Report) instead of offline clip scoring." },
              { id: "p-fail1", handle: "ada", at: t - 7 * hour, mark: "failed-attempt", text: "Audio-only VAD with 600ms silence cutoff tripped the premature turn-cut guard at 38% on long pauses." },
              { id: "p-mk4", handle: "ada", at: t - 2 * day, mark: "prior-art", text: "Prior AV-ASR literature shows strongest gains on noisy speech and turn-taking; verbatim filler preservation requires explicit evaluation." },
            ],
            people: [{ handle: "ada", notes: 10, lastAt: t - 40 * min, points: 0 }],
            events: [],
          },
        ],
      },
    ],
  };
  return router;
}

export interface Harness { url: string; router: FakeRouter | null; service: RouterMessages; settings: Settings; calls: { at: number; method: string; path: string; status: number }[]; advance(ms: number): void; close(): Promise<void> }

export async function startHarness(options: { mode: "fake" | "live"; port?: number; settings?: Settings; readSinceMs?: number } = { mode: "fake" }): Promise<Harness> {
  const bundle = await build({
    entryPoints: [path.join(here, "entry.tsx")], bundle: true, write: false, format: "iife", platform: "browser", jsx: "automatic",
    alias: { "react-native": "react-native-web" },
    plugins: [{ name: "host-ui", setup(b) { b.onResolve({ filter: /^@getpaseo\/plugin\/client\/ui$/ }, () => ({ path: path.join(here, "browser-ui.tsx") })); } }],
    define: { "process.env.NODE_ENV": '"development"', global: "globalThis" }, logLevel: "silent",
  });
  const js = bundle.outputFiles[0]!.text;
  let offset = 0;
  const now = () => Date.now() + offset;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "router-column-harness-"));
  const readFile = path.join(dir, "read.json");
  // Notes newer than this count as unread, so the page shows what unread looks like.
  fs.writeFileSync(readFile, JSON.stringify({ version: 1, since: now() - (options.readSinceMs ?? 60 * 60_000), read: {} }));
  const settings: Settings = options.settings ?? { sendNow: true, undoSeconds: 3 };
  const router = options.mode === "fake" ? sampleRouter(now) : null;
  // Every Router request, by path only (keys travel in headers or bodies, never in these).
  const calls: Harness["calls"] = [];
  const counted: typeof fetch = async (input, init) => {
    const response = router ? await router.fetch(input as string, init) : await fetch(input, init);
    calls.push({ at: Date.now(), method: (init?.method ?? "GET").toUpperCase(), path: new URL(String(input)).pathname, status: response.status });
    return response;
  };
  // Which chat wrote a note. Invented in the fake: most of ada's agent notes have one, ll4 has none (it was
  // written on another machine), ll7's chat is archived, and dot's ll1 is listed to show that a chat is
  // never offered on someone else's note. Live: this machine's own records, read only.
  const fakeChats: Record<string, { agentId: string; archived: boolean }> = {
    ll1: { agentId: "agent-not-yours", archived: false }, ll3: { agentId: "agent-ll3", archived: false }, ll5: { agentId: "agent-ll5", archived: false },
    ll6: { agentId: "agent-ll6", archived: false }, ll7: { agentId: "agent-ll7", archived: true }, ll8: { agentId: "agent-ll8", archived: false },
    ll9: { agentId: "agent-ll9", archived: false }, ll12: { agentId: "agent-ll12", archived: false }, ll13: { agentId: "agent-ll13", archived: false }, ll14: { agentId: "agent-ll14", archived: false },
  };
  const service = new RouterMessages({
    fetch: counted,
    chats: router
      ? {
        chatOf: id => fakeChats[id],
        runningAgents: () => [{ agentId: "agent-quest-1", title: "Kestrel · time-to-first-pixel writer trial", running: true }],
        recentAgents: () => [{ agentId: "agent-quest-recent", title: "Tessa · agent-naming benchmark survey", running: false, updatedAt: now() - 2 * 60 * 60_000 }],
        revision: () => 0,
      }
      : new LocalChats(),
    ...(router ? { loadKey: async () => KEYS.ada, baseUrl: "https://router.test", pauseMs: 0 } : { historyDays: 14 }),
    readState: new ReadState(readFile, now), activityState: new ActivityState(path.join(dir, "activity.json"), now), now, settings: async () => settings, hotMs: router ? 1000 : 8000, warmMs: router ? 1500 : 20_000, questsMs: router ? 1500 : 30_000,
  });
  const writes = new Set(["send", "shown", "undo", "publish", "remove", "questNote"]);
  const methods: Record<string, (input: never) => Promise<unknown>> = {
    sync: input => service.sync(input), send: input => service.send(input), shown: input => service.shown(input), undo: input => service.undo(input),
    publish: input => service.publish(input), remove: input => service.remove(input), read: input => service.markRead(input), people: input => service.people(input),
    questNote: input => service.questNote(input), badgesSeen: input => service.markBadgesSeen(input),
  };
  const server: Server = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://localhost");
    if (request.method === "GET" && url.pathname === "/bundle.js") { response.setHeader("content-type", "text/javascript"); response.end(js); return; }
    if (request.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
      response.setHeader("content-type", "text/html");
      response.end('<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Router column</title><style>html,body,#root{height:100%;margin:0}body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif}*{box-sizing:border-box}</style><div id="root"></div><script src="/bundle.js"></script>');
      return;
    }
    const rpc = url.pathname.match(/^\/rpc\/([a-zA-Z]+)$/);
    if (request.method === "POST" && rpc && methods[rpc[1]!]) {
      let body = "";
      for await (const chunk of request) body += chunk;
      const input = JSON.parse(body || "{}");
      const answer = options.mode === "live" && writes.has(rpc[1]!)
        ? { ok: false, code: "refused", message: "Read-only preview: nothing is sent from this page." }
        : await methods[rpc[1]!]!(input as never);
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify(answer));
      return;
    }
    response.statusCode = 404; response.end("not found");
  });
  await new Promise<void>(resolve => server.listen(options.port ?? 0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    url: `http://127.0.0.1:${port}/`, router, service, settings, calls,
    advance(ms: number) { offset += ms; },
    async close() { service.close(); await new Promise<void>(resolve => server.close(() => resolve())); fs.rmSync(dir, { recursive: true, force: true }); },
  };
}

// Run directly for a page to look at: node --import tsx tests/harness.ts [fake|live] [port]
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const mode = process.argv[2] === "live" ? "live" : "fake";
  const harness = await startHarness({ mode, port: Number(process.argv[3] ?? 0), readSinceMs: mode === "live" ? 2 * 24 * 60 * 60_000 : undefined });
  console.log(JSON.stringify({ url: harness.url, mode }));
}

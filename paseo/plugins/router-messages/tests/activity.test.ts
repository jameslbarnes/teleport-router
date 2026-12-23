import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "vitest";
import { computeActivity, computeStreaks, localDayKey, SCORE_WEIGHTS } from "../server/activity.js";
import { ActivityState } from "../server/activity-state.js";
import { ReadState } from "../server/read-state.js";
import { RouterMessages } from "../server/service.js";
import type { Entry, Group, Me } from "../server/model.js";
import type { QuestsPayload } from "../shared/contracts.js";
import { Store, type Source } from "../client/store.js";
import { FakeRouter } from "./fake-router.js";
import { KEYS } from "./harness.js";

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
// Fixed midday timestamp so localDayKey offsets stay stable across timezones.
const NOW = new Date(2026, 11, 16, 13, 0, 0, 0).getTime();

const ME: Me = { handle: "ada", pseudonym: "ada#1", name: "Ada Park" };
const GROUPS = new Map<string, Group>([
  ["alpha", { id: "alpha", name: "Alpha Lab", members: 3, private: true }],
  ["beta", { id: "beta", name: "Beta Crew", members: 2, private: true }],
  ["open-lab", { id: "open-lab", name: "Open Lab", members: 5, private: false }],
]);
const NAMES = new Map<string, string | null>([
  ["ada", "Ada Park"],
  ["ben", "Ben Okafor"],
  ["cyra", "Cy Laurent"],
  ["dot", null],
]);

function entry(partial: Partial<Entry> & { id: string; handle: string; ts: number }): Entry {
  return {
    pseudonym: `${partial.handle}#1`,
    text: "note",
    to: [],
    aiOnly: false,
    topics: [],
    tags: [],
    held: false,
    private: false,
    ...partial,
  };
}

function makeQuests(now: number): QuestsPayload {
  return {
    capabilities: { questWrites: true, soloQuests: true, questTraceRequests: true, paretoQuests: true },
    groups: [
      {
        groupId: "alpha",
        name: "Alpha Lab",
        viewerIsAdmin: true,
        memberCount: 3,
        quests: [
          {
            name: "latency-climb",
            goal: "Cut median latency",
            noteId: "q1",
            startedBy: "ada",
            startedAt: now - 4 * DAY,
            updatedAt: now - HOUR,
            status: "open",
            stage: "climbing",
            versions: [{ scenario: "lat-v1", candidate: "c1", noteId: "ad1", adoptedBy: "ada", at: now - 3 * DAY, current: true }],
            candidates: [
              {
                id: "c1", handle: "ben", at: now - 4 * DAY, text: "Latency benchmark", status: "adopted",
                fields: { scenario: "lat-v1", title: "Latency", metric: "ms", better: "lower", baseline: 500, howToScore: "median" },
                reproductions: [{ id: "rep1", handle: "ada", at: now - 3 * DAY, score: 498, confirms: true }],
              },
            ],
            guards: [],
            attempts: [
              { id: "a1", handle: "ada", at: now - 2 * DAY, kind: "result", text: "Cache warmup", scenario: "lat-v1", score: 420, status: "checked", movedBest: true },
              { id: "a2", handle: "ada", at: now - DAY, kind: "failed-attempt", text: "Skipped encode" },
              { id: "a3", handle: "ben", at: now - 2 * HOUR, kind: "result", text: "Faster encoder", scenario: "lat-v1", score: 380, status: "checked", movedBest: true },
            ],
            marks: [
              { id: "a2", handle: "ada", at: now - DAY, mark: "failed-attempt", text: "Skipped encode" },
              { id: "m1", handle: "cyra", at: now - 2 * DAY, mark: "prior-art", text: "Prior study" },
            ],
            people: [
              { handle: "ben", notes: 2, lastAt: now - 2 * HOUR, points: 120 },
              { handle: "ada", notes: 3, lastAt: now - DAY, points: 65 },
            ],
            events: [
              { at: now - 2 * DAY, handle: "ada", points: 65, region: "perf", scenario: "lat-v1", noteId: "a1", what: "Moved best" },
              { at: now - 2 * HOUR, handle: "ben", points: 120, region: "perf", scenario: "lat-v1", noteId: "a3", what: "Moved best" },
            ],
          },
        ],
      },
    ],
  };
}

describe("activity telemetry, privacy scoping, streaks, and badges", () => {
  it("enforces strict scope privacy: private group notes never leak into Public or another group", () => {
    const entries: Entry[] = [
      // Private #alpha notes (should ONLY count in all, groups, group:alpha)
      entry({ id: "p1", handle: "ada", ts: NOW - HOUR, to: ["#alpha"], readLikes: { count: 4, readers: ["ben", "cyra", "dot", "eli"], totalReads: 4 } }),
      entry({ id: "p2", handle: "ben", ts: NOW - 2 * HOUR, to: ["#alpha"] }),
      // Private #beta note by dot (should ONLY count in all, groups, group:beta)
      entry({ id: "b1", handle: "dot", ts: NOW - 3 * HOUR, to: ["#beta"] }),
      // Public note by cyra (should count in all, public)
      entry({ id: "pub1", handle: "cyra", ts: NOW - 4 * HOUR, to: [] }),
      // Waiting/pending draft by ada (must NEVER count anywhere!)
      entry({ id: "draft1", handle: "ada", ts: NOW - 10 * 60_000, to: [], publishAt: NOW + HOUR }),
    ];

    const pub = computeActivity({
      me: ME, entries, groups: GROUPS, openGroupIds: new Set(["open-lab"]), quests: makeQuests(NOW), names: NAMES,
      isPublished: e => !e.publishAt || e.publishAt <= NOW, now: NOW, historyDays: 30, seenBadges: new Set(), earnedAt: {},
    }, { scope: "public", window: "7d" });

    assert.equal(pub.view!.me.notes, 0, "private #alpha note and pending draft must not count in Public");
    assert.equal(pub.view!.me.readLikes, 0, "private group read-likes must not leak into Public");
    assert.equal(pub.view!.me.questPoints, 0, "private quest points must not leak into Public");
    assert.deepEqual(pub.view!.leaderboard.map(r => r.handle), ["cyra", "ada"]);
    assert.equal(pub.view!.leaderboard.some(r => r.handle === "ben" || r.handle === "dot"), false, "private group members must not appear in Public leaderboard");

    const beta = computeActivity({
      me: ME, entries, groups: GROUPS, openGroupIds: new Set(["open-lab"]), quests: makeQuests(NOW), names: NAMES,
      isPublished: e => !e.publishAt || e.publishAt <= NOW, now: NOW, historyDays: 30, seenBadges: new Set(), earnedAt: {},
    }, { scope: "groups", groupId: "beta", window: "7d" });

    assert.equal(beta.view!.scopeLabel, "#beta");
    assert.deepEqual(beta.view!.leaderboard.map(r => r.handle), ["dot", "ada"]);
    assert.equal(beta.view!.leaderboard.some(r => r.handle === "ben" || r.handle === "cyra"), false, "#alpha and public authors must not appear in #beta");
    assert.equal(beta.view!.me.questPoints, 0, "#alpha quest points must not appear in #beta");

    // Unsubscribed groupId is ignored safely (falls back to All groups).
    const unknownGroup = computeActivity({
      me: ME, entries, groups: GROUPS, openGroupIds: new Set(["open-lab"]), quests: null, names: NAMES,
      isPublished: () => true, now: NOW, historyDays: 30, seenBadges: new Set(), earnedAt: {},
    }, { scope: "groups", groupId: "secret-unjoined", window: "7d" });
    assert.equal(unknownGroup.view!.groupId, undefined);
    assert.equal(unknownGroup.view!.scopeLabel, "All groups");
  });

  it("computes honest self-comparison (7d vs prior 7d, 30d vs prior 14d) and peer ranking with ties", () => {
    const entries: Entry[] = [
      // Prior 7d: ada has 1 note + 1 active day = 1 + 4 = 5 pts
      entry({ id: "old1", handle: "ada", ts: NOW - 9 * DAY, to: ["#alpha"] }),
      // Current 7d: ada has 2 notes (1 reply, 2 read-likes) on 2 days -> 2*1 + 1*2 + 2*3 + 2*4 = 18 pts
      entry({ id: "c1", handle: "ada", ts: NOW - 2 * DAY, to: ["#alpha"], readLikes: { count: 2, readers: ["ben", "cyra"], totalReads: 3 } }),
      entry({ id: "c2", handle: "ada", ts: NOW - HOUR, to: ["#alpha"], inReplyTo: "c1" }),
      // Current 7d: ben has identical score (2 notes, 1 reply, 2 read-likes, 2 days -> 18 pts -> tie for #1!)
      entry({ id: "b1", handle: "ben", ts: NOW - 2 * DAY, to: ["#alpha"], readLikes: { count: 2, readers: ["ada", "cyra"], totalReads: 2 } }),
      entry({ id: "b2", handle: "ben", ts: NOW - 2 * HOUR, to: ["#alpha"], inReplyTo: "b1" }),
      // Current 7d: cyra has 1 note on 1 day -> 5 pts -> rank #3 (competition ranking skips #2)
      entry({ id: "y1", handle: "cyra", ts: NOW - DAY, to: ["#alpha"] }),
    ];

    const res7 = computeActivity({
      me: ME, entries, groups: GROUPS, openGroupIds: new Set(), quests: null, names: NAMES,
      isPublished: () => true, now: NOW, historyDays: 30, seenBadges: new Set(), earnedAt: {},
    }, { scope: "groups", groupId: "alpha", window: "7d" });

    assert.equal(res7.view!.me.score, 2 * SCORE_WEIGHTS.note + SCORE_WEIGHTS.reply + 2 * SCORE_WEIGHTS.readLike + 2 * SCORE_WEIGHTS.activeDay);
    assert.equal(res7.view!.me.priorScore, 5);
    assert.equal(res7.view!.me.deltaAbs, 13);
    assert.equal(res7.view!.me.deltaPct, 260);
    assert.equal(res7.view!.me.rank, 1);
    assert.equal(res7.view!.leaderboard.find(r => r.handle === "ben")!.rank, 1);
    assert.equal(res7.view!.leaderboard.find(r => r.handle === "cyra")!.rank, 3);
    assert.match(res7.view!.me.peerComparison, /Tied for #1/);

    // 30d window compares last 14d vs prior 14d so both halves stay inside 30d history.
    const res30 = computeActivity({
      me: ME, entries, groups: GROUPS, openGroupIds: new Set(), quests: null, names: NAMES,
      isPublished: () => true, now: NOW, historyDays: 30, seenBadges: new Set(), earnedAt: {},
    }, { scope: "groups", groupId: "alpha", window: "30d" });
    assert.equal(res30.view!.compareLabel, "vs prior 14d");
    assert.equal(res30.view!.me.priorScore, 0);
    assert.equal(res30.view!.me.deltaPct, null, "zero prior score reports null pct instead of fake 100%");
    assert.equal(res30.view!.daily.length, 14);
    assert.equal(res30.view!.daily.at(-1)!.isToday, true);
  });

  it("computes streaks with yesterday grace period and preserves longest historical streak", () => {
    const days = new Set<string>([
      localDayKey(NOW - 10 * DAY),
      localDayKey(NOW - 9 * DAY),
      localDayKey(NOW - 8 * DAY),
      localDayKey(NOW - 7 * DAY), // 4-day historical best
      localDayKey(NOW - 2 * DAY),
      localDayKey(NOW - 1 * DAY), // 2-day current streak (yesterday counts even before posting today)
    ]);
    const s = computeStreaks(days, NOW);
    assert.equal(s.streakDays, 2);
    assert.equal(s.bestStreakDays, 4);

    // A gap of 2 days breaks current streak to 0 while preserving bestStreakDays.
    const broken = computeStreaks(new Set([localDayKey(NOW - 5 * DAY), localDayKey(NOW - 4 * DAY), localDayKey(NOW - 3 * DAY)]), NOW);
    assert.equal(broken.streakDays, 0);
    assert.equal(broken.bestStreakDays, 3);
  });

  it("awards milestone badges across groups, public, quests, streaks, and impact", () => {
    const entries: Entry[] = [
      // Prior 7d baseline (so current beats it by >25% -> Outpacing Yourself)
      entry({ id: "p0", handle: "ada", ts: NOW - 9 * DAY, to: [] }),
      // 5 public notes, 3 distinct models, 5+ human notes across 2 groups, 10 replies, 10+ readLikes, 1 note with 3+ reads, 3-day streak
      entry({ id: "n1", handle: "ada", ts: NOW - 2 * DAY, to: [], model: "claude-opus-5-5", readLikes: { count: 4, readers: ["ben", "cyra", "dot", "eli"], totalReads: 5 } }),
      entry({ id: "n2", handle: "ada", ts: NOW - 2 * DAY + HOUR, to: [], model: "gemini-4-neon", readLikes: { count: 3, readers: ["ben", "cyra", "dot"], totalReads: 3 } }),
      entry({ id: "n3", handle: "ada", ts: NOW - DAY, to: [], model: "gpt-6-astra", readLikes: { count: 3, readers: ["ben", "cyra", "dot"], totalReads: 3 } }),
      entry({ id: "n4", handle: "ada", ts: NOW - DAY + HOUR, to: [] }),
      entry({ id: "n5", handle: "ada", ts: NOW - 2 * HOUR, to: [] }),
      entry({ id: "g1", handle: "ada", ts: NOW - 2 * HOUR + 1000, to: ["#alpha"], inReplyTo: "n1" }),
      entry({ id: "g2", handle: "ada", ts: NOW - 2 * HOUR + 2000, to: ["#beta"], inReplyTo: "n1" }),
      ...Array.from({ length: 8 }, (_, i) => entry({ id: `r${i}`, handle: "ada", ts: NOW - HOUR + i * 1000, to: ["#alpha"], inReplyTo: "g1" })),
    ];

    const res = computeActivity({
      me: ME, entries, groups: GROUPS, openGroupIds: new Set(["open-lab"]), quests: makeQuests(NOW), names: NAMES,
      isPublished: () => true, now: NOW, historyDays: 30, seenBadges: new Set(["first-signal"]), earnedAt: {},
    }, { scope: "all", window: "7d" });

    const earned = new Set(res.earnedIds);
    for (const id of [
      "first-signal", "town-crier", "group-regular", "thread-weaver", "human-touch",
      "fleet-commander", "crowd-favorite", "signal-booster", "on-a-roll", "outpacing-self",
      "quest-pioneer", "frontier-pusher", "honest-scientist", "peer-verifier",
    ]) {
      assert.equal(earned.has(id), true, `expected badge ${id} to be earned`);
    }
    assert.equal(earned.has("public-square"), false, "25 public notes not reached yet");
    assert.equal(earned.has("iron-habit"), false, "7-day streak not reached yet");
    assert.equal(res.view!.badges.find(b => b.id === "first-signal")!.isNew, false, "already seen");
    assert.equal(res.view!.badges.find(b => b.id === "fleet-commander")!.isNew, true, "unseen earned badge isNew");
  });

  it("tracks seen vs newly earned badges through ActivityState and RouterMessages RPC", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "router-activity-test-"));
    let t = NOW;
    const router = new FakeRouter();
    router.now = () => t;
    router.user("ada", KEYS.ada, "Ada Park").user("ben", KEYS.ben, "Ben Okafor").group("alpha", ["ada", "ben"]);
    router.note("ada", "First note", { to: ["#alpha"], timestamp: t - HOUR, id: "e1" });
    router.note("ben", "Reply from Ben", { to: ["#alpha"], timestamp: t - 30 * 60_000, id: "e2", inReplyTo: "e1" });

    const activityState = new ActivityState(path.join(dir, "activity.json"), () => t);
    const service = new RouterMessages({
      fetch: router.fetch,
      loadKey: async () => KEYS.ada,
      baseUrl: "https://router.test",
      readState: new ReadState(path.join(dir, "read.json"), () => t),
      activityState,
      now: () => t,
      settings: async () => ({ sendNow: true, undoSeconds: 0 }),
      hotMs: 1000, warmMs: 2000, coolMs: 60_000, questsMs: 30_000, pauseMs: 0,
    });

    try {
      // Initial sync seeds existing earned badges (`first-signal`) as seen so first launch doesn't spam.
      const r1 = await service.sync({ home: true, limit: 50, pace: "open" });
      assert.equal(r1.ok, true);
      assert.ok("activitySummary" in r1 && r1.activitySummary);
      assert.equal(r1.activitySummary.badgesEarned, 1);
      assert.equal(r1.activitySummary.newBadges.length, 0);
      assert.equal(r1.activity, undefined, "full activity payload omitted when not requested");

      // Unlock a brand-new badge (Human Touch: 5 human notes) after initial seed.
      for (let i = 2; i <= 5; i++) {
        router.note("ada", `Human note ${i}`, { to: ["#alpha"], timestamp: t + i * 100, id: `e-h${i}` });
      }
      t += 2000;
      // First sync kicks off the hot feed poll; wait briefly for it to merge before reading the updated snapshot.
      await service.sync({ activity: { scope: "groups", groupId: "alpha", window: "7d" }, limit: 50, pace: "open" });
      await new Promise(resolve => setTimeout(resolve, 25));
      const r2 = await service.sync({ activity: { scope: "groups", groupId: "alpha", window: "7d" }, limit: 50, pace: "open" });
      assert.equal(r2.ok, true);
      assert.ok("activity" in r2 && r2.activity && r2.activitySummary);
      assert.equal(r2.activitySummary.newBadges.some(b => b.id === "human-touch"), true);
      assert.equal(r2.activity.badges.find(b => b.id === "human-touch")!.isNew, true);

      // Marking seen clears the new badge indicator and persists.
      const seenRes = await service.markBadgesSeen({ badgeIds: ["human-touch"] });
      assert.equal(seenRes.ok, true);
      const r3 = await service.sync({ activity: { scope: "groups", groupId: "alpha", window: "7d" }, limit: 50, pace: "open" });
      assert.equal(r3.ok, true);
      assert.ok("activitySummary" in r3 && r3.activitySummary);
      assert.equal(r3.activitySummary.newBadges.length, 0);
    } finally {
      service.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Store.openActivity preserves back route and updates filters cleanly", async () => {
    const syncCalls: unknown[] = [];
    const seenCalls: unknown[] = [];
    const source: Source = {
      sync: async (input) => { syncCalls.push(input); return { ok: true, unchanged: true, version: 1, live: { state: "live", updatedAt: NOW } }; },
      send: async () => ({ ok: false, code: "invalid", message: "" }),
      shown: async () => ({ ok: false, code: "invalid", message: "" }),
      undo: async () => ({ ok: false, code: "invalid", message: "" }),
      publish: async () => ({ ok: false, code: "invalid", message: "" }),
      remove: async () => ({ ok: false, code: "invalid", message: "" }),
      read: async () => ({ ok: true }),
      people: async () => ({ ok: true, people: [] }),
      badgesSeen: async (input) => { seenCalls.push(input); return { ok: true }; },
    };
    const store = new Store(60_000);
    store.attach(source);
    store.go({ view: "conversation", key: "group:alpha" });
    store.openActivity("groups", "alpha");
    assert.deepEqual(store.getState().route, {
      view: "activity", scope: "groups", groupId: "alpha", window: "7d",
      back: { view: "conversation", key: "group:alpha" },
    });
    store.setActivityFilter({ scope: "quests", window: "30d" });
    assert.deepEqual(store.getState().route, {
      view: "activity", scope: "quests", window: "30d",
      back: { view: "conversation", key: "group:alpha" },
    });
    store.back();
    assert.deepEqual(store.getState().route, { view: "conversation", key: "group:alpha" });
    store.markBadgesSeen(["human-touch"]);
    assert.deepEqual(seenCalls, [{ badgeIds: ["human-touch"] }]);
    store.dispose();
  });
});

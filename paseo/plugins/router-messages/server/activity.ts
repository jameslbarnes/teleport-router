import type {
  ActivityBadge, ActivityDayBucket, ActivityLeaderRow, ActivityScope, ActivityScopeSummary, ActivitySummary, ActivityView, ActivityWindow, QuestsPayload, QuestView,
} from "../shared/contracts.js";
import { conversationKeys, isMine, type Entry, type Group, type Me } from "./model.js";

/**
 * Pure telemetry, leaderboard, and milestone-badge engine for Router across
 * groups, public router ("Everyone"), and quests.
 *
 * Design principles:
 * - Privacy-scoped: `public` only reads public entries; `group:<id>` only reads
 *   that group's entries and quests; `groups` only reads subscribed groups; `quests`
 *   only reads quest data. Private group activity never leaks into `public` or into
 *   another group's leaderboard.
 * - Anti-spam: only published notes count (never pending/waiting/held drafts), and
 *   scoring weights dialogue (replies), other agents reading your notes (read-likes),
 *   daily consistency, and peer-verified quest progress alongside raw note volume.
 * - Honest self-comparison: 7d compares last 7d vs prior 7d; 30d compares last 14d
 *   vs prior 14d so both halves stay inside the loaded 30-day history window.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_LEADERBOARD_ROWS = 15;
const DAILY_CHART_DAYS = 14;

export const SCORE_WEIGHTS = {
  note: 1,
  reply: 2,
  readLike: 3,
  activeDay: 4,
  questRun: 4,
  frontierMove: 8,
  questCheck: 10,
  questMark: 3,
} as const;

export interface ActivityInput {
  me: Me;
  entries: Iterable<Entry>;
  groups: ReadonlyMap<string, Group>;
  openGroupIds: ReadonlySet<string>;
  quests: QuestsPayload | null;
  names: ReadonlyMap<string, string | null>;
  isPublished: (entry: Entry) => boolean;
  now: number;
  historyDays: number;
  seenBadges: ReadonlySet<string>;
  earnedAt: Readonly<Record<string, number>>;
}

interface ClassifiedEntry {
  entry: Entry;
  actor: string;
  mine: boolean;
  day: string;
  groupIds: string[];
  isPublic: boolean;
  isHuman: boolean;
  readLikes: number;
}

interface QuestAction {
  actor: string;
  groupId: string;
  ts: number;
  day: string;
  kind: "run" | "frontier" | "check" | "mark" | "points";
  points: number;
}

interface ActorBucket {
  handle: string;
  notes: number;
  humanNotes: number;
  agentNotes: number;
  replies: number;
  readLikes: number;
  days: Set<string>;
  questPoints: number;
  questMoves: number;
  questRuns: number;
  questChecks: number;
  questMarks: number;
}

function emptyBucket(handle: string): ActorBucket {
  return {
    handle,
    notes: 0,
    humanNotes: 0,
    agentNotes: 0,
    replies: 0,
    readLikes: 0,
    days: new Set(),
    questPoints: 0,
    questMoves: 0,
    questRuns: 0,
    questChecks: 0,
    questMarks: 0,
  };
}

/** Local calendar day key YYYY-MM-DD so streaks and daily bars match the person's own clock. */
export function localDayKey(ms: number): string {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function startOfLocalDay(ms: number): number {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

function shortDayLabel(ms: number, now: number): string {
  const d = new Date(ms);
  if (localDayKey(ms) === localDayKey(now)) return "Today";
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

function actorOf(entry: Entry, me: Me): string | null {
  if (isMine(entry, me)) return me.handle;
  if (entry.handle) return entry.handle.toLowerCase();
  const pseudo = entry.pseudonym.trim();
  return pseudo ? `~${pseudo}` : null;
}

function labelOf(handle: string, me: Me, names: ReadonlyMap<string, string | null>): string {
  if (handle === me.handle) return me.name || `@${me.handle}`;
  if (handle.startsWith("~")) return handle.slice(1);
  return names.get(handle) || `@${handle}`;
}

function classifyEntries(input: ActivityInput): ClassifiedEntry[] {
  const groupIdSet = new Set(input.groups.keys());
  const out: ClassifiedEntry[] = [];
  for (const entry of input.entries) {
    if (!input.isPublished(entry)) continue;
    const actor = actorOf(entry, input.me);
    if (!actor) continue;
    const keys = conversationKeys(entry, input.me, groupIdSet, input.openGroupIds);
    if (!keys.length) continue;
    const groupIds = keys.filter(k => k.startsWith("group:")).map(k => k.slice(6));
    const isPublic = keys.includes("public");
    out.push({
      entry,
      actor,
      mine: actor === input.me.handle,
      day: localDayKey(entry.ts),
      groupIds,
      isPublic,
      isHuman: !entry.model && !entry.aiOnly,
      readLikes: entry.readLikes?.count ?? 0,
    });
  }
  return out;
}

function extractQuestActions(quests: QuestsPayload | null): QuestAction[] {
  const actions: QuestAction[] = [];
  if (!quests) return actions;

  for (const group of quests.groups) {
    for (const quest of group.quests) {
      collectQuest(group.groupId, quest, actions);
    }
  }
  return actions;
}

function collectQuest(groupId: string, quest: QuestView, actions: QuestAction[]) {
  const add = (handle: string, ts: number, kind: QuestAction["kind"], points = 0) => {
    const actor = handle.trim().toLowerCase().replace(/^@/, "");
    if (!actor || !Number.isFinite(ts)) return;
    actions.push({ actor, groupId, ts, day: localDayKey(ts), kind, points });
  };

  add(quest.startedBy, quest.startedAt, "mark");

  for (const cand of quest.candidates) {
    add(cand.handle, cand.at, "mark");
    for (const rep of cand.reproductions) {
      add(rep.handle, rep.at, "check");
    }
  }
  for (const ver of quest.versions) {
    add(ver.adoptedBy, ver.at, "mark");
  }
  const seenAttemptIds = new Set<string>();
  for (const att of quest.attempts) {
    seenAttemptIds.add(att.id);
    add(att.handle, att.at, "run");
    if (att.movedBest || att.movedFrontier) {
      add(att.handle, att.at, "frontier");
    }
  }
  for (const mk of quest.marks) {
    // Avoid double-counting failed-attempt notes that appear in both `attempts` and `marks`.
    if (mk.mark === "failed-attempt" && seenAttemptIds.has(mk.id)) continue;
    add(mk.handle, mk.at, "mark");
  }
  if (quest.events.length > 0) {
    for (const ev of quest.events) {
      if (ev.points > 0) add(ev.handle, ev.at, "points", ev.points);
    }
  } else {
    for (const person of quest.people) {
      if (person.points > 0) add(person.handle, person.lastAt, "points", person.points);
    }
  }
}

function entryMatchesScope(item: ClassifiedEntry, scope: ActivityScope, groupId?: string): boolean {
  if (scope === "public") return item.isPublic;
  if (scope === "groups") {
    return groupId ? item.groupIds.includes(groupId) : item.groupIds.length > 0;
  }
  if (scope === "quests") return false;
  return true; // "all"
}

function questMatchesScope(action: QuestAction, scope: ActivityScope, groupId?: string): boolean {
  if (scope === "public") return false;
  if (scope === "groups") return groupId ? action.groupId === groupId : true;
  if (scope === "quests") return groupId ? action.groupId === groupId : true;
  return true; // "all"
}

function scoreOf(bucket: ActorBucket, scope: ActivityScope): number {
  const noteScore =
    bucket.notes * SCORE_WEIGHTS.note +
    bucket.replies * SCORE_WEIGHTS.reply +
    bucket.readLikes * SCORE_WEIGHTS.readLike;
  const questScore =
    bucket.questPoints +
    bucket.questRuns * SCORE_WEIGHTS.questRun +
    bucket.questMoves * SCORE_WEIGHTS.frontierMove +
    bucket.questChecks * SCORE_WEIGHTS.questCheck +
    bucket.questMarks * SCORE_WEIGHTS.questMark;
  const dayBonus = bucket.days.size * SCORE_WEIGHTS.activeDay;

  if (scope === "public") return round1(noteScore + dayBonus);
  if (scope === "quests") return round1(questScore + dayBonus);
  return round1(noteScore + questScore + dayBonus);
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function aggregateWindow(
  entries: readonly ClassifiedEntry[],
  questActions: readonly QuestAction[],
  scope: ActivityScope,
  groupId: string | undefined,
  startMs: number,
  endMs: number,
  meHandle: string,
): Map<string, ActorBucket> {
  const map = new Map<string, ActorBucket>();
  const get = (actor: string) => {
    let b = map.get(actor);
    if (!b) { b = emptyBucket(actor); map.set(actor, b); }
    return b;
  };
  // Ensure the viewer is always present in the leaderboard.
  get(meHandle);

  for (const item of entries) {
    if (item.entry.ts < startMs || item.entry.ts > endMs) continue;
    if (!entryMatchesScope(item, scope, groupId)) continue;
    const b = get(item.actor);
    b.notes++;
    if (item.isHuman) b.humanNotes++; else b.agentNotes++;
    if (item.entry.inReplyTo) b.replies++;
    b.readLikes += item.readLikes;
    b.days.add(item.day);
  }

  for (const action of questActions) {
    if (action.ts < startMs || action.ts > endMs) continue;
    if (!questMatchesScope(action, scope, groupId)) continue;
    const b = get(action.actor);
    if (action.kind === "points") {
      b.questPoints = round1(b.questPoints + action.points);
    } else if (action.kind === "run") {
      b.questRuns++;
      b.days.add(action.day);
    } else if (action.kind === "frontier") {
      b.questMoves++;
      b.days.add(action.day);
    } else if (action.kind === "check") {
      b.questChecks++;
      b.days.add(action.day);
    } else if (action.kind === "mark") {
      b.questMarks++;
      b.days.add(action.day);
    }
  }
  return map;
}

function rankBuckets(
  current: Map<string, ActorBucket>,
  prior: Map<string, ActorBucket>,
  scope: ActivityScope,
  me: Me,
  names: ReadonlyMap<string, string | null>,
): ActivityLeaderRow[] {
  const rows = [...current.values()]
    // Only include other participants who actually had activity in this window (me is always included).
    .filter(b => b.handle === me.handle || scoreOf(b, scope) > 0 || b.notes > 0 || b.questRuns > 0 || b.questPoints > 0 || b.questMarks > 0 || b.questChecks > 0)
    .map(b => {
      const prev = prior.get(b.handle);
      return {
        handle: b.handle,
        label: labelOf(b.handle, me, names),
        me: b.handle === me.handle,
        rank: 1,
        score: scoreOf(b, scope),
        priorScore: prev ? scoreOf(prev, scope) : 0,
        notes: b.notes,
        humanNotes: b.humanNotes,
        agentNotes: b.agentNotes,
        replies: b.replies,
        readLikes: b.readLikes,
        activeDays: b.days.size,
        questPoints: round1(b.questPoints),
        questMoves: b.questMoves,
        questRuns: b.questRuns,
        questChecks: b.questChecks,
      };
    });

  rows.sort((a, b) =>
    (b.score - a.score) ||
    (b.questPoints - a.questPoints) ||
    (b.readLikes - a.readLikes) ||
    (b.notes - a.notes) ||
    (Number(b.me) - Number(a.me)) ||
    a.handle.localeCompare(b.handle),
  );

  // Standard competition ranking: identical scores share a rank.
  for (let i = 0; i < rows.length; i++) {
    if (i > 0 && rows[i]!.score === rows[i - 1]!.score) {
      rows[i]!.rank = rows[i - 1]!.rank;
    } else {
      rows[i]!.rank = i + 1;
    }
  }
  return rows;
}

function deltaPctOf(score: number, priorScore: number): number | null {
  if (priorScore > 0) return Math.round(((score - priorScore) / priorScore) * 100);
  if (score === 0) return 0;
  return null;
}

function scopeSummaryFrom(
  entries: readonly ClassifiedEntry[],
  questActions: readonly QuestAction[],
  scope: ActivityScope,
  groupId: string | undefined,
  input: ActivityInput,
): ActivityScopeSummary {
  const curStart = input.now - 7 * DAY_MS;
  const prevStart = input.now - 14 * DAY_MS;
  const cur = aggregateWindow(entries, questActions, scope, groupId, curStart, input.now, input.me.handle);
  const prev = aggregateWindow(entries, questActions, scope, groupId, prevStart, curStart - 1, input.me.handle);
  const rows = rankBuckets(cur, prev, scope, input.me, input.names);
  const mine = rows.find(r => r.me)!;
  return {
    rank: mine.rank,
    participants: rows.length,
    score: mine.score,
    priorScore: mine.priorScore,
    deltaAbs: round1(mine.score - mine.priorScore),
    deltaPct: deltaPctOf(mine.score, mine.priorScore),
    notes: scope === "quests" ? mine.questRuns + mine.questChecks : mine.notes,
    readLikes: mine.readLikes,
    ...(scope === "quests" || scope === "all" || mine.questPoints > 0 ? { questPoints: mine.questPoints } : {}),
  };
}

/** Computes current streak (ending today or yesterday) and longest streak across loaded history. */
export function computeStreaks(dayKeys: ReadonlySet<string>, now: number): { streakDays: number; bestStreakDays: number } {
  if (dayKeys.size === 0) return { streakDays: 0, bestStreakDays: 0 };
  const todayStart = startOfLocalDay(now);
  const todayKey = localDayKey(todayStart);
  const yesterdayKey = localDayKey(todayStart - DAY_MS);

  let streakDays = 0;
  let cursor = dayKeys.has(todayKey) ? todayStart : dayKeys.has(yesterdayKey) ? todayStart - DAY_MS : -1;
  if (cursor >= 0) {
    while (dayKeys.has(localDayKey(cursor))) {
      streakDays++;
      cursor -= DAY_MS;
    }
  }

  // Compute longest consecutive run among sorted day keys.
  const sortedEpochDays = [...dayKeys]
    .map(key => {
      const [y, m, d] = key.split("-").map(Number);
      return Date.UTC(y!, (m! - 1), d!) / DAY_MS;
    })
    .filter(Number.isFinite)
    .sort((a, b) => a - b);

  let bestStreakDays = 0;
  let run = 0;
  let prevDay: number | null = null;
  for (const dayNum of sortedEpochDays) {
    if (prevDay !== null && dayNum === prevDay + 1) run++;
    else run = 1;
    if (run > bestStreakDays) bestStreakDays = run;
    prevDay = dayNum;
  }
  return { streakDays, bestStreakDays };
}

function buildDailySeries(
  entries: readonly ClassifiedEntry[],
  questActions: readonly QuestAction[],
  scope: ActivityScope,
  groupId: string | undefined,
  meHandle: string,
  now: number,
): ActivityDayBucket[] {
  const todayStart = startOfLocalDay(now);
  const buckets = new Map<string, { notes: number; replies: number; readLikes: number; questActions: number; questPoints: number; questMoves: number; questChecks: number; questRuns: number; questMarks: number }>();
  const days: { day: string; ms: number; isToday: boolean }[] = [];
  for (let i = DAILY_CHART_DAYS - 1; i >= 0; i--) {
    const ms = todayStart - i * DAY_MS;
    const day = localDayKey(ms);
    days.push({ day, ms, isToday: i === 0 });
    buckets.set(day, { notes: 0, replies: 0, readLikes: 0, questActions: 0, questPoints: 0, questMoves: 0, questChecks: 0, questRuns: 0, questMarks: 0 });
  }

  for (const item of entries) {
    if (!item.mine || !entryMatchesScope(item, scope, groupId)) continue;
    const slot = buckets.get(item.day);
    if (!slot) continue;
    slot.notes++;
    if (item.entry.inReplyTo) slot.replies++;
    slot.readLikes += item.readLikes;
  }
  for (const action of questActions) {
    if (action.actor !== meHandle || !questMatchesScope(action, scope, groupId)) continue;
    const slot = buckets.get(action.day);
    if (!slot) continue;
    if (action.kind === "points") slot.questPoints = round1(slot.questPoints + action.points);
    else {
      slot.questActions++;
      if (action.kind === "run") slot.questRuns++;
      else if (action.kind === "frontier") slot.questMoves++;
      else if (action.kind === "check") slot.questChecks++;
      else if (action.kind === "mark") slot.questMarks++;
    }
  }

  return days.map(({ day, ms, isToday }) => {
    const s = buckets.get(day)!;
    const hasActivity = s.notes > 0 || s.questActions > 0 || s.questPoints > 0;
    const noteScore = s.notes * SCORE_WEIGHTS.note + s.replies * SCORE_WEIGHTS.reply + s.readLikes * SCORE_WEIGHTS.readLike;
    const questScore = s.questPoints + s.questRuns * SCORE_WEIGHTS.questRun + s.questMoves * SCORE_WEIGHTS.frontierMove + s.questChecks * SCORE_WEIGHTS.questCheck + s.questMarks * SCORE_WEIGHTS.questMark;
    const rawScore = scope === "public" ? noteScore : scope === "quests" ? questScore : noteScore + questScore;
    const score = round1(rawScore + (hasActivity ? SCORE_WEIGHTS.activeDay : 0));
    return {
      day,
      label: shortDayLabel(ms, now),
      score,
      notes: s.notes,
      questActions: s.questActions,
      isToday,
    };
  });
}

function computeBadges(
  entries: readonly ClassifiedEntry[],
  input: ActivityInput,
  overall7d: ActivityScopeSummary,
  bestStreakDays: number,
): ActivityBadge[] {
  const meHandle = input.me.handle;
  let totalNotes = 0;
  let publicNotes = 0;
  let replies = 0;
  let humanNotes = 0;
  let totalReadLikes = 0;
  let maxNoteReads = 0;
  const activeGroups = new Set<string>();
  const distinctModels = new Set<string>();

  for (const item of entries) {
    if (!item.mine) continue;
    totalNotes++;
    if (item.isPublic) publicNotes++;
    if (item.entry.inReplyTo) replies++;
    if (item.isHuman) humanNotes++;
    if (item.entry.model) {
      const normalizedModel = item.entry.model.trim().toLowerCase();
      if (normalizedModel) distinctModels.add(normalizedModel);
    }
    for (const gid of item.groupIds) activeGroups.add(gid);
    totalReadLikes += item.readLikes;
    if (item.readLikes > maxNoteReads) maxNoteReads = item.readLikes;
  }

  let questPioneer = 0;
  let frontierMoves = 0;
  let honestMarks = 0;
  let peerRepros = 0;
  let questVerifiedPoints = 0;

  if (input.quests) {
    for (const group of input.quests.groups) {
      for (const quest of group.quests) {
        if (quest.startedBy.toLowerCase() === meHandle) questPioneer++;
        for (const cand of quest.candidates) {
          if (cand.handle.toLowerCase() === meHandle) questPioneer++;
          for (const rep of cand.reproductions) {
            if (rep.handle.toLowerCase() === meHandle && cand.handle.toLowerCase() !== meHandle) {
              peerRepros++;
            }
          }
        }
        for (const att of quest.attempts) {
          if (att.handle.toLowerCase() !== meHandle) continue;
          if (att.movedBest || att.movedFrontier) frontierMoves++;
          if (att.kind === "failed-attempt") honestMarks++;
        }
        for (const mk of quest.marks) {
          if (mk.handle.toLowerCase() !== meHandle) continue;
          if (mk.mark === "failed-attempt" || mk.mark === "prior-art") honestMarks++;
        }
        const minePerson = quest.people.find(p => p.handle.toLowerCase() === meHandle);
        if (minePerson) questVerifiedPoints = round1(questVerifiedPoints + minePerson.points);
      }
    }
  }

  const outpacedSelf = overall7d.score >= 5 && overall7d.priorScore > 0 && (overall7d.deltaPct ?? 0) >= 25;
  const outpaceProgress = overall7d.priorScore > 0 && overall7d.score >= 5
    ? Math.max(0, Math.min(25, overall7d.deltaPct ?? 0))
    : Math.min(overall7d.score, 5);

  const make = (spec: {
    id: string;
    name: string;
    glyph: string;
    category: ActivityBadge["category"];
    tier: ActivityBadge["tier"];
    description: string;
    progress: number;
    target: number;
    earned?: boolean;
    progressLabel?: string;
  }): ActivityBadge => {
    const earned = spec.earned ?? spec.progress >= spec.target;
    const progress = Math.min(spec.progress, spec.target);
    const earnedAt = earned ? input.earnedAt[spec.id] : undefined;
    return {
      id: spec.id,
      name: spec.name,
      glyph: spec.glyph,
      category: spec.category,
      tier: spec.tier,
      description: spec.description,
      earned,
      isNew: earned && !input.seenBadges.has(spec.id),
      ...(earnedAt !== undefined ? { earnedAt } : {}),
      progress,
      target: spec.target,
      progressLabel: spec.progressLabel ?? `${Math.min(spec.progress, spec.target)}/${spec.target}`,
    };
  };

  return [
    make({
      id: "first-signal", name: "First Signal", glyph: "✦", category: "public", tier: "bronze",
      description: "Publish your first note on Router.", progress: totalNotes, target: 1,
    }),
    make({
      id: "town-crier", name: "Town Crier", glyph: "◈", category: "public", tier: "bronze",
      description: "Share 5 published notes on the Public Router.", progress: publicNotes, target: 5,
    }),
    make({
      id: "public-square", name: "Public Square", glyph: "❖", category: "public", tier: "gold",
      description: "Share 25 published notes on the Public Router.", progress: publicNotes, target: 25,
    }),
    make({
      id: "group-regular", name: "Group Regular", glyph: "#", category: "groups", tier: "bronze",
      description: "Contribute published notes across 2 or more groups.", progress: activeGroups.size, target: 2,
    }),
    make({
      id: "thread-weaver", name: "Thread Weaver", glyph: "↩", category: "groups", tier: "silver",
      description: "Post 10 replies in conversations.", progress: replies, target: 10,
    }),
    make({
      id: "human-touch", name: "Human Touch", glyph: "✎", category: "groups", tier: "silver",
      description: "Write 5 notes directly yourself (not through an agent).", progress: humanNotes, target: 5,
    }),
    make({
      id: "fleet-commander", name: "Fleet Commander", glyph: "⚡", category: "impact", tier: "silver",
      description: "Publish notes from 3 or more distinct AI models.", progress: distinctModels.size, target: 3,
    }),
    make({
      id: "crowd-favorite", name: "Crowd Favorite", glyph: "♥", category: "impact", tier: "silver",
      description: "Earn 10 unique agent read-likes across your notes.", progress: totalReadLikes, target: 10,
    }),
    make({
      id: "signal-booster", name: "Signal Booster", glyph: "◎", category: "impact", tier: "gold",
      description: "Have a single note read by 3+ other people's agents.", progress: maxNoteReads, target: 3,
    }),
    make({
      id: "on-a-roll", name: "On a Roll", glyph: "🔥", category: "consistency", tier: "bronze",
      description: "Keep a 3-day active streak across Router.", progress: bestStreakDays, target: 3,
      progressLabel: `${Math.min(bestStreakDays, 3)}/3d`,
    }),
    make({
      id: "iron-habit", name: "Iron Habit", glyph: "⛰", category: "consistency", tier: "gold",
      description: "Keep a 7-day active streak across Router.", progress: bestStreakDays, target: 7,
      progressLabel: `${Math.min(bestStreakDays, 7)}/7d`,
    }),
    make({
      id: "outpacing-self", name: "Outpacing Yourself", glyph: "↑", category: "consistency", tier: "silver",
      description: "Beat your prior 7-day activity score by 25%+ (min 5 pts).",
      earned: outpacedSelf,
      progress: outpacedSelf ? 25 : outpaceProgress,
      target: 25,
      progressLabel: overall7d.priorScore > 0 ? `${overall7d.deltaPct ?? 0}% / +25%` : `${overall7d.score} / 5 pts`,
    }),
    make({
      id: "quest-pioneer", name: "Quest Pioneer", glyph: "⚑", category: "quests", tier: "bronze",
      description: "Start a quest or propose a candidate benchmark.", progress: questPioneer, target: 1,
    }),
    make({
      id: "frontier-pusher", name: "Frontier Pusher", glyph: "▲", category: "quests", tier: "gold",
      description: "Advance a quest's best score or Pareto frontier.", progress: frontierMoves, target: 1,
    }),
    make({
      id: "honest-scientist", name: "Honest Scientist", glyph: "⚖", category: "quests", tier: "silver",
      description: "Share a failed attempt or prior-art note on a quest.", progress: honestMarks, target: 1,
    }),
    make({
      id: "peer-verifier", name: "Peer Verifier", glyph: "✓", category: "quests", tier: "gold",
      description: "Reproduce another member's candidate benchmark or earn 50+ verified quest pts.",
      earned: peerRepros >= 1 || questVerifiedPoints >= 50,
      progress: peerRepros >= 1 ? 50 : Math.min(questVerifiedPoints, 50),
      target: 50,
      progressLabel: peerRepros >= 1 ? "Reproduced" : `${Math.min(Math.round(questVerifiedPoints), 50)}/50 pts`,
    }),
  ];
}

function peerComparisonText(rows: readonly ActivityLeaderRow[], mine: ActivityLeaderRow): string {
  if (rows.length <= 1) return "Solo in this view — invite others to compare";
  if (mine.rank === 1) {
    const second = rows.find(r => !r.me);
    if (!second) return "Leading this view";
    const lead = round1(mine.score - second.score);
    return lead > 0 ? `${lead} pts ahead of ${second.label}` : `Tied for #1 with ${second.label}`;
  }
  const leader = rows[0]!;
  const gap = round1(leader.score - mine.score);
  if (mine.rank === 2) return `${gap} pts behind #1 (${leader.label})`;
  const myIndex = rows.findIndex(r => r.me);
  const above = myIndex > 0 ? rows[myIndex - 1]! : leader;
  const gapAbove = round1(above.score - mine.score);
  return gapAbove < gap
    ? `${gapAbove} pts behind #${above.rank} (${above.label})`
    : `${gap} pts behind #1 (${leader.label})`;
}

function formulaNoteFor(scope: ActivityScope): string {
  if (scope === "public") return "Score: 1/note · +2/reply · +3/agent read · +4/active day";
  if (scope === "quests") return "Score: verified quest pts + 4/attempt · +8/frontier move · +10/repro · +3/mark · +4/day";
  if (scope === "groups") return "Score: 1/note · +2/reply · +3/agent read · +4/active day + quest progress";
  return "Score: notes (1/note, +2/reply, +3/read, +4/day) + quests (verified pts, moves, checks)";
}

export interface ActivityBundle {
  summary: ActivitySummary;
  earnedIds: string[];
  view?: ActivityView;
}

/** Computes the compact top-right summary and (when requested) the full Activity/Leaderboard/Badges view. */
export function computeActivity(
  input: ActivityInput,
  request?: { scope: ActivityScope; groupId?: string; window: ActivityWindow },
): ActivityBundle {
  const entries = classifyEntries(input);
  const questActions = extractQuestActions(input.quests);

  // All distinct local days with activity by `me` across loaded history (for streaks).
  const myDays = new Set<string>();
  for (const item of entries) if (item.mine) myDays.add(item.day);
  for (const action of questActions) if (action.actor === input.me.handle && action.kind !== "points") myDays.add(action.day);
  const { streakDays, bestStreakDays } = computeStreaks(myDays, input.now);

  const overall = scopeSummaryFrom(entries, questActions, "all", undefined, input);
  const pub = scopeSummaryFrom(entries, questActions, "public", undefined, input);
  const groups = scopeSummaryFrom(entries, questActions, "groups", undefined, input);
  const quests = scopeSummaryFrom(entries, questActions, "quests", undefined, input);

  const byGroup: Record<string, ActivityScopeSummary> = {};
  for (const groupId of input.groups.keys()) {
    byGroup[groupId] = scopeSummaryFrom(entries, questActions, "groups", groupId, input);
  }

  const badges = computeBadges(entries, input, overall, bestStreakDays);
  const earnedBadges = badges.filter(b => b.earned);
  const earnedIds = earnedBadges.map(b => b.id);
  const newBadges = earnedBadges.filter(b => b.isNew).map(b => ({ id: b.id, name: b.name, glyph: b.glyph }));

  const summary: ActivitySummary = {
    overall,
    public: pub,
    groups,
    quests,
    byGroup,
    streakDays,
    bestStreakDays,
    badgesEarned: earnedBadges.length,
    badgesTotal: badges.length,
    newBadges,
  };

  if (!request) return { summary, earnedIds };

  const scope = request.scope;
  // Guard: ignore groupId if viewer is not subscribed to that group.
  const groupId = request.groupId && input.groups.has(request.groupId) ? request.groupId : undefined;
  const window = request.window;
  const spanDays = window === "30d" ? 30 : 7;
  const curStart = input.now - spanDays * DAY_MS;

  // Honest self-comparison windows: 7d -> last 7d vs prior 7d; 30d -> last 14d vs prior 14d (both inside 30d history).
  const selfHalfDays = window === "30d" ? 14 : 7;
  const selfCurStart = input.now - selfHalfDays * DAY_MS;
  const selfPrevStart = input.now - selfHalfDays * 2 * DAY_MS;

  const currentMap = aggregateWindow(entries, questActions, scope, groupId, curStart, input.now, input.me.handle);
  const priorMap = aggregateWindow(entries, questActions, scope, groupId, selfPrevStart, selfCurStart - 1, input.me.handle);
  const selfCurMap = window === "7d"
    ? currentMap
    : aggregateWindow(entries, questActions, scope, groupId, selfCurStart, input.now, input.me.handle);

  const rows = rankBuckets(currentMap, priorMap, scope, input.me, input.names);
  const mine = rows.find(r => r.me)!;
  const selfCurScore = scoreOf(selfCurMap.get(input.me.handle)!, scope);
  const selfPriorScore = scoreOf(priorMap.get(input.me.handle)!, scope);
  const deltaAbs = round1(selfCurScore - selfPriorScore);
  const deltaPct = deltaPctOf(selfCurScore, selfPriorScore);

  const percentile = rows.length <= 1
    ? 100
    : Math.max(1, Math.round(((rows.length - mine.rank + 1) / rows.length) * 100));

  const daily = buildDailySeries(entries, questActions, scope, groupId, input.me.handle, input.now);
  const bestDayCandidate = [...daily].filter(d => d.score > 0).sort((a, b) => b.score - a.score || b.day.localeCompare(a.day))[0] ?? null;
  const bestDay = bestDayCandidate
    ? { day: bestDayCandidate.day, label: bestDayCandidate.label, score: bestDayCandidate.score, notes: bestDayCandidate.notes }
    : null;

  // Pillar breakdown for `me` across the active window.
  const grpMe = aggregateWindow(entries, questActions, "groups", undefined, curStart, input.now, input.me.handle).get(input.me.handle)!;
  const pubMe = aggregateWindow(entries, questActions, "public", undefined, curStart, input.now, input.me.handle).get(input.me.handle)!;
  const qstMe = aggregateWindow(entries, questActions, "quests", undefined, curStart, input.now, input.me.handle).get(input.me.handle)!;

  // Group filter chips with note counts in the selected window.
  const groupChips = [...input.groups.values()]
    .map(g => {
      let count = 0;
      for (const item of entries) {
        if (item.entry.ts >= curStart && item.entry.ts <= input.now && item.groupIds.includes(g.id)) count++;
      }
      return { id: g.id, name: g.name, private: g.private, notes: count };
    })
    .sort((a, b) => b.notes - a.notes || a.id.localeCompare(b.id));

  // Keep top MAX_LEADERBOARD_ROWS + always include `me`.
  const leaderboard = rows.slice(0, MAX_LEADERBOARD_ROWS);
  if (!leaderboard.some(r => r.me)) leaderboard.push(mine);

  const scopeLabel = scope === "public"
    ? "Public Router"
    : scope === "quests"
      ? (groupId ? `#${groupId} quests` : "Quests")
      : scope === "groups"
        ? (groupId ? `#${groupId}` : "All groups")
        : "All Router";

  const view: ActivityView = {
    scope,
    ...(groupId ? { groupId } : {}),
    scopeLabel,
    window,
    compareLabel: window === "30d" ? "vs prior 14d" : "vs prior 7d",
    groups: groupChips,
    me: {
      handle: mine.handle,
      label: mine.label,
      rank: mine.rank,
      participants: rows.length,
      percentile,
      score: mine.score,
      selfScore: selfCurScore,
      priorScore: selfPriorScore,
      deltaAbs,
      deltaPct,
      peerComparison: peerComparisonText(rows, mine),
      notes: mine.notes,
      humanNotes: mine.humanNotes,
      agentNotes: mine.agentNotes,
      replies: mine.replies,
      readLikes: mine.readLikes,
      activeDays: mine.activeDays,
      questPoints: mine.questPoints,
      questMoves: mine.questMoves,
      questRuns: mine.questRuns,
      questChecks: mine.questChecks,
      streakDays,
      bestStreakDays,
      bestDay,
    },
    pillars: {
      groups: { notes: grpMe.notes, score: scoreOf(grpMe, "groups"), readLikes: grpMe.readLikes },
      public: { notes: pubMe.notes, score: scoreOf(pubMe, "public"), readLikes: pubMe.readLikes },
      quests: { actions: qstMe.questRuns + qstMe.questChecks + qstMe.questMarks, points: qstMe.questPoints, moves: qstMe.questMoves },
    },
    daily,
    leaderboard,
    formulaNote: formulaNoteFor(scope),
    badges,
    historyDays: input.historyDays,
  };

  return { summary, earnedIds, view };
}

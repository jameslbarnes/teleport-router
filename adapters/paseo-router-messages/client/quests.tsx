import { createElement, useMemo, useState, type ReactNode } from "react";
import { Platform, Pressable, ScrollView, Text, TextInput as NativeTextInput, View } from "react-native";
import * as hostUi from "@getpaseo/plugin/client/ui";
import type {
  QuestAttempt, QuestCandidate, QuestDataRequest, QuestGroup, QuestMarkKind, QuestStage, QuestView, QuestsPayload,
} from "../shared/contracts";
import { alpha, initials, shortWhen, tint, type Colors } from "./format";
import {
  adoptCandidateHandoff, benchmarkSeries, createQuestHandoff, dataRequestHandoff, formatScore, logAttemptHandoff, postMarkHandoff,
  proposeBenchmarkHandoff, questTitle, reproduceCandidateHandoff, slugifyQuest, startQuestHandoff,
} from "./quest-handoff";
import { newElsewhere, type State, type Store } from "./store";

const HostIcon = (hostUi as { Icon?: (props: { name: string; size?: number; color?: string }) => ReactNode }).Icon;
const HostTextInput = (hostUi as unknown as { TextInput?: typeof NativeTextInput }).TextInput ?? NativeTextInput;

function Icon({ name, size = 15, color, fallback }: { name: string; size?: number; color: string; fallback: string }) {
  if (HostIcon) return <>{HostIcon({ name, size, color })}</>;
  return <Text style={{ fontSize: size * 0.85, lineHeight: size, color, width: size, textAlign: "center" }}>{fallback}</Text>;
}

function PersonAvatar({ handle, size, colors }: { handle: string; size: number; colors: Colors }) {
  const { background, foreground } = tint(handle, colors);
  return <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants"
    style={{ width: size, height: size, borderRadius: size / 2, backgroundColor: background, alignItems: "center", justifyContent: "center" }}>
    <Text style={{ color: foreground, fontSize: Math.round(size * 0.42), fontWeight: "700" }}>{initials(handle)}</Text>
  </View>;
}

/** Tiny inline sparkline for climbing quest cards in the sidebar (safe web SVG; empty on native). */
function MiniSparkline({ points, color }: { points: number[]; color: string }) {
  if (Platform.OS !== "web" || points.length < 2) return null;
  const w = 68, h = 24, pad = 3;
  const min = Math.min(...points), max = Math.max(...points);
  const span = max - min || 1;
  const coords = points.map((v, i) => {
    const x = pad + (i / (points.length - 1)) * (w - pad * 2);
    const y = h - pad - ((v - min) / span) * (h - pad * 2);
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  }).join(" ");
  return createElement("svg", { width: w, height: h, viewBox: `0 0 ${w} ${h}`, style: { flexShrink: 0, overflow: "visible" } },
    createElement("polyline", { points: coords, fill: "none", stroke: color, strokeWidth: 2, strokeLinecap: "round", strokeLinejoin: "round" }),
  );
}

/** Full benchmark trend chart with optional noise band and dashed aim line (inspired by Astra's detail mockup). */
function BenchmarkChart({ quest, colors }: { quest: QuestView; colors: Colors }) {
  const b = quest.benchmark;
  const series = useMemo(() => benchmarkSeries(quest), [quest]);
  if (!b || series.length < 2) return null;
  const candidate = quest.candidates.find(c => c.fields.scenario === b.scenario);
  const noise = candidate?.fields.noise ?? b.minGain ?? 0;
  const vals = series.map(p => p.score);
  if (quest.aim !== undefined) vals.push(quest.aim);
  const rawMin = Math.min(...vals) - noise;
  const rawMax = Math.max(...vals) + noise;
  const padVal = (rawMax - rawMin) * 0.14 || 1;
  const min = rawMin - padVal, max = rawMax + padVal, span = max - min || 1;

  if (Platform.OS !== "web") {
    return <View style={{ marginTop: 6, flexDirection: "row", alignItems: "flex-end", gap: 4, height: 48 }}>
      {series.map((p, idx) => {
        const pct = Math.max(12, Math.round(((p.score - min) / span) * 100));
        return <View key={idx} style={{ flex: 1, height: `${pct}%`, borderRadius: 3, backgroundColor: p.checked ? colors.accent : alpha(colors.accent, 0.45, colors.border) }} />;
      })}
    </View>;
  }

  const w = 316, h = 112, left = 6, right = 42, top = 14, bottom = 18;
  const plotW = w - left - right, plotH = h - top - bottom;
  const xOf = (i: number) => left + (series.length === 1 ? plotW / 2 : (i / (series.length - 1)) * plotW);
  const yOf = (v: number) => top + (1 - (v - min) / span) * plotH;

  const linePts = series.map((p, i) => `${xOf(i).toFixed(1)},${yOf(p.score).toFixed(1)}`).join(" ");
  const bandPts = noise > 0
    ? [
      ...series.map((p, i) => `${xOf(i).toFixed(1)},${yOf(p.score + noise).toFixed(1)}`),
      ...[...series].reverse().map((p, ri) => `${xOf(series.length - 1 - ri).toFixed(1)},${yOf(p.score - noise).toFixed(1)}`),
    ].join(" ")
    : "";
  const first = series[0]!, last = series.at(-1)!;
  const aimY = quest.aim !== undefined ? yOf(quest.aim) : null;
  const stroke = colors.statusSuccess || colors.accent;

  return <View testID="router-quest-chart" style={{ marginTop: 6 }}>
    {createElement("svg", { width: "100%", height: h, viewBox: `0 0 ${w} ${h}`, preserveAspectRatio: "none", style: { display: "block" } },
      // Subtle grid baseline
      createElement("line", { x1: left, y1: h - bottom, x2: w - right, y2: h - bottom, stroke: colors.border, strokeWidth: 1 }),
      // Noise band
      bandPts ? createElement("polygon", { points: bandPts, fill: alpha(stroke, 0.16, colors.surface2) }) : null,
      // Aim dashed line
      aimY !== null ? createElement("line", { x1: left, y1: aimY, x2: w - right, y2: aimY, stroke: colors.foregroundMuted, strokeWidth: 1, strokeDasharray: "4 4" }) : null,
      aimY !== null ? createElement("text", { x: w - right + 4, y: aimY + 3, fill: colors.foregroundMuted, fontSize: 10 }, `Aim ${formatScore(quest.aim!)}`) : null,
      // Score line
      createElement("polyline", { points: linePts, fill: "none", stroke, strokeWidth: 2.2, strokeLinecap: "round", strokeLinejoin: "round" }),
      // Start and end dots + labels
      createElement("circle", { cx: xOf(0), cy: yOf(first.score), r: 3.5, fill: stroke }),
      createElement("text", { x: xOf(0), y: Math.max(10, yOf(first.score) - 6), fill: colors.foreground, fontSize: 10.5, fontWeight: "600" }, formatScore(first.score)),
      createElement("circle", { cx: xOf(series.length - 1), cy: yOf(last.score), r: 3.8, fill: last.checked ? stroke : colors.statusWarning }),
      createElement("text", { x: Math.min(w - right + 4, xOf(series.length - 1) + 5), y: yOf(last.score) + 3, fill: colors.foreground, fontSize: 10.5, fontWeight: "700" }, formatScore(last.score)),
    )}
  </View>;
}

// ── Sidebar Quests Section (shown above Groups in ListView) ──────────────────

export function QuestsSection({ quests, store, colors }: { quests: QuestsPayload; store: Store; colors: Colors }) {
  const rows = useMemo(() => {
    const out: Array<{ group: QuestGroup; quest: QuestView }> = [];
    for (const group of quests.groups) for (const quest of group.quests) out.push({ group, quest });
    return out;
  }, [quests]);
  const canCreate = quests.groups.some(g => g.viewerIsAdmin !== false) && (quests.capabilities.questWrites || store.handoffAvailable);
  if (!quests.groups.length) return null;

  return <View testID="router-quests-section" style={{ marginTop: 8, marginBottom: 4 }}>
    <View style={{ flexDirection: "row", alignItems: "center", marginHorizontal: 12, marginBottom: 6, minHeight: 22 }}>
      <Text accessibilityRole="header" style={{ flex: 1, fontSize: 12, fontWeight: "600", letterSpacing: 0.6, color: colors.foregroundMuted, textTransform: "uppercase" }}>
        Quests{rows.length > 0 ? <Text style={{ color: colors.accent }}>{`  ${rows.length}`}</Text> : null}
      </Text>
      {canCreate && <Pressable testID="router-quest-new-btn" accessibilityRole="button" accessibilityLabel="New quest"
        onPress={() => store.go({ view: "new-quest", groupId: quests.groups[0]?.groupId })}
        style={(s) => ({ paddingHorizontal: 7, paddingVertical: 2, borderRadius: 6, backgroundColor: (s as { hovered?: boolean }).hovered || s.pressed ? colors.surface2 : "transparent" })}>
        <Text style={{ fontSize: 12.5, fontWeight: "600", color: colors.accent }}>+ New</Text>
      </Pressable>}
    </View>
    {rows.length === 0
      ? <Text style={{ marginHorizontal: 12, marginBottom: 6, fontSize: 13.5, color: colors.foregroundMuted }}>
        No quests in your enabled groups yet.
      </Text>
      : <View style={{ gap: 6, paddingHorizontal: 8 }}>
        {rows.map(({ group, quest }) => <QuestCard key={`${group.groupId}:${quest.name}`} group={group} quest={quest} colors={colors}
          onPress={() => store.go({ view: "quest", groupId: group.groupId, name: quest.name })} />)}
      </View>}
  </View>;
}

function QuestCard({ group, quest, colors, onPress }: { group: QuestGroup; quest: QuestView; colors: Colors; onPress(): void }) {
  const b = quest.benchmark;
  const series = useMemo(() => benchmarkSeries(quest).map(p => p.score), [quest]);
  const reproduced = quest.candidates.filter(c => c.status === "reproduced").length;
  const incomingData = (quest.dataRequests ?? []).filter(r => r.direction === "incoming" && (r.state === "pending" || r.state === "answered")).length;
  const workingCount = quest.workingNow?.length ?? 0;

  let subtitle = "";
  if (quest.stage === "climbing" && b) {
    const score = b.best ? `${formatScore(b.best.score)} now`
      : b.selfBest ? `${formatScore(b.selfBest.score)} self-checked`
      : b.baseline !== undefined ? `baseline ${formatScore(b.baseline)}` : "no score yet";
    subtitle = `Climbing · ${score}${quest.aim !== undefined ? `, aim ${formatScore(quest.aim)}` : ""}`;
  } else if (quest.stage === "searching") {
    subtitle = quest.candidates.length
      ? `Searching · ${quest.candidates.length} candidate${quest.candidates.length === 1 ? "" : "s"}, ${reproduced} reproduced`
      : "Searching · defining the measure";
  } else if (quest.stage === "done") {
    subtitle = `Done${quest.aimReached ? " · aim reached" : ""}`;
  } else {
    subtitle = "Stopped";
  }

  return <Pressable testID={`router-quest-card-${group.groupId}-${quest.name}`} accessibilityRole="button"
    accessibilityLabel={`Quest ${questTitle(quest.name)} in #${group.groupId}: ${subtitle}`} onPress={onPress}
    style={(s) => ({
      paddingHorizontal: 11, paddingVertical: 9, borderRadius: 10, borderWidth: 1, borderColor: colors.border,
      backgroundColor: (s as { hovered?: boolean }).hovered || s.pressed ? colors.surface2 : colors.surface1, gap: 5,
    })}>
    <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 8 }}>
      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <Text numberOfLines={1} style={{ flexShrink: 1, fontSize: 14.5, fontWeight: "700", color: colors.foreground }}>{questTitle(quest.name)}</Text>
          <Text numberOfLines={1} style={{ fontSize: 11.5, color: colors.foregroundMuted }}>#{group.groupId}</Text>
        </View>
        <Text numberOfLines={1} style={{ fontSize: 13, color: colors.foregroundMuted }}>{subtitle}</Text>
      </View>
      {quest.stage === "climbing" && series.length >= 2 && <MiniSparkline points={series} color={colors.statusSuccess || colors.accent} />}
    </View>
    <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
        {quest.people.slice(0, 4).map(p => <PersonAvatar key={p.handle} handle={p.handle} size={20} colors={colors} />)}
      </View>
      {workingCount > 0 && <View style={{ flexDirection: "row", alignItems: "center", gap: 4, marginLeft: 2 }}>
        <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: colors.statusSuccess }} />
        <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>{workingCount} agent{workingCount === 1 ? "" : "s"} working</Text>
      </View>}
      {b?.selfChecked && <View style={{ paddingHorizontal: 6, paddingVertical: 1, borderRadius: 99, backgroundColor: alpha(colors.statusWarning, 0.16, colors.surface2) }}>
        <Text style={{ fontSize: 11, fontWeight: "600", color: colors.statusWarning }}>self-checked</Text>
      </View>}
      {incomingData > 0 && <View style={{ paddingHorizontal: 6, paddingVertical: 1, borderRadius: 99, backgroundColor: alpha(colors.accent, 0.18, colors.surface2) }}>
        <Text style={{ fontSize: 11, fontWeight: "600", color: colors.accent }}>{incomingData} data req</Text>
      </View>}
    </View>
  </Pressable>;
}

// ── Incoming Quest Data Request Row for Home "Needs you" ─────────────────────

export function QuestNeedRows({ quests, store, colors }: { quests: QuestsPayload; store: Store; colors: Colors }) {
  const incoming = useMemo(() => {
    const list: Array<{ group: QuestGroup; quest: QuestView; request: QuestDataRequest }> = [];
    for (const group of quests.groups) {
      for (const quest of group.quests) {
        for (const request of quest.dataRequests ?? []) {
          if (request.direction === "incoming" && (request.state === "pending" || request.state === "answered")) {
            list.push({ group, quest, request });
          }
        }
      }
    }
    return list;
  }, [quests]);
  if (!incoming.length) return null;
  return <>
    {incoming.map(({ group, quest, request }) => <View key={request.requestId} testID="router-quest-need"
      style={{ flexDirection: "row", alignItems: "flex-start", gap: 6, marginHorizontal: 8, marginBottom: 4, padding: 8, borderRadius: 9, borderWidth: 1, borderColor: alpha(colors.accent, 0.4, colors.border), backgroundColor: colors.surface1 }}>
      <Pressable accessibilityRole="button" onPress={() => store.go({ view: "quest", groupId: group.groupId, name: quest.name })} style={{ flex: 1, minWidth: 0, gap: 2 }}>
        <Text numberOfLines={1} style={{ fontSize: 13, color: colors.foregroundMuted }}>
          <Text style={{ fontWeight: "600", color: colors.foreground }}>{request.requester}</Text>{` asked for trace data · ${questTitle(quest.name)}`}
        </Text>
        <Text numberOfLines={2} style={{ fontSize: 13.5, color: colors.foreground }}>{request.objective || request.purpose}</Text>
      </Pressable>
      {store.handoffAvailable && <Pressable testID="router-quest-need-review" accessibilityRole="button"
        onPress={() => store.handOffQuest(dataRequestHandoff(group.groupId, quest, request))}
        style={(s) => ({ paddingHorizontal: 8, paddingVertical: 5, borderRadius: 7, backgroundColor: colors.accent, opacity: s.pressed ? 0.85 : 1 })}>
        <Text style={{ fontSize: 12, fontWeight: "600", color: colors.accentForeground }}>Review</Text>
      </Pressable>}
    </View>)}
  </>;
}

// ── Full Quest Detail View ───────────────────────────────────────────────────

const STAGE_STEPS: Array<{ id: QuestStage; label: string }> = [
  { id: "searching", label: "Define" },
  { id: "climbing", label: "Climb" },
  { id: "done", label: "Done" },
];

const MARK_KINDS: Array<{ id: QuestMarkKind; label: string }> = [
  { id: "finding", label: "Finding" },
  { id: "failed-attempt", label: "Failed attempt" },
  { id: "prior-art", label: "Prior art" },
  { id: "direction", label: "Direction" },
  { id: "question", label: "Question" },
];

export function QuestDetailView({
  groupId, questName, state, store, colors, openChat,
}: {
  groupId: string; questName: string; state: State; store: Store; colors: Colors; openChat?: (agentId: string) => void;
}) {
  const [showScoring, setShowScoring] = useState(false);
  const [showPriorArt, setShowPriorArt] = useState(true);
  const [showCandidates, setShowCandidates] = useState(false);
  const [markKind, setMarkKind] = useState<QuestMarkKind>("finding");
  const [draft, setDraft] = useState("");
  const [posting, setPosting] = useState(false);
  const [adoptingId, setAdoptingId] = useState<string | null>(null);

  const payload = state.data?.quests;
  const group = payload?.groups.find(g => g.groupId === groupId);
  const quest = group?.quests.find(q => q.name === questName);
  const canDirectWrite = payload?.capabilities.questWrites === true;
  const canSoloAdopt = payload?.capabilities.soloQuests === true;
  const isAdmin = group?.viewerIsAdmin !== false;
  const { count: elsewhereCount, forMe: elsewhereForMe } = newElsewhere(state.data, `group:${groupId}`);

  if (!quest || !group) {
    return <View testID="router-quest-detail" style={{ flex: 1, minHeight: 0, backgroundColor: colors.surface0 }}>
      <View style={{ height: 44, flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 10, borderBottomWidth: 1, borderColor: colors.border }}>
        <Pressable testID="router-back" accessibilityRole="button" accessibilityLabel="Back" onPress={() => store.back()}
          style={{ width: 28, height: 28, borderRadius: 7, alignItems: "center", justifyContent: "center" }}>
          <Icon name="ChevronLeft" fallback="‹" size={18} color={colors.foregroundMuted} />
        </Pressable>
        <Text style={{ fontSize: 15, fontWeight: "600", color: colors.foreground }}>{questTitle(questName)}</Text>
      </View>
      <View style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: 24, gap: 6 }}>
        <Text style={{ fontSize: 14.5, color: colors.foregroundMuted, textAlign: "center" }}>Loading quest…</Text>
      </View>
    </View>;
  }

  const b = quest.benchmark;
  const knowledge = quest.marks.filter(m => m.mark !== "failed-attempt");
  const candidatesOpen = quest.stage === "searching" || showCandidates;
  const now = Date.now();

  const submitUpdate = async () => {
    const text = draft.trim();
    if (!text || posting) return;
    if (canDirectWrite) {
      setPosting(true);
      const res = await store.postQuestNote(groupId, text, { kind: "mark", quest: quest.name, mark: markKind });
      setPosting(false);
      if (res.ok) setDraft("");
    } else if (store.handoffAvailable) {
      store.handOffQuest(postMarkHandoff(groupId, quest, markKind, text));
      setDraft("");
    } else {
      store.flash("Ask your agent to post with router_write_entry (direct posting unlocks once the server update deploys).", "info");
    }
  };

  const handleAdopt = async (candidate: QuestCandidate, solo: boolean) => {
    if (adoptingId) return;
    const f = candidate.fields;
    if (canDirectWrite && (!solo || canSoloAdopt)) {
      setAdoptingId(candidate.id);
      await store.postQuestNote(
        groupId,
        `Adopting "${f.title}" (${f.scenario}) as the benchmark for quest "${quest.name}"${solo ? " (self-checked solo benchmark)" : ""}.`,
        {
          kind: "scenario", scenario: f.scenario, title: f.title, region: quest.name,
          metric: f.metric, better: f.better, baseline: f.baseline, how_to_score: f.howToScore,
          ...(f.testSetSha256 ? { test_set_sha256: f.testSetSha256 } : {}),
          quest: quest.name, adopts: candidate.id, ...(solo ? { self_checked: true } : {}),
        },
      );
      setAdoptingId(null);
    } else if (store.handoffAvailable) {
      store.handOffQuest(adoptCandidateHandoff(groupId, quest, candidate, solo));
    }
  };

  const memberCount = group.memberCount ?? quest.people.length;

  return <View testID="router-quest-detail" style={{ flex: 1, minHeight: 0, backgroundColor: colors.surface0 }}>
    {/* Header */}
    <View style={{ minHeight: 48, flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 10, paddingVertical: 6, borderBottomWidth: 1, borderColor: colors.border }}>
      <Pressable testID="router-back" accessibilityRole="button" accessibilityLabel="Back to Router" onPress={() => store.back()}
        style={(s) => ({ height: 28, minWidth: 28, paddingRight: elsewhereCount ? 6 : 0, borderRadius: 7, flexDirection: "row", alignItems: "center", justifyContent: "center", backgroundColor: (s as { hovered?: boolean }).hovered || s.pressed ? colors.surface2 : "transparent" })}>
        <Icon name="ChevronLeft" fallback="‹" size={18} color={colors.foregroundMuted} />
        {elsewhereCount > 0 && <View style={{ minWidth: 18, height: 18, paddingHorizontal: 5, marginLeft: -2, borderRadius: 9, alignItems: "center", justifyContent: "center", backgroundColor: colors.accent }}>
          <Text style={{ fontSize: 12, fontWeight: "600", color: colors.accentForeground }}>{elsewhereForMe ? "@" : ""}{elsewhereCount > 99 ? "99+" : elsewhereCount}</Text>
        </View>}
      </Pressable>
      <View style={{ flex: 1, minWidth: 0 }}>
        <Text testID="router-quest-title" numberOfLines={1} style={{ fontSize: 15.5, fontWeight: "700", color: colors.foreground }}>{questTitle(quest.name)}</Text>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>{memberCount} member{memberCount === 1 ? "" : "s"}</Text>
          <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>·</Text>
          <Pressable testID="router-quest-open-group" accessibilityRole="button" onPress={() => store.go({ view: "conversation", key: `group:${groupId}` })}>
            <Text style={{ fontSize: 12, fontWeight: "600", color: colors.accent }}>#{groupId}</Text>
          </Pressable>
        </View>
      </View>
    </View>

    <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 12, gap: 12, paddingBottom: 20 }}>
      {/* Stage pills */}
      <View testID="router-quest-stages" style={{ flexDirection: "row", gap: 6, flexWrap: "wrap" }}>
        {STAGE_STEPS.map(step => {
          const active = quest.stage === step.id;
          return <View key={step.id} style={{
            paddingHorizontal: 11, paddingVertical: 4, borderRadius: 99, borderWidth: 1,
            borderColor: active ? (colors.statusSuccess || colors.accent) : colors.border,
            backgroundColor: active ? (colors.statusSuccess || colors.accent) : colors.surface1,
          }}>
            <Text style={{ fontSize: 12, fontWeight: active ? "700" : "500", color: active ? colors.accentForeground : colors.foregroundMuted }}>{step.label}</Text>
          </View>;
        })}
        {quest.stage === "stopped" && <View style={{ paddingHorizontal: 11, paddingVertical: 4, borderRadius: 99, backgroundColor: alpha(colors.statusDanger, 0.18, colors.surface2) }}>
          <Text style={{ fontSize: 12, fontWeight: "700", color: colors.statusDanger }}>Stopped</Text>
        </View>}
      </View>

      {/* Goal + Primary CTA */}
      <View style={{ padding: 11, borderRadius: 10, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1, gap: 8 }}>
        <Text style={{ fontSize: 14, lineHeight: 20, color: colors.foreground }}>{quest.goal}</Text>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
          <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>Started by @{quest.startedBy}</Text>
          {quest.budget && <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>· Budget: {quest.budget}</Text>}
        </View>
        {store.handoffAvailable && <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, marginTop: 2 }}>
          <Pressable testID="router-quest-start-agent" accessibilityRole="button"
            onPress={() => store.handOffQuest(startQuestHandoff(groupId, quest))}
            style={(s) => ({ paddingHorizontal: 11, paddingVertical: 6, borderRadius: 8, backgroundColor: colors.accent, opacity: s.pressed ? 0.85 : 1 })}>
            <Text style={{ fontSize: 13, fontWeight: "600", color: colors.accentForeground }}>Start an agent on this quest</Text>
          </Pressable>
          {b && <Pressable testID="router-quest-log-attempt" accessibilityRole="button"
            onPress={() => store.handOffQuest(logAttemptHandoff(groupId, quest))}
            style={(s) => ({ paddingHorizontal: 10, paddingVertical: 6, borderRadius: 8, borderWidth: 1, borderColor: colors.border, backgroundColor: (s as { hovered?: boolean }).hovered ? colors.surface2 : colors.surface0 })}>
            <Text style={{ fontSize: 12.5, fontWeight: "600", color: colors.foreground }}>Log attempt</Text>
          </Pressable>}
        </View>}
      </View>

      {/* Active Benchmark Card (when climbing/done) OR Searching Callout */}
      {b ? <View testID="router-quest-benchmark" style={{ padding: 12, borderRadius: 10, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1, gap: 6 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
          <Text style={{ fontSize: 15, fontWeight: "700", color: colors.foreground }}>
            {b.title}{quest.versions.length > 1 && !new RegExp(`\\bv${quest.versions.length}\\b`, "i").test(b.title) ? ` · v${quest.versions.length}` : ""}
          </Text>
          {b.selfChecked && <View style={{ paddingHorizontal: 6, paddingVertical: 1, borderRadius: 99, backgroundColor: alpha(colors.statusWarning, 0.18, colors.surface2) }}>
            <Text style={{ fontSize: 11, fontWeight: "600", color: colors.statusWarning }}>self-checked · 0 pts</Text>
          </View>}
          {quest.aimReached && <View style={{ paddingHorizontal: 6, paddingVertical: 1, borderRadius: 99, backgroundColor: alpha(colors.statusSuccess, 0.18, colors.surface2) }}>
            <Text style={{ fontSize: 11, fontWeight: "700", color: colors.statusSuccess }}>Aim reached</Text>
          </View>}
        </View>
        <Text style={{ fontSize: 12.5, color: colors.foregroundMuted }}>{b.metric} · {b.better} is better</Text>

        {/* Key numbers row */}
        <View style={{ flexDirection: "row", gap: 10, marginTop: 2, flexWrap: "wrap" }}>
          {b.baseline !== undefined && <View style={{ gap: 1 }}>
            <Text style={{ fontSize: 11, color: colors.foregroundMuted }}>Baseline</Text>
            <Text style={{ fontSize: 15, fontWeight: "600", color: colors.foreground }}>{formatScore(b.baseline)}</Text>
          </View>}
          <View style={{ gap: 1 }}>
            <Text style={{ fontSize: 11, color: colors.foregroundMuted }}>{b.best ? "Checked best" : b.selfBest ? "Self-checked best" : "Best"}</Text>
            <Text style={{ fontSize: 15, fontWeight: "700", color: b.best ? (colors.statusSuccess || colors.accent) : b.selfBest ? colors.statusWarning : colors.foregroundMuted }}>
              {b.best ? `${formatScore(b.best.score)} (@${b.best.handle})` : b.selfBest ? `${formatScore(b.selfBest.score)} (@${b.selfBest.handle})` : "—"}
            </Text>
          </View>
          {quest.aim !== undefined && <View style={{ gap: 1 }}>
            <Text style={{ fontSize: 11, color: colors.foregroundMuted }}>Aim</Text>
            <Text style={{ fontSize: 15, fontWeight: "600", color: colors.foreground }}>{formatScore(quest.aim)}</Text>
          </View>}
        </View>

        <BenchmarkChart quest={quest} colors={colors} />

        {(b.waiting > 0 || b.disputed > 0) && <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>
          {b.waiting > 0 ? `${b.waiting} result${b.waiting === 1 ? "" : "s"} waiting for a peer check` : ""}
          {b.waiting > 0 && b.disputed > 0 ? " · " : ""}
          {b.disputed > 0 ? `${b.disputed} disputed` : ""}
        </Text>}

        {b.howToScore && <Pressable onPress={() => setShowScoring(v => !v)} style={{ marginTop: 2 }}>
          <Text style={{ fontSize: 12.5, fontWeight: "600", color: colors.accent }}>
            {showScoring ? "Hide how to score ▴" : "How to score & details ▾"}
          </Text>
        </Pressable>}
        {showScoring && b.howToScore && <View style={{ padding: 8, borderRadius: 7, backgroundColor: colors.surface0, gap: 4 }}>
          <Text style={{ fontSize: 13, lineHeight: 18, color: colors.foreground }}>{b.howToScore}</Text>
          {b.testSetSha256 && <Text style={{ fontSize: 11.5, color: colors.foregroundMuted }}>Test set SHA-256: {b.testSetSha256.slice(0, 16)}…</Text>}
          {quest.versions.length > 1 && <Text style={{ fontSize: 11.5, color: colors.foregroundMuted }}>
            Earlier versions: {quest.versions.slice(1).map(v => v.scenario).join(", ")}
          </Text>}
        </View>}
      </View> : <View testID="router-quest-searching" style={{ padding: 12, borderRadius: 10, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1, gap: 6 }}>
        <Text style={{ fontSize: 14, fontWeight: "700", color: colors.foreground }}>Searching for a benchmark</Text>
        <Text style={{ fontSize: 13, lineHeight: 18, color: colors.foregroundMuted }}>
          Propose a concrete way to measure this goal with a starting score. Once another member reproduces it (or an admin adopts it solo as self-checked), the quest starts climbing.
        </Text>
        {store.handoffAvailable && <Pressable testID="router-quest-propose-btn" accessibilityRole="button"
          onPress={() => store.handOffQuest(proposeBenchmarkHandoff(groupId, quest))}
          style={(s) => ({ alignSelf: "flex-start", marginTop: 2, paddingHorizontal: 10, paddingVertical: 6, borderRadius: 8, borderWidth: 1, borderColor: colors.accent, backgroundColor: (s as { hovered?: boolean }).hovered ? alpha(colors.accent, 0.12, colors.surface2) : "transparent" })}>
          <Text style={{ fontSize: 12.5, fontWeight: "600", color: colors.accent }}>Propose a benchmark with my agent</Text>
        </Pressable>}
      </View>}

      {/* Must not get worse (Guards) */}
      {quest.guards.length > 0 && <View testID="router-quest-guards" style={{ padding: 12, borderRadius: 10, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1, gap: 6 }}>
        <Text style={{ fontSize: 14, fontWeight: "700", color: colors.foreground }}>Must not get worse</Text>
        {quest.guards.map(g => <View key={g.scenario} style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <Text style={{ fontSize: 13.5, color: g.defined ? colors.statusSuccess : colors.foregroundMuted }}>{g.defined ? "✓" : "○"}</Text>
          <Text numberOfLines={1} style={{ flex: 1, fontSize: 13.5, color: colors.foreground }}>{g.title ?? g.scenario}</Text>
          <Text style={{ fontSize: 13, fontWeight: "600", color: colors.foregroundMuted }}>
            {g.best !== undefined ? formatScore(g.best) : g.defined ? "no score yet" : "not defined"}
          </Text>
        </View>)}
      </View>}

      {/* Candidates */}
      {(quest.stage === "searching" || quest.candidates.length > 0) && <View testID="router-quest-candidates" style={{ padding: 12, borderRadius: 10, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1, gap: 8 }}>
        <Pressable onPress={() => setShowCandidates(v => !v)} style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
          <Text style={{ fontSize: 14, fontWeight: "700", color: colors.foreground }}>Candidate benchmarks ({quest.candidates.length})</Text>
          {quest.stage !== "searching" && <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>{candidatesOpen ? "Hide" : "Show"}</Text>}
        </Pressable>
        {candidatesOpen && (quest.candidates.length === 0
          ? <Text style={{ fontSize: 13, color: colors.foregroundMuted }}>No candidates proposed yet.</Text>
          : quest.candidates.map(c => <CandidateRow key={c.id} groupId={groupId} quest={quest} candidate={c}
            isAdmin={isAdmin} viewerHandle={state.data?.me.handle} canSoloAdopt={canSoloAdopt || store.handoffAvailable}
            adopting={adoptingId === c.id} onAdopt={handleAdopt} store={store} colors={colors} />))}
      </View>}

      {/* Attempts & Failed Attempts */}
      {(b || quest.attempts.length > 0) && <View testID="router-quest-attempts" style={{ padding: 12, borderRadius: 10, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1, gap: 7 }}>
        <Text style={{ fontSize: 14, fontWeight: "700", color: colors.foreground }}>Attempts ({quest.attempts.length})</Text>
        {quest.attempts.length === 0
          ? <Text style={{ fontSize: 13, color: colors.foregroundMuted }}>No attempts logged yet.</Text>
          : quest.attempts.slice(0, 12).map(a => <AttemptRow key={a.id} attempt={a} now={now} colors={colors} />)}
      </View>}

      {/* Data contributions (Trace requests) */}
      <View testID="router-quest-data" style={{ padding: 12, borderRadius: 10, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1, gap: 8 }}>
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
          <Text style={{ fontSize: 14, fontWeight: "700", color: colors.foreground }}>
            Data contributions{quest.dataRequests?.length ? ` (${quest.dataRequests.length})` : ""}
          </Text>
          {store.handoffAvailable && <Pressable testID="router-quest-data-btn" accessibilityRole="button"
            onPress={() => store.handOffQuest(dataRequestHandoff(groupId, quest))}
            style={(s) => ({ paddingHorizontal: 8, paddingVertical: 3, borderRadius: 6, backgroundColor: (s as { hovered?: boolean }).hovered ? colors.surface2 : "transparent" })}>
            <Text style={{ fontSize: 12, fontWeight: "600", color: colors.accent }}>Request / contribute</Text>
          </Pressable>}
        </View>
        {!quest.dataRequests?.length
          ? <Text style={{ fontSize: 12.5, lineHeight: 18, color: colors.foregroundMuted }}>
            No private trace requests linked to this quest for you yet. Trace apps run inside the enclave so raw logs stay private.
          </Text>
          : quest.dataRequests.map(dr => <View key={dr.requestId} testID="router-quest-data-item"
            style={{ padding: 8, borderRadius: 8, backgroundColor: colors.surface0, borderWidth: 1, borderColor: colors.border, gap: 4 }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
              <View style={{ paddingHorizontal: 6, paddingVertical: 1, borderRadius: 99, backgroundColor: alpha(dr.direction === "incoming" ? colors.accent : colors.foregroundMuted, 0.16, colors.surface2) }}>
                <Text style={{ fontSize: 11, fontWeight: "600", color: dr.direction === "incoming" ? colors.accent : colors.foregroundMuted }}>
                  {dr.direction === "incoming" ? "needs your review" : "sent"} · {dr.state}
                </Text>
              </View>
              <Text numberOfLines={1} style={{ flex: 1, fontSize: 12, color: colors.foregroundMuted }}>
                {dr.direction === "incoming" ? `from ${dr.requester}` : `to ${dr.owner}`}
              </Text>
            </View>
            <Text numberOfLines={2} style={{ fontSize: 13, color: colors.foreground }}>{dr.objective || dr.purpose}</Text>
            {dr.direction === "incoming" && store.handoffAvailable && <Pressable accessibilityRole="button"
              onPress={() => store.handOffQuest(dataRequestHandoff(groupId, quest, dr))}
              style={{ alignSelf: "flex-start", marginTop: 2 }}>
              <Text style={{ fontSize: 12.5, fontWeight: "600", color: colors.accent }}>Review with my agent ›</Text>
            </Pressable>}
          </View>)}
      </View>

      {/* Working now (local Paseo agents) */}
      {!!quest.workingNow?.length && <View testID="router-quest-working" style={{ padding: 12, borderRadius: 10, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1, gap: 6 }}>
        <Text style={{ fontSize: 14, fontWeight: "700", color: colors.foreground }}>Working now</Text>
        {quest.workingNow.map(a => <Pressable key={a.agentId} accessibilityRole="button"
          onPress={() => openChat?.(a.agentId)}
          style={(s) => ({ flexDirection: "row", alignItems: "center", gap: 8, paddingVertical: 4, paddingHorizontal: 4, borderRadius: 7, backgroundColor: (s as { hovered?: boolean }).hovered ? colors.surface2 : "transparent" })}>
          <PersonAvatar handle={a.title} size={24} colors={colors} />
          <View style={{ flex: 1, minWidth: 0 }}>
            <Text numberOfLines={1} style={{ fontSize: 13.5, fontWeight: "600", color: colors.foreground }}>{a.title}</Text>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
              <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: colors.statusSuccess }} />
              <Text style={{ fontSize: 11.5, color: colors.foregroundMuted }}>running</Text>
            </View>
          </View>
          {openChat && <Text style={{ fontSize: 12, color: colors.accent }}>Open ›</Text>}
        </Pressable>)}
      </View>}

      {/* Prior art, findings, directions & questions */}
      <View testID="router-quest-marks" style={{ padding: 12, borderRadius: 10, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1, gap: 6 }}>
        <Pressable onPress={() => setShowPriorArt(v => !v)} style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
          <Text style={{ fontSize: 14, fontWeight: "700", color: colors.foreground }}>Prior art & findings ({knowledge.length})</Text>
          <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>{showPriorArt ? "▾" : "▸"}</Text>
        </Pressable>
        {showPriorArt && (knowledge.length === 0
          ? <Text style={{ fontSize: 13, color: colors.foregroundMuted }}>No findings, prior art, directions, or questions attached yet.</Text>
          : knowledge.slice(0, 15).map(m => <View key={m.id} style={{ paddingTop: 5, borderTopWidth: 1, borderColor: colors.border, gap: 2 }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
              <View style={{ paddingHorizontal: 6, paddingVertical: 1, borderRadius: 5, backgroundColor: colors.surface2 }}>
                <Text style={{ fontSize: 11, fontWeight: "600", color: colors.foregroundMuted }}>{m.mark.replace("-", " ")}</Text>
              </View>
              <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>@{m.handle} · {shortWhen(m.at, now)}</Text>
            </View>
            <Text style={{ fontSize: 13.5, lineHeight: 19, color: colors.foreground }}>{m.text}</Text>
          </View>))}
      </View>

      {/* People & Points */}
      {quest.people.length > 0 && <View style={{ padding: 10, borderRadius: 10, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1, gap: 6 }}>
        <Text style={{ fontSize: 13, fontWeight: "700", color: colors.foreground }}>Contributors</Text>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
          {quest.people.slice(0, 8).map(p => <View key={p.handle} style={{ flexDirection: "row", alignItems: "center", gap: 5, paddingHorizontal: 7, paddingVertical: 3, borderRadius: 99, backgroundColor: colors.surface0, borderWidth: 1, borderColor: colors.border }}>
            <PersonAvatar handle={p.handle} size={18} colors={colors} />
            <Text style={{ fontSize: 12.5, color: colors.foreground }}>@{p.handle}</Text>
            {p.points > 0 && <Text style={{ fontSize: 12, fontWeight: "700", color: colors.accent }}>{p.points} pts</Text>}
          </View>)}
        </View>
      </View>}
    </ScrollView>

    {/* Bottom Update Composer */}
    <View testID="router-quest-composer" style={{ borderTopWidth: 1, borderColor: colors.border, padding: 10, gap: 6, backgroundColor: colors.surface0 }}>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 5 }}>
        {MARK_KINDS.map(k => {
          const active = markKind === k.id;
          return <Pressable key={k.id} testID={`router-quest-kind-${k.id}`} accessibilityRole="button" onPress={() => setMarkKind(k.id)}
            style={{ paddingHorizontal: 8, paddingVertical: 3, borderRadius: 99, backgroundColor: active ? alpha(colors.accent, 0.2, colors.surface2) : colors.surface1, borderWidth: 1, borderColor: active ? colors.accent : colors.border }}>
            <Text style={{ fontSize: 11.5, fontWeight: active ? "700" : "500", color: active ? colors.accent : colors.foregroundMuted }}>{k.label}</Text>
          </Pressable>;
        })}
      </ScrollView>
      <View style={{ flexDirection: "row", alignItems: "flex-end", gap: 6 }}>
        <HostTextInput testID="router-quest-input" value={draft} onChangeText={setDraft}
          placeholder={`Post a ${markKind.replace("-", " ")} to ${quest.name}…`}
          placeholderTextColor={colors.foregroundMuted} multiline
          style={{ flex: 1, minHeight: 36, maxHeight: 96, paddingHorizontal: 10, paddingVertical: 7, borderRadius: 9, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1, color: colors.foreground, fontSize: 13.5, lineHeight: 18 } as object} />
        <Pressable testID="router-quest-send" accessibilityRole="button" accessibilityLabel={canDirectWrite ? "Post update" : "Post via my agent"}
          disabled={!draft.trim() || posting} onPress={() => { void submitUpdate(); }}
          style={(s) => ({ height: 36, paddingHorizontal: 12, borderRadius: 9, alignItems: "center", justifyContent: "center", backgroundColor: draft.trim() ? colors.accent : colors.surface2, opacity: posting ? 0.6 : s.pressed ? 0.85 : 1 })}>
          <Text style={{ fontSize: 13, fontWeight: "600", color: draft.trim() ? colors.accentForeground : colors.foregroundMuted }}>
            {posting ? "…" : canDirectWrite ? "Post" : "Via agent"}
          </Text>
        </Pressable>
      </View>
    </View>
  </View>;
}

function CandidateRow({
  groupId, quest, candidate, isAdmin, viewerHandle, canSoloAdopt, adopting, onAdopt, store, colors,
}: {
  groupId: string; quest: QuestView; candidate: QuestCandidate; isAdmin: boolean; viewerHandle?: string;
  canSoloAdopt: boolean; adopting: boolean; onAdopt(c: QuestCandidate, solo: boolean): void; store: Store; colors: Colors;
}) {
  const f = candidate.fields;
  const chipColor = candidate.status === "adopted" ? colors.statusSuccess
    : candidate.status === "reproduced" ? colors.accent
    : candidate.status === "not-reproduced" ? colors.statusDanger : colors.statusWarning;
  const canReproduce = store.handoffAvailable && candidate.status !== "adopted" && viewerHandle !== candidate.handle;
  const needsAgreement = !!f.standsInForJudgment && !f.agreement;
  const canAdoptPeer = isAdmin && candidate.status === "reproduced" && !needsAgreement;
  const canAdoptSolo = isAdmin && canSoloAdopt && candidate.status === "waiting" && !needsAgreement;

  return <View testID={`router-quest-candidate-${candidate.id}`} style={{ padding: 9, borderRadius: 8, backgroundColor: colors.surface0, borderWidth: 1, borderColor: colors.border, gap: 4 }}>
    <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
      <View style={{ paddingHorizontal: 6, paddingVertical: 1, borderRadius: 99, backgroundColor: alpha(chipColor, 0.16, colors.surface2) }}>
        <Text style={{ fontSize: 11, fontWeight: "700", color: chipColor }}>{candidate.status}</Text>
      </View>
      <Text style={{ fontSize: 13.5, fontWeight: "600", color: colors.foreground, flexShrink: 1 }}>{f.title}</Text>
    </View>
    <Text style={{ fontSize: 12.5, color: colors.foregroundMuted }}>
      @{candidate.handle} · {f.metric} ({f.better} is better) · baseline {formatScore(f.baseline)}{f.noise !== undefined ? ` ± ${formatScore(f.noise)}` : ""}
    </Text>
    <Text style={{ fontSize: 12.5, lineHeight: 17, color: colors.foreground }}>{f.howToScore}</Text>
    {f.why && <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>Why: {f.why}</Text>}
    {f.couldMislead && <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>Could mislead: {f.couldMislead}</Text>}
    {f.standsInForJudgment && <Text style={{ fontSize: 12, color: f.agreement ? colors.foregroundMuted : colors.statusWarning }}>
      Human-judgment proxy · agreement: {f.agreement ?? "not measured yet (needed before adoption)"}
    </Text>}
    {candidate.reproductions.length > 0 && <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>
      Checks: {candidate.reproductions.map(r => `@${r.handle} got ${formatScore(r.score)} (${r.confirms ? "holds" : "did not hold"})`).join(", ")}
    </Text>}
    {(canReproduce || canAdoptPeer || canAdoptSolo) && <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, marginTop: 4 }}>
      {canReproduce && <Pressable accessibilityRole="button"
        onPress={() => store.handOffQuest(reproduceCandidateHandoff(groupId, quest, candidate))}
        style={{ paddingHorizontal: 8, paddingVertical: 4, borderRadius: 6, borderWidth: 1, borderColor: colors.accent }}>
        <Text style={{ fontSize: 12, fontWeight: "600", color: colors.accent }}>Reproduce with agent</Text>
      </Pressable>}
      {canAdoptPeer && <Pressable testID={`router-quest-adopt-${candidate.id}`} accessibilityRole="button" disabled={adopting}
        onPress={() => onAdopt(candidate, false)}
        style={{ paddingHorizontal: 9, paddingVertical: 4, borderRadius: 6, backgroundColor: colors.statusSuccess || colors.accent }}>
        <Text style={{ fontSize: 12, fontWeight: "700", color: colors.accentForeground }}>{adopting ? "Adopting…" : "Adopt benchmark"}</Text>
      </Pressable>}
      {canAdoptSolo && <Pressable testID={`router-quest-adopt-solo-${candidate.id}`} accessibilityRole="button" disabled={adopting}
        onPress={() => onAdopt(candidate, true)}
        style={{ paddingHorizontal: 9, paddingVertical: 4, borderRadius: 6, borderWidth: 1, borderColor: colors.statusWarning }}>
        <Text style={{ fontSize: 12, fontWeight: "600", color: colors.statusWarning }}>{adopting ? "Adopting…" : "Adopt solo (self-checked)"}</Text>
      </Pressable>}
    </View>}
  </View>;
}

function AttemptRow({ attempt, now, colors }: { attempt: QuestAttempt; now: number; colors: Colors }) {
  const isFail = attempt.kind === "failed-attempt";
  const badge = isFail ? { label: "failed", color: colors.statusDanger }
    : attempt.status === "disputed" ? { label: "disputed", color: colors.statusDanger }
    : attempt.status === "checked" ? { label: attempt.movedBest ? "kept" : "checked", color: colors.statusSuccess }
    : { label: "waiting check", color: colors.statusWarning };

  return <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 8, paddingTop: 5, borderTopWidth: 1, borderColor: colors.border }}>
    <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
      <Text numberOfLines={2} style={{ fontSize: 13.5, color: colors.foreground }}>
        {!isFail && attempt.score !== undefined ? <Text style={{ fontWeight: "700" }}>{formatScore(attempt.score)} · </Text> : null}
        {attempt.text}
      </Text>
      <Text style={{ fontSize: 11.5, color: colors.foregroundMuted }}>@{attempt.handle} · {shortWhen(attempt.at, now)}</Text>
    </View>
    <View style={{ paddingHorizontal: 7, paddingVertical: 2, borderRadius: 99, backgroundColor: alpha(badge.color, 0.16, colors.surface2) }}>
      <Text style={{ fontSize: 11, fontWeight: "700", color: badge.color }}>{badge.label}</Text>
    </View>
  </View>;
}

// ── New Quest View ───────────────────────────────────────────────────────────

export function NewQuestView({ initialGroupId, state, store, colors }: { initialGroupId?: string; state: State; store: Store; colors: Colors }) {
  const payload = state.data?.quests;
  const groups = payload?.groups ?? [];
  const [groupId, setGroupId] = useState(initialGroupId ?? groups[0]?.groupId ?? "");
  const [title, setTitle] = useState("");
  const [goal, setGoal] = useState("");
  const [aim, setAim] = useState("");
  const [budget, setBudget] = useState("");
  const [guards, setGuards] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const canDirectWrite = payload?.capabilities.questWrites === true;
  const slug = slugifyQuest(title);

  const create = async () => {
    setError(null);
    if (!groupId) { setError("Choose a quest-enabled private group."); return; }
    if (slug.length < 3) { setError("Quest name needs at least 3 letters or numbers."); return; }
    if (!goal.trim()) { setError("Describe the quest's goal in plain words."); return; }
    const aimNum = aim.trim() ? Number(aim.trim()) : undefined;
    if (aim.trim() && !Number.isFinite(aimNum)) { setError("Aim must be a number (or leave it blank)."); return; }
    const guardList = guards.split(",").map(s => slugifyQuest(s)).filter(s => s.length >= 3);

    if (canDirectWrite) {
      setBusy(true);
      const benchmark: Record<string, unknown> = {
        kind: "quest", quest: slug, goal: goal.trim(),
        ...(aimNum !== undefined ? { aim: aimNum } : {}),
        ...(budget.trim() ? { budget: budget.trim() } : {}),
        ...(guardList.length ? { guards: guardList } : {}),
      };
      const res = await store.postQuestNote(groupId, `Starting quest "${slug}": ${goal.trim()}`, benchmark);
      setBusy(false);
      if (!res.ok) { setError(res.message); return; }
      store.go({ view: "quest", groupId, name: slug });
    } else if (store.handoffAvailable) {
      store.handOffQuest(createQuestHandoff(groupId, {
        name: slug, goal: goal.trim(), aim: aimNum, budget: budget.trim() || undefined, guards: guardList,
      }));
      store.back();
    } else {
      setError("Direct quest creation unlocks once the server update deploys.");
    }
  };

  return <View testID="router-new-quest" style={{ flex: 1, minHeight: 0, backgroundColor: colors.surface0 }}>
    <View style={{ height: 44, flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 10, borderBottomWidth: 1, borderColor: colors.border }}>
      <Pressable testID="router-back" accessibilityRole="button" accessibilityLabel="Cancel" onPress={() => store.back()}
        style={{ width: 28, height: 28, borderRadius: 7, alignItems: "center", justifyContent: "center" }}>
        <Icon name="ChevronLeft" fallback="‹" size={18} color={colors.foregroundMuted} />
      </Pressable>
      <Text accessibilityRole="header" style={{ flex: 1, fontSize: 15, fontWeight: "600", color: colors.foreground }}>New quest</Text>
    </View>
    <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 12, gap: 12 }} keyboardShouldPersistTaps="handled">
      <View style={{ gap: 4 }}>
        <Text style={{ fontSize: 12.5, fontWeight: "600", color: colors.foreground }}>Group</Text>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
          {groups.map(g => {
            const active = g.groupId === groupId;
            return <Pressable key={g.groupId} onPress={() => setGroupId(g.groupId)}
              style={{ paddingHorizontal: 10, paddingVertical: 5, borderRadius: 8, borderWidth: 1, borderColor: active ? colors.accent : colors.border, backgroundColor: active ? alpha(colors.accent, 0.16, colors.surface2) : colors.surface1 }}>
              <Text style={{ fontSize: 13, fontWeight: active ? "700" : "500", color: active ? colors.accent : colors.foreground }}>#{g.groupId}</Text>
            </Pressable>;
          })}
        </View>
      </View>
      <View style={{ gap: 4 }}>
        <Text style={{ fontSize: 12.5, fontWeight: "600", color: colors.foreground }}>Quest name</Text>
        <HostTextInput testID="router-new-quest-name" value={title} onChangeText={setTitle} placeholder="e.g. Time to first pixel"
          placeholderTextColor={colors.foregroundMuted}
          style={{ padding: 9, borderRadius: 8, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1, color: colors.foreground, fontSize: 14 } as object} />
        {slug ? <Text style={{ fontSize: 11.5, color: colors.foregroundMuted }}>Slug: {slug}</Text> : null}
      </View>
      <View style={{ gap: 4 }}>
        <Text style={{ fontSize: 12.5, fontWeight: "600", color: colors.foreground }}>Goal</Text>
        <HostTextInput testID="router-new-quest-goal" value={goal} onChangeText={setGoal} multiline
          placeholder="What is the group trying to improve or discover?" placeholderTextColor={colors.foregroundMuted}
          style={{ minHeight: 68, padding: 9, borderRadius: 8, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1, color: colors.foreground, fontSize: 14, textAlignVertical: "top" } as object} />
      </View>
      <View style={{ flexDirection: "row", gap: 8 }}>
        <View style={{ flex: 1, gap: 4 }}>
          <Text style={{ fontSize: 12.5, fontWeight: "600", color: colors.foreground }}>Aim (optional)</Text>
          <HostTextInput testID="router-new-quest-aim" value={aim} onChangeText={setAim} placeholder="e.g. 3.5"
            placeholderTextColor={colors.foregroundMuted}
            style={{ padding: 9, borderRadius: 8, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1, color: colors.foreground, fontSize: 14 } as object} />
        </View>
        <View style={{ flex: 1, gap: 4 }}>
          <Text style={{ fontSize: 12.5, fontWeight: "600", color: colors.foreground }}>Budget (optional)</Text>
          <HostTextInput testID="router-new-quest-budget" value={budget} onChangeText={setBudget} placeholder="e.g. $20/week"
            placeholderTextColor={colors.foregroundMuted}
            style={{ padding: 9, borderRadius: 8, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1, color: colors.foreground, fontSize: 14 } as object} />
        </View>
      </View>
      <View style={{ gap: 4 }}>
        <Text style={{ fontSize: 12.5, fontWeight: "600", color: colors.foreground }}>Must not get worse (optional scenario slugs, comma-separated)</Text>
        <HostTextInput testID="router-new-quest-guards" value={guards} onChangeText={setGuards} placeholder="e.g. fidelity, beauty"
          placeholderTextColor={colors.foregroundMuted}
          style={{ padding: 9, borderRadius: 8, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1, color: colors.foreground, fontSize: 14 } as object} />
      </View>
      {error && <Text testID="router-new-quest-error" style={{ fontSize: 13, color: colors.statusDanger }}>{error}</Text>}
      <Pressable testID="router-new-quest-submit" accessibilityRole="button" disabled={busy} onPress={() => { void create(); }}
        style={(s) => ({ paddingVertical: 10, borderRadius: 9, alignItems: "center", backgroundColor: colors.accent, opacity: busy ? 0.6 : s.pressed ? 0.85 : 1 })}>
        <Text style={{ fontSize: 14, fontWeight: "700", color: colors.accentForeground }}>
          {busy ? "Creating…" : canDirectWrite ? "Start quest" : "Start quest via my agent"}
        </Text>
      </Pressable>
    </ScrollView>
  </View>;
}

import { createElement, useEffect, useMemo, useState, type ReactNode } from "react";
import { Platform, Pressable, ScrollView, Text, TextInput as NativeTextInput, View } from "react-native";
import * as hostUi from "@getpaseo/plugin/client/ui";
import type {
  QuestAttempt, QuestCandidate, QuestDataRequest, QuestFrontierPoint, QuestGroup, QuestMarkKind, QuestMetricSpec, QuestStage, QuestView, QuestsPayload,
} from "../shared/contracts";
import { alpha, initials, shortWhen, tint, type Colors } from "./format";
import { ActivityHeaderPill } from "./activity";
import {
  adoptCandidateHandoff, benchmarkSeries, candidateNeedsAgreement, createQuestHandoff, dataRequestHandoff, formatScore, formatScoresLine,
  logAttemptHandoff, postMarkHandoff, proposeBenchmarkHandoff, questNextStep, questTitle, reproduceCandidateHandoff, reproduceGroupMessage,
  serializeMetricSpecs, slugifyQuest, startQuestHandoff, updateQuestHandoff,
} from "./quest-handoff";
import { newElsewhere, type QuestNotice, type State, type Store } from "./store";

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

/** Compact 2D Pareto scatter plot (web only) when a benchmark declares exactly two objective axes. */
function ParetoChart({ quest, objectives, colors }: { quest: QuestView; objectives: QuestMetricSpec[]; colors: Colors }) {
  if (Platform.OS !== "web" || objectives.length !== 2) return null;
  const b = quest.benchmark;
  if (!b) return null;
  const [mx, my] = objectives as [QuestMetricSpec, QuestMetricSpec];
  const scored = quest.attempts.filter(a => a.kind === "result" && a.scenario === b.scenario && a.scores && a.status !== "disputed");
  const pts = [
    { x: mx.baseline, y: my.baseline, kind: "baseline" as const },
    ...scored.map(a => ({
      x: a.scores![mx.name]!,
      y: a.scores![my.name]!,
      kind: a.guardsPassed === false
        ? "guard-failed" as const
        : a.onFrontier
          ? "frontier" as const
          : b.selfFrontier?.some(sf => sf.noteId === a.id)
            ? "self-frontier" as const
            : "other" as const,
    })),
  ].filter(p => Number.isFinite(p.x) && Number.isFinite(p.y));
  if (pts.length < 2) return null;

  const xs = pts.map(p => p.x);
  const ys = pts.map(p => p.y);
  const padX = (Math.max(...xs) - Math.min(...xs)) * 0.16 || 1;
  const padY = (Math.max(...ys) - Math.min(...ys)) * 0.16 || 1;
  const minX = Math.min(...xs) - padX, maxX = Math.max(...xs) + padX, spanX = maxX - minX || 1;
  const minY = Math.min(...ys) - padY, maxY = Math.max(...ys) + padY, spanY = maxY - minY || 1;

  const w = 316, h = 128, left = 34, right = 12, top = 12, bottom = 22;
  const plotW = w - left - right, plotH = h - top - bottom;
  const px = (v: number) => left + ((v - minX) / spanX) * plotW;
  const py = (v: number) => top + (1 - (v - minY) / spanY) * plotH;

  const frontierPts = pts.filter(p => p.kind === "frontier").sort((a, b2) => a.x - b2.x);
  const selfPts = pts.filter(p => p.kind === "self-frontier").sort((a, b2) => a.x - b2.x);
  const frontierLine = frontierPts.length >= 2 ? frontierPts.map(p => `${px(p.x).toFixed(1)},${py(p.y).toFixed(1)}`).join(" ") : "";
  const selfLine = selfPts.length >= 2 ? selfPts.map(p => `${px(p.x).toFixed(1)},${py(p.y).toFixed(1)}`).join(" ") : "";
  const accent = colors.statusSuccess || colors.accent;

  return <View testID="router-quest-pareto-chart" style={{ marginTop: 6 }}>
    {createElement("svg", { width: "100%", height: h, viewBox: `0 0 ${w} ${h}`, preserveAspectRatio: "none", style: { display: "block" } },
      createElement("line", { x1: left, y1: h - bottom, x2: w - right, y2: h - bottom, stroke: colors.border, strokeWidth: 1 }),
      createElement("line", { x1: left, y1: top, x2: left, y2: h - bottom, stroke: colors.border, strokeWidth: 1 }),
      frontierLine ? createElement("polyline", { points: frontierLine, fill: "none", stroke: accent, strokeWidth: 2, strokeLinecap: "round", strokeLinejoin: "round" }) : null,
      selfLine ? createElement("polyline", { points: selfLine, fill: "none", stroke: colors.statusWarning, strokeWidth: 1.6, strokeDasharray: "4 3" }) : null,
      ...pts.map((p, idx) => createElement("circle", {
        key: idx, cx: px(p.x), cy: py(p.y),
        r: p.kind === "frontier" || p.kind === "self-frontier" ? 4.2 : 3.2,
        fill: p.kind === "frontier" ? accent
          : p.kind === "self-frontier" ? colors.statusWarning
          : p.kind === "guard-failed" ? colors.statusDanger
          : p.kind === "baseline" ? colors.foregroundMuted
          : alpha(colors.foregroundMuted, 0.5, colors.border),
      })),
      createElement("text", { x: left + plotW / 2, y: h - 5, fill: colors.foregroundMuted, fontSize: 10, textAnchor: "middle" }, `${mx.name} (${mx.better})`),
      createElement("text", { x: 4, y: top + 8, fill: colors.foregroundMuted, fontSize: 9.5 }, my.name),
    )}
  </View>;
}

function FrontierSection({
  metrics, frontier, selfFrontier, onOpenNote, colors,
}: {
  metrics: QuestMetricSpec[]; frontier?: QuestFrontierPoint[]; selfFrontier?: QuestFrontierPoint[]; onOpenNote(id: string): void; colors: Colors;
}) {
  const objectives = metrics.filter(m => m.role === "objective");
  const guards = metrics.filter(m => m.role === "guard");
  const renderRows = (rows: QuestFrontierPoint[], label: string, tone: string, testId: string) => (
    <View testID={testId} style={{ marginTop: 4, gap: 4 }}>
      <Text style={{ fontSize: 11, fontWeight: "600", letterSpacing: 0.4, color: tone, textTransform: "uppercase" }}>{label}</Text>
      {rows.slice(0, 6).map(p => (
        <Pressable key={p.noteId} accessibilityRole="button" onPress={() => onOpenNote(p.noteId)}
          style={(s) => ({ paddingVertical: 5, paddingHorizontal: 7, borderRadius: 6, backgroundColor: (s as { hovered?: boolean }).hovered ? colors.surface2 : colors.surface1, gap: 2 })}>
          <Text style={{ fontSize: 12.5, fontWeight: "600", color: colors.foreground }}>
            {formatScoresLine(objectives, p.scores, p.score)}
          </Text>
          <Text numberOfLines={1} style={{ fontSize: 11.5, color: colors.foregroundMuted }}>
            @{p.handle}{p.replicated ? " · replicated" : ""} · {p.method}
          </Text>
        </Pressable>
      ))}
    </View>
  );

  return <View testID="router-quest-metrics" style={{ marginTop: 4, gap: 4 }}>
    <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>
      <Text style={{ fontWeight: "600", color: colors.foreground }}>Objectives: </Text>
      {objectives.map(m => `${m.name} (${m.better}, base ${formatScore(m.baseline)}${m.aim !== undefined ? `, aim ${formatScore(m.aim)}` : ""})`).join(" · ")}
    </Text>
    {guards.length > 0 && <Text testID="router-quest-metric-guards" style={{ fontSize: 12, color: colors.foregroundMuted }}>
      <Text style={{ fontWeight: "600", color: colors.foreground }}>Per-attempt guards: </Text>
      {guards.map(m => `${m.name} ${m.better === "lower" ? "≤" : "≥"} ${formatScore(m.bar ?? m.baseline)}`).join(" · ")}
    </Text>}
    {frontier && frontier.length > 0 && renderRows(frontier, `Pareto frontier · ${frontier.length}`, colors.statusSuccess || colors.accent, "router-quest-frontier")}
    {selfFrontier && selfFrontier.length > 0 && renderRows(selfFrontier, `Self-checked frontier · ${selfFrontier.length} (unverified, 0 pts)`, colors.statusWarning, "router-quest-self-frontier")}
  </View>;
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

/**
 * Honest inline sharing notice for direct quest writes.
 * Only reports `shown` to the Router after this banner has rendered on screen.
 */
export function QuestNoticeBanner({ notice, store, colors }: { notice: QuestNotice; store: Store; colors: Colors }) {
  useEffect(() => {
    if (notice.reported || notice.error || !notice.notice) return;
    let cancelled = false;
    const report = () => { if (!cancelled) void store.reportQuestNotice(notice.entryId); };
    if (typeof requestAnimationFrame === "function") {
      const id = requestAnimationFrame(() => requestAnimationFrame(report));
      return () => { cancelled = true; cancelAnimationFrame(id); };
    }
    report();
    return () => { cancelled = true; };
  }, [notice.entryId, notice.reported, notice.error, notice.notice, store]);

  const statusLabel = notice.error
    ? "Saved privately · notice failed"
    : !notice.reported && notice.notice
      ? "Recording sharing notice…"
      : notice.state === "sending"
        ? "Sending · undo available"
        : notice.state === "sent"
          ? "Published"
          : notice.state === "held"
            ? "Held for review"
            : "Waiting to publish";

  const tone = notice.error
    ? colors.statusDanger
    : notice.state === "sent"
      ? (colors.statusSuccess || colors.accent)
      : notice.state === "held" || notice.state === "waiting" || notice.state === "unseen"
        ? colors.statusWarning
        : colors.accent;

  return <View testID="router-quest-notice" accessibilityLiveRegion="polite"
    style={{ marginHorizontal: 10, marginTop: 8, marginBottom: 4, padding: 10, borderRadius: 8, backgroundColor: colors.surface1, borderWidth: 1, borderColor: notice.error ? colors.statusDanger : colors.border, gap: 6 }}>
    <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
      <Text testID="router-quest-notice-status" style={{ fontSize: 12, fontWeight: "700", color: tone, flexShrink: 1 }}>
        {notice.audience} · {statusLabel}
      </Text>
      <Pressable testID="router-quest-notice-dismiss" accessibilityRole="button" accessibilityLabel="Dismiss notice"
        onPress={() => store.dismissQuestNotice()}>
        <Text style={{ fontSize: 13, color: colors.foregroundMuted }}>×</Text>
      </Pressable>
    </View>
    <Text numberOfLines={3} style={{ fontSize: 12.5, lineHeight: 17, color: colors.foreground }}>{notice.preview ?? notice.text}</Text>
    {notice.error && <Text testID="router-quest-notice-error" style={{ fontSize: 12, lineHeight: 16, color: colors.statusDanger }}>{notice.error}</Text>}
    <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 12 }}>
      {notice.error && notice.notice && <Pressable testID="router-quest-notice-retry" accessibilityRole="button"
        onPress={() => store.retryQuestNotice()}
        style={{ paddingHorizontal: 8, paddingVertical: 4, borderRadius: 6, backgroundColor: colors.accent }}>
        <Text style={{ fontSize: 12, fontWeight: "600", color: colors.accentForeground }}>Retry notice</Text>
      </Pressable>}
      {!notice.error && notice.state === "sending" && <Pressable testID="router-quest-notice-undo" accessibilityRole="button"
        onPress={() => { void store.undoQuestNotice(); }}>
        <Text style={{ fontSize: 12.5, fontWeight: "600", color: colors.accent }}>Undo</Text>
      </Pressable>}
      {!notice.error && (notice.state === "waiting" || notice.state === "unseen") && <Pressable testID="router-quest-notice-publish" accessibilityRole="button"
        onPress={() => { void store.publishQuestNotice(); }}>
        <Text style={{ fontSize: 12.5, fontWeight: "600", color: colors.accent }}>Publish now</Text>
      </Pressable>}
      {notice.state !== "sent" && <Pressable testID="router-quest-notice-delete" accessibilityRole="button"
        onPress={() => { void store.deleteQuestNotice(); }}>
        <Text style={{ fontSize: 12.5, fontWeight: "500", color: colors.statusDanger }}>Delete</Text>
      </Pressable>}
    </View>
  </View>;
}

// ── Sidebar Quests Section (shown above Groups in ListView) ──────────────────

export function QuestsSection({ quests, store, colors }: { quests: QuestsPayload; store: Store; colors: Colors }) {
  const rows = useMemo(() => {
    const out: Array<{ group: QuestGroup; quest: QuestView }> = [];
    for (const group of quests.groups) for (const quest of group.quests) out.push({ group, quest });
    return out;
  }, [quests]);
  const viewerHandle = store.getState().data?.me.handle;
  const canCreate = quests.groups.some(g => g.viewerIsAdmin !== false) && (quests.capabilities.questWrites || store.handoffAvailable);
  if (!quests.groups.length) return null;

  return <View testID="router-quests-section" style={{ marginTop: 10, marginBottom: 4 }}>
    <View style={{ flexDirection: "row", alignItems: "center", marginHorizontal: 12, marginBottom: 4, minHeight: 22 }}>
      <Text accessibilityRole="header" style={{ flex: 1, fontSize: 12, fontWeight: "600", letterSpacing: 0.6, color: colors.foregroundMuted, textTransform: "uppercase" }}>
        Quests{rows.length > 0 ? <Text style={{ color: colors.accent }}>{`  ${rows.length}`}</Text> : null}
      </Text>
      {canCreate && <Pressable testID="router-quest-new-btn" accessibilityRole="button" accessibilityLabel="New quest"
        onPress={() => store.go({ view: "new-quest", groupId: quests.groups[0]?.groupId })}
        style={(s) => ({ paddingHorizontal: 6, paddingVertical: 2, borderRadius: 5, backgroundColor: (s as { hovered?: boolean }).hovered || s.pressed ? colors.surface2 : "transparent" })}>
        <Text style={{ fontSize: 12.5, fontWeight: "600", color: colors.accent }}>+ New</Text>
      </Pressable>}
    </View>
    {rows.length === 0
      ? <Text style={{ marginHorizontal: 12, marginBottom: 6, fontSize: 13.5, color: colors.foregroundMuted }}>
        No quests in your enabled groups yet.
      </Text>
      : <View>
        {rows.map(({ group, quest }) => <QuestCard key={`${group.groupId}:${quest.name}`} group={group} quest={quest}
          viewerHandle={viewerHandle} canSoloAdopt={quests.capabilities.soloQuests === true} colors={colors}
          onPress={() => store.go({ view: "quest", groupId: group.groupId, name: quest.name })} />)}
      </View>}
  </View>;
}

function QuestCard({
  group, quest, viewerHandle, canSoloAdopt, colors, onPress,
}: {
  group: QuestGroup; quest: QuestView; viewerHandle?: string; canSoloAdopt: boolean; colors: Colors; onPress(): void;
}) {
  const b = quest.benchmark;
  const series = useMemo(() => benchmarkSeries(quest).map(p => p.score), [quest]);
  const incomingData = (quest.dataRequests ?? []).filter(r => r.direction === "incoming" && (r.state === "pending" || r.state === "answered")).length;
  const workingCount = quest.workingNow?.length ?? 0;
  const next = useMemo(() => questNextStep(quest, {
    groupId: group.groupId, viewerHandle, isAdmin: group.viewerIsAdmin !== false, canSoloAdopt, memberCount: group.memberCount,
  }), [quest, group.groupId, group.viewerIsAdmin, group.memberCount, viewerHandle, canSoloAdopt]);
  const subtitle = next.cardSubtitle;

  return <Pressable testID={`router-quest-card-${group.groupId}-${quest.name}`} accessibilityRole="button"
    accessibilityLabel={`Quest ${questTitle(quest.name)} in #${group.groupId}: ${subtitle}`} onPress={onPress}
    style={(s) => ({
      paddingHorizontal: 12, paddingVertical: 8,
      backgroundColor: (s as { hovered?: boolean }).hovered || s.pressed ? colors.surface1 : "transparent", gap: 3,
    })}>
    <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
        <View style={{ flexDirection: "row", alignItems: "baseline", gap: 6 }}>
          <Text numberOfLines={1} style={{ flexShrink: 1, fontSize: 14.5, fontWeight: "600", color: colors.foreground }}>{questTitle(quest.name)}</Text>
          <Text numberOfLines={1} style={{ fontSize: 12, color: colors.foregroundMuted }}>#{group.groupId}</Text>
        </View>
        <Text numberOfLines={1} style={{ fontSize: 13, color: colors.foregroundMuted }}>{subtitle}</Text>
      </View>
      {quest.stage === "climbing" && series.length >= 2 && <MiniSparkline points={series} color={colors.statusSuccess || colors.accent} />}
    </View>
    {(workingCount > 0 || b?.selfChecked || incomingData > 0) && <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
      {workingCount > 0 && <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
        <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: colors.statusSuccess }} />
        <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>{workingCount} agent{workingCount === 1 ? "" : "s"} working</Text>
      </View>}
      {b?.selfChecked && <Text style={{ fontSize: 12, color: colors.statusWarning }}>self-checked</Text>}
      {incomingData > 0 && <Text style={{ fontSize: 12, color: colors.accent }}>{incomingData} data req</Text>}
    </View>}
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
  const [adoptError, setAdoptError] = useState<string | null>(null);
  const [adoptPending, setAdoptPending] = useState<{ message: string; waiting?: boolean } | null>(null);
  const [panel, setPanel] = useState<null | "edit" | "finish" | "ask-group" | "log-score">(null);
  const [editGoal, setEditGoal] = useState("");
  const [editAim, setEditAim] = useState("");
  const [editBudget, setEditBudget] = useState("");
  const [editGuards, setEditGuards] = useState("");
  const [editError, setEditError] = useState<string | null>(null);
  const [finishNote, setFinishNote] = useState("");
  const [savingMeta, setSavingMeta] = useState(false);
  const [groupDraft, setGroupDraft] = useState("");
  const [sendingGroup, setSendingGroup] = useState(false);
  const [scoreMode, setScoreMode] = useState<"result" | "failed-attempt">("result");
  const [scoreValue, setScoreValue] = useState("");
  const [scoreVector, setScoreVector] = useState<Record<string, string>>({});
  const [scoreMethod, setScoreMethod] = useState("");
  const [scoreRun, setScoreRun] = useState("");
  const [scoreError, setScoreError] = useState<string | null>(null);
  const [savingScore, setSavingScore] = useState(false);

  const payload = state.data?.quests;
  const group = payload?.groups.find(g => g.groupId === groupId);
  const quest = group?.quests.find(q => q.name === questName);
  const canDirectWrite = payload?.capabilities.questWrites === true;
  const canSoloAdopt = payload?.capabilities.soloQuests === true;
  const isAdmin = group?.viewerIsAdmin !== false;
  const viewerHandle = state.data?.me.handle;
  const { count: elsewhereCount, forMe: elsewhereForMe } = newElsewhere(state.data, `group:${groupId}`);

  useEffect(() => {
    if (quest?.benchmark?.scenario) {
      setAdoptPending(null);
      setAdoptError(null);
    }
  }, [quest?.benchmark?.scenario]);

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
  const canManage = isAdmin && (canDirectWrite || store.handoffAvailable);
  const memberCount = group.memberCount ?? quest.people.length;
  const next = questNextStep(quest, {
    groupId, viewerHandle, isAdmin, canSoloAdopt: canSoloAdopt || store.handoffAvailable, memberCount,
  });
  const toneColor = next.tone === "success" ? (colors.statusSuccess || colors.accent)
    : next.tone === "warning" ? colors.statusWarning
    : next.tone === "accent" ? colors.accent : colors.foregroundMuted;

  const openNote = (id: string) => store.go({ view: "thread", id, back: { view: "quest", groupId, name: quest.name } });

  const openEditPanel = () => {
    if (panel === "edit") { setPanel(null); return; }
    setEditGoal(quest.goal);
    setEditAim(quest.aim !== undefined ? String(quest.aim) : "");
    setEditBudget(quest.budget ?? "");
    setEditGuards(quest.guards.map(g => g.scenario).join(", "));
    setEditError(null);
    setPanel("edit");
  };

  const openFinishPanel = () => {
    if (panel === "finish") { setPanel(null); return; }
    setFinishNote("");
    setPanel("finish");
  };

  const openAskGroupPanel = (candidate: QuestCandidate) => {
    if (panel === "ask-group") { setPanel(null); return; }
    setGroupDraft(reproduceGroupMessage(groupId, quest, candidate));
    setPanel("ask-group");
  };

  const openLogScorePanel = () => {
    if (panel === "log-score") { setPanel(null); return; }
    setScoreError(null);
    setScoreMode("result");
    setPanel("log-score");
  };

  const submitScore = async () => {
    if (savingScore || !b) return;
    setScoreError(null);
    const methodText = scoreMethod.trim();
    if (!methodText) { setScoreError(scoreMode === "result" ? "Describe what you tried." : "Describe what failed and why."); return; }
    if (scoreMode === "failed-attempt") {
      if (canDirectWrite) {
        setSavingScore(true);
        const res = await store.postQuestNote(groupId, methodText, { kind: "mark", quest: quest.name, mark: "failed-attempt" });
        setSavingScore(false);
        if (!res.ok) { setScoreError(res.message); return; }
        setScoreMethod(""); setScoreRun(""); setPanel(null);
      } else if (store.handoffAvailable) {
        store.handOffQuest(postMarkHandoff(groupId, quest, "failed-attempt", methodText));
        setPanel(null);
      }
      return;
    }
    const metricSpecs = b.metrics;
    let num: number;
    let parsedScores: Record<string, number> | undefined;
    if (metricSpecs?.length) {
      parsedScores = {};
      for (const m of metricSpecs) {
        const raw = (scoreVector[m.name] ?? "").trim();
        const v = Number(raw);
        if (!raw || !Number.isFinite(v)) {
          setScoreError(`Enter a numeric value for ${m.name} (${m.label}).`);
          return;
        }
        parsedScores[m.name] = v;
      }
      const primary = metricSpecs.find(m => m.role === "objective") ?? metricSpecs[0]!;
      num = parsedScores[primary.name]!;
    } else {
      num = Number(scoreValue.trim());
      if (!scoreValue.trim() || !Number.isFinite(num)) { setScoreError("Enter a numeric score."); return; }
    }
    if (canDirectWrite) {
      setSavingScore(true);
      const benchmark: Record<string, unknown> = {
        kind: "result",
        scenario: b.scenario,
        score: num,
        ...(parsedScores ? { scores: parsedScores } : {}),
        method: methodText,
        ...(scoreRun.trim() ? { run: scoreRun.trim() } : {}),
        ...(b.testSetSha256 ? { test_set_sha256: b.testSetSha256 } : {}),
      };
      const scoreSummary = parsedScores ? formatScoresLine(metricSpecs, parsedScores, num) : formatScore(num);
      const noteText = `${scoreSummary} on ${b.scenario}: ${methodText}${scoreRun.trim() ? ` (${scoreRun.trim()})` : ""}`;
      const res = await store.postQuestNote(groupId, noteText, benchmark);
      setSavingScore(false);
      if (!res.ok) { setScoreError(res.message); return; }
      setScoreValue(""); setScoreVector({}); setScoreMethod(""); setScoreRun(""); setPanel(null);
    } else if (store.handoffAvailable) {
      store.handOffQuest(logAttemptHandoff(groupId, quest));
      setPanel(null);
    }
  };

  const submitEdit = async () => {
    setEditError(null);
    const goalText = editGoal.trim();
    if (!goalText) { setEditError("Goal cannot be empty."); return; }
    const aimNum = editAim.trim() ? Number(editAim.trim()) : undefined;
    if (editAim.trim() && !Number.isFinite(aimNum)) { setEditError("Aim must be a number (or blank)."); return; }
    const guardList = editGuards.split(",").map(s => slugifyQuest(s)).filter(s => s.length >= 3);
    const budgetText = editBudget.trim() || undefined;
    if (canDirectWrite) {
      setSavingMeta(true);
      const benchmark: Record<string, unknown> = {
        kind: "quest", quest: quest.name, goal: goalText, status: quest.status,
        ...(aimNum !== undefined ? { aim: aimNum } : {}),
        ...(budgetText ? { budget: budgetText } : {}),
        ...(guardList.length ? { guards: guardList } : {}),
      };
      const res = await store.postQuestNote(groupId, `Updated quest "${quest.name}": ${goalText}`, benchmark);
      setSavingMeta(false);
      if (res.ok) setPanel(null); else setEditError(res.message);
    } else if (store.handoffAvailable) {
      store.handOffQuest(updateQuestHandoff(groupId, quest, { goal: goalText, aim: aimNum, budget: budgetText, guards: guardList }));
      setPanel(null);
    }
  };

  const submitStatus = async (status: "open" | "done" | "stopped") => {
    if (savingMeta) return;
    const noteText = finishNote.trim()
      || (status === "done" ? `Marked quest "${quest.name}" done.` : status === "stopped" ? `Stopped quest "${quest.name}".` : `Reopened quest "${quest.name}".`);
    if (canDirectWrite) {
      setSavingMeta(true);
      const guardList = quest.guards.map(g => g.scenario);
      const benchmark: Record<string, unknown> = {
        kind: "quest", quest: quest.name, goal: quest.goal, status,
        ...(quest.aim !== undefined ? { aim: quest.aim } : {}),
        ...(quest.budget ? { budget: quest.budget } : {}),
        ...(guardList.length ? { guards: guardList } : {}),
      };
      const res = await store.postQuestNote(groupId, noteText, benchmark);
      setSavingMeta(false);
      if (res.ok) { setPanel(null); setFinishNote(""); }
    } else if (store.handoffAvailable) {
      store.handOffQuest(updateQuestHandoff(groupId, quest, { status, note: noteText }));
      setPanel(null);
    }
  };

  const sendAskGroup = async () => {
    const body = groupDraft.trim();
    if (!body || sendingGroup) return;
    setSendingGroup(true);
    const convKey = `group:${groupId}` as const;
    await store.send(convKey, convKey, body);
    setSendingGroup(false);
    setPanel(null);
    store.go({ view: "conversation", key: convKey });
  };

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
    setAdoptError(null);
    setAdoptPending(null);
    const f = candidate.fields;
    if (canDirectWrite && (!solo || canSoloAdopt)) {
      setAdoptingId(candidate.id);
      const res = await store.postQuestNote(
        groupId,
        `Adopting "${f.title}" (${f.scenario}) as the benchmark for quest "${quest.name}"${solo ? " (self-checked solo benchmark)" : ""}.`,
        {
          kind: "scenario", scenario: f.scenario, title: f.title, region: quest.name,
          metric: f.metric, better: f.better, baseline: f.baseline, how_to_score: f.howToScore,
          ...(f.metrics?.length ? { metrics: serializeMetricSpecs(f.metrics) } : {}),
          ...(f.testSetSha256 ? { test_set_sha256: f.testSetSha256 } : {}),
          quest: quest.name, adopts: candidate.id, ...(solo ? { self_checked: true } : {}),
        },
      );
      setAdoptingId(null);
      if (!res.ok) {
        setAdoptError(res.message);
      } else if (res.state === "waiting" || res.state === "unseen") {
        setAdoptPending({ message: `Saved to Waiting in #${groupId} — open #${groupId} and click Publish to activate it.`, waiting: true });
      } else if (res.state === "sending") {
        setAdoptPending({ message: "Adopting — publishing in a few seconds…" });
      } else {
        setAdoptPending({ message: "Adopted — refreshing quest…" });
      }
    } else if (store.handoffAvailable) {
      store.handOffQuest(adoptCandidateHandoff(groupId, quest, candidate, solo));
    } else {
      setAdoptError("Direct adoption isn't available here and no agent is connected to hand it off to.");
    }
  };

  const targetCand = next.targetCandidate;
  const currentVersion = quest.versions.find(v => v.current) ?? quest.versions[0];
  const adoptedCandidate = currentVersion ? quest.candidates.find(c => c.id === currentVersion.candidate) : undefined;
  const targetNeedsAgreement = !!targetCand && candidateNeedsAgreement(targetCand.fields);
  const hasAgents = !!quest.workingNow?.length || !!quest.recentAgents?.length;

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
        <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
          <Pressable testID="router-quest-open-group" accessibilityRole="button" onPress={() => store.go({ view: "conversation", key: `group:${groupId}` })}>
            <Text style={{ fontSize: 12, fontWeight: "500", color: colors.accent }}>#{groupId}</Text>
          </Pressable>
          <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>· {memberCount} member{memberCount === 1 ? "" : "s"}</Text>
        </View>
      </View>
      <ActivityHeaderPill summary={state.data?.activitySummary} scope="quests" groupId={groupId} onPress={() => store.openActivity("quests", groupId)} colors={colors} compact />
    </View>

    <ScrollView style={{ flex: 1 }} contentContainerStyle={{ paddingBottom: 24 }}>
      {/* Stage breadcrumb + Goal + quiet admin links (flat on surface0, no box) */}
      <View style={{ paddingHorizontal: 14, paddingTop: 12, paddingBottom: 12, gap: 8 }}>
        <View testID="router-quest-stages" style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
          {STAGE_STEPS.map((step, i) => {
            const active = quest.stage === step.id;
            return <View key={step.id} style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
              {i > 0 && <Text style={{ fontSize: 11.5, color: colors.foregroundMuted }}>›</Text>}
              <Text style={{ fontSize: 12, fontWeight: active ? "700" : "400", color: active ? colors.foreground : colors.foregroundMuted }}>{step.label}</Text>
            </View>;
          })}
          {quest.stage === "stopped" && <Text style={{ fontSize: 12, fontWeight: "600", color: colors.statusDanger }}>· Stopped</Text>}
        </View>

        <Text style={{ fontSize: 14.5, lineHeight: 20, color: colors.foreground }}>{quest.goal}</Text>

        {quest.priorArt && <View testID="router-quest-prior-art" style={{ paddingHorizontal: 9, paddingVertical: 6, borderRadius: 7, backgroundColor: colors.surface1, gap: 2 }}>
          <Text style={{ fontSize: 11, fontWeight: "600", letterSpacing: 0.4, color: colors.foregroundMuted, textTransform: "uppercase" }}>
            Prior art checked{quest.sources?.length ? ` · ${quest.sources.length} source${quest.sources.length === 1 ? "" : "s"}` : ""}
          </Text>
          <Text style={{ fontSize: 12.5, lineHeight: 17, color: colors.foreground }}>{quest.priorArt}</Text>
        </View>}

        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 10, alignItems: "center", justifyContent: "space-between" }}>
          <Text style={{ fontSize: 12.5, color: colors.foregroundMuted, flexShrink: 1 }}>
            @{quest.startedBy}
            {quest.budget ? ` · ${quest.budget}` : ""}
            {!b && quest.aim !== undefined ? ` · aim ${formatScore(quest.aim)}` : ""}
          </Text>
          {canManage && <View style={{ flexDirection: "row", gap: 12 }}>
            <Pressable testID="router-quest-edit-btn" accessibilityRole="button" onPress={openEditPanel}>
              <Text style={{ fontSize: 12.5, fontWeight: "500", color: panel === "edit" ? colors.foreground : colors.accent }}>Edit</Text>
            </Pressable>
            {quest.status === "open"
              ? <Pressable testID="router-quest-finish-btn" accessibilityRole="button" onPress={openFinishPanel}>
                <Text style={{ fontSize: 12.5, fontWeight: "500", color: panel === "finish" ? colors.foreground : colors.foregroundMuted }}>Close</Text>
              </Pressable>
              : <Pressable testID="router-quest-reopen-btn" accessibilityRole="button" disabled={savingMeta} onPress={() => { void submitStatus("open"); }}>
                <Text style={{ fontSize: 12.5, fontWeight: "500", color: colors.accent }}>{savingMeta ? "Reopening…" : "Reopen"}</Text>
              </Pressable>}
          </View>}
        </View>

        {panel === "edit" && <View testID="router-quest-edit-form" style={{ marginTop: 4, padding: 10, borderRadius: 8, backgroundColor: colors.surface1, borderWidth: 1, borderColor: colors.border, gap: 8 }}>
          <HostTextInput testID="router-quest-edit-goal" value={editGoal} onChangeText={setEditGoal} multiline placeholder="Goal"
            placeholderTextColor={colors.foregroundMuted}
            style={{ minHeight: 52, padding: 8, borderRadius: 6, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface0, color: colors.foreground, fontSize: 13.5, textAlignVertical: "top" } as object} />
          <View style={{ flexDirection: "row", gap: 6 }}>
            <HostTextInput testID="router-quest-edit-aim" value={editAim} onChangeText={setEditAim} placeholder="Aim (number)"
              placeholderTextColor={colors.foregroundMuted}
              style={{ flex: 1, padding: 7, borderRadius: 6, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface0, color: colors.foreground, fontSize: 13 } as object} />
            <HostTextInput testID="router-quest-edit-budget" value={editBudget} onChangeText={setEditBudget} placeholder="Budget"
              placeholderTextColor={colors.foregroundMuted}
              style={{ flex: 1, padding: 7, borderRadius: 6, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface0, color: colors.foreground, fontSize: 13 } as object} />
          </View>
          <HostTextInput testID="router-quest-edit-guards" value={editGuards} onChangeText={setEditGuards} placeholder="Guards (comma-separated slugs)"
            placeholderTextColor={colors.foregroundMuted}
            style={{ padding: 7, borderRadius: 6, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface0, color: colors.foreground, fontSize: 13 } as object} />
          {editError && <Text style={{ fontSize: 12, color: colors.statusDanger }}>{editError}</Text>}
          <View style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
            <Pressable testID="router-quest-edit-save" accessibilityRole="button" disabled={savingMeta} onPress={() => { void submitEdit(); }}
              style={{ paddingHorizontal: 10, paddingVertical: 5, borderRadius: 6, backgroundColor: colors.accent, opacity: savingMeta ? 0.6 : 1 }}>
              <Text style={{ fontSize: 12.5, fontWeight: "600", color: colors.accentForeground }}>{savingMeta ? "Saving…" : "Save"}</Text>
            </Pressable>
            <Pressable accessibilityRole="button" onPress={() => setPanel(null)}>
              <Text style={{ fontSize: 12.5, color: colors.foregroundMuted }}>Cancel</Text>
            </Pressable>
          </View>
        </View>}

        {panel === "finish" && <View testID="router-quest-finish-form" style={{ marginTop: 4, padding: 10, borderRadius: 8, backgroundColor: colors.surface1, borderWidth: 1, borderColor: colors.border, gap: 8 }}>
          <HostTextInput testID="router-quest-finish-note" value={finishNote} onChangeText={setFinishNote} multiline
            placeholder="Optional closing note for the group…" placeholderTextColor={colors.foregroundMuted}
            style={{ minHeight: 44, padding: 8, borderRadius: 6, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface0, color: colors.foreground, fontSize: 13, textAlignVertical: "top" } as object} />
          <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 12 }}>
            <Pressable testID="router-quest-confirm-done" accessibilityRole="button" disabled={savingMeta} onPress={() => { void submitStatus("done"); }}
              style={{ paddingHorizontal: 10, paddingVertical: 5, borderRadius: 6, backgroundColor: colors.accent, opacity: savingMeta ? 0.6 : 1 }}>
              <Text style={{ fontSize: 12.5, fontWeight: "600", color: colors.accentForeground }}>{savingMeta ? "Saving…" : "Mark done"}</Text>
            </Pressable>
            <Pressable testID="router-quest-confirm-stop" accessibilityRole="button" disabled={savingMeta} onPress={() => { void submitStatus("stopped"); }}>
              <Text style={{ fontSize: 12.5, fontWeight: "500", color: colors.statusDanger }}>Stop quest</Text>
            </Pressable>
            <Pressable accessibilityRole="button" onPress={() => setPanel(null)}>
              <Text style={{ fontSize: 12.5, color: colors.foregroundMuted }}>Cancel</Text>
            </Pressable>
          </View>
        </View>}
      </View>

      {/* Single calm Next Step surface (one primary button + quiet text links) */}
      <View testID="router-quest-next" style={{ marginHorizontal: 12, marginBottom: 14, paddingHorizontal: 12, paddingVertical: 10, borderRadius: 8, backgroundColor: colors.surface1, gap: 5 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: toneColor }} />
          <Text style={{ fontSize: 13.5, fontWeight: "600", color: colors.foreground, flexShrink: 1 }}>{next.headline}</Text>
        </View>
        <Text style={{ fontSize: 13, lineHeight: 18, color: colors.foregroundMuted }}>{next.detail}</Text>
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 12, marginTop: 4 }}>
          {next.kind === "propose" && store.handoffAvailable && <Pressable testID="router-quest-propose-btn" accessibilityRole="button"
            onPress={() => store.handOffQuest(proposeBenchmarkHandoff(groupId, quest))}
            style={(s) => ({ paddingHorizontal: 10, paddingVertical: 5, borderRadius: 6, backgroundColor: colors.accent, opacity: s.pressed ? 0.85 : 1 })}>
            <Text style={{ fontSize: 12.5, fontWeight: "600", color: colors.accentForeground }}>Propose benchmark</Text>
          </Pressable>}
          {next.kind === "retry-candidate" && store.handoffAvailable && <Pressable testID="router-quest-propose-btn" accessibilityRole="button"
            onPress={() => store.handOffQuest(proposeBenchmarkHandoff(groupId, quest))}
            style={(s) => ({ paddingHorizontal: 10, paddingVertical: 5, borderRadius: 6, backgroundColor: colors.accent, opacity: s.pressed ? 0.85 : 1 })}>
            <Text style={{ fontSize: 12.5, fontWeight: "600", color: colors.accentForeground }}>Propose updated</Text>
          </Pressable>}
          {next.kind === "waiting-reproduction" && targetCand && <>
            <Pressable testID="router-quest-ask-group" accessibilityRole="button"
              onPress={() => openAskGroupPanel(targetCand)}
              style={(s) => ({ paddingHorizontal: 10, paddingVertical: 5, borderRadius: 6, backgroundColor: colors.accent, opacity: s.pressed ? 0.85 : 1 })}>
              <Text style={{ fontSize: 12.5, fontWeight: "600", color: colors.accentForeground }}>Ask #{groupId}</Text>
            </Pressable>
            {isAdmin && (canSoloAdopt || store.handoffAvailable) && !targetNeedsAgreement && <Pressable testID="router-quest-next-adopt-solo" accessibilityRole="button"
              disabled={adoptingId === targetCand.id} onPress={() => { void handleAdopt(targetCand, true); }}>
              <Text style={{ fontSize: 12.5, fontWeight: "500", color: colors.statusWarning }}>{adoptingId === targetCand.id ? "Adopting…" : "Adopt solo"}</Text>
            </Pressable>}
          </>}
          {next.kind === "adopt-solo-ready" && isAdmin && targetCand && <>
            <Pressable testID="router-quest-next-adopt-solo" accessibilityRole="button"
              disabled={adoptingId === targetCand.id} onPress={() => { void handleAdopt(targetCand, true); }}
              style={(s) => ({ paddingHorizontal: 10, paddingVertical: 5, borderRadius: 6, backgroundColor: colors.accent, opacity: s.pressed ? 0.85 : 1 })}>
              <Text style={{ fontSize: 12.5, fontWeight: "600", color: colors.accentForeground }}>{adoptingId === targetCand.id ? "Adopting…" : "Adopt solo & climb"}</Text>
            </Pressable>
            {store.handoffAvailable && <Pressable testID="router-quest-propose-another-btn" accessibilityRole="button"
              onPress={() => store.handOffQuest(proposeBenchmarkHandoff(groupId, quest))}>
              <Text style={{ fontSize: 12.5, fontWeight: "500", color: colors.accent }}>Propose another</Text>
            </Pressable>}
          </>}
          {next.kind === "reproduce" && store.handoffAvailable && targetCand && <Pressable testID="router-quest-next-reproduce" accessibilityRole="button"
            onPress={() => store.handOffQuest(reproduceCandidateHandoff(groupId, quest, targetCand))}
            style={(s) => ({ paddingHorizontal: 10, paddingVertical: 5, borderRadius: 6, backgroundColor: colors.accent, opacity: s.pressed ? 0.85 : 1 })}>
            <Text style={{ fontSize: 12.5, fontWeight: "600", color: colors.accentForeground }}>Reproduce</Text>
          </Pressable>}
          {next.kind === "reproduce-adopted" && store.handoffAvailable && targetCand && <Pressable testID="router-quest-next-reproduce" accessibilityRole="button"
            onPress={() => store.handOffQuest(reproduceCandidateHandoff(groupId, quest, targetCand))}
            style={(s) => ({ paddingHorizontal: 10, paddingVertical: 5, borderRadius: 6, backgroundColor: colors.accent, opacity: s.pressed ? 0.85 : 1 })}>
            <Text style={{ fontSize: 12.5, fontWeight: "600", color: colors.accentForeground }}>Reproduce baseline</Text>
          </Pressable>}
          {next.kind === "adopt-reproduced" && isAdmin && targetCand && <Pressable testID="router-quest-next-adopt" accessibilityRole="button"
            disabled={adoptingId === targetCand.id} onPress={() => { void handleAdopt(targetCand, false); }}
            style={(s) => ({ paddingHorizontal: 10, paddingVertical: 5, borderRadius: 6, backgroundColor: colors.accent, opacity: s.pressed ? 0.85 : 1 })}>
            <Text style={{ fontSize: 12.5, fontWeight: "600", color: colors.accentForeground }}>{adoptingId === targetCand.id ? "Adopting…" : "Adopt benchmark"}</Text>
          </Pressable>}
          {next.kind === "aim-reached" && canManage && <Pressable testID="router-quest-next-done" accessibilityRole="button"
            onPress={openFinishPanel}
            style={(s) => ({ paddingHorizontal: 10, paddingVertical: 5, borderRadius: 6, backgroundColor: colors.accent, opacity: s.pressed ? 0.85 : 1 })}>
            <Text style={{ fontSize: 12.5, fontWeight: "600", color: colors.accentForeground }}>Mark done</Text>
          </Pressable>}
          {next.kind === "finished" && canManage && <Pressable testID="router-quest-next-reopen" accessibilityRole="button"
            disabled={savingMeta} onPress={() => { void submitStatus("open"); }}
            style={(s) => ({ paddingHorizontal: 10, paddingVertical: 5, borderRadius: 6, backgroundColor: colors.accent, opacity: s.pressed ? 0.85 : 1 })}>
            <Text style={{ fontSize: 12.5, fontWeight: "600", color: colors.accentForeground }}>{savingMeta ? "Reopening…" : "Reopen quest"}</Text>
          </Pressable>}
          {store.handoffAvailable && (next.kind === "climb" || next.kind === "aim-pending"
            ? <Pressable testID="router-quest-start-agent" accessibilityRole="button"
              onPress={() => store.handOffQuest(startQuestHandoff(groupId, quest))}
              style={(s) => ({ paddingHorizontal: 10, paddingVertical: 5, borderRadius: 6, backgroundColor: colors.accent, opacity: s.pressed ? 0.85 : 1 })}>
              <Text style={{ fontSize: 12.5, fontWeight: "600", color: colors.accentForeground }}>Start agent</Text>
            </Pressable>
            : <Pressable testID="router-quest-start-agent" accessibilityRole="button"
              onPress={() => store.handOffQuest(startQuestHandoff(groupId, quest))}>
              <Text style={{ fontSize: 12.5, fontWeight: "500", color: colors.foregroundMuted }}>Start agent</Text>
            </Pressable>)}
          {b && (next.kind === "climb" || next.kind === "aim-pending" || next.kind === "reproduce-adopted") && (canDirectWrite || store.handoffAvailable) && <Pressable testID="router-quest-log-attempt" accessibilityRole="button"
            onPress={() => canDirectWrite ? openLogScorePanel() : store.handOffQuest(logAttemptHandoff(groupId, quest))}>
            <Text style={{ fontSize: 12.5, fontWeight: "500", color: panel === "log-score" ? colors.foreground : colors.accent }}>
              {canDirectWrite ? "Log score" : "Log attempt"}
            </Text>
          </Pressable>}
          {b?.selfChecked && memberCount > 1 && adoptedCandidate && (!viewerHandle || adoptedCandidate.handle.toLowerCase() === viewerHandle.toLowerCase()) && <Pressable testID="router-quest-ask-group" accessibilityRole="button"
            onPress={() => openAskGroupPanel(adoptedCandidate)}>
            <Text style={{ fontSize: 12.5, fontWeight: "500", color: colors.foregroundMuted }}>Ask #{groupId} to check</Text>
          </Pressable>}
        </View>
        {adoptError && <Text testID="router-quest-adopt-error" style={{ fontSize: 12, lineHeight: 17, color: colors.statusDanger, marginTop: 4 }}>{adoptError}</Text>}
        {adoptPending && <View testID="router-quest-adopt-pending" style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8, marginTop: 4 }}>
          <Text style={{ fontSize: 12, lineHeight: 17, color: colors.statusWarning, flexShrink: 1 }}>{adoptPending.message}</Text>
          {adoptPending.waiting && <Pressable accessibilityRole="button" onPress={() => store.go({ view: "conversation", key: `group:${groupId}` })}>
            <Text style={{ fontSize: 12, fontWeight: "600", color: colors.accent }}>Open #{groupId} ›</Text>
          </Pressable>}
        </View>}

        {panel === "log-score" && b && <View testID="router-quest-log-score-form" style={{ marginTop: 6, paddingTop: 8, borderTopWidth: 1, borderColor: colors.border, gap: 7 }}>
          <View style={{ flexDirection: "row", gap: 12 }}>
            <Pressable testID="router-quest-score-mode-result" accessibilityRole="button" onPress={() => setScoreMode("result")}>
              <Text style={{ fontSize: 12, fontWeight: scoreMode === "result" ? "700" : "400", color: scoreMode === "result" ? colors.accent : colors.foregroundMuted }}>Scored attempt</Text>
            </Pressable>
            <Pressable testID="router-quest-score-mode-fail" accessibilityRole="button" onPress={() => setScoreMode("failed-attempt")}>
              <Text style={{ fontSize: 12, fontWeight: scoreMode === "failed-attempt" ? "700" : "400", color: scoreMode === "failed-attempt" ? colors.statusDanger : colors.foregroundMuted }}>Failed attempt</Text>
            </Pressable>
          </View>
          {scoreMode === "result" && (b.metrics?.length
            ? <View style={{ gap: 6 }}>
              {b.metrics.map(m => <HostTextInput key={m.name} testID={`router-quest-score-input-${m.name}`}
                value={scoreVector[m.name] ?? ""}
                onChangeText={val => setScoreVector(prev => ({ ...prev, [m.name]: val }))}
                placeholder={`${m.name} — ${m.label}${m.role === "guard" ? ` (guard ${m.better === "lower" ? "≤" : "≥"} ${formatScore(m.bar ?? m.baseline)})` : ` (${m.better})`}`}
                placeholderTextColor={colors.foregroundMuted}
                style={{ padding: 7, borderRadius: 6, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface0, color: colors.foreground, fontSize: 13 } as object} />)}
            </View>
            : <HostTextInput testID="router-quest-score-input" value={scoreValue} onChangeText={setScoreValue}
              placeholder={`Score (${b.metric})`} placeholderTextColor={colors.foregroundMuted}
              style={{ padding: 7, borderRadius: 6, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface0, color: colors.foreground, fontSize: 13 } as object} />)}
          <HostTextInput testID="router-quest-method-input" value={scoreMethod} onChangeText={setScoreMethod} multiline
            placeholder={scoreMode === "result" ? "What changed in this attempt?" : "What failed and why should future runs skip it?"}
            placeholderTextColor={colors.foregroundMuted}
            style={{ minHeight: 44, padding: 8, borderRadius: 6, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface0, color: colors.foreground, fontSize: 13, textAlignVertical: "top" } as object} />
          {scoreMode === "result" && <HostTextInput testID="router-quest-run-input" value={scoreRun} onChangeText={setScoreRun}
            placeholder="Run command / model / commit (optional)" placeholderTextColor={colors.foregroundMuted}
            style={{ padding: 7, borderRadius: 6, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface0, color: colors.foreground, fontSize: 12.5 } as object} />}
          {scoreError && <Text testID="router-quest-score-error" style={{ fontSize: 12, color: colors.statusDanger }}>{scoreError}</Text>}
          <View style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
            <Pressable testID="router-quest-score-submit" accessibilityRole="button" disabled={savingScore} onPress={() => { void submitScore(); }}
              style={{ paddingHorizontal: 10, paddingVertical: 5, borderRadius: 6, backgroundColor: colors.accent, opacity: savingScore ? 0.6 : 1 }}>
              <Text style={{ fontSize: 12.5, fontWeight: "600", color: colors.accentForeground }}>{savingScore ? "Posting…" : scoreMode === "result" ? "Log score" : "Log failed attempt"}</Text>
            </Pressable>
            {store.handoffAvailable && <Pressable accessibilityRole="button" onPress={() => { setPanel(null); store.handOffQuest(logAttemptHandoff(groupId, quest)); }}>
              <Text style={{ fontSize: 12.5, color: colors.accent }}>Via agent</Text>
            </Pressable>}
            <Pressable accessibilityRole="button" onPress={() => setPanel(null)}>
              <Text style={{ fontSize: 12.5, color: colors.foregroundMuted }}>Cancel</Text>
            </Pressable>
          </View>
        </View>}

        {panel === "ask-group" && <View testID="router-quest-ask-group-form" style={{ marginTop: 6, paddingTop: 8, borderTopWidth: 1, borderColor: colors.border, gap: 7 }}>
          <HostTextInput testID="router-quest-ask-group-input" value={groupDraft} onChangeText={setGroupDraft} multiline
            placeholder={`Ask #${groupId} to reproduce this candidate…`} placeholderTextColor={colors.foregroundMuted}
            style={{ minHeight: 72, padding: 8, borderRadius: 6, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface0, color: colors.foreground, fontSize: 13, lineHeight: 18, textAlignVertical: "top" } as object} />
          <View style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
            <Pressable testID="router-quest-ask-group-send" accessibilityRole="button" disabled={!groupDraft.trim() || sendingGroup}
              onPress={() => { void sendAskGroup(); }}
              style={{ paddingHorizontal: 10, paddingVertical: 5, borderRadius: 6, backgroundColor: groupDraft.trim() ? colors.accent : colors.surface2, opacity: sendingGroup ? 0.6 : 1 }}>
              <Text style={{ fontSize: 12.5, fontWeight: "600", color: groupDraft.trim() ? colors.accentForeground : colors.foregroundMuted }}>
                {sendingGroup ? "Sending…" : `Send to #${groupId}`}
              </Text>
            </Pressable>
            <Pressable accessibilityRole="button" onPress={() => setPanel(null)}>
              <Text style={{ fontSize: 12.5, color: colors.foregroundMuted }}>Cancel</Text>
            </Pressable>
          </View>
        </View>}
      </View>

      {/* Active Benchmark (flat section with hairline divider) */}
      {b && <View testID="router-quest-benchmark" style={{ paddingHorizontal: 14, paddingVertical: 12, borderTopWidth: 1, borderColor: colors.border, gap: 6 }}>
        <View style={{ flexDirection: "row", alignItems: "baseline", gap: 6, flexWrap: "wrap" }}>
          <Text style={{ fontSize: 14.5, fontWeight: "700", color: colors.foreground }}>
            {b.title}{quest.versions.length > 1 && !new RegExp(`\\bv${quest.versions.length}\\b`, "i").test(b.title) ? ` · v${quest.versions.length}` : ""}
          </Text>
          {b.selfChecked && <Text style={{ fontSize: 11.5, fontWeight: "600", color: colors.statusWarning }}>self-checked · 0 pts</Text>}
          {quest.aimReached && <Text style={{ fontSize: 11.5, fontWeight: "600", color: colors.statusSuccess }}>aim reached</Text>}
          {quest.aimChecksPending && <Text style={{ fontSize: 11.5, fontWeight: "600", color: colors.statusWarning }}>score met · checks pending</Text>}
          {!quest.aimReached && !quest.aimChecksPending && quest.selfAimReached && <Text style={{ fontSize: 11.5, fontWeight: "600", color: colors.accent }}>self-checked aim met</Text>}
        </View>
        <Text style={{ fontSize: 12.5, color: colors.foregroundMuted }}>{b.metric} · {b.better} is better</Text>

        <View style={{ flexDirection: "row", gap: 16, marginTop: 2, flexWrap: "wrap" }}>
          {b.baseline !== undefined && <View style={{ gap: 1 }}>
            <Text style={{ fontSize: 11, color: colors.foregroundMuted }}>Baseline</Text>
            <Text style={{ fontSize: 15, fontWeight: "600", color: colors.foreground }}>{formatScore(b.baseline)}</Text>
          </View>}
          <View style={{ gap: 1 }}>
            <Text style={{ fontSize: 11, color: colors.foregroundMuted }}>{b.best ? "Checked best" : b.selfBest ? "Self-checked" : "Best"}</Text>
            <Text style={{ fontSize: 15, fontWeight: "700", color: b.best ? (colors.statusSuccess || colors.accent) : b.selfBest ? colors.statusWarning : colors.foregroundMuted }}>
              {b.best ? `${formatScore(b.best.score)} (@${b.best.handle})` : b.selfBest ? `${formatScore(b.selfBest.score)} (@${b.selfBest.handle})` : "—"}
            </Text>
          </View>
          {quest.aim !== undefined && <View style={{ gap: 1 }}>
            <Text style={{ fontSize: 11, color: colors.foregroundMuted }}>Aim</Text>
            <Text style={{ fontSize: 15, fontWeight: "600", color: colors.foreground }}>{formatScore(quest.aim)}</Text>
          </View>}
        </View>

        {b.metrics?.length
          ? <>
            <FrontierSection metrics={b.metrics} frontier={b.frontier} selfFrontier={b.selfFrontier} onOpenNote={openNote} colors={colors} />
            {b.metrics.filter(m => m.role === "objective").length === 2
              ? <ParetoChart quest={quest} objectives={b.metrics.filter(m => m.role === "objective")} colors={colors} />
              : <BenchmarkChart quest={quest} colors={colors} />}
          </>
          : <BenchmarkChart quest={quest} colors={colors} />}

        {(b.waiting > 0 || b.disputed > 0) && <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>
          {b.waiting > 0 ? `${b.waiting} result${b.waiting === 1 ? "" : "s"} waiting for a peer check` : ""}
          {b.waiting > 0 && b.disputed > 0 ? " · " : ""}
          {b.disputed > 0 ? `${b.disputed} disputed` : ""}
        </Text>}

        {b.howToScore && <Pressable onPress={() => setShowScoring(v => !v)} style={{ alignSelf: "flex-start", marginTop: 2 }}>
          <Text style={{ fontSize: 12.5, fontWeight: "500", color: colors.accent }}>
            {showScoring ? "Hide how to score ▴" : "How to score ▾"}
          </Text>
        </Pressable>}
        {showScoring && b.howToScore && <View style={{ padding: 8, borderRadius: 6, backgroundColor: colors.surface1, gap: 4 }}>
          <Text style={{ fontSize: 13, lineHeight: 18, color: colors.foreground }}>{b.howToScore}</Text>
          {b.testSetSha256 && <Text style={{ fontSize: 11.5, color: colors.foregroundMuted }}>Test set SHA-256: {b.testSetSha256.slice(0, 16)}…</Text>}
          {quest.versions.length > 1 && <Text style={{ fontSize: 11.5, color: colors.foregroundMuted }}>
            Earlier versions: {quest.versions.slice(1).map(v => v.scenario).join(", ")}
          </Text>}
        </View>}
      </View>}

      {/* Must not get worse (Guards) */}
      {quest.guards.length > 0 && <View testID="router-quest-guards" style={{ paddingHorizontal: 14, paddingVertical: 12, borderTopWidth: 1, borderColor: colors.border, gap: 6 }}>
        <Text style={{ fontSize: 11.5, fontWeight: "600", letterSpacing: 0.6, color: colors.foregroundMuted, textTransform: "uppercase" }}>Must not get worse</Text>
        {quest.guards.map(g => <View key={g.scenario} style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <Text style={{ fontSize: 13, color: g.best !== undefined ? colors.statusSuccess : g.selfBest !== undefined ? colors.statusWarning : colors.foregroundMuted }}>
            {g.best !== undefined ? "✓" : g.selfBest !== undefined ? "◔" : "○"}
          </Text>
          <Text numberOfLines={1} style={{ flex: 1, fontSize: 13.5, color: colors.foreground }}>{g.title ?? g.scenario}</Text>
          <Text style={{ fontSize: 13, fontWeight: "600", color: g.best !== undefined ? colors.foreground : g.selfBest !== undefined ? colors.statusWarning : colors.foregroundMuted }}>
            {g.best !== undefined ? formatScore(g.best) : g.selfBest !== undefined ? `${formatScore(g.selfBest)} (self)` : g.defined ? "no score yet" : "not defined"}
          </Text>
        </View>)}
      </View>}

      {/* Candidates */}
      {(quest.stage === "searching" || quest.candidates.length > 0) && <View testID="router-quest-candidates" style={{ paddingHorizontal: 14, paddingVertical: 12, borderTopWidth: 1, borderColor: colors.border, gap: 8 }}>
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
          <Pressable onPress={() => setShowCandidates(v => !v)} style={{ flexDirection: "row", alignItems: "center", gap: 6, flex: 1 }}>
            <Text style={{ fontSize: 11.5, fontWeight: "600", letterSpacing: 0.6, color: colors.foregroundMuted, textTransform: "uppercase" }}>
              Candidate benchmarks{quest.candidates.length > 0 ? `  ${quest.candidates.length}` : ""}
            </Text>
            {quest.stage !== "searching" && <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>{candidatesOpen ? "▾" : "▸"}</Text>}
          </Pressable>
          {quest.stage === "searching" && store.handoffAvailable && <Pressable testID="router-quest-candidates-propose-btn" accessibilityRole="button"
            onPress={() => store.handOffQuest(proposeBenchmarkHandoff(groupId, quest))}>
            <Text style={{ fontSize: 12, fontWeight: "500", color: colors.accent }}>
              {quest.candidates.length > 0 ? "+ Propose another" : "+ Propose"}
            </Text>
          </Pressable>}
        </View>
        {candidatesOpen && (quest.candidates.length === 0
          ? <Text style={{ fontSize: 13, color: colors.foregroundMuted }}>No candidates proposed yet.</Text>
          : quest.candidates.map((c, idx) => <CandidateRow key={c.id} groupId={groupId} quest={quest} candidate={c} first={idx === 0}
            isAdmin={isAdmin} viewerHandle={viewerHandle} canSoloAdopt={canSoloAdopt || store.handoffAvailable}
            adopting={adoptingId === c.id} onAdopt={handleAdopt} onOpenNote={openNote} store={store} colors={colors} />))}
      </View>}

      {/* Attempts & Failed Attempts */}
      {(b || quest.attempts.length > 0) && <View testID="router-quest-attempts" style={{ paddingHorizontal: 14, paddingVertical: 12, borderTopWidth: 1, borderColor: colors.border, gap: 4 }}>
        <Text style={{ fontSize: 11.5, fontWeight: "600", letterSpacing: 0.6, color: colors.foregroundMuted, textTransform: "uppercase", marginBottom: 2 }}>
          Attempts{quest.attempts.length > 0 ? `  ${quest.attempts.length}` : ""}
        </Text>
        {quest.attempts.length === 0
          ? <Text style={{ fontSize: 13, color: colors.foregroundMuted }}>No attempts logged yet.</Text>
          : quest.attempts.slice(0, 12).map((a, idx) => <AttemptRow key={a.id} attempt={a} metrics={b?.metrics} first={idx === 0} now={now} onOpenNote={openNote} colors={colors} />)}
      </View>}

      {/* Data contributions (only shown when linked trace requests exist) */}
      {!!quest.dataRequests?.length && <View testID="router-quest-data" style={{ paddingHorizontal: 14, paddingVertical: 12, borderTopWidth: 1, borderColor: colors.border, gap: 8 }}>
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
          <Text style={{ fontSize: 11.5, fontWeight: "600", letterSpacing: 0.6, color: colors.foregroundMuted, textTransform: "uppercase" }}>
            Data contributions  {quest.dataRequests.length}
          </Text>
          {store.handoffAvailable && <Pressable testID="router-quest-data-btn" accessibilityRole="button"
            onPress={() => store.handOffQuest(dataRequestHandoff(groupId, quest))}>
            <Text style={{ fontSize: 12, fontWeight: "500", color: colors.accent }}>Request</Text>
          </Pressable>}
        </View>
        {quest.dataRequests.map(dr => <View key={dr.requestId} testID="router-quest-data-item" style={{ gap: 3 }}>
          <Text numberOfLines={1} style={{ fontSize: 12, color: colors.foregroundMuted }}>
            <Text style={{ fontWeight: "600", color: dr.direction === "incoming" ? colors.accent : colors.foregroundMuted }}>
              {dr.direction === "incoming" ? "needs your review" : "sent"} · {dr.state}
            </Text>
            {dr.direction === "incoming" ? ` · from ${dr.requester}` : ` · to ${dr.owner}`}
          </Text>
          <Text numberOfLines={2} style={{ fontSize: 13.5, color: colors.foreground }}>{dr.objective || dr.purpose}</Text>
          {dr.direction === "incoming" && store.handoffAvailable && <Pressable accessibilityRole="button"
            onPress={() => store.handOffQuest(dataRequestHandoff(groupId, quest, dr))}
            style={{ alignSelf: "flex-start" }}>
            <Text style={{ fontSize: 12.5, fontWeight: "500", color: colors.accent }}>Review with agent ›</Text>
          </Pressable>}
        </View>)}
      </View>}

      {/* Local Paseo agents on this quest (running + recent) */}
      {hasAgents && <View testID="router-quest-working" style={{ paddingHorizontal: 14, paddingVertical: 12, borderTopWidth: 1, borderColor: colors.border, gap: 4 }}>
        <Text style={{ fontSize: 11.5, fontWeight: "600", letterSpacing: 0.6, color: colors.foregroundMuted, textTransform: "uppercase", marginBottom: 2 }}>Agents on this quest</Text>
        {(quest.workingNow ?? []).map(a => <Pressable key={a.agentId} testID={`router-quest-agent-${a.agentId}`} accessibilityRole="button"
          onPress={() => openChat?.(a.agentId)}
          style={(s) => ({ flexDirection: "row", alignItems: "center", gap: 8, paddingVertical: 5, paddingHorizontal: 6, marginHorizontal: -6, borderRadius: 6, backgroundColor: (s as { hovered?: boolean }).hovered ? colors.surface1 : "transparent" })}>
          <PersonAvatar handle={a.title} size={22} colors={colors} />
          <View style={{ flex: 1, minWidth: 0 }}>
            <Text numberOfLines={1} style={{ fontSize: 13.5, fontWeight: "600", color: colors.foreground }}>{a.title}</Text>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
              <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: colors.statusSuccess }} />
              <Text style={{ fontSize: 11.5, color: colors.foregroundMuted }}>running</Text>
            </View>
          </View>
          {openChat && <Text style={{ fontSize: 13, color: colors.foregroundMuted }}>›</Text>}
        </Pressable>)}
        {(quest.recentAgents ?? []).map(a => <Pressable key={a.agentId} testID={`router-quest-agent-${a.agentId}`} accessibilityRole="button"
          onPress={() => openChat?.(a.agentId)}
          style={(s) => ({ flexDirection: "row", alignItems: "center", gap: 8, paddingVertical: 5, paddingHorizontal: 6, marginHorizontal: -6, borderRadius: 6, backgroundColor: (s as { hovered?: boolean }).hovered ? colors.surface1 : "transparent" })}>
          <PersonAvatar handle={a.title} size={22} colors={colors} />
          <View style={{ flex: 1, minWidth: 0 }}>
            <Text numberOfLines={1} style={{ fontSize: 13.5, fontWeight: "500", color: colors.foreground }}>{a.title}</Text>
            <Text style={{ fontSize: 11.5, color: colors.foregroundMuted }}>recent{a.updatedAt ? ` · ${shortWhen(a.updatedAt, now)}` : ""}</Text>
          </View>
          {openChat && <Text style={{ fontSize: 13, color: colors.foregroundMuted }}>›</Text>}
        </Pressable>)}
      </View>}

      {/* Prior art, findings, directions & questions */}
      <View testID="router-quest-marks" style={{ paddingHorizontal: 14, paddingVertical: 12, borderTopWidth: 1, borderColor: colors.border, gap: 4 }}>
        <Pressable onPress={() => setShowPriorArt(v => !v)} style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", marginBottom: 2 }}>
          <Text style={{ fontSize: 11.5, fontWeight: "600", letterSpacing: 0.6, color: colors.foregroundMuted, textTransform: "uppercase" }}>
            Prior art & findings{knowledge.length > 0 ? `  ${knowledge.length}` : ""}
          </Text>
          <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>{showPriorArt ? "▾" : "▸"}</Text>
        </Pressable>
        {showPriorArt && (knowledge.length === 0
          ? <Text style={{ fontSize: 13, color: colors.foregroundMuted }}>No findings or prior art yet.</Text>
          : knowledge.slice(0, 15).map((m, idx) => <Pressable key={m.id} testID={`router-quest-mark-${m.id}`} accessibilityRole="button"
            onPress={() => openNote(m.id)}
            style={(s) => ({
              paddingVertical: 7, paddingHorizontal: 6, marginHorizontal: -6, borderRadius: 6,
              ...(idx > 0 ? { borderTopWidth: 1, borderColor: colors.border } : {}),
              gap: 2, backgroundColor: (s as { hovered?: boolean }).hovered ? colors.surface1 : "transparent",
            })}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
              <Text style={{ flex: 1, fontSize: 12, color: colors.foregroundMuted }}>
                <Text style={{ fontWeight: "600", color: colors.foreground }}>{m.mark.replace("-", " ")}</Text>
                {` · @${m.handle} · ${shortWhen(m.at, now)}`}
              </Text>
              <Text style={{ fontSize: 13, color: colors.foregroundMuted }}>›</Text>
            </View>
            <Text numberOfLines={2} style={{ fontSize: 13.5, lineHeight: 19, color: colors.foreground }}>{m.text}</Text>
          </Pressable>))}
      </View>

      {/* Contributors (quiet single-line footer) */}
      {quest.people.length > 0 && <View style={{ paddingHorizontal: 14, paddingTop: 10, borderTopWidth: 1, borderColor: colors.border }}>
        <Text style={{ fontSize: 12, lineHeight: 18, color: colors.foregroundMuted }}>
          Contributors: {quest.people.slice(0, 8).map(p => `@${p.handle}${p.points > 0 ? ` (${p.points} pts)` : ""}`).join(" · ")}
        </Text>
      </View>}
    </ScrollView>

    {/* Bottom Update Composer (quiet text tabs + input matching conversation composer) */}
    <View testID="router-quest-composer" style={{ borderTopWidth: 1, borderColor: colors.border, paddingHorizontal: 10, paddingTop: 7, paddingBottom: 10, gap: 6, backgroundColor: colors.surface0 }}>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 12, paddingHorizontal: 2 }}>
        {MARK_KINDS.map(k => {
          const active = markKind === k.id;
          return <Pressable key={k.id} testID={`router-quest-kind-${k.id}`} accessibilityRole="button" onPress={() => setMarkKind(k.id)}
            style={{ paddingVertical: 2 }}>
            <Text style={{ fontSize: 12, fontWeight: active ? "700" : "400", color: active ? colors.accent : colors.foregroundMuted }}>{k.label}</Text>
          </Pressable>;
        })}
      </ScrollView>
      <View style={{ flexDirection: "row", alignItems: "flex-end", gap: 6 }}>
        <HostTextInput testID="router-quest-input" value={draft} onChangeText={setDraft}
          placeholder={`Post a ${markKind.replace("-", " ")}…`}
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
  groupId, quest, candidate, first, isAdmin, viewerHandle, canSoloAdopt, adopting, onAdopt, onOpenNote, store, colors,
}: {
  groupId: string; quest: QuestView; candidate: QuestCandidate; first: boolean; isAdmin: boolean; viewerHandle?: string;
  canSoloAdopt: boolean; adopting: boolean; onAdopt(c: QuestCandidate, solo: boolean): void; onOpenNote(id: string): void; store: Store; colors: Colors;
}) {
  const [showScoring, setShowScoring] = useState(false);
  const f = candidate.fields;
  const currentVersion = quest.versions.find(v => v.current) ?? quest.versions[0];
  const isAdoptedSelfChecked = candidate.status === "adopted" && !!quest.benchmark?.selfChecked && currentVersion?.candidate === candidate.id;
  const chipColor = isAdoptedSelfChecked ? colors.statusWarning
    : candidate.status === "adopted" ? colors.statusSuccess
    : candidate.status === "reproduced" ? colors.accent
    : candidate.status === "not-reproduced" ? colors.statusDanger : colors.statusWarning;
  const chipLabel = isAdoptedSelfChecked ? "adopted solo · needs check"
    : candidate.status === "waiting" ? "needs reproduction"
    : candidate.status === "not-reproduced" ? "did not hold" : candidate.status;
  const isOwnCandidate = !!viewerHandle && viewerHandle.toLowerCase() === candidate.handle.toLowerCase();
  const canReproduce = store.handoffAvailable && (candidate.status !== "adopted" || isAdoptedSelfChecked) && !isOwnCandidate;
  const needsAgreement = candidateNeedsAgreement(f);
  const canAdoptPeer = isAdmin && candidate.status === "reproduced" && !needsAgreement;
  const canAdoptSolo = isAdmin && canSoloAdopt && candidate.status === "waiting" && !needsAgreement;
  const objectives = f.metrics?.filter(m => m.role === "objective") ?? [];
  const guards = f.metrics?.filter(m => m.role === "guard") ?? [];

  return <View testID={`router-quest-candidate-${candidate.id}`} style={{ ...(first ? {} : { paddingTop: 12, borderTopWidth: 1, borderColor: colors.border }), gap: 6 }}>
    <Pressable testID={`router-quest-candidate-open-${candidate.id}`} accessibilityRole="button" onPress={() => onOpenNote(candidate.id)}
      style={(s) => ({ gap: 3, borderRadius: 6, paddingVertical: 3, paddingHorizontal: 6, marginHorizontal: -6, backgroundColor: (s as { hovered?: boolean }).hovered ? colors.surface1 : "transparent" })}>
      <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 6 }}>
        <Text style={{ fontSize: 14, fontWeight: "600", color: colors.foreground, flex: 1, flexShrink: 1 }}>{f.title}</Text>
        <Text style={{ fontSize: 13, color: colors.foregroundMuted }}>›</Text>
      </View>
      <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>
        <Text style={{ fontWeight: "600", color: chipColor }}>{chipLabel}</Text>
        {` · @${candidate.handle} · ${f.scenario}`}
      </Text>
    </Pressable>

    {/* What it measures (always shows metric label/units, or full Pareto objectives + guards) */}
    {f.metrics && f.metrics.length > 0
      ? <View style={{ paddingHorizontal: 9, paddingVertical: 7, borderRadius: 7, backgroundColor: colors.surface1, gap: 5 }}>
        {objectives.length > 0 && <View style={{ gap: 2 }}>
          <Text style={{ fontSize: 10.5, fontWeight: "600", letterSpacing: 0.4, color: colors.foregroundMuted, textTransform: "uppercase" }}>
            {objectives.length > 1 ? "Pareto objectives" : "Objective"}
          </Text>
          {objectives.map(m => <Text key={m.name} style={{ fontSize: 12.5, lineHeight: 17, color: colors.foreground }}>
            <Text style={{ fontWeight: "600" }}>{m.label}</Text>
            {`: baseline ${formatScore(m.baseline)}`}
            {m.aim !== undefined ? ` · aim ${m.better === "lower" ? "≤" : "≥"} ${formatScore(m.aim)}` : ""}
            <Text style={{ color: colors.foregroundMuted }}>{` (${m.better} is better)`}</Text>
          </Text>)}
        </View>}
        {guards.length > 0 && <View style={{ gap: 2, ...(objectives.length > 0 ? { paddingTop: 4, borderTopWidth: 1, borderColor: colors.border } : {}) }}>
          <Text style={{ fontSize: 10.5, fontWeight: "600", letterSpacing: 0.4, color: colors.foregroundMuted, textTransform: "uppercase" }}>
            Guards (every run must pass)
          </Text>
          {guards.map(m => <Text key={m.name} style={{ fontSize: 12.5, lineHeight: 17, color: colors.foreground }}>
            <Text style={{ fontWeight: "600" }}>{m.label}</Text>
            {` ${m.better === "lower" ? "≤" : "≥"} ${formatScore(m.bar ?? m.baseline)}`}
            <Text style={{ color: colors.foregroundMuted }}>{` (baseline ${formatScore(m.baseline)})`}</Text>
          </Text>)}
        </View>}
      </View>
      : <View style={{ paddingHorizontal: 9, paddingVertical: 6, borderRadius: 7, backgroundColor: colors.surface1, gap: 2 }}>
        <Text style={{ fontSize: 12.5, lineHeight: 17, color: colors.foreground }}>
          <Text style={{ fontWeight: "600" }}>{f.metric}</Text>
          {` · baseline ${formatScore(f.baseline)}${f.noise !== undefined ? ` ± ${formatScore(f.noise)}` : ""} (${f.better} is better)`}
        </Text>
      </View>}

    {/* Plain-English rationale, cost, and caveats */}
    {f.why
      ? <Text style={{ fontSize: 13, lineHeight: 18, color: colors.foreground }}>{f.why}</Text>
      : <Text numberOfLines={2} style={{ fontSize: 13, lineHeight: 18, color: colors.foreground }}>{f.howToScore}</Text>}
    {f.cost && <Text style={{ fontSize: 12, lineHeight: 16, color: colors.foregroundMuted }}>
      <Text style={{ fontWeight: "600" }}>Cost: </Text>{f.cost}
    </Text>}
    {f.couldMislead && <Text style={{ fontSize: 12, lineHeight: 16, color: colors.foregroundMuted }}>
      <Text style={{ fontWeight: "600" }}>Watch out: </Text>{f.couldMislead}
    </Text>}

    {needsAgreement && <Text style={{ fontSize: 12, color: colors.statusWarning }}>
      Needs human-agreement check before adoption
    </Text>}
    {candidate.reproductions.length > 0 && <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>
      Checks: {candidate.reproductions.map(r => `@${r.handle} got ${formatScore(r.score)} (${r.confirms ? "holds" : "did not hold"})`).join(", ")}
    </Text>}

    {showScoring && f.howToScore && <View testID={`router-quest-candidate-scoring-${candidate.id}`} style={{ padding: 8, borderRadius: 6, backgroundColor: colors.surface1, gap: 4 }}>
      <Text style={{ fontSize: 12.5, lineHeight: 18, color: colors.foreground }}>{f.howToScore}</Text>
      {f.testSetSha256 && <Text style={{ fontSize: 11.5, color: colors.foregroundMuted }}>Test set SHA-256: {f.testSetSha256.slice(0, 16)}…</Text>}
    </View>}

    <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 14, marginTop: 1 }}>
      {canAdoptPeer && <Pressable testID={`router-quest-adopt-${candidate.id}`} accessibilityRole="button" disabled={adopting}
        onPress={() => onAdopt(candidate, false)}>
        <Text style={{ fontSize: 12.5, fontWeight: "600", color: colors.accent }}>{adopting ? "Adopting…" : "Adopt benchmark"}</Text>
      </Pressable>}
      {canAdoptSolo && <Pressable testID={`router-quest-adopt-solo-${candidate.id}`} accessibilityRole="button" disabled={adopting}
        onPress={() => onAdopt(candidate, true)}>
        <Text style={{ fontSize: 12.5, fontWeight: "600", color: colors.statusWarning }}>{adopting ? "Adopting…" : "Adopt solo"}</Text>
      </Pressable>}
      {canReproduce && <Pressable testID={`router-quest-reproduce-${candidate.id}`} accessibilityRole="button"
        onPress={() => store.handOffQuest(reproduceCandidateHandoff(groupId, quest, candidate))}>
        <Text style={{ fontSize: 12.5, fontWeight: "500", color: colors.accent }}>
          {isAdoptedSelfChecked ? "Reproduce baseline" : "Reproduce"}
        </Text>
      </Pressable>}
      {f.howToScore && <Pressable testID={`router-quest-candidate-scoring-toggle-${candidate.id}`} accessibilityRole="button"
        onPress={() => setShowScoring(v => !v)}>
        <Text style={{ fontSize: 12.5, fontWeight: "500", color: colors.accent }}>
          {showScoring ? "Hide how to score ▴" : "How to score ▾"}
        </Text>
      </Pressable>}
      <Pressable accessibilityRole="button" onPress={() => onOpenNote(candidate.id)}>
        <Text style={{ fontSize: 12.5, color: colors.foregroundMuted }}>Full note ›</Text>
      </Pressable>
    </View>
  </View>;
}

function AttemptRow({ attempt, metrics, first, now, onOpenNote, colors }: { attempt: QuestAttempt; metrics?: QuestMetricSpec[]; first: boolean; now: number; onOpenNote(id: string): void; colors: Colors }) {
  const isFail = attempt.kind === "failed-attempt";
  const guardFailed = !isFail && attempt.guardsPassed === false;
  const badge = isFail ? { label: "failed", color: colors.statusDanger }
    : attempt.status === "disputed" ? { label: "disputed", color: colors.statusDanger }
    : guardFailed ? { label: `guard failed (${attempt.failedGuards?.join(", ") || "bar"})`, color: colors.statusDanger }
    : attempt.status === "checked"
      ? { label: attempt.onFrontier ? "frontier" : attempt.movedBest ? "kept" : "checked", color: colors.statusSuccess }
    : { label: "waiting check", color: colors.statusWarning };
  const scoreDisplay = !isFail
    ? (attempt.scores && metrics?.length ? formatScoresLine(metrics, attempt.scores, attempt.score) : attempt.score !== undefined ? formatScore(attempt.score) : "")
    : "";

  return <Pressable testID={`router-quest-attempt-${attempt.id}`} accessibilityRole="button" onPress={() => onOpenNote(attempt.id)}
    style={(s) => ({
      flexDirection: "row", alignItems: "flex-start", gap: 8, paddingVertical: 7, paddingHorizontal: 6, marginHorizontal: -6, borderRadius: 6,
      ...(first ? {} : { borderTopWidth: 1, borderColor: colors.border }),
      backgroundColor: (s as { hovered?: boolean }).hovered ? colors.surface1 : "transparent",
    })}>
    <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
      <Text numberOfLines={2} style={{ fontSize: 13.5, lineHeight: 19, color: colors.foreground }}>
        {scoreDisplay ? <Text style={{ fontWeight: "700" }}>{scoreDisplay} · </Text> : null}
        {attempt.text}
      </Text>
      <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>
        <Text style={{ fontWeight: "600", color: badge.color }}>{badge.label}</Text>
        {` · @${attempt.handle} · ${shortWhen(attempt.at, now)}`}
      </Text>
    </View>
    <Text style={{ fontSize: 13, color: colors.foregroundMuted, paddingTop: 2 }}>›</Text>
  </Pressable>;
}

// ── New Quest View ───────────────────────────────────────────────────────────

export function NewQuestView({ initialGroupId, state, store, colors }: { initialGroupId?: string; state: State; store: Store; colors: Colors }) {
  const payload = state.data?.quests;
  const allGroups = payload?.groups ?? [];
  const adminGroups = allGroups.filter(g => g.viewerIsAdmin !== false);
  const groups = adminGroups.length ? adminGroups : allGroups;
  const defaultGroup = initialGroupId && groups.some(g => g.groupId === initialGroupId) ? initialGroupId : groups[0]?.groupId ?? "";
  const [groupId, setGroupId] = useState(defaultGroup);
  const [title, setTitle] = useState("");
  const [goal, setGoal] = useState("");
  const [priorArt, setPriorArt] = useState("");
  const [aim, setAim] = useState("");
  const [budget, setBudget] = useState("");
  const [guards, setGuards] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const canDirectWrite = payload?.capabilities.questWrites === true;
  const slug = slugifyQuest(title);

  const parseFields = (): { err: string } | { aimNum: number | undefined; guardList: string[] } => {
    if (!groupId) return { err: "Choose a quest-enabled private group." };
    if (slug.length < 3) return { err: "Quest name needs at least 3 letters or numbers." };
    if (!goal.trim()) return { err: "Describe the quest's goal in plain words." };
    const aimNum = aim.trim() ? Number(aim.trim()) : undefined;
    if (aim.trim() && !Number.isFinite(aimNum)) return { err: "Aim must be a number (or leave it blank)." };
    const guardList = guards.split(",").map(s => slugifyQuest(s)).filter(s => s.length >= 3);
    return { aimNum, guardList };
  };

  const create = async () => {
    setError(null);
    const parsed = parseFields();
    if ("err" in parsed) { setError(parsed.err); return; }
    const priorArtText = priorArt.trim();

    if (canDirectWrite) {
      if (priorArtText.length < 10) {
        setError("Summarize what prior art you checked (at least 10 characters), or let your agent search prior art first.");
        return;
      }
      setBusy(true);
      const benchmark: Record<string, unknown> = {
        kind: "quest", quest: slug, goal: goal.trim(), prior_art: priorArtText,
        ...(parsed.aimNum !== undefined ? { aim: parsed.aimNum } : {}),
        ...(budget.trim() ? { budget: budget.trim() } : {}),
        ...(parsed.guardList.length ? { guards: parsed.guardList } : {}),
      };
      const res = await store.postQuestNote(groupId, `Starting quest "${slug}": ${goal.trim()}`, benchmark);
      setBusy(false);
      if (!res.ok) { setError(res.message); return; }
      store.go({ view: "quest", groupId, name: slug });
    } else if (store.handoffAvailable) {
      store.handOffQuest(createQuestHandoff(groupId, {
        name: slug, goal: goal.trim(), priorArt: priorArtText || undefined, aim: parsed.aimNum, budget: budget.trim() || undefined, guards: parsed.guardList,
      }));
      store.back();
    } else {
      setError("Direct quest creation unlocks once the server update deploys.");
    }
  };

  const createViaAgent = () => {
    setError(null);
    const parsed = parseFields();
    if ("err" in parsed) { setError(parsed.err); return; }
    store.handOffQuest(createQuestHandoff(groupId, {
      name: slug, goal: goal.trim(), priorArt: priorArt.trim() || undefined, aim: parsed.aimNum, budget: budget.trim() || undefined, guards: parsed.guardList,
    }));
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
      <View style={{ gap: 4 }}>
        <Text style={{ fontSize: 12.5, fontWeight: "600", color: colors.foreground }}>Prior art checked (required)</Text>
        <HostTextInput testID="router-new-quest-prior-art" value={priorArt} onChangeText={setPriorArt} multiline
          placeholder="e.g. Checked Router and literature; no existing benchmark measures this directly." placeholderTextColor={colors.foregroundMuted}
          style={{ minHeight: 56, padding: 9, borderRadius: 8, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1, color: colors.foreground, fontSize: 13.5, textAlignVertical: "top" } as object} />
        <Text style={{ fontSize: 11.5, color: colors.foregroundMuted }}>Router requires at least 10 characters summarizing what you searched before opening a new quest.</Text>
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
      {canDirectWrite && store.handoffAvailable && <Pressable testID="router-new-quest-agent" accessibilityRole="button" disabled={busy} onPress={createViaAgent}
        style={(s) => ({ paddingVertical: 8, borderRadius: 9, alignItems: "center", borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1, opacity: s.pressed ? 0.85 : 1 })}>
        <Text style={{ fontSize: 13, fontWeight: "600", color: colors.accent }}>Research prior art & start with agent</Text>
      </Pressable>}
    </ScrollView>
  </View>;
}

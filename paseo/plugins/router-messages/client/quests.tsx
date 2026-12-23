import { createElement, useEffect, useMemo, useState, type ReactNode } from "react";
import { Platform, Pressable, ScrollView, Text, TextInput as NativeTextInput, View } from "react-native";
import * as hostUi from "@getpaseo/plugin/client/ui";
import type {
  QuestAttempt, QuestCandidate, QuestDataRequest, QuestFrontierPoint, QuestGroup, QuestMarkKind, QuestMetricSpec, QuestShareInvite, QuestShareSummary, QuestStage, QuestView, QuestsPayload,
} from "../shared/contracts.js";
import { alpha, initials, shortWhen, tint, type Colors } from "./format.js";
import { ActivityHeaderPill } from "./activity.js";
import {
  adoptCandidateHandoff, benchmarkMetricTimeline, benchmarkSeries, candidateNeedsAgreement, createQuestHandoff, dataRequestHandoff,
  formatMetricValue, formatScore, formatScoresLine, formatSignedDelta, guardStatusRows, logAttemptHandoff, metricShortLabel,
  objectiveProgressRows, postMarkHandoff, proposeBenchmarkHandoff, questNextStep, questProgressSummaryLine, questTitle,
  reproduceCandidateHandoff, reproduceGroupMessage, serializeMetricSpecs, slugifyQuest, startQuestHandoff, summarizeQuestLearnings,
  updateQuestHandoff, type GuardStatusRow, type ObjectiveProgressRow, type QuestLearningItem,
} from "./quest-handoff.js";
import { newElsewhere, type QuestNotice, type State, type Store } from "./store.js";

const HostIcon = (hostUi as { Icon?: (props: { name: string; size?: number; color?: string }) => ReactNode }).Icon;
const HostTextInput = (hostUi as unknown as { TextInput?: typeof NativeTextInput }).TextInput ?? NativeTextInput;
const mono = Platform.OS === "ios" ? "Menlo" : Platform.OS === "android" ? "monospace" : "ui-monospace, SFMono-Regular, Consolas, monospace";

function Eyebrow({ children, colors, color }: { children: ReactNode; colors: Colors; color?: string }) {
  return <Text style={{ fontSize: 12, fontWeight: "600", letterSpacing: 0.6, lineHeight: 16, color: color ?? colors.foregroundMuted, textTransform: "uppercase" }}>
    {children}
  </Text>;
}

function ActionButton({
  label, onPress, colors, primary = false, outlined = false, disabled = false, testID,
}: {
  label: string; onPress(): void; colors: Colors; primary?: boolean; outlined?: boolean; disabled?: boolean; testID?: string;
}) {
  return <Pressable testID={testID} accessibilityRole="button" accessibilityLabel={label} disabled={disabled} onPress={onPress}
    style={(s) => ({
      paddingVertical: 8, paddingHorizontal: primary ? 16 : 13, borderRadius: 7, minHeight: 36,
      alignItems: "center", justifyContent: "center",
      borderWidth: outlined && !primary ? 1 : 0, borderColor: colors.border,
      backgroundColor: primary ? colors.foreground : ((s as { hovered?: boolean }).hovered || s.pressed) ? colors.surface2 : "transparent",
      opacity: disabled ? 0.4 : s.pressed ? 0.8 : 1,
    })}>
    <Text style={{ color: primary ? colors.surface0 : outlined ? colors.foreground : colors.foregroundMuted, fontSize: 13.5, fontWeight: "600" }}>{label}</Text>
  </Pressable>;
}

/** Clear, responsive table for objectives (Baseline | Current | Goal) and per-attempt guards (Baseline | Latest | Limit). */
function MetricsTable({
  metrics, fallback, objectiveRows, guardRows, colors, guardsTestID,
}: {
  metrics?: QuestMetricSpec[];
  fallback?: { label: string; baseline: number; better: "lower" | "higher"; noise?: number };
  objectiveRows?: ObjectiveProgressRow[];
  guardRows?: GuardStatusRow[];
  colors: Colors;
  guardsTestID?: string;
}) {
  const [tableWidth, setTableWidth] = useState(520);
  const narrow = tableWidth < 430;

  const hasProgress = !!objectiveRows?.length;
  const objectives = metrics?.filter(m => m.role === "objective") ?? [];
  const guards = metrics?.filter(m => m.role === "guard") ?? [];
  const onBoxLayout = (e: { nativeEvent: { layout: { width: number } } }) => {
    const w = Math.round(e.nativeEvent.layout.width);
    if (w > 0 && Math.abs(w - tableWidth) > 8) setTableWidth(w);
  };

  if (!hasProgress && !metrics?.length && fallback) {
    return <View onLayout={onBoxLayout} style={{ paddingHorizontal: 14, paddingVertical: 12, borderRadius: 8, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1, gap: 6 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
        <Text style={{ flex: 1, fontSize: 12, fontWeight: "600", color: colors.foregroundMuted, textTransform: "uppercase", letterSpacing: 0.5 }}>Metric</Text>
        <Text style={{ width: 110, textAlign: "right", fontSize: 12, fontWeight: "600", color: colors.foregroundMuted, textTransform: "uppercase", letterSpacing: 0.5 }}>Baseline</Text>
      </View>
      <View style={{ flexDirection: "row", alignItems: "baseline", gap: 12, paddingTop: 6, borderTopWidth: 1, borderColor: colors.border }}>
        <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
          <Text style={{ fontSize: 14.5, lineHeight: 20, fontWeight: "500", color: colors.foreground }}>{fallback.label}</Text>
          <Text style={{ fontSize: 12.5, color: colors.foregroundMuted }}>{fallback.better === "lower" ? "Lower is better" : "Higher is better"}</Text>
        </View>
        <Text style={{ width: 110, textAlign: "right", fontFamily: mono, fontSize: 15, fontWeight: "600", color: colors.foreground }}>
          {`${formatScore(fallback.baseline)}${fallback.noise !== undefined ? ` ± ${formatScore(fallback.noise)}` : ""}`}
        </Text>
      </View>
    </View>;
  }

  const showObjectives = hasProgress ? objectiveRows! : objectives.map(m => ({
    spec: m, baseline: m.baseline, current: undefined, verified: false, goal: m.aim, delta: undefined,
    improved: false, goalMet: false, progress: undefined, bestNoteId: undefined, bestHandle: undefined,
  }));
  const showGuards = guardRows?.length
    ? guardRows
    : guards.map(m => ({
      spec: m, baseline: m.baseline, limit: m.bar ?? m.baseline, current: undefined,
      verified: false, passing: undefined, passedRuns: 0, totalRuns: 0,
    }));

  const showCurrentCol = hasProgress;
  const colW = narrow ? 64 : 78;

  return <View onLayout={onBoxLayout} style={{ paddingHorizontal: 14, paddingVertical: 12, borderRadius: 8, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1, gap: 14 }}>
    {showObjectives.length > 0 && <View style={{ gap: 6 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
        <Text style={{ flex: 1, fontSize: 11.5, fontWeight: "600", color: colors.foregroundMuted, textTransform: "uppercase", letterSpacing: 0.5 }}>
          {showObjectives.length > 1 ? "Objectives (Pareto)" : "Objective"}
        </Text>
        {!narrow && <>
          <Text style={{ width: colW, textAlign: "right", fontSize: 11.5, fontWeight: "600", color: colors.foregroundMuted, textTransform: "uppercase", letterSpacing: 0.5 }}>Baseline</Text>
          {showCurrentCol && <Text style={{ width: colW + 12, textAlign: "right", fontSize: 11.5, fontWeight: "600", color: colors.foregroundMuted, textTransform: "uppercase", letterSpacing: 0.5 }}>Current</Text>}
          <Text style={{ width: colW, textAlign: "right", fontSize: 11.5, fontWeight: "600", color: colors.foregroundMuted, textTransform: "uppercase", letterSpacing: 0.5 }}>Goal</Text>
        </>}
      </View>
      {showObjectives.map(row => {
        const m = row.spec;
        const currColor = row.current === undefined
          ? colors.foregroundMuted
          : row.improved
            ? (row.verified ? (colors.statusSuccess || colors.accent) : colors.statusWarning)
            : colors.foreground;
        const barColor = row.verified
          ? (colors.statusSuccess || colors.accent)
          : colors.statusWarning;
        const goalText = row.goal !== undefined ? `${m.better === "lower" ? "≤" : "≥"} ${formatScore(row.goal)}` : "—";
        const deltaText = row.delta !== undefined && Math.abs(row.delta) > 1e-9 ? formatSignedDelta(row.delta) : null;

        if (narrow) {
          return <View key={m.name} style={{ paddingTop: 9, borderTopWidth: 1, borderColor: colors.border, gap: 5 }}>
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
              <Text style={{ flex: 1, minWidth: 0, fontSize: 14, lineHeight: 19, fontWeight: "500", color: colors.foreground }}>{m.label}</Text>
              {row.goalMet && <Text style={{ fontSize: 11, fontWeight: "600", color: barColor }}>✓ goal met</Text>}
            </View>
            <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "baseline", gap: 10 }}>
              {row.baseline !== undefined && <Text style={{ fontSize: 12.5, color: colors.foregroundMuted }}>
                Base <Text style={{ fontFamily: mono, color: colors.foreground }}>{formatScore(row.baseline)}</Text>
              </Text>}
              {showCurrentCol && <Text style={{ fontSize: 12.5, color: colors.foregroundMuted }}>
                Now <Text style={{ fontFamily: mono, fontWeight: "700", color: currColor }}>{row.current !== undefined ? formatScore(row.current) : "—"}</Text>
                {deltaText ? <Text style={{ fontFamily: mono, fontSize: 11.5, color: currColor }}>{` (${deltaText})`}</Text> : null}
              </Text>}
              {row.goal !== undefined && <Text style={{ fontSize: 12.5, color: colors.foregroundMuted }}>
                Goal <Text style={{ fontFamily: mono, color: colors.foreground }}>{goalText}</Text>
              </Text>}
            </View>
            {showCurrentCol && row.progress !== undefined && <View style={{ height: 3, borderRadius: 2, backgroundColor: colors.border, overflow: "hidden", marginTop: 1 }}>
              <View style={{ width: `${Math.round(row.progress * 100)}%` as `${number}%`, height: "100%", borderRadius: 2, backgroundColor: barColor }} />
            </View>}
          </View>;
        }

        return <View key={m.name} style={{ flexDirection: "row", alignItems: "center", gap: 10, paddingTop: 9, borderTopWidth: 1, borderColor: colors.border }}>
          <View style={{ flex: 1, minWidth: 0, gap: 4 }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
              <Text style={{ fontSize: 14, lineHeight: 19, fontWeight: "500", color: colors.foreground }}>{m.label}</Text>
              {row.goalMet && <Text style={{ fontSize: 11, fontWeight: "600", color: barColor }}>✓ goal met</Text>}
            </View>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>{m.better === "lower" ? "Lower is better" : "Higher is better"}</Text>
              {showCurrentCol && row.progress !== undefined && <View style={{ flex: 1, maxWidth: 120, height: 3, borderRadius: 2, backgroundColor: colors.border, overflow: "hidden" }}>
                <View style={{ width: `${Math.round(row.progress * 100)}%` as `${number}%`, height: "100%", borderRadius: 2, backgroundColor: barColor }} />
              </View>}
            </View>
          </View>
          <Text style={{ width: colW, textAlign: "right", fontFamily: mono, fontSize: 14, color: colors.foregroundMuted }}>
            {row.baseline !== undefined ? formatScore(row.baseline) : "—"}
          </Text>
          {showCurrentCol && <View style={{ width: colW + 12, alignItems: "flex-end", gap: 1 }}>
            <Text style={{ fontFamily: mono, fontSize: 14.5, fontWeight: "700", color: currColor }}>
              {row.current !== undefined ? formatScore(row.current) : "—"}
            </Text>
            {deltaText && <Text style={{ fontFamily: mono, fontSize: 11, color: currColor }}>
              {deltaText}
            </Text>}
          </View>}
          <Text style={{ width: colW, textAlign: "right", fontFamily: mono, fontSize: 14, color: colors.foregroundMuted }}>
            {goalText}
          </Text>
        </View>;
      })}
    </View>}

    {showGuards.length > 0 && <View testID={guardsTestID} style={{ gap: 6, ...(showObjectives.length > 0 ? { paddingTop: 12, borderTopWidth: 1, borderColor: colors.border } : {}) }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
        <Text style={{ flex: 1, fontSize: 11.5, fontWeight: "600", color: colors.foregroundMuted, textTransform: "uppercase", letterSpacing: 0.5 }}>
          Guards (every run must pass)
        </Text>
        {!narrow && <>
          <Text style={{ width: colW, textAlign: "right", fontSize: 11.5, fontWeight: "600", color: colors.foregroundMuted, textTransform: "uppercase", letterSpacing: 0.5 }}>Baseline</Text>
          {showCurrentCol && <Text style={{ width: colW + 12, textAlign: "right", fontSize: 11.5, fontWeight: "600", color: colors.foregroundMuted, textTransform: "uppercase", letterSpacing: 0.5 }}>Latest</Text>}
          <Text style={{ width: colW, textAlign: "right", fontSize: 11.5, fontWeight: "600", color: colors.foregroundMuted, textTransform: "uppercase", letterSpacing: 0.5 }}>Limit</Text>
        </>}
      </View>
      {showGuards.map(row => {
        const m = row.spec;
        const limitText = `${m.better === "lower" ? "≤" : "≥"} ${formatScore(row.limit)}`;
        const statusColor = row.passing === true
          ? (colors.statusSuccess || colors.accent)
          : row.passing === false
            ? colors.statusDanger
            : colors.foregroundMuted;
        const statusMark = row.passing === true ? "✓" : row.passing === false ? "✕" : "";

        if (narrow) {
          return <View key={m.name} style={{ paddingTop: 9, borderTopWidth: 1, borderColor: colors.border, gap: 4 }}>
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
              <Text style={{ flex: 1, minWidth: 0, fontSize: 14, lineHeight: 19, fontWeight: "500", color: colors.foreground }}>{m.label}</Text>
              {statusMark ? <Text style={{ fontSize: 11.5, fontWeight: "600", color: statusColor }}>{statusMark} {row.passing ? "pass" : "fail"}</Text> : null}
            </View>
            <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "baseline", gap: 10 }}>
              <Text style={{ fontSize: 12.5, color: colors.foregroundMuted }}>
                Base <Text style={{ fontFamily: mono, color: colors.foreground }}>{formatScore(row.baseline)}</Text>
              </Text>
              {showCurrentCol && <Text style={{ fontSize: 12.5, color: colors.foregroundMuted }}>
                Latest <Text style={{ fontFamily: mono, fontWeight: "600", color: statusColor }}>{row.current !== undefined ? formatScore(row.current) : "—"}</Text>
              </Text>}
              <Text style={{ fontSize: 12.5, color: colors.foregroundMuted }}>
                Limit <Text style={{ fontFamily: mono, fontWeight: "600", color: colors.foreground }}>{limitText}</Text>
              </Text>
              {row.totalRuns > 0 && <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>({row.passedRuns}/{row.totalRuns} runs)</Text>}
            </View>
          </View>;
        }

        return <View key={m.name} style={{ flexDirection: "row", alignItems: "center", gap: 10, paddingTop: 9, borderTopWidth: 1, borderColor: colors.border }}>
          <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
            <Text style={{ fontSize: 14, lineHeight: 19, fontWeight: "500", color: colors.foreground }}>{m.label}</Text>
            {row.totalRuns > 0 && <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>{row.passedRuns}/{row.totalRuns} runs pass</Text>}
          </View>
          <Text style={{ width: colW, textAlign: "right", fontFamily: mono, fontSize: 14, color: colors.foregroundMuted }}>
            {formatScore(row.baseline)}
          </Text>
          {showCurrentCol && <Text style={{ width: colW + 12, textAlign: "right", fontFamily: mono, fontSize: 14, fontWeight: "600", color: statusColor }}>
            {row.current !== undefined ? `${formatScore(row.current)}${statusMark ? ` ${statusMark}` : ""}` : "—"}
          </Text>}
          <Text style={{ width: colW, textAlign: "right", fontFamily: mono, fontSize: 14, fontWeight: "600", color: colors.foreground }}>
            {limitText}
          </Text>
        </View>;
      })}
    </View>}
  </View>;
}

/** Human-labeled score pills for multi-metric frontier & attempt rows (replaces raw snake_case lines). */
function MetricPills({
  metrics, scores, fallbackScore, noteId, bestByMetric, failedGuards, colors,
}: {
  metrics: QuestMetricSpec[];
  scores?: Record<string, number>;
  fallbackScore?: number;
  noteId?: string;
  bestByMetric?: Map<string, string>;
  failedGuards?: string[];
  colors: Colors;
}) {
  const objectives = metrics.filter(m => m.role === "objective");
  const failedSet = new Set(failedGuards ?? []);
  const failedGuardSpecs = metrics.filter(m => m.role === "guard" && failedSet.has(m.name));
  const shown = scores ? [...objectives, ...failedGuardSpecs].filter(m => m.name in scores) : [];
  if (!shown.length) {
    if (fallbackScore === undefined) return null;
    return <Text style={{ fontFamily: mono, fontSize: 13, fontWeight: "600", color: colors.foreground }}>{formatScore(fallbackScore)}</Text>;
  }
  return <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
    {shown.map(m => {
      const val = scores![m.name]!;
      const isFailed = m.role === "guard" && failedSet.has(m.name);
      const isBest = !isFailed && !!noteId && bestByMetric?.get(m.name) === noteId;
      const borderColor = isFailed ? colors.statusDanger : isBest ? (colors.statusSuccess || colors.accent) : colors.border;
      const bg = isFailed
        ? alpha(colors.statusDanger, 0.1, colors.surface1)
        : isBest
          ? alpha(colors.statusSuccess || colors.accent, 0.1, colors.surface1)
          : colors.surface0;
      const valColor = isFailed ? colors.statusDanger : isBest ? (colors.statusSuccess || colors.accent) : colors.foreground;
      return <View key={m.name} style={{ flexDirection: "row", alignItems: "baseline", gap: 5, paddingHorizontal: 7, paddingVertical: 3, borderRadius: 5, borderWidth: 1, borderColor, backgroundColor: bg }}>
        <Text style={{ fontSize: 11.5, color: isFailed ? colors.statusDanger : colors.foregroundMuted }}>{metricShortLabel(m)}</Text>
        <Text style={{ fontFamily: mono, fontSize: 12, fontWeight: isBest || isFailed ? "700" : "600", color: valColor }}>
          {formatMetricValue(m, val)}
        </Text>
      </View>;
    })}
  </View>;
}

function Icon({ name, size = 15, color, fallback }: { name: string; size?: number; color: string; fallback: string }) {
  if (HostIcon) return <>{HostIcon({ name, size, color })}</>;
  return <Text style={{ fontSize: size * 0.85, lineHeight: size, color, width: size, textAlign: "center" }}>{fallback}</Text>;
}

function PersonAvatar({ handle, size, colors }: { handle: string; size: number; colors: Colors }) {
  return <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants"
    style={{ width: size, height: size, borderRadius: Math.round(size * 0.3), borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1, alignItems: "center", justifyContent: "center", flexShrink: 0 }}>
    <Text style={{ fontFamily: mono, color: colors.foregroundMuted, fontSize: Math.max(10, Math.round(size * 0.38)), letterSpacing: 0.4 }}>{initials(handle)}</Text>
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
  const [chartWidth, setChartWidth] = useState(440);
  if (Platform.OS !== "web" || objectives.length !== 2) return null;
  const b = quest.benchmark;
  if (!b) return null;
  const [mx, my] = objectives as [QuestMetricSpec, QuestMetricSpec];
  const scored = quest.attempts.filter(a => a.kind === "result" && a.scenario === b.scenario && a.scores && a.status !== "disputed");
  const pts = [
    { x: mx.baseline, y: my.baseline, kind: "baseline" as const, label: "Baseline" },
    ...scored.map(a => ({
      x: a.scores![mx.name]!,
      y: a.scores![my.name]!,
      label: a.text.split(/\r?\n/)[0] || a.text,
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

  const w = Math.max(260, Math.min(540, chartWidth));
  const h = 152, left = 42, right = 16, top = 16, bottom = 26;
  const plotW = w - left - right, plotH = h - top - bottom;
  const px = (v: number) => left + ((v - minX) / spanX) * plotW;
  const py = (v: number) => top + (1 - (v - minY) / spanY) * plotH;

  const frontierPts = pts.filter(p => p.kind === "frontier").sort((a, b2) => a.x - b2.x);
  const selfPts = pts.filter(p => p.kind === "self-frontier").sort((a, b2) => a.x - b2.x);
  const frontierLine = frontierPts.length >= 2 ? frontierPts.map(p => `${px(p.x).toFixed(1)},${py(p.y).toFixed(1)}`).join(" ") : "";
  const selfLine = selfPts.length >= 2 ? selfPts.map(p => `${px(p.x).toFixed(1)},${py(p.y).toFixed(1)}`).join(" ") : "";
  const accent = colors.statusSuccess || colors.accent;

  return <View testID="router-quest-pareto-chart" style={{ marginTop: 8, width: "100%" }}
    onLayout={e => { const nextW = Math.round(e.nativeEvent.layout.width); if (nextW >= 220 && Math.abs(nextW - chartWidth) > 4) setChartWidth(nextW); }}>
    {createElement("svg", { width: w, height: h, viewBox: `0 0 ${w} ${h}`, preserveAspectRatio: "xMidYMid meet", style: { display: "block", width: "100%", maxWidth: w, height: h } },
      createElement("line", { x1: left, y1: h - bottom, x2: w - right, y2: h - bottom, stroke: colors.border, strokeWidth: 1 }),
      createElement("line", { x1: left, y1: top, x2: left, y2: h - bottom, stroke: colors.border, strokeWidth: 1 }),
      frontierLine ? createElement("polyline", { points: frontierLine, fill: "none", stroke: accent, strokeWidth: 2, strokeLinecap: "round", strokeLinejoin: "round" }) : null,
      selfLine ? createElement("polyline", { points: selfLine, fill: "none", stroke: colors.statusWarning, strokeWidth: 1.6, strokeDasharray: "4 3" }) : null,
      ...pts.map((p, idx) => createElement("circle", {
        key: idx, cx: px(p.x), cy: py(p.y),
        r: p.kind === "frontier" || p.kind === "self-frontier" ? 4.5 : 3.5,
        fill: p.kind === "frontier" ? accent
          : p.kind === "self-frontier" ? colors.statusWarning
          : p.kind === "guard-failed" ? colors.statusDanger
          : p.kind === "baseline" ? colors.foregroundMuted
          : colors.surface0,
        stroke: p.kind === "other" ? colors.foregroundMuted : colors.surface0,
        strokeWidth: 1.5,
      }, createElement("title", null, `${p.label}: ${metricShortLabel(mx)} ${formatMetricValue(mx, p.x)}, ${metricShortLabel(my)} ${formatMetricValue(my, p.y)}`))),
      createElement("text", { x: left + plotW / 2, y: h - 6, fill: colors.foregroundMuted, fontSize: 10.5, textAnchor: "middle" }, `${metricShortLabel(mx)} (${mx.better})`),
      createElement("text", { x: 6, y: top + 9, fill: colors.foregroundMuted, fontSize: 10 }, metricShortLabel(my)),
    )}
  </View>;
}

function FrontierSection({
  metrics, objectiveRows, guardRows, chart, frontier, selfFrontier, onOpenNote, colors,
}: {
  metrics: QuestMetricSpec[];
  objectiveRows: ObjectiveProgressRow[];
  guardRows: GuardStatusRow[];
  chart?: ReactNode;
  frontier?: QuestFrontierPoint[];
  selfFrontier?: QuestFrontierPoint[];
  onOpenNote(id: string): void;
  colors: Colors;
}) {
  const bestByMetric = useMemo(() => {
    const map = new Map<string, string>();
    for (const r of objectiveRows) {
      if (r.bestNoteId) map.set(r.spec.name, r.bestNoteId);
    }
    return map;
  }, [objectiveRows]);

  const renderRows = (rows: QuestFrontierPoint[], label: string, tone: string, testId: string) => (
    <View testID={testId} style={{ marginTop: 2, gap: 6 }}>
      <Text style={{ fontSize: 11.5, fontWeight: "600", letterSpacing: 0.4, color: tone, textTransform: "uppercase" }}>{label}</Text>
      {rows.slice(0, 6).map(p => (
        <Pressable key={p.noteId} accessibilityRole="button" onPress={() => onOpenNote(p.noteId)}
          style={(s) => ({
            paddingVertical: 9, paddingHorizontal: 10, borderRadius: 8,
            borderWidth: 1, borderColor: colors.border,
            backgroundColor: (s as { hovered?: boolean }).hovered ? colors.surface2 : colors.surface1,
            gap: 6,
          })}>
          <View style={{ flexDirection: "row", alignItems: "flex-start", justifyContent: "space-between", gap: 8 }}>
            <Text numberOfLines={2} style={{ flex: 1, minWidth: 0, fontSize: 13.5, lineHeight: 19, fontWeight: "500", color: colors.foreground }}>
              {p.method || "Scored run"}
            </Text>
            <Text style={{ fontSize: 12, color: colors.foregroundMuted, flexShrink: 0 }}>@{p.handle}{p.replicated ? " · replicated" : ""} ↗</Text>
          </View>
          <MetricPills metrics={metrics} scores={p.scores} fallbackScore={p.score} noteId={p.noteId} bestByMetric={bestByMetric} colors={colors} />
        </Pressable>
      ))}
    </View>
  );

  return <View testID="router-quest-metrics" style={{ marginTop: 8, gap: 14 }}>
    <MetricsTable metrics={metrics} objectiveRows={objectiveRows} guardRows={guardRows} colors={colors} guardsTestID="router-quest-metric-guards" />
    {chart}
    {frontier && frontier.length > 0 && renderRows(frontier, `Best trade-offs (Pareto frontier · ${frontier.length})`, colors.statusSuccess || colors.accent, "router-quest-frontier")}
    {selfFrontier && selfFrontier.length > 0 && renderRows(selfFrontier, `Self-checked frontier · ${selfFrontier.length} (unverified, 0 pts)`, colors.statusWarning, "router-quest-self-frontier")}
  </View>;
}

/**
 * Responsive, pixel-crisp benchmark progress chart (never distorts circles or text).
 * Plots the monotonic best-so-far envelope alongside individual run dots so a worse comparison run
 * never looks like a regression, and lets users switch between Pareto objectives.
 */
function BenchmarkChart({ quest, colors }: { quest: QuestView; colors: Colors }) {
  const b = quest.benchmark;
  const objectives = useMemo(() => b?.metrics?.filter(m => m.role === "objective") ?? [], [b?.metrics]);
  const [selectedMetric, setSelectedMetric] = useState<string | undefined>(objectives[0]?.name);
  const [chartWidth, setChartWidth] = useState(440);

  useEffect(() => {
    if (objectives.length && (!selectedMetric || !objectives.some(m => m.name === selectedMetric))) {
      setSelectedMetric(objectives[0]!.name);
    }
  }, [objectives, selectedMetric]);

  const timeline = useMemo(() => benchmarkMetricTimeline(quest, selectedMetric), [quest, selectedMetric]);
  if (!b || !timeline) return null;

  const { points, better, goal, bestValue, noise, shortLabel } = timeline;
  const vals = points.flatMap(p => [p.score, p.bestSoFar]);
  if (goal !== undefined) vals.push(goal);
  const rawMin = Math.min(...vals) - noise;
  const rawMax = Math.max(...vals) + noise;
  const padVal = (rawMax - rawMin) * 0.16 || 1;
  const min = rawMin - padVal, max = rawMax + padVal, span = max - min || 1;

  if (Platform.OS !== "web") {
    return <View testID="router-quest-chart" style={{ marginTop: 8, flexDirection: "row", alignItems: "flex-end", gap: 4, height: 48 }}>
      {points.map((p, idx) => {
        const pct = Math.max(12, Math.round(((p.bestSoFar - min) / span) * 100));
        return <View key={idx} style={{ flex: 1, height: `${pct}%`, borderRadius: 3, backgroundColor: p.checked ? colors.accent : alpha(colors.accent, 0.45, colors.border) }} />;
      })}
    </View>;
  }

  const svgW = Math.max(240, chartWidth - 24);
  const h = 152;
  const left = 46;
  const right = 68;
  const top = 16;
  const bottom = 24;
  const plotW = Math.max(80, svgW - left - right);
  const plotH = h - top - bottom;
  const xOf = (i: number) => left + (points.length === 1 ? plotW / 2 : (i / (points.length - 1)) * plotW);
  const yOf = (v: number) => top + (1 - (v - min) / span) * plotH;

  const anyCheckedAttempt = points.some(p => !p.isBaseline && p.checked && !p.guardFailed);
  const envelopeColor = anyCheckedAttempt ? (colors.statusSuccess || colors.accent) : colors.statusWarning;
  const envelopePts = points.map((p, i) => `${xOf(i).toFixed(1)},${yOf(p.bestSoFar).toFixed(1)}`).join(" ");
  const bandPts = noise > 0
    ? [
      ...points.map((p, i) => `${xOf(i).toFixed(1)},${yOf(p.bestSoFar + noise).toFixed(1)}`),
      ...[...points].reverse().map((p, ri) => `${xOf(points.length - 1 - ri).toFixed(1)},${yOf(p.bestSoFar - noise).toFixed(1)}`),
    ].join(" ")
    : "";

  const aimY = goal !== undefined ? yOf(goal) : null;
  const bestY = bestValue !== undefined ? yOf(bestValue) : null;
  // Avoid overlapping right-side labels when Best and Goal sit within 14px vertically.
  let bestLabelY = bestY;
  let aimLabelY = aimY;
  if (bestLabelY !== null && aimLabelY !== null && Math.abs(bestLabelY - aimLabelY) < 14) {
    if (bestLabelY <= aimLabelY) {
      bestLabelY = Math.max(top + 6, aimLabelY - 14);
      aimLabelY = Math.min(h - bottom - 2, bestLabelY + 14);
    } else {
      aimLabelY = Math.max(top + 6, bestLabelY - 14);
      bestLabelY = Math.min(h - bottom - 2, aimLabelY + 14);
    }
  }

  const hasComparison = points.some(p => !p.isBaseline && !p.isNewBest && !p.isFrontier && !p.guardFailed);
  const hasGuardFailed = points.some(p => p.guardFailed);
  const yTicks = [max - padVal * 0.4, (min + max) / 2, min + padVal * 0.4];
  const fmtTick = (v: number) => {
    const absSpan = Math.abs(max - min);
    const digits = absSpan >= 20 ? 0 : absSpan >= 2 ? 1 : absSpan >= 0.2 ? 2 : 3;
    return String(Number(v.toFixed(digits)));
  };
  const runCount = points.filter(p => !p.isBaseline).length;

  return <View testID="router-quest-chart" style={{ marginTop: 8, gap: 8, width: "100%" }}
    onLayout={e => { const nextW = Math.round(e.nativeEvent.layout.width); if (nextW >= 220 && Math.abs(nextW - chartWidth) > 4) setChartWidth(nextW); }}>
    {objectives.length > 1 && <View testID="router-quest-chart-tabs" style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
      {objectives.map(m => {
        const active = m.name === timeline.metricName;
        return <Pressable key={m.name} testID={`router-quest-chart-tab-${m.name}`} accessibilityRole="button"
          onPress={() => setSelectedMetric(m.name)}
          style={{
            paddingHorizontal: 9, paddingVertical: 4, borderRadius: 999, borderWidth: 1,
            borderColor: active ? colors.foreground : colors.border,
            backgroundColor: active ? colors.surface2 : "transparent",
          }}>
          <Text style={{ fontSize: 12, fontWeight: active ? "600" : "400", color: active ? colors.foreground : colors.foregroundMuted }}>
            {metricShortLabel(m)}
          </Text>
        </Pressable>;
      })}
    </View>}

    <View style={{ paddingHorizontal: 12, paddingVertical: 10, borderRadius: 8, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1, gap: 6 }}>
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}>
        <Text style={{ fontSize: 12.5, fontWeight: "600", color: colors.foreground }}>
          {shortLabel} <Text style={{ fontWeight: "400", color: colors.foregroundMuted }}>({better} is better)</Text>
        </Text>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
          <Text style={{ fontSize: 11.5, color: envelopeColor }}>━ Best so far</Text>
          {hasComparison && <Text style={{ fontSize: 11.5, color: colors.foregroundMuted }}>○ Other run</Text>}
          {hasGuardFailed && <Text style={{ fontSize: 11.5, color: colors.statusDanger }}>● Guard failed</Text>}
        </View>
      </View>

      {createElement("svg", {
        width: svgW,
        height: h,
        viewBox: `0 0 ${svgW} ${h}`,
        preserveAspectRatio: "xMidYMid meet",
        style: { display: "block", width: "100%", height: h },
      },
        // Subtle horizontal gridlines + left Y-axis tick labels
        ...yTicks.map((tick, idx) => {
          const ty = yOf(tick);
          return createElement("g", { key: `tick-${idx}` },
            createElement("line", { x1: left, y1: ty, x2: svgW - right, y2: ty, stroke: colors.border, strokeWidth: 0.75, opacity: 0.55 }),
            createElement("text", { x: left - 6, y: ty + 3.5, fill: colors.foregroundMuted, fontSize: 10, textAnchor: "end", fontFamily: mono }, fmtTick(tick)),
          );
        }),
        // X-axis baseline
        createElement("line", { x1: left, y1: h - bottom, x2: svgW - right, y2: h - bottom, stroke: colors.border, strokeWidth: 1 }),
        // Noise band around best-so-far envelope
        bandPts ? createElement("polygon", { points: bandPts, fill: alpha(envelopeColor, 0.14, colors.surface2) }) : null,
        // Goal dashed line
        aimY !== null ? createElement("line", { x1: left, y1: aimY, x2: svgW - right, y2: aimY, stroke: colors.foregroundMuted, strokeWidth: 1, strokeDasharray: "4 4" }) : null,
        aimLabelY !== null ? createElement("text", { x: svgW - right + 6, y: aimLabelY + 3.5, fill: colors.foregroundMuted, fontSize: 10.5, fontFamily: mono }, `Goal ${formatScore(goal!)}`) : null,
        // Best-so-far envelope line
        createElement("polyline", {
          points: envelopePts,
          fill: "none",
          stroke: envelopeColor,
          strokeWidth: 2.2,
          strokeLinecap: "round",
          strokeLinejoin: "round",
        }),
        // Right-side current best label
        bestLabelY !== null && bestValue !== undefined
          ? createElement("text", { x: svgW - right + 6, y: bestLabelY + 3.5, fill: envelopeColor, fontSize: 11, fontWeight: "700", fontFamily: mono }, `Best ${formatScore(bestValue)}`)
          : null,
        // Individual attempt dots (every dot is a true circle in 1:1 viewBox coordinates)
        ...points.map((p, i) => {
          const cx = xOf(i);
          const cy = yOf(p.score);
          const isBestOrFrontier = p.isNewBest || p.isFrontier;
          const r = p.isBaseline ? 3.5 : isBestOrFrontier ? 4.5 : 3.8;
          const fill = p.isBaseline
            ? colors.foregroundMuted
            : p.guardFailed
              ? colors.statusDanger
              : isBestOrFrontier
                ? (p.checked ? (colors.statusSuccess || colors.accent) : colors.statusWarning)
                : colors.surface0;
          const stroke = p.isBaseline
            ? colors.surface1
            : p.guardFailed
              ? colors.surface1
              : isBestOrFrontier
                ? colors.surface1
                : colors.foregroundMuted;
          const tip = p.isBaseline
            ? `Baseline: ${formatScore(p.score)}`
            : `${p.method} · ${formatScore(p.score)}${p.guardFailed ? " (guard failed)" : p.isFrontier ? " (frontier)" : p.isNewBest ? " (new best)" : " (other run)"}`;
          return createElement("circle", { key: p.id, cx, cy, r, fill, stroke, strokeWidth: 1.6 },
            createElement("title", null, tip),
          );
        }),
        // Footer X-axis labels
        createElement("text", { x: left, y: h - 6, fill: colors.foregroundMuted, fontSize: 10 }, points[0]?.isBaseline ? "Baseline" : "Run 1"),
        createElement("text", { x: svgW - right, y: h - 6, fill: colors.foregroundMuted, fontSize: 10, textAnchor: "end" }, `${runCount} run${runCount === 1 ? "" : "s"}`),
      )}
    </View>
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
  const series = useMemo(() => {
    const tl = benchmarkMetricTimeline(quest);
    return tl ? tl.points.map(p => p.bestSoFar) : benchmarkSeries(quest).map(p => p.score);
  }, [quest]);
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

// ── Live Quests Quick-Look Card inside Group ConversationView ────────────────

export function GroupQuestsStrip({ groupId, state, store, colors }: { groupId: string; state: State; store: Store; colors: Colors }) {
  const [expanded, setExpanded] = useState(true);
  const payload = state.data?.quests;
  const group = payload?.groups.find(g => g.groupId === groupId);
  const live = useMemo(
    () => (group?.quests ?? []).filter(q => q.stage === "searching" || q.stage === "climbing"),
    [group?.quests],
  );
  if (!group || live.length === 0) return null;
  const viewerHandle = state.data?.me.handle;
  const canSoloAdopt = payload?.capabilities.soloQuests === true;
  const isAdmin = group.viewerIsAdmin !== false;

  const openQuest = (name: string) => store.go({
    view: "quest", groupId, name, back: { view: "conversation", key: `group:${groupId}` },
  });

  if (!expanded) {
    return <View testID={`router-group-quests-${groupId}`} style={{ borderBottomWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1 }}>
      {live.map((quest, idx) => {
        const next = questNextStep(quest, { groupId, viewerHandle, isAdmin, canSoloAdopt, memberCount: group.memberCount });
        const dotColor = next.tone === "success" ? (colors.statusSuccess || colors.accent)
          : next.tone === "warning" ? colors.statusWarning
          : next.tone === "accent" ? colors.accent : colors.foregroundMuted;
        const stageLabel = quest.stage === "climbing" ? "Climb" : "Define";
        return <View key={quest.name} style={{ flexDirection: "row", alignItems: "center", gap: 10, paddingHorizontal: 18, paddingVertical: 9, ...(idx > 0 ? { borderTopWidth: 1, borderColor: colors.border } : {}) }}>
          <Pressable testID={`router-group-quest-${quest.name}`} accessibilityRole="button"
            onPress={() => openQuest(quest.name)}
            style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 8 }}>
            <View style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: dotColor, flexShrink: 0 }} />
            <Text style={{ fontSize: 12, fontWeight: "600", color: colors.foregroundMuted, textTransform: "uppercase", letterSpacing: 0.5 }}>Quest</Text>
            <Text numberOfLines={1} style={{ fontSize: 14, fontWeight: "600", color: colors.foreground, flexShrink: 1 }}>{questTitle(quest.name)}</Text>
            <Text numberOfLines={1} style={{ fontSize: 13, color: colors.foregroundMuted }}>· {stageLabel} · {next.cardSubtitle}</Text>
          </Pressable>
          {idx === 0 && <Pressable testID="router-group-quests-toggle" accessibilityRole="button" accessibilityLabel="Expand quest summary"
            onPress={() => setExpanded(true)} style={{ paddingHorizontal: 6, paddingVertical: 2 }}>
            <Text style={{ fontSize: 13, color: colors.foregroundMuted }}>+ Show</Text>
          </Pressable>}
        </View>;
      })}
    </View>;
  }

  return <View testID={`router-group-quests-${groupId}`} style={{ borderBottomWidth: 1, borderColor: colors.border, backgroundColor: colors.surface0 }}>
    {live.map((quest, idx) => {
      const next = questNextStep(quest, { groupId, viewerHandle, isAdmin, canSoloAdopt, memberCount: group.memberCount });
      const dotColor = next.tone === "success" ? (colors.statusSuccess || colors.accent)
        : next.tone === "warning" ? colors.statusWarning
        : next.tone === "accent" ? colors.accent : colors.foregroundMuted;
      const stageLabel = quest.stage === "climbing" ? "Climb" : "Define";
      const workingCount = quest.workingNow?.length ?? 0;
      const recentCount = quest.recentAgents?.length ?? 0;
      const findingsCount = quest.marks.filter(m => m.mark !== "failed-attempt").length;
      const b = quest.benchmark;
      const topCand = !b ? (next.targetCandidate ?? quest.candidates[0]) : undefined;
      const tl = quest.stage === "climbing" ? benchmarkMetricTimeline(quest) : null;
      const series = tl ? tl.points.map(p => p.bestSoFar) : (quest.stage === "climbing" ? benchmarkSeries(quest).map(p => p.score) : []);
      const frontierPts = b ? (b.frontier?.length ? b.frontier : b.selfFrontier ?? []) : [];
      const stripObjectives = b ? objectiveProgressRows(quest) : [];
      const stripGuards = b ? guardStatusRows(quest) : [];

      const counts: string[] = [];
      if (quest.stage === "searching") {
        counts.push(`${quest.candidates.length} candidate${quest.candidates.length === 1 ? "" : "s"}`);
      } else {
        counts.push(`${quest.attempts.length} attempt${quest.attempts.length === 1 ? "" : "s"}`);
      }
      if (findingsCount > 0) counts.push(`${findingsCount} finding${findingsCount === 1 ? "" : "s"}`);
      if (workingCount > 0) counts.push(`${workingCount} agent${workingCount === 1 ? "" : "s"} running`);
      else if (recentCount > 0) counts.push(`${recentCount} recent agent${recentCount === 1 ? "" : "s"}`);

      return <View key={quest.name} testID={`router-group-quest-${quest.name}`}
        style={{ paddingHorizontal: 20, paddingVertical: 16, gap: 12, ...(idx > 0 ? { borderTopWidth: 1, borderColor: colors.border } : {}) }}>
        {/* Header row */}
        <View style={{ flexDirection: "row", alignItems: "flex-start", justifyContent: "space-between", gap: 12 }}>
          <Pressable accessibilityRole="button" onPress={() => openQuest(quest.name)} style={{ flex: 1, minWidth: 0, gap: 4 }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 7, flexWrap: "wrap" }}>
              <View style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: dotColor }} />
              <Eyebrow colors={colors}>Live quest · {stageLabel}</Eyebrow>
              {b?.selfChecked && <Eyebrow colors={colors} color={colors.statusWarning}>· self-checked</Eyebrow>}
              {quest.aimReached && <Eyebrow colors={colors} color={colors.statusSuccess}>· aim reached</Eyebrow>}
            </View>
            <Text style={{ fontSize: 18, lineHeight: 24, fontWeight: "600", color: colors.foreground }}>{questTitle(quest.name)}</Text>
          </Pressable>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 0 }}>
            <ActionButton label="Open quest ↗" outlined onPress={() => openQuest(quest.name)} colors={colors} />
            {idx === 0 && <Pressable testID="router-group-quests-toggle" accessibilityRole="button" accessibilityLabel="Collapse quest summary"
              onPress={() => setExpanded(false)} style={{ paddingHorizontal: 8, paddingVertical: 6 }}>
              <Text style={{ fontSize: 13, color: colors.foregroundMuted }}>− Hide</Text>
            </Pressable>}
          </View>
        </View>

        {/* Goal */}
        <Text numberOfLines={2} style={{ fontSize: 14.5, lineHeight: 21, color: colors.foreground }}>{quest.goal}</Text>

        {/* Status & live metrics snapshot */}
        {quest.stage === "climbing" && b ? <View style={{ gap: 10 }}>
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 12, flexWrap: "wrap" }}>
            <View style={{ flexDirection: "row", gap: 22, flexWrap: "wrap" }}>
              {b.baseline !== undefined && <View style={{ gap: 2 }}>
                <Eyebrow colors={colors}>Baseline</Eyebrow>
                <Text style={{ fontFamily: mono, fontSize: 15, color: colors.foreground }}>{formatScore(b.baseline)}</Text>
              </View>}
              <View style={{ gap: 2 }}>
                <Eyebrow colors={colors}>{b.best ? "Checked best" : b.selfBest ? "Self-checked" : "Best"}</Eyebrow>
                <Text style={{ fontFamily: mono, fontSize: 15, fontWeight: "600", color: b.best ? (colors.statusSuccess || colors.foreground) : b.selfBest ? colors.statusWarning : colors.foregroundMuted }}>
                  {b.best ? `${formatScore(b.best.score)} (@${b.best.handle})` : b.selfBest ? `${formatScore(b.selfBest.score)} (@${b.selfBest.handle})` : "—"}
                </Text>
              </View>
              {quest.aim !== undefined && <View style={{ gap: 2 }}>
                <Eyebrow colors={colors}>Goal</Eyebrow>
                <Text style={{ fontFamily: mono, fontSize: 15, color: colors.foreground }}>{formatScore(quest.aim)}</Text>
              </View>}
            </View>
            {series.length >= 2 && <MiniSparkline points={series} color={colors.statusSuccess || colors.accent} />}
          </View>
          {b.metrics?.length ? <MetricsTable metrics={b.metrics} objectiveRows={stripObjectives} guardRows={stripGuards} colors={colors} /> : null}
          {frontierPts.length > 0 && b.metrics?.length ? <Text numberOfLines={1} style={{ fontSize: 13, color: colors.foregroundMuted }}>
            {frontierPts.length} trade-off{frontierPts.length === 1 ? "" : "s"} on frontier · Top: {frontierPts[0]!.method || "scored run"}
          </Text> : null}
        </View> : topCand ? <View style={{ gap: 8 }}>
          <View style={{ flexDirection: "row", alignItems: "baseline", justifyContent: "space-between", gap: 10, flexWrap: "wrap" }}>
            <Text style={{ fontSize: 13.5, fontWeight: "600", color: colors.foreground }}>
              Top candidate: {topCand.fields.title}
            </Text>
            <Text style={{ fontSize: 13, color: dotColor, fontWeight: "500" }}>{next.headline}</Text>
          </View>
          <MetricsTable
            metrics={topCand.fields.metrics}
            fallback={{ label: topCand.fields.metric, baseline: topCand.fields.baseline, better: topCand.fields.better, noise: topCand.fields.noise }}
            colors={colors}
          />
        </View> : <View style={{ borderLeftWidth: 2, borderColor: dotColor, paddingLeft: 12, gap: 3 }}>
          <Text style={{ fontSize: 14, fontWeight: "600", color: colors.foreground }}>{next.headline}</Text>
          <Text numberOfLines={2} style={{ fontSize: 13.5, lineHeight: 20, color: colors.foregroundMuted }}>{next.detail}</Text>
        </View>}

        {/* Footer counts + CTA */}
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 12, flexWrap: "wrap" }}>
          <Text style={{ fontSize: 13, color: colors.foregroundMuted }}>{counts.join(" · ")}</Text>
          <Pressable accessibilityRole="button" onPress={() => openQuest(quest.name)} style={{ paddingVertical: 2 }}>
            <Text style={{ fontSize: 13.5, fontWeight: "600", color: colors.foreground }}>
              {next.kind === "adopt-solo-ready" ? "Open to adopt & climb →" : "View full quest →"}
            </Text>
          </Pressable>
        </View>
      </View>;
    })}
  </View>;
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
  groupId, questName, state, store, colors, compact = false, openChat,
}: {
  groupId: string; questName: string; state: State; store: Store; colors: Colors; compact?: boolean; openChat?: (agentId: string) => void;
}) {
  const [showScoring, setShowScoring] = useState(false);
  const [showPriorArt, setShowPriorArt] = useState(true);
  const [showCandidates, setShowCandidates] = useState(false);
  const [showQuestMeta, setShowQuestMeta] = useState(false);
  const [showEarlierCandidates, setShowEarlierCandidates] = useState(false);
  const [panelWidth, setPanelWidth] = useState(compact ? 420 : 1000);
  const [markKind, setMarkKind] = useState<QuestMarkKind>("finding");
  const [draft, setDraft] = useState("");
  const [posting, setPosting] = useState(false);
  const [adoptingId, setAdoptingId] = useState<string | null>(null);
  const [adoptError, setAdoptError] = useState<string | null>(null);
  const [adoptPending, setAdoptPending] = useState<{ message: string; waiting?: boolean } | null>(null);
  const [panel, setPanel] = useState<null | "edit" | "finish" | "ask-group" | "log-score" | "share">(null);
  const [shareIntro, setShareIntro] = useState("");
  const [shareWithInvite, setShareWithInvite] = useState(true);
  const [shareInviteUses, setShareInviteUses] = useState<1 | 5 | 10>(1);
  const [shareIncludeOthers, setShareIncludeOthers] = useState(false);
  const [shareLoading, setShareLoading] = useState(false);
  const [shareBusy, setShareBusy] = useState(false);
  const [shareError, setShareError] = useState<string | null>(null);
  const [shares, setShares] = useState<QuestShareSummary[]>([]);
  const [latestShare, setLatestShare] = useState<{ share: QuestShareSummary; invite?: QuestShareInvite } | null>(null);
  const [copiedTag, setCopiedTag] = useState<string | null>(null);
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
  const [learningFilter, setLearningFilter] = useState<"all" | QuestMarkKind>("all");

  const payload = state.data?.quests;
  const group = payload?.groups.find(g => g.groupId === groupId);
  const quest = group?.quests.find(q => q.name === questName);
  const canDirectWrite = payload?.capabilities.questWrites === true;
  const canSoloAdopt = payload?.capabilities.soloQuests === true;
  const canShareQuest = payload?.capabilities.questShares === true;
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
  const learnings = summarizeQuestLearnings(quest);
  const objectiveRows = objectiveProgressRows(quest);
  const guardRows = guardStatusRows(quest);
  const progressDigest = questProgressSummaryLine(quest);
  const bestByMetric = new Map<string, string>();
  for (const r of objectiveRows) {
    if (r.bestNoteId) bestByMetric.set(r.spec.name, r.bestNoteId);
  }
  const frontierIds = new Set<string>((b?.frontier ?? []).map(p => p.noteId));
  const selfFrontierIds = new Set<string>((b?.selfFrontier ?? []).map(p => p.noteId));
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

  const copyShareText = async (value: string, tag: string, label: string) => {
    try {
      const clip = (globalThis as { navigator?: { clipboard?: { writeText?: (text: string) => Promise<void> } } }).navigator?.clipboard;
      if (clip?.writeText) {
        await clip.writeText(value);
        setCopiedTag(tag);
        store.flash(`${label} copied.`, "info");
        setTimeout(() => setCopiedTag(prev => (prev === tag ? null : prev)), 2500);
        return;
      }
    } catch { /* fall through */ }
    store.flash("Select and copy the link shown below.", "info");
  };

  const loadShares = async () => {
    setShareLoading(true);
    setShareError(null);
    const res = await store.listQuestShares(groupId, quest.name);
    setShareLoading(false);
    if (res.ok) setShares(res.shares);
    else setShareError(res.message);
  };

  const openSharePanel = () => {
    if (panel === "share") { setPanel(null); return; }
    setShareError(null);
    setLatestShare(null);
    setCopiedTag(null);
    setPanel("share");
    void loadShares();
  };

  const submitShare = async (refreshId?: string) => {
    if (shareBusy) return;
    setShareBusy(true);
    setShareError(null);
    const res = await store.shareQuest({
      groupId,
      questName: quest.name,
      ...(refreshId ? { shareId: refreshId } : {}),
      ...(shareIntro.trim() ? { intro: shareIntro.trim() } : {}),
      includeOtherMembers: shareIncludeOthers,
      includeInvite: shareWithInvite,
      ...(shareWithInvite ? { inviteMaxUses: shareInviteUses, inviteExpiresInHours: 14 * 24 } : {}),
    });
    setShareBusy(false);
    if (!res.ok) {
      setShareError(res.message);
      return;
    }
    setLatestShare({ share: res.share, ...(res.invite ? { invite: res.invite } : {}) });
    setShares(prev => [res.share, ...prev.filter(s => s.id !== res.share.id)]);
    store.flash(refreshId ? "Shared quest snapshot refreshed." : "Shared quest link ready.", "info");
  };

  const handleRevokeShare = async (shareId: string) => {
    if (shareBusy) return;
    setShareBusy(true);
    setShareError(null);
    const res = await store.revokeQuestShare(groupId, quest.name, shareId);
    setShareBusy(false);
    if (!res.ok) {
      setShareError(res.message);
      return;
    }
    setShares(prev => prev.filter(s => s.id !== shareId));
    setLatestShare(prev => (prev?.share.id === shareId ? null : prev));
    store.flash("Shared quest link revoked.", "info");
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

  const isWide = !compact && panelWidth >= 860;
  const padX = isWide ? 28 : 20;

  const railContent = <>
    {/* Local Paseo agents on this quest (running + recent) */}
    {hasAgents && <View testID="router-quest-working" style={{ gap: 10, ...(isWide ? {} : { paddingTop: 22, borderTopWidth: 1, borderColor: colors.border }) }}>
      <Eyebrow colors={colors}>Agents on this quest</Eyebrow>
      <View>
        {(quest.workingNow ?? []).map((a, idx) => <Pressable key={a.agentId} testID={`router-quest-agent-${a.agentId}`} accessibilityRole="button"
          onPress={() => openChat?.(a.agentId)}
          style={(s) => ({ flexDirection: "row", alignItems: "center", gap: 12, paddingVertical: 10, paddingHorizontal: 6, borderRadius: 6, ...(idx > 0 ? { borderTopWidth: 1, borderColor: colors.border } : {}), backgroundColor: (s as { hovered?: boolean }).hovered ? colors.surface1 : "transparent" })}>
          <PersonAvatar handle={a.title} size={30} colors={colors} />
          <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
            <Text numberOfLines={1} style={{ fontSize: 14.5, fontWeight: "500", color: colors.foreground }}>{a.title}</Text>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
              <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: colors.statusSuccess }} />
              <Text style={{ fontSize: 12.5, color: colors.foregroundMuted }}>running</Text>
            </View>
          </View>
          {openChat && <Text style={{ fontSize: 14, color: colors.foregroundMuted }}>↗</Text>}
        </Pressable>)}
        {(quest.recentAgents ?? []).map((a, idx) => <Pressable key={a.agentId} testID={`router-quest-agent-${a.agentId}`} accessibilityRole="button"
          onPress={() => openChat?.(a.agentId)}
          style={(s) => ({ flexDirection: "row", alignItems: "center", gap: 12, paddingVertical: 10, paddingHorizontal: 6, borderRadius: 6, ...((idx > 0 || (quest.workingNow?.length ?? 0) > 0) ? { borderTopWidth: 1, borderColor: colors.border } : {}), backgroundColor: (s as { hovered?: boolean }).hovered ? colors.surface1 : "transparent" })}>
          <PersonAvatar handle={a.title} size={30} colors={colors} />
          <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
            <Text numberOfLines={1} style={{ fontSize: 14.5, fontWeight: "500", color: colors.foreground }}>{a.title}</Text>
            <Text style={{ fontSize: 12.5, color: colors.foregroundMuted }}>recent{a.updatedAt ? ` · ${shortWhen(a.updatedAt, now)}` : ""}</Text>
          </View>
          {openChat && <Text style={{ fontSize: 14, color: colors.foregroundMuted }}>↗</Text>}
        </Pressable>)}
      </View>
    </View>}

    {/* What we've learned (categorized findings, dead ends, directions, questions & prior art) */}
    <View testID="router-quest-marks" style={{ paddingTop: isWide && !hasAgents ? 0 : 20, borderTopWidth: isWide && !hasAgents ? 0 : 1, borderColor: colors.border, gap: 10 }}>
      <Pressable onPress={() => setShowPriorArt(v => !v)} style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
        <Eyebrow colors={colors}>
          What we’ve learned{learnings.all.length > 0 ? ` · ${learnings.all.length}` : ""}
        </Eyebrow>
        <Text style={{ fontSize: 13.5, color: colors.foregroundMuted }}>{showPriorArt ? "−" : "+"}</Text>
      </Pressable>
      {showPriorArt && (() => {
        const tabs: Array<{ id: "all" | QuestMarkKind; label: string; items: QuestLearningItem[] }> = [
          { id: "all", label: "All", items: learnings.all },
          { id: "finding", label: "Findings", items: learnings.findings },
          { id: "failed-attempt", label: "Dead ends", items: learnings.deadEnds },
          { id: "direction", label: "Directions", items: learnings.directions },
          { id: "question", label: "Questions", items: learnings.questions },
          { id: "prior-art", label: "Prior art", items: learnings.priorArt },
        ];
        const nonEmptyKinds = tabs.filter(t => t.id !== "all" && t.items.length > 0);
        const activeTab = tabs.find(t => t.id === learningFilter && (t.id === "all" || t.items.length > 0)) ?? tabs[0]!;
        const visibleItems = activeTab.items;
        const badgeStyle = (kind: QuestMarkKind) => {
          if (kind === "finding") return { label: "Finding", color: colors.statusSuccess || colors.accent };
          if (kind === "failed-attempt") return { label: "Dead end", color: colors.statusDanger };
          if (kind === "direction") return { label: "Direction", color: colors.accent };
          if (kind === "question") return { label: "Question", color: colors.statusWarning };
          return { label: "Prior art", color: colors.foregroundMuted };
        };
        if (learnings.all.length === 0) {
          return <Text style={{ fontSize: 14, color: colors.foregroundMuted }}>No findings or notes yet.</Text>;
        }
        return <View style={{ gap: 8 }}>
          {nonEmptyKinds.length > 1 && <View testID="router-quest-learning-filters" style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
            {[tabs[0]!, ...nonEmptyKinds].map(tab => {
              const active = tab.id === activeTab.id;
              return <Pressable key={tab.id} testID={`router-quest-learning-filter-${tab.id}`} accessibilityRole="button"
                onPress={() => setLearningFilter(tab.id)}
                style={{
                  paddingHorizontal: 8, paddingVertical: 3, borderRadius: 999, borderWidth: 1,
                  borderColor: active ? colors.foreground : colors.border,
                  backgroundColor: active ? colors.surface2 : "transparent",
                }}>
                <Text style={{ fontSize: 11.5, fontWeight: active ? "600" : "400", color: active ? colors.foreground : colors.foregroundMuted }}>
                  {tab.label} ({tab.items.length})
                </Text>
              </Pressable>;
            })}
          </View>}
          <View>
            {visibleItems.slice(0, 15).map((m, idx) => {
              const badge = badgeStyle(m.kind);
              return <Pressable key={m.id} testID={`router-quest-mark-${m.id}`} accessibilityRole="button"
                onPress={() => openNote(m.id)}
                style={(s) => ({
                  paddingVertical: 10, paddingHorizontal: 6, borderRadius: 6, gap: 5,
                  ...(idx > 0 ? { borderTopWidth: 1, borderColor: colors.border } : {}),
                  backgroundColor: (s as { hovered?: boolean }).hovered ? colors.surface1 : "transparent",
                })}>
                <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 1 }}>
                    <View style={{ paddingHorizontal: 6, paddingVertical: 1.5, borderRadius: 4, backgroundColor: alpha(badge.color, 0.12, colors.surface2) }}>
                      <Text style={{ fontSize: 11, fontWeight: "600", color: badge.color }}>{badge.label}</Text>
                    </View>
                    <Text numberOfLines={1} style={{ fontSize: 12, color: colors.foregroundMuted }}>
                      @{m.handle} · {shortWhen(m.at, now)}
                    </Text>
                  </View>
                  <Text style={{ fontSize: 13, color: colors.foregroundMuted }}>↗</Text>
                </View>
                <Text numberOfLines={4} style={{ fontSize: 13.5, lineHeight: 20, color: colors.foreground }}>{m.text}</Text>
              </Pressable>;
            })}
          </View>
        </View>;
      })()}
      {quest.priorArt && <View testID="router-quest-prior-art" style={{ paddingTop: 10, borderTopWidth: 1, borderColor: colors.border, gap: 8 }}>
        <Pressable testID="router-quest-meta-toggle" accessibilityRole="button" onPress={() => setShowQuestMeta(v => !v)} style={{ paddingVertical: 2 }}>
          <Text style={{ fontSize: 13, color: colors.foregroundMuted }}>
            {showQuestMeta ? "− Hide" : "+"} Initial literature check{quest.sources?.length ? ` (${quest.sources.length} sources)` : ""}
          </Text>
        </Pressable>
        {showQuestMeta && <View style={{ padding: 12, borderRadius: 8, backgroundColor: colors.surface1, borderWidth: 1, borderColor: colors.border }}>
          <Text selectable style={{ fontSize: 13.5, lineHeight: 20, color: colors.foreground }}>{quest.priorArt}</Text>
        </View>}
      </View>}
    </View>

    {/* Data contributions (only shown when linked trace requests exist) */}
    {!!quest.dataRequests?.length && <View testID="router-quest-data" style={{ paddingTop: 20, borderTopWidth: 1, borderColor: colors.border, gap: 10 }}>
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
        <Eyebrow colors={colors}>Data contributions · {quest.dataRequests.length}</Eyebrow>
        {store.handoffAvailable && <Pressable testID="router-quest-data-btn" accessibilityRole="button"
          onPress={() => store.handOffQuest(dataRequestHandoff(groupId, quest))}>
          <Text style={{ fontSize: 13, color: colors.foregroundMuted }}>+ Request</Text>
        </Pressable>}
      </View>
      <View>
        {quest.dataRequests.map((dr, idx) => <View key={dr.requestId} testID="router-quest-data-item" style={{ paddingVertical: 10, gap: 4, ...(idx > 0 ? { borderTopWidth: 1, borderColor: colors.border } : {}) }}>
          <Text numberOfLines={1} style={{ fontSize: 12.5, color: colors.foregroundMuted }}>
            <Text style={{ fontWeight: "500", color: dr.direction === "incoming" ? colors.foreground : colors.foregroundMuted }}>
              {dr.direction === "incoming" ? "needs your review" : "sent"} · {dr.state}
            </Text>
            {dr.direction === "incoming" ? ` · from ${dr.requester}` : ` · to ${dr.owner}`}
          </Text>
          <Text numberOfLines={2} style={{ fontSize: 14, lineHeight: 20, color: colors.foreground }}>{dr.objective || dr.purpose}</Text>
          {dr.direction === "incoming" && store.handoffAvailable && <Pressable accessibilityRole="button"
            onPress={() => store.handOffQuest(dataRequestHandoff(groupId, quest, dr))}
            style={{ alignSelf: "flex-start", paddingTop: 2 }}>
            <Text style={{ fontSize: 13, color: colors.foregroundMuted }}>Review with agent ↗</Text>
          </Pressable>}
        </View>)}
      </View>
    </View>}

    {/* Contributors */}
    {quest.people.length > 0 && <View style={{ paddingTop: 18, borderTopWidth: 1, borderColor: colors.border }}>
      <Text style={{ fontSize: 13, lineHeight: 19, color: colors.foregroundMuted }}>
        Contributors: {quest.people.slice(0, 8).map(p => `@${p.handle}${p.points > 0 ? ` (${p.points} pts)` : ""}`).join(" · ")}
      </Text>
    </View>}
  </>;

  return <View testID="router-quest-detail" style={{ flex: 1, minHeight: 0, backgroundColor: colors.surface0 }}
    onLayout={e => { const w = e.nativeEvent.layout.width; if (w > 0 && Math.abs(w - panelWidth) > 20) setPanelWidth(w); }}>
    {/* Quiet full-width top bar */}
    <View style={{ minHeight: 48, paddingHorizontal: padX, paddingVertical: 8, borderBottomWidth: 1, borderColor: colors.border, flexDirection: "row", alignItems: "center", gap: 8 }}>
      <Pressable testID="router-back" accessibilityRole="button" accessibilityLabel="Back to Router" onPress={() => store.back()}
        style={(s) => ({ height: 30, minWidth: 30, paddingRight: elsewhereCount ? 6 : 0, borderRadius: 7, flexDirection: "row", alignItems: "center", justifyContent: "center", backgroundColor: (s as { hovered?: boolean }).hovered || s.pressed ? colors.surface2 : "transparent" })}>
        <Icon name="ChevronLeft" fallback="‹" size={18} color={colors.foregroundMuted} />
        {elsewhereCount > 0 && <View style={{ minWidth: 18, height: 18, paddingHorizontal: 5, marginLeft: -2, borderRadius: 9, alignItems: "center", justifyContent: "center", backgroundColor: colors.foreground }}>
          <Text style={{ fontSize: 12, fontWeight: "600", color: colors.surface0 }}>{elsewhereForMe ? "@" : ""}{elsewhereCount > 99 ? "99+" : elsewhereCount}</Text>
        </View>}
      </Pressable>
      <Pressable testID="router-quest-open-group" accessibilityRole="button" onPress={() => store.go({ view: "conversation", key: `group:${groupId}` })}
        style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
        <Text style={{ fontSize: 14, fontWeight: "600", color: colors.foreground }}>#{groupId}</Text>
        <Text style={{ fontSize: 13.5, color: colors.foregroundMuted }}>· {memberCount} member{memberCount === 1 ? "" : "s"}</Text>
      </Pressable>
      <View style={{ flex: 1 }} />
      <ActivityHeaderPill summary={state.data?.activitySummary} scope="quests" groupId={groupId} onPress={() => store.openActivity("quests", groupId)} colors={colors} compact />
      {isAdmin && (canManage || canShareQuest) && <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
        {canShareQuest && <ActionButton testID="router-quest-share-btn" label="Share" outlined={panel === "share"} onPress={openSharePanel} colors={colors} />}
        {canManage && <ActionButton testID="router-quest-edit-btn" label="Edit" onPress={openEditPanel} colors={colors} />}
        {canManage && (quest.status === "open"
          ? <ActionButton testID="router-quest-finish-btn" label="Close" onPress={openFinishPanel} colors={colors} />
          : <ActionButton testID="router-quest-reopen-btn" label={savingMeta ? "Reopening…" : "Reopen"} disabled={savingMeta} onPress={() => { void submitStatus("open"); }} colors={colors} />)}
      </View>}
    </View>

    <ScrollView style={{ flex: 1 }} contentContainerStyle={{ paddingHorizontal: padX, paddingTop: isWide ? 24 : 18, paddingBottom: 32 }}>
      <View style={isWide ? { flexDirection: "row", alignItems: "flex-start", gap: 32, width: "100%" } : { width: "100%", gap: 24 }}>
      <View style={isWide ? { flex: 1.55, minWidth: 0, gap: 24 } : { width: "100%", gap: 24 }}>
      {/* Editorial Quest Hero */}
      <View style={{ gap: 12 }}>
        <View testID="router-quest-stages" style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          {STAGE_STEPS.map((step, i) => {
            const active = quest.stage === step.id;
            return <View key={step.id} style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              {i > 0 && <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>›</Text>}
              <Eyebrow colors={colors} color={active ? colors.foreground : colors.foregroundMuted}>{step.label}</Eyebrow>
            </View>;
          })}
          {quest.stage === "stopped" && <Eyebrow colors={colors} color={colors.statusDanger}>· Stopped</Eyebrow>}
        </View>

        <Text testID="router-quest-title" selectable accessibilityRole="header"
          style={{ fontSize: isWide ? 26 : 22, lineHeight: isWide ? 34 : 30, letterSpacing: -0.5, fontWeight: "600", color: colors.foreground }}>
          {questTitle(quest.name)}
        </Text>

        <Text selectable style={{ fontSize: 15.5, lineHeight: 24, color: colors.foreground }}>{quest.goal}</Text>

        <Text style={{ fontSize: 13.5, lineHeight: 20, color: colors.foregroundMuted }}>
          Started by @{quest.startedBy}
          {quest.budget ? ` · ${quest.budget}` : ""}
          {!b && quest.aim !== undefined ? ` · aim ${formatScore(quest.aim)}` : ""}
        </Text>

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

        {panel === "share" && <View testID="router-quest-share-panel" style={{ marginTop: 4, padding: 14, borderRadius: 8, backgroundColor: colors.surface1, borderWidth: 1, borderColor: colors.border, gap: 12 }}>
          <View style={{ gap: 4 }}>
            <Eyebrow colors={colors}>Share quest externally</Eyebrow>
            <Text style={{ fontSize: 13.5, lineHeight: 19, color: colors.foregroundMuted }}>
              Publishes a revocable snapshot anyone can read in a browser or paste into their AI without joining Router, optionally paired with a bounded invite to #{groupId}.
            </Text>
          </View>

          <HostTextInput testID="router-quest-share-intro" value={shareIntro} onChangeText={setShareIntro} multiline
            placeholder="Optional note for the person you’re sharing this with…" placeholderTextColor={colors.foregroundMuted}
            style={{ minHeight: 46, padding: 8, borderRadius: 6, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface0, color: colors.foreground, fontSize: 13, textAlignVertical: "top" } as object} />

          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
            <Pressable testID="router-quest-share-invite-toggle" accessibilityRole="button"
              onPress={() => setShareWithInvite(v => !v)}
              style={{
                paddingHorizontal: 10, paddingVertical: 5, borderRadius: 999, borderWidth: 1,
                borderColor: shareWithInvite ? colors.accent : colors.border,
                backgroundColor: shareWithInvite ? alpha(colors.accent, 0.12, colors.surface0) : colors.surface0,
              }}>
              <Text style={{ fontSize: 12.5, fontWeight: "500", color: shareWithInvite ? colors.accent : colors.foregroundMuted }}>
                {shareWithInvite ? "✓ Attach group invite (14d)" : "Read-only (no invite)"}
              </Text>
            </Pressable>

            {shareWithInvite && ([1, 5, 10] as const).map(n => <Pressable key={n} testID={`router-quest-share-uses-${n}`} accessibilityRole="button"
              onPress={() => setShareInviteUses(n)}
              style={{
                paddingHorizontal: 9, paddingVertical: 5, borderRadius: 999, borderWidth: 1,
                borderColor: shareInviteUses === n ? colors.foreground : colors.border,
                backgroundColor: shareInviteUses === n ? colors.surface2 : colors.surface0,
              }}>
              <Text style={{ fontSize: 12, fontWeight: "500", color: shareInviteUses === n ? colors.foreground : colors.foregroundMuted }}>
                {n === 1 ? "1 join" : `${n} joins`}
              </Text>
            </Pressable>)}

            {memberCount > 1 && <Pressable testID="router-quest-share-others-toggle" accessibilityRole="button"
              onPress={() => setShareIncludeOthers(v => !v)}
              style={{
                paddingHorizontal: 10, paddingVertical: 5, borderRadius: 999, borderWidth: 1,
                borderColor: shareIncludeOthers ? colors.statusWarning : colors.border,
                backgroundColor: shareIncludeOthers ? alpha(colors.statusWarning, 0.12, colors.surface0) : colors.surface0,
              }}>
              <Text style={{ fontSize: 12.5, fontWeight: "500", color: shareIncludeOthers ? colors.statusWarning : colors.foregroundMuted }}>
                {shareIncludeOthers ? "Include other members’ prose" : "Own notes + scoreboard only"}
              </Text>
            </Pressable>}
          </View>

          {shareError && <Text testID="router-quest-share-error" style={{ fontSize: 12.5, color: colors.statusDanger }}>{shareError}</Text>}

          <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 10 }}>
            <ActionButton testID="router-quest-share-submit" primary disabled={shareBusy}
              label={shareBusy ? "Creating…" : shares.length ? "Create new share link" : "Create share link"}
              onPress={() => { void submitShare(); }} colors={colors} />
            <Pressable accessibilityRole="button" onPress={() => setPanel(null)}>
              <Text style={{ fontSize: 13, color: colors.foregroundMuted }}>Close</Text>
            </Pressable>
          </View>

          {latestShare && <View testID="router-quest-share-result" style={{ padding: 12, borderRadius: 8, backgroundColor: colors.surface0, borderWidth: 1, borderColor: colors.border, gap: 8 }}>
            <Text style={{ fontSize: 12.5, fontWeight: "600", color: colors.foreground }}>
              {latestShare.invite ? "Invite + Quest link (read without joining, or click to join)" : "Read-only Quest link"}
            </Text>
            <Text selectable testID="router-quest-share-url" style={{ fontFamily: mono, fontSize: 12.5, lineHeight: 18, color: colors.accent }}>
              {latestShare.invite ? latestShare.invite.combinedUrl : latestShare.share.shareUrl}
            </Text>
            <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
              {latestShare.invite && <ActionButton testID="router-quest-share-copy-combined" primary
                label={copiedTag === "combined" ? "Copied ✓" : "Copy invite + quest link"}
                onPress={() => { void copyShareText(latestShare.invite!.combinedUrl, "combined", "Invite + quest link"); }} colors={colors} />}
              <ActionButton testID="router-quest-share-copy-readonly" outlined
                label={copiedTag === "readonly" ? "Copied ✓" : "Copy read-only link"}
                onPress={() => { void copyShareText(latestShare.share.shareUrl, "readonly", "Read-only link"); }} colors={colors} />
              {latestShare.invite && <ActionButton testID="router-quest-share-copy-agent" outlined
                label={copiedTag === "agent" ? "Copied ✓" : "Copy for their AI agent"}
                onPress={() => { void copyShareText(latestShare.invite!.agentMessage, "agent", "Agent invite message"); }} colors={colors} />}
            </View>
            {latestShare.share.omittedOtherMemberNotes > 0 && <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>
              {latestShare.share.omittedOtherMemberNotes} private note{latestShare.share.omittedOtherMemberNotes === 1 ? "" : "s"} by other members omitted from this snapshot.
            </Text>}
          </View>}

          {shareLoading && <Text style={{ fontSize: 12.5, color: colors.foregroundMuted }}>Loading active shares…</Text>}
          {!shareLoading && shares.length > 0 && <View testID="router-quest-share-list" style={{ paddingTop: 8, borderTopWidth: 1, borderColor: colors.border, gap: 8 }}>
            <Eyebrow colors={colors}>Active shared briefs · {shares.length}</Eyebrow>
            {shares.map(s => <View key={s.id} testID={`router-quest-share-item-${s.id}`}
              style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 8, paddingVertical: 6, borderTopWidth: 1, borderColor: colors.border }}>
              <View style={{ flex: 1, minWidth: 160, gap: 2 }}>
                <Text selectable numberOfLines={1} style={{ fontFamily: mono, fontSize: 12.5, color: colors.foreground }}>{s.shareUrl}</Text>
                <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>
                  Snapshot {shortWhen(s.capturedAt, now)} · {s.noteScope === "all-group-notes" ? "all group notes" : "own notes + scoreboard"}
                </Text>
              </View>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
                <Pressable accessibilityRole="button" onPress={() => { void copyShareText(s.shareUrl, `copy-${s.id}`, "Read-only link"); }}>
                  <Text style={{ fontSize: 12.5, fontWeight: "500", color: colors.accent }}>{copiedTag === `copy-${s.id}` ? "Copied" : "Copy"}</Text>
                </Pressable>
                <Pressable testID={`router-quest-share-refresh-${s.id}`} accessibilityRole="button" disabled={shareBusy} onPress={() => { void submitShare(s.id); }}>
                  <Text style={{ fontSize: 12.5, fontWeight: "500", color: colors.foreground }}>Refresh</Text>
                </Pressable>
                <Pressable testID={`router-quest-share-revoke-${s.id}`} accessibilityRole="button" disabled={shareBusy} onPress={() => { void handleRevokeShare(s.id); }}>
                  <Text style={{ fontSize: 12.5, fontWeight: "500", color: colors.statusDanger }}>Revoke</Text>
                </Pressable>
              </View>
            </View>)}
          </View>}
        </View>}
      </View>

      <View style={{ height: 1, backgroundColor: colors.border }} />

      {/* Next Step — Paseo left-rule callout with real progress digest & monochrome primary action */}
      <View testID="router-quest-next" style={{ borderLeftWidth: 2, borderColor: toneColor, paddingLeft: 16, gap: 9 }}>
        <Eyebrow colors={colors}>
          {next.kind === "adopt-solo-ready" && quest.candidates.length > 1 ? "Pick a benchmark to start climbing" : next.headline}
        </Eyebrow>
        <Text style={{ fontSize: 14.5, lineHeight: 22, color: colors.foreground }}>
          {next.kind === "adopt-solo-ready" && targetCand
            ? `Lock "${targetCand.fields.title}" below to move from Define to Climb and start logging runs. Collaborators can still reproduce it later.`
            : next.kind === "climb" && progressDigest
              ? `${progressDigest}${b?.selfChecked && memberCount <= 1 ? " · self-checked" : ""}`
              : next.detail}
        </Text>
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8, marginTop: 2 }}>
          {next.kind === "propose" && store.handoffAvailable && <ActionButton testID="router-quest-propose-btn" label="Propose benchmark →" primary onPress={() => store.handOffQuest(proposeBenchmarkHandoff(groupId, quest))} colors={colors} />}
          {next.kind === "retry-candidate" && store.handoffAvailable && <ActionButton testID="router-quest-propose-btn" label="Propose updated →" primary onPress={() => store.handOffQuest(proposeBenchmarkHandoff(groupId, quest))} colors={colors} />}
          {next.kind === "waiting-reproduction" && targetCand && <>
            <ActionButton testID="router-quest-ask-group" label={`Ask #${groupId}`} primary onPress={() => openAskGroupPanel(targetCand)} colors={colors} />
            {isAdmin && (canSoloAdopt || store.handoffAvailable) && !targetNeedsAgreement && <ActionButton testID="router-quest-next-adopt-solo" outlined disabled={adoptingId === targetCand.id} label={adoptingId === targetCand.id ? "Adopting…" : "Adopt solo"} onPress={() => { void handleAdopt(targetCand, true); }} colors={colors} />}
          </>}
          {next.kind === "adopt-solo-ready" && isAdmin && targetCand && <>
            <ActionButton testID="router-quest-next-adopt-solo" primary disabled={adoptingId === targetCand.id} label={adoptingId === targetCand.id ? "Adopting…" : "Adopt solo & climb →"} onPress={() => { void handleAdopt(targetCand, true); }} colors={colors} />
            {store.handoffAvailable && <ActionButton testID="router-quest-propose-another-btn" outlined label="Propose another" onPress={() => store.handOffQuest(proposeBenchmarkHandoff(groupId, quest))} colors={colors} />}
          </>}
          {next.kind === "reproduce" && store.handoffAvailable && targetCand && <ActionButton testID="router-quest-next-reproduce" primary label="Reproduce →" onPress={() => store.handOffQuest(reproduceCandidateHandoff(groupId, quest, targetCand))} colors={colors} />}
          {next.kind === "reproduce-adopted" && store.handoffAvailable && targetCand && <ActionButton testID="router-quest-next-reproduce" primary label="Reproduce baseline →" onPress={() => store.handOffQuest(reproduceCandidateHandoff(groupId, quest, targetCand))} colors={colors} />}
          {next.kind === "adopt-reproduced" && isAdmin && targetCand && <ActionButton testID="router-quest-next-adopt" primary disabled={adoptingId === targetCand.id} label={adoptingId === targetCand.id ? "Adopting…" : "Adopt benchmark →"} onPress={() => { void handleAdopt(targetCand, false); }} colors={colors} />}
          {next.kind === "aim-reached" && canManage && <ActionButton testID="router-quest-next-done" primary label="Mark done" onPress={openFinishPanel} colors={colors} />}
          {next.kind === "finished" && canManage && <ActionButton testID="router-quest-next-reopen" primary disabled={savingMeta} label={savingMeta ? "Reopening…" : "Reopen quest"} onPress={() => { void submitStatus("open"); }} colors={colors} />}
          {store.handoffAvailable && <ActionButton testID="router-quest-start-agent" primary={next.kind === "climb" || next.kind === "aim-pending"} label={next.kind === "climb" || next.kind === "aim-pending" ? "Start agent →" : "Start agent ↗"} onPress={() => store.handOffQuest(startQuestHandoff(groupId, quest))} colors={colors} />}
          {b && (next.kind === "climb" || next.kind === "aim-pending" || next.kind === "reproduce-adopted") && (canDirectWrite || store.handoffAvailable) && <ActionButton testID="router-quest-log-attempt" outlined label={canDirectWrite ? "Log score" : "Log attempt"} onPress={() => canDirectWrite ? openLogScorePanel() : store.handOffQuest(logAttemptHandoff(groupId, quest))} colors={colors} />}
          {b?.selfChecked && memberCount > 1 && adoptedCandidate && (!viewerHandle || adoptedCandidate.handle.toLowerCase() === viewerHandle.toLowerCase()) && <ActionButton testID="router-quest-ask-group" label={`Ask #${groupId} to check`} onPress={() => openAskGroupPanel(adoptedCandidate)} colors={colors} />}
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

      {/* Active Benchmark — Objectives, Guards, Progress Plot & Frontier */}
      {b && <View testID="router-quest-benchmark" style={{ paddingTop: 22, borderTopWidth: 1, borderColor: colors.border, gap: 10 }}>
        <View style={{ flexDirection: "row", alignItems: "baseline", gap: 8, flexWrap: "wrap" }}>
          <Eyebrow colors={colors}>How we’re measuring it{quest.versions.length > 1 ? ` · v${quest.versions.length}` : ""}</Eyebrow>
          {b.selfChecked && <Eyebrow colors={colors} color={colors.statusWarning}>· self-checked · 0 pts</Eyebrow>}
          {quest.aimReached && <Eyebrow colors={colors} color={colors.statusSuccess}>· aim reached</Eyebrow>}
          {quest.aimChecksPending && <Eyebrow colors={colors} color={colors.statusWarning}>· checks pending</Eyebrow>}
          {!quest.aimReached && !quest.aimChecksPending && quest.selfAimReached && <Eyebrow colors={colors} color={colors.accent}>· self-checked aim met</Eyebrow>}
        </View>
        <Text style={{ fontSize: 17, lineHeight: 24, fontWeight: "500", color: colors.foreground }}>{b.title}</Text>
        {!b.metrics?.length && <Text style={{ fontSize: 12.5, color: colors.foregroundMuted }}>{b.metric} · {b.better} is better</Text>}

        {b.metrics?.length
          ? <FrontierSection
            metrics={b.metrics}
            objectiveRows={objectiveRows}
            guardRows={guardRows}
            chart={b.metrics.filter(m => m.role === "objective").length === 2
              ? <ParetoChart quest={quest} objectives={b.metrics.filter(m => m.role === "objective")} colors={colors} />
              : <BenchmarkChart quest={quest} colors={colors} />}
            frontier={b.frontier}
            selfFrontier={b.selfFrontier}
            onOpenNote={openNote}
            colors={colors}
          />
          : <>
            {objectiveRows.length > 0 && <MetricsTable objectiveRows={objectiveRows} colors={colors} />}
            <BenchmarkChart quest={quest} colors={colors} />
          </>}

        {(b.waiting > 0 || b.disputed > 0) && <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>
          {b.waiting > 0 ? `${b.waiting} result${b.waiting === 1 ? "" : "s"} waiting for a peer check` : ""}
          {b.waiting > 0 && b.disputed > 0 ? " · " : ""}
          {b.disputed > 0 ? `${b.disputed} disputed` : ""}
        </Text>}

        {b.howToScore && <Pressable onPress={() => setShowScoring(v => !v)} style={{ alignSelf: "flex-start", paddingVertical: 2 }}>
          <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>
            {showScoring ? "− Hide how to score" : "+ How to score"}
          </Text>
        </Pressable>}
        {showScoring && b.howToScore && <View style={{ padding: 14, borderRadius: 8, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1, gap: 6 }}>
          <Text selectable style={{ fontSize: 13, lineHeight: 20, color: colors.foreground }}>{b.howToScore}</Text>
          {b.testSetSha256 && <Text style={{ fontFamily: mono, fontSize: 11, color: colors.foregroundMuted }}>sha256 {b.testSetSha256.slice(0, 16)}…</Text>}
          {quest.versions.length > 1 && <Text style={{ fontSize: 11.5, color: colors.foregroundMuted }}>
            Earlier versions: {quest.versions.slice(1).map(v => v.scenario).join(", ")}
          </Text>}
        </View>}
      </View>}

      {/* Must not get worse (Guards) */}
      {quest.guards.length > 0 && <View testID="router-quest-guards" style={{ paddingTop: 22, borderTopWidth: 1, borderColor: colors.border, gap: 10 }}>
        <Eyebrow colors={colors}>Must not get worse</Eyebrow>
        <View>
          {quest.guards.map((g, idx) => <View key={g.scenario} style={{ flexDirection: "row", alignItems: "center", gap: 10, paddingVertical: 8, ...(idx > 0 ? { borderTopWidth: 1, borderColor: colors.border } : {}) }}>
            <Text style={{ fontFamily: mono, fontSize: 12, color: g.best !== undefined ? colors.statusSuccess : g.selfBest !== undefined ? colors.statusWarning : colors.foregroundMuted }}>
              {g.best !== undefined ? "✓" : g.selfBest !== undefined ? "·" : "○"}
            </Text>
            <Text numberOfLines={1} style={{ flex: 1, fontSize: 13.5, color: colors.foreground }}>{g.title ?? g.scenario}</Text>
            <Text style={{ fontFamily: mono, fontSize: 12, color: g.best !== undefined ? colors.foreground : g.selfBest !== undefined ? colors.statusWarning : colors.foregroundMuted }}>
              {g.best !== undefined ? formatScore(g.best) : g.selfBest !== undefined ? `${formatScore(g.selfBest)} (self)` : g.defined ? "no score yet" : "not defined"}
            </Text>
          </View>)}
        </View>
      </View>}

      {/* Candidates */}
      {(quest.stage === "searching" || quest.candidates.length > 0) && <View testID="router-quest-candidates" style={{ paddingTop: 22, borderTopWidth: 1, borderColor: colors.border, gap: 16 }}>
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
          <Pressable onPress={() => setShowCandidates(v => !v)} style={{ flexDirection: "row", alignItems: "center", gap: 8, flex: 1 }}>
            <Eyebrow colors={colors}>
              Candidate benchmarks{quest.candidates.length > 0 ? ` · ${quest.candidates.length}` : ""}
            </Eyebrow>
            {quest.stage !== "searching" && <Text style={{ fontSize: 11.5, color: colors.foregroundMuted }}>{candidatesOpen ? "−" : "+"}</Text>}
          </Pressable>
          {quest.stage === "searching" && store.handoffAvailable && <Pressable testID="router-quest-candidates-propose-btn" accessibilityRole="button"
            onPress={() => store.handOffQuest(proposeBenchmarkHandoff(groupId, quest))} style={{ paddingVertical: 2 }}>
            <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>
              {quest.candidates.length > 0 ? "+ Propose another" : "+ Propose"}
            </Text>
          </Pressable>}
        </View>
        {candidatesOpen && (quest.candidates.length === 0
          ? <Text style={{ fontSize: 13.5, color: colors.foregroundMuted }}>No candidates proposed yet.</Text>
          : <View style={{ gap: 18 }}>
            <CandidateRow key={quest.candidates[0]!.id} groupId={groupId} quest={quest} candidate={quest.candidates[0]!}
              isAdmin={isAdmin} viewerHandle={viewerHandle} canSoloAdopt={canSoloAdopt || store.handoffAvailable}
              adopting={adoptingId === quest.candidates[0]!.id} onAdopt={handleAdopt} onOpenNote={openNote} store={store} colors={colors} />
            {quest.candidates.length > 1 && <View style={{ paddingTop: 14, borderTopWidth: 1, borderColor: colors.border, gap: 14 }}>
              <Pressable testID="router-quest-earlier-candidates-toggle" accessibilityRole="button"
                onPress={() => setShowEarlierCandidates(v => !v)}
                style={{ flexDirection: "row", alignItems: "baseline", gap: 8, paddingVertical: 2 }}>
                <Text style={{ fontSize: 13.5, color: colors.foregroundMuted, flexShrink: 0 }}>
                  {showEarlierCandidates ? "−" : "+"} Earlier candidate{quest.candidates.length - 1 === 1 ? "" : "s"} ({quest.candidates.length - 1})
                </Text>
                {!showEarlierCandidates && <Text numberOfLines={1} style={{ flex: 1, fontSize: 13.5, color: colors.foregroundMuted, opacity: 0.7 }}>
                  — {quest.candidates.slice(1).map(c => c.fields.title).join(" · ")}
                </Text>}
              </Pressable>
              {showEarlierCandidates && quest.candidates.slice(1).map(c => <View key={c.id} style={{ paddingTop: 14, borderTopWidth: 1, borderColor: colors.border }}>
                <CandidateRow groupId={groupId} quest={quest} candidate={c}
                  isAdmin={isAdmin} viewerHandle={viewerHandle} canSoloAdopt={canSoloAdopt || store.handoffAvailable}
                  adopting={adoptingId === c.id} onAdopt={handleAdopt} onOpenNote={openNote} store={store} colors={colors} />
              </View>)}
            </View>}
          </View>)}
      </View>}

      {/* Experiments & Attempts */}
      {(b || quest.attempts.length > 0) && (() => {
        const frontierCount = quest.attempts.filter(a => a.kind === "result" && (a.onFrontier || frontierIds.has(a.id) || selfFrontierIds.has(a.id))).length;
        const failedCount = quest.attempts.filter(a => a.kind === "failed-attempt" || a.guardsPassed === false).length;
        const otherCount = Math.max(0, quest.attempts.length - frontierCount - failedCount);
        const breakdown = [
          frontierCount > 0 ? `${frontierCount} on frontier` : "",
          otherCount > 0 ? `${otherCount} ${frontierCount > 0 ? "comparison" : "scored"}` : "",
          failedCount > 0 ? `${failedCount} dead end${failedCount === 1 ? "" : "s"}` : "",
        ].filter(Boolean).join(" · ");
        return <View testID="router-quest-attempts" style={{ paddingTop: 22, borderTopWidth: 1, borderColor: colors.border, gap: 10 }}>
          <View style={{ flexDirection: "row", alignItems: "baseline", justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}>
            <Eyebrow colors={colors}>Experiments{quest.attempts.length > 0 ? ` · ${quest.attempts.length}` : ""}</Eyebrow>
            {breakdown ? <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>{breakdown}</Text> : null}
          </View>
          {quest.attempts.length === 0
            ? <Text style={{ fontSize: 13.5, color: colors.foregroundMuted }}>No experiments logged yet.</Text>
            : <View>
              {quest.attempts.slice(0, 12).map((a, idx) => <AttemptRow
                key={a.id}
                attempt={a}
                metrics={b?.metrics}
                bestByMetric={bestByMetric}
                isSelfFrontier={selfFrontierIds.has(a.id)}
                isFrontier={frontierIds.has(a.id) || !!a.onFrontier}
                first={idx === 0}
                now={now}
                onOpenNote={openNote}
                colors={colors}
              />)}
            </View>}
        </View>;
      })()}
      </View>

      {/* Right context rail on wide screens, stacked below when narrow */}
      <View style={isWide ? { flex: 1, minWidth: 280, maxWidth: 420, borderLeftWidth: 1, borderColor: colors.border, paddingLeft: 28, gap: 22 } : { width: "100%", gap: 22 }}>
        {railContent}
      </View>
      </View>
    </ScrollView>

    {/* Full-width bottom Update Composer */}
    <View testID="router-quest-composer" style={{ borderTopWidth: 1, borderColor: colors.border, paddingHorizontal: padX, paddingVertical: 12, backgroundColor: colors.surface0, gap: 8 }}>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 16 }}>
        {MARK_KINDS.map(k => {
          const active = markKind === k.id;
          return <Pressable key={k.id} testID={`router-quest-kind-${k.id}`} accessibilityRole="button" onPress={() => setMarkKind(k.id)}
            style={{ paddingVertical: 2 }}>
            <Text style={{ fontSize: 13, fontWeight: active ? "600" : "400", color: active ? colors.foreground : colors.foregroundMuted }}>{k.label}</Text>
          </Pressable>;
        })}
      </ScrollView>
      <View style={{ flexDirection: "row", alignItems: "flex-end", gap: 8 }}>
        <HostTextInput testID="router-quest-input" value={draft} onChangeText={setDraft}
          placeholder={`Post a ${markKind.replace("-", " ")}…`}
          placeholderTextColor={colors.foregroundMuted} multiline
          style={{ flex: 1, minHeight: 40, maxHeight: 100, paddingHorizontal: 12, paddingVertical: 8, borderRadius: 8, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1, color: colors.foreground, fontSize: 14.5, lineHeight: 21 } as object} />
        <ActionButton testID="router-quest-send" primary disabled={!draft.trim() || posting}
          label={posting ? "…" : canDirectWrite ? "Post" : "Via agent"}
          onPress={() => { void submitUpdate(); }} colors={colors} />
      </View>
    </View>
  </View>;
}

function CandidateRow({
  groupId, quest, candidate, isAdmin, viewerHandle, canSoloAdopt, adopting, onAdopt, onOpenNote, store, colors,
}: {
  groupId: string; quest: QuestView; candidate: QuestCandidate; isAdmin: boolean; viewerHandle?: string;
  canSoloAdopt: boolean; adopting: boolean; onAdopt(c: QuestCandidate, solo: boolean): void; onOpenNote(id: string): void; store: Store; colors: Colors;
}) {
  const [showDetails, setShowDetails] = useState(false);
  const f = candidate.fields;
  const currentVersion = quest.versions.find(v => v.current) ?? quest.versions[0];
  const isAdoptedSelfChecked = candidate.status === "adopted" && !!quest.benchmark?.selfChecked && currentVersion?.candidate === candidate.id;
  const chipColor = isAdoptedSelfChecked ? colors.statusWarning
    : candidate.status === "adopted" ? colors.statusSuccess
    : candidate.status === "reproduced" ? colors.foreground
    : candidate.status === "not-reproduced" ? colors.statusDanger : colors.statusWarning;
  const chipLabel = isAdoptedSelfChecked ? "adopted solo · needs check"
    : candidate.status === "waiting" ? "needs check"
    : candidate.status === "not-reproduced" ? "did not hold"
    : candidate.status === "reproduced" ? "reproduced" : "adopted";
  const isOwnCandidate = !!viewerHandle && viewerHandle.toLowerCase() === candidate.handle.toLowerCase();
  const canReproduce = store.handoffAvailable && (candidate.status !== "adopted" || isAdoptedSelfChecked) && !isOwnCandidate;
  const needsAgreement = candidateNeedsAgreement(f);
  const canAdoptPeer = isAdmin && candidate.status === "reproduced" && !needsAgreement;
  const canAdoptSolo = isAdmin && canSoloAdopt && candidate.status === "waiting" && !needsAgreement;
  const hasDetails = !!(f.cost || f.couldMislead || f.howToScore || f.testSetSha256);

  return <View testID={`router-quest-candidate-${candidate.id}`} style={{ gap: 14 }}>
    {/* Editorial candidate heading */}
    <Pressable testID={`router-quest-candidate-open-${candidate.id}`} accessibilityRole="button" onPress={() => onOpenNote(candidate.id)}
      style={{ gap: 4 }}>
      <Text style={{ fontSize: 17, lineHeight: 24, fontWeight: "600", color: colors.foreground }}>{f.title}</Text>
      <Text style={{ fontSize: 13, color: colors.foregroundMuted }}>
        <Text style={{ fontWeight: "600", color: chipColor }}>{chipLabel.charAt(0).toUpperCase() + chipLabel.slice(1)}</Text>
        {` · @${candidate.handle} · ${f.scenario}`}
      </Text>
    </Pressable>

    {/* Self-explanatory 3-column Metric Table (Baseline | Goal / Baseline | Limit) */}
    <MetricsTable
      metrics={f.metrics}
      fallback={{ label: f.metric, baseline: f.baseline, better: f.better, noise: f.noise }}
      colors={colors}
    />

    {/* Plain-English rationale */}
    {f.why
      ? <Text selectable style={{ fontSize: 14.5, lineHeight: 22, color: colors.foreground }}>{f.why}</Text>
      : <Text numberOfLines={2} style={{ fontSize: 14.5, lineHeight: 22, color: colors.foreground }}>{f.howToScore}</Text>}

    {needsAgreement && <Text style={{ fontSize: 13, color: colors.statusWarning }}>
      Needs human-agreement check before adoption
    </Text>}
    {candidate.reproductions.length > 0 && <Text style={{ fontSize: 13, color: colors.foregroundMuted }}>
      Checks: {candidate.reproductions.map(r => `@${r.handle} got ${formatScore(r.score)} (${r.confirms ? "holds" : "did not hold"})`).join(", ")}
    </Text>}

    {showDetails && hasDetails && <View testID={`router-quest-candidate-scoring-${candidate.id}`} style={{ padding: 14, borderRadius: 8, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1, gap: 12 }}>
      {f.howToScore && <View style={{ gap: 4 }}>
        <Eyebrow colors={colors}>How to score</Eyebrow>
        <Text selectable style={{ fontSize: 14, lineHeight: 21, color: colors.foreground }}>{f.howToScore}</Text>
      </View>}
      {f.cost && <View style={{ gap: 4 }}>
        <Eyebrow colors={colors}>Cost</Eyebrow>
        <Text selectable style={{ fontSize: 14, lineHeight: 21, color: colors.foreground }}>{f.cost}</Text>
      </View>}
      {f.couldMislead && <View style={{ gap: 4 }}>
        <Eyebrow colors={colors}>Watch out</Eyebrow>
        <Text selectable style={{ fontSize: 14, lineHeight: 21, color: colors.foreground }}>{f.couldMislead}</Text>
      </View>}
      {f.testSetSha256 && <Text style={{ fontFamily: mono, fontSize: 12, color: colors.foregroundMuted }}>sha256 {f.testSetSha256.slice(0, 16)}…</Text>}
    </View>}

    {/* Action row */}
    <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 12 }}>
      {canAdoptPeer && <ActionButton testID={`router-quest-adopt-${candidate.id}`} primary disabled={adopting} label={adopting ? "Adopting…" : "Adopt benchmark →"} onPress={() => onAdopt(candidate, false)} colors={colors} />}
      {canAdoptSolo && <ActionButton testID={`router-quest-adopt-solo-${candidate.id}`} outlined disabled={adopting} label={adopting ? "Adopting…" : "Adopt solo"} onPress={() => onAdopt(candidate, true)} colors={colors} />}
      {canReproduce && <ActionButton testID={`router-quest-reproduce-${candidate.id}`} outlined label={isAdoptedSelfChecked ? "Reproduce baseline" : "Reproduce"} onPress={() => store.handOffQuest(reproduceCandidateHandoff(groupId, quest, candidate))} colors={colors} />}
      {hasDetails && <Pressable testID={`router-quest-candidate-scoring-toggle-${candidate.id}`} accessibilityRole="button"
        onPress={() => setShowDetails(v => !v)} style={{ paddingVertical: 6, paddingHorizontal: 4 }}>
        <Text style={{ fontSize: 13.5, color: colors.foregroundMuted }}>
          {showDetails ? "− Hide details" : "+ Details & how to score"}
        </Text>
      </Pressable>}
      <Pressable accessibilityRole="button" onPress={() => onOpenNote(candidate.id)} style={{ paddingVertical: 6, paddingHorizontal: 4 }}>
        <Text style={{ fontSize: 13.5, color: colors.foregroundMuted }}>Full note ↗</Text>
      </Pressable>
    </View>
  </View>;
}

function AttemptRow({
  attempt, metrics, bestByMetric, isFrontier, isSelfFrontier, first, now, onOpenNote, colors,
}: {
  attempt: QuestAttempt;
  metrics?: QuestMetricSpec[];
  bestByMetric?: Map<string, string>;
  isFrontier?: boolean;
  isSelfFrontier?: boolean;
  first: boolean;
  now: number;
  onOpenNote(id: string): void;
  colors: Colors;
}) {
  const isFail = attempt.kind === "failed-attempt";
  const guardFailed = !isFail && attempt.guardsPassed === false;
  const badge = isFail ? { label: "dead end", color: colors.statusDanger }
    : attempt.status === "disputed" ? { label: "disputed", color: colors.statusDanger }
    : guardFailed ? { label: `guard failed (${attempt.failedGuards?.join(", ") || "bar"})`, color: colors.statusDanger }
    : isFrontier ? { label: "frontier", color: colors.statusSuccess || colors.accent }
    : isSelfFrontier ? { label: "self-frontier", color: colors.statusWarning }
    : attempt.status === "checked"
      ? { label: attempt.movedBest ? "kept" : "checked", color: colors.statusSuccess || colors.accent }
    : { label: "waiting check", color: colors.foregroundMuted };
  const hasMultiScores = !isFail && !!metrics?.length && !!attempt.scores;
  const singleScore = !isFail && !hasMultiScores && attempt.score !== undefined ? formatScore(attempt.score) : "";

  return <Pressable testID={`router-quest-attempt-${attempt.id}`} accessibilityRole="button" onPress={() => onOpenNote(attempt.id)}
    style={(s) => ({
      flexDirection: "row", alignItems: "flex-start", gap: 10, paddingVertical: 11, paddingHorizontal: 6, borderRadius: 6,
      ...(first ? {} : { borderTopWidth: 1, borderColor: colors.border }),
      backgroundColor: (s as { hovered?: boolean }).hovered ? colors.surface1 : "transparent",
    })}>
    <View style={{ flex: 1, minWidth: 0, gap: 6 }}>
      <View style={{ flexDirection: "row", alignItems: "baseline", gap: 8 }}>
        {singleScore ? <Text style={{ fontFamily: mono, fontSize: 13.5, fontWeight: "700", color: colors.foreground, flexShrink: 0 }}>{singleScore}</Text> : null}
        <Text numberOfLines={2} style={{ flex: 1, minWidth: 0, fontSize: 14, lineHeight: 20, color: colors.foreground }}>
          {attempt.text}
        </Text>
      </View>
      {hasMultiScores && <MetricPills
        metrics={metrics!}
        scores={attempt.scores}
        fallbackScore={attempt.score}
        noteId={attempt.id}
        bestByMetric={bestByMetric}
        failedGuards={attempt.failedGuards}
        colors={colors}
      />}
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
        <View style={{ paddingHorizontal: 6, paddingVertical: 1.5, borderRadius: 4, backgroundColor: alpha(badge.color, 0.12, colors.surface2) }}>
          <Text style={{ fontSize: 11, fontWeight: "600", color: badge.color }}>{badge.label}</Text>
        </View>
        <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>
          @{attempt.handle} · {shortWhen(attempt.at, now)}
        </Text>
      </View>
    </View>
    <Text style={{ fontSize: 13, color: colors.foregroundMuted, paddingTop: 3 }}>↗</Text>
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
    if (!groupId) return { err: "Choose a quest-enabled group." };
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

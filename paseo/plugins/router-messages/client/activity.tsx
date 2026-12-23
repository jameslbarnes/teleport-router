import { createElement, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Platform, Pressable, ScrollView, Text, View, type LayoutChangeEvent } from "react-native";
import type {
  ActivityBadge, ActivityDayBucket, ActivityLeaderRow, ActivityScope, ActivityScopeSummary, ActivitySummary, ActivityView, ActivityWindow,
} from "../shared/contracts.js";
import { alpha, initials, tint, type Colors } from "./format.js";
import { newElsewhere, type State, type Store } from "./store.js";

const mono = Platform.OS === "ios" ? "Menlo" : Platform.OS === "android" ? "monospace" : "ui-monospace, SFMono-Regular, Consolas, monospace";

function fmtNum(n: number): string {
  return Number.isInteger(n) ? String(n) : n.toFixed(1);
}

function pickScopeSummary(summary: ActivitySummary, scope: ActivityScope, groupId?: string): ActivityScopeSummary {
  if (scope === "public") return summary.public;
  if (scope === "quests") return summary.quests;
  if (scope === "groups") return (groupId && summary.byGroup[groupId]) || summary.groups;
  return summary.overall;
}

function formatDeltaRatio(score: number, priorScore: number, deltaPct: number): string {
  if (deltaPct >= 200 && priorScore > 0) {
    const ratio = score / priorScore;
    return `${ratio >= 10 ? Math.round(ratio) : ratio.toFixed(1)}×`;
  }
  return `${deltaPct}%`;
}

function deltaChip(s: { score: number; priorScore: number; deltaAbs: number; deltaPct: number | null }, streakDays: number, colors: Colors): { text: string; color: string; spoken: string } {
  if (s.deltaPct !== null && s.deltaPct > 0) {
    const mag = formatDeltaRatio(s.score, s.priorScore, s.deltaPct);
    return { text: `↑${mag}`, color: colors.statusSuccess, spoken: `up ${mag} vs prior week` };
  }
  if (s.deltaPct !== null && s.deltaPct < 0) {
    return { text: `↓${Math.abs(s.deltaPct)}%`, color: colors.foregroundMuted, spoken: `down ${Math.abs(s.deltaPct)}% vs prior week` };
  }
  if (s.deltaPct === null && s.deltaAbs > 0) {
    return { text: `+${fmtNum(s.deltaAbs)}`, color: colors.statusSuccess, spoken: `+${fmtNum(s.deltaAbs)} pts this week` };
  }
  if (streakDays > 0) {
    return { text: `${streakDays}d`, color: colors.statusWarning, spoken: `${streakDays}-day streak` };
  }
  return { text: "0", color: colors.foregroundMuted, spoken: "steady vs prior week" };
}

/**
 * Compact top-right corner telemetry pill: shows at a glance how active you've been
 * vs. others (#rank), vs. yourself (trend or streak), and how many milestone badges
 * you've earned (with a subtle dot when a new badge unlocked).
 */
export function ActivityHeaderPill({
  summary,
  scope = "all",
  groupId,
  onPress,
  colors,
  compact = false,
}: {
  summary?: ActivitySummary;
  scope?: ActivityScope;
  groupId?: string;
  onPress(): void;
  colors: Colors;
  compact?: boolean;
}) {
  if (!summary) return null;
  const scoped = pickScopeSummary(summary, scope, groupId);
  const delta = deltaChip(scoped, summary.streakDays, colors);
  const hasNew = summary.newBadges.length > 0;
  const rankText = scoped.participants > 1
    ? (compact ? `#${scoped.rank}` : `#${scoped.rank}/${scoped.participants}`)
    : `${fmtNum(scoped.score)}p`;
  const scopeName = scope === "public"
    ? "Public Router"
    : scope === "quests"
      ? "Quests"
      : scope === "groups"
        ? (groupId ? `#${groupId}` : "Groups")
        : "All Router";
  const peerSpoken = scoped.participants > 1
    ? `#${scoped.rank} of ${scoped.participants} vs others`
    : `${fmtNum(scoped.score)} pts (solo)`;
  const badgeSpoken = `${summary.badgesEarned} of ${summary.badgesTotal} badges${hasNew ? ` (${summary.newBadges.length} new)` : ""}`;
  const fullLabel = `${scopeName} (7d): ${peerSpoken} · ${delta.spoken}${summary.streakDays > 0 ? ` · ${summary.streakDays}d streak` : ""} · ${badgeSpoken}. Open leaderboard & badges.`;

  return <Pressable
    testID="router-activity-pill"
    accessibilityRole="button"
    accessibilityLabel={fullLabel}
    onPress={onPress}
    {...(Platform.OS === "web" ? { title: fullLabel } as object : {})}
    style={(s) => ({
      height: 26,
      paddingHorizontal: 7,
      borderRadius: 7,
      flexDirection: "row",
      alignItems: "center",
      gap: 5,
      flexShrink: 0,
      borderWidth: 1,
      borderColor: hasNew ? alpha(colors.accent, 0.75, colors.border) : colors.border,
      backgroundColor: (s as { hovered?: boolean }).hovered || s.pressed ? colors.surface2 : colors.surface1,
    })}
  >
    <Text testID="router-activity-pill-rank" style={{ fontFamily: mono, fontSize: 11.5, fontWeight: "700", color: scoped.rank === 1 && scoped.score > 0 ? colors.accent : colors.foreground }}>
      {rankText}
    </Text>
    <Text style={{ fontSize: 10.5, color: colors.border }}>·</Text>
    <Text testID="router-activity-pill-delta" style={{ fontFamily: mono, fontSize: 11.5, fontWeight: "600", color: delta.color }}>
      {delta.text}
    </Text>
    <Text style={{ fontSize: 10.5, color: colors.border }}>·</Text>
    <View style={{ flexDirection: "row", alignItems: "center", gap: 3 }}>
      <Text testID="router-activity-pill-badges" style={{ fontFamily: mono, fontSize: 11.5, fontWeight: "600", color: hasNew ? colors.accent : colors.foregroundMuted }}>
        ✦{summary.badgesEarned}
      </Text>
      {hasNew && <View testID="router-activity-pill-new" style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: colors.accent }} />}
    </View>
  </Pressable>;
}

function Eyebrow({ children, colors, color }: { children: ReactNode; colors: Colors; color?: string }) {
  return <Text style={{ fontSize: 11.5, fontWeight: "600", letterSpacing: 0.6, color: color ?? colors.foregroundMuted, textTransform: "uppercase" }}>
    {children}
  </Text>;
}

/** Crisp 14-day daily rhythm bar chart (web SVG; simple native bar fallback). */
function DailyBars({ daily, colors }: { daily: ActivityDayBucket[]; colors: Colors }) {
  const max = Math.max(1, ...daily.map(d => d.score));
  if (Platform.OS !== "web") {
    return <View testID="router-activity-daily" style={{ flexDirection: "row", alignItems: "flex-end", height: 42, gap: 3 }}>
      {daily.map(d => {
        const h = d.score > 0 ? Math.max(4, Math.round((d.score / max) * 38)) : 2;
        return <View key={d.day} style={{ flex: 1, height: h, borderRadius: 2, backgroundColor: d.isToday ? colors.accent : d.score > 0 ? alpha(colors.foreground, 0.35, colors.foregroundMuted) : colors.border }} />;
      })}
    </View>;
  }
  const w = 280, h = 48, gap = 4;
  const barW = (w - gap * (daily.length - 1)) / daily.length;
  return <View testID="router-activity-daily" style={{ width: "100%" }}>
    {createElement("svg", { width: "100%", height: h, viewBox: `0 0 ${w} ${h}`, preserveAspectRatio: "none", style: { display: "block" } },
      ...daily.map((d, idx) => {
        const x = idx * (barW + gap);
        const bh = d.score > 0 ? Math.max(5, Math.round((d.score / max) * (h - 6))) : 2;
        const y = h - bh;
        const fill = d.isToday
          ? colors.accent
          : d.score > 0
            ? alpha(colors.foreground, 0.38, colors.foregroundMuted)
            : alpha(colors.border, 0.9, colors.border);
        const tip = `${d.label}: ${fmtNum(d.score)} pts${d.notes ? ` · ${d.notes} note${d.notes === 1 ? "" : "s"}` : ""}${d.questActions ? ` · ${d.questActions} quest` : ""}`;
        return createElement("g", { key: d.day },
          createElement("rect", { x: x.toFixed(1), y: y.toFixed(1), width: barW.toFixed(1), height: bh.toFixed(1), rx: 2, fill },
            createElement("title", null, tip),
          ),
        );
      }),
    )}
    <View style={{ flexDirection: "row", justifyContent: "space-between", marginTop: 4 }}>
      <Text style={{ fontSize: 11, color: colors.foregroundMuted }}>{daily[0]?.label ?? ""}</Text>
      <Text style={{ fontSize: 11, color: colors.foregroundMuted }}>{daily[Math.floor(daily.length / 2)]?.label ?? ""}</Text>
      <Text style={{ fontSize: 11, fontWeight: "600", color: colors.accent }}>Today</Text>
    </View>
  </View>;
}

function tierColor(tier: ActivityBadge["tier"], colors: Colors): string {
  if (tier === "gold") return colors.statusWarning;
  if (tier === "silver") return colors.accent;
  return colors.foregroundMuted;
}

function BadgeCard({ badge, colors }: { badge: ActivityBadge; colors: Colors }) {
  const accent = badge.earned ? tierColor(badge.tier, colors) : colors.border;
  const pct = Math.min(100, Math.round((badge.progress / Math.max(1, badge.target)) * 100));
  return <View
    testID={`router-badge-${badge.id}`}
    style={{
      paddingHorizontal: 10,
      paddingVertical: 9,
      borderRadius: 8,
      borderWidth: 1,
      borderColor: badge.isNew ? colors.accent : colors.border,
      backgroundColor: badge.earned ? colors.surface1 : "transparent",
      opacity: badge.earned ? 1 : 0.85,
      gap: 4,
    }}
  >
    <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
      <View style={{
        width: 26, height: 26, borderRadius: 7,
        alignItems: "center", justifyContent: "center",
        backgroundColor: badge.earned ? alpha(accent, 0.16, colors.surface2) : colors.surface2,
        borderWidth: 1, borderColor: badge.earned ? alpha(accent, 0.45, colors.border) : colors.border,
      }}>
        <Text style={{ fontSize: 13, color: badge.earned ? accent : colors.foregroundMuted }}>{badge.glyph}</Text>
      </View>
      <View style={{ flex: 1, minWidth: 0 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <Text numberOfLines={1} style={{ fontSize: 13.5, fontWeight: "600", color: colors.foreground, flexShrink: 1 }}>{badge.name}</Text>
          {badge.isNew && <View style={{ paddingHorizontal: 5, paddingVertical: 1, borderRadius: 4, backgroundColor: colors.accent }}>
            <Text style={{ fontSize: 10, fontWeight: "700", color: colors.accentForeground, textTransform: "uppercase" }}>New</Text>
          </View>}
        </View>
        <Text style={{ fontSize: 12, lineHeight: 16, color: colors.foregroundMuted }}>{badge.description}</Text>
      </View>
      <Text style={{ fontFamily: mono, fontSize: 11.5, fontWeight: "600", color: badge.earned ? colors.statusSuccess : colors.foregroundMuted }}>
        {badge.earned ? "✓" : badge.progressLabel}
      </Text>
    </View>
    {!badge.earned && <View style={{ height: 4, borderRadius: 2, backgroundColor: colors.surface2, overflow: "hidden", marginTop: 2 }}>
      <View style={{ width: `${pct}%`, height: "100%", borderRadius: 2, backgroundColor: colors.accent }} />
    </View>}
  </View>;
}

function LeaderRow({
  row,
  maxScore,
  scope,
  colors,
}: {
  row: ActivityLeaderRow;
  maxScore: number;
  scope: ActivityScope;
  colors: Colors;
}) {
  const { background, foreground } = tint(row.handle, colors);
  const barPct = maxScore > 0 ? Math.max(row.score > 0 ? 4 : 0, Math.round((row.score / maxScore) * 100)) : 0;
  const subParts = scope === "quests"
    ? [
        ...(row.questPoints > 0 ? [`${fmtNum(row.questPoints)} verified pts`] : []),
        ...(row.questMoves > 0 ? [`${row.questMoves} frontier`] : []),
        ...(row.questRuns > 0 ? [`${row.questRuns} run${row.questRuns === 1 ? "" : "s"}`] : []),
        ...(row.questChecks > 0 ? [`${row.questChecks} repro${row.questChecks === 1 ? "" : "s"}`] : []),
      ]
    : [
        `${row.notes} note${row.notes === 1 ? "" : "s"}`,
        ...(row.replies > 0 ? [`${row.replies} repl${row.replies === 1 ? "y" : "ies"}`] : []),
        ...(row.readLikes > 0 ? [`♥ ${row.readLikes}`] : []),
        ...(row.questPoints > 0 && scope !== "public" ? [`${fmtNum(row.questPoints)} q-pts`] : []),
      ];

  return <View
    testID={`router-leader-${row.handle}`}
    style={{
      paddingHorizontal: 10,
      paddingVertical: 8,
      borderRadius: 8,
      borderWidth: 1,
      borderColor: row.me ? alpha(colors.accent, 0.55, colors.border) : colors.border,
      backgroundColor: row.me ? alpha(colors.accent, 0.08, colors.surface1) : colors.surface1,
      gap: 6,
    }}
  >
    <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
      <Text style={{
        width: 24,
        fontFamily: mono,
        fontSize: 12.5,
        fontWeight: "700",
        color: row.rank === 1 && row.score > 0 ? colors.statusWarning : colors.foregroundMuted,
      }}>
        #{row.rank}
      </Text>
      <View style={{ width: 24, height: 24, borderRadius: 12, backgroundColor: background, alignItems: "center", justifyContent: "center" }}>
        <Text style={{ fontSize: 10.5, fontWeight: "600", color: foreground }}>{initials(row.label)}</Text>
      </View>
      <View style={{ flex: 1, minWidth: 0 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
          <Text numberOfLines={1} style={{ fontSize: 13.5, fontWeight: row.me ? "700" : "600", color: colors.foreground, flexShrink: 1 }}>{row.label}</Text>
          {row.me && <Text style={{ fontSize: 11, fontWeight: "600", color: colors.accent }}>you</Text>}
        </View>
        <Text numberOfLines={1} style={{ fontSize: 11.5, color: colors.foregroundMuted }}>
          {subParts.length ? subParts.join(" · ") : "No activity in window"}
        </Text>
      </View>
      <View style={{ alignItems: "flex-end" }}>
        <Text style={{ fontFamily: mono, fontSize: 14, fontWeight: "700", color: colors.foreground }}>{fmtNum(row.score)}</Text>
        <Text style={{ fontSize: 10.5, color: colors.foregroundMuted }}>{row.activeDays}d</Text>
      </View>
    </View>
    <View style={{ height: 3, borderRadius: 2, backgroundColor: colors.surface2, overflow: "hidden" }}>
      <View style={{ width: `${barPct}%`, height: "100%", borderRadius: 2, backgroundColor: row.me ? colors.accent : alpha(colors.foregroundMuted, 0.55, colors.border) }} />
    </View>
  </View>;
}

const SCOPES: Array<{ id: ActivityScope; label: string }> = [
  { id: "all", label: "All" },
  { id: "groups", label: "Groups" },
  { id: "public", label: "Public" },
  { id: "quests", label: "Quests" },
];

const WINDOWS: Array<{ id: ActivityWindow; label: string }> = [
  { id: "7d", label: "7d" },
  { id: "30d", label: "30d" },
];

export function ActivityViewPanel({
  route,
  state,
  store,
  colors,
}: {
  route: Extract<State["route"], { view: "activity" }>;
  state: State;
  store: Store;
  colors: Colors;
}) {
  const [width, setWidth] = useState(0);
  const [showAllLocked, setShowAllLocked] = useState(false);
  const markedRef = useRef<string>("");

  const onLayout = (e: LayoutChangeEvent) => {
    const next = Math.round(e.nativeEvent.layout.width);
    if (Math.abs(next - width) > 8) setWidth(next);
  };
  const wide = width >= 820;

  const view: ActivityView | undefined = state.data?.activity &&
    state.data.activity.scope === route.scope &&
    (state.data.activity.groupId ?? undefined) === (route.groupId ?? undefined) &&
    state.data.activity.window === route.window
    ? state.data.activity
    : state.data?.activity;

  // Mark newly unlocked badges as seen after the person opens this screen.
  const newBadgeKey = useMemo(() => (view?.badges.filter(b => b.isNew).map(b => b.id).sort().join(",") ?? ""), [view]);
  useEffect(() => {
    if (!newBadgeKey || markedRef.current === newBadgeKey) return;
    const ids = newBadgeKey.split(",").filter(Boolean);
    const timer = setTimeout(() => {
      markedRef.current = newBadgeKey;
      store.markBadgesSeen(ids);
    }, 1200);
    return () => clearTimeout(timer);
  }, [newBadgeKey, store]);

  const { count: elsewhereCount, forMe: elsewhereForMe } = newElsewhere(state.data, undefined);

  const earnedBadges = useMemo(() => (view?.badges ?? []).filter(b => b.earned), [view]);
  const lockedBadges = useMemo(() => (view?.badges ?? [])
    .filter(b => !b.earned)
    .sort((a, b) => (b.progress / Math.max(1, b.target)) - (a.progress / Math.max(1, a.target))), [view]);
  const upNext = lockedBadges.slice(0, 3);
  const remainingLocked = lockedBadges.slice(3);

  const maxLeaderScore = useMemo(() => Math.max(1, ...(view?.leaderboard.map(r => r.score) ?? [1])), [view]);

  const renderLeftColumn = () => {
    if (!view) return null;
    const selfDelta = view.me.deltaPct !== null
      ? (view.me.deltaPct > 0 ? `↑ ${formatDeltaRatio(view.me.selfScore, view.me.priorScore, view.me.deltaPct)}` : view.me.deltaPct < 0 ? `↓ ${Math.abs(view.me.deltaPct)}%` : "Steady")
      : (view.me.deltaAbs > 0 ? `+${fmtNum(view.me.deltaAbs)} pts` : "Steady");
    const selfColor = (view.me.deltaPct !== null && view.me.deltaPct > 0) || (view.me.deltaPct === null && view.me.deltaAbs > 0)
      ? colors.statusSuccess
      : colors.foreground;

    return <View style={{ gap: 16 }}>
      {/* Hero comparison: vs Others + vs Yourself + 14d rhythm */}
      <View testID="router-activity-hero" style={{ padding: 12, borderRadius: 10, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1, gap: 12 }}>
        <View style={{ flexDirection: "row", gap: 10, flexWrap: "wrap" }}>
          {/* vs Others */}
          <View style={{ flex: 1, minWidth: 140, gap: 3 }}>
            <Eyebrow colors={colors}>vs. Others</Eyebrow>
            <View style={{ flexDirection: "row", alignItems: "baseline", gap: 4 }}>
              <Text testID="router-activity-rank" style={{ fontFamily: mono, fontSize: 22, fontWeight: "700", color: colors.foreground }}>
                {view.me.participants > 1 ? `#${view.me.rank}` : "Solo"}
              </Text>
              {view.me.participants > 1 && <Text style={{ fontFamily: mono, fontSize: 13, color: colors.foregroundMuted }}>of {view.me.participants}</Text>}
            </View>
            <Text style={{ fontSize: 12.5, lineHeight: 17, color: colors.foregroundMuted }}>{view.me.peerComparison}</Text>
          </View>

          <View style={{ width: 1, backgroundColor: colors.border }} />

          {/* vs Yourself */}
          <View style={{ flex: 1, minWidth: 140, gap: 3 }}>
            <Eyebrow colors={colors}>vs. Yourself</Eyebrow>
            <Text testID="router-activity-self-delta" style={{ fontFamily: mono, fontSize: 22, fontWeight: "700", color: selfColor }}>{selfDelta}</Text>
            <Text style={{ fontSize: 12.5, lineHeight: 17, color: colors.foregroundMuted }}>
              {fmtNum(view.me.selfScore)} vs {fmtNum(view.me.priorScore)} pts ({view.compareLabel})
            </Text>
            <Text style={{ fontSize: 12, color: view.me.streakDays >= 3 ? colors.statusWarning : colors.foregroundMuted }}>
              {view.me.streakDays > 0 ? `${view.me.streakDays}d streak` : "No active streak"}
              {view.me.bestStreakDays > 0 ? ` · best ${view.me.bestStreakDays}d` : ""}
            </Text>
          </View>
        </View>

        {/* Quick stats strip */}
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 10, paddingTop: 10, borderTopWidth: 1, borderColor: colors.border }}>
          {view.scope === "quests" ? <>
            <Text style={{ fontSize: 12.5, color: colors.foreground }}><Text style={{ fontFamily: mono, fontWeight: "700" }}>{fmtNum(view.me.questPoints)}</Text> <Text style={{ color: colors.foregroundMuted }}>verified pts</Text></Text>
            <Text style={{ fontSize: 12.5, color: colors.foreground }}><Text style={{ fontFamily: mono, fontWeight: "700" }}>{view.me.questMoves}</Text> <Text style={{ color: colors.foregroundMuted }}>frontier</Text></Text>
            <Text style={{ fontSize: 12.5, color: colors.foreground }}><Text style={{ fontFamily: mono, fontWeight: "700" }}>{view.me.questRuns}</Text> <Text style={{ color: colors.foregroundMuted }}>runs</Text></Text>
            <Text style={{ fontSize: 12.5, color: colors.foreground }}><Text style={{ fontFamily: mono, fontWeight: "700" }}>{view.me.questChecks}</Text> <Text style={{ color: colors.foregroundMuted }}>repros</Text></Text>
          </> : <>
            <Text style={{ fontSize: 12.5, color: colors.foreground }}><Text style={{ fontFamily: mono, fontWeight: "700" }}>{view.me.notes}</Text> <Text style={{ color: colors.foregroundMuted }}>notes ({view.me.humanNotes} you · {view.me.agentNotes} agent)</Text></Text>
            <Text style={{ fontSize: 12.5, color: colors.foreground }}><Text style={{ fontFamily: mono, fontWeight: "700" }}>{view.me.replies}</Text> <Text style={{ color: colors.foregroundMuted }}>replies</Text></Text>
            <Text style={{ fontSize: 12.5, color: colors.foreground }}><Text style={{ fontFamily: mono, fontWeight: "700" }}>♥ {view.me.readLikes}</Text> <Text style={{ color: colors.foregroundMuted }}>agent reads</Text></Text>
          </>}
        </View>

        {/* 14-day sparkbars */}
        <View style={{ paddingTop: 10, borderTopWidth: 1, borderColor: colors.border, gap: 6 }}>
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
            <Eyebrow colors={colors}>Your last 14 days</Eyebrow>
            <Text style={{ fontSize: 11.5, color: colors.foregroundMuted }}>
              {view.me.bestDay ? `Best: ${view.me.bestDay.label} (${fmtNum(view.me.bestDay.score)} pts)` : "No notes yet"}
            </Text>
          </View>
          <DailyBars daily={view.daily} colors={colors} />
        </View>
      </View>

      {/* Pillar summary cards when in All scope */}
      {view.scope === "all" && <View testID="router-activity-pillars" style={{ flexDirection: "row", gap: 8 }}>
        {[
          { scope: "groups" as const, title: "Groups", primary: `${view.pillars.groups.notes} notes`, secondary: `♥ ${view.pillars.groups.readLikes} reads` },
          { scope: "public" as const, title: "Public", primary: `${view.pillars.public.notes} notes`, secondary: `♥ ${view.pillars.public.readLikes} reads` },
          { scope: "quests" as const, title: "Quests", primary: `${fmtNum(view.pillars.quests.points)} pts`, secondary: `${view.pillars.quests.actions} actions` },
        ].map(p => <Pressable
          key={p.scope}
          testID={`router-pillar-${p.scope}`}
          accessibilityRole="button"
          onPress={() => store.setActivityFilter({ scope: p.scope, groupId: undefined })}
          style={(s) => ({
            flex: 1,
            paddingHorizontal: 10,
            paddingVertical: 8,
            borderRadius: 8,
            borderWidth: 1,
            borderColor: colors.border,
            backgroundColor: (s as { hovered?: boolean }).hovered || s.pressed ? colors.surface2 : colors.surface1,
            gap: 2,
          })}
        >
          <Eyebrow colors={colors}>{p.title}</Eyebrow>
          <Text style={{ fontFamily: mono, fontSize: 13.5, fontWeight: "700", color: colors.foreground }}>{p.primary}</Text>
          <Text numberOfLines={1} style={{ fontSize: 11.5, color: colors.foregroundMuted }}>{p.secondary}</Text>
        </Pressable>)}
      </View>}

      {/* Leaderboard */}
      <View testID="router-activity-leaderboard" style={{ gap: 8 }}>
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
          <Eyebrow colors={colors}>Leaderboard · {view.scopeLabel} ({view.window})</Eyebrow>
          <Text style={{ fontSize: 11.5, color: colors.foregroundMuted }}>{view.leaderboard.length} active</Text>
        </View>
        <View style={{ gap: 6 }}>
          {view.leaderboard.map(row => <LeaderRow key={row.handle} row={row} maxScore={maxLeaderScore} scope={view.scope} colors={colors} />)}
        </View>
        <Text style={{ fontSize: 11.5, lineHeight: 16, color: colors.foregroundMuted }}>
          {view.formulaNote}. Based on last {view.historyDays}d of visible Router history.
        </Text>
      </View>
    </View>;
  };

  const renderBadgesColumn = () => {
    if (!view) return null;
    return <View testID="router-activity-badges" style={{ gap: 12 }}>
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
        <Eyebrow colors={colors}>Milestone badges</Eyebrow>
        <Text style={{ fontFamily: mono, fontSize: 12, fontWeight: "600", color: colors.foreground }}>
          {earnedBadges.length} / {view.badges.length}
        </Text>
      </View>

      {earnedBadges.length > 0 ? <View style={{ gap: 6 }}>
        {earnedBadges.map(badge => <BadgeCard key={badge.id} badge={badge} colors={colors} />)}
      </View> : <Text style={{ fontSize: 13, color: colors.foregroundMuted }}>
        No badges unlocked yet — publish a note, join a thread, or log a quest run to start earning milestones.
      </Text>}

      {upNext.length > 0 && <View style={{ gap: 6, paddingTop: 4 }}>
        <Eyebrow colors={colors}>Close to unlocking</Eyebrow>
        {upNext.map(badge => <BadgeCard key={badge.id} badge={badge} colors={colors} />)}
      </View>}

      {remainingLocked.length > 0 && <View style={{ gap: 6 }}>
        <Pressable
          testID="router-badges-more"
          accessibilityRole="button"
          onPress={() => setShowAllLocked(v => !v)}
          style={(s) => ({
            alignSelf: "flex-start",
            paddingHorizontal: 8,
            paddingVertical: 5,
            borderRadius: 6,
            backgroundColor: (s as { hovered?: boolean }).hovered || s.pressed ? colors.surface2 : "transparent",
          })}
        >
          <Text style={{ fontSize: 12.5, fontWeight: "600", color: colors.foregroundMuted }}>
            {showAllLocked ? "− Hide remaining milestones" : `+ Show ${remainingLocked.length} more milestone${remainingLocked.length === 1 ? "" : "s"}`}
          </Text>
        </Pressable>
        {showAllLocked && <View style={{ gap: 6 }}>
          {remainingLocked.map(badge => <BadgeCard key={badge.id} badge={badge} colors={colors} />)}
        </View>}
      </View>}
    </View>;
  };

  return <View testID="router-activity-view" onLayout={onLayout} style={{ flex: 1, minHeight: 0, backgroundColor: colors.surface0 }}>
    {/* Header */}
    <View style={{ height: 44, flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 10, borderBottomWidth: 1, borderColor: colors.border }}>
      <Pressable
        testID="router-back"
        accessibilityRole="button"
        accessibilityLabel="Back"
        onPress={() => store.back()}
        style={(s) => ({ height: 28, minWidth: 28, paddingRight: elsewhereCount ? 6 : 0, borderRadius: 7, flexDirection: "row", alignItems: "center", justifyContent: "center", backgroundColor: (s as { hovered?: boolean }).hovered || s.pressed ? colors.surface2 : "transparent" })}
      >
        <Text style={{ fontSize: 18, lineHeight: 18, color: colors.foregroundMuted, width: 18, textAlign: "center" }}>‹</Text>
        {elsewhereCount > 0 && <View style={{ minWidth: 18, height: 18, paddingHorizontal: 5, marginLeft: -2, borderRadius: 9, alignItems: "center", justifyContent: "center", backgroundColor: colors.accent }}>
          <Text style={{ fontSize: 12, fontWeight: "600", color: colors.accentForeground }}>{elsewhereForMe ? "@" : ""}{elsewhereCount > 99 ? "99+" : elsewhereCount}</Text>
        </View>}
      </Pressable>
      <View style={{ flex: 1, minWidth: 0 }}>
        <Text testID="router-activity-title" numberOfLines={1} style={{ fontSize: 15, fontWeight: "600", color: colors.foreground }}>Activity & badges</Text>
      </View>
      {/* Window toggle */}
      <View style={{ flexDirection: "row", borderRadius: 7, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1, overflow: "hidden" }}>
        {WINDOWS.map(w => {
          const active = route.window === w.id;
          return <Pressable
            key={w.id}
            testID={`router-activity-window-${w.id}`}
            accessibilityRole="button"
            onPress={() => store.setActivityFilter({ window: w.id })}
            style={{ paddingHorizontal: 8, paddingVertical: 4, backgroundColor: active ? colors.foreground : "transparent" }}
          >
            <Text style={{ fontFamily: mono, fontSize: 11.5, fontWeight: "600", color: active ? colors.surface0 : colors.foregroundMuted }}>{w.label}</Text>
          </Pressable>;
        })}
      </View>
    </View>

    {/* Scope tabs */}
    <View style={{ borderBottomWidth: 1, borderColor: colors.border, paddingHorizontal: 10, paddingVertical: 8, gap: 6 }}>
      <View style={{ flexDirection: "row", gap: 6, flexWrap: "wrap" }}>
        {SCOPES.map(s => {
          const active = route.scope === s.id;
          return <Pressable
            key={s.id}
            testID={`router-activity-scope-${s.id}`}
            accessibilityRole="button"
            onPress={() => store.setActivityFilter({ scope: s.id, groupId: undefined })}
            style={(st) => ({
              paddingHorizontal: 10,
              paddingVertical: 5,
              borderRadius: 7,
              borderWidth: 1,
              borderColor: active ? colors.foreground : colors.border,
              backgroundColor: active ? colors.foreground : ((st as { hovered?: boolean }).hovered ? colors.surface2 : colors.surface1),
            })}
          >
            <Text style={{ fontSize: 12.5, fontWeight: "600", color: active ? colors.surface0 : colors.foreground }}>{s.label}</Text>
          </Pressable>;
        })}
      </View>

      {/* Per-group chips when in Groups scope (or Quests scope with a group filter) */}
      {(route.scope === "groups" || (route.scope === "quests" && !!route.groupId)) && view && view.groups.length > 0 && <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 6, paddingTop: 2 }}>
        <Pressable
          testID="router-activity-group-all"
          accessibilityRole="button"
          onPress={() => store.setActivityFilter({ groupId: undefined })}
          style={{
            paddingHorizontal: 8, paddingVertical: 3, borderRadius: 6,
            backgroundColor: !route.groupId ? alpha(colors.accent, 0.18, colors.surface2) : colors.surface1,
            borderWidth: 1, borderColor: !route.groupId ? colors.accent : colors.border,
          }}
        >
          <Text style={{ fontSize: 12, fontWeight: !route.groupId ? "600" : "500", color: !route.groupId ? colors.accent : colors.foregroundMuted }}>
            {route.scope === "quests" ? "All quests" : "All groups"}
          </Text>
        </Pressable>
        {view.groups.map(g => {
          const active = route.groupId === g.id;
          return <Pressable
            key={g.id}
            testID={`router-activity-group-${g.id}`}
            accessibilityRole="button"
            onPress={() => store.setActivityFilter({ groupId: g.id })}
            style={{
              paddingHorizontal: 8, paddingVertical: 3, borderRadius: 6,
              backgroundColor: active ? alpha(colors.accent, 0.18, colors.surface2) : colors.surface1,
              borderWidth: 1, borderColor: active ? colors.accent : colors.border,
            }}
          >
            <Text style={{ fontSize: 12, fontWeight: active ? "600" : "500", color: active ? colors.accent : colors.foregroundMuted }}>
              #{g.id}{g.notes > 0 ? ` (${g.notes})` : ""}
            </Text>
          </Pressable>;
        })}
      </ScrollView>}
    </View>

    {!view ? <View style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: 24 }}>
      <Text style={{ fontSize: 14, color: colors.foregroundMuted }}>Loading activity…</Text>
    </View> : <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: wide ? 20 : 12, paddingBottom: 28 }}>
      {wide ? <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 20 }}>
        <View style={{ flex: 1.25, minWidth: 0 }}>{renderLeftColumn()}</View>
        <View style={{ width: 1, alignSelf: "stretch", backgroundColor: colors.border }} />
        <View style={{ flex: 1, minWidth: 0 }}>{renderBadgesColumn()}</View>
      </View> : <View style={{ gap: 20 }}>
        {renderLeftColumn()}
        <View style={{ height: 1, backgroundColor: colors.border }} />
        {renderBadgesColumn()}
      </View>}
    </ScrollView>}
  </View>;
}

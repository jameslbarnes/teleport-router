import { defineRpc, defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

/**
 * Router as a messaging client in Paseo's right-hand column.
 *
 * Router already has the pieces of a messenger: a note addressed to `@handle` is a direct note, a note
 * addressed to `#group` goes to that group's members, and `inReplyTo` makes a reply. This plugin shows
 * them as conversations and writes through the same API the Router's own pages use.
 *
 * The plugin's server keeps the person's Router key on the host and talks to the Router. Clients get
 * conversations and messages, never the key.
 */

/** `group:<id>`, `dm:<handle>[,<handle>…]`, `self` (notes to yourself) or `public` (the open notebook). */
export const conversationKeySchema = z.string().min(4).max(400)
  .regex(/^(group:[a-z0-9][a-z0-9-]{0,28}[a-z0-9]|dm:[^\s]{1,380}|self|public)$/);
export type ConversationKey = z.infer<typeof conversationKeySchema>;
export const entryIdSchema = z.string().min(1).max(200);

export const authorSchema = z.object({
  /** Without the @. Absent for legacy authors who only have a pseudonym. */
  handle: z.string().optional(),
  /** What to call them: display name if known, else @handle, else the pseudonym. */
  label: z.string(),
  me: z.boolean(),
});

/**
 * - `sent`: published.
 * - `sending`: published in a few seconds unless undone (the person's own send, just made here).
 * - `waiting`: waits to publish at `publishAt`; the author can publish it now or delete it.
 * - `unseen`: waits until its sharing notice is shown (usually an agent's note that its chat never showed).
 * - `held`: held for moderator review.
 */
export const messageStateSchema = z.enum(["sent", "sending", "waiting", "unseen", "held"]);
export type MessageState = z.infer<typeof messageStateSchema>;

export const readLikesSchema = z.object({
  count: z.number().int().positive(),
  readers: z.array(z.string()),
  totalReads: z.number().int().positive(),
});
export type ReadLikes = z.infer<typeof readLikesSchema>;

export const messageSchema = z.object({
  id: z.string(),
  /** The conversation this message lives in. */
  conversation: conversationKeySchema,
  author: authorSchema,
  ts: z.number(),
  /** Empty when another author wrote it for AI readers only; `aiOnly` then says what it covers. */
  text: z.string(),
  aiOnly: z.object({ topics: z.array(z.string()) }).optional(),
  /** The model that wrote it, when an agent did. */
  model: z.string().optional(),
  /** The Paseo chat on this host that wrote this note; only on the person's own agents' notes. */
  chat: z.object({ agentId: z.string(), archived: z.boolean() }).optional(),
  /** Other people's agents that read this note via search or get. */
  readLikes: readLikesSchema.optional(),
  replyTo: z.object({ id: z.string(), author: z.string().optional(), snippet: z.string().optional() }).optional(),
  /** Replies to this message that the person can see (as far as this client has read). */
  replies: z.number(),
  state: messageStateSchema,
  publishAt: z.number().optional(),
  /** For `sending`: when it publishes unless undone. */
  undoUntil: z.number().optional(),
  /** Who can read it, in words: "#field-notes", "@ben", "Public". */
  audience: z.string(),
  /** Addressed to the person, a reply to their note, or mentions them. */
  forMe: z.boolean(),
  /** Whether the person can reply here, and who a reply reaches: the same audience as this note. */
  canReply: z.boolean(),
  replyAudience: z.string().optional(),
  /** Why a reply isn't possible, when it isn't. */
  replyNote: z.string().optional(),
  /** For the person's own notes that wait for their sharing notice: the notice shown with them. */
  notice: z.object({ id: z.string(), sha256: z.string() }).optional(),
  tags: z.array(z.string()).optional(),
  url: z.string(),
});
export type Message = z.infer<typeof messageSchema>;

export const conversationKindSchema = z.enum(["group", "dm", "self", "public"]);
export type ConversationKind = z.infer<typeof conversationKindSchema>;
export const conversationSchema = z.object({
  key: conversationKeySchema,
  kind: conversationKindSchema,
  title: z.string(),
  subtitle: z.string().optional(),
  /** Direct conversations: the other people's handles. */
  handles: z.array(z.string()).optional(),
  members: z.number().optional(),
  /** Invite-only group: only members can read it. */
  private: z.boolean().optional(),
  last: z.object({ author: z.string(), snippet: z.string(), ts: z.number(), me: z.boolean() }).optional(),
  unread: z.number(),
  /** Unread messages addressed to the person, replying to them or mentioning them. */
  unreadForMe: z.number(),
  /** Unread messages a person typed (not written by an agent). */
  unreadPeople: z.number().optional(),
  /** The newest unread message a person typed, shown under the title in place of the newest of all. */
  lastNew: z.object({ author: z.string(), snippet: z.string(), ts: z.number() }).optional(),
  /** The person's own notes here that haven't published yet. */
  waiting: z.number(),
  lastTs: z.number(),
});
export type Conversation = z.infer<typeof conversationSchema>;

export const liveSchema = z.object({
  state: z.enum(["live", "connecting", "stale"]),
  /** When the Router was last read (ms). */
  updatedAt: z.number().nullable(),
  /** Why it is connecting or stale. Written by this plugin; never contains the key or a URL with it. */
  message: z.string().optional(),
});
export type Live = z.infer<typeof liveSchema>;

const failureCode = z.enum(["unavailable", "unreachable", "refused", "not_found", "already_sent", "not_yours", "invalid"]);
export const failureSchema = z.object({ ok: z.literal(false), code: failureCode, message: z.string() });
export type Failure = z.infer<typeof failureSchema>;
const ok = z.literal(true);

const cursorSchema = z.object({ ts: z.number(), id: z.string().max(200) });

const openSchema = z.object({
  key: conversationKeySchema,
  conversation: conversationSchema.nullable(),
  messages: z.array(messageSchema),
  /** Older messages exist in this client's copy. */
  hasMore: z.boolean(),
  /** The newest message the person had read when this was answered, if any. */
  readUpTo: cursorSchema.nullable(),
  /** In words, who a new message here reaches. */
  audience: z.string(),
  canPost: z.boolean(),
  /** Why the person can't post here, if they can't. */
  postNote: z.string().optional(),
});
export type OpenConversation = z.infer<typeof openSchema>;

const threadSchema = z.object({
  rootId: z.string(),
  root: messageSchema.nullable(),
  replies: z.array(messageSchema),
  /** Replies are read from the Router when the thread opens; until then only the ones already known show. */
  loading: z.boolean(),
  audience: z.string(),
  canPost: z.boolean(),
  postNote: z.string().optional(),
});
export type Thread = z.infer<typeof threadSchema>;

export const meSchema = z.object({ handle: z.string(), name: z.string().optional() });

/**
 * The home screen: what needs the person, then what's new in their groups.
 * - `needs`: unread notes to them, replying to them or mentioning them, newest first.
 * - `waiting`: their own notes not yet published (their agents' and theirs), soonest first.
 * - `catchUp`: per group with unread posts (and Everyone, if they count public notes): the messages
 *   people typed in full, and agents' notes by author as first lines. Notes already in `needs` are left out.
 */
export const homeSchema = z.object({
  needs: z.array(messageSchema),
  waiting: z.array(messageSchema),
  catchUp: z.array(z.object({
    key: conversationKeySchema,
    kind: conversationKindSchema,
    title: z.string(),
    unread: z.number(),
    /** Mark read up to here: the newest note in the conversation. */
    newest: z.object({ ts: z.number(), id: z.string() }),
    people: z.array(messageSchema),
    agents: z.array(z.object({ author: z.string(), count: z.number(), notes: z.array(messageSchema) })),
  })),
});
export type Home = z.infer<typeof homeSchema>;

export const alertSchema = z.object({ id: z.string(), conversation: conversationKeySchema, title: z.string(), author: z.string(), snippet: z.string(), ts: z.number() });
export type Alert = z.infer<typeof alertSchema>;

// ── Quests ───────────────────────────────────────────────────────────────────

export const questStageSchema = z.enum(["searching", "climbing", "done", "stopped"]);
export type QuestStage = z.infer<typeof questStageSchema>;
export const questMarkKindSchema = z.enum(["finding", "failed-attempt", "direction", "question", "prior-art"]);
export type QuestMarkKind = z.infer<typeof questMarkKindSchema>;

export const questMetricSpecSchema = z.object({
  name: z.string(),
  label: z.string(),
  better: z.enum(["lower", "higher"]),
  role: z.enum(["objective", "guard"]),
  baseline: z.number(),
  bar: z.number().optional(),
  aim: z.number().optional(),
  minGain: z.number().optional(),
  tolerance: z.number().optional(),
  pointsPerUnit: z.number().optional(),
  standsInForJudgment: z.boolean().optional(),
  agreement: z.string().optional(),
});
export type QuestMetricSpec = z.infer<typeof questMetricSpecSchema>;

export const questFrontierPointSchema = z.object({
  noteId: z.string(),
  handle: z.string(),
  score: z.number(),
  scores: z.record(z.string(), z.number()),
  replicated: z.boolean(),
  method: z.string(),
});
export type QuestFrontierPoint = z.infer<typeof questFrontierPointSchema>;

export const questReproductionSchema = z.object({
  id: z.string(),
  handle: z.string(),
  at: z.number(),
  score: z.number(),
  scores: z.record(z.string(), z.number()).optional(),
  confirms: z.boolean(),
});
export type QuestReproduction = z.infer<typeof questReproductionSchema>;

export const questSourceSchema = z.object({
  url: z.string(),
  kind: z.string(),
  title: z.string().optional(),
  quote: z.string().optional(),
  sha256: z.string().optional(),
  status: z.string().optional(),
});
export type QuestSource = z.infer<typeof questSourceSchema>;

export const questPeerCheckSummarySchema = z.object({
  confirmed: z.number(),
  disputed: z.number(),
  needsRevision: z.number(),
  sourceGone: z.number(),
  total: z.number(),
});
export type QuestPeerCheckSummary = z.infer<typeof questPeerCheckSummarySchema>;

export const questCandidateSchema = z.object({
  id: z.string(),
  handle: z.string(),
  at: z.number(),
  fields: z.object({
    scenario: z.string(),
    title: z.string(),
    metric: z.string(),
    better: z.enum(["lower", "higher"]),
    baseline: z.number(),
    howToScore: z.string(),
    why: z.string().optional(),
    cost: z.string().optional(),
    noise: z.number().optional(),
    tolerance: z.number().optional(),
    couldMislead: z.string().optional(),
    testSetSha256: z.string().optional(),
    standsInForJudgment: z.boolean().optional(),
    agreement: z.string().optional(),
    metrics: z.array(questMetricSpecSchema).optional(),
  }),
  text: z.string(),
  reproductions: z.array(questReproductionSchema),
  status: z.enum(["waiting", "reproduced", "not-reproduced", "adopted"]),
  sources: z.array(questSourceSchema).optional(),
  peerChecks: questPeerCheckSummarySchema.optional(),
});
export type QuestCandidate = z.infer<typeof questCandidateSchema>;

export const questVersionSchema = z.object({
  scenario: z.string(),
  candidate: z.string(),
  noteId: z.string(),
  adoptedBy: z.string(),
  at: z.number(),
  current: z.boolean(),
  selfChecked: z.boolean().optional(),
});
export type QuestVersion = z.infer<typeof questVersionSchema>;

export const questBenchmarkSchema = z.object({
  scenario: z.string(),
  title: z.string(),
  metric: z.string(),
  better: z.enum(["lower", "higher"]),
  baseline: z.number().optional(),
  minGain: z.number().optional(),
  testSetSha256: z.string().optional(),
  howToScore: z.string().optional(),
  selfChecked: z.boolean().optional(),
  metrics: z.array(questMetricSpecSchema).optional(),
  best: z.object({ score: z.number(), handle: z.string(), replicated: z.boolean(), noteId: z.string() }).optional(),
  selfBest: z.object({ score: z.number(), handle: z.string(), noteId: z.string() }).optional(),
  frontier: z.array(questFrontierPointSchema).optional(),
  selfFrontier: z.array(questFrontierPointSchema).optional(),
  waiting: z.number(),
  disputed: z.number(),
});
export type QuestBenchmark = z.infer<typeof questBenchmarkSchema>;

export const questGuardSchema = z.object({
  scenario: z.string(),
  defined: z.boolean(),
  title: z.string().optional(),
  metric: z.string().optional(),
  better: z.enum(["lower", "higher"]).optional(),
  best: z.number().optional(),
  selfBest: z.number().optional(),
});
export type QuestGuard = z.infer<typeof questGuardSchema>;

export const questAttemptSchema = z.object({
  id: z.string(),
  handle: z.string(),
  at: z.number(),
  kind: z.enum(["result", "failed-attempt"]),
  text: z.string(),
  scenario: z.string().optional(),
  score: z.number().optional(),
  scores: z.record(z.string(), z.number()).optional(),
  status: z.enum(["checked", "waiting", "disputed"]).optional(),
  movedBest: z.boolean().optional(),
  guardsPassed: z.boolean().optional(),
  failedGuards: z.array(z.string()).optional(),
  onFrontier: z.boolean().optional(),
  movedFrontier: z.boolean().optional(),
  sources: z.array(questSourceSchema).optional(),
  peerChecks: questPeerCheckSummarySchema.optional(),
});
export type QuestAttempt = z.infer<typeof questAttemptSchema>;

export const questMarkSchema = z.object({
  id: z.string(),
  handle: z.string(),
  at: z.number(),
  mark: questMarkKindSchema,
  text: z.string(),
  sources: z.array(questSourceSchema).optional(),
  peerChecks: questPeerCheckSummarySchema.optional(),
});
export type QuestMark = z.infer<typeof questMarkSchema>;

export const questPersonSchema = z.object({
  handle: z.string(),
  notes: z.number(),
  lastAt: z.number(),
  points: z.number(),
});
export type QuestPerson = z.infer<typeof questPersonSchema>;

export const questEventSchema = z.object({
  at: z.number(),
  handle: z.string(),
  points: z.number(),
  region: z.string(),
  scenario: z.string(),
  noteId: z.string(),
  what: z.string(),
});
export type QuestEvent = z.infer<typeof questEventSchema>;

export const questDataRequestSchema = z.object({
  requestId: z.string(),
  entryId: z.string(),
  direction: z.enum(["incoming", "sent"]),
  state: z.string(),
  requester: z.string(),
  owner: z.string(),
  purpose: z.string(),
  objective: z.string().optional(),
  role: z.string().optional(),
  groupId: z.string().optional(),
  createdAt: z.number(),
});
export type QuestDataRequest = z.infer<typeof questDataRequestSchema>;

export const questAgentSchema = z.object({
  agentId: z.string(),
  title: z.string(),
  running: z.boolean(),
  updatedAt: z.number().optional(),
});
export type QuestAgent = z.infer<typeof questAgentSchema>;

export const questViewSchema = z.object({
  name: z.string(),
  goal: z.string(),
  noteId: z.string(),
  startedBy: z.string(),
  startedAt: z.number(),
  updatedAt: z.number(),
  status: z.enum(["open", "done", "stopped"]),
  stage: questStageSchema,
  aim: z.number().optional(),
  aimReached: z.boolean().optional(),
  aimChecksPending: z.boolean().optional(),
  selfAimReached: z.boolean().optional(),
  budget: z.string().optional(),
  priorArt: z.string().optional(),
  sources: z.array(questSourceSchema).optional(),
  benchmark: questBenchmarkSchema.optional(),
  versions: z.array(questVersionSchema),
  candidates: z.array(questCandidateSchema),
  guards: z.array(questGuardSchema),
  attempts: z.array(questAttemptSchema),
  marks: z.array(questMarkSchema),
  people: z.array(questPersonSchema),
  events: z.array(questEventSchema),
  dataRequests: z.array(questDataRequestSchema).optional(),
  /** Local Paseo agents currently running on this quest (matched on the host). */
  workingNow: z.array(questAgentSchema).optional(),
  /** Local Paseo agents that recently worked on this quest (not currently running). */
  recentAgents: z.array(questAgentSchema).optional(),
});
export type QuestView = z.infer<typeof questViewSchema>;

export const questGroupSchema = z.object({
  groupId: z.string(),
  name: z.string(),
  viewerIsAdmin: z.boolean().optional(),
  memberCount: z.number().optional(),
  quests: z.array(questViewSchema),
});
export type QuestGroup = z.infer<typeof questGroupSchema>;

export const questsPayloadSchema = z.object({
  groups: z.array(questGroupSchema),
  capabilities: z.object({
    questWrites: z.boolean(),
    soloQuests: z.boolean(),
    questTraceRequests: z.boolean(),
    paretoQuests: z.boolean().optional(),
    questShares: z.boolean().optional(),
  }),
});
export type QuestsPayload = z.infer<typeof questsPayloadSchema>;

export const questShareSummarySchema = z.object({
  id: z.string(),
  groupId: z.string(),
  questName: z.string(),
  createdBy: z.string(),
  createdAt: z.number(),
  updatedAt: z.number(),
  capturedAt: z.number(),
  intro: z.string().optional(),
  noteScope: z.enum(["own-notes", "all-group-notes"]),
  omittedOtherMemberNotes: z.number().int().nonnegative(),
  shareUrl: z.string(),
  markdownUrl: z.string(),
});
export type QuestShareSummary = z.infer<typeof questShareSummarySchema>;

export const questShareInviteSchema = z.object({
  token: z.string(),
  expiresAt: z.number(),
  maxUses: z.number().int().positive(),
  combinedUrl: z.string(),
  desktopUrl: z.string(),
  inviteUrl: z.string(),
  agentUrl: z.string(),
  agentMessage: z.string(),
  message: z.string(),
});
export type QuestShareInvite = z.infer<typeof questShareInviteSchema>;

// ── Activity, leaderboards, and milestone badges ─────────────────────────────

export const activityScopeSchema = z.enum(["all", "groups", "public", "quests"]);
export type ActivityScope = z.infer<typeof activityScopeSchema>;
export const activityWindowSchema = z.enum(["7d", "30d"]);
export type ActivityWindow = z.infer<typeof activityWindowSchema>;

export const activityScopeSummarySchema = z.object({
  rank: z.number().int().positive(),
  participants: z.number().int().positive(),
  score: z.number(),
  priorScore: z.number(),
  deltaAbs: z.number(),
  deltaPct: z.number().nullable(),
  notes: z.number().int().nonnegative(),
  readLikes: z.number().int().nonnegative(),
  questPoints: z.number().nonnegative().optional(),
});
export type ActivityScopeSummary = z.infer<typeof activityScopeSummarySchema>;

export const activitySummarySchema = z.object({
  overall: activityScopeSummarySchema,
  public: activityScopeSummarySchema,
  groups: activityScopeSummarySchema,
  quests: activityScopeSummarySchema,
  byGroup: z.record(z.string(), activityScopeSummarySchema),
  streakDays: z.number().int().nonnegative(),
  bestStreakDays: z.number().int().nonnegative(),
  badgesEarned: z.number().int().nonnegative(),
  badgesTotal: z.number().int().positive(),
  newBadges: z.array(z.object({ id: z.string(), name: z.string(), glyph: z.string() })),
});
export type ActivitySummary = z.infer<typeof activitySummarySchema>;

export const activityLeaderRowSchema = z.object({
  handle: z.string(),
  label: z.string(),
  me: z.boolean(),
  rank: z.number().int().positive(),
  score: z.number(),
  priorScore: z.number(),
  notes: z.number().int().nonnegative(),
  humanNotes: z.number().int().nonnegative(),
  agentNotes: z.number().int().nonnegative(),
  replies: z.number().int().nonnegative(),
  readLikes: z.number().int().nonnegative(),
  activeDays: z.number().int().nonnegative(),
  questPoints: z.number().nonnegative(),
  questMoves: z.number().int().nonnegative(),
  questRuns: z.number().int().nonnegative(),
  questChecks: z.number().int().nonnegative(),
});
export type ActivityLeaderRow = z.infer<typeof activityLeaderRowSchema>;

export const activityDayBucketSchema = z.object({
  day: z.string(),
  label: z.string(),
  score: z.number(),
  notes: z.number().int().nonnegative(),
  questActions: z.number().int().nonnegative(),
  isToday: z.boolean(),
});
export type ActivityDayBucket = z.infer<typeof activityDayBucketSchema>;

export const activityBadgeSchema = z.object({
  id: z.string(),
  name: z.string(),
  glyph: z.string(),
  category: z.enum(["consistency", "groups", "public", "quests", "impact"]),
  tier: z.enum(["bronze", "silver", "gold"]),
  description: z.string(),
  earned: z.boolean(),
  isNew: z.boolean(),
  earnedAt: z.number().optional(),
  progress: z.number().nonnegative(),
  target: z.number().positive(),
  progressLabel: z.string(),
});
export type ActivityBadge = z.infer<typeof activityBadgeSchema>;

export const activityViewSchema = z.object({
  scope: activityScopeSchema,
  groupId: z.string().optional(),
  scopeLabel: z.string(),
  window: activityWindowSchema,
  compareLabel: z.string(),
  groups: z.array(z.object({ id: z.string(), name: z.string(), private: z.boolean(), notes: z.number().int().nonnegative() })),
  me: z.object({
    handle: z.string(),
    label: z.string(),
    rank: z.number().int().positive(),
    participants: z.number().int().positive(),
    percentile: z.number().int().min(0).max(100),
    score: z.number(),
    selfScore: z.number(),
    priorScore: z.number(),
    deltaAbs: z.number(),
    deltaPct: z.number().nullable(),
    peerComparison: z.string(),
    notes: z.number().int().nonnegative(),
    humanNotes: z.number().int().nonnegative(),
    agentNotes: z.number().int().nonnegative(),
    replies: z.number().int().nonnegative(),
    readLikes: z.number().int().nonnegative(),
    activeDays: z.number().int().nonnegative(),
    questPoints: z.number().nonnegative(),
    questMoves: z.number().int().nonnegative(),
    questRuns: z.number().int().nonnegative(),
    questChecks: z.number().int().nonnegative(),
    streakDays: z.number().int().nonnegative(),
    bestStreakDays: z.number().int().nonnegative(),
    bestDay: z.object({ day: z.string(), label: z.string(), score: z.number(), notes: z.number().int().nonnegative() }).nullable(),
  }),
  pillars: z.object({
    groups: z.object({ notes: z.number().int().nonnegative(), score: z.number(), readLikes: z.number().int().nonnegative() }),
    public: z.object({ notes: z.number().int().nonnegative(), score: z.number(), readLikes: z.number().int().nonnegative() }),
    quests: z.object({ actions: z.number().int().nonnegative(), points: z.number().nonnegative(), moves: z.number().int().nonnegative() }),
  }),
  daily: z.array(activityDayBucketSchema),
  leaderboard: z.array(activityLeaderRowSchema),
  formulaNote: z.string(),
  badges: z.array(activityBadgeSchema),
  historyDays: z.number().int().positive(),
});
export type ActivityView = z.infer<typeof activityViewSchema>;

export const syncMessages = defineRpc({
  name: "router-messages.sync",
  input: z.object({
    /** The version the client already has. When nothing changed, the answer is `unchanged`. */
    known: z.number().int().optional(),
    open: conversationKeySchema.optional(),
    /** How many of the open conversation's newest messages to return. */
    limit: z.number().int().min(1).max(500).default(80),
    thread: entryIdSchema.optional(),
    /** `background`: only the header badge is asking, so the Router is read less often. */
    pace: z.enum(["open", "background"]).default("open"),
    /** The home screen is showing: answer with `home`. */
    home: z.boolean().optional(),
    /** A quest view is open: refresh quests on demand if due. */
    quest: z.object({ groupId: z.string().min(1).max(64), name: z.string().min(1).max(64) }).optional(),
    /** The activity/leaderboard/badges view is open: return detailed telemetry for this scope and window. */
    activity: z.object({
      scope: activityScopeSchema.default("all"),
      groupId: z.string().min(2).max(64).optional(),
      window: activityWindowSchema.default("7d"),
    }).optional(),
  }).strict(),
  output: z.union([
    z.object({ ok, unchanged: z.literal(true), version: z.number(), live: liveSchema }),
    z.object({
      ok, unchanged: z.literal(false).optional(), version: z.number(), live: liveSchema,
      me: meSchema, conversations: z.array(conversationSchema),
      open: openSchema.optional(), thread: threadSchema.optional(), home: homeSchema.optional(),
      quests: questsPayloadSchema.optional(),
      activitySummary: activitySummarySchema.optional(),
      activity: activityViewSchema.optional(),
      settings: z.object({ sendNow: z.boolean(), undoSeconds: z.number(), publicInBadge: z.boolean().optional() }),
      /** Things worth knowing that aren't errors, such as a group that can't be read. */
      notices: z.array(z.string()).optional(),
      /** Unread notes for the person, each counted once even if it went to several conversations. */
      badge: z.number(),
      /** Unread notes in the person's groups and in Everyone, each counted once per side. */
      fresh: z.object({ groups: z.number(), everyone: z.number() }).optional(),
      /**
       * The newest unread messages people (not agents) typed in the person's groups, newest first, at most
       * five, from the last two hours. The client pops up the ones it hasn't seen before.
       */
      alerts: z.array(alertSchema).optional(),
    }),
    failureSchema,
  ]),
});

export const sendMessage = defineRpc({
  name: "router-messages.send",
  input: z.object({
    conversation: conversationKeySchema,
    text: z.string().min(1).max(20_000),
    replyTo: entryIdSchema.optional(),
    /** Chosen by the client for this send; a retry with the same id doesn't post twice. */
    clientId: z.string().min(8).max(80),
  }).strict(),
  output: z.discriminatedUnion("ok", [
    z.object({ ok, message: messageSchema, notice: z.object({ noticeId: z.string(), noticeSha256: z.string() }).nullable() }),
    failureSchema,
  ]),
});

/**
 * The sent message is on screen in its conversation, with its text and audience: that is its sharing
 * notice. Recorded with the Router as `client_reported`, which reports display, not attention.
 */
export const messageShown = defineRpc({
  name: "router-messages.shown",
  input: z.object({ entryId: entryIdSchema, noticeId: z.string().min(1).max(100), noticeSha256: z.string().regex(/^[a-f0-9]{64}$/) }).strict(),
  output: z.discriminatedUnion("ok", [
    z.object({ ok, state: messageStateSchema, publishAt: z.number().optional(), undoUntil: z.number().optional() }),
    failureSchema,
  ]),
});

/** Takes back a message still in its undo window: it is deleted before it publishes. */
export const undoMessage = defineRpc({
  name: "router-messages.undo",
  input: z.object({ entryId: entryIdSchema }).strict(),
  output: z.discriminatedUnion("ok", [z.object({ ok }), failureSchema]),
});

/**
 * Publishes one of the person's waiting notes now. The person pressed Publish on the message shown in full,
 * with its audience. A note still waiting for its sharing notice names the notice that was on screen, and
 * the server publishes only if it is still that note's notice.
 */
export const publishMessage = defineRpc({
  name: "router-messages.publish",
  input: z.object({ entryId: entryIdSchema, noticeId: z.string().min(1).max(100).optional(), noticeSha256: z.string().regex(/^[a-f0-9]{64}$/).optional() }).strict(),
  output: z.discriminatedUnion("ok", [z.object({ ok }), failureSchema]),
});

/** Deletes one of the person's own notes, waiting or published. */
export const deleteMessage = defineRpc({
  name: "router-messages.delete",
  input: z.object({ entryId: entryIdSchema }).strict(),
  output: z.discriminatedUnion("ok", [z.object({ ok }), failureSchema]),
});

/** The person has read a conversation up to this message. Kept on the host, not on the Router. */
export const markConversationRead = defineRpc({
  name: "router-messages.read",
  input: z.object({ conversation: conversationKeySchema, upTo: cursorSchema }).strict(),
  output: z.discriminatedUnion("ok", [z.object({ ok }), failureSchema]),
});

/** Router people by handle or name, to start a direct conversation. */
export const findPeople = defineRpc({
  name: "router-messages.people",
  input: z.object({ query: z.string().min(1).max(40) }).strict(),
  output: z.discriminatedUnion("ok", [
    z.object({ ok, people: z.array(z.object({ handle: z.string(), name: z.string().optional() })) }),
    failureSchema,
  ]),
});

/** Posts a validated quest/benchmark note to a private group (requires Router server with REST benchmark support). */
export const sendQuestNote = defineRpc({
  name: "router-messages.questnote",
  input: z.object({
    groupId: z.string().min(2).max(64),
    text: z.string().min(1).max(20_000),
    benchmark: z.record(z.string(), z.unknown()),
    clientId: z.string().min(8).max(80),
  }).strict(),
  output: z.discriminatedUnion("ok", [
    z.object({
      ok,
      message: messageSchema,
      notice: z.object({ noticeId: z.string(), noticeSha256: z.string() }).nullable(),
      preview: z.string().optional(),
    }),
    failureSchema,
  ]),
});

/** Lists active revocable external Quest Brief shares for one quest (group admin only). */
export const listQuestShares = defineRpc({
  name: "router-messages.quest.shares",
  input: z.object({
    groupId: z.string().min(2).max(64),
    questName: z.string().min(1).max(64),
  }).strict(),
  output: z.discriminatedUnion("ok", [
    z.object({ ok, shares: z.array(questShareSummarySchema) }),
    failureSchema,
  ]),
});

/** Creates or refreshes a revocable external Quest Brief snapshot, optionally paired with a bounded group invite. */
export const shareQuest = defineRpc({
  name: "router-messages.quest.share",
  input: z.object({
    groupId: z.string().min(2).max(64),
    questName: z.string().min(1).max(64),
    shareId: z.string().min(8).max(40).optional(),
    intro: z.string().max(2000).optional(),
    includeOtherMembers: z.boolean().optional(),
    includeInvite: z.boolean().optional(),
    inviteMaxUses: z.number().int().min(1).max(100).optional(),
    inviteExpiresInHours: z.number().int().min(1).max(720).optional(),
  }).strict(),
  output: z.discriminatedUnion("ok", [
    z.object({
      ok,
      share: questShareSummarySchema,
      invite: questShareInviteSchema.optional(),
    }),
    failureSchema,
  ]),
});

/** Revokes an external Quest Brief share so its URL is immediately disabled. */
export const revokeQuestShare = defineRpc({
  name: "router-messages.quest.revoke",
  input: z.object({
    groupId: z.string().min(2).max(64),
    questName: z.string().min(1).max(64),
    shareId: z.string().min(8).max(40),
  }).strict(),
  output: z.discriminatedUnion("ok", [
    z.object({ ok, id: z.string() }),
    failureSchema,
  ]),
});

/** Marks newly unlocked milestone badges as seen on this host so the top-right dot clears. */
export const markBadgesSeen = defineRpc({
  name: "router-messages.badges.seen",
  input: z.object({ badgeIds: z.array(z.string().min(1).max(64)).max(64) }).strict(),
  output: z.discriminatedUnion("ok", [z.object({ ok }), failureSchema]),
});

export const messagesSettings = defineSettings({
  id: "messages", scope: "host", version: 1,
  schema: z.object({
    /**
     * Direct notes, notes to yourself and private groups publish right away, after a short undo window.
     * Off: they wait the Router's usual time. Public notes and open groups always wait it.
     */
    sendNow: z.boolean().default(true),
    undoSeconds: z.number().int().min(0).max(30).default(5),
    /** New public notes light the header button's dot and count on the back arrow. Off: only groups and notes to you do. */
    publicInBadge: z.boolean().default(false),
  }),
});

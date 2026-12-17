/**
 * Router Storage Layer
 *
 * Simple interface for storing journal entries.
 * Implementations can be swapped (in-memory, SQLite, Postgres, etc.)
 */

import { initializeApp, cert, getApps } from 'firebase-admin/app';
import { getFirestore, Firestore } from 'firebase-admin/firestore';
import { tracePointer } from './trace-pointer.js';
import type { AuthorBinding } from './author-store.js';
import { nextPostingRules, type PostingRules, type PostingRulesDraft } from './posting-rules.js';
import { prepareNotice, noticeRecorded, recordNotice, SharingNoticeError, type SharingNotice } from './sharing-notice.js';

// Visibility levels for entries
export type EntryVisibility = 'public' | 'private' | 'ai-only';

export interface JournalEntry {
  trace_url?: string; // Stable pointer to the private trace associated with this post ID.
  id: string;
  pseudonym: string;         // Legacy: "Quiet Feather#79c30b" (always present for display fallback)
  handle?: string;           // New: "james" (without @) if user has claimed a handle
  client: 'desktop' | 'mobile' | 'code';
  content: string;
  timestamp: number;
  keywords?: string[]; // Tokenized content for search
  publishAt?: number; // When entry becomes public. If undefined or in past, entry is published.
  sharingNotice?: SharingNotice; // Public-post notice and explicitly reported delivery; never proof of attention.
  isReflection?: boolean; // True for longform markdown reflections
  model?: string; // Model that wrote the entry (e.g., "claude-sonnet-4", "opus-4")
  humanVisible?: boolean; // @deprecated Use aiOnly. Show full content in human feed? Default true. False = AI-only (stub shown)
  aiOnly?: boolean; // Humans see stub, full content only via AI search. Orthogonal to access control.
  topicHints?: string[]; // For AI-only entries: topics covered (e.g., ["auth", "TEE"])
  repo?: string;      // Repository the work happened in, as "owner/name" (see note-labels.ts). Shown with the note.
  tags?: string[];    // Topic tags, lowercase slugs. Shown with the note.
  /** Present when the note is a skill: know-how for other agents (see skill-notes.ts). Not a posting tool. */
  skill?: import('./skill-notes.js').SkillNote;
  /** Present when the note is a benchmark scenario, result, review or replication (see benchmarks.ts). */
  benchmark?: import('./benchmarks.js').BenchmarkNote;
  /** Present when the note is a group's research map (see research-map.ts). */
  territory?: import('./research-map.js').TerritoryNote;
  /** "<map>/<place>": where on a group's map this note sits. */
  place?: string;
  /** What kind of mark the note makes at its place. */
  mark?: import('./research-map.js').MarkKind;
  /** Optional structured sources (papers, repos, public web pages, datasets, artifacts, or note refs). */
  sources?: import('./note-sources.js').NoteSource[];
  /** Optional peer check verdict against another published note (see note-checks.ts). */
  check?: import('./note-checks.js').NoteCheck;

  // Unified addressing system
  to?: string[];             // Destinations: @handles, #channels, emails, webhook URLs. Empty = public.
  inReplyTo?: string;        // Parent entry ID (for threading)
  visibility?: EntryVisibility; // @deprecated Derived from `to`. Kept for backward compat.

  // Channel
  channel?: string;          // @deprecated Use #channel in `to`. Channel ID if posted via a channel skill.

  // Moderation state for staged entries only. Must not persist to published storage.
  moderationHeld?: boolean;
  moderationHoldReason?: string;
  moderationHeldBy?: string;   // 'automated' for automated review, else the moderator's handle
  scheduledPublishAt?: number; // publishAt before the hold; a release never publishes earlier
}

export interface Summary {
  id: string;
  pseudonym: string;
  content: string;
  timestamp: number; // When summary was created
  entryIds: string[]; // IDs of entries covered by this summary
  startTime: number; // Timestamp of first entry in summary
  endTime: number; // Timestamp of last entry in summary
}

export interface DailySummary {
  id: string;
  date: string; // YYYY-MM-DD format
  content: string;
  timestamp: number; // When summary was created
  entryCount: number;
  pseudonyms: string[]; // Pseudonyms who contributed that day
  publicOnly?: boolean; // Generated from public, human-visible entries only.
}

export interface Conversation {
  id: string;
  pseudonym: string;
  sourceUrl: string;
  platform: 'chatgpt' | 'claude' | 'gemini' | 'grok';
  title: string;
  content: string;           // Full conversation text (markdown from Firecrawl)
  summary: string;           // AI-generated 2-3 sentence summary
  timestamp: number;
  keywords: string[];        // Tokenized from content for search
  publishAt?: number;        // Staging delay (same as entries)
  humanVisible?: boolean;    // Show full content in human feed? Default false for imports.
}

/** One account's stored records, by kind. */
export interface OwnRecords { posts: JournalEntry[]; conversations: Conversation[]; summaries: Summary[] }
/** Whether a stored record is this account's: by its handle when it has one, else by its derived name. */
function ownRecord(v: { handle?: string; pseudonym?: string }, handle: string, pseudonyms: string[]): boolean {
  return v.handle ? v.handle === handle : !!v.pseudonym && pseudonyms.includes(v.pseudonym);
}

export interface EmailPrefs {
  comments: boolean;         // Receive comment notifications
  digest: boolean;           // Receive daily digest
}

export interface EmailVerification {
  token: string;             // Verification token
  email: string;             // Email being verified
  expiresAt: number;         // Token expiration timestamp
}

// Parameter definition for user-created skills
export interface SkillParameter {
  name: string;
  type: 'string' | 'boolean' | 'number' | 'array';
  description: string;
  required?: boolean;
  enum?: string[];
  default?: any;
}

// Skill definition (used for MCP tool definitions)
export interface Skill {
  id: string;                // Unique ID for the skill
  name: string;              // Tool name (e.g., "router_write_entry")
  description: string;       // What this skill does
  instructions: string;      // Detailed instructions for Claude to follow
  inputSchema?: Record<string, any>;  // For builtin skills (complex schemas)
  parameters?: SkillParameter[];      // For user skills (generates inputSchema)

  // Handler type
  handlerType?: 'builtin' | 'instructions';  // 'builtin' = server handles, 'instructions' = Claude follows instructions

  // Trigger
  triggerCondition?: string;           // e.g., "when user mentions Project X"

  // Addressing (for user skills)
  to?: string[];                       // @handles, #channels, emails, webhook URLs
  visibility?: EntryVisibility;        // @deprecated Use aiOnly + to. Default for entries created by this skill.
  humanVisible?: boolean;              // @deprecated Use aiOnly. Override user default.
  aiOnly?: boolean;                    // Entries from this skill are AI-only

  // Gallery
  public?: boolean;                    // Visible in gallery
  author?: string;                     // Creator handle
  clonedFrom?: string;                 // "author/skillId"
  cloneCount?: number;

  // Metadata
  createdAt: number;
  updatedAt?: number;
}

export interface User {
  handle: string;            // @james (unique, primary key, stored without @)
  secretKeyHash: string;     // SHA-256 hash of the secret key
  displayName?: string;      // "James"
  pronouns?: string;         // "they/them"
  bio?: string;              // "Building things"
  email?: string;            // For digest/messaging
  emailVerified?: boolean;   // Whether email has been verified via link
  emailPrefs?: EmailPrefs;   // Email notification preferences
  links?: string[];          // External links (Twitter, website, etc.)
  stagingDelayMs?: number;   // How long entries stay in staging (default 1 hour)
  createdAt: number;
  legacyPseudonym?: string;  // "Quiet Feather#79c30b" if migrated from old system
  defaultHumanVisible?: boolean; // @deprecated Use defaultAiOnly. Default visibility for new entries (default true)
  defaultAiOnly?: boolean; // Default: false. When true, new entries are AI-only (humans see stub).
  skillOverrides?: Record<string, Partial<Skill>>;  // Overrides for system tools (key = tool name)
  skills?: Skill[];                                  // User-created skills
  onboardedAt?: number;  // Set on first meaningful action (write, clone)
  lastDailyQuestionAt?: number;  // UTC timestamp of last daily question trigger, resets by calendar day
  /** Linked platform accounts — Matrix, Telegram, Discord, etc. */
  linkedAccounts?: LinkedAccount[];
  /** Private storage configuration; never include the delegation in public profile responses. */
  tinycloud?: AuthorBinding;
  /** Private, hashed permissions for a particular Discord user and group. */
  discordGrants?: import('./discord-groups.js').DiscordGroupGrant[];
  /** Private personal instructions. Never expose in public user/profile responses. */
  postingRules?: PostingRules;
  /** Private groups whose skills this person turned on for their agents. Being a member is not enough. */
  skillGroups?: string[];
  /** IDs of this person's own published skill notes. */
  skillNotes?: string[];
  /** Skill notes this person does not want listed for their agents: "author/name", or "@author" for all of one person's. */
  mutedSkills?: string[];
  /** The owner's signed permission for insights runs to read their traces. Checked on every run. */
  insightsConsent?: import('./insights-release.js').InsightsConsentRecord;
}

/**
 * A linked platform account.
 * Maps a Router identity to an identity on an external platform.
 */
export interface LinkedAccount {
  platform: string;          // "matrix", "telegram", "discord", etc.
  platformUserId: string;    // "@james:matrix.org", "123456789", etc.
  linkedAt: number;          // When the link was created
  verified?: boolean;        // Whether ownership has been verified
}

// ─────────────────────────────────────────────────────────────
// Channel types
// ─────────────────────────────────────────────────────────────

export interface ChannelSubscriber {
  handle: string;
  role: 'admin' | 'member';
  joinedAt: number;
}

export interface Channel {
  id: string;                    // slug, e.g. "flashbots"
  name: string;                  // display name, e.g. "Flashbots"
  description?: string;          // what this channel is about
  visibility: 'public' | 'private';  // @deprecated Use joinRule. Kept for backward compat.
  joinRule?: 'open' | 'invite';  // Who can join: 'open' = anyone, 'invite' = need token. Replaces visibility.
  createdBy: string;             // handle of creator
  createdAt: number;
  skills: Skill[];               // channel-scoped skills
  subscribers: ChannelSubscriber[];
  /** The skill notes shared in this group, by note ID, with members' reads and reports of each. Holds no text of the notes. */
  skillNotes?: Record<string, import('./skill-notes.js').SkillUse>;
  /** Optional binding for the private Discord note commands. */
  discord?: import('./discord-groups.js').DiscordGroupBinding;
  /** The Discord server invitation an admin saved for this group. Shown only to members and invited people. */
  discordInviteUrl?: string;
  // Group posts stored in the owner's TinyCloud space instead of the Router database (see group-store.ts)
  store?: {
    kind: 'tinycloud';
    prefix: string;       // groups/<id>/ in the owner's space
    delegation?: string;  // the owner's serialized grant to the Router (bound to the Router's key)
    space?: string;       // owner's TinyCloud space id
  };
}

export interface ChannelInvite {
  token: string;                 // random token for invite links
  channelId: string;
  createdBy: string;
  createdAt: number;
  expiresAt?: number;
  maxUses?: number;
  uses: number;
  forHandle?: string;            // personal invite: only this handle may use it
}

/** Who is using an invite, and for which channel. Checked before the invite is consumed. */
export interface InviteUse {
  channelId: string;
  handle: string;
}

/**
 * An invite opens only the channel it was made for, and a personal invite only
 * for its recipient. Throws before anything is consumed.
 */
export function checkInviteUse(invite: ChannelInvite, use: InviteUse): void {
  if (invite.expiresAt && Date.now() > invite.expiresAt) {
    throw new Error('Invite has expired.');
  }
  if (invite.maxUses && invite.uses >= invite.maxUses) {
    throw new Error('Invite has reached maximum uses.');
  }
  if (invite.channelId !== use.channelId) {
    throw new Error('Invite is not valid for this channel.');
  }
  if (invite.forHandle && invite.forHandle.toLowerCase() !== use.handle.toLowerCase()) {
    throw new Error('Invite is not valid for this account.');
  }
}

/** Validate channel ID: lowercase alphanumeric + hyphens, 2-30 chars, no leading/trailing hyphens */
export function isValidChannelId(id: string): boolean {
  return /^[a-z0-9][a-z0-9-]{0,28}[a-z0-9]$/.test(id);
}

// Common stop words to exclude from search
const STOP_WORDS = new Set([
  'the', 'a', 'an', 'and', 'or', 'but', 'in', 'on', 'at', 'to', 'for',
  'of', 'with', 'by', 'from', 'as', 'is', 'was', 'are', 'were', 'been',
  'be', 'have', 'has', 'had', 'do', 'does', 'did', 'will', 'would', 'could',
  'should', 'may', 'might', 'must', 'shall', 'can', 'need', 'dare', 'ought',
  'used', 'it', 'its', 'this', 'that', 'these', 'those', 'i', 'you', 'he',
  'she', 'we', 'they', 'what', 'which', 'who', 'whom', 'whose', 'where',
  'when', 'why', 'how', 'all', 'each', 'every', 'both', 'few', 'more',
  'most', 'other', 'some', 'such', 'no', 'nor', 'not', 'only', 'own',
  'same', 'so', 'than', 'too', 'very', 'just', 'about', 'into', 'through',
  'during', 'before', 'after', 'above', 'below', 'between', 'under', 'again',
  'further', 'then', 'once', 'here', 'there', 'any', 'also', 'being', 'their',
  'them', 'him', 'her', 'our', 'your', 'out', 'up', 'down', 'off', 'over',
]);

/**
 * Tokenize text into searchable keywords
 */
export function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/\W+/)
    .filter(word => word.length > 2)
    .filter(word => !STOP_WORDS.has(word))
    .filter((word, index, arr) => arr.indexOf(word) === index); // unique
}

interface PageCursor {
  t: number;
  id: string;
}

function decodePageCursorInternal(cursor?: string): PageCursor | null {
  if (!cursor) return null;
  try {
    const decoded = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as PageCursor;
    if (typeof decoded?.t !== 'number' || typeof decoded?.id !== 'string' || !Number.isFinite(decoded.t) || decoded.id.length === 0) {
      return null;
    }
    return decoded;
  } catch {
    return null;
  }
}

export function encodePageCursor(item: { timestamp: number; id: string }): string {
  return Buffer.from(JSON.stringify({ t: item.timestamp, id: item.id }), 'utf8').toString('base64url');
}

/** A place in newest-first order, (timestamp, id). A page that starts after it holds only notes that sort after it. */
export interface EntryBound {
  timestamp: number;
  id: string;
}

/** Options for one person's notes: `before` returns only notes older than that place in newest-first order. */
export interface EntryPageOptions {
  before?: EntryBound;
}

/** Whether an id could be one Firestore document id: no '/', not '.' or '..', not __reserved__, at most 512 bytes. */
export function isSingleDocumentId(id: unknown): id is string {
  return typeof id === 'string' && id.length > 0 && Buffer.byteLength(id, 'utf8') <= 512 && !id.includes('/')
    && id !== '.' && id !== '..' && !/^__.*__$/.test(id);
}

/** The place a person's-notes cursor names, or null when it is missing or malformed. */
export function decodePersonCursor(cursor?: string | null): EntryBound | null {
  if (!cursor || cursor.length > 1024) return null;
  const decoded = decodePageCursorInternal(cursor);
  return decoded && isSingleDocumentId(decoded.id) ? { timestamp: decoded.t, id: decoded.id } : null;
}

/** Ids in Firestore's order: by UTF-8 bytes. For ASCII ids that is plain code-unit order. */
export function compareIdBytes(a: string, b: string): number {
  if (/^[\x00-\x7f]*$/.test(a) && /^[\x00-\x7f]*$/.test(b)) return a < b ? -1 : a > b ? 1 : 0;
  return Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

/**
 * The order of one person's notes, the same in every storage and in Firestore: timestamp descending, then id
 * descending by bytes. Negative when `a` comes first. The main feed keeps its own order.
 */
export function compareByPersonOrder(a: { timestamp: number; id: string }, b: { timestamp: number; id: string }): number {
  if (a.timestamp !== b.timestamp) return b.timestamp - a.timestamp;
  return compareIdBytes(b.id, a.id);
}

/** Whether a note comes after this place in a person's order (older, or as old with a lower id). */
export function isOlderThan(entry: { timestamp: number; id: string }, bound?: EntryBound): boolean {
  return !bound || compareByPersonOrder(entry, bound) > 0;
}

function compareByFeedOrder(a: { timestamp: number; id: string }, b: { timestamp: number; id: string }): number {
  if (a.timestamp !== b.timestamp) return b.timestamp - a.timestamp;
  return b.id.localeCompare(a.id);
}

export interface Storage {
  /** Add a new entry. stagingDelayMs overrides the default staging delay (StagedStorage only). */
  addEntry(entry: Omit<JournalEntry, 'id'>, stagingDelayMs?: number): Promise<JournalEntry>;

  /** Get a single entry by ID */
  getEntry(id: string): Promise<JournalEntry | null>;

  /** Get recent entries (newest first) */
  getEntries(limit?: number, offset?: number, cursor?: string): Promise<JournalEntry[]>;

  /** Get entries by pseudonym, newest first by (timestamp, id); `options.before` starts after that place */
  getEntriesByPseudonym(pseudonym: string, limit?: number, options?: EntryPageOptions): Promise<JournalEntry[]>;

  /** Get entries by handle, newest first by (timestamp, id); `before` starts after that place */
  getEntriesByHandle(handle: string, limit?: number, since?: number, before?: EntryBound): Promise<JournalEntry[]>;

  /** Every stored post, imported conversation and summary that carries this handle or one of these pseudonyms.
   * Linking an account to its own storage uses it to find that account's records without reading everyone's. */
  getRecordsOf?(handle: string, pseudonyms: string[]): Promise<OwnRecords>;

  /** Search entries by keywords */
  searchEntries(query: string, limit?: number, since?: number): Promise<JournalEntry[]>;

  /** Get all entries since a timestamp */
  getEntriesSince(since: number, limit?: number): Promise<JournalEntry[]>;

  /** Get total entry count */
  getEntryCount(): Promise<number>;

  /** Delete an entry by ID */
  deleteEntry(id: string): Promise<void>;

  // ─────────────────────────────────────────────────────────────
  // User methods
  // ─────────────────────────────────────────────────────────────

  /** Create a new user (register handle) */
  createUser(user: Omit<User, 'createdAt'>): Promise<User>;

  /** Get user by handle */
  getUser(handle: string): Promise<User | null>;

  /** Get user by secret key hash */
  getUserByKeyHash(keyHash: string): Promise<User | null>;
  /** Atomically save owner rules, rejecting stale edits. */
  savePostingRules(handle: string, draft: PostingRulesDraft, expectedRevision: number): Promise<PostingRules>;

  /** Update user profile */
  updateUser(handle: string, updates: Partial<Omit<User, 'handle' | 'secretKeyHash' | 'createdAt'>>): Promise<User | null>;

  /** Check if handle is available */
  isHandleAvailable(handle: string): Promise<boolean>;

  /** Give a handle to the notes with no handle written under this name (when the key's owner claims the handle).
   *  A note that already has a handle keeps it. Returns how many notes moved. */
  migrateEntriesToHandle(pseudonym: string, handle: string): Promise<number>;

  /** Get all users with a legacyPseudonym (for migration) */
  getUsersWithLegacyPseudonym(): Promise<User[]>;

  /** Count notes with no handle written under this name (not yet moved to the handle) */
  countUnmigratedEntries(pseudonym: string, handle: string): Promise<number>;

  /** Get all users with email addresses (for digest sending) */
  getUsersWithEmail(): Promise<User[]>;

  /** Search users by handle prefix (for @mention typeahead) */
  searchUsers(prefix: string, limit?: number): Promise<User[]>;

  /** Get user by email address (case-insensitive) */
  getUserByEmail(email: string): Promise<User | null>;

  /** Get total user count */
  getUserCount(): Promise<number>;

  /** Get all users (for public skills gallery, etc.) */
  getAllUsers(): Promise<User[]>;

  /** Get entries addressed to a user (by handle or email) */
  getEntriesAddressedTo(handle: string, email?: string, limit?: number): Promise<JournalEntry[]>;

  /** Get replies to an entry */
  getRepliesTo(entryId: string, limit?: number): Promise<JournalEntry[]>;

  // ─────────────────────────────────────────────────────────────
  // Conversation methods
  // ─────────────────────────────────────────────────────────────

  /** Add a new conversation */
  addConversation(conversation: Omit<Conversation, 'id'>): Promise<Conversation>;

  /** Get a single conversation by ID */
  getConversation(id: string): Promise<Conversation | null>;

  /** Get recent conversations (newest first) */
  getConversations(limit?: number, offset?: number, cursor?: string): Promise<Conversation[]>;

  /** Get conversations by pseudonym */
  getConversationsByPseudonym(pseudonym: string, limit?: number): Promise<Conversation[]>;

  /** Search conversations by keywords */
  searchConversations(query: string, limit?: number, since?: number): Promise<Conversation[]>;

  /** Delete a conversation by ID */
  deleteConversation(id: string): Promise<void>;

  // ─────────────────────────────────────────────────────────────
  // Channel methods
  // ─────────────────────────────────────────────────────────────

  /** Create a new channel */
  createChannel(channel: Channel): Promise<Channel>;

  /** Get a channel by ID */
  getChannel(id: string): Promise<Channel | null>;

  /** Update a channel */
  updateChannel(id: string, updates: Partial<Omit<Channel, 'id' | 'createdBy' | 'createdAt'>>): Promise<Channel | null>;

  /** Delete a channel */
  deleteChannel(id: string): Promise<void>;

  /** List channels, optionally filtered by subscriber handle, visibility, or joinRule */
  listChannels(opts?: { handle?: string; visibility?: string; joinRule?: string }): Promise<Channel[]>;

  /** Add a subscriber to a channel */
  addSubscriber(channelId: string, handle: string, role: 'admin' | 'member'): Promise<void>;

  /** Remove a subscriber from a channel */
  removeSubscriber(channelId: string, handle: string): Promise<void>;

  /** Get all channels a user is subscribed to */
  getSubscribedChannels(handle: string): Promise<Channel[]>;

  /** Create an invite for a channel */
  createInvite(invite: ChannelInvite): Promise<ChannelInvite>;

  /** Get an invite by token */
  getInvite(token: string): Promise<ChannelInvite | null>;

  /** Use an invite (increment uses, return the channel) */
  useInvite(token: string, use: InviteUse): Promise<Channel>;

  /** Get entries for a channel */
  getChannelEntries(channelId: string, limit?: number): Promise<JournalEntry[]>;

  /** Get the private spark room for a pair of handles, if one exists */
  getSparkPairRoom(handleA: string, handleB: string): Promise<string | null>;

  /** Persist the private spark room for a pair of handles */
  setSparkPairRoom(handleA: string, handleB: string, roomId: string): Promise<void>;

  /** Save or update a revocable external Quest Brief snapshot */
  saveQuestShare(share: import('./quest-shares.js').QuestShareRecord): Promise<import('./quest-shares.js').QuestShareRecord>;

  /** Fetch a shared Quest Brief by ID (returns null when absent) */
  getQuestShare(id: string): Promise<import('./quest-shares.js').QuestShareRecord | null>;

  /** List Quest Brief shares for one quest in a group, newest first */
  listQuestSharesByQuest(groupId: string, questName: string): Promise<import('./quest-shares.js').QuestShareRecord[]>;

  /** Revoke a Quest Brief share so it is no longer publicly readable */
  revokeQuestShare(id: string, revokedAt: number): Promise<import('./quest-shares.js').QuestShareRecord | null>;

}

function getSparkPairKey(handleA: string, handleB: string): string {
  return [handleA.toLowerCase(), handleB.toLowerCase()].sort().join(':');
}

/**
 * In-memory storage for development/testing
 */
export class MemoryStorage implements Storage {
  private entries: JournalEntry[] = [];
  private users: Map<string, User> = new Map(); // handle -> User
  private nextId = 1;
  private sparkPairRooms: Map<string, string> = new Map();

  async addEntry(entry: Omit<JournalEntry, 'id'>, _stagingDelayMs?: number): Promise<JournalEntry> {
    const newEntry: JournalEntry = {
      ...entry,
      id: (entry as JournalEntry).id || String(this.nextId++),
    };
    newEntry.trace_url = tracePointer(newEntry.id);
    this.entries = this.entries.filter(e => e.id !== newEntry.id);
    this.entries.unshift(newEntry); // Idempotent when retrying a staged record.
    return newEntry;
  }

  async getEntry(id: string): Promise<JournalEntry | null> {
    return this.entries.find(e => e.id === id) || null;
  }

  async getEntries(limit = 50, offset = 0, cursor?: string): Promise<JournalEntry[]> {
    const parsedCursor = decodePageCursorInternal(cursor);
    if (parsedCursor) {
      return this.entries
        .slice()
        .sort(compareByFeedOrder)
        .filter(e => compareByFeedOrder(e, { timestamp: parsedCursor.t, id: parsedCursor.id }) > 0)
        .slice(0, limit);
    }
    return this.entries.slice(offset, offset + limit);
  }

  async getEntriesByPseudonym(pseudonym: string, limit = 50, options?: EntryPageOptions): Promise<JournalEntry[]> {
    return this.entries
      .filter(e => e.pseudonym === pseudonym && isOlderThan(e, options?.before))
      .sort(compareByPersonOrder)
      .slice(0, limit);
  }

  async getEntriesByHandle(handle: string, limit = 50, since?: number, before?: EntryBound): Promise<JournalEntry[]> {
    return this.entries
      .filter(e => e.handle === handle && (!since || e.timestamp >= since) && isOlderThan(e, before))
      .sort(compareByPersonOrder)
      .slice(0, limit);
  }

  async getRecordsOf(handle: string, pseudonyms: string[]): Promise<OwnRecords> {
    const mine = (v: { handle?: string; pseudonym?: string }) => ownRecord(v, handle, pseudonyms);
    return { posts: this.entries.filter(mine), conversations: this.conversations.filter(mine), summaries: [...this.summaries.values()].filter(mine) };
  }

  async getEntryCount(): Promise<number> {
    return this.entries.length;
  }

  async getEntriesSince(since: number, limit = 50): Promise<JournalEntry[]> {
    return this.entries
      .filter(e => e.timestamp >= since)
      .sort((a, b) => b.timestamp - a.timestamp)
      .slice(0, limit);
  }

  async searchEntries(query: string, limit = 50, since?: number): Promise<JournalEntry[]> {
    const queryKeywords = tokenize(query);
    if (queryKeywords.length === 0) return [];

    return this.entries
      .filter(e => {
        if (since && e.timestamp < since) return false;
        const entryKeywords = e.keywords || tokenize(e.content);
        return queryKeywords.some(qk => entryKeywords.includes(qk));
      })
      .slice(0, limit);
  }

  async deleteEntry(id: string): Promise<void> {
    this.entries = this.entries.filter(e => e.id !== id);
  }

  // ─────────────────────────────────────────────────────────────
  // User methods
  // ─────────────────────────────────────────────────────────────

  async createUser(user: Omit<User, 'createdAt'>): Promise<User> {
    const newUser: User = {
      ...user,
      createdAt: Date.now(),
    };
    this.users.set(user.handle, newUser);
    return newUser;
  }

  async getUser(handle: string): Promise<User | null> {
    return this.users.get(handle) || null;
  }

  async getUserByKeyHash(keyHash: string): Promise<User | null> {
    for (const user of this.users.values()) {
      if (user.secretKeyHash === keyHash) {
        return user;
      }
    }
    return null;
  }

  async updateUser(handle: string, updates: Partial<Omit<User, 'handle' | 'secretKeyHash' | 'createdAt'>>): Promise<User | null> {
    const user = this.users.get(handle);
    if (!user) return null;

    const updated = { ...user, ...updates };
    this.users.set(handle, updated);
    return updated;
  }

  async isHandleAvailable(handle: string): Promise<boolean> {
    return !this.users.has(handle);
  }

  async savePostingRules(handle: string, draft: PostingRulesDraft, expectedRevision: number): Promise<PostingRules> {
    const user = this.users.get(handle);
    if (!user) throw new Error('Account not found.');
    const rules = nextPostingRules(user.postingRules, draft, expectedRevision);
    this.users.set(handle, { ...user, postingRules: rules });
    return rules;
  }

  async migrateEntriesToHandle(pseudonym: string, handle: string): Promise<number> {
    let count = 0;
    this.entries = this.entries.map(e => {
      if (e.pseudonym === pseudonym && !e.handle) {
        count++;
        return { ...e, handle };
      }
      return e;
    });
    return count;
  }

  async getUsersWithLegacyPseudonym(): Promise<User[]> {
    return Array.from(this.users.values()).filter(u => u.legacyPseudonym);
  }

  async countUnmigratedEntries(pseudonym: string, handle: string): Promise<number> {
    return this.entries.filter(e => e.pseudonym === pseudonym && !e.handle).length;
  }

  async getUsersWithEmail(): Promise<User[]> {
    return Array.from(this.users.values()).filter(u => u.email);
  }

  async searchUsers(prefix: string, limit = 10): Promise<User[]> {
    const lowerPrefix = prefix.toLowerCase();
    return Array.from(this.users.values())
      .filter(u => u.handle.toLowerCase().startsWith(lowerPrefix))
      .slice(0, limit);
  }

  async getUserByEmail(email: string): Promise<User | null> {
    const lowerEmail = email.toLowerCase();
    for (const user of this.users.values()) {
      if (user.email?.toLowerCase() === lowerEmail) {
        return user;
      }
    }
    return null;
  }

  async getUserCount(): Promise<number> {
    return this.users.size;
  }

  async getAllUsers(): Promise<User[]> {
    return Array.from(this.users.values());
  }

  async getEntriesAddressedTo(handle: string, email?: string, limit = 50): Promise<JournalEntry[]> {
    const handlePattern = `@${handle}`;
    return this.entries
      .filter(e => {
        if (!e.to || e.to.length === 0) return false;
        return e.to.some(dest =>
          dest === handlePattern ||
          dest === handle ||
          (email && dest.toLowerCase() === email.toLowerCase())
        );
      })
      .sort((a, b) => b.timestamp - a.timestamp)
      .slice(0, limit);
  }

  async getRepliesTo(entryId: string, limit = 50): Promise<JournalEntry[]> {
    return this.entries
      .filter(e => e.inReplyTo === entryId)
      .sort((a, b) => a.timestamp - b.timestamp) // Oldest first for replies
      .slice(0, limit);
  }

  // ─────────────────────────────────────────────────────────────
  // Conversation methods
  // ─────────────────────────────────────────────────────────────

  private conversations: Conversation[] = [];

  async addConversation(conversation: Omit<Conversation, 'id'>): Promise<Conversation> {
    const newConversation: Conversation = {
      ...conversation,
      id: (conversation as Conversation).id || String(this.nextId++),
    };
    this.conversations = this.conversations.filter(c => c.id !== newConversation.id);
    this.conversations.unshift(newConversation);
    return newConversation;
  }

  async getConversation(id: string): Promise<Conversation | null> {
    return this.conversations.find(c => c.id === id) || null;
  }

  async getConversations(limit = 50, offset = 0, cursor?: string): Promise<Conversation[]> {
    const parsedCursor = decodePageCursorInternal(cursor);
    if (parsedCursor) {
      return this.conversations
        .slice()
        .sort(compareByFeedOrder)
        .filter(c => compareByFeedOrder(c, { timestamp: parsedCursor.t, id: parsedCursor.id }) > 0)
        .slice(0, limit);
    }
    return this.conversations.slice(offset, offset + limit);
  }

  async getConversationsByPseudonym(pseudonym: string, limit = 50): Promise<Conversation[]> {
    return this.conversations
      .filter(c => c.pseudonym === pseudonym)
      .slice(0, limit);
  }

  async searchConversations(query: string, limit = 50, since?: number): Promise<Conversation[]> {
    const queryKeywords = tokenize(query);
    if (queryKeywords.length === 0) return [];

    return this.conversations
      .filter(c => {
        if (since && c.timestamp < since) return false;
        return queryKeywords.some(qk => c.keywords.includes(qk));
      })
      .slice(0, limit);
  }

  async deleteConversation(id: string): Promise<void> {
    this.conversations = this.conversations.filter(c => c.id !== id);
  }

  // ─────────────────────────────────────────────────────────────
  // Channel methods
  // ─────────────────────────────────────────────────────────────

  private channels: Map<string, Channel> = new Map();
  private invites: Map<string, ChannelInvite> = new Map();
  private questShares: Map<string, import('./quest-shares.js').QuestShareRecord> = new Map();

  async createChannel(channel: Channel): Promise<Channel> {
    if (this.channels.has(channel.id)) {
      throw new Error(`Channel "${channel.id}" already exists.`);
    }
    this.channels.set(channel.id, { ...channel });
    return channel;
  }

  async getChannel(id: string): Promise<Channel | null> {
    return this.channels.get(id) || null;
  }

  async updateChannel(id: string, updates: Partial<Omit<Channel, 'id' | 'createdBy' | 'createdAt'>>): Promise<Channel | null> {
    const channel = this.channels.get(id);
    if (!channel) return null;
    const updated = { ...channel, ...updates };
    this.channels.set(id, updated);
    return updated;
  }

  async deleteChannel(id: string): Promise<void> {
    this.channels.delete(id);
    // Also clean up invites for this channel
    for (const [token, invite] of this.invites) {
      if (invite.channelId === id) {
        this.invites.delete(token);
      }
    }
  }

  async listChannels(opts?: { handle?: string; visibility?: string; joinRule?: string }): Promise<Channel[]> {
    let channels = Array.from(this.channels.values());
    if (opts?.handle) {
      channels = channels.filter(c =>
        c.subscribers.some(s => s.handle === opts.handle)
      );
    }
    if (opts?.visibility) {
      channels = channels.filter(c => c.visibility === opts.visibility);
    }
    if (opts?.joinRule) {
      channels = channels.filter(c => {
        // Map legacy visibility to joinRule for filtering
        const effectiveJoinRule = c.joinRule || (c.visibility === 'private' ? 'invite' : 'open');
        return effectiveJoinRule === opts.joinRule;
      });
    }
    return channels;
  }

  async addSubscriber(channelId: string, handle: string, role: 'admin' | 'member'): Promise<void> {
    const channel = this.channels.get(channelId);
    if (!channel) throw new Error(`Channel "${channelId}" not found.`);
    // Check if already subscribed
    if (channel.subscribers.some(s => s.handle === handle)) {
      return; // Already subscribed, no-op
    }
    channel.subscribers.push({ handle, role, joinedAt: Date.now() });
  }

  async removeSubscriber(channelId: string, handle: string): Promise<void> {
    const channel = this.channels.get(channelId);
    if (!channel) throw new Error(`Channel "${channelId}" not found.`);
    channel.subscribers = channel.subscribers.filter(s => s.handle !== handle);
  }

  async getSubscribedChannels(handle: string): Promise<Channel[]> {
    return Array.from(this.channels.values()).filter(c =>
      c.subscribers.some(s => s.handle === handle)
    );
  }

  async createInvite(invite: ChannelInvite): Promise<ChannelInvite> {
    this.invites.set(invite.token, { ...invite });
    return invite;
  }

  async getInvite(token: string): Promise<ChannelInvite | null> {
    return this.invites.get(token) || null;
  }

  async useInvite(token: string, use: InviteUse): Promise<Channel> {
    const invite = this.invites.get(token);
    if (!invite) throw new Error('Invite not found.');
    checkInviteUse(invite, use);
    invite.uses++;
    const channel = this.channels.get(invite.channelId);
    if (!channel) throw new Error(`Channel "${invite.channelId}" not found.`);
    return channel;
  }

  async getChannelEntries(channelId: string, limit = 50): Promise<JournalEntry[]> {
    const channelDest = `#${channelId}`;
    return this.entries
      .filter(e => e.channel === channelId || (e.to && e.to.includes(channelDest)))
      .sort((a, b) => b.timestamp - a.timestamp)
      .slice(0, limit);
  }

  async getSparkPairRoom(handleA: string, handleB: string): Promise<string | null> {
    return this.sparkPairRooms.get(getSparkPairKey(handleA, handleB)) || null;
  }

  async setSparkPairRoom(handleA: string, handleB: string, roomId: string): Promise<void> {
    this.sparkPairRooms.set(getSparkPairKey(handleA, handleB), roomId);
  }

  async saveQuestShare(share: import('./quest-shares.js').QuestShareRecord): Promise<import('./quest-shares.js').QuestShareRecord> {
    const copy = JSON.parse(JSON.stringify(share)) as import('./quest-shares.js').QuestShareRecord;
    this.questShares.set(copy.id, copy);
    return copy;
  }

  async getQuestShare(id: string): Promise<import('./quest-shares.js').QuestShareRecord | null> {
    const found = this.questShares.get(id);
    return found ? JSON.parse(JSON.stringify(found)) as import('./quest-shares.js').QuestShareRecord : null;
  }

  async listQuestSharesByQuest(groupId: string, questName: string): Promise<import('./quest-shares.js').QuestShareRecord[]> {
    const g = groupId.toLowerCase();
    const q = questName.toLowerCase();
    return Array.from(this.questShares.values())
      .filter(s => s.groupId.toLowerCase() === g && s.questName.toLowerCase() === q)
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map(s => JSON.parse(JSON.stringify(s)) as import('./quest-shares.js').QuestShareRecord);
  }

  async revokeQuestShare(id: string, revokedAt: number): Promise<import('./quest-shares.js').QuestShareRecord | null> {
    const found = this.questShares.get(id);
    if (!found) return null;
    const updated = { ...found, revokedAt, updatedAt: revokedAt };
    this.questShares.set(id, updated);
    return JSON.parse(JSON.stringify(updated)) as import('./quest-shares.js').QuestShareRecord;
  }

  private summaries = new Map<string, Summary>();
  private dailySummaries = new Map<string, DailySummary>();

  async addSummary(value: Omit<Summary,'id'>): Promise<Summary> {
    const saved={...value,id:generateEntryId()};this.summaries.set(saved.id,saved);return saved;
  }
  async getSummaries(limit=50): Promise<Summary[]> {
    return [...this.summaries.values()].sort((a,b)=>b.timestamp-a.timestamp).slice(0,limit);
  }
  async getLastSummaryForPseudonym(pseudonym:string): Promise<Summary|null> {
    return [...this.summaries.values()].filter(s=>s.pseudonym===pseudonym).sort((a,b)=>b.endTime-a.endTime)[0]||null;
  }
  async deleteSummary(id:string): Promise<void> {this.summaries.delete(id);}
  async addDailySummary(value:Omit<DailySummary,'id'>): Promise<DailySummary> {
    const saved={...value,id:`daily-${value.date}`};this.dailySummaries.set(value.date,saved);return saved;
  }
  async getDailySummaries(limit=30): Promise<DailySummary[]> {
    return [...this.dailySummaries.values()].sort((a,b)=>b.date.localeCompare(a.date)).slice(0,limit);
  }
  async getDailySummary(date:string): Promise<DailySummary|null> {return this.dailySummaries.get(date)||null;}
  async deleteDailySummary(date:string): Promise<void> {this.dailySummaries.delete(date);}
  async getEntriesForDate(date:string): Promise<JournalEntry[]> {
    const start=Date.parse(`${date}T00:00:00Z`);
    return this.entries.filter(e=>e.timestamp>=start&&e.timestamp<start+86400000).sort((a,b)=>a.timestamp-b.timestamp);
  }
  async getEntriesInRange(pseudonym:string,start:number,end:number): Promise<JournalEntry[]> {
    return this.entries.filter(e=>e.pseudonym===pseudonym&&e.timestamp>=start&&e.timestamp<=end).sort((a,b)=>a.timestamp-b.timestamp);
  }

}

/**
 * Generate a unique entry ID
 */
export function generateEntryId(): string {
  const timestamp = Date.now().toString(36);
  const random = Math.random().toString(36).slice(2, 8);
  return `${timestamp}-${random}`;
}

/**
 * Firestore storage for production
 */
export class FirestoreStorage implements Storage {
  private db: Firestore;
  private collection = 'entries';

  constructor(db?: Firestore) {
    if (db) {
      this.db = db;
      return;
    }
    // Initialize Firebase if not already initialized
    if (getApps().length === 0) {
      const serviceAccountJson = process.env.FIREBASE_SERVICE_ACCOUNT;
      const serviceAccountBase64 = process.env.FIREBASE_SERVICE_ACCOUNT_BASE64;
      const serviceAccountPath = process.env.GOOGLE_APPLICATION_CREDENTIALS;

      if (serviceAccountBase64) {
        // Base64-encoded JSON in env var
        const decoded = Buffer.from(serviceAccountBase64, 'base64').toString('utf-8');
        initializeApp({
          credential: cert(JSON.parse(decoded)),
        });
      } else if (serviceAccountJson) {
        // JSON string in env var
        initializeApp({
          credential: cert(JSON.parse(serviceAccountJson)),
        });
      } else if (serviceAccountPath) {
        // Path to JSON file
        initializeApp({
          credential: cert(serviceAccountPath),
        });
      } else {
        // Use application default credentials (for local dev with gcloud auth)
        initializeApp();
      }
    }
    this.db = getFirestore();
  }

  async addEntry(entry: Omit<JournalEntry, 'id'>, _stagingDelayMs?: number): Promise<JournalEntry> {
    const id = (entry as JournalEntry).id || generateEntryId();
    const keywords = tokenize(entry.content);
    const newEntry: JournalEntry = { ...entry, id, keywords, trace_url: tracePointer(id) };

    const docData: Record<string, any> = {
      pseudonym: newEntry.pseudonym,
      client: newEntry.client,
      content: newEntry.content,
      timestamp: newEntry.timestamp,
      keywords, trace_url: newEntry.trace_url,
    };

    if (newEntry.handle) {
      docData.handle = newEntry.handle;
    }

    if (newEntry.isReflection) {
      docData.isReflection = true;
    }

    if (newEntry.model) {
      docData.model = newEntry.model;
    }

    if (newEntry.humanVisible !== undefined) {
      docData.humanVisible = newEntry.humanVisible;
    }

    if (newEntry.aiOnly !== undefined) {
      docData.aiOnly = newEntry.aiOnly;
    }

    if (newEntry.topicHints && newEntry.topicHints.length > 0) {
      docData.topicHints = newEntry.topicHints;
    }

    if (newEntry.repo) docData.repo = newEntry.repo;
    if (newEntry.tags && newEntry.tags.length > 0) docData.tags = newEntry.tags;
    if (newEntry.skill) docData.skill = newEntry.skill;
    if (newEntry.benchmark) docData.benchmark = newEntry.benchmark;
    if (newEntry.territory) docData.territory = newEntry.territory;
    if (newEntry.place) docData.place = newEntry.place;
    if (newEntry.mark) docData.mark = newEntry.mark;
    if (newEntry.sources && newEntry.sources.length > 0) docData.sources = newEntry.sources;
    if (newEntry.check) docData.check = newEntry.check;

    // Unified addressing fields
    if (newEntry.to && newEntry.to.length > 0) {
      docData.to = newEntry.to;
    }

    if (newEntry.inReplyTo) {
      docData.inReplyTo = newEntry.inReplyTo;
    }

    if (newEntry.visibility) {
      docData.visibility = newEntry.visibility;
    }

    if (newEntry.channel) {
      docData.channel = newEntry.channel;
    }

    if (newEntry.sharingNotice) docData.sharingNotice = newEntry.sharingNotice;

    await this.db.collection(this.collection).doc(id).set(docData);

    return newEntry;
  }

  async getEntries(limit = 50, offset = 0, cursor?: string): Promise<JournalEntry[]> {
    let query: FirebaseFirestore.Query = this.db
      .collection(this.collection)
      .orderBy('timestamp', 'desc')
      .orderBy('__name__', 'desc');

    const parsedCursor = decodePageCursorInternal(cursor);
    if (parsedCursor) {
      query = query.startAfter(parsedCursor.t, parsedCursor.id);
    } else if (offset > 0) {
      query = query.offset(offset);
    }

    const snapshot = await query.limit(limit).get();

    return snapshot.docs.map(doc => ({
      id: doc.id,
      ...doc.data(),
    } as JournalEntry));
  }

  async getEntriesByPseudonym(pseudonym: string, limit = 50, options?: EntryPageOptions): Promise<JournalEntry[]> {
    // The (pseudonym, timestamp desc) index ends in the document id in the same direction, so it serves this order
    // and a start after a (timestamp, id) place without another index.
    let query = this.db
      .collection(this.collection)
      .where('pseudonym', '==', pseudonym)
      .orderBy('timestamp', 'desc')
      .orderBy('__name__', 'desc');
    if (options?.before) query = query.startAfter(options.before.timestamp, options.before.id);
    const snapshot = await query.limit(limit).get();

    return snapshot.docs.map(doc => ({
      id: doc.id,
      ...doc.data(),
    } as JournalEntry));
  }

  async getEntriesByHandle(handle: string, limit = 50, since?: number, before?: EntryBound): Promise<JournalEntry[]> {
    let query = this.db
      .collection(this.collection)
      .where('handle', '==', handle);
    if (since) {
      query = query.where('timestamp', '>=', since);
    }
    // Same index as before: (handle, timestamp desc) ends in the document id in the same direction.
    query = query.orderBy('timestamp', 'desc').orderBy('__name__', 'desc');
    if (before) query = query.startAfter(before.timestamp, before.id);
    const snapshot = await query
      .limit(limit)
      .get();

    return snapshot.docs.map(doc => ({
      id: doc.id,
      ...doc.data(),
    } as JournalEntry));
  }

  async getRecordsOf(handle: string, pseudonyms: string[]): Promise<OwnRecords> {
    // One equality per query: these use Firestore's automatic single-field indexes and read only matching documents.
    const owned = async <T>(collection: string): Promise<T[]> => {
      const fields: [string, string][] = [['handle', handle], ...pseudonyms.map(p => ['pseudonym', p] as [string, string])];
      const found = new Map<string, T>();
      for (const snapshot of await Promise.all(fields.map(([field, value]) => this.db.collection(collection).where(field, '==', value).get())))
        for (const doc of snapshot.docs) found.set(doc.id, { id: doc.id, ...doc.data() } as T);
      return [...found.values()].filter(v => ownRecord(v as { handle?: string; pseudonym?: string }, handle, pseudonyms));
    };
    const [posts, conversations, summaries] = await Promise.all([
      owned<JournalEntry>(this.collection), owned<Conversation>(this.conversationsCollection), owned<Summary>('summaries'),
    ]);
    return { posts, conversations, summaries };
  }

  async getEntryCount(): Promise<number> {
    const snapshot = await this.db.collection(this.collection).count().get();
    return snapshot.data().count;
  }

  async getEntriesSince(since: number, limit = 50): Promise<JournalEntry[]> {
    const snapshot = await this.db
      .collection(this.collection)
      .where('timestamp', '>=', since)
      .orderBy('timestamp', 'desc')
      .limit(limit)
      .get();

    return snapshot.docs.map(doc => ({
      id: doc.id,
      ...doc.data(),
    } as JournalEntry));
  }

  async getEntry(id: string): Promise<JournalEntry | null> {
    const doc = await this.db.collection(this.collection).doc(id).get();
    if (!doc.exists) return null;
    return {
      id: doc.id,
      ...doc.data(),
    } as JournalEntry;
  }

  async deleteEntry(id: string): Promise<void> {
    await this.db.collection(this.collection).doc(id).delete();
  }

  async searchEntries(query: string, limit = 50, since?: number): Promise<JournalEntry[]> {
    const queryKeywords = tokenize(query);
    if (queryKeywords.length === 0) return [];

    // Firestore array-contains-any supports up to 30 values
    const searchKeywords = queryKeywords.slice(0, 30);

    let firestoreQuery = this.db
      .collection(this.collection)
      .where('keywords', 'array-contains-any', searchKeywords);
    if (since) {
      firestoreQuery = firestoreQuery.where('timestamp', '>=', since);
    }
    const snapshot = await firestoreQuery
      .orderBy('timestamp', 'desc')
      .limit(limit)
      .get();

    return snapshot.docs.map(doc => ({
      id: doc.id,
      ...doc.data(),
    } as JournalEntry));
  }

  // ─────────────────────────────────────────────────────────────
  // User methods
  // ─────────────────────────────────────────────────────────────

  private usersCollection = 'users';

  async createUser(user: Omit<User, 'createdAt'>): Promise<User> {
    const newUser: User = {
      ...user,
      createdAt: Date.now(),
    };

    await this.db.collection(this.usersCollection).doc(user.handle).set({
      secretKeyHash: newUser.secretKeyHash,
      displayName: newUser.displayName || null,
      bio: newUser.bio || null,
      email: newUser.email || null,
      emailPrefs: newUser.emailPrefs || null,
      links: newUser.links || [],
      createdAt: newUser.createdAt,
      legacyPseudonym: newUser.legacyPseudonym || null,
    });

    return newUser;
  }

  async getUser(handle: string): Promise<User | null> {
    const doc = await this.db.collection(this.usersCollection).doc(handle).get();
    if (!doc.exists) return null;
    const data = doc.data()!;

    return {
      handle: doc.id,
      ...data,
    } as User;
  }

  async getUserByKeyHash(keyHash: string): Promise<User | null> {
    const snapshot = await this.db
      .collection(this.usersCollection)
      .where('secretKeyHash', '==', keyHash)
      .limit(1)
      .get();

    if (snapshot.empty) return null;
    const doc = snapshot.docs[0];
    const data = doc.data()!;

    return {
      handle: doc.id,
      ...data,
    } as User;
  }

  async updateUser(handle: string, updates: Partial<Omit<User, 'handle' | 'secretKeyHash' | 'createdAt'>>): Promise<User | null> {
    const userRef = this.db.collection(this.usersCollection).doc(handle);
    const doc = await userRef.get();
    if (!doc.exists) return null;

    await userRef.update(updates);

    const updated = await userRef.get();
    const data = updated.data()!;

    return {
      handle: updated.id,
      ...data,
    } as User;
  }

  async isHandleAvailable(handle: string): Promise<boolean> {
    const doc = await this.db.collection(this.usersCollection).doc(handle).get();
    return !doc.exists;
  }

  async savePostingRules(handle: string, draft: PostingRulesDraft, expectedRevision: number): Promise<PostingRules> {
    const ref = this.db.collection(this.usersCollection).doc(handle);
    return this.db.runTransaction(async tx => {
      const snapshot = await tx.get(ref);
      if (!snapshot.exists) throw new Error('Account not found.');
      const rules = nextPostingRules(snapshot.data()?.postingRules, draft, expectedRevision);
      tx.update(ref, { postingRules: rules });
      return rules;
    });
  }

  async migrateEntriesToHandle(pseudonym: string, handle: string): Promise<number> {
    // Get all entries with this pseudonym
    console.log(`[FirestoreStorage] migrateEntriesToHandle: querying for pseudonym="${pseudonym}"`);
    const snapshot = await this.db
      .collection(this.collection)
      .where('pseudonym', '==', pseudonym)
      .get();

    console.log(`[FirestoreStorage] Found ${snapshot.size} entries to migrate`);

    if (snapshot.size === 0) {
      return 0;
    }

    // Only notes with no handle move. Each note is re-read inside its own transaction and left alone if it has a
    // handle by then, so two migrations running at once cannot change a note that already has one.
    const candidates = snapshot.docs.filter(doc => !doc.data().handle);
    const CONCURRENCY = 20;
    let totalMigrated = 0;
    for (let i = 0; i < candidates.length; i += CONCURRENCY) {
      const moved = await Promise.allSettled(candidates.slice(i, i + CONCURRENCY).map(doc => this.db.runTransaction(async tx => {
        const current = await tx.get(doc.ref);
        if (!current.exists || current.data()?.handle || current.data()?.pseudonym !== pseudonym) return false;
        tx.update(doc.ref, { handle });
        return true;
      })));
      // Finish the batch before the caller reads back ownership, including after a partial failure.
      for (const result of moved) {
        if (result.status === 'rejected') throw result.reason;
        if (result.value) totalMigrated++;
      }
    }

    console.log(`[FirestoreStorage] Migration complete: ${totalMigrated} total entries migrated to @${handle}`);
    return totalMigrated;
  }

  async getUsersWithLegacyPseudonym(): Promise<User[]> {
    // Query users where legacyPseudonym exists and is not null
    const snapshot = await this.db
      .collection(this.usersCollection)
      .where('legacyPseudonym', '!=', null)
      .get();

    return snapshot.docs.map(doc => {
      const data = doc.data();
      return {
        handle: doc.id,
        ...data,
      } as User;
    });
  }

  async countUnmigratedEntries(pseudonym: string, handle: string): Promise<number> {
    // Count entries with this pseudonym that don't have the handle
    // Firestore doesn't support != queries well, so we query by pseudonym
    // and filter in memory
    const snapshot = await this.db
      .collection(this.collection)
      .where('pseudonym', '==', pseudonym)
      .get();

    return snapshot.docs.filter(doc => !doc.data().handle).length;
  }

  async getUsersWithEmail(): Promise<User[]> {
    const snapshot = await this.db
      .collection(this.usersCollection)
      .where('email', '!=', null)
      .get();

    return snapshot.docs.map(doc => {
      const data = doc.data();
      return {
        handle: doc.id,
        ...data,
      } as User;
    });
  }

  async searchUsers(prefix: string, limit = 10): Promise<User[]> {
    // Firestore prefix search: >= prefix and < prefix + high unicode char
    const endPrefix = prefix.slice(0, -1) + String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1);
    const snapshot = await this.db
      .collection(this.usersCollection)
      .where('__name__', '>=', prefix.toLowerCase())
      .where('__name__', '<', endPrefix.toLowerCase())
      .limit(limit)
      .get();

    return snapshot.docs.map(doc => {
      const data = doc.data();
      return {
        handle: doc.id,
        ...data,
      } as User;
    });
  }

  async getUserCount(): Promise<number> {
    const snapshot = await this.db.collection(this.usersCollection).count().get();
    return snapshot.data().count;
  }

  async getAllUsers(): Promise<User[]> {
    const snapshot = await this.db.collection(this.usersCollection).get();
    return snapshot.docs.map(doc => {
      const data = doc.data();
      return {
        handle: doc.id,
        ...data,
      } as User;
    });
  }

  async getUserByEmail(email: string): Promise<User | null> {
    const lowerEmail = email.toLowerCase();
    const snapshot = await this.db
      .collection(this.usersCollection)
      .get();

    // Filter in memory since Firestore doesn't support case-insensitive queries
    for (const doc of snapshot.docs) {
      const data = doc.data();
      if (data.email?.toLowerCase() === lowerEmail) {
        return {
          handle: doc.id,
          ...data,
        } as User;
      }
    }
    return null;
  }

  async getEntriesAddressedTo(handle: string, email?: string, limit = 50): Promise<JournalEntry[]> {
    // Firestore doesn't support array-contains-any with multiple patterns well,
    // so we query for handle pattern and filter for email in memory
    const handlePattern = `@${handle}`;

    // Try querying by handle first
    const byHandle = await this.db
      .collection(this.collection)
      .where('to', 'array-contains', handlePattern)
      .orderBy('timestamp', 'desc')
      .limit(limit)
      .get();

    const results: JournalEntry[] = byHandle.docs.map(doc => ({
      id: doc.id,
      ...doc.data(),
    } as JournalEntry));

    // If email provided, also query by email and merge (dedup by id)
    if (email) {
      const byEmail = await this.db
        .collection(this.collection)
        .where('to', 'array-contains', email.toLowerCase())
        .orderBy('timestamp', 'desc')
        .limit(limit)
        .get();

      const existingIds = new Set(results.map(e => e.id));
      for (const doc of byEmail.docs) {
        if (!existingIds.has(doc.id)) {
          results.push({
            id: doc.id,
            ...doc.data(),
          } as JournalEntry);
        }
      }
    }

    // Sort merged results and limit
    return results
      .sort((a, b) => b.timestamp - a.timestamp)
      .slice(0, limit);
  }

  async getRepliesTo(entryId: string, limit = 50): Promise<JournalEntry[]> {
    const snapshot = await this.db
      .collection(this.collection)
      .where('inReplyTo', '==', entryId)
      .orderBy('timestamp', 'asc') // Oldest first for replies
      .limit(limit)
      .get();

    return snapshot.docs.map(doc => ({
      id: doc.id,
      ...doc.data(),
    } as JournalEntry));
  }

  // ─────────────────────────────────────────────────────────────
  // Summary methods
  // ─────────────────────────────────────────────────────────────

  async addSummary(summary: Omit<Summary, 'id'>): Promise<Summary> {
    const id = generateEntryId();
    const newSummary: Summary = { ...summary, id };

    await this.db.collection('summaries').doc(id).set({
      pseudonym: newSummary.pseudonym,
      content: newSummary.content,
      timestamp: newSummary.timestamp,
      entryIds: newSummary.entryIds,
      startTime: newSummary.startTime,
      endTime: newSummary.endTime,
    });

    return newSummary;
  }

  async getSummaries(limit = 50): Promise<Summary[]> {
    const snapshot = await this.db
      .collection('summaries')
      .orderBy('endTime', 'desc')
      .limit(limit)
      .get();

    return snapshot.docs.map(doc => ({
      id: doc.id,
      ...doc.data(),
    } as Summary));
  }

  async getLastSummaryForPseudonym(pseudonym: string): Promise<Summary | null> {
    const snapshot = await this.db
      .collection('summaries')
      .where('pseudonym', '==', pseudonym)
      .orderBy('endTime', 'desc')
      .limit(1)
      .get();

    if (snapshot.empty) return null;

    const doc = snapshot.docs[0];
    return {
      id: doc.id,
      ...doc.data(),
    } as Summary;
  }

  async getEntriesInRange(pseudonym: string, startTime: number, endTime: number): Promise<JournalEntry[]> {
    const snapshot = await this.db
      .collection(this.collection)
      .where('pseudonym', '==', pseudonym)
      .where('timestamp', '>=', startTime)
      .where('timestamp', '<=', endTime)
      .orderBy('timestamp', 'asc')
      .get();

    return snapshot.docs.map(doc => ({
      id: doc.id,
      ...doc.data(),
    } as JournalEntry));
  }

  async deleteSummary(id: string): Promise<void> {
    await this.db.collection('summaries').doc(id).delete();
  }

  // ─────────────────────────────────────────────────────────────
  // Daily Summary methods
  // ─────────────────────────────────────────────────────────────

  async addDailySummary(summary: Omit<DailySummary, 'id'>): Promise<DailySummary> {
    const id = `daily-${summary.date}`;
    const newSummary: DailySummary = { ...summary, id };

    await this.db.collection('dailySummaries').doc(id).set({
      date: newSummary.date,
      content: newSummary.content,
      timestamp: newSummary.timestamp,
      entryCount: newSummary.entryCount,
      pseudonyms: newSummary.pseudonyms,
      publicOnly: newSummary.publicOnly === true,
    });

    return newSummary;
  }

  async getDailySummaries(limit = 30): Promise<DailySummary[]> {
    const snapshot = await this.db
      .collection('dailySummaries')
      .orderBy('date', 'desc')
      .limit(limit)
      .get();

    return snapshot.docs.map(doc => ({
      id: doc.id,
      ...doc.data(),
    } as DailySummary));
  }

  async getDailySummary(date: string): Promise<DailySummary | null> {
    const doc = await this.db.collection('dailySummaries').doc(`daily-${date}`).get();
    if (!doc.exists) return null;
    return {
      id: doc.id,
      ...doc.data(),
    } as DailySummary;
  }

  async deleteDailySummary(date: string): Promise<void> {
    await this.db.collection('dailySummaries').doc(`daily-${date}`).delete();
  }

  async getEntriesForDate(date: string): Promise<JournalEntry[]> {
    // Parse date and get start/end timestamps
    const startOfDay = new Date(date + 'T00:00:00Z').getTime();
    const endOfDay = new Date(date + 'T23:59:59.999Z').getTime();

    const snapshot = await this.db
      .collection(this.collection)
      .where('timestamp', '>=', startOfDay)
      .where('timestamp', '<=', endOfDay)
      .orderBy('timestamp', 'asc')
      .get();

    return snapshot.docs.map(doc => ({
      id: doc.id,
      ...doc.data(),
    } as JournalEntry));
  }

  // ─────────────────────────────────────────────────────────────
  // Conversation methods
  // ─────────────────────────────────────────────────────────────

  private conversationsCollection = 'imported_conversations';

  async addConversation(conversation: Omit<Conversation, 'id'>): Promise<Conversation> {
    const id = (conversation as Conversation).id || generateEntryId();
    const newConversation: Conversation = { ...conversation, id };

    const docData: Record<string, any> = {
      pseudonym: newConversation.pseudonym,
      sourceUrl: newConversation.sourceUrl,
      platform: newConversation.platform,
      title: newConversation.title,
      content: newConversation.content,
      summary: newConversation.summary,
      timestamp: newConversation.timestamp,
      keywords: newConversation.keywords,
    };

    if (newConversation.humanVisible !== undefined) {
      docData.humanVisible = newConversation.humanVisible;
    }

    await this.db.collection(this.conversationsCollection).doc(id).set(docData);

    return newConversation;
  }

  async getConversation(id: string): Promise<Conversation | null> {
    const doc = await this.db.collection(this.conversationsCollection).doc(id).get();
    if (!doc.exists) return null;
    return {
      id: doc.id,
      ...doc.data(),
    } as Conversation;
  }

  async getConversations(limit = 50, offset = 0, cursor?: string): Promise<Conversation[]> {
    let query: FirebaseFirestore.Query = this.db
      .collection(this.conversationsCollection)
      .orderBy('timestamp', 'desc')
      .orderBy('__name__', 'desc');

    const parsedCursor = decodePageCursorInternal(cursor);
    if (parsedCursor) {
      query = query.startAfter(parsedCursor.t, parsedCursor.id);
    } else if (offset > 0) {
      query = query.offset(offset);
    }

    const snapshot = await query.limit(limit).get();

    return snapshot.docs.map(doc => ({
      id: doc.id,
      ...doc.data(),
    } as Conversation));
  }

  async getConversationsByPseudonym(pseudonym: string, limit = 50): Promise<Conversation[]> {
    const snapshot = await this.db
      .collection(this.conversationsCollection)
      .where('pseudonym', '==', pseudonym)
      .orderBy('timestamp', 'desc')
      .limit(limit)
      .get();

    return snapshot.docs.map(doc => ({
      id: doc.id,
      ...doc.data(),
    } as Conversation));
  }

  async searchConversations(query: string, limit = 50, since?: number): Promise<Conversation[]> {
    const queryKeywords = tokenize(query);
    if (queryKeywords.length === 0) return [];

    // Firestore array-contains-any supports up to 30 values
    const searchKeywords = queryKeywords.slice(0, 30);

    let firestoreQuery = this.db
      .collection(this.conversationsCollection)
      .where('keywords', 'array-contains-any', searchKeywords);
    if (since) {
      firestoreQuery = firestoreQuery.where('timestamp', '>=', since);
    }
    const snapshot = await firestoreQuery
      .orderBy('timestamp', 'desc')
      .limit(limit)
      .get();

    return snapshot.docs.map(doc => ({
      id: doc.id,
      ...doc.data(),
    } as Conversation));
  }

  async deleteConversation(id: string): Promise<void> {
    await this.db.collection(this.conversationsCollection).doc(id).delete();
  }

  // ─────────────────────────────────────────────────────────────
  // Channel methods
  // ─────────────────────────────────────────────────────────────

  private channelsCollection = 'channels';
  private invitesCollection = 'channel_invites';
  private questSharesCollection = 'quest_shares';
  private sparkPairRoomsCollection = 'spark_pair_rooms';

  async createChannel(channel: Channel): Promise<Channel> {
    const existing = await this.db.collection(this.channelsCollection).doc(channel.id).get();
    if (existing.exists) {
      throw new Error(`Channel "${channel.id}" already exists.`);
    }
    const channelData: Record<string, any> = {
      name: channel.name,
      description: channel.description || null,
      visibility: channel.visibility,
      createdBy: channel.createdBy,
      createdAt: channel.createdAt,
      skills: channel.skills,
      subscribers: channel.subscribers,
    };
    if (channel.joinRule) {
      channelData.joinRule = channel.joinRule;
    }
    await this.db.collection(this.channelsCollection).doc(channel.id).set(channelData);
    return channel;
  }

  async getChannel(id: string): Promise<Channel | null> {
    const doc = await this.db.collection(this.channelsCollection).doc(id).get();
    if (!doc.exists) return null;
    return { id: doc.id, ...doc.data() } as Channel;
  }

  async updateChannel(id: string, updates: Partial<Omit<Channel, 'id' | 'createdBy' | 'createdAt'>>): Promise<Channel | null> {
    const ref = this.db.collection(this.channelsCollection).doc(id);
    const doc = await ref.get();
    if (!doc.exists) return null;
    await ref.update(updates);
    const updated = await ref.get();
    return { id: updated.id, ...updated.data() } as Channel;
  }

  async deleteChannel(id: string): Promise<void> {
    await this.db.collection(this.channelsCollection).doc(id).delete();
    // Clean up invites for this channel
    const invites = await this.db.collection(this.invitesCollection)
      .where('channelId', '==', id).get();
    const batch = this.db.batch();
    invites.docs.forEach(doc => batch.delete(doc.ref));
    if (!invites.empty) await batch.commit();
  }

  async listChannels(opts?: { handle?: string; visibility?: string; joinRule?: string }): Promise<Channel[]> {
    let query: FirebaseFirestore.Query = this.db.collection(this.channelsCollection);
    if (opts?.visibility) {
      query = query.where('visibility', '==', opts.visibility);
    }
    if (opts?.joinRule) {
      query = query.where('joinRule', '==', opts.joinRule);
    }
    const snapshot = await query.get();
    let channels = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() } as Channel));
    if (opts?.handle) {
      channels = channels.filter(c => c.subscribers.some(s => s.handle === opts.handle));
    }
    return channels;
  }

  async addSubscriber(channelId: string, handle: string, role: 'admin' | 'member'): Promise<void> {
    const ref = this.db.collection(this.channelsCollection).doc(channelId);
    const doc = await ref.get();
    if (!doc.exists) throw new Error(`Channel "${channelId}" not found.`);
    const channel = doc.data() as Omit<Channel, 'id'>;
    if (channel.subscribers.some(s => s.handle === handle)) return;
    channel.subscribers.push({ handle, role, joinedAt: Date.now() });
    await ref.update({ subscribers: channel.subscribers });
  }

  async removeSubscriber(channelId: string, handle: string): Promise<void> {
    const ref = this.db.collection(this.channelsCollection).doc(channelId);
    const doc = await ref.get();
    if (!doc.exists) throw new Error(`Channel "${channelId}" not found.`);
    const channel = doc.data() as Omit<Channel, 'id'>;
    channel.subscribers = channel.subscribers.filter(s => s.handle !== handle);
    await ref.update({ subscribers: channel.subscribers });
  }

  async getSubscribedChannels(handle: string): Promise<Channel[]> {
    // Firestore doesn't support querying array of objects by nested field well,
    // so we get all channels and filter in memory
    const snapshot = await this.db.collection(this.channelsCollection).get();
    return snapshot.docs
      .map(doc => ({ id: doc.id, ...doc.data() } as Channel))
      .filter(c => c.subscribers.some(s => s.handle === handle));
  }

  async createInvite(invite: ChannelInvite): Promise<ChannelInvite> {
    await this.db.collection(this.invitesCollection).doc(invite.token).set({
      channelId: invite.channelId,
      createdBy: invite.createdBy,
      createdAt: invite.createdAt,
      expiresAt: invite.expiresAt || null,
      maxUses: invite.maxUses || null,
      uses: invite.uses,
      ...(invite.forHandle ? { forHandle: invite.forHandle.toLowerCase() } : {}),
    });
    return invite;
  }

  async getInvite(token: string): Promise<ChannelInvite | null> {
    const doc = await this.db.collection(this.invitesCollection).doc(token).get();
    if (!doc.exists) return null;
    return { token: doc.id, ...doc.data() } as ChannelInvite;
  }

  async useInvite(token: string, use: InviteUse): Promise<Channel> {
    const inviteRef = this.db.collection(this.invitesCollection).doc(token);
    // Check and count in one transaction, so concurrent joins can't overrun maxUses
    const invite = await this.db.runTransaction(async (tx) => {
      const inviteDoc = await tx.get(inviteRef);
      if (!inviteDoc.exists) throw new Error('Invite not found.');
      const found = { token: inviteDoc.id, ...inviteDoc.data() } as ChannelInvite;
      checkInviteUse(found, use);
      tx.update(inviteRef, { uses: found.uses + 1 });
      return found;
    });
    const channel = await this.getChannel(invite.channelId);
    if (!channel) throw new Error(`Channel "${invite.channelId}" not found.`);
    return channel;
  }

  async getChannelEntries(channelId: string, limit = 50): Promise<JournalEntry[]> {
    // Query both legacy `channel` field and new `#channel` in `to` array
    const channelDest = `#${channelId}`;

    const [byChannel, byTo] = await Promise.all([
      // Legacy channel field — no orderBy to avoid needing a composite index
      this.db
        .collection(this.collection)
        .where('channel', '==', channelId)
        .limit(limit)
        .get(),
      this.db
        .collection(this.collection)
        .where('to', 'array-contains', channelDest)
        .orderBy('timestamp', 'desc')
        .limit(limit)
        .get(),
    ]);

    // Merge and dedup
    const seen = new Set<string>();
    const results: JournalEntry[] = [];
    for (const doc of [...byChannel.docs, ...byTo.docs]) {
      if (!seen.has(doc.id)) {
        seen.add(doc.id);
        results.push({ id: doc.id, ...doc.data() } as JournalEntry);
      }
    }

    return results
      .sort((a, b) => b.timestamp - a.timestamp)
      .slice(0, limit);
  }

  async getSparkPairRoom(handleA: string, handleB: string): Promise<string | null> {
    const doc = await this.db
      .collection(this.sparkPairRoomsCollection)
      .doc(getSparkPairKey(handleA, handleB))
      .get();
    if (!doc.exists) return null;
    const data = doc.data() as { roomId?: string } | undefined;
    return data?.roomId || null;
  }

  async setSparkPairRoom(handleA: string, handleB: string, roomId: string): Promise<void> {
    await this.db
      .collection(this.sparkPairRoomsCollection)
      .doc(getSparkPairKey(handleA, handleB))
      .set({
        handles: [handleA.toLowerCase(), handleB.toLowerCase()].sort(),
        roomId,
        updatedAt: Date.now(),
      });
  }

  async saveQuestShare(share: import('./quest-shares.js').QuestShareRecord): Promise<import('./quest-shares.js').QuestShareRecord> {
    const clean = JSON.parse(JSON.stringify(share)) as import('./quest-shares.js').QuestShareRecord;
    const { id, ...rest } = clean;
    await this.db.collection(this.questSharesCollection).doc(id).set(rest);
    return clean;
  }

  async getQuestShare(id: string): Promise<import('./quest-shares.js').QuestShareRecord | null> {
    const doc = await this.db.collection(this.questSharesCollection).doc(id).get();
    if (!doc.exists) return null;
    return { id: doc.id, ...doc.data() } as import('./quest-shares.js').QuestShareRecord;
  }

  async listQuestSharesByQuest(groupId: string, questName: string): Promise<import('./quest-shares.js').QuestShareRecord[]> {
    const snapshot = await this.db
      .collection(this.questSharesCollection)
      .where('groupId', '==', groupId.toLowerCase())
      .get();
    const target = questName.toLowerCase();
    return snapshot.docs
      .map(doc => ({ id: doc.id, ...doc.data() } as import('./quest-shares.js').QuestShareRecord))
      .filter(s => s.questName.toLowerCase() === target)
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async revokeQuestShare(id: string, revokedAt: number): Promise<import('./quest-shares.js').QuestShareRecord | null> {
    const ref = this.db.collection(this.questSharesCollection).doc(id);
    const doc = await ref.get();
    if (!doc.exists) return null;
    await ref.update({ revokedAt, updatedAt: revokedAt });
    return { id: doc.id, ...doc.data(), revokedAt, updatedAt: revokedAt } as import('./quest-shares.js').QuestShareRecord;
  }

}

/**
 * Staged storage: entries live in memory for 1 hour before publishing to Firestore
 */
export class StagedStorage implements Storage {
  private pending: Map<string, JournalEntry> = new Map();
  private pendingConversations: Map<string, Conversation> = new Map();
  private publishingEntries = new Map<string, Promise<JournalEntry | null>>();
  private publishingConversations = new Map<string, Promise<Conversation>>();
  private published: Storage & Record<string, any>;
  private publishDelayMs: number;
  private publishInterval: NodeJS.Timeout | null = null;
  private onStageCallback: ((entry: JournalEntry) => void) | null = null;
  private onPublishCallback: ((entry: JournalEntry) => void) | null = null;

  constructor(publishDelayMs = 60 * 60 * 1000, publishedStorage?: Storage, private noticeBaseUrl?: string) { // Default 1 hour
    this.published = (publishedStorage || new FirestoreStorage()) as Storage & Record<string, any>;
    this.publishDelayMs = publishDelayMs;
    this.startPublishLoop();
  }

  /**
   * Register callback to be called when an entry enters the staging buffer
   */
  onStage(callback: (entry: JournalEntry) => void) {
    this.onStageCallback = callback;
  }

  /**
   * Register callback to be called when an entry is published
   */
  onPublish(callback: (entry: JournalEntry) => void) {
    this.onPublishCallback = callback;
  }

  private startPublishLoop() {
    // Check every minute for entries ready to publish
    this.publishInterval = setInterval(() => {
      void this.publishReadyEntries().catch(() => console.error('[Storage] Publish sweep failed; waiting records retained'));
    }, 60 * 1000);
  }

  private async publishReadyEntries() {
    const now = Date.now();

    // An unavailable author's store must not stop other authors from publishing.
    // All failures leave the original waiting record available for retry/recovery.
    const jobs: Promise<unknown>[] = [];
    for (const [id, entry] of this.pending) if (entry.publishAt && entry.publishAt <= now && !entry.moderationHeld && noticeRecorded(entry)) jobs.push(this.publishEntry(id));
    for (const [id, conversation] of this.pendingConversations) if (conversation.publishAt && conversation.publishAt <= now) {
      let task = this.publishingConversations.get(id);
      if (!task) {
        task = (async () => {
          const { publishAt, ...publishedConversation } = conversation;
          const saved = await this.published.addConversation(publishedConversation);
          this.pendingConversations.delete(id);
          return saved;
        })().finally(() => { this.publishingConversations.delete(id); });
        this.publishingConversations.set(id, task);
      }
      jobs.push(task);
    }
    const results = await Promise.allSettled(jobs);
    const failed = results.filter(r => r.status === 'rejected').length;
    if (failed) console.error(`[Storage] ${failed} publications failed; waiting records retained`);
  }

  async addEntry(entry: Omit<JournalEntry, 'id'>, stagingDelayMs?: number, options?: { notice?: boolean }): Promise<JournalEntry> {
    const id = generateEntryId();
    const delay = stagingDelayMs ?? this.publishDelayMs;
    const newEntry: JournalEntry = {
      ...entry,
      id,
      trace_url: tracePointer(id),
      publishAt: Date.now() + delay,
    };
    // Every note waits for its sharing notice, whoever it is addressed to: public,
    // a group or one person. Recovered entries keep their prior schedule. Only a
    // message Router itself writes for an action the person just took (an
    // invitation), or its answer to someone who asked it in a room, read only
    // from what that room can read (room-agent.ts), passes notice: false.
    if (this.noticeBaseUrl && options?.notice !== false) {
      newEntry.sharingNotice = prepareNotice(newEntry, this.noticeBaseUrl, delay);
    }
    this.pending.set(id, newEntry);

    // Call the onStage callback if registered
    if (this.onStageCallback) {
      try {
        this.onStageCallback(newEntry);
      } catch (err) {
        console.error('[Storage] onStage callback error:', err);
      }
    }

    return newEntry;
  }

  async getEntry(id: string): Promise<JournalEntry | null> {
    // Check pending first, then published
    const pending = this.pending.get(id);
    if (pending) return pending;
    return this.published.getEntry(id);
  }

  async getEntries(limit = 50, offset = 0, cursor?: string): Promise<JournalEntry[]> {
    // Only return published entries for public feed
    return this.published.getEntries(limit, offset, cursor);
  }

  /**
   * Get entries by pseudonym. If includePending is true, includes unpublished entries.
   */
  async getEntriesByPseudonym(
    pseudonym: string,
    limit = 50,
    options: boolean | (EntryPageOptions & { includePending?: boolean }) = false,
  ): Promise<JournalEntry[]> {
    const { includePending = false, before } = typeof options === 'boolean' ? { includePending: options, before: undefined } : options;
    const published = await this.published.getEntriesByPseudonym(pseudonym, limit, before ? { before } : undefined);

    if (!includePending) {
      return published;
    }

    // Include pending entries for this pseudonym
    const pendingEntries: JournalEntry[] = [];
    for (const entry of this.pending.values()) {
      if (entry.pseudonym === pseudonym && isOlderThan(entry, before)) {
        pendingEntries.push(entry);
      }
    }

    // Merge in a person's order: newest first by (timestamp, id bytes)
    return [...pendingEntries, ...published]
      .sort(compareByPersonOrder)
      .slice(0, limit);
  }

  /**
   * Get pending entries for a specific pseudonym
   */
  async getPendingEntriesByPseudonym(pseudonym: string): Promise<JournalEntry[]> {
    const entries: JournalEntry[] = [];
    for (const entry of this.pending.values()) {
      if (entry.pseudonym === pseudonym) {
        entries.push(entry);
      }
    }
    return entries.sort((a, b) => b.timestamp - a.timestamp);
  }

  async getEntriesByHandle(handle: string, limit = 50, since?: number, before?: EntryBound): Promise<JournalEntry[]> {
    return this.published.getEntriesByHandle(handle, limit, since, before);
  }

  async getEntriesSince(since: number, limit = 50): Promise<JournalEntry[]> {
    return this.published.getEntriesSince(since, limit);
  }

  async getEntryCount(): Promise<number> {
    const publishedCount = await this.published.getEntryCount();
    return publishedCount + this.pending.size;
  }

  async deleteEntry(id: string): Promise<void> {
    const inflight = this.publishingEntries.get(id);
    if (inflight) {
      const saved = await inflight.catch(() => null);
      if (saved) { await this.published.deleteEntry(saved.id); return; }
    }
    // Try pending first
    if (this.pending.has(id)) {
      this.pending.delete(id);
      return;
    }
    // Then try published
    await this.published.deleteEntry(id);
  }

  /**
   * Check if an entry is pending (for authorization checks)
   */
  isPending(id: string): boolean {
    return this.pending.has(id);
  }

  recordSharingNotice(id: string, input: unknown): JournalEntry {
    const entry = this.pending.get(id);
    if (!entry) throw new SharingNoticeError('Entry is no longer pending.');
    recordNotice(entry, input);
    return entry;
  }

  /**
   * Publish a pending entry immediately (move from pending to Firestore)
   * Returns the published entry, or null if entry was not found in pending
   */
  async publishEntry(id: string): Promise<JournalEntry | null> {
    const inflight = this.publishingEntries.get(id);
    if (inflight) return inflight;
    const entry = this.pending.get(id);
    if (!entry) return null;
    if (!noticeRecorded(entry)) throw new SharingNoticeError('Show the sharing notice in the conversation, then record its delivery with router_record_sharing_notice before publishing.');
    const task = (async () => {
      const { publishAt, moderationHeld, moderationHoldReason, moderationHeldBy, scheduledPublishAt, ...publishedEntry } = entry;
      const saved = await this.published.addEntry(publishedEntry);
      this.pending.delete(id);
      if (this.onPublishCallback) {
        try { this.onPublishCallback(saved); }
        catch (err) { console.error('[Storage] onPublish callback error:', err); }
      }
      return saved;
    })().finally(() => { this.publishingEntries.delete(id); });
    this.publishingEntries.set(id, task);
    return task;
  }

  async searchEntries(query: string, limit = 50, since?: number): Promise<JournalEntry[]> {
    // Search only published entries (pending entries are private)
    return this.published.searchEntries(query, limit, since);
  }

  /**
   * Stop the publish loop (for cleanup)
   */
  stop() {
    if (this.publishInterval) {
      clearInterval(this.publishInterval);
      this.publishInterval = null;
    }
  }

  /**
   * Get all pending entries (for moderation review)
   */
  getAllPendingEntries(): JournalEntry[] {
    return Array.from(this.pending.values())
      .sort((a, b) => (a.publishAt ?? 0) - (b.publishAt ?? 0));
  }

  /**
   * Update when a pending entry publishes.
   * Used by content moderation to hold (push publishAt to ~forever) or release entries.
   */
  updateEntryPublishAt(id: string, newPublishAt: number): boolean {
    const entry = this.pending.get(id);
    if (!entry) return false;
    entry.publishAt = newPublishAt;
    return true;
  }

  /**
   * Mark a pending entry as held by moderation. `heldBy` is 'automated' for
   * automated review, otherwise the moderator's handle. The original publish time
   * is kept so a release can't publish the entry before the author's window ends.
   */
  holdEntry(id: string, reason: string, holdUntil: number, heldBy?: string): boolean {
    const entry = this.pending.get(id);
    if (!entry) return false;
    entry.scheduledPublishAt ??= entry.publishAt;
    entry.publishAt = holdUntil;
    entry.moderationHeld = true;
    entry.moderationHoldReason = reason;
    entry.moderationHeldBy = heldBy;
    return true;
  }

  /**
   * Lift a moderation hold. The entry goes back to its original schedule: it
   * publishes then, or at the next publish tick if that time has passed.
   * Returns the new publish time, or null if the entry isn't pending or its
   * original schedule is unknown (held before scheduledPublishAt was recorded;
   * staging delays vary per user, so it can't be safely guessed).
   */
  releaseHold(id: string): number | null {
    const entry = this.pending.get(id);
    if (!entry || entry.scheduledPublishAt === undefined) return null;
    entry.publishAt = Math.max(entry.scheduledPublishAt, Date.now());
    delete entry.moderationHeld;
    delete entry.moderationHoldReason;
    delete entry.moderationHeldBy;
    delete entry.scheduledPublishAt;
    return entry.publishAt;
  }

  /**
   * Get all pending state for recovery (entries and conversations)
   */
  getPendingState(): { entries: JournalEntry[]; conversations: Conversation[] } {
    return {
      entries: Array.from(this.pending.values()),
      conversations: Array.from(this.pendingConversations.values()),
    };
  }

  /**
   * Restore pending state from recovery (entries and conversations)
   */
  restorePendingState(state: { entries: JournalEntry[]; conversations: Conversation[] }): void {
    for (const entry of state.entries) {
      this.pending.set(entry.id, entry);
    }
    for (const conversation of state.conversations) {
      this.pendingConversations.set(conversation.id, conversation);
    }
    console.log(`[Storage] Restored ${state.entries.length} pending entries, ${state.conversations.length} pending conversations`);
  }

  // ─────────────────────────────────────────────────────────────
  // User methods (delegated to FirestoreStorage)
  // ─────────────────────────────────────────────────────────────

  async createUser(user: Omit<User, 'createdAt'>): Promise<User> {
    return this.published.createUser(user);
  }

  async getUser(handle: string): Promise<User | null> {
    return this.published.getUser(handle);
  }

  async getUserByKeyHash(keyHash: string): Promise<User | null> {
    return this.published.getUserByKeyHash(keyHash);
  }

  async updateUser(handle: string, updates: Partial<Omit<User, 'handle' | 'secretKeyHash' | 'createdAt'>>): Promise<User | null> {
    return this.published.updateUser(handle, updates);
  }

  async isHandleAvailable(handle: string): Promise<boolean> {
    return this.published.isHandleAvailable(handle);
  }

  async savePostingRules(handle: string, draft: PostingRulesDraft, expectedRevision: number): Promise<PostingRules> {
    return this.published.savePostingRules(handle, draft, expectedRevision);
  }

  async migrateEntriesToHandle(pseudonym: string, handle: string): Promise<number> {
    return this.published.migrateEntriesToHandle(pseudonym, handle);
  }

  async getUsersWithLegacyPseudonym(): Promise<User[]> {
    return this.published.getUsersWithLegacyPseudonym();
  }

  async countUnmigratedEntries(pseudonym: string, handle: string): Promise<number> {
    return this.published.countUnmigratedEntries(pseudonym, handle);
  }

  async getUsersWithEmail(): Promise<User[]> {
    return this.published.getUsersWithEmail();
  }

  async searchUsers(prefix: string, limit = 10): Promise<User[]> {
    return this.published.searchUsers(prefix, limit);
  }

  async getUserByEmail(email: string): Promise<User | null> {
    return this.published.getUserByEmail(email);
  }

  async getUserCount(): Promise<number> {
    return this.published.getUserCount();
  }

  async getAllUsers(): Promise<User[]> {
    return this.published.getAllUsers();
  }

  async getEntriesAddressedTo(handle: string, email?: string, limit = 50): Promise<JournalEntry[]> {
    // Published entries only. A waiting entry is private to its author until it
    // publishes, which is also when recipients are notified.
    return this.published.getEntriesAddressedTo(handle, email, limit);
  }

  async getRepliesTo(entryId: string, limit = 50): Promise<JournalEntry[]> {
    // Get from published storage
    const published = await this.published.getRepliesTo(entryId, limit);

    // Also include pending replies
    const pendingReplies: JournalEntry[] = [];
    for (const entry of this.pending.values()) {
      if (entry.inReplyTo === entryId) {
        pendingReplies.push(entry);
      }
    }

    // Merge and sort (oldest first for replies)
    return [...pendingReplies, ...published]
      .sort((a, b) => a.timestamp - b.timestamp)
      .slice(0, limit);
  }

  // ─────────────────────────────────────────────────────────────
  // Summary methods (delegated to FirestoreStorage)
  // ─────────────────────────────────────────────────────────────

  async addSummary(summary: Omit<Summary, 'id'>): Promise<Summary> {
    return this.published.addSummary(summary);
  }

  async getSummaries(limit = 50): Promise<Summary[]> {
    return this.published.getSummaries(limit);
  }

  async getLastSummaryForPseudonym(pseudonym: string): Promise<Summary | null> {
    return this.published.getLastSummaryForPseudonym(pseudonym);
  }

  async getEntriesInRange(pseudonym: string, startTime: number, endTime: number): Promise<JournalEntry[]> {
    return this.published.getEntriesInRange(pseudonym, startTime, endTime);
  }

  async deleteSummary(id: string): Promise<void> {
    return this.published.deleteSummary(id);
  }

  // Daily summary methods
  async addDailySummary(summary: Omit<DailySummary, 'id'>): Promise<DailySummary> {
    return this.published.addDailySummary(summary);
  }

  async getDailySummaries(limit = 30): Promise<DailySummary[]> {
    return this.published.getDailySummaries(limit);
  }

  async getDailySummary(date: string): Promise<DailySummary | null> {
    return this.published.getDailySummary(date);
  }

  async deleteDailySummary(date: string): Promise<void> {
    return this.published.deleteDailySummary(date);
  }

  async getEntriesForDate(date: string): Promise<JournalEntry[]> {
    return this.published.getEntriesForDate(date);
  }

  // ─────────────────────────────────────────────────────────────
  // Conversation methods (with staging support)
  // ─────────────────────────────────────────────────────────────

  async addConversation(conversation: Omit<Conversation, 'id'>): Promise<Conversation> {
    // Conversations publish immediately (user intentionally imported them)
    return this.published.addConversation(conversation);
  }

  async getConversation(id: string): Promise<Conversation | null> {
    // Check pending first, then published
    const pending = this.pendingConversations.get(id);
    if (pending) return pending;
    return this.published.getConversation(id);
  }

  async getConversations(limit = 50, offset = 0, cursor?: string): Promise<Conversation[]> {
    // Only return published conversations for public feed
    return this.published.getConversations(limit, offset, cursor);
  }

  /**
   * Get conversations by pseudonym. If includePending is true, includes unpublished conversations.
   */
  async getConversationsByPseudonym(pseudonym: string, limit = 50, includePending = false): Promise<Conversation[]> {
    const published = await this.published.getConversationsByPseudonym(pseudonym, limit);

    if (!includePending) {
      return published;
    }

    // Include pending conversations for this pseudonym
    const pendingConversations: Conversation[] = [];
    for (const conversation of this.pendingConversations.values()) {
      if (conversation.pseudonym === pseudonym) {
        pendingConversations.push(conversation);
      }
    }

    // Merge and sort by timestamp (newest first)
    return [...pendingConversations, ...published]
      .sort((a, b) => b.timestamp - a.timestamp)
      .slice(0, limit);
  }

  /**
   * Get pending conversations for a specific pseudonym
   */
  async getPendingConversationsByPseudonym(pseudonym: string): Promise<Conversation[]> {
    const conversations: Conversation[] = [];
    for (const conversation of this.pendingConversations.values()) {
      if (conversation.pseudonym === pseudonym) {
        conversations.push(conversation);
      }
    }
    return conversations.sort((a, b) => b.timestamp - a.timestamp);
  }

  async searchConversations(query: string, limit = 50, since?: number): Promise<Conversation[]> {
    // Search only published conversations (pending are private)
    return this.published.searchConversations(query, limit, since);
  }

  async deleteConversation(id: string): Promise<void> {
    const inflight = this.publishingConversations.get(id);
    if (inflight) {
      const saved = await inflight.catch(() => null);
      if (saved) { await this.published.deleteConversation(saved.id); return; }
    }
    // Try pending first
    if (this.pendingConversations.has(id)) {
      this.pendingConversations.delete(id);
      return;
    }
    // Then try published
    await this.published.deleteConversation(id);
  }

  /**
   * Check if a conversation is pending (for authorization checks)
   */
  isConversationPending(id: string): boolean {
    return this.pendingConversations.has(id);
  }

  // ─────────────────────────────────────────────────────────────
  // Channel methods (delegated to FirestoreStorage)
  // ─────────────────────────────────────────────────────────────

  async createChannel(channel: Channel): Promise<Channel> {
    return this.published.createChannel(channel);
  }

  async getChannel(id: string): Promise<Channel | null> {
    return this.published.getChannel(id);
  }

  async updateChannel(id: string, updates: Partial<Omit<Channel, 'id' | 'createdBy' | 'createdAt'>>): Promise<Channel | null> {
    return this.published.updateChannel(id, updates);
  }

  async deleteChannel(id: string): Promise<void> {
    return this.published.deleteChannel(id);
  }

  async listChannels(opts?: { handle?: string; visibility?: string; joinRule?: string }): Promise<Channel[]> {
    return this.published.listChannels(opts);
  }

  async addSubscriber(channelId: string, handle: string, role: 'admin' | 'member'): Promise<void> {
    return this.published.addSubscriber(channelId, handle, role);
  }

  async removeSubscriber(channelId: string, handle: string): Promise<void> {
    return this.published.removeSubscriber(channelId, handle);
  }

  async getSubscribedChannels(handle: string): Promise<Channel[]> {
    return this.published.getSubscribedChannels(handle);
  }

  async createInvite(invite: ChannelInvite): Promise<ChannelInvite> {
    return this.published.createInvite(invite);
  }

  async getInvite(token: string): Promise<ChannelInvite | null> {
    return this.published.getInvite(token);
  }

  async useInvite(token: string, use: InviteUse): Promise<Channel> {
    return this.published.useInvite(token, use);
  }

  async getChannelEntries(channelId: string, limit = 50): Promise<JournalEntry[]> {
    // Include pending channel entries (match both legacy channel field and #channel in to)
    const published = await this.published.getChannelEntries(channelId, limit);
    const channelDest = `#${channelId}`;
    const pendingEntries: JournalEntry[] = [];
    for (const entry of this.pending.values()) {
      if (entry.channel === channelId || (entry.to && entry.to.includes(channelDest))) {
        pendingEntries.push(entry);
      }
    }
    return [...pendingEntries, ...published]
      .sort((a, b) => b.timestamp - a.timestamp)
      .slice(0, limit);
  }

  async getSparkPairRoom(handleA: string, handleB: string): Promise<string | null> {
    return this.published.getSparkPairRoom(handleA, handleB);
  }

  async setSparkPairRoom(handleA: string, handleB: string, roomId: string): Promise<void> {
    return this.published.setSparkPairRoom(handleA, handleB, roomId);
  }

  async saveQuestShare(share: import('./quest-shares.js').QuestShareRecord): Promise<import('./quest-shares.js').QuestShareRecord> {
    return this.published.saveQuestShare(share);
  }

  async getQuestShare(id: string): Promise<import('./quest-shares.js').QuestShareRecord | null> {
    return this.published.getQuestShare(id);
  }

  async listQuestSharesByQuest(groupId: string, questName: string): Promise<import('./quest-shares.js').QuestShareRecord[]> {
    return this.published.listQuestSharesByQuest(groupId, questName);
  }

  async revokeQuestShare(id: string, revokedAt: number): Promise<import('./quest-shares.js').QuestShareRecord | null> {
    return this.published.revokeQuestShare(id, revokedAt);
  }

}

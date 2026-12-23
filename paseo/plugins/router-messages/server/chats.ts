import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Which Paseo chat on this host wrote a note.
 *
 * The Router keeps no session id with a note. The only link is local: the Router plugin for coding agents
 * indexes each note it sees an agent write, with that agent's session id, in `~/.router/traces/state.json`
 * (`index[entryId].session_id`), a few minutes after the note is written. Paseo keeps one record per agent
 * in `<paseo home>/agents/<cwd>/<agentId>.json`, with the provider's session id. Joining the two gives the
 * chat. Both are read from disk in the background and answered from memory; nothing here touches the
 * Router or its key, and no file's contents are logged or thrown.
 */

export interface ChatRef { agentId: string; archived: boolean }
export interface RunningAgentRef {
  agentId: string; title: string; running: boolean; updatedAt?: number;
  questGroup?: string; questName?: string;
}
/** Which Paseo chat on this host wrote a note, if known. Must be cheap: called for every own note on every read. */
export interface ChatSource {
  chatOf(entryId: string): ChatRef | undefined;
  /** Currently running Paseo agents on this host, for matching to quests. Optional for test fakes. */
  runningAgents?(): RunningAgentRef[];
  /** Recent non-archived, non-running Paseo agents on this host, for showing past quest chats. Optional for test fakes. */
  recentAgents?(): RunningAgentRef[];
  /**
   * Goes up whenever an answer from `chatOf` may have changed, so a reader holding a cached answer knows to
   * build a new one. Cheap; also starts a background refresh when one is due.
   */
  revision(): number;
}

export interface LocalChatsOptions {
  tracesFile?: string;
  agentsDir?: string;
  now?: () => number;
  /** How old the cache may get before a read starts a refresh in the background. */
  refreshMs?: number;
}

type Agent = {
  agentId: string; sessions: string[]; archived: boolean; replaced: boolean; updated: number; title: string; running: boolean;
  questGroup?: string; questName?: string;
};
type Stamp = { mtimeMs: number; size: number };
type Raw = Record<string, unknown>;

const ID = /^[A-Za-z0-9._:-]{1,200}$/;
const str = (value: unknown) => typeof value === "string" && ID.test(value) ? value : undefined;
const obj = (value: unknown): Raw => value && typeof value === "object" && !Array.isArray(value) ? value as Raw : {};
async function eachLimited<T>(items: T[], limit: number, run: (item: T) => Promise<void>) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => { while (next < items.length) await run(items[next++]!); }));
}
const statOf = (file: string) => fsp.stat(file).then(stat => ({ mtimeMs: stat.mtimeMs, size: stat.size }), () => null);
const same = (a: Stamp | null, b: Stamp | null) => !!a && !!b && a.mtimeMs === b.mtimeMs && a.size === b.size;

/** The fields used here from one agent record, or null if it isn't one. */
function agentOf(raw: unknown, file: string, mtimeMs: number): Agent | null {
  const record = obj(raw), persistence = obj(record.persistence), runtime = obj(record.runtimeInfo), labels = obj(record.labels);
  const agentId = str(record.id) ?? str(path.basename(file, ".json"));
  if (!agentId) return null;
  // Every field that holds the provider's session id; Codex also keeps its thread id.
  const sessions = [...new Set([persistence.sessionId, persistence.nativeHandle, runtime.sessionId, obj(persistence.metadata).threadId].map(str).filter((id): id is string => !!id))];
  if (!sessions.length) return null;
  const updated = typeof record.updatedAt === "string" ? Date.parse(record.updatedAt) : NaN;
  const title = typeof record.title === "string" ? record.title.trim().slice(0, 120) : "";
  const running = record.status === "running" && !(record.archivedAt !== undefined && record.archivedAt !== null && record.archivedAt !== false);
  const questGroup = typeof labels["quest.group"] === "string" && labels["quest.group"].trim()
    ? labels["quest.group"].trim().toLowerCase().replace(/^#/, "").slice(0, 64)
    : undefined;
  const questName = typeof labels["quest.name"] === "string" && labels["quest.name"].trim()
    ? labels["quest.name"].trim().toLowerCase().slice(0, 80)
    : undefined;
  return {
    agentId, sessions, archived: record.archivedAt !== undefined && record.archivedAt !== null && record.archivedAt !== false,
    // Set on an agent that a model failover replaced; it names the replacement.
    replaced: typeof labels["local.model-failover.replacement"] === "string" && !!labels["local.model-failover.replacement"],
    updated: Number.isFinite(updated) ? updated : mtimeMs,
    title, running,
    ...(questGroup ? { questGroup } : {}),
    ...(questName ? { questName } : {}),
  };
}

/**
 * Of two agents with the same session id (a failover or a move between accounts reuses it), the one to open:
 * not archived, then not replaced by another, then the most recently updated.
 */
const better = (a: Agent, b: Agent) =>
  a.archived !== b.archived ? !a.archived : a.replaced !== b.replaced ? !a.replaced : a.updated !== b.updated ? a.updated > b.updated : a.agentId > b.agentId;

export class LocalChats implements ChatSource {
  private readonly tracesFile: string;
  private readonly agentsDir: string;
  private readonly now: () => number;
  private readonly refreshMs: number;

  private tracesStamp: Stamp | null = null;
  /** Entry id → session id, from the traces index. */
  private sessionOf = new Map<string, string>();
  /** Agent file → its stamp when last read and what it held (null: not an agent record). */
  private agents = new Map<string, { stamp: Stamp; agent: Agent | null }>();
  /** Entry id → chat: what `chatOf` answers. */
  private resolved = new Map<string, ChatRef>();
  private activeRunning: RunningAgentRef[] = [];
  private recentIdle: RunningAgentRef[] = [];
  private rev = 0;
  private refreshedAt = -Infinity;
  private running: Promise<void> | null = null;

  constructor(options: LocalChatsOptions = {}) {
    const home = os.homedir();
    this.tracesFile = options.tracesFile ?? path.join(home, ".router", "traces", "state.json");
    this.agentsDir = options.agentsDir ?? (process.env.PASEO_HOME ? path.join(process.env.PASEO_HOME, "agents") : path.join(home, ".paseo", "agents"));
    this.now = options.now ?? Date.now;
    this.refreshMs = options.refreshMs ?? 60_000;
  }

  chatOf(entryId: string): ChatRef | undefined {
    this.due();
    return this.resolved.get(entryId);
  }

  runningAgents(): RunningAgentRef[] {
    this.due();
    return this.activeRunning;
  }

  recentAgents(): RunningAgentRef[] {
    this.due();
    return this.recentIdle;
  }

  revision(): number {
    this.due();
    return this.rev;
  }

  /** Reads what changed on disk since the last refresh. One at a time; never rejects. */
  refresh(): Promise<void> {
    if (this.running) return this.running;
    this.refreshedAt = this.now();
    return this.running = this.load().catch(() => { /* keep what we had */ }).finally(() => { this.running = null; });
  }

  private due() {
    if (!this.running && this.now() - this.refreshedAt >= this.refreshMs) void this.refresh();
  }

  private async load() {
    const [traces, agents] = await Promise.all([this.loadTraces(), this.loadAgents()]);
    if (traces || agents) this.resolve();
  }

  /** True if the index changed. A missing, unreadable or invalid file keeps the index we had. */
  private async loadTraces() {
    const stamp = await statOf(this.tracesFile);
    if (!stamp || same(stamp, this.tracesStamp)) return false;
    let index: Raw;
    try { index = obj(obj(JSON.parse(await fsp.readFile(this.tracesFile, "utf8"))).index); }
    catch { return false; }
    // Only taken once it parsed: a file caught mid-write is read again when its stamp next changes.
    this.tracesStamp = stamp;
    const next = new Map<string, string>();
    for (const [entryId, record] of Object.entries(index)) {
      const session = str(obj(record).session_id);
      if (str(entryId) && session) next.set(entryId, session);
    }
    this.sessionOf = next;
    return true;
  }

  /** True if any agent record was added, changed or removed. A missing folder keeps the agents we had. */
  private async loadAgents() {
    let folders: string[];
    try { folders = (await fsp.readdir(this.agentsDir, { withFileTypes: true })).filter(item => item.isDirectory()).map(item => path.join(this.agentsDir, item.name)); }
    catch { return false; }
    const files: string[] = [];
    await eachLimited(folders, 8, async folder => {
      try { for (const name of await fsp.readdir(folder)) if (name.endsWith(".json")) files.push(path.join(folder, name)); }
      catch { /* a folder removed or unreadable: its agents drop out below */ }
    });
    let changed = false;
    const seen = new Set(files);
    for (const file of this.agents.keys()) if (!seen.has(file)) { this.agents.delete(file); changed = true; }
    await eachLimited(files, 32, async file => {
      const stamp = await statOf(file);
      if (!stamp) return;
      const old = this.agents.get(file);
      if (old && same(old.stamp, stamp)) return;
      let agent: Agent | null = null;
      try { agent = agentOf(JSON.parse(await fsp.readFile(file, "utf8")), file, stamp.mtimeMs); }
      catch { /* invalid JSON: skipped until the file changes */ }
      this.agents.set(file, { stamp, agent });
      if (JSON.stringify(old?.agent ?? null) !== JSON.stringify(agent)) changed = true;
    });
    return changed;
  }

  /** Joins notes to agents; the revision goes up only if some note's chat changed. */
  private resolve() {
    const bySession = new Map<string, Agent>();
    for (const { agent } of this.agents.values()) if (agent) for (const session of agent.sessions) {
      const held = bySession.get(session);
      if (!held || better(agent, held)) bySession.set(session, agent);
    }
    const next = new Map<string, ChatRef>();
    for (const [entryId, session] of this.sessionOf) {
      const agent = bySession.get(session);
      if (agent) next.set(entryId, { agentId: agent.agentId, archived: agent.archived });
    }
    const nextRunning = [...this.agents.values()]
      .map(item => item.agent)
      .filter((a): a is Agent => !!a && a.running && !a.replaced && !!(a.title || a.questName))
      .sort((a, b) => b.updated - a.updated)
      .map(a => ({
        agentId: a.agentId, title: a.title || a.questName || a.agentId.slice(0, 8), running: true, updatedAt: a.updated,
        ...(a.questGroup ? { questGroup: a.questGroup } : {}),
        ...(a.questName ? { questName: a.questName } : {}),
      }));
    const cutoff = this.now() - 14 * 24 * 60 * 60_000;
    const nextRecent = [...this.agents.values()]
      .map(item => item.agent)
      .filter((a): a is Agent => !!a && !a.running && !a.archived && !a.replaced && !!(a.title || a.questName) && a.updated >= cutoff)
      .sort((a, b) => b.updated - a.updated)
      .slice(0, 120)
      .map(a => ({
        agentId: a.agentId, title: a.title || a.questName || a.agentId.slice(0, 8), running: false, updatedAt: a.updated,
        ...(a.questGroup ? { questGroup: a.questGroup } : {}),
        ...(a.questName ? { questName: a.questName } : {}),
      }));
    const agentsChanged = JSON.stringify(nextRunning) !== JSON.stringify(this.activeRunning)
      || JSON.stringify(nextRecent) !== JSON.stringify(this.recentIdle);
    this.activeRunning = nextRunning;
    this.recentIdle = nextRecent;
    const changed = agentsChanged || next.size !== this.resolved.size || [...next].some(([id, chat]) => {
      const old = this.resolved.get(id);
      return !old || old.agentId !== chat.agentId || old.archived !== chat.archived;
    });
    this.resolved = next;
    if (changed) this.rev++;
  }

  /** Counts for a check on real data: no ids, no contents. */
  stats() {
    const sessions = new Set<string>();
    for (const { agent } of this.agents.values()) if (agent) for (const session of agent.sessions) sessions.add(session);
    let archived = 0;
    for (const chat of this.resolved.values()) if (chat.archived) archived++;
    return { indexRecords: this.sessionOf.size, agentFiles: this.agents.size, agentsWithSession: [...this.agents.values()].filter(item => item.agent).length, sessions: sessions.size, resolved: this.resolved.size, archived };
  }
}

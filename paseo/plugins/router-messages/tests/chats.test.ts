import { test } from "vitest";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { LocalChats } from "../server/chats.js";

// Invented notes, sessions and agents laid out like the real files.
function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "router-chats-"));
  const tracesFile = path.join(dir, "traces", "state.json");
  const agentsDir = path.join(dir, "agents");
  fs.mkdirSync(path.dirname(tracesFile), { recursive: true });
  fs.mkdirSync(path.join(agentsDir, "C-work-a"), { recursive: true });
  fs.mkdirSync(path.join(agentsDir, "C-work-b"), { recursive: true });
  let clock = 1_800_000_000_000;
  let tick = 0;
  // Each write gets a later mtime, so a change is seen even within the file system's timer resolution.
  const touch = (file: string) => { const at = new Date(1_700_000_000_000 + ++tick * 1000); fs.utimesSync(file, at, at); };
  const traces = (index: Record<string, { session_id: string }>) => {
    const full = Object.fromEntries(Object.entries(index).map(([id, rec]) => [id, { agent: "claude-code", log: "x.jsonl", first_line: 1, last_line: 2, posted_at: "2026-12-01T00:00:00.000Z", previous_entry_id: null, slice_sha256: "0".repeat(64), indexed_at: "2026-12-01T00:00:00.000Z", ...rec }]));
    fs.writeFileSync(tracesFile, JSON.stringify({ v: 1, index: full, traces: {} })); touch(tracesFile);
  };
  const agent = (folder: string, id: string, fields: { session?: string; archivedAt?: string | null; updatedAt?: string; labels?: Record<string, string>; codexThread?: string } = {}) => {
    const file = path.join(agentsDir, folder, `${id}.json`);
    fs.writeFileSync(file, JSON.stringify({
      id, provider: "claude", cwd: "C:/work", workspaceId: "w1", createdAt: "2026-11-01T00:00:00.000Z", updatedAt: fields.updatedAt ?? "2026-11-02T00:00:00.000Z",
      labels: fields.labels ?? {}, runtimeInfo: { provider: "claude", sessionId: fields.session },
      persistence: { provider: "claude", sessionId: fields.session, nativeHandle: fields.session, ...(fields.codexThread ? { metadata: { threadId: fields.codexThread } } : {}) },
      ...(fields.archivedAt !== undefined ? { archivedAt: fields.archivedAt } : {}),
    }));
    touch(file);
    return file;
  };
  const chats = (refreshMs = 60_000) => new LocalChats({ tracesFile, agentsDir, now: () => clock, refreshMs });
  return { dir, tracesFile, agentsDir, traces, agent, chats, advance(ms: number) { clock += ms; }, cleanup() { fs.rmSync(dir, { recursive: true, force: true }); } };
}

test("a note maps to the chat whose session wrote it, archived or not", async () => {
  const t = setup();
  try {
    t.traces({ "e-live": { session_id: "s-live" }, "e-old": { session_id: "s-old" }, "e-elsewhere": { session_id: "s-not-in-paseo" } });
    t.agent("C-work-a", "agent-live", { session: "s-live", archivedAt: null });
    t.agent("C-work-b", "agent-old", { session: "s-old", archivedAt: "2026-11-20T00:00:00.000Z" });
    t.agent("C-work-b", "agent-codex", { codexThread: "s-thread" });
    const chats = t.chats();
    assert.equal(chats.chatOf("e-live"), undefined, "the constructor reads nothing");
    await chats.refresh();
    assert.deepEqual(chats.chatOf("e-live"), { agentId: "agent-live", archived: false });
    assert.deepEqual(chats.chatOf("e-old"), { agentId: "agent-old", archived: true });
    assert.equal(chats.chatOf("e-elsewhere"), undefined, "a session run outside Paseo has no chat");
    assert.equal(chats.chatOf("e-unknown"), undefined);
  } finally { t.cleanup(); }
});

test("missing or broken files: nothing found, nothing thrown, and what was known is kept", async () => {
  const t = setup();
  try {
    t.agent("C-work-a", "agent-live", { session: "s-live" });
    // Refreshed by hand only, so a background one can't race the files written here.
    const chats = t.chats();
    await chats.refresh();
    assert.equal(chats.chatOf("e-live"), undefined, "no state file yet");

    t.traces({ "e-live": { session_id: "s-live" } });
    await chats.refresh();
    assert.deepEqual(chats.chatOf("e-live"), { agentId: "agent-live", archived: false });

    fs.writeFileSync(t.tracesFile, "{ \"index\": { \"e-live\": "); fs.utimesSync(t.tracesFile, new Date(), new Date(Date.now() + 5000));
    await chats.refresh();
    assert.deepEqual(chats.chatOf("e-live"), { agentId: "agent-live", archived: false }, "a corrupt state file keeps the index we had");

    fs.rmSync(t.tracesFile);
    fs.rmSync(t.agentsDir, { recursive: true });
    await chats.refresh();
    assert.deepEqual(chats.chatOf("e-live"), { agentId: "agent-live", archived: false }, "missing files keep what we had");

    const nowhere = new LocalChats({ tracesFile: path.join(t.dir, "nope", "state.json"), agentsDir: path.join(t.dir, "nope", "agents") });
    await nowhere.refresh();
    assert.equal(nowhere.chatOf("anything"), undefined);
    assert.equal(nowhere.revision(), 0);
  } finally { t.cleanup(); }
});

test("an agent file with invalid JSON is skipped; the others still map", async () => {
  const t = setup();
  try {
    t.traces({ "e-good": { session_id: "s-good" }, "e-bad": { session_id: "s-bad" } });
    t.agent("C-work-a", "agent-good", { session: "s-good" });
    fs.writeFileSync(path.join(t.agentsDir, "C-work-a", "agent-bad.json"), "{ \"id\": \"agent-bad\", \"persistence\": { \"sessionId\": \"s-bad\" ");
    fs.writeFileSync(path.join(t.agentsDir, "C-work-a", "notes.txt"), "not an agent");
    const chats = t.chats();
    await chats.refresh();
    assert.deepEqual(chats.chatOf("e-good"), { agentId: "agent-good", archived: false });
    assert.equal(chats.chatOf("e-bad"), undefined);
  } finally { t.cleanup(); }
});

test("two agents with one session id: the live one, then the one not replaced, then the newest", async () => {
  const t = setup();
  try {
    t.traces({ "e-1": { session_id: "s-1" }, "e-2": { session_id: "s-2" }, "e-3": { session_id: "s-3" } });
    // A failover: the old agent is archived and names its replacement; the new one names its source.
    t.agent("C-work-a", "old-1", { session: "s-1", archivedAt: "2026-11-12T00:00:00.000Z", updatedAt: "2026-11-12T00:00:00.000Z", labels: { "local.model-failover.replacement": "new-1" } });
    t.agent("C-work-b", "new-1", { session: "s-1", archivedAt: null, updatedAt: "2026-11-01T00:00:00.000Z", labels: { "local.model-failover.source": "old-1" } });
    // Both archived: the one not replaced wins even though the other was updated later.
    t.agent("C-work-a", "old-2", { session: "s-2", archivedAt: "2026-11-12T00:00:00.000Z", updatedAt: "2026-11-30T00:00:00.000Z", labels: { "local.model-failover.replacement": "new-2" } });
    t.agent("C-work-b", "new-2", { session: "s-2", archivedAt: "2026-11-20T00:00:00.000Z", updatedAt: "2026-11-15T00:00:00.000Z" });
    // Both archived, neither replaced: the most recently updated.
    t.agent("C-work-a", "a-3", { session: "s-3", archivedAt: "2026-11-12T00:00:00.000Z", updatedAt: "2026-11-10T00:00:00.000Z" });
    t.agent("C-work-b", "b-3", { session: "s-3", archivedAt: "2026-11-20T00:00:00.000Z", updatedAt: "2026-11-19T00:00:00.000Z" });
    const chats = t.chats();
    await chats.refresh();
    assert.deepEqual(chats.chatOf("e-1"), { agentId: "new-1", archived: false });
    assert.deepEqual(chats.chatOf("e-2"), { agentId: "new-2", archived: true });
    assert.deepEqual(chats.chatOf("e-3"), { agentId: "b-3", archived: true });
  } finally { t.cleanup(); }
});

test("changes on disk are picked up by later refreshes, and the revision moves only when an answer changes", async () => {
  const t = setup();
  try {
    t.traces({ "e-1": { session_id: "s-1" } });
    const file = t.agent("C-work-a", "agent-1", { session: "s-1" });
    t.agent("C-work-a", "agent-2", { session: "s-2" });
    const chats = t.chats();
    await chats.refresh();
    const first = chats.revision();
    assert.equal(chats.chatOf("e-2"), undefined);

    // The plugin indexes a new note a few minutes after it is written.
    t.traces({ "e-1": { session_id: "s-1" }, "e-2": { session_id: "s-2" } });
    await chats.refresh();
    assert.deepEqual(chats.chatOf("e-2"), { agentId: "agent-2", archived: false });
    const second = chats.revision();
    assert.ok(second > first);

    // Activity on an agent rewrites its file but changes no answer.
    t.agent("C-work-a", "agent-1", { session: "s-1", updatedAt: "2026-12-01T00:00:00.000Z" });
    await chats.refresh();
    assert.equal(chats.revision(), second);

    // Archiving it does.
    t.agent("C-work-a", "agent-1", { session: "s-1", archivedAt: "2026-12-02T00:00:00.000Z" });
    await chats.refresh();
    assert.deepEqual(chats.chatOf("e-1"), { agentId: "agent-1", archived: true });
    assert.ok(chats.revision() > second);

    // An agent file deleted: its notes have no chat.
    fs.rmSync(file);
    await chats.refresh();
    assert.equal(chats.chatOf("e-1"), undefined);
  } finally { t.cleanup(); }
});

test("chatOf answers at once and refreshes in the background when the cache is old, one refresh at a time", async () => {
  const t = setup();
  try {
    t.traces({ "e-1": { session_id: "s-1" } });
    t.agent("C-work-a", "agent-1", { session: "s-1" });
    const chats = t.chats(60_000);
    assert.equal(chats.chatOf("e-1"), undefined, "the first ask starts a refresh and answers from memory");
    const running = chats.refresh();
    assert.equal(chats.refresh(), running, "never two at once");
    await running;
    assert.deepEqual(chats.chatOf("e-1"), { agentId: "agent-1", archived: false });

    t.traces({ "e-1": { session_id: "s-1" }, "e-2": { session_id: "s-1" } });
    chats.chatOf("e-2");
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(chats.chatOf("e-2"), undefined, "not refreshed before refreshMs has passed");
    t.advance(60_000);
    chats.chatOf("e-2");
    for (let i = 0; i < 50 && !chats.chatOf("e-2"); i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.deepEqual(chats.chatOf("e-2"), { agentId: "agent-1", archived: false }, "picked up by the background refresh");

    assert.doesNotThrow(() => { chats.chatOf(""); chats.chatOf("../../etc"); chats.chatOf("x".repeat(10_000)); chats.revision(); });
  } finally { t.cleanup(); }
});

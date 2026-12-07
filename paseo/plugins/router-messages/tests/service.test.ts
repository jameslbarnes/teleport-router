import { test } from "vitest";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { RouterMessages, type Settings } from "../server/service.js";
import { ReadState } from "../server/read-state.js";
import type { ChatRef, ChatSource } from "../server/chats.js";
import { FakeRouter } from "./fake-router.js";

// Invented people: ada is the reader; ben and cyra write to her.
const ADA_KEY = "readerKEYreaderKEYreaderKEYreader123";
const BEN_KEY = "writerKEYwriterKEYwriterKEYwriter123";
const CY_KEY = "thirdKEYthirdKEYthirdKEYthirdKEY1234";

/** A chat source the test fills in by hand. */
class FakeChats implements ChatSource {
  map = new Map<string, ChatRef>();
  rev = 0;
  set(entryId: string, chat: ChatRef) { this.map.set(entryId, chat); this.rev++; }
  chatOf(entryId: string) { return this.map.get(entryId); }
  revision() { return this.rev; }
}

function setup(options: { settings?: Settings; chats?: ChatSource } = {}) {
  let clock = 1_800_000_000_000;
  const now = () => clock;
  const router = new FakeRouter();
  router.now = now;
  router.user("ada", ADA_KEY, "Ada Park").user("ben", BEN_KEY, "Ben Okafor").user("cyra", CY_KEY)
    .group("field-notes", ["ada", "ben", "cyra"]).group("open-lab", ["cyra"], "open");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "router-messages-"));
  const reads = new ReadState(path.join(dir, "read.json"), now);
  let settings: Settings = options.settings ?? { sendNow: true, undoSeconds: 0 };
  const outputs: unknown[] = [];
  const service = new RouterMessages({ fetch: router.fetch, loadKey: async () => ADA_KEY, baseUrl: "https://router.test", readState: reads, now,
    settings: async () => settings, hotMs: 0, warmMs: 0, coolMs: 60_000, pauseMs: 0, ...(options.chats ? { chats: options.chats } : {}) });
  const record = <T>(value: T) => { outputs.push(value); return value; };
  return {
    router, service, outputs,
    advance(ms: number) { clock += ms; },
    setSettings(next: Settings) { settings = next; },
    async sync(input: Partial<Parameters<RouterMessages["sync"]>[0]> = {}) { return record(await service.sync({ limit: 80, pace: "open", ...input })); },
    async call<K extends "send" | "shown" | "undo" | "publish" | "remove" | "markRead">(name: K, input: Parameters<RouterMessages[K]>[0]) {
      return record(await (service[name] as (value: unknown) => Promise<unknown>)(input)) as Awaited<ReturnType<RouterMessages[K]>>;
    },
    cleanup() { service.close(); fs.rmSync(dir, { recursive: true, force: true }); },
  };
}
const full = (value: Awaited<ReturnType<RouterMessages["sync"]>>) => {
  assert.equal(value.ok, true, JSON.stringify(value));
  if (!value.ok || "unchanged" in value && value.unchanged) throw new Error("expected a full answer");
  return value as Extract<typeof value, { conversations: unknown }>;
};
const settle = () => new Promise(resolve => setTimeout(resolve, 30));

test("conversations: groups, direct notes and Everyone, with unread counts after the first day", async () => {
  const t = setup();
  try {
    t.router.note("cyra","Old group note", { to: ["#field-notes"] });
    let answer = full(await t.sync());
    assert.equal(answer.me.handle, "ada");
    assert.equal(answer.live.state, "live");
    const group = answer.conversations.find(c => c.key === "group:field-notes")!;
    assert.equal(group.title, "#field-notes");
    assert.equal(group.unread, 0, "notes from before the first run count as read");
    assert.ok(answer.conversations.some(c => c.key === "public"));
    assert.ok(!answer.conversations.some(c => c.key === "group:open-lab"), "not a member of #open-lab");

    t.advance(60_000);
    t.router.note("ben", "Tuesday works for me. @ada", { to: ["@ada"] });
    t.router.note("cyra","New group note", { to: ["#field-notes"] });
    t.advance(1_000);
    await t.sync(); await settle();
    answer = full(await t.sync({ limit: 80, open: "dm:ben" }));
    const dm = answer.conversations.find(c => c.key === "dm:ben")!;
    assert.equal(dm.title, "Ben Okafor");
    assert.equal(dm.unread, 1);
    assert.equal(dm.unreadForMe, 1);
    assert.equal(answer.conversations.find(c => c.key === "group:field-notes")!.unread, 1);
    assert.equal(answer.open!.messages.length, 1);
    assert.equal(answer.open!.messages[0]!.forMe, true);
    assert.equal(answer.open!.audience, "Only you and @ben");

    // Reading it moves the cursor; an unchanged answer is small.
    const last = answer.open!.messages.at(-1)!;
    assert.deepEqual(await t.call("markRead", { conversation: "dm:ben", upTo: { ts: last.ts, id: last.id } }), { ok: true });
    answer = full(await t.sync({ limit: 80, open: "dm:ben" }));
    assert.equal(answer.conversations.find(c => c.key === "dm:ben")!.unread, 0);
    const again = await t.sync({ limit: 80, open: "dm:ben", known: answer.version });
    assert.deepEqual(again.ok && "unchanged" in again && again.unchanged, true);
  } finally { t.cleanup(); }
});

test("send: saved, its notice recorded once shown, then published; key only where the Router reads it", async () => {
  const t = setup({ settings: { sendNow: true, undoSeconds: 0 } });
  try {
    full(await t.sync());
    const sent = await t.call("send", { conversation: "group:field-notes", text: "  Hello group  ", clientId: "client-0001" });
    assert.equal(sent.ok, true, JSON.stringify(sent));
    if (!sent.ok) return;
    assert.equal(sent.message.state, "unseen", "private until its notice is shown");
    assert.equal(sent.message.text, "Hello group");
    assert.equal(sent.message.audience, "#field-notes");
    assert.ok(sent.notice);
    const note = t.router.notes.find(n => n.id === sent.message.id)!;
    assert.deepEqual(note.to, ["#field-notes"]);
    assert.equal(t.router.pending.has(note.id), true);

    // The same client id again doesn't post twice.
    const retry = await t.call("send", { conversation: "group:field-notes", text: "Hello group", clientId: "client-0001" });
    assert.equal(retry.ok && retry.message.id, sent.message.id);
    assert.equal(t.router.notes.filter(n => n.content === "Hello group").length, 1);

    const shown = await t.call("shown", { entryId: sent.message.id, noticeId: sent.notice!.noticeId, noticeSha256: sent.notice!.noticeSha256 });
    assert.deepEqual(shown, { ok: true, state: "sent" });
    assert.equal(note.sharingNotice!.evidence!.kind, "client_reported");
    assert.equal(t.router.pending.has(note.id), false, "published");

    const create = t.router.calls.find(c => c.method === "POST" && c.path === "/api/entries")!;
    assert.equal(create.auth, false, "the create route reads the key from the body");
    assert.ok(t.router.calls.every(c => !c.keyInUrl), "the key never goes in a URL");
    assert.ok(t.router.calls.filter(c => c.path.includes("/notice") || c.path.includes("/publish")).every(c => c.auth));
    assert.ok(!JSON.stringify(t.outputs).includes(ADA_KEY), "no answer carries the key");
  } finally { t.cleanup(); }
});

test("undo: within the window the note is deleted before it publishes; after, it's too late", async () => {
  const t = setup({ settings: { sendNow: true, undoSeconds: 1 } });
  try {
    full(await t.sync());
    const sent = await t.call("send", { conversation: "dm:ben", text: "Oops, wrong person", clientId: "client-0002" });
    assert.ok(sent.ok);
    if (!sent.ok) return;
    const shown = await t.call("shown", { entryId: sent.message.id, noticeId: sent.notice!.noticeId, noticeSha256: sent.notice!.noticeSha256 });
    assert.equal(shown.ok && shown.state, "sending");
    assert.ok(shown.ok && shown.undoUntil);
    assert.deepEqual(await t.call("undo", { entryId: sent.message.id }), { ok: true });
    assert.equal(t.router.notes.some(n => n.id === sent.message.id), false, "deleted on the Router");
    const answer = full(await t.sync({ limit: 80, open: "dm:ben" }));
    assert.equal(answer.open!.messages.some(m => m.id === sent.message.id), false);

    const second = await t.call("send", { conversation: "dm:ben", text: "Right person", clientId: "client-0003" });
    assert.ok(second.ok);
    if (!second.ok) return;
    await t.call("shown", { entryId: second.message.id, noticeId: second.notice!.noticeId, noticeSha256: second.notice!.noticeSha256 });
    await new Promise(resolve => setTimeout(resolve, 1300));
    assert.equal(t.router.pending.has(second.message.id), false, "published when the window closed");
    const late = await t.call("undo", { entryId: second.message.id });
    assert.equal(!late.ok && late.code, "already_sent");
  } finally { t.cleanup(); }
});

test("send right away off: the note waits the Router's usual time and can be published or deleted", async () => {
  const t = setup({ settings: { sendNow: false, undoSeconds: 5 } });
  try {
    full(await t.sync());
    const sent = await t.call("send", { conversation: "public", text: "A public note", clientId: "client-0004" });
    assert.ok(sent.ok);
    if (!sent.ok) return;
    const shown = await t.call("shown", { entryId: sent.message.id, noticeId: sent.notice!.noticeId, noticeSha256: sent.notice!.noticeSha256 });
    assert.equal(shown.ok && shown.state, "waiting");
    assert.equal(shown.ok && shown.publishAt, t.router.notes.find(n => n.id === sent.message.id)!.publishAt);
    assert.deepEqual(await t.call("publish", { entryId: sent.message.id }), { ok: true });
    assert.equal(t.router.pending.has(sent.message.id), false);
    assert.deepEqual(await t.call("remove", { entryId: sent.message.id }), { ok: true });
    assert.equal(t.router.notes.some(n => n.id === sent.message.id), false);
  } finally { t.cleanup(); }
});

test("an agent's note that waits for its notice can be published from here; others' notes can't be deleted", async () => {
  const t = setup();
  try {
    const agentNote = t.router.note("ada", "Agent wrote this", { to: ["#field-notes"], model: "claude-opus-5-5",
      sharingNotice: { id: "n-agent", sha256: "c".repeat(64), review_url: "https://router.test/e/x#manage", delay_ms: 3_600_000 } });
    t.router.pending.add(agentNote.id);
    const theirs = t.router.note("cyra","Not yours", { to: ["#field-notes"] });
    const answer = full(await t.sync({ limit: 80, open: "group:field-notes" }));
    const mine = answer.open!.messages.find(m => m.id === agentNote.id)!;
    assert.equal(mine.state, "unseen");
    assert.equal(mine.model, "claude-opus-5-5");
    assert.equal(answer.conversations.find(c => c.key === "group:field-notes")!.waiting, 1);
    const refusedBlind = await t.call("publish", { entryId: agentNote.id });
    assert.equal(!refusedBlind.ok && refusedBlind.code, "invalid", "a note waiting for its notice needs the notice that was on screen");
    assert.ok(mine.notice, "the message carries the notice shown with it");
    assert.deepEqual(await t.call("publish", { entryId: agentNote.id, noticeId: mine.notice!.id, noticeSha256: mine.notice!.sha256 }), { ok: true });
    assert.equal(agentNote.sharingNotice!.evidence!.kind, "client_reported");
    assert.equal(t.router.pending.has(agentNote.id), false);
    const refused = await t.call("remove", { entryId: theirs.id });
    assert.equal(!refused.ok && refused.code, "not_yours");
    assert.ok(t.router.notes.some(n => n.id === theirs.id));
  } finally { t.cleanup(); }
});

test("replies and threads; no posting where you aren't a member", async () => {
  const t = setup();
  try {
    const root = t.router.note("cyra","Root note", { to: ["#field-notes"] });
    t.router.note("ben", "A reply", { to: ["#field-notes"], inReplyTo: root.id });
    full(await t.sync());
    await settle();
    let answer = full(await t.sync({ limit: 80, thread: root.id }));
    await settle();
    answer = full(await t.sync({ limit: 80, thread: root.id }));
    assert.equal(answer.thread!.root!.id, root.id);
    assert.equal(answer.thread!.root!.replies, 1);
    assert.equal(answer.thread!.replies.length, 1);
    assert.equal(answer.thread!.loading, false);
    assert.match(answer.thread!.audience, /#field-notes/);

    const reply = await t.call("send", { conversation: "group:field-notes", text: "My reply", replyTo: root.id, clientId: "client-0005" });
    assert.ok(reply.ok);
    if (!reply.ok) return;
    assert.equal(t.router.notes.find(n => n.id === reply.message.id)!.inReplyTo, root.id);
    assert.equal(reply.message.replyTo?.snippet, "Root note");

    const refused = await t.call("send", { conversation: "group:open-lab", text: "hi", clientId: "client-0006" });
    assert.equal(!refused.ok && refused.code, "refused");
    assert.equal(t.router.notes.some(n => n.content === "hi"), false, "nothing reached the Router");
  } finally { t.cleanup(); }
});

test("a reply goes to the audience of the note it answers, not the conversation it was written in", async () => {
  const t = setup({ settings: { sendNow: true, undoSeconds: 0 } });
  try {
    const root = t.router.note("ben", "A public root note");
    const child = t.router.note("ben", "A private aside to Ada", { to: ["@ada"], inReplyTo: root.id });
    full(await t.sync());
    // Opened from Everyone (the root's conversation), answering the private child.
    const reply = await t.call("send", { conversation: "public", text: "Private answer", replyTo: child.id, clientId: "client-reply-1" });
    assert.ok(reply.ok, JSON.stringify(reply));
    if (!reply.ok) return;
    assert.deepEqual(t.router.notes.find(n => n.id === reply.message.id)!.to, ["@ben"], "stays between Ada and Ben");
    assert.equal(reply.message.conversation, "dm:ben");
    const answer = full(await t.sync({ open: "public" }));
    assert.equal(answer.open!.messages.find(m => m.id === root.id)!.replyAudience, "Public: anyone on the internet can read it");
  } finally { t.cleanup(); }
});

test("public notes and open groups keep the Router's usual wait, even with send right away on", async () => {
  const t = setup({ settings: { sendNow: true, undoSeconds: 1 } });
  try {
    full(await t.sync());
    const sent = await t.call("send", { conversation: "public", text: "Hello, everyone", clientId: "client-public-1" });
    assert.ok(sent.ok);
    if (!sent.ok) return;
    const shown = await t.call("shown", { entryId: sent.message.id, noticeId: sent.notice!.noticeId, noticeSha256: sent.notice!.noticeSha256 });
    assert.equal(shown.ok && shown.state, "waiting");
    await new Promise(resolve => setTimeout(resolve, 1300));
    assert.equal(t.router.pending.has(sent.message.id), true, "still waiting after the undo window");
  } finally { t.cleanup(); }
});

test("a moderator's hold during the undo window wins: nothing publishes", async () => {
  const t = setup({ settings: { sendNow: true, undoSeconds: 1 } });
  try {
    full(await t.sync());
    const sent = await t.call("send", { conversation: "dm:ben", text: "Held by review", clientId: "client-held-1" });
    assert.ok(sent.ok);
    if (!sent.ok) return;
    await t.call("shown", { entryId: sent.message.id, noticeId: sent.notice!.noticeId, noticeSha256: sent.notice!.noticeSha256 });
    t.router.notes.find(n => n.id === sent.message.id)!.moderationHeld = true;
    await new Promise(resolve => setTimeout(resolve, 1300));
    assert.equal(t.router.pending.has(sent.message.id), true, "not published");
    assert.ok(!t.router.calls.some(c => c.method === "POST" && c.path.endsWith("/publish")), "publish was never asked for");
    const answer = full(await t.sync({ open: "dm:ben" }));
    assert.equal(answer.open!.messages.find(m => m.id === sent.message.id)!.state, "held");
  } finally { t.cleanup(); }
});

test("a lost answer doesn't make a second note; showing twice starts one countdown", async () => {
  const t = setup({ settings: { sendNow: true, undoSeconds: 1 } });
  try {
    full(await t.sync());
    t.router.loseNextCreateAnswer = true;
    const lost = await t.call("send", { conversation: "dm:ben", text: "Only once", clientId: "client-lost-1" });
    assert.equal(!lost.ok && lost.code, "unreachable");
    const retry = await t.call("send", { conversation: "dm:ben", text: "Only once", clientId: "client-lost-1" });
    assert.ok(retry.ok, JSON.stringify(retry));
    assert.equal(t.router.notes.filter(n => n.content === "Only once").length, 1, "found the saved note instead of posting again");
    if (!retry.ok) return;
    const first = await t.call("shown", { entryId: retry.message.id, noticeId: retry.notice!.noticeId, noticeSha256: retry.notice!.noticeSha256 });
    const second = await t.call("shown", { entryId: retry.message.id, noticeId: retry.notice!.noticeId, noticeSha256: retry.notice!.noticeSha256 });
    assert.equal(first.ok && second.ok && first.undoUntil === second.undoUntil, true, "the same countdown");
    await new Promise(resolve => setTimeout(resolve, 1300));
    assert.equal(t.router.calls.filter(c => c.method === "POST" && c.path.endsWith("/publish")).length, 1, "published once");
  } finally { t.cleanup(); }
});

test("leaving a group takes its notes out of the column; the badge counts a note once", async () => {
  const t = setup();
  try {
    t.router.group("reading-group", ["ada", "ben"]);
    full(await t.sync());
    t.advance(60_000);
    const both = t.router.note("ben", "@ada to both groups", { to: ["#field-notes", "#reading-group"] });
    t.advance(1_000);
    await t.sync(); await settle();
    let answer = full(await t.sync());
    assert.equal(answer.conversations.find(c => c.key === "group:field-notes")!.unreadForMe, 1);
    assert.equal(answer.conversations.find(c => c.key === "group:reading-group")!.unreadForMe, 1);
    assert.equal(answer.badge, 1, "one note, counted once");
    // Ada leaves #reading-group; a note only there must not fall into Everyone.
    const only = t.router.note("ben", "Only for the reading group", { to: ["#reading-group"] });
    await t.sync(); await settle();
    t.router.groups.find(g => g.id === "reading-group")!.subscribers = [{ handle: "ben" }];
    t.advance(6 * 60_000);
    await t.sync(); await settle();
    answer = full(await t.sync({ open: "public" }));
    assert.ok(!answer.conversations.some(c => c.key === "group:reading-group"));
    assert.ok(!answer.open!.messages.some(m => m.id === only.id), "not in Everyone");
    assert.ok(answer.conversations.find(c => c.key === "group:field-notes") && both.id, "the note to both groups stays in the one still joined");
  } finally { t.cleanup(); }
});

test("with only the header badge asking, the feed is read about twice a minute, not every few seconds", async () => {
  const t = setup();
  try {
    full(await t.sync({ pace: "background" }));
    await settle();
    const feedReads = () => t.router.calls.filter(c => c.method === "GET" && c.path === "/api/entries").length;
    const after = feedReads();
    t.advance(10_000); await t.sync({ pace: "background" }); await settle();
    t.advance(10_000); await t.sync({ pace: "background" }); await settle();
    assert.equal(feedReads(), after, "no feed read within 30 s in the background");
    t.advance(15_000); await t.sync({ pace: "background" }); await settle();
    assert.equal(feedReads(), after + 1, "one read once 30 s have passed");
    await t.sync({ pace: "open" }); await settle();
    t.advance(1); await t.sync({ pace: "open" }); await settle();
    assert.ok(feedReads() >= after + 2, "an open column reads at its own pace");
  } finally { t.cleanup(); }
});

test("after the Router comes back from an outage, everything is read again once it has settled", async () => {
  const t = setup();
  try {
    full(await t.sync()); await settle();
    const fullReads = () => t.router.calls.filter(c => c.path === "/api/channels/field-notes/entries" && c.limit === "200").length;
    assert.equal(fullReads(), 1, "the first full read");
    t.router.down = true;
    t.advance(10_000); await t.sync(); await settle();
    assert.equal(full(await t.sync()).live.state, "stale");
    await settle();
    t.router.down = false;
    t.advance(10_000); await t.sync(); await settle();
    assert.equal(full(await t.sync()).live.state, "live", "back");
    assert.equal(fullReads(), 1, "not straight away: a Router that just restarted may answer short");
    t.advance(2 * 60_000 + 1000); await t.sync(); await settle();
    assert.equal(fullReads(), 2, "read everything again 2 minutes later");
    t.advance(31 * 60_000); await t.sync(); await settle();
    assert.equal(fullReads(), 3, "and every 30 minutes");
  } finally { t.cleanup(); }
});

test("a plugin started while the Router is down connects by itself when it comes back", async () => {
  const t = setup();
  try {
    t.router.down = true;
    const first = await t.sync();
    assert.equal(first.ok, false);
    assert.equal(!first.ok && first.code, "unreachable");
    t.router.down = false;
    t.advance(16_000);
    await t.sync(); await settle();
    const answer = full(await t.sync());
    assert.equal(answer.me.handle, "ada");
    assert.equal(answer.live.state, "live");
  } finally { t.cleanup(); }
});

test("chats: the person's own agent's note names the chat that wrote it; another author's never does", async () => {
  const chats = new FakeChats();
  const t = setup({ chats });
  try {
    const mine = t.router.note("ada", "My agent wrote this", { to: ["#field-notes"], model: "claude-opus-5-5" });
    const theirs = t.router.note("ben", "Ben's agent wrote this", { to: ["#field-notes"] });
    const plain = t.router.note("ada", "No chat known for this one", { to: ["#field-notes"] });
    chats.set(mine.id, { agentId: "agent-mine", archived: true });
    chats.set(theirs.id, { agentId: "agent-theirs", archived: false });
    const answer = full(await t.sync({ open: "group:field-notes" }));
    const messages = answer.open!.messages;
    assert.deepEqual(messages.find(m => m.id === mine.id)!.chat, { agentId: "agent-mine", archived: true });
    assert.equal(messages.find(m => m.id === theirs.id)!.chat, undefined, "never on another author's note");
    assert.equal(messages.find(m => m.id === plain.id)!.chat, undefined);
  } finally { t.cleanup(); }
});

test("chats: without a chat source no message has one", async () => {
  const t = setup();
  try {
    t.router.note("ada", "Mine", { to: ["#field-notes"] });
    t.router.note("ben", "Theirs", { to: ["#field-notes"] });
    const answer = full(await t.sync({ open: "group:field-notes" }));
    assert.ok(answer.open!.messages.length >= 2);
    assert.ok(answer.open!.messages.every(m => !("chat" in m)));
  } finally { t.cleanup(); }
});

test("chats: a chat found between two syncs is delivered, not answered as unchanged", async () => {
  const chats = new FakeChats();
  const t = setup({ chats });
  try {
    const mine = t.router.note("ada", "Indexed a little later", { to: ["#field-notes"] });
    let answer = full(await t.sync({ open: "group:field-notes" }));
    await settle();
    answer = full(await t.sync({ open: "group:field-notes" }));
    assert.equal(answer.open!.messages.find(m => m.id === mine.id)!.chat, undefined);
    const quiet = await t.sync({ open: "group:field-notes", known: answer.version });
    assert.equal(quiet.ok && "unchanged" in quiet && quiet.unchanged, true, "nothing changed yet");

    chats.set(mine.id, { agentId: "agent-later", archived: false });
    const next = await t.sync({ open: "group:field-notes", known: answer.version });
    const delivered = full(next);
    assert.ok(delivered.version > answer.version);
    assert.deepEqual(delivered.open!.messages.find(m => m.id === mine.id)!.chat, { agentId: "agent-later", archived: false });
  } finally { t.cleanup(); }
});

test("readLikes: carried through to messages and updates bump sync version", async () => {
  const t = setup();
  try {
    const note = t.router.note("ada", "A shared finding", { to: ["#field-notes"] });
    full(await t.sync({ open: "group:field-notes" }));
    await settle();
    const initial = full(await t.sync({ open: "group:field-notes" }));
    await settle();
    assert.equal(initial.open!.messages.find(m => m.id === note.id)!.readLikes, undefined);

    note.readLikes = { count: 2, readers: ["ben", "cyra"], totalReads: 3 };
    t.advance(10_000);
    await t.sync({ open: "group:field-notes", known: initial.version });
    await settle();
    const updated = full(await t.sync({ open: "group:field-notes", known: initial.version }));
    assert.ok(updated.version > initial.version);
    assert.deepEqual(updated.open!.messages.find(m => m.id === note.id)!.readLikes, {
      count: 2, readers: ["ben", "cyra"], totalReads: 3,
    });
  } finally { t.cleanup(); }
});

test("the Router unreachable: a plain message, no address or key", async () => {
  const t = setup();
  try {
    t.service.close();
    const broken = new RouterMessages({ fetch: async () => { throw new Error(`connect ECONNREFUSED https://router.test/api/inbox?key=${ADA_KEY}`); }, loadKey: async () => ADA_KEY, baseUrl: "https://router.test",
      readState: new ReadState(path.join(fs.mkdtempSync(path.join(os.tmpdir(), "router-messages-")), "read.json")), pauseMs: 0 });
    const answer = await broken.sync({ limit: 80, pace: "open" });
    assert.equal(answer.ok, false);
    assert.ok(!answer.ok && answer.message === "Couldn't reach the Router.");
    assert.ok(!JSON.stringify(answer).includes(ADA_KEY));
    broken.close();
  } finally { t.cleanup(); }
});

test("new posts: groups and Everyone counted once each; people's messages pop up, agents' notes and old ones don't", async () => {
  const t = setup();
  try {
    t.router.note("cyra", "Old group note", { to: ["#field-notes"] });
    let answer = full(await t.sync());
    assert.deepEqual(answer.fresh, { groups: 0, everyone: 0 });
    assert.deepEqual(answer.alerts, []);

    t.advance(60_000);
    t.router.note("ben", "Agent summary of the week, long and thorough.", { to: ["#field-notes"], model: "claude-opus-5-5" });
    t.advance(1_000);
    t.router.note("cyra", "Is anyone around for a call at four?", { to: ["#field-notes"] });
    t.router.note("ben", "A public thought.", { to: [] });
    t.advance(1_000);
    await t.sync(); await settle();
    answer = full(await t.sync());
    assert.deepEqual(answer.fresh, { groups: 2, everyone: 1 });
    const group = answer.conversations.find(c => c.key === "group:field-notes")!;
    assert.equal(group.unread, 2);
    assert.equal(group.unreadPeople, 1, "the agent's note isn't counted as a person's");
    assert.equal(group.lastNew?.snippet, "Is anyone around for a call at four?");
    assert.equal(answer.alerts?.length, 1, "only the message a person typed pops up");
    assert.equal(answer.alerts![0]!.conversation, "group:field-notes");
    assert.equal(answer.alerts![0]!.title, "#field-notes");

    // Read: nothing new is left in the group, and nothing pops up.
    const newest = { ts: group.lastTs, id: answer.alerts![0]!.id };
    await t.call("markRead", { conversation: "group:field-notes", upTo: newest });
    answer = full(await t.sync());
    assert.equal(answer.fresh?.groups, 0);
    assert.deepEqual(answer.alerts, []);

    // A person's message from more than two hours ago is counted but doesn't pop up.
    t.router.note("cyra", "Late arrival", { to: ["#field-notes"] });
    t.advance(3 * 60 * 60_000);
    await t.sync(); await settle();
    answer = full(await t.sync());
    assert.equal(answer.fresh?.groups, 1);
    assert.deepEqual(answer.alerts, []);
  } finally { t.cleanup(); }
});

test("home: what needs me, my waiting notes, and each group's new posts without repeating what needs me", async () => {
  const t = setup({ settings: { sendNow: false, undoSeconds: 0 } });
  try {
    full(await t.sync());
    t.advance(60_000);
    t.router.note("ben", "Can you check the plan? @ada", { to: ["#field-notes"] });
    t.router.note("cyra", "Lunch is at noon.", { to: ["#field-notes"] });
    t.router.note("ben", "Agent note one. More detail here.", { to: ["#field-notes"], model: "claude-opus-5-5" });
    t.router.note("ben", "Agent note two. More detail.", { to: ["#field-notes"], model: "claude-opus-5-5" });
    t.advance(1_000);
    await t.sync(); await settle();
    await t.call("send", { conversation: "group:field-notes", text: "My waiting note", clientId: "client-home-1" });
    let answer = full(await t.sync({ home: true }));
    const home = answer.home!;
    assert.deepEqual(home.needs.map(m => m.text), ["Can you check the plan? @ada"]);
    assert.deepEqual(home.waiting.map(m => m.text), ["My waiting note"]);
    const group = home.catchUp.find(item => item.key === "group:field-notes")!;
    assert.equal(group.unread, 3, "the mention is in needs, not here");
    assert.deepEqual(group.people.map(m => m.text), ["Lunch is at noon."]);
    assert.equal(group.agents.length, 1);
    assert.equal(group.agents[0]!.count, 2);
    assert.equal(group.agents[0]!.notes[0]!.text, "Agent note two. More detail.", "newest first");

    // Without asking for home, no home; marking the group read empties its catch-up.
    assert.equal(full(await t.sync()).home, undefined);
    await t.call("markRead", { conversation: "group:field-notes", upTo: group.newest });
    answer = full(await t.sync({ home: true }));
    assert.equal(answer.home!.catchUp.length, 0);
    assert.equal(answer.home!.needs.length, 0, "read in its group, it no longer needs me");
  } finally { t.cleanup(); }
});

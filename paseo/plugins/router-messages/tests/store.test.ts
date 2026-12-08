import { test } from "vitest";
import assert from "node:assert/strict";
import { Store, newElsewhere, type Full, type Source } from "../client/store.js";
import type { Alert, Conversation } from "../shared/contracts.js";

const conv = (key: string, kind: Conversation["kind"], unread: number, unreadForMe = 0): Conversation =>
  ({ key, kind, title: key, unread, unreadForMe, waiting: 0, lastTs: 0 } as Conversation);
const alert = (id: string, conversation = "group:field-notes"): Alert => ({ id, conversation, title: "#field-notes", author: "Cyra", snippet: `msg ${id}`, ts: 1 });

function fakeSource(answers: () => Partial<Full>) {
  let version = 0;
  const source = {
    async sync() {
      version++;
      return { ok: true, version, live: { state: "live", updatedAt: 1 }, me: { handle: "ada" }, conversations: [], settings: { sendNow: true, undoSeconds: 0 }, badge: 0, ...answers() } as Full;
    },
  } as unknown as Source;
  return source;
}

test("pop-ups: what was there on the first read stays quiet; a new message pops up once, not in its own conversation", async () => {
  let alerts: Alert[] = [alert("a1")];
  const store = new Store(60_000);
  store.attach(fakeSource(() => ({ alerts })));
  const stop = store.subscribe(() => {});
  try {
    store.go({ view: "conversation", key: "dm:ben" });
    await store.sync();
    assert.equal(store.getState().alert, null, "already there when the column opened");
    alerts = [alert("a2"), alert("a1")];
    await store.sync();
    assert.equal(store.getState().alert?.id, "a2");
    store.dismissAlert();
    await store.sync();
    assert.equal(store.getState().alert, null, "each message pops up once");

    store.go({ view: "conversation", key: "group:field-notes" });
    alerts = [alert("a3"), alert("a2"), alert("a1")];
    await store.sync();
    assert.equal(store.getState().alert, null, "not while that group is on screen");

    store.go({ view: "list" });
    alerts = [alert("a5", "group:other"), ...alerts];
    await store.sync();
    assert.equal(store.getState().alert, null, "the home screen lists new posts itself");

    store.go({ view: "conversation", key: "dm:ben" });
    alerts = [alert("a4", "group:other"), ...alerts];
    await store.sync();
    assert.equal(store.getState().alert?.id, "a4");
    store.openAlert();
    assert.deepEqual(store.getState().route, { view: "conversation", key: "group:other" });
    assert.equal(store.getState().alert, null, "opening it clears it");
  } finally { stop(); store.dispose(); }
});

test("pop-ups: messages that arrive while only the header button is asking are counted, not popped up later", async () => {
  let alerts: Alert[] = [];
  const store = new Store(60_000);
  store.attach(fakeSource(() => ({ alerts })));
  const unwatch = store.watch(() => {});
  try {
    await store.sync();
    alerts = [alert("b1")];
    await store.sync();
    assert.equal(store.getState().alert, null);
    const stop = store.subscribe(() => {});
    await store.sync();
    assert.equal(store.getState().alert, null, "b1 arrived while the column was closed");
    stop();
  } finally { unwatch(); store.dispose(); }
});

test("header dot: groups light it; public notes only when the person asked", async () => {
  let fresh = { groups: 0, everyone: 3 }, publicInBadge = false;
  const store = new Store(60_000);
  store.attach(fakeSource(() => ({ fresh, settings: { sendNow: true, undoSeconds: 0, publicInBadge } })));
  const unwatch = store.watch(() => {});
  try {
    await store.sync();
    assert.equal(store.hasNew(), false);
    publicInBadge = true; await store.sync();
    assert.equal(store.hasNew(), true);
    publicInBadge = false; fresh = { groups: 1, everyone: 0 }; await store.sync();
    assert.equal(store.hasNew(), true);
  } finally { unwatch(); store.dispose(); }
});

test("back arrow: counts the other conversations, leaves out Everyone unless asked", () => {
  const data = { conversations: [conv("group:a", "group", 2), conv("group:b", "group", 3), conv("dm:ben", "dm", 1, 1), conv("public", "public", 40)], settings: { sendNow: true, undoSeconds: 0 } } as unknown as Full;
  assert.deepEqual(newElsewhere(data, "group:a"), { count: 4, forMe: true });
  assert.deepEqual(newElsewhere(data, "dm:ben"), { count: 5, forMe: false });
  const withPublic = { ...data, settings: { ...data.settings, publicInBadge: true } } as Full;
  assert.deepEqual(newElsewhere(withPublic, "dm:ben"), { count: 45, forMe: false });
});

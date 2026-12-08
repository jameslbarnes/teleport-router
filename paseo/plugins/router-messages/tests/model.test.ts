import { test } from "vitest";
import assert from "node:assert/strict";
import { audienceOf, conversationKeys, isForMe, replyTarget, snippet, targetOf, toEntry, type Entry, type Group, type Me } from "../server/model.js";
import { withoutPictures } from "../client/safe-text.js";

// Invented people and groups: ada is the reader.
const me: Me = { handle: "ada", pseudonym: "Pseudo ada" };
const groups = new Set(["field-notes", "reading-group"]);
const groupMap = new Map<string, Group>([["field-notes", { id: "field-notes", name: "Field notes", members: 9, private: true }]]);
const entry = (extra: Partial<Entry> & { handle?: string }): Entry => ({ id: "e1", ts: 1, pseudonym: "", text: "hi", to: [], aiOnly: false, topics: [], tags: [], held: false, private: false, ...extra });

test("notes land in the right conversation", () => {
  assert.deepEqual(conversationKeys(entry({ handle: "cyra", to: ["#field-notes"] }), me, groups), ["group:field-notes"]);
  assert.deepEqual(conversationKeys(entry({ handle: "cyra", channel: "reading-group" }), me, groups), ["group:reading-group"], "legacy channel field");
  assert.deepEqual(conversationKeys(entry({ handle: "cyra", to: ["#reading-group", "#field-notes"] }), me, groups), ["group:reading-group", "group:field-notes"]);
  assert.deepEqual(conversationKeys(entry({ handle: "dot", to: [] }), me, groups), ["public"]);
  assert.deepEqual(conversationKeys(entry({ handle: "dot", to: ["#open-lab"] }), me, groups, new Set(["open-lab"])), ["public"], "an open group I'm not in shows in Everyone");
  assert.deepEqual(conversationKeys(entry({ handle: "ben", to: ["@ada"] }), me, groups), ["dm:ben"]);
  assert.deepEqual(conversationKeys(entry({ handle: "ada", to: ["@ben"] }), me, groups), ["dm:ben"], "my note to Ben is in the same conversation");
  assert.deepEqual(conversationKeys(entry({ handle: "cyra", to: ["@ada", "@ben"] }), me, groups), ["dm:ben,cyra"]);
  assert.deepEqual(conversationKeys(entry({ handle: "ada", to: ["@CYRA", "@ben"] }), me, groups), ["dm:ben,cyra"], "handles are lowercased");
  assert.deepEqual(conversationKeys(entry({ handle: "ada", to: ["@ada"] }), me, groups), ["self"]);
  assert.deepEqual(conversationKeys(entry({ handle: "cyra", to: ["@ada", "#secret-group"] }), me, groups), ["dm:cyra"], "to me and a group I'm not in: direct");
  assert.deepEqual(conversationKeys(entry({ pseudonym: "Quiet Feather#79c30b", to: ["@ada"] }), me, groups), ["dm:~Quiet_Feather#79c30b"]);
});

test("nothing private lands in Everyone", () => {
  assert.deepEqual(conversationKeys(entry({ handle: "ada", private: true }), me, groups), ["self"], "my old private note with no audience");
  assert.deepEqual(conversationKeys(entry({ handle: "ben", private: true }), me, groups), ["dm:ben"], "someone's private note is never public");
  assert.deepEqual(conversationKeys(entry({ handle: "dot", to: ["#left-group"] }), me, groups), [], "a group I'm not in and don't know to be open: nowhere");
  assert.deepEqual(conversationKeys(entry({ handle: "dot", to: ["#open-lab"] }), me, groups, new Set(["open-lab"])), ["public"], "a known open group: Everyone");
  assert.deepEqual(conversationKeys(entry({ handle: "dot", to: ["#open-lab", "#left-group"] }), me, groups, new Set(["open-lab"])), [], "one unknown group is enough to keep it out");
});

test("a reply reaches the audience of the note it answers, never a wider one", () => {
  const two = new Map<string, Group>([...groupMap, ["reading-group", { id: "reading-group", name: "Reading group", members: 2, private: true }]]);
  // A private reply (to @ada) under a public root: answering it stays between the two people.
  const privateChild = entry({ id: "c1", handle: "ben", to: ["@ada"], inReplyTo: "root" });
  assert.deepEqual(replyTarget(privateChild, me, two).to, ["@ben"]);
  assert.equal(replyTarget(privateChild, me, two).public, false);
  assert.deepEqual(replyTarget(entry({ handle: "ben" }), me, two).to, [], "a public note gets a public reply");
  assert.equal(replyTarget(entry({ handle: "ben" }), me, two).public, true);
  assert.deepEqual(replyTarget(entry({ handle: "ben", to: ["#field-notes", "#reading-group"] }), me, two).to, ["#field-notes", "#reading-group"], "both groups, as the note had");
  const outside = replyTarget(entry({ handle: "ben", to: ["#field-notes", "#left-group"] }), me, two);
  assert.equal(outside.canPost, false, "a note that also went to a group I'm not in can't be answered here");
  assert.equal(replyTarget(entry({ handle: "ben", to: ["#left-group"] }), me, two).canPost, false);
  assert.deepEqual(replyTarget(entry({ handle: "ada", private: true }), me, two).to, ["@ada"], "my own private note: only me");
});

test("pictures in notes become links, in every Markdown and HTML form", () => {
  assert.equal(withoutPictures("![chart](https://x.test/a.png)"), "[Picture: chart](https://x.test/a.png)");
  assert.equal(withoutPictures("![chart][c]\n\n[c]: https://x.test/a.png"), "[chart][c]\n\n[c]: https://x.test/a.png");
  assert.equal(withoutPictures("see ![logo] here"), "see [logo] here");
  assert.equal(withoutPictures('<img src="https://x.test/t.gif">'), '&lt;img src="https://x.test/t.gif">');
  assert.equal(withoutPictures("< IMG src=x>"), "&lt; IMG src=x>");
  assert.equal(withoutPictures("a < b and <b>bold</b>"), "a < b and <b>bold</b>", "other text is left alone");
});

test("what counts as for me", () => {
  const mine = (id: string) => id === "mine1";
  assert.equal(isForMe(entry({ handle: "cyra", to: ["@ada"] }), me, mine), true);
  assert.equal(isForMe(entry({ handle: "cyra", inReplyTo: "mine1", to: ["#reading-group"] }), me, mine), true);
  assert.equal(isForMe(entry({ handle: "cyra", text: "thanks @ada!" }), me, mine), true);
  assert.equal(isForMe(entry({ handle: "cyra", text: "thanks @adam" }), me, mine), false);
  assert.equal(isForMe(entry({ handle: "cyra", text: "mail ada@example.com" }), me, mine), false);
  assert.equal(isForMe(entry({ handle: "ada", to: ["@ada"] }), me, mine), false, "never my own");
  assert.equal(isForMe(entry({ handle: "cyra", text: "@ada secret", aiOnly: true }), me, mine), false, "hidden text doesn't count");
});

test("where a new message goes", () => {
  assert.deepEqual(targetOf("group:field-notes", me, groupMap), { to: ["#field-notes"], audience: "The 9 members of #field-notes", canPost: true, public: false });
  assert.equal(targetOf("group:reading-group", me, groupMap).canPost, false, "not a member");
  assert.deepEqual(targetOf("dm:ben,cyra", me, groupMap).to, ["@ben", "@cyra"]);
  assert.equal(targetOf("dm:~Quiet_Feather#79c30b", me, groupMap).canPost, false, "no handle, no message");
  assert.equal(targetOf("dm:Robert');DROP", me, groupMap).canPost, false, "only real handles and addresses");
  assert.equal(targetOf("dm:ada", me, groupMap).canPost, false, "not to myself through a direct key");
  assert.deepEqual(targetOf("public", me, groupMap).to, []);
  assert.match(targetOf("public", me, groupMap).audience, /^Public/);
  assert.deepEqual(targetOf("self", me, groupMap).to, ["@ada"]);
});

test("entries from the Router are cleaned before use", () => {
  assert.equal(toEntry(null), null);
  assert.equal(toEntry({ id: "x" }), null, "no timestamp");
  const cleaned = toEntry({ id: "x", timestamp: 5, handle: "Cyra", content: "hi", to: ["@ada", 7, ""], humanVisible: false, topicHints: ["auth"], extra: "dropped",
    sharingNotice: { id: "n1", sha256: "b".repeat(64), evidence: { kind: "agent_reported" } },
    readLikes: { count: 2, readers: ["@Ben", "cyra", "bad handle!", "ben"], totalReads: 5 } });
  assert.deepEqual(cleaned, { id: "x", ts: 5, handle: "cyra", pseudonym: "", text: "hi", to: ["@ada"], aiOnly: true, topics: ["auth"], tags: [], held: false, private: false, notice: { id: "n1", sha256: "b".repeat(64), recorded: true }, readLikes: { count: 2, readers: ["ben", "cyra"], totalReads: 5 } });
  assert.equal(toEntry({ id: "x", timestamp: 5, handle: "Not A Handle!" })?.handle, undefined);
  assert.equal(toEntry({ id: "x", timestamp: 5, readLikes: { count: 0, readers: [], totalReads: 0 } })?.readLikes, undefined);
});

test("snippets read as plain words", () => {
  assert.equal(snippet("## Title\n\n**Bold** and [a link](https://x.y) and `code`"), "Title Bold and a link and code");
  assert.equal(snippet("![chart](https://x/y.png) done"), "[image: chart] done");
  assert.equal(snippet("a".repeat(200), 20).length, 20);
  assert.equal(audienceOf({ to: [], channel: undefined }), "Public");
  assert.equal(audienceOf({ to: ["@Cyra"], channel: "reading-group" }), "@cyra, #reading-group");
});

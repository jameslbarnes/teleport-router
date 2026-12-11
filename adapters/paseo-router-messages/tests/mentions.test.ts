import { test } from "node:test";
import assert from "node:assert/strict";
import { activeMention, applyMention, mentionChoices, ROUTER_AGENT } from "../client/mentions";

test("finds the handle being typed at the cursor", () => {
  assert.deepEqual(activeMention("@"), { start: 0, end: 1, query: "" });
  assert.deepEqual(activeMention("hi @Ro"), { start: 3, end: 6, query: "ro" });
  assert.deepEqual(activeMention("(@ada"), { start: 1, end: 5, query: "ada" });
  assert.equal(activeMention("mail a@router.com"), null);
  assert.equal(activeMention("@ada done"), null);
  assert.equal(activeMention("no at sign"), null);
  assert.equal(activeMention("@toolonghandlename123"), null);
  // Cursor in the middle of a word: no suggestions.
  assert.equal(activeMention("@router", 3), null);
  // Cursor right after a handle that is followed by more text.
  assert.deepEqual(activeMention("@ro and more", 3), { start: 0, end: 3, query: "ro" });
  // Cursor after the handle and a space: done typing it.
  assert.equal(activeMention("@ro and more", 4), null);
});

test("puts the chosen handle in, with one space after it", () => {
  const typed = "what did we decide @ro";
  assert.deepEqual(applyMention(typed, activeMention(typed)!, "router"), { text: "what did we decide @router ", cursor: 27 });
});

test("puts the chosen handle in mid-text without doubling the space", () => {
  const text = "@ro what next";
  const m = { start: 0, end: 3, query: "ro" };
  assert.deepEqual(applyMention(text, m, "router"), { text: "@router what next", cursor: 8 });
});

test("offers Router first in a group, then handles that start with the text", () => {
  const found = [{ handle: "brorson" }, { handle: "rosa" }, { handle: "ada" }, { handle: "router" }];
  assert.deepEqual(mentionChoices("ro", found, { agent: ROUTER_AGENT, me: "ada" }).map(p => p.handle), ["router", "rosa", "brorson"]);
  assert.deepEqual(mentionChoices("ro", found, { me: "ada" }).map(p => p.handle), ["rosa", "router", "brorson"]);
  assert.deepEqual(mentionChoices("", [], { agent: ROUTER_AGENT }).map(p => p.handle), ["router"]);
  assert.deepEqual(mentionChoices("x", [], { agent: ROUTER_AGENT }), []);
});

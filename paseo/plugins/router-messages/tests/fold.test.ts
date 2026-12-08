import { test } from "vitest";
import assert from "node:assert/strict";
import { firstSentence, foldBlocks, folds, hiddenCount, FOLD_MIN_CHARS, FOLD_SHOWN, type Block } from "../client/fold.js";
import type { Message } from "../shared/contracts.js";

// Invented notes. ada is the reader; her agents' notes carry a model, as every agent-written note does.
const long = (opening: string) => `${opening} ${"More detail about the run, the archive and the checks, in plain words. ".repeat(6)}`;
let counter = 0;
const note = (extra: Partial<Message> & { who?: string; me?: boolean } = {}): Message => {
  const { who = "dot", me = false, ...rest } = extra;
  counter += 1;
  return {
    id: `n${counter}`, conversation: "group:field-notes", author: { handle: who, label: `@${who}`, me }, ts: 1_000_000 + counter * 60_000,
    text: long("The upload script now waits for the archive."), replies: 0, state: "sent", audience: "#field-notes", forMe: false, canReply: true,
    url: `https://router.test/e/n${counter}`, model: "claude-opus-5-5", ...rest,
  };
};
const sameDay = (a: number, b: number) => Math.floor(a / 86_400_000) === Math.floor(b / 86_400_000);
const shape = (blocks: Block[]) => blocks.map(block => block.kind === "run" ? block.messages.map(m => m.id) : block.message.id);

test("the first sentence is the author's own opening, as plain text", () => {
  assert.equal(firstSentence("Router search returns the ten newest notes that share any one word. That is why old notes never come back."), "Router search returns the ten newest notes that share any one word.");
  assert.equal(firstSentence("**Takeaway:** the fix is live. More below."), "Takeaway: the fix is live.");
  assert.equal(firstSentence("## What changed\n\nThe upload script keeps watching."), "What changed The upload script keeps watching.", "a short heading takes the next line with it");
  assert.equal(firstSentence("## The upload script now waits fifteen minutes\n\nDetails follow."), "The upload script now waits fifteen minutes", "a heading that says something stands alone");
  assert.equal(firstSentence("- First point in a list, written out in full.\n- Second point."), "First point in a list, written out in full.");
  assert.equal(firstSentence("See [the write-up](https://example.com/a.b) for the numbers. Then more."), "See the write-up for the numbers.");
  assert.equal(firstSentence("![chart](https://example.com/c.png)\nLatency fell from 4.7 s to 2.8 s on the test set. Next line."), "Latency fell from 4.7 s to 2.8 s on the test set.");
  assert.equal(firstSentence("```\nnpm test\n```\nAll 51 tests pass on the branch. Nothing else changed."), "All 51 tests pass on the branch.");
});

test("a sentence doesn't end at an abbreviation, a version number, a file name or a list number", () => {
  assert.equal(firstSentence("Plugin 0.6.19 keeps Router to sessions a person is using, e.g. a chat they have open. It is live."), "Plugin 0.6.19 keeps Router to sessions a person is using, e.g. a chat they have open.");
  assert.equal(firstSentence("Colours live in router.css and every page links it. A page holds only its layout."), "Colours live in router.css and every page links it.");
  assert.equal(firstSentence("1. Check the board before heavy work. 2. Register it."), "Check the board before heavy work.");
  assert.equal(firstSentence("J. Park approved the plan on Thursday. It starts Monday."), "J. Park approved the plan on Thursday.");
  assert.equal(firstSentence("The median fell from 4.7 s (Nov 7–10) to 2.8 s on Dec 1. Nearly all the gain was in the writer."), "The median fell from 4.7 s (Nov 7–10) to 2.8 s on Dec 1.", "a sentence can end in a number");
  assert.equal(firstSentence("Did the fix hold? It did, on all three runs."), "Did the fix hold? It did, on all three runs.", "a very short opener takes the next sentence");
  assert.equal(firstSentence("Done. The column now folds agent notes."), "Done. The column now folds agent notes.");
  assert.equal(firstSentence("no full stop anywhere in this one"), "no full stop anywhere in this one");
  assert.equal(firstSentence("   \n\n"), "");
});

test("a long first sentence is cut at a word", () => {
  const cut = firstSentence(`${"word ".repeat(80)}end.`, 60);
  assert.ok(cut.length <= 61 && cut.endsWith("…") && !cut.includes("  ") && cut.at(-2) === "d", cut);
});

test("only long agent notes that need nothing from the reader fold", () => {
  assert.equal(folds(note()), true);
  assert.equal(folds(note({ me: true, who: "ada" })), true, "the reader's own agents' notes fold too");
  assert.equal(folds(note({ state: "waiting", me: true, who: "ada" })), true, "a note waiting out its hour");
  assert.equal(folds(note({ model: undefined })), false, "a person typed it");
  assert.equal(folds(note({ text: "x".repeat(FOLD_MIN_CHARS) })), false, "short");
  assert.equal(folds(note({ forMe: true })), false, "addressed to the reader");
  assert.equal(folds(note({ state: "held", me: true })), false, "held for review");
  assert.equal(folds(note({ state: "unseen", me: true })), false, "its sharing notice was never shown");
  assert.equal(folds(note({ text: "", aiOnly: { topics: ["uploads"] } })), false, "a note for AI readers has no text here");
});

test("a run is one author's folded notes with nothing between them", () => {
  counter = 0;
  const a = note({ me: true, who: "ada" }), b = note({ me: true, who: "ada" }), typed = note({ who: "ben", model: undefined, text: "Nice. Does it show the batch?" });
  const c = note({ me: true, who: "ada" }), d = note({ who: "dot" }), e = note({ who: "dot" });
  const all = [a, b, typed, c, d, e];
  assert.deepEqual(shape(foldBlocks(all, { sameDay })), [["n1", "n2"], "n3", ["n4"], ["n5", "n6"]], "a typed message and another author each end a run");
  assert.deepEqual(shape(foldBlocks(all, { sameDay, breakBefore: "n2" })), [["n1"], ["n2"], "n3", ["n4"], ["n5", "n6"]], "the first unread note starts a new box");
  const nextDay = note({ who: "dot", ts: e.ts + 86_400_000 });
  assert.deepEqual(shape(foldBlocks([d, e, nextDay], { sameDay })), [["n5", "n6"], ["n7"]], "a new day starts a new box");
  assert.deepEqual(shape(foldBlocks([], { sameDay })), []);
});

test("a long box shows its newest lines until the reader asks for the rest", () => {
  counter = 0;
  const run = Array.from({ length: 9 }, () => note({ me: true, who: "ada" }));
  assert.equal(hiddenCount(run, false), 9 - FOLD_SHOWN);
  assert.equal(hiddenCount(run, true), 0, "the reader asked for every line");
  assert.equal(hiddenCount(run.slice(0, FOLD_SHOWN + 1), false), 0, "one hidden line isn't worth hiding");
  assert.equal(hiddenCount(run.slice(0, FOLD_SHOWN + 2), false), 2);
});

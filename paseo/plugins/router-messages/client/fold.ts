import type { Message } from "../shared/contracts.js";

/**
 * How a group's conversation folds on screen, so people can find what other people said.
 *
 * Agents write long notes for readers who search later; people type short messages. In a busy group the
 * long notes bury the short ones. Here a run of one author's agent notes becomes a box that lists each
 * note's first sentence, and a press opens that note in full. Messages people typed are never folded.
 *
 * This is only how the column draws them. No note is changed, shortened or summarised on the Router, so
 * agents and search read exactly what they read before.
 */

/** Agent notes this short are shown whole: folding them would save nothing. */
export const FOLD_MIN_CHARS = 320;
/** A box shows this many first sentences, the newest ones; older ones sit behind "N earlier notes". */
export const FOLD_SHOWN = 5;

const ABBREVIATIONS = new Set(["e.g", "i.e", "vs", "etc", "approx", "no", "mr", "mrs", "ms", "dr", "st", "fig", "inc", "ca", "cf"]);

/** A line of note text as plain words: no Markdown marks, pictures, quote or list signs. */
function plainLine(line: string): string {
  return line
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^\s*(?:#{1,6}\s+|>\s?|[-*+]\s+|\d{1,3}[.)]\s+)+/, "")
    .replace(/\*\*|__|`/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** Where the first sentence of `text` ends (index after its closing mark), or -1 when it has no end. */
function sentenceEnd(text: string, from: number): number {
  const mark = /[.!?]+["'”’)\]]*(?=\s|$)/g;
  mark.lastIndex = from;
  for (let match = mark.exec(text); match; match = mark.exec(text)) {
    const end = match.index + match[0].length;
    if (match[0].startsWith(".")) {
      const word = text.slice(0, match.index).split(/\s/).at(-1)!.replace(/^[("'“‘[]+/, "").toLowerCase();
      // "e.g.", "vs." or an initial such as "J.": the sentence goes on.
      if (ABBREVIATIONS.has(word) || /^[a-z]$/.test(word)) continue;
    }
    const next = text.slice(end).trimStart()[0];
    // A sentence is followed by the end, or by something that starts a new one.
    if (next === undefined || /[A-Z0-9"'“‘([@#]/.test(next)) return end;
  }
  return -1;
}

/**
 * The first sentence of a note, as plain text, for a one-line listing. The author's own words: a heading
 * is used as written, and nothing is reworded. Cut at a word with "…" when it is longer than `max`.
 */
export function firstSentence(text: string, max = 180): string {
  const lines = text.replace(/```[\s\S]*?(?:```|$)/g, "\n").split("\n").map(plainLine).filter(Boolean);
  if (!lines.length) return "";
  let line = lines[0]!;
  // "Takeaway:" on its own line, or a very short opener, reads better with what follows.
  if ((line.endsWith(":") || line.length < 16) && lines[1]) line = `${line} ${lines[1]}`;
  let end = sentenceEnd(line, 0);
  // "Done." or "Fixed." alone says too little: take the next sentence with it.
  if (end > 0 && end < 24) { const more = sentenceEnd(line, end); end = more > 0 ? more : line.length; }
  let sentence = end > 0 ? line.slice(0, end) : line;
  if (sentence.length > max) {
    const cut = sentence.slice(0, max);
    sentence = `${cut.slice(0, Math.max(cut.lastIndexOf(" "), max - 40)).replace(/[\s,;:.–—-]+$/, "")}…`;
  }
  return sentence;
}

/**
 * Whether the column folds this note to its first sentence: an agent wrote it, at length, it is not
 * addressed to the reader, and it needs nothing from them. Notes that are held, or waiting for their
 * sharing notice, stay whole: their author has to see them as they are.
 */
export function folds(message: Message): boolean {
  return !!message.model && !message.forMe && (message.state === "sent" || message.state === "waiting")
    && message.text.trim().length > FOLD_MIN_CHARS;
}

export type Block =
  | { kind: "message"; message: Message }
  /** Folded agent notes by one author, in order, with nothing between them. */
  | { kind: "run"; messages: Message[] };

const sameAuthor = (a: Message, b: Message) => a.author.me === b.author.me && (a.author.handle ?? a.author.label) === (b.author.handle ?? b.author.label);

/**
 * A conversation as what is drawn: whole messages, and runs of folded agent notes. A run ends at
 * another author, a message that isn't folded, a new day, or the first unread note (`breakBefore`, so
 * the "New" line can sit above it). A note the reader opens stays in its run and is drawn whole there.
 */
export function foldBlocks(messages: Message[], options: { breakBefore?: string; sameDay(a: number, b: number): boolean }): Block[] {
  const blocks: Block[] = [];
  for (const message of messages) {
    if (!folds(message)) { blocks.push({ kind: "message", message }); continue; }
    const last = blocks.at(-1);
    const previous = last?.kind === "run" ? last.messages.at(-1)! : undefined;
    if (last?.kind === "run" && previous && sameAuthor(previous, message) && options.sameDay(previous.ts, message.ts) && message.id !== options.breakBefore) last.messages.push(message);
    else blocks.push({ kind: "run", messages: [message] });
  }
  return blocks;
}

/**
 * How many of a run's oldest lines sit behind "N earlier notes". The newest `FOLD_SHOWN` always show.
 * One hidden line would cost as much room as the line it hides, so a run one longer shows whole.
 */
export function hiddenCount(messages: Message[], listed: boolean): number {
  return listed || messages.length <= FOLD_SHOWN + 1 ? 0 : messages.length - FOLD_SHOWN;
}

// @-typeahead for the message box: find the handle being typed, offer people, and put the chosen one in.
// Pure functions; the people search is the same one the To field uses (store.findPeople).

export interface Mention { start: number; end: number; query: string }
export interface Person { handle: string; name?: string }

/** Handles are lowercase letters, digits, dashes and underscores (at most 15 characters). */
const TYPING = /(^|[\s([{"'`])@([a-z0-9_-]{0,15})$/i;

/** The @handle being typed just before the cursor, or null when the cursor is not in one. */
export function activeMention(text: string, cursor: number = text.length): Mention | null {
  const before = text.slice(0, cursor);
  const match = TYPING.exec(before);
  if (!match) return null;
  // Only while the cursor sits at the end of the word, not in the middle of one.
  if (/^[a-z0-9_-]/i.test(text.slice(cursor))) return null;
  const query = match[2];
  return { start: cursor - query.length - 1, end: cursor, query: query.toLowerCase() };
}

/** Puts "@handle " in place of what was typed, and says where the cursor goes. */
export function applyMention(text: string, mention: Mention, handle: string): { text: string; cursor: number } {
  const after = text.slice(mention.end);
  const insert = `@${handle}${after.startsWith(" ") ? "" : " "}`;
  return { text: text.slice(0, mention.start) + insert + after, cursor: mention.start + insert.length + (after.startsWith(" ") ? 1 : 0) };
}

/**
 * The people to offer, best first. In a group conversation the group's agent (Router's own `@router`)
 * comes first when it matches what was typed, so asking it is two keystrokes away. Excludes the writer.
 */
export function mentionChoices(query: string, found: Person[], options: { me?: string; agent?: Person; limit?: number } = {}): Person[] {
  const q = query.toLowerCase();
  const limit = options.limit ?? 6;
  const seen = new Set<string>(options.me ? [options.me.toLowerCase()] : []);
  const out: Person[] = [];
  const add = (p: Person) => { const h = p.handle.toLowerCase(); if (!seen.has(h)) { seen.add(h); out.push(p); } };
  if (options.agent && (options.agent.handle.startsWith(q) || (options.agent.name || "").toLowerCase().startsWith(q))) add(options.agent);
  const starts = found.filter(p => p.handle.toLowerCase().startsWith(q));
  const rest = found.filter(p => !p.handle.toLowerCase().startsWith(q));
  for (const p of [...starts, ...rest]) add(p);
  return out.slice(0, limit);
}

export const ROUTER_AGENT: Person = { handle: "router", name: "Router's agent: answers here from what this group can read" };

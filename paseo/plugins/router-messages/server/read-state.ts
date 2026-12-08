import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after } from "./model.js";

/**
 * How far the person has read each conversation, in one small file on the host (not on the Router):
 * the newest message read, per conversation. A cursor only moves forward.
 *
 * `since` is when this file was first made. Messages older than that count as read, so the first day
 * doesn't open with every old note unread.
 *
 * Each save writes a temp file and renames it over the old one, one save at a time. A damaged file is
 * set aside, not overwritten.
 */
export type Cursor = { ts: number; id: string };
export const readStatePath = () => process.env.ROUTER_MESSAGES_STATE
  || path.join(process.env.PASEO_HOME || path.join(os.homedir(), ".paseo"), "router-messages", "read.json");

const errno = (error: unknown) => (error as NodeJS.ErrnoException)?.code ?? "";
const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

export class ReadState {
  private cursors: Map<string, Cursor> | null = null;
  private first = 0;
  private saving: Promise<void> = Promise.resolve();
  constructor(readonly file = readStatePath(), private readonly now: () => number = Date.now) {}

  private load() {
    if (this.cursors) return this.cursors;
    const cursors = new Map<string, Cursor>();
    let since = 0;
    try {
      const value = JSON.parse(fs.readFileSync(this.file, "utf8")) as { since?: unknown; read?: Record<string, unknown> } | null;
      if (typeof value?.since === "number") since = value.since;
      for (const [key, cursor] of Object.entries(value?.read ?? {})) {
        const c = cursor as Partial<Cursor> | null;
        if (c && typeof c.ts === "number" && typeof c.id === "string") cursors.set(key, { ts: c.ts, id: c.id });
      }
    } catch (error) {
      if (errno(error) !== "ENOENT") try { fs.renameSync(this.file, `${this.file}.damaged-${Date.now()}`); } catch { /* replaced by the next save */ }
    }
    this.first = since || this.now();
    if (!since) void this.save().catch(() => {});
    return this.cursors = cursors;
  }

  /** Messages at or before this point count as read in every conversation. */
  since() { this.load(); return this.first; }
  get(key: string): Cursor | undefined { return this.load().get(key); }

  /** Moves a conversation's cursor forward. Returns false if it was already there or past it. */
  async mark(key: string, cursor: Cursor): Promise<boolean> {
    const cursors = this.load(), current = cursors.get(key);
    if (current && !after(cursor, current)) return false;
    cursors.set(key, cursor);
    try { await this.save(); } catch (error) {
      // Undo only this mark: a newer one made meanwhile stays.
      if (cursors.get(key) === cursor) { if (current) cursors.set(key, current); else cursors.delete(key); }
      throw error;
    }
    return true;
  }

  private save() {
    const run = async () => {
      await fs.promises.mkdir(path.dirname(this.file), { recursive: true });
      const temp = `${this.file}.${process.pid}.${randomUUID()}.tmp`;
      await fs.promises.writeFile(temp, JSON.stringify({ version: 1, since: this.first, read: Object.fromEntries(this.load()) }), "utf8");
      for (let attempt = 0; ; attempt++) {
        try { await fs.promises.rename(temp, this.file); return; } catch (error) {
          // Windows refuses a rename while another process has the file open; retry briefly.
          if (attempt >= 4 || !["EPERM", "EBUSY", "EACCES"].includes(errno(error))) { await fs.promises.rm(temp, { force: true }); throw error; }
          await delay(40 * (attempt + 1));
        }
      }
    };
    const next = this.saving.then(run, run);
    this.saving = next.catch(() => {});
    return next;
  }
}

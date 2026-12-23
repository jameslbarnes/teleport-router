import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Lightweight local badge-milestone memory on the host (not on the Router):
 * remembers which milestone badges the person has already seen and when each
 * badge was first unlocked on this machine.
 *
 * Badge eligibility itself is always computed deterministically from visible
 * Router notes and quests. This file only tracks seen/unseen state so newly
 * earned badges highlight subtly in the top-right corner without spamming on
 * first launch.
 */
export const activityStatePath = () => process.env.ROUTER_MESSAGES_ACTIVITY
  || path.join(process.env.PASEO_HOME || path.join(os.homedir(), ".paseo"), "router-messages", "activity.json");

const errno = (error: unknown) => (error as NodeJS.ErrnoException)?.code ?? "";
const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

interface StoredActivity {
  version: 1;
  seeded: boolean;
  seenBadges: string[];
  earnedAt: Record<string, number>;
}

export class ActivityState {
  private loaded = false;
  private seeded = false;
  private seen = new Set<string>();
  private earned: Record<string, number> = {};
  private saving: Promise<void> = Promise.resolve();

  constructor(readonly file = activityStatePath(), private readonly now: () => number = Date.now) {}

  private load() {
    if (this.loaded) return;
    this.loaded = true;
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, "utf8")) as Partial<StoredActivity> | null;
      if (raw && typeof raw === "object") {
        this.seeded = raw.seeded === true;
        if (Array.isArray(raw.seenBadges)) {
          for (const id of raw.seenBadges) {
            if (typeof id === "string" && id.length > 0 && id.length <= 64) this.seen.add(id);
          }
        }
        if (raw.earnedAt && typeof raw.earnedAt === "object" && !Array.isArray(raw.earnedAt)) {
          for (const [id, ts] of Object.entries(raw.earnedAt)) {
            if (id.length > 0 && id.length <= 64 && typeof ts === "number" && Number.isFinite(ts)) {
              this.earned[id] = ts;
            }
          }
        }
      }
    } catch (error) {
      if (errno(error) !== "ENOENT") {
        try { fs.renameSync(this.file, `${this.file}.damaged-${Date.now()}`); } catch { /* replaced by next save */ }
      }
    }
  }

  seenBadges(): ReadonlySet<string> {
    this.load();
    return this.seen;
  }

  earnedAtMap(): Readonly<Record<string, number>> {
    this.load();
    return this.earned;
  }

  /**
   * Records newly earned badges. On the very first seeded pass (when no state
   * file existed yet), already-earned badges are marked seen so existing users
   * aren't blasted with a stack of "new" indicators on first launch. Any badge
   * unlocked afterward stays unseen until the person opens Activity/Badges.
   */
  recordEarned(earnedIds: readonly string[], allowSeed: boolean): boolean {
    this.load();
    if (!allowSeed) return false;
    const at = this.now();
    let changed = false;
    if (!this.seeded) {
      this.seeded = true;
      for (const id of earnedIds) {
        if (this.earned[id] === undefined) this.earned[id] = at;
        this.seen.add(id);
      }
      changed = true;
    } else {
      for (const id of earnedIds) {
        if (this.earned[id] === undefined) {
          this.earned[id] = at;
          changed = true;
        }
      }
    }
    if (changed) void this.save().catch(() => {});
    return changed;
  }

  async markSeen(badgeIds: readonly string[]): Promise<boolean> {
    this.load();
    let changed = false;
    for (const id of badgeIds) {
      if (id && id.length <= 64 && !this.seen.has(id)) {
        this.seen.add(id);
        changed = true;
      }
    }
    if (!changed) return false;
    await this.save();
    return true;
  }

  private save() {
    const payload: StoredActivity = {
      version: 1,
      seeded: this.seeded,
      seenBadges: [...this.seen].sort(),
      earnedAt: { ...this.earned },
    };
    const run = async () => {
      await fs.promises.mkdir(path.dirname(this.file), { recursive: true });
      const temp = `${this.file}.${process.pid}.${randomUUID()}.tmp`;
      await fs.promises.writeFile(temp, JSON.stringify(payload), "utf8");
      for (let attempt = 0; ; attempt++) {
        try {
          await fs.promises.rename(temp, this.file);
          return;
        } catch (error) {
          if (attempt >= 4 || !["EPERM", "EBUSY", "EACCES"].includes(errno(error))) {
            await fs.promises.rm(temp, { force: true });
            throw error;
          }
          await delay(40 * (attempt + 1));
        }
      }
    };
    const next = this.saving.then(run, run);
    this.saving = next.catch(() => {});
    return next;
  }
}

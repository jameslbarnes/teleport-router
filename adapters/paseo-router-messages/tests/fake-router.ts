/**
 * An in-memory Router with the routes this plugin calls, for tests. It follows the real server's rules
 * that matter here: notes wait until their sharing notice is recorded and then for `delayMs`; publish
 * needs the notice; only authors delete; keys go in the Authorization header except for the two routes
 * that read them from the body.
 */
type Note = {
  id: string; pseudonym: string; handle?: string; content: string; timestamp: number; to?: string[]; inReplyTo?: string;
  aiOnly?: boolean; topicHints?: string[]; model?: string; publishAt?: number; moderationHeld?: boolean; visibility?: "private";
  sharingNotice?: { id: string; sha256: string; review_url: string; delay_ms: number; evidence?: { kind: string; recorded_at: number; conversation_ref_sha256: string } };
  readLikes?: { count: number; readers: string[]; totalReads: number };
  benchmark?: Record<string, unknown>;
};
type User = { key: string; handle: string; pseudonym: string; displayName?: string };
type Group = { id: string; name: string; joinRule: "open" | "invite"; subscribers: { handle: string }[] };

export class FakeRouter {
  users: User[] = [];
  groups: Group[] = [];
  notes: Note[] = [];
  pending = new Set<string>();
  /** When null, GET /api/quests answers 404 (quests off on this server). */
  questsResponse: { groups: unknown[]; capabilities?: { questWrites: boolean; soloQuests: boolean; questTraceRequests: boolean; questShares?: boolean } } | null = null;
  questShares: Array<{
    id: string; groupId: string; questName: string; createdBy: string; createdAt: number; updatedAt: number; capturedAt: number;
    intro?: string; noteScope: "own-notes" | "all-group-notes"; omittedOtherMemberNotes: number; shareUrl: string; markdownUrl: string; revoked?: boolean;
  }> = [];
  calls: { method: string; path: string; auth: boolean; keyInUrl: boolean; limit?: string }[] = [];
  /** While true, every request fails as if the Router were restarting. */
  down = false;
  delayMs = 3_600_000;
  now = () => Date.now();
  private next = 1;

  user(handle: string, key: string, displayName?: string) { this.users.push({ key, handle, pseudonym: `Pseudo ${handle}`, displayName }); return this; }
  group(id: string, members: string[], joinRule: "open" | "invite" = "invite") { this.groups.push({ id, name: id.replace(/-/g, " "), joinRule, subscribers: members.map(handle => ({ handle })) }); return this; }
  note(handle: string, content: string, extra: Partial<Note> = {}) {
    const user = this.users.find(item => item.handle === handle)!;
    const note: Note = { id: extra.id ?? `n${this.next++}`, pseudonym: user.pseudonym, handle, content, timestamp: extra.timestamp ?? this.now(), ...extra };
    this.notes.push(note);
    return note;
  }

  private byKey(key: string | null | undefined) { return this.users.find(user => user.key === key); }
  /** Lets a test lose the Router's answer to the next create: the note is saved, the caller hears nothing. */
  loseNextCreateAnswer = false;
  private canView(note: Note, viewer?: User) {
    if (viewer && note.handle === viewer.handle) return true;
    if (this.pending.has(note.id)) return false;
    const to = note.to ?? [];
    if (!to.length) return note.visibility !== "private";
    if (!viewer) return to.every(item => item.startsWith("#") && this.groups.find(group => group.id === item.slice(1))?.joinRule === "open");
    return to.some(item => item === `@${viewer.handle}` || (item.startsWith("#") && (this.groups.find(group => group.id === item.slice(1))?.joinRule === "open" || !!this.groups.find(group => group.id === item.slice(1))?.subscribers.some(s => s.handle === viewer.handle))));
  }
  private json(status: number, body: unknown) { return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }); }

  fetch = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    const method = (init.method ?? "GET").toUpperCase();
    const headers = new Headers(init.headers);
    const bearer = headers.get("authorization")?.replace(/^Bearer /i, "") ?? null;
    if (this.down) throw new TypeError("fetch failed");
    this.calls.push({ method, path: url.pathname, auth: !!bearer, keyInUrl: url.searchParams.has("key") || url.searchParams.has("secret_key"), ...(url.searchParams.get("limit") ? { limit: url.searchParams.get("limit")! } : {}) });
    const viewer = this.byKey(bearer);
    const body = init.body ? JSON.parse(String(init.body)) : {};
    const path = url.pathname;
    const visible = () => this.notes.filter(note => this.canView(note, viewer)).sort((a, b) => b.timestamp - a.timestamp);

    if (method === "POST" && path === "/api/identity/lookup") {
      const user = this.byKey(body.secret_key);
      return user ? this.json(200, { pseudonym: user.pseudonym, handle: user.handle, displayName: user.displayName ?? null, hasAccount: true }) : this.json(400, { error: "Invalid identity key" });
    }
    if (method === "GET" && path === "/api/channels") {
      const joined = (group: Group) => !!viewer && group.subscribers.some(s => s.handle === viewer.handle);
      return this.json(200, { subscribed: this.groups.filter(joined), discoverable: this.groups.filter(group => !joined(group) && group.joinRule === "open") });
    }
    const groupEntries = path.match(/^\/api\/channels\/([^/]+)\/entries$/);
    if (method === "GET" && groupEntries) {
      const group = this.groups.find(item => item.id === groupEntries[1]);
      if (!group) return this.json(404, { error: "Channel not found" });
      if (group.joinRule === "invite" && !group.subscribers.some(s => s.handle === viewer?.handle)) return this.json(403, { error: "Not a member" });
      return this.json(200, { entries: this.notes.filter(note => note.to?.includes(`#${group.id}`) && (!this.pending.has(note.id) || note.handle === viewer?.handle)) });
    }
    if (method === "GET" && path === "/api/inbox") {
      if (!viewer) return this.json(401, { error: "Valid key required to view inbox" });
      const received = this.notes.filter(note => !this.pending.has(note.id) && note.to?.includes(`@${viewer.handle}`) && note.handle !== viewer.handle);
      const pending = this.notes.filter(note => this.pending.has(note.id) && note.handle === viewer.handle);
      return this.json(200, { received, pending, entries: received });
    }
    if (method === "GET" && path === "/api/entries") {
      const limit = Number(url.searchParams.get("limit") ?? 50);
      const cursor = url.searchParams.get("cursor");
      let list = visible();
      if (cursor) { const { t, id } = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")); list = list.filter(note => note.timestamp < t || (note.timestamp === t && note.id < id)); }
      const page = list.slice(0, limit);
      return this.json(200, { entries: page, nextCursor: list.length > limit ? "more" : null });
    }
    if (method === "GET" && path === "/api/users/search") {
      const q = (url.searchParams.get("q") ?? "").toLowerCase();
      return this.json(200, { users: this.users.filter(user => user.handle.includes(q)).map(user => ({ handle: user.handle, displayName: user.displayName })) });
    }
    const profile = path.match(/^\/api\/users\/([^/]+)$/);
    if (method === "GET" && profile) {
      const user = this.users.find(item => item.handle === profile[1]);
      return user ? this.json(200, { handle: user.handle, displayName: user.displayName ?? null }) : this.json(404, { error: "User not found" });
    }
    const one = path.match(/^\/api\/entry\/([^/]+)$/);
    if (method === "GET" && one) {
      const note = this.notes.find(item => item.id === one[1]);
      if (!note || !this.canView(note, viewer)) return this.json(404, { error: "Entry not found" });
      const pending = this.pending.has(note.id);
      const state = !pending ? "published" : note.moderationHeld ? "held" : note.sharingNotice && !note.sharingNotice.evidence ? "awaiting_notice" : "pending";
      return this.json(200, { ...note, ...(viewer && note.handle === viewer.handle ? { sharingReceipt: { entry_id: note.id, state } } : {}) });
    }
    const replies = path.match(/^\/api\/entry\/([^/]+)\/replies$/);
    if (method === "GET" && replies) return this.json(200, { replies: visible().filter(note => note.inReplyTo === replies[1]) });
    const mine = path.match(/^\/api\/entries\/([a-z][a-z0-9_]*)$/);
    if (method === "GET" && mine) return this.json(200, { entries: this.notes.filter(note => note.handle === mine[1] && this.canView(note, viewer)) });
    if (method === "GET" && path === "/api/quests") {
      if (!this.questsResponse) return this.json(404, { error: "Quests are switched off on this server." });
      if (!viewer) return this.json(401, { error: "Sign in with your Router key to see quests." });
      return this.json(200, { viewer: viewer.handle, ...(this.questsResponse.capabilities ? { capabilities: this.questsResponse.capabilities } : {}), groups: this.questsResponse.groups });
    }
    const listShares = path.match(/^\/api\/channels\/([^/]+)\/quests\/([^/]+)\/shares$/);
    if (method === "GET" && listShares) {
      if (!viewer) return this.json(401, { error: "Sign in required." });
      const [, gid, qname] = listShares;
      return this.json(200, { shares: this.questShares.filter(s => !s.revoked && s.groupId === gid && s.questName === qname) });
    }
    const sharePost = path.match(/^\/api\/channels\/([^/]+)\/quests\/([^/]+)\/share$/);
    if (method === "POST" && sharePost) {
      if (!viewer) return this.json(401, { error: "Sign in required." });
      const [, gid, qname] = sharePost;
      const now = this.now();
      const existing = body.share_id ? this.questShares.find(s => s.id === body.share_id && !s.revoked) : undefined;
      const id = existing ? existing.id : `share${String(this.next++).padStart(6, "0")}`;
      const summary = {
        id, groupId: gid, questName: qname, createdBy: existing?.createdBy ?? viewer.handle,
        createdAt: existing?.createdAt ?? now, updatedAt: now, capturedAt: now,
        ...(body.intro ? { intro: String(body.intro) } : {}),
        noteScope: body.include_other_members ? "all-group-notes" as const : "own-notes" as const,
        omittedOtherMemberNotes: body.include_other_members ? 0 : 1,
        shareUrl: `https://router.test/q/${id}`,
        markdownUrl: `https://router.test/q/${id}.md`,
      };
      this.questShares = [summary, ...this.questShares.filter(s => s.id !== id)];
      const invite = body.include_invite ? {
        token: `inv-${id}`,
        expiresAt: now + (body.invite_expires_in_hours ?? 336) * 3600_000,
        maxUses: body.invite_max_uses ?? 1,
        combinedUrl: `https://router.test/q/${id}#invite=inv-${id}`,
        desktopUrl: `router://invite/inv-${id}?quest=${qname}`,
        inviteUrl: `https://router.test/join?channelinvite=inv-${id}&quest=${qname}`,
        agentUrl: `https://router.test/agent-invite/inv-${id}?quest=${qname}`,
        agentMessage: `Fetch https://router.test/agent-invite/inv-${id}?quest=${qname}`,
        message: `You're invited to ${qname}`,
      } : undefined;
      return this.json(existing ? 200 : 201, { share: summary, ...(invite ? { invite } : {}) });
    }
    const shareDel = path.match(/^\/api\/channels\/([^/]+)\/quests\/([^/]+)\/shares\/([^/]+)$/);
    if (method === "DELETE" && shareDel) {
      if (!viewer) return this.json(401, { error: "Sign in required." });
      const target = this.questShares.find(s => s.id === shareDel[3] && !s.revoked);
      if (!target) return this.json(404, { error: "Not found" });
      target.revoked = true;
      return this.json(200, { revoked: true, id: target.id });
    }
    if (method === "POST" && path === "/api/entries") {
      const user = this.byKey(body.secret_key);
      if (!user) return this.json(400, { error: "Invalid identity key" });
      for (const dest of body.to ?? []) if (dest.startsWith("#") && !this.groups.find(group => group.id === dest.slice(1))?.subscribers.some(s => s.handle === user.handle)) return this.json(403, { error: "You must be a current group member to post there. Nothing was posted." });
      if (body.inReplyTo && !this.notes.some(note => note.id === body.inReplyTo)) return this.json(404, { error: "Parent entry not found" });
      if (body.benchmark?.kind === "quest") {
        const slug = String(body.benchmark.quest ?? "");
        const qGroups = (this.questsResponse?.groups ?? []) as Array<{ quests?: Array<{ name?: string }> }>;
        const exists = qGroups.some(g => (g.quests ?? []).some(q => q.name === slug))
          || this.notes.some(n => n.benchmark?.kind === "quest" && n.benchmark?.quest === slug);
        const priorArt = typeof body.benchmark.prior_art === "string" ? body.benchmark.prior_art.trim() : "";
        if (!exists && priorArt.length < 10) {
          return this.json(400, { error: "Starting a quest requires a prior-art check: summarize what you checked in benchmark.prior_art (at least 10 characters)." });
        }
      }
      const id = `s${this.next++}`;
      const note = this.note(user.handle, body.content, { id, to: body.to, ...(body.inReplyTo ? { inReplyTo: body.inReplyTo } : {}),
        ...(body.benchmark ? { benchmark: body.benchmark } : {}),
        sharingNotice: { id: `notice-${id}`, sha256: "a".repeat(64), review_url: `https://router.test/e/${id}#manage`, delay_ms: this.delayMs } });
      this.pending.add(id);
      if (this.loseNextCreateAnswer) { this.loseNextCreateAnswer = false; throw new TypeError("fetch failed"); }
      const preview = body.benchmark?.kind === "mark" ? `Quest "${body.benchmark.quest}": a ${String(body.benchmark.mark).replace("-", " ")}, shown on the quest once it publishes.`
        : body.benchmark?.kind === "quest" ? `Quest: a new quest "${body.benchmark.quest}".` : undefined;
      return this.json(201, {
        entry: note, pseudonym: user.pseudonym,
        receipt: { entry_id: id, state: "awaiting_notice", notice_id: note.sharingNotice!.id, notice_sha256: note.sharingNotice!.sha256, publish_at: null, notification_evidence: null },
        ...(preview ? { benchmarkPreview: preview } : {}),
      });
    }
    const notice = path.match(/^\/api\/entries\/([^/]+)\/notice$/);
    if (method === "POST" && notice) {
      const note = this.notes.find(item => item.id === notice[1]);
      if (!viewer) return this.json(401, { error: "Sign in to record this notice." });
      if (!note || note.handle !== viewer.handle) return this.json(404, { error: "Entry not found." });
      if (body.notice_id !== note.sharingNotice?.id || body.notice_sha256 !== note.sharingNotice?.sha256 || body.evidence_kind !== "client_reported" || !body.conversation_ref) return this.json(409, { error: "The notice does not match this post." });
      note.sharingNotice!.evidence ??= { kind: body.evidence_kind, recorded_at: this.now(), conversation_ref_sha256: "x" };
      note.publishAt = note.sharingNotice!.evidence.recorded_at + this.delayMs;
      return this.json(200, { receipt: { entry_id: note.id, state: "pending", publish_at: note.publishAt } });
    }
    const publish = path.match(/^\/api\/entries\/([^/]+)\/publish$/);
    if (method === "POST" && publish) {
      const note = this.notes.find(item => item.id === publish[1]);
      if (!viewer) return this.json(401, { error: "Valid key required" });
      if (!note) return this.json(404, { error: "Entry not found" });
      if (note.handle !== viewer.handle) return this.json(403, { error: "You can only publish your own entries" });
      if (!this.pending.has(note.id)) return this.json(400, { error: "Entry is not pending" });
      if (note.sharingNotice && !note.sharingNotice.evidence) return this.json(409, { error: "The sharing notice must be delivered and recorded before this post can publish." });
      this.pending.delete(note.id);
      delete note.publishAt;
      return this.json(200, { success: true, entry: note });
    }
    const del = path.match(/^\/api\/entries\/([^/]+)$/);
    if (method === "DELETE" && del) {
      const note = this.notes.find(item => item.id === del[1]);
      if (!viewer) return this.json(401, { error: "Valid key required" });
      if (!note) return this.json(404, { error: "Entry not found" });
      if (note.handle !== viewer.handle) return this.json(403, { error: "You can only delete your own entries" });
      this.notes = this.notes.filter(item => item.id !== note.id);
      this.pending.delete(note.id);
      return this.json(200, { success: true });
    }
    return this.json(404, { error: `No fake route for ${method} ${path}` });
  };
}

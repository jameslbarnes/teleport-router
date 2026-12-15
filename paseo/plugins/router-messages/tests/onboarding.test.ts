import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import { applyRouterAgentConfiguration } from "../server/agent-bridge.js";
import {
  buildEncryptedRecoveryPayload,
  loadActiveRouterKey,
  loadPrivacySettings,
  resolveEffectivePrivacyLevel,
  routerPrivacyFile,
  savePrivacySettings,
  saveStoredProfile,
} from "../server/credentials.js";
import { extractInviteToken, RouterOnboardingService } from "../server/onboarding.js";
import { RouterMessages } from "../server/service.js";
import { ReadState } from "../server/read-state.js";
import * as messageContracts from "../shared/contracts.js";
import * as onboardingContracts from "../shared/onboarding-contracts.js";

const VALID_KEY = "abcdefghijklmnopqrstuvwxyzABCDEF0123456789";

let tempHome: string;
const origSkipDpapi = process.env.ROUTER_SKIP_DPAPI;
const origRouterHome = process.env.ROUTER_HOME;
const origRouterKeyFile = process.env.ROUTER_KEY_FILE;

beforeEach(async () => {
  tempHome = await mkdtemp(path.join(os.tmpdir(), "router-onboard-test-"));
  process.env.ROUTER_SKIP_DPAPI = "1";
  delete process.env.ROUTER_HOME;
  delete process.env.ROUTER_KEY_FILE;
});

afterEach(async () => {
  if (origSkipDpapi === undefined) delete process.env.ROUTER_SKIP_DPAPI;
  else process.env.ROUTER_SKIP_DPAPI = origSkipDpapi;
  if (origRouterHome === undefined) delete process.env.ROUTER_HOME;
  else process.env.ROUTER_HOME = origRouterHome;
  if (origRouterKeyFile === undefined) delete process.env.ROUTER_KEY_FILE;
  else process.env.ROUTER_KEY_FILE = origRouterKeyFile;
  await rm(tempHome, { recursive: true, force: true });
});

describe("credentials and local privacy", () => {
  it("stores and reloads Router keys without leaking them in public profiles", async () => {
    const pub = await saveStoredProfile(
      { routerKey: VALID_KEY, handle: "researcher", displayName: "Dr. Rivera" },
      tempHome,
    );
    expect(pub.hasKey).toBe(true);
    expect(pub.handle).toBe("researcher");
    expect(JSON.stringify(pub)).not.toContain(VALID_KEY);
    expect(await loadActiveRouterKey(tempHome)).toBe(VALID_KEY);
  });

  it("enforces attended-only and most-specific folder rules and fails closed on corrupt JSON", async () => {
    const saved = await savePrivacySettings(
      {
        default: "attended",
        folders: {
          "~/clinical": "off",
          "~/clinical/public-notes": "read",
        },
        never_send: ["PatientZero"],
      },
      tempHome,
    );
    expect(resolveEffectivePrivacyLevel({ cwd: path.join(tempHome, "lab"), background: false, settings: saved, home: tempHome })).toBe("on");
    expect(resolveEffectivePrivacyLevel({ cwd: path.join(tempHome, "lab"), background: true, settings: saved, home: tempHome })).toBe("off");
    expect(resolveEffectivePrivacyLevel({ cwd: path.join(tempHome, "clinical", "charts"), background: false, settings: saved, home: tempHome })).toBe("off");
    expect(resolveEffectivePrivacyLevel({ cwd: path.join(tempHome, "clinical", "public-notes"), background: false, settings: saved, home: tempHome })).toBe("read");

    await writeFile(routerPrivacyFile(tempHome), "{not valid json", "utf8");
    expect(loadPrivacySettings(tempHome).default).toBe("off");
  });

  it("builds encrypted recovery payloads that never expose plaintext keys", () => {
    expect(() =>
      buildEncryptedRecoveryPayload({
        password: "short",
        handle: "alice",
        baseUrl: "https://router.teleport.computer",
        routerKey: VALID_KEY,
      }),
    ).toThrow(/12 characters/);

    const payload = buildEncryptedRecoveryPayload({
      password: "a-very-strong-recovery-passphrase",
      handle: "alice",
      baseUrl: "https://router.teleport.computer",
      routerKey: VALID_KEY,
    });
    expect(payload).not.toContain(VALID_KEY);
    const parsed = JSON.parse(payload);
    expect(parsed.format).toBe("teleport-router-recovery-v1");
    expect(parsed.cipher.name).toBe("AES-256-GCM");
  });
});

describe("automatic Router agent bridge", () => {
  it("injects Router MCP + prompt for attended chats and skips background or excluded folders", async () => {
    await saveStoredProfile({ routerKey: VALID_KEY, handle: "alice" }, tempHome);
    await savePrivacySettings(
      {
        default: "attended",
        folders: { "~/private-clinic": "off", "~/read-only": "read" },
        never_send: ["MRN-SECRET"],
        check_credentials: true,
      },
      tempHome,
    );

    const baseReq = (overrides: Partial<PluginSessionOpenRequest>): PluginSessionOpenRequest => ({
      agentId: "agt_1",
      provider: "claude",
      cwd: path.join(tempHome, "Documents", "Router Lab"),
      background: false,
      mcpServers: {},
      appendSystemPrompt: [],
      ...overrides,
    });

    const attended = await applyRouterAgentConfiguration(baseReq({}), { home: tempHome });
    expect(attended.mcpServers?.router).toMatchObject({
      type: "http",
      url: "https://router.teleport.computer/mcp/http",
      headers: { Authorization: `Bearer ${VALID_KEY}` },
    });
    expect(attended.appendSystemPrompt?.join(" ")).toContain("MRN-SECRET");
    expect(attended.appendSystemPrompt?.join(" ")).toContain("patient information");

    const background = await applyRouterAgentConfiguration(baseReq({ background: true }), { home: tempHome });
    expect(background.mcpServers?.router).toBeUndefined();

    const excluded = await applyRouterAgentConfiguration(
      baseReq({ cwd: path.join(tempHome, "private-clinic", "study1") }),
      { home: tempHome },
    );
    expect(excluded.mcpServers?.router).toBeUndefined();

    const readOnly = await applyRouterAgentConfiguration(
      baseReq({ cwd: path.join(tempHome, "read-only") }),
      { home: tempHome },
    );
    expect(readOnly.mcpServers?.router).toBeDefined();
    expect(readOnly.appendSystemPrompt?.join(" ")).toContain("READ-ONLY");
  });
});

describe("first-time onboarding service", () => {
  it("extracts invite tokens from desktop deep links, web links, and bare codes", () => {
    expect(extractInviteToken("router://invite/inv_abc12345")).toBe("inv_abc12345");
    expect(extractInviteToken("https://router.teleport.computer/join?channelinvite=inv_xyz98765")).toBe("inv_xyz98765");
    expect(extractInviteToken("https://router.teleport.computer/agent-invite/inv_agent99")).toBe("inv_agent99");
    expect(extractInviteToken("inv_bare1234")).toBe("inv_bare1234");
    expect(extractInviteToken("no")).toBeNull();
  });

  it("walks a new user from invite inspection to account, rules, workspace, backup, and teammate invite", async () => {
    let registeredHandle: string | null = null;
    let joined = false;
    let savedRules: Record<string, unknown> | null = null;
    let credentialsChangedCount = 0;

    const fakeFetch: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      const json = (data: unknown, status = 200) =>
        new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });

      if (url.pathname === "/api/group-onboarding") {
        return json({
          group: {
            id: "lab-notes",
            name: "Lab Notes",
            description: "Private research group",
            private: true,
            audience: "Members of #lab-notes only",
          },
          member: joined,
          group_only_rules: { mode: "review" },
        });
      }
      if (url.pathname === "/api/identity/lookup") {
        return json(registeredHandle ? { handle: registeredHandle } : {});
      }
      if (url.pathname === "/api/identity/register") {
        registeredHandle = body.handle;
        return json({ ok: true, handle: body.handle });
      }
      if (url.pathname === "/api/channels/lab-notes/join") {
        joined = true;
        return json({ ok: true });
      }
      if (url.pathname === "/api/tinycloud/status") {
        return json({ linked: false, available: false });
      }
      if (url.pathname === "/api/posting-rules" && init?.method === "POST") {
        savedRules = body.rules;
        return json({ ok: true, revision: 1 });
      }
      if (url.pathname === "/api/posting-rules") {
        return json({ revision: savedRules ? 1 : 0, rules: savedRules });
      }
      if (url.pathname === "/api/channels/lab-notes/invite") {
        return json({
          token: "team_invite_777",
          invite_url: "https://router.teleport.computer/join?channelinvite=team_invite_777",
        });
      }
      return json({ error: "not found" }, 404);
    };

    let claudeInstalled = false;
    let claudeLoggedIn = false;

    const svc = new RouterOnboardingService({
      fetch: fakeFetch,
      home: tempHome,
      platform: "darwin",
      baseUrl: "https://router.teleport.computer",
      onCredentialsChanged: () => {
        credentialsChangedCount++;
      },
      probeProviders: async () => [
        {
          id: "claude",
          name: "Claude",
          status: claudeLoggedIn ? "ready" : claudeInstalled ? "needs_login" : "not_installed",
          account: claudeLoggedIn ? "dr.rivera@example.edu" : undefined,
          canAutoInstall: true,
          canBrowserLogin: true,
        },
      ],
      runClaudeInstall: async () => {
        claudeInstalled = true;
        return { ok: true, output: "installed" };
      },
      runClaudeLogin: async () => {
        claudeLoggedIn = true;
        return { ok: true, output: "logged in" };
      },
    });

    const preview = await svc.inspectInvite({ invite: "router://invite/inv_lab_001" });
    expect(preview.ok).toBe(true);
    if (preview.ok) expect(preview.preview.groupId).toBe("lab-notes");

    const created = await svc.createAccountAndJoin({
      handle: "drivera",
      displayName: "Dr. Rivera",
      invite: "inv_lab_001",
      setupStorage: true,
    });
    expect(created.ok).toBe(true);
    expect(credentialsChangedCount).toBe(1);
    if (created.ok) expect(created.joinedGroup?.id).toBe("lab-notes");

    const inst = await svc.installProvider({ provider: "claude" });
    expect(inst.ok).toBe(true);
    const login = await svc.loginProvider({ provider: "claude" });
    expect(login.ok).toBe(true);
    if (login.ok) expect(login.provider.status).toBe("ready");

    const rules = await svc.savePostingRules({ preset: "ask-group", groupId: "lab-notes" });
    expect(rules.ok).toBe(true);
    if (rules.ok) {
      expect(rules.postingRules.mode).toBe("review");
      expect(rules.postingRules.destinations).toEqual(["#lab-notes"]);
    }

    const ws = await svc.setupStarterWorkspace({
      folderName: "Router Lab",
      template: "research-lab",
      groupName: "Lab Notes",
    });
    expect(ws.ok).toBe(true);
    if (ws.ok) {
      const claudeMd = await readFile(path.join(ws.workspacePath, "CLAUDE.md"), "utf8");
      expect(claudeMd).toContain("PMID or DOI");
      expect(claudeMd).toContain("No patient data (PHI)");
    }

    const backup = await svc.exportRecovery({ password: "super-strong-backup-pass" });
    expect(backup.ok).toBe(true);
    if (backup.ok) {
      const text = await readFile(backup.savedPath, "utf8");
      expect(text).toContain("teleport-router-recovery-v1");
    }

    const inv = await svc.createGroupInvite({ groupId: "lab-notes", expiresInHours: 168, maxUses: 10 });
    expect(inv.ok).toBe(true);
    if (inv.ok) expect(inv.appLink).toBe("router://invite/team_invite_777");

    await svc.completeOnboarding();
    const st = await svc.status();
    expect(st.ok).toBe(true);
    if (st.ok) expect(st.onboardingCompleted).toBe(true);
  });
});

describe("desktop notifications for Needs you", () => {
  it("notifies only for newly arriving unread notes addressed to the user", async () => {
    const sent: { title: string; body: string; key: string }[] = [];
    let feedNotes = [
      { id: "old-1", handle: "bob", to: ["@alice"], content: "Earlier note", timestamp: Date.now() - 10_000 },
    ];
    let nowMs = Date.now();

    const fakeFetch: typeof fetch = async (input) => {
      const url = new URL(String(input));
      const json = (data: unknown) =>
        new Response(JSON.stringify(data), { status: 200, headers: { "content-type": "application/json" } });
      if (url.pathname === "/api/identity/lookup") return json({ handle: "alice", pseudonym: "pseudo-alice" });
      if (url.pathname === "/api/channels") return json({ subscribed: [], discoverable: [] });
      if (url.pathname === "/api/entries") return json({ entries: feedNotes, hasMore: false });
      if (url.pathname === "/api/inbox") return json({ pending: [], received: [] });
      return json({});
    };

    const readFilePath = path.join(tempHome, "read.json");
    const service = new RouterMessages({
      fetch: fakeFetch,
      loadKey: async () => VALID_KEY,
      baseUrl: "https://router.teleport.computer",
      readState: new ReadState(readFilePath, () => nowMs - 20_000),
      now: () => nowMs,
      hotMs: 1,
      warmMs: 100_000,
      coolMs: 100_000,
      pauseMs: 0,
      notify: async (n) => {
        sent.push(n);
      },
    });

    try {
      await service.sync({ pace: "open", limit: 50, home: true });
      // Historical note from initial load should NOT trigger a desktop notification.
      expect(sent).toHaveLength(0);

      // Now a fresh note arrives for @alice.
      nowMs += 5000;
      feedNotes = [
        ...feedNotes,
        { id: "new-2", handle: "bob", to: ["@alice"], content: "Quick question about the draft!", timestamp: nowMs },
      ];
      await service.sync({ pace: "open", limit: 50, home: true });
      // Wait a tick for background hot refresh triggered by sync().
      await new Promise((r) => setTimeout(r, 80));
      expect(sent.some((n) => n.key === "router-needs-new-2" && n.body.includes("Quick question"))).toBe(true);
    } finally {
      service.close();
    }
  });
});

describe("plugin RPC contract names", () => {
  const PASEO_RPC_NAME = /^[a-z][a-z0-9._-]*$/;

  it("uses valid Paseo RPC names and matches every method called by onboarding-api.ts", async () => {
    const definedNames = new Set<string>();
    for (const mod of [messageContracts, onboardingContracts]) {
      for (const value of Object.values(mod)) {
        if (value && typeof value === "object" && "name" in value && "input" in value && "output" in value) {
          const name = String((value as { name: unknown }).name);
          expect(name).toMatch(PASEO_RPC_NAME);
          definedNames.add(name);
        }
      }
    }
    expect(definedNames.size).toBeGreaterThanOrEqual(20);

    const apiPath = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "../../../packages/app/src/router/onboarding-api.ts",
    );
    const apiSource = await readFile(apiPath, "utf8");
    const invoked = [...apiSource.matchAll(/"(router-messages\.[^"]+)"/g)].map((m) => m[1]);
    expect(invoked.length).toBeGreaterThanOrEqual(10);
    for (const method of invoked) {
      expect(definedNames.has(method), `onboarding-api.ts calls undefined RPC ${method}`).toBe(true);
    }
  });
});

describe("savePostingRules server schema compliance", () => {
  it("sends valid mode, audience, destinations array, and all 5 required text fields without a group", async () => {
    const savedBodies: Record<string, unknown>[] = [];
    const fakeFetch: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      const json = (data: unknown) =>
        new Response(JSON.stringify(data), { status: 200, headers: { "content-type": "application/json" } });
      if (url.pathname === "/api/posting-rules" && (!init?.method || init.method === "GET")) {
        return json({ revision: savedBodies.length, rules: savedBodies.at(-1) ?? null });
      }
      if (url.pathname === "/api/posting-rules" && init?.method === "POST") {
        const body = JSON.parse(String(init.body ?? "{}")) as { rules: Record<string, unknown> };
        savedBodies.push(body.rules);
        return json({ ok: true, revision: savedBodies.length });
      }
      return json({});
    };

    await saveStoredProfile({ routerKey: VALID_KEY, handle: "solo", baseUrl: "https://router.teleport.computer" }, tempHome);
    const svc = new RouterOnboardingService({ home: tempHome, fetch: fakeFetch });

    for (const preset of ["ask-group", "manual"] as const) {
      const res = await svc.savePostingRules({ preset });
      expect(res.ok).toBe(true);
      const sent = savedBodies.at(-1)!;
      expect(["public", "ask", "selected"]).toContain(sent.audience);
      expect(sent.audience).toBe("ask");
      expect(sent.destinations).toEqual([]);
      for (const field of ["purpose", "share", "avoid", "style", "instructions"]) {
        expect(typeof sent[field]).toBe("string");
      }
    }
  });
});

describe("OpenAlex researcher lookup and ARIA research harness scaffold", () => {
  it("supports author typeahead, direct ORCID, direct DOI, and paper-title fallback", async () => {
    const requestedUrls: string[] = [];
    const fakeFetch: typeof fetch = async (input) => {
      const url = String(input);
      requestedUrls.push(url);
      const json = (data: unknown) =>
        new Response(JSON.stringify(data), { status: 200, headers: { "content-type": "application/json" } });

      if (url.includes("/autocomplete/authors")) {
        return json({
          results: [
            {
              id: "https://openalex.org/A5012345678",
              display_name: "Andrew Miller",
              hint: "University of Illinois Urbana-Champaign, US",
              works_count: 142,
              cited_by_count: 9800,
              external_id: "https://orcid.org/0000-0001-2345-6789",
            },
          ],
        });
      }
      if (url.includes("/authors/https%3A%2F%2Forcid.org%2F0000-0002-1825-0097")) {
        return json({
          id: "https://openalex.org/A5099999999",
          display_name: "Josiah Carberry",
          orcid: "https://orcid.org/0000-0002-1825-0097",
          works_count: 12,
          cited_by_count: 42,
          last_known_institutions: [{ display_name: "Brown University", country_code: "US" }],
        });
      }
      if (url.includes("/works/https%3A%2F%2Fdoi.org%2F10.1145%2F2976749.2978399")) {
        return json({
          title: "The Honey Badger of BFT Protocols",
          publication_year: 2016,
          authorships: [
            {
              author: {
                id: "https://openalex.org/A5012345678",
                display_name: "Andrew Miller",
                orcid: "https://orcid.org/0000-0001-2345-6789",
              },
              institutions: [{ display_name: "University of Illinois Urbana-Champaign" }],
            },
          ],
        });
      }
      if (url.includes("/works?search=")) {
        return json({
          results: [
            {
              title: "HoneyBadgerBFT",
              publication_year: 2016,
              authorships: [
                {
                  author: { id: "https://openalex.org/A5012345678", display_name: "Andrew Miller" },
                  institutions: [{ display_name: "UIUC" }],
                },
              ],
            },
          ],
        });
      }
      return json({ error: "unexpected" }, 404);
    };

    const svc = new RouterOnboardingService({ home: tempHome, fetch: fakeFetch });

    const byName = await svc.searchResearchers({ query: "Andrew Miller", mode: "author" });
    expect(byName.ok).toBe(true);
    if (byName.ok) {
      expect(byName.candidates).toHaveLength(1);
      expect(byName.candidates[0]).toMatchObject({
        openalexId: "https://openalex.org/A5012345678",
        displayName: "Andrew Miller",
        affiliation: "University of Illinois Urbana-Champaign, US",
        orcid: "https://orcid.org/0000-0001-2345-6789",
        worksCount: 142,
      });
    }

    const byOrcid = await svc.searchResearchers({ query: "0000-0002-1825-0097", mode: "author" });
    expect(byOrcid.ok).toBe(true);
    if (byOrcid.ok) {
      expect(byOrcid.candidates[0]).toMatchObject({
        openalexId: "https://openalex.org/A5099999999",
        displayName: "Josiah Carberry",
        affiliation: "Brown University, US",
      });
    }

    const byDoi = await svc.searchResearchers({ query: "10.1145/2976749.2978399", mode: "author" });
    expect(byDoi.ok).toBe(true);
    if (byDoi.ok) {
      expect(byDoi.candidates[0]).toMatchObject({
        openalexId: "https://openalex.org/A5012345678",
        displayName: "Andrew Miller",
      });
      expect(byDoi.candidates[0]?.hint).toContain("Honey Badger");
    }

    const byWork = await svc.searchResearchers({ query: "HoneyBadgerBFT", mode: "work" });
    expect(byWork.ok).toBe(true);
    if (byWork.ok) {
      expect(byWork.candidates[0]?.displayName).toBe("Andrew Miller");
    }
    expect(requestedUrls.length).toBe(4);
  });

  it("persists researcher profile and scaffolds ARIA-style research harness without overwriting edits", async () => {
    const svc = new RouterOnboardingService({
      home: tempHome,
      fetch: async () => new Response("{}", { status: 200 }),
      probeProviders: async () => [],
    });

    const saved = await svc.saveResearcherProfile({
      researcher: {
        openalexId: "https://openalex.org/A5012345678",
        displayName: "Andrew Miller",
        affiliation: "University of Illinois Urbana-Champaign, US",
        orcid: "https://orcid.org/0000-0001-2345-6789",
        worksCount: 142,
      },
    });
    expect(saved.ok).toBe(true);

    const st = await svc.status();
    expect(st.ok).toBe(true);
    if (st.ok) {
      expect(st.researcher?.openalexId).toBe("https://openalex.org/A5012345678");
    }

    const ws = await svc.setupStarterWorkspace({
      folderName: "Router Lab",
      template: "research-lab",
      groupName: "Benchmarking Lab",
    });
    expect(ws.ok).toBe(true);
    if (ws.ok) {
      expect(ws.createdFiles).toEqual(
        expect.arrayContaining([
          "AGENTS.md",
          "CLAUDE.md",
          "README.md",
          "anchors/brief.md",
          "data/COVERAGE.md",
          "data/identities.json",
          "roster.json",
          "map/connections.md",
          "cohort/README.md",
          "scans/README.md",
          "private/.gitignore",
        ]),
      );

      const agentsMd = await readFile(path.join(ws.workspacePath, "AGENTS.md"), "utf8");
      const claudeMd = await readFile(path.join(ws.workspacePath, "CLAUDE.md"), "utf8");
      expect(agentsMd).toBe(claudeMd);
      expect(agentsMd).toContain("Andrew Miller");
      expect(agentsMd).toContain("https://openalex.org/A5012345678");
      expect(agentsMd).toContain("## Exclusions & out-of-scope topics");
      expect(agentsMd).toContain("`scans/`");

      const brief = await readFile(path.join(ws.workspacePath, "anchors", "brief.md"), "utf8");
      expect(brief).toContain("Andrew Miller");
      expect(brief).toContain("https://openalex.org/A5012345678");
      expect(brief).toContain("Benchmarking Lab");
      expect(brief).toContain("## Exclusions & out-of-scope topics");

      const scansReadme = await readFile(path.join(ws.workspacePath, "scans", "README.md"), "utf8");
      expect(scansReadme).toContain("YYYY-MM-DD-<model>.md");
      expect(scansReadme).toContain("never error-hunting");

      const identities = JSON.parse(await readFile(path.join(ws.workspacePath, "data", "identities.json"), "utf8"));
      expect(identities.owner.openalex_id).toBe("https://openalex.org/A5012345678");
      expect(identities.owner.verified).toBe(true);

      const coverage = await readFile(path.join(ws.workspacePath, "data", "COVERAGE.md"), "utf8");
      expect(coverage).toContain("Gaps and limits");
      expect(coverage).toContain("`scans/`");

      const connections = await readFile(path.join(ws.workspacePath, "map", "connections.md"), "utf8");
      expect(connections).toContain("**Hypothesis:**");

      // Re-running setupStarterWorkspace must not overwrite user edits.
      await writeFile(path.join(ws.workspacePath, "anchors", "brief.md"), "# Custom Brief\n", "utf8");
      const ws2 = await svc.setupStarterWorkspace({
        folderName: "Router Lab",
        template: "research-lab",
        groupName: "Benchmarking Lab",
      });
      expect(ws2.ok).toBe(true);
      if (ws2.ok) {
        expect(ws2.createdFiles).toEqual([]);
        const kept = await readFile(path.join(ws2.workspacePath, "anchors", "brief.md"), "utf8");
        expect(kept).toBe("# Custom Brief\n");
      }
    }

    const cleared = await svc.saveResearcherProfile({ researcher: null });
    expect(cleared.ok).toBe(true);
    const stAfter = await svc.status();
    expect(stAfter.ok).toBe(true);
    if (stAfter.ok) {
      expect(stAfter.researcher).toBeUndefined();
    }
  });

  it("supports Antigravity 1-click install and terminal-guided sign-in", async () => {
    let agyInstalled = false;
    let agyLoggedIn = false;

    const svc = new RouterOnboardingService({
      home: tempHome,
      platform: "darwin",
      fetch: async () => new Response("{}", { status: 200 }),
      probeProviders: async () => [
        {
          id: "antigravity",
          name: "Antigravity",
          status: agyLoggedIn ? "ready" : agyInstalled ? "needs_login" : "not_installed",
          version: agyInstalled ? "1.5.26" : undefined,
          canAutoInstall: true,
          canBrowserLogin: true,
        },
      ],
      runAntigravityInstall: async () => {
        agyInstalled = true;
        return { ok: true, output: "installed" };
      },
      runAntigravityLogin: async () => ({
        ok: true,
        output: "Opened Terminal running Antigravity. Complete sign-in in your browser, then click Re-check.",
      }),
    });

    const inst = await svc.installProvider({ provider: "antigravity" });
    expect(inst.ok).toBe(true);
    if (inst.ok) {
      expect(inst.provider.id).toBe("antigravity");
      expect(inst.provider.status).toBe("needs_login");
    }

    // Launching interactive terminal sign-in returns ok=true with instructions even before OAuth completes.
    const pendingLogin = await svc.loginProvider({ provider: "antigravity" });
    expect(pendingLogin.ok).toBe(true);
    if (pendingLogin.ok) {
      expect(pendingLogin.summary).toContain("Re-check");
    }

    // Once signed in, loginProvider reports ready.
    agyLoggedIn = true;
    const readyLogin = await svc.loginProvider({ provider: "antigravity" });
    expect(readyLogin.ok).toBe(true);
    if (readyLogin.ok) {
      expect(readyLogin.provider.status).toBe("ready");
    }
  });
});

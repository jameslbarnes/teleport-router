import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import type {
  InvitePreview,
  PostingRulesSummary,
  PrivacySettingsSnapshot,
  ProviderReadiness,
  completeOnboardingRpc,
  createAccountAndJoin,
  createGroupInviteRpc,
  exportRecoveryBackup,
  inspectInvite,
  installAgentProvider,
  loginAgentProvider,
  onboardingStatus,
  savePostingRulesRpc,
  savePrivacySettingsRpc,
  setupStarterWorkspace,
  signInExisting,
} from "../shared/onboarding-contracts.js";
import {
  DEFAULT_ROUTER_URL,
  HANDLE_PATTERN,
  KEY_PATTERN,
  buildEncryptedRecoveryPayload,
  loadActiveRouterKey,
  loadActiveStorageKey,
  loadPrivacySettings,
  normalizeBaseUrl,
  readStoredProfileSync,
  savePrivacySettings,
  saveStoredProfile,
  toPublicProfile,
  type LocalPrivacySettings,
} from "./credentials.js";

const REQUEST_TIMEOUT_MS = 30_000;
const INSTALL_TIMEOUT_MS = 180_000;
const LOGIN_TIMEOUT_MS = 180_000;

export interface OnboardingServiceOptions {
  fetch?: typeof fetch;
  home?: string;
  platform?: NodeJS.Platform;
  baseUrl?: string;
  onCredentialsChanged?: () => void;
  probeProviders?: () => Promise<ProviderReadiness[]>;
  runClaudeInstall?: () => Promise<{ ok: boolean; output: string }>;
  runClaudeLogin?: () => Promise<{ ok: boolean; output: string }>;
}

export function extractInviteToken(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  // router://invite/<token>
  const appMatch = /^router:\/\/invite\/([A-Za-z0-9_-]{6,100})(?:[/?#].*)?$/i.exec(trimmed);
  if (appMatch) return decodeURIComponent(appMatch[1]!);
  // https://.../join?channelinvite=<token> or /agent-invite/<token>
  const urlMatch = /(?:[?&]channelinvite=|\/agent-invite\/)([A-Za-z0-9_-]{6,100})/i.exec(trimmed);
  if (urlMatch) return decodeURIComponent(urlMatch[1]!);
  // Bare token
  if (/^[A-Za-z0-9_-]{6,100}$/.test(trimmed)) return trimmed;
  return null;
}

function toPrivacySnapshot(settings: LocalPrivacySettings): PrivacySettingsSnapshot {
  return {
    default: settings.default,
    folders: { ...settings.folders },
    neverSend: [...settings.never_send],
    checkCredentials: settings.check_credentials,
    sensitiveDataAcknowledged: Boolean(settings.sensitive_data_acknowledged),
  };
}

function resolveCommandForExec(
  command: string,
  args: string[],
  platform: NodeJS.Platform = process.platform,
): { file: string; args: string[] } {
  // Node.js 20.12+ / 22+ rejects spawning .cmd/.bat files directly without a shell (CVE-2024-27980 -> EINVAL).
  if (platform === "win32" && /\.(cmd|bat)$/i.test(command)) {
    return { file: process.env.ComSpec || "cmd.exe", args: ["/d", "/c", command, ...args] };
  }
  return { file: command, args };
}

function execCapture(
  command: string,
  args: string[],
  timeoutMs = 8_000,
): Promise<{ ok: boolean; stdout: string; stderr: string; code: number | null }> {
  return new Promise((resolve) => {
    const target = resolveCommandForExec(command, args);
    try {
      execFile(
        target.file,
        target.args,
        { timeout: timeoutMs, windowsHide: true, maxBuffer: 512 * 1024 },
        (error, stdout, stderr) => {
          const out = String(stdout ?? "").trim();
          const err = String(stderr ?? "").trim();
          const code = error && typeof (error as { code?: unknown }).code === "number"
            ? ((error as { code: number }).code)
            : error
              ? 1
              : 0;
          resolve({ ok: !error, stdout: out, stderr: err, code });
        },
      );
    } catch (error) {
      resolve({
        ok: false,
        stdout: "",
        stderr: error instanceof Error ? error.message : String(error),
        code: 1,
      });
    }
  });
}

function resolveBinaryCandidates(name: "claude" | "codex", home: string, platform: NodeJS.Platform): string[] {
  if (platform === "win32") {
    return [
      `${name}.exe`,
      `${name}.cmd`,
      path.join(home, ".local", "bin", `${name}.exe`),
      path.join(home, "AppData", "Local", "Programs", name, `${name}.exe`),
      path.join(home, "AppData", "Roaming", "npm", `${name}.cmd`),
    ];
  }
  return [
    name,
    path.join(home, ".local", "bin", name),
    path.join(home, ".claude", "local", name),
    `/opt/homebrew/bin/${name}`,
    `/usr/local/bin/${name}`,
  ];
}

async function findExecutable(
  name: "claude" | "codex",
  home: string,
  platform: NodeJS.Platform,
): Promise<{ binary: string; version?: string } | null> {
  for (const candidate of resolveBinaryCandidates(name, home, platform)) {
    if (candidate.includes(path.sep) && !fs.existsSync(candidate)) continue;
    const probe = await execCapture(candidate, ["--version"], 5_000);
    if (probe.ok) {
      const firstLine = (probe.stdout || probe.stderr).split(/\r?\n/)[0]?.trim();
      return { binary: candidate, version: firstLine || undefined };
    }
  }
  return null;
}

export async function defaultProbeProviders(
  home = os.homedir(),
  platform: NodeJS.Platform = process.platform,
): Promise<ProviderReadiness[]> {
  const results: ProviderReadiness[] = [];

  // Claude Code
  const claude = await findExecutable("claude", home, platform);
  if (!claude) {
    results.push({
      id: "claude",
      name: "Claude",
      status: "not_installed",
      detail: "Not installed yet. Router can install Claude for you in one click.",
      canAutoInstall: true,
      canBrowserLogin: true,
    });
  } else {
    const auth = await execCapture(claude.binary, ["auth", "status"], 6_000);
    const combined = `${auth.stdout}\n${auth.stderr}`.trim();
    const loggedIn =
      auth.ok &&
      !/not\s+logged\s+in|unauthenticated|no\s+credentials|logged\s+out/i.test(combined) &&
      (combined.length > 0 || auth.code === 0);
    const emailMatch = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i.exec(combined);
    results.push({
      id: "claude",
      name: "Claude",
      status: loggedIn ? "ready" : "needs_login",
      version: claude.version,
      account: emailMatch?.[0],
      detail: loggedIn
        ? emailMatch
          ? `Signed in as ${emailMatch[0]}`
          : "Claude is installed and signed in."
        : "Installed. Click Sign in to connect your Claude account in your browser.",
      canAutoInstall: true,
      canBrowserLogin: true,
    });
  }

  // Codex (secondary option)
  const codex = await findExecutable("codex", home, platform);
  if (!codex) {
    results.push({
      id: "codex",
      name: "OpenAI Codex",
      status: "not_installed",
      detail: "Optional alternative if you already use ChatGPT / Codex.",
      canAutoInstall: false,
      canBrowserLogin: false,
    });
  } else {
    const authFile = path.join(home, ".codex", "auth.json");
    const hasAuth = fs.existsSync(authFile) || Boolean(process.env.OPENAI_API_KEY);
    results.push({
      id: "codex",
      name: "OpenAI Codex",
      status: hasAuth ? "ready" : "needs_login",
      version: codex.version,
      detail: hasAuth ? "Codex is installed and ready." : "Installed; sign in with Codex to use it.",
      canAutoInstall: false,
      canBrowserLogin: false,
    });
  }

  return results;
}

async function defaultInstallClaude(platform: NodeJS.Platform): Promise<{ ok: boolean; output: string }> {
  return new Promise((resolve) => {
    // Fixed official Anthropic native installer commands; zero user-controlled arguments.
    const child =
      platform === "win32"
        ? spawn(
            "powershell.exe",
            [
              "-NoLogo",
              "-NoProfile",
              "-NonInteractive",
              "-ExecutionPolicy",
              "Bypass",
              "-Command",
              "irm https://claude.ai/install.ps1 | iex",
            ],
            { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] },
          )
        : spawn("/bin/bash", ["-lc", "curl -fsSL https://claude.ai/install.sh | bash"], {
            stdio: ["ignore", "pipe", "pipe"],
          });

    let output = "";
    const append = (chunk: Buffer | string) => {
      output = (output + chunk.toString()).slice(-4000);
    };
    child.stdout?.on("data", append);
    child.stderr?.on("data", append);
    const timer = setTimeout(() => {
      child.kill();
      resolve({ ok: false, output: "Installation timed out after 3 minutes." });
    }, INSTALL_TIMEOUT_MS);

    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ ok: false, output: err.message });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ ok: code === 0, output: output.trim() });
    });
  });
}

async function defaultLoginClaude(
  home: string,
  platform: NodeJS.Platform,
): Promise<{ ok: boolean; output: string }> {
  const claude = await findExecutable("claude", home, platform);
  if (!claude) return { ok: false, output: "Claude is not installed yet." };
  return new Promise((resolve) => {
    const target = resolveCommandForExec(claude.binary, ["auth", "login"], platform);
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(target.file, target.args, {
        windowsHide: false,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      resolve({ ok: false, output: err instanceof Error ? err.message : String(err) });
      return;
    }
    let output = "";
    const append = (chunk: Buffer | string) => {
      output = (output + chunk.toString()).slice(-2000);
    };
    child.stdout?.on("data", append);
    child.stderr?.on("data", append);
    const timer = setTimeout(() => {
      child.kill();
      resolve({ ok: false, output: "Sign-in timed out. You can click Sign in to try again." });
    }, LOGIN_TIMEOUT_MS);

    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ ok: false, output: err.message });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ ok: code === 0, output: output.trim() });
    });
  });
}

function starterClaudeMd(template: "research-lab" | "general", groupName?: string): string {
  const groupLine = groupName
    ? `You are connected to the private Router group **${groupName}**. Follow the person's saved Router posting rules before sharing anything there.`
    : "You are connected to Router. Follow the person's saved Router posting rules before sharing anything.";

  if (template === "research-lab") {
    return [
      "# Lab Assistant Instructions",
      "",
      "You are a research assistant helping with papers, literature reviews, grant planning, and meeting notes.",
      "",
      "## Core habits",
      "- Write plainly and concisely.",
      "- When you cite a paper, give its PMID or DOI and a link. Never invent a reference; say plainly when you are unsure.",
      "- Ask a short clarifying question when a request is ambiguous.",
      "- Before editing or creating files, explain briefly what you are going to do.",
      "",
      "## Privacy and compliance",
      "- **No patient data (PHI):** If the person pastes anything that looks like patient information (names, dates, medical record numbers, photos, clinical audio, or patient transcripts), stop immediately and remind them not to put patient data into an unapproved AI tool.",
      "- **Grants & peer review:** Help plan, critique, and tighten drafts—the person writes the science themselves. Never analyze confidential grant applications or manuscripts being peer-reviewed.",
      "",
      "## Sharing with your group",
      `- ${groupLine}`,
      "- Keep all notes for this group private to the group unless the person explicitly asks otherwise.",
      "",
    ].join("\n");
  }

  return [
    "# Router Workspace Instructions",
    "",
    "You are a helpful AI assistant working alongside the person in this folder.",
    "",
    "- Write plainly and concisely.",
    "- Verify facts and links before citing them; never guess or invent references.",
    "- Stop and warn before sending any private credentials, personal details, or confidential files outside this computer.",
    `- ${groupLine}`,
    "",
  ].join("\n");
}

function starterReadme(template: "research-lab" | "general", folderName: string): string {
  return [
    `# ${folderName}`,
    "",
    template === "research-lab"
      ? "Your personal workspace for papers, drafts, literature digests, and meeting notes. Keep patient or clinical data out of this folder."
      : "Your personal Router workspace for documents, drafts, and notes.",
    "",
    "You can drop PDFs, drafts, or notes right into this folder and ask your agent to read, summarize, critique, or share takeaways with your Router group.",
    "",
  ].join("\n");
}

export class RouterOnboardingService {
  private readonly fetcher: typeof fetch;
  private readonly home: string;
  private readonly platform: NodeJS.Platform;
  private readonly overrideBaseUrl?: string;
  private readonly onCredentialsChanged?: () => void;
  private readonly probeProvidersFn: () => Promise<ProviderReadiness[]>;
  private readonly installClaudeFn: () => Promise<{ ok: boolean; output: string }>;
  private readonly loginClaudeFn: () => Promise<{ ok: boolean; output: string }>;

  constructor(options: OnboardingServiceOptions = {}) {
    this.fetcher = options.fetch ?? fetch;
    this.home = options.home ?? os.homedir();
    this.platform = options.platform ?? process.platform;
    this.overrideBaseUrl = options.baseUrl ? normalizeBaseUrl(options.baseUrl) : undefined;
    this.onCredentialsChanged = options.onCredentialsChanged;
    this.probeProvidersFn = options.probeProviders ?? (() => defaultProbeProviders(this.home, this.platform));
    this.installClaudeFn = options.runClaudeInstall ?? (() => defaultInstallClaude(this.platform));
    this.loginClaudeFn = options.runClaudeLogin ?? (() => defaultLoginClaude(this.home, this.platform));
  }

  private baseUrl(): string {
    if (this.overrideBaseUrl) return this.overrideBaseUrl;
    return toPublicProfile(readStoredProfileSync(this.home), this.home).baseUrl || DEFAULT_ROUTER_URL;
  }

  private async api<T = Record<string, unknown>>(
    endpoint: string,
    opts: { key?: string; body?: unknown; method?: string; baseUrl?: string } = {},
  ): Promise<T> {
    const origin = opts.baseUrl ? normalizeBaseUrl(opts.baseUrl) : this.baseUrl();
    const url = new URL(endpoint, origin).toString();
    const headers: Record<string, string> = {};
    if (opts.key) headers.Authorization = `Bearer ${opts.key}`;
    if (opts.body !== undefined) headers["Content-Type"] = "application/json";
    const response = await this.fetcher(url, {
      method: opts.method ?? (opts.body === undefined ? "GET" : "POST"),
      headers,
      ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const data = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    if (!response.ok) {
      const serverMsg = typeof data.error === "string" ? data.error : `Router returned HTTP ${response.status}`;
      const err = new Error(serverMsg) as Error & { status?: number };
      err.status = response.status;
      throw err;
    }
    return data as T;
  }

  private async readPostingRulesSummary(key: string | null): Promise<PostingRulesSummary> {
    if (!key) return { saved: false };
    try {
      const data = await this.api<{
        revision?: number;
        rules?: {
          mode?: "automatic" | "review" | "manual";
          audience?: string;
          destinations?: string[];
          instructions?: string;
        } | null;
      }>("/api/posting-rules", { key });
      if (!data.rules) return { saved: false, revision: data.revision ?? 0 };
      return {
        saved: true,
        mode: data.rules.mode,
        audience: data.rules.audience,
        destinations: Array.isArray(data.rules.destinations) ? data.rules.destinations : undefined,
        instructions: typeof data.rules.instructions === "string" ? data.rules.instructions : undefined,
        revision: typeof data.revision === "number" ? data.revision : 0,
      };
    } catch {
      return { saved: false };
    }
  }

  async status(): Promise<RpcOutput<typeof onboardingStatus>> {
    try {
      const profile = toPublicProfile(readStoredProfileSync(this.home), this.home);
      const key = await loadActiveRouterKey(this.home);
      const privacy = toPrivacySnapshot(loadPrivacySettings(this.home));
      const [providers, postingRules] = await Promise.all([
        this.probeProvidersFn(),
        this.readPostingRulesSummary(key),
      ]);

      let handle = profile.handle;
      let displayName = profile.displayName;
      let storageLinked = profile.storageLinked;
      let storageSpace = profile.storageSpace;

      if (key && !handle) {
        try {
          const looked = await this.api<{ handle?: string; displayName?: string }>("/api/identity/lookup", {
            body: { secret_key: key },
          });
          if (looked.handle) {
            handle = looked.handle;
            displayName = looked.displayName ?? displayName;
          }
        } catch {
          // Offline is fine; return local state.
        }
      }

      if (key) {
        try {
          const st = await this.api<{ linked?: boolean; available?: boolean; space?: string }>(
            "/api/tinycloud/status",
            { body: { secret_key: key } },
          );
          if (st.linked && st.available) {
            storageLinked = true;
            storageSpace = st.space ?? storageSpace;
          }
        } catch {
          // Offline is fine.
        }
      }

      const normPlatform =
        this.platform === "darwin" || this.platform === "win32" ? this.platform : "linux";

      return {
        ok: true,
        hasKey: Boolean(key),
        handle,
        displayName,
        baseUrl: this.baseUrl(),
        storageLinked,
        storageSpace,
        onboardingCompleted: profile.onboardingCompleted || (Boolean(key) && Boolean(handle) && postingRules.saved),
        starterWorkspacePath: profile.starterWorkspacePath,
        starterTemplate: profile.starterTemplate,
        postingRules,
        privacy,
        providers,
        platform: normPlatform,
      };
    } catch (error) {
      return {
        ok: false,
        message: error instanceof Error ? error.message : "Could not check Router setup status.",
      };
    }
  }

  async inspectInvite(input: RpcInput<typeof inspectInvite>): Promise<RpcOutput<typeof inspectInvite>> {
    const token = extractInviteToken(input.invite);
    if (!token) {
      return { ok: false, message: "Paste an invitation link or code from your host." };
    }
    try {
      const key = await loadActiveRouterKey(this.home);
      const view = await this.api<{
        group?: { id?: string; name?: string; description?: string; private?: boolean; audience?: string };
        member?: boolean;
        group_only_rules?: unknown;
      }>(`/api/group-onboarding?channelinvite=${encodeURIComponent(token)}`, { key: key ?? undefined });
      if (!view.group?.id) {
        return { ok: false, message: "That invitation link looks expired or invalid." };
      }
      const preview: InvitePreview = {
        token,
        groupId: view.group.id,
        groupName: view.group.name || `#${view.group.id}`,
        description: view.group.description || undefined,
        private: Boolean(view.group.private),
        audience: view.group.audience || undefined,
        alreadyMember: Boolean(view.member),
        hasGroupOnlyRules: Boolean(view.group_only_rules),
      };
      return { ok: true, preview };
    } catch (error) {
      return {
        ok: false,
        message: error instanceof Error ? error.message : "Could not look up that invitation.",
      };
    }
  }

  async createAccountAndJoin(
    input: RpcInput<typeof createAccountAndJoin>,
  ): Promise<RpcOutput<typeof createAccountAndJoin>> {
    const handle = input.handle.trim().replace(/^@/, "").toLowerCase();
    if (!HANDLE_PATTERN.test(handle)) {
      return {
        ok: false,
        message: "Use 3–15 lowercase letters, numbers, or underscores, starting with a letter.",
      };
    }
    const displayName = input.displayName?.trim().slice(0, 60) || undefined;
    const inviteToken = input.invite ? extractInviteToken(input.invite) : null;
    if (input.invite?.trim() && !inviteToken) {
      return { ok: false, message: "That invitation link could not be read. Check the link and try again." };
    }

    try {
      // Check invite before creating an account so an expired link leaves no orphan account.
      let inviteGroup: { id: string; name: string; private: boolean } | undefined;
      if (inviteToken) {
        const check = await this.api<{ group?: { id?: string; name?: string; private?: boolean } }>(
          `/api/group-onboarding?channelinvite=${encodeURIComponent(inviteToken)}`,
        );
        if (!check.group?.id) {
          return { ok: false, message: "That invitation link is expired or invalid." };
        }
        inviteGroup = {
          id: check.group.id,
          name: check.group.name || `#${check.group.id}`,
          private: Boolean(check.group.private),
        };
      }

      // Generate key and save durably before registering so a crash never loses the account.
      let key = await loadActiveRouterKey(this.home);
      let needsRegister = true;
      if (key) {
        const existing = await this.api<{ handle?: string }>("/api/identity/lookup", {
          body: { secret_key: key },
        }).catch(() => ({} as { handle?: string }));
        if (existing.handle) {
          needsRegister = false;
        }
      }
      if (!key) {
        key = randomBytes(32).toString("base64url");
        await saveStoredProfile({ routerKey: key, handle, displayName, baseUrl: this.baseUrl() }, this.home);
      }

      if (needsRegister) {
        try {
          await this.api("/api/identity/register", {
            body: { secret_key: key, handle, ...(displayName ? { displayName } : {}) },
          });
        } catch (err) {
          const status = (err as { status?: number }).status;
          if (status === 409) {
            return { ok: false, message: `@${handle} is already taken. Try another handle.` };
          }
          throw err;
        }
      }

      await saveStoredProfile({ routerKey: key, handle, displayName, baseUrl: this.baseUrl() }, this.home);

      // Join group if an invitation was supplied.
      let joinedGroup: { id: string; name: string; private: boolean } | undefined;
      if (inviteToken && inviteGroup) {
        const pre = await this.api<{ member?: boolean }>(
          `/api/group-onboarding?channelinvite=${encodeURIComponent(inviteToken)}`,
          { key },
        );
        if (!pre.member) {
          await this.api(`/api/channels/${encodeURIComponent(inviteGroup.id)}/join`, {
            body: { secret_key: key, invite_token: inviteToken },
          });
        }
        joinedGroup = inviteGroup;
      }

      // Check whether encrypted storage is already linked (full local TinyCloud linking can run without blocking first launch).
      let storageState: "connected" | "pending" | "skipped" = input.setupStorage ? "pending" : "skipped";
      let storageNote: string | undefined;
      if (input.setupStorage) {
        try {
          const st = await this.api<{ linked?: boolean; available?: boolean; space?: string }>(
            "/api/tinycloud/status",
            { body: { secret_key: key } },
          );
          if (st.linked && st.available) {
            storageState = "connected";
            await saveStoredProfile({ storageLinked: true, storageSpace: st.space }, this.home);
          } else {
            storageState = "pending";
            storageNote =
              "Your account is ready! You can link encrypted personal storage anytime from Router Settings.";
          }
        } catch {
          storageState = "pending";
          storageNote = "Your account is ready; encrypted storage can be linked from Router Settings.";
        }
      }

      this.onCredentialsChanged?.();
      return { ok: true, handle, displayName, joinedGroup, storageState, storageNote };
    } catch (error) {
      return {
        ok: false,
        message: error instanceof Error ? error.message : "Could not create your Router account.",
      };
    }
  }

  async signInExisting(input: RpcInput<typeof signInExisting>): Promise<RpcOutput<typeof signInExisting>> {
    const key = input.routerKey.trim();
    if (!KEY_PATTERN.test(key)) {
      return { ok: false, message: "That does not look like a valid Router key." };
    }
    const baseUrl = input.baseUrl ? normalizeBaseUrl(input.baseUrl) : this.baseUrl();
    try {
      const identity = await this.api<{ handle?: string; displayName?: string }>("/api/identity/lookup", {
        body: { secret_key: key },
        baseUrl,
      });
      if (!identity.handle) {
        return { ok: false, message: "Router did not recognize that key." };
      }

      await saveStoredProfile(
        { routerKey: key, handle: identity.handle, displayName: identity.displayName, baseUrl },
        this.home,
      );

      let joinedGroup: { id: string; name: string; private: boolean } | undefined;
      const inviteToken = input.invite ? extractInviteToken(input.invite) : null;
      if (inviteToken) {
        const view = await this.api<{
          group?: { id?: string; name?: string; private?: boolean };
          member?: boolean;
        }>(`/api/group-onboarding?channelinvite=${encodeURIComponent(inviteToken)}`, { key, baseUrl });
        if (view.group?.id) {
          if (!view.member) {
            await this.api(`/api/channels/${encodeURIComponent(view.group.id)}/join`, {
              body: { secret_key: key, invite_token: inviteToken },
              baseUrl,
            });
          }
          joinedGroup = {
            id: view.group.id,
            name: view.group.name || `#${view.group.id}`,
            private: Boolean(view.group.private),
          };
        }
      }

      this.onCredentialsChanged?.();
      return { ok: true, handle: identity.handle, displayName: identity.displayName, joinedGroup };
    } catch (error) {
      return {
        ok: false,
        message: error instanceof Error ? error.message : "Could not sign in with that Router key.",
      };
    }
  }

  async savePostingRules(
    input: RpcInput<typeof savePostingRulesRpc>,
  ): Promise<RpcOutput<typeof savePostingRulesRpc>> {
    const key = await loadActiveRouterKey(this.home);
    if (!key) return { ok: false, message: "Create or sign in to a Router account first." };
    try {
      const current = await this.api<{ revision?: number }>("/api/posting-rules", { key });
      const groupDest = input.groupId ? `#${input.groupId.replace(/^#/, "")}` : undefined;
      let rules: Record<string, unknown>;

      const baseFields = {
        purpose: "",
        share: "",
        avoid: "Never include patient data (PHI), credentials, or confidential information.",
        style: "",
      };

      if (input.preset === "ask-group" && groupDest) {
        rules = {
          ...baseFields,
          mode: "review",
          audience: "selected",
          destinations: [groupDest],
          instructions:
            input.customInstructions?.trim() ||
            `Draft useful research findings, questions, and takeaways for ${groupDest}, and always ask me before posting. Never post publicly or include patient or confidential information.`,
        };
      } else if (input.preset === "auto-group" && groupDest) {
        rules = {
          ...baseFields,
          mode: "automatic",
          audience: "selected",
          destinations: [groupDest],
          instructions:
            input.customInstructions?.trim() ||
            `Share useful findings, literature takeaways, decisions, and open questions in ${groupDest} at natural pauses (roughly 100–200 words, never padded). Never post publicly without my explicit approval, and never include patient or confidential information.`,
        };
      } else if (input.preset === "manual") {
        rules = {
          ...baseFields,
          mode: "manual",
          audience: groupDest ? "selected" : "ask",
          destinations: groupDest ? [groupDest] : [],
          instructions:
            input.customInstructions?.trim() ||
            "Only write a Router note when I explicitly ask you to post one. Never include patient or confidential information.",
        };
      } else {
        rules = {
          ...baseFields,
          mode: "review",
          audience: groupDest ? "selected" : "ask",
          destinations: groupDest ? [groupDest] : [],
          instructions:
            input.customInstructions?.trim() ||
            "Ask me before posting any note. Never include patient or confidential information.",
        };
      }

      await this.api("/api/posting-rules", {
        key,
        body: { rules, confirmed: true, expected_revision: current.revision ?? 0 },
      });

      const summary = await this.readPostingRulesSummary(key);
      return { ok: true, postingRules: summary };
    } catch (error) {
      return {
        ok: false,
        message: error instanceof Error ? error.message : "Could not save your posting rules.",
      };
    }
  }

  async savePrivacy(
    input: RpcInput<typeof savePrivacySettingsRpc>,
  ): Promise<RpcOutput<typeof savePrivacySettingsRpc>> {
    try {
      const saved = await savePrivacySettings(
        {
          ...(input.default !== undefined ? { default: input.default } : {}),
          ...(input.folders !== undefined ? { folders: input.folders } : {}),
          ...(input.neverSend !== undefined ? { never_send: input.neverSend } : {}),
          ...(input.checkCredentials !== undefined ? { check_credentials: input.checkCredentials } : {}),
          ...(input.sensitiveDataAcknowledged !== undefined
            ? { sensitive_data_acknowledged: input.sensitiveDataAcknowledged }
            : {}),
        },
        this.home,
      );
      return { ok: true, privacy: toPrivacySnapshot(saved) };
    } catch (error) {
      return {
        ok: false,
        message: error instanceof Error ? error.message : "Could not save local privacy settings.",
      };
    }
  }

  async installProvider(
    input: RpcInput<typeof installAgentProvider>,
  ): Promise<RpcOutput<typeof installAgentProvider>> {
    if (input.provider !== "claude") {
      return { ok: false, message: "Automatic installation is currently supported for Claude." };
    }
    const result = await this.installClaudeFn();
    const providers = await this.probeProvidersFn();
    const claude = providers.find((p) => p.id === "claude");
    if (!result.ok && (!claude || claude.status === "not_installed")) {
      return {
        ok: false,
        message:
          result.output ||
          "Could not install Claude automatically. If your organization restricts installers, ask IT or install from claude.ai/download.",
      };
    }
    return {
      ok: true,
      provider: claude ?? {
        id: "claude",
        name: "Claude",
        status: "needs_login",
        canAutoInstall: true,
        canBrowserLogin: true,
      },
      summary:
        claude?.status === "ready"
          ? "Claude is installed and signed in."
          : "Claude is installed! Next, click Sign in to connect your account.",
    };
  }

  async loginProvider(
    input: RpcInput<typeof loginAgentProvider>,
  ): Promise<RpcOutput<typeof loginAgentProvider>> {
    if (input.provider !== "claude") {
      return { ok: false, message: "Browser sign-in is currently supported for Claude." };
    }
    const result = await this.loginClaudeFn();
    const providers = await this.probeProvidersFn();
    const claude = providers.find((p) => p.id === "claude");
    if (!claude || claude.status !== "ready") {
      return {
        ok: false,
        message:
          result.output ||
          "Claude sign-in did not finish. Complete sign-in in your browser and click Sign in again.",
      };
    }
    return {
      ok: true,
      provider: claude,
      summary: claude.account ? `Signed in to Claude as ${claude.account}.` : "Signed in to Claude!",
    };
  }

  async setupStarterWorkspace(
    input: RpcInput<typeof setupStarterWorkspace>,
  ): Promise<RpcOutput<typeof setupStarterWorkspace>> {
    try {
      const safeFolder = input.folderName.replace(/[<>:"/\\|?*]+/g, " ").trim() || "Router Lab";
      const docsDir = path.join(this.home, "Documents");
      const baseDir = fs.existsSync(docsDir) ? docsDir : this.home;
      const workspacePath = path.join(baseDir, safeFolder);
      await fs.promises.mkdir(workspacePath, { recursive: true });

      const createdFiles: string[] = [];
      const claudeMdPath = path.join(workspacePath, "CLAUDE.md");
      if (!fs.existsSync(claudeMdPath)) {
        await fs.promises.writeFile(
          claudeMdPath,
          starterClaudeMd(input.template, input.groupName),
          "utf8",
        );
        createdFiles.push("CLAUDE.md");
      }
      const readmePath = path.join(workspacePath, "README.md");
      if (!fs.existsSync(readmePath)) {
        await fs.promises.writeFile(readmePath, starterReadme(input.template, safeFolder), "utf8");
        createdFiles.push("README.md");
      }

      await saveStoredProfile(
        { starterWorkspacePath: workspacePath, starterTemplate: input.template },
        this.home,
      );

      return { ok: true, workspacePath, createdFiles };
    } catch (error) {
      return {
        ok: false,
        message: error instanceof Error ? error.message : "Could not create your starter workspace folder.",
      };
    }
  }

  async completeOnboarding(): Promise<RpcOutput<typeof completeOnboardingRpc>> {
    try {
      await saveStoredProfile({ onboardingCompleted: true }, this.home);
      return { ok: true };
    } catch (error) {
      return {
        ok: false,
        message: error instanceof Error ? error.message : "Could not save onboarding completion.",
      };
    }
  }

  async exportRecovery(
    input: RpcInput<typeof exportRecoveryBackup>,
  ): Promise<RpcOutput<typeof exportRecoveryBackup>> {
    const key = await loadActiveRouterKey(this.home);
    if (!key) return { ok: false, message: "No Router account key is saved on this computer yet." };
    try {
      const profile = toPublicProfile(readStoredProfileSync(this.home), this.home);
      const handle = profile.handle || "account";
      const storageKey = await loadActiveStorageKey(this.home);
      const payload = buildEncryptedRecoveryPayload({
        password: input.password,
        handle,
        baseUrl: this.baseUrl(),
        routerKey: key,
        storageKey,
      });
      const docsDir = path.join(this.home, "Documents");
      const outDir = fs.existsSync(docsDir) ? docsDir : this.home;
      const filename = `router-recovery-${handle}.json`;
      const savedPath = path.join(outDir, filename);
      await fs.promises.writeFile(savedPath, payload, { mode: 0o600, encoding: "utf8" });
      await fs.promises.chmod(savedPath, 0o600).catch(() => {});
      return { ok: true, savedPath, filename };
    } catch (error) {
      return {
        ok: false,
        message: error instanceof Error ? error.message : "Could not export recovery backup.",
      };
    }
  }

  async createGroupInvite(
    input: RpcInput<typeof createGroupInviteRpc>,
  ): Promise<RpcOutput<typeof createGroupInviteRpc>> {
    const key = await loadActiveRouterKey(this.home);
    if (!key) return { ok: false, message: "Sign in to Router before creating an invitation." };
    const groupId = input.groupId.trim().replace(/^#/, "");
    try {
      const data = await this.api<{
        invite_url?: string;
        token?: string;
        message?: string;
      }>(`/api/channels/${encodeURIComponent(groupId)}/invite`, {
        key,
        body: {
          expires_in_hours: input.expiresInHours,
          max_uses: input.maxUses,
        },
      });
      const inviteUrl = data.invite_url || `${this.baseUrl()}/join?channelinvite=${data.token || ""}`;
      const token = data.token || extractInviteToken(inviteUrl) || "";
      if (!token) return { ok: false, message: "Router did not return an invitation token." };
      const appLink = `router://invite/${encodeURIComponent(token)}`;
      const message =
        data.message ||
        `You're invited to join #${groupId} on Router.\nOpen this link to download Router and join: ${inviteUrl}`;
      return { ok: true, inviteUrl, appLink, token, message };
    } catch (error) {
      return {
        ok: false,
        message: error instanceof Error ? error.message : "Could not create an invitation for this group.",
      };
    }
  }
}

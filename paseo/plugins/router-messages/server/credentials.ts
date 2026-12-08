import { execFile } from "node:child_process";
import { createCipheriv, pbkdf2Sync, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Cross-platform credential and local privacy store for Router.
 *
 * Keeps the person's Router account key and optional local storage key on this machine,
 * never returning or logging secrets to any client.
 *
 * Resolution order for loading the active Router key:
 * 1. `ROUTER_KEY_FILE` (protected plain-text file, backwards-compatible with existing setups)
 * 2. `~/.router/credentials.json` (written by Router desktop onboarding; DPAPI-protected on Windows,
 *    0600 permissions on macOS/Linux)
 * 3. Legacy `~/.config/router/credentials.json` (Windows DPAPI file written by save-key.ps1)
 * 4. `~/.router/accounts/<handle>/router-key` (written by agent-setup.mjs, if exactly one account exists)
 */

export const KEY_PATTERN = /^[A-Za-z0-9_-]{32,64}$/;
export const HANDLE_PATTERN = /^[a-z][a-z0-9_]{2,14}$/;
export const DEFAULT_ROUTER_URL = "https://router.teleport.computer";

export type PrivacyRule = "on" | "read" | "off" | "attended";

export interface LocalPrivacySettings {
  default: PrivacyRule;
  folders: Record<string, PrivacyRule>;
  never_send: string[];
  check_credentials: boolean;
  sensitive_data_acknowledged?: boolean;
}

export interface StoredResearcherProfile {
  openalex_id: string;
  display_name: string;
  affiliation?: string;
  orcid?: string;
  works_count?: number;
  cited_by_count?: number;
}

export interface PublicResearcherProfile {
  openalexId: string;
  displayName: string;
  affiliation?: string;
  orcid?: string;
  worksCount?: number;
  citedByCount?: number;
}

export interface StoredRouterProfile {
  handle?: string;
  display_name?: string;
  base_url?: string;
  router_key?: string;
  router_key_dpapi?: string;
  storage_key?: string;
  storage_key_dpapi?: string;
  storage_linked?: boolean;
  storage_space?: string;
  onboarding_completed?: boolean;
  starter_workspace_path?: string;
  starter_template?: "research-lab" | "general";
  researcher?: StoredResearcherProfile;
  updated_at?: string;
}

export interface PublicRouterProfile {
  hasKey: boolean;
  handle?: string;
  displayName?: string;
  baseUrl: string;
  storageLinked: boolean;
  storageSpace?: string;
  onboardingCompleted: boolean;
  starterWorkspacePath?: string;
  starterTemplate?: "research-lab" | "general";
  researcher?: PublicResearcherProfile;
}

export function routerHomeDir(home = os.homedir()): string {
  return process.env.ROUTER_HOME?.trim() || path.join(home, ".router");
}

export function routerCredentialsFile(home = os.homedir()): string {
  return path.join(routerHomeDir(home), "credentials.json");
}

export function routerPrivacyFile(home = os.homedir()): string {
  return path.join(routerHomeDir(home), "privacy.json");
}

export function legacyWindowsCredentialsFile(home = os.homedir()): string {
  return process.env.ROUTER_CREDENTIALS?.trim() || path.join(home, ".config", "router", "credentials.json");
}

export function normalizeBaseUrl(raw: unknown): string {
  if (typeof raw !== "string") return DEFAULT_ROUTER_URL;
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (/^https:\/\/[a-z0-9.-]+(:\d+)?$/i.test(trimmed)) return trimmed;
  if (/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(trimmed)) return trimmed;
  return DEFAULT_ROUTER_URL;
}

export function defaultPrivacySettings(): LocalPrivacySettings {
  return {
    default: "attended",
    folders: {},
    never_send: [],
    check_credentials: true,
    sensitive_data_acknowledged: false,
  };
}

function isPrivacyRule(value: unknown): value is PrivacyRule {
  return value === "on" || value === "read" || value === "off" || value === "attended";
}

export function loadPrivacySettings(home = os.homedir()): LocalPrivacySettings {
  const file = routerPrivacyFile(home);
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "")) as Record<string, unknown>;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return defaultPrivacySettings();
    const out = defaultPrivacySettings();
    if (isPrivacyRule(raw.default)) out.default = raw.default;
    if (raw.folders && typeof raw.folders === "object" && !Array.isArray(raw.folders)) {
      for (const [folder, level] of Object.entries(raw.folders as Record<string, unknown>)) {
        if (folder.trim() && isPrivacyRule(level)) out.folders[folder.trim()] = level;
      }
    }
    if (Array.isArray(raw.never_send)) {
      out.never_send = raw.never_send
        .filter((item): item is string => typeof item === "string")
        .map((item) => item.trim())
        .filter(Boolean)
        .slice(0, 200);
    }
    if (typeof raw.check_credentials === "boolean") out.check_credentials = raw.check_credentials;
    if (typeof raw.sensitive_data_acknowledged === "boolean") {
      out.sensitive_data_acknowledged = raw.sensitive_data_acknowledged;
    }
    return out;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT") return defaultPrivacySettings();
    // Fail closed if the privacy file exists but cannot be parsed.
    return { ...defaultPrivacySettings(), default: "off" };
  }
}

async function writePrivateJson(filePath: string, data: unknown): Promise<void> {
  const dir = path.dirname(filePath);
  await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await fs.promises.writeFile(tmp, JSON.stringify(data, null, 2) + "\n", { mode: 0o600, encoding: "utf8" });
  await fs.promises.chmod(tmp, 0o600).catch(() => {});
  await fs.promises.rename(tmp, filePath);
  await fs.promises.chmod(filePath, 0o600).catch(() => {});
}

export async function savePrivacySettings(
  settings: Partial<LocalPrivacySettings>,
  home = os.homedir(),
): Promise<LocalPrivacySettings> {
  const current = loadPrivacySettings(home);
  const next: LocalPrivacySettings = {
    default: isPrivacyRule(settings.default) ? settings.default : current.default,
    folders: settings.folders !== undefined ? sanitizeFolders(settings.folders) : current.folders,
    never_send:
      settings.never_send !== undefined
        ? settings.never_send.map((w) => w.trim()).filter(Boolean).slice(0, 200)
        : current.never_send,
    check_credentials:
      typeof settings.check_credentials === "boolean" ? settings.check_credentials : current.check_credentials,
    sensitive_data_acknowledged:
      typeof settings.sensitive_data_acknowledged === "boolean"
        ? settings.sensitive_data_acknowledged
        : current.sensitive_data_acknowledged,
  };
  await writePrivateJson(routerPrivacyFile(home), next);
  return next;
}

function sanitizeFolders(folders: Record<string, PrivacyRule>): Record<string, PrivacyRule> {
  const clean: Record<string, PrivacyRule> = {};
  for (const [folder, level] of Object.entries(folders)) {
    if (folder.trim() && isPrivacyRule(level)) clean[folder.trim()] = level;
  }
  return clean;
}

const DPAPI_ENCRYPT =
  "$ErrorActionPreference='Stop';[Console]::Out.Write(($env:ROUTER_SECRET_PLAIN|ConvertTo-SecureString -AsPlainText -Force|ConvertFrom-SecureString))";
const DPAPI_DECRYPT =
  "$ErrorActionPreference='Stop';[Console]::Out.Write(([pscredential]::new('router',($env:ROUTER_SECRET_CIPHER|ConvertTo-SecureString))).GetNetworkCredential().Password)";

function runPowershellSecret(script: string, env: Record<string, string>): Promise<string | null> {
  if (process.platform !== "win32") return Promise.resolve(null);
  return new Promise((resolve) => {
    execFile(
      "powershell.exe",
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script],
      { env: { ...process.env, ...env }, windowsHide: true, timeout: 15_000, maxBuffer: 64 * 1024 },
      (error, stdout) => {
        if (error) return resolve(null);
        const value = String(stdout ?? "").trim();
        resolve(value || null);
      },
    );
  });
}

async function protectSecret(plain: string): Promise<{ plain?: string; dpapi?: string }> {
  if (process.platform === "win32" && !process.env.ROUTER_SKIP_DPAPI) {
    const cipher = await runPowershellSecret(DPAPI_ENCRYPT, { ROUTER_SECRET_PLAIN: plain });
    if (cipher) return { dpapi: cipher };
  }
  return { plain };
}

async function unprotectSecret(plain?: string, dpapi?: string): Promise<string | null> {
  if (dpapi && process.platform === "win32") {
    const opened = await runPowershellSecret(DPAPI_DECRYPT, { ROUTER_SECRET_CIPHER: dpapi });
    if (opened) return opened;
  }
  if (typeof plain === "string" && plain.trim()) return plain.trim();
  return null;
}

export function readStoredProfileSync(home = os.homedir()): StoredRouterProfile {
  try {
    const raw = JSON.parse(fs.readFileSync(routerCredentialsFile(home), "utf8")) as StoredRouterProfile;
    return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  } catch {
    return {};
  }
}

export async function saveStoredProfile(
  patch: Partial<{
    handle: string;
    displayName: string;
    baseUrl: string;
    routerKey: string;
    storageKey: string;
    storageLinked: boolean;
    storageSpace: string;
    onboardingCompleted: boolean;
    starterWorkspacePath: string;
    starterTemplate: "research-lab" | "general";
    researcher: PublicResearcherProfile | null;
  }>,
  home = os.homedir(),
): Promise<PublicRouterProfile> {
  const existing = readStoredProfileSync(home);
  const next: StoredRouterProfile = { ...existing, updated_at: new Date().toISOString() };
  if (patch.handle !== undefined) next.handle = patch.handle;
  if (patch.displayName !== undefined) next.display_name = patch.displayName;
  if (patch.baseUrl !== undefined) next.base_url = normalizeBaseUrl(patch.baseUrl);
  if (patch.storageLinked !== undefined) next.storage_linked = patch.storageLinked;
  if (patch.storageSpace !== undefined) next.storage_space = patch.storageSpace;
  if (patch.onboardingCompleted !== undefined) next.onboarding_completed = patch.onboardingCompleted;
  if (patch.starterWorkspacePath !== undefined) next.starter_workspace_path = patch.starterWorkspacePath;
  if (patch.starterTemplate !== undefined) next.starter_template = patch.starterTemplate;
  if (patch.researcher !== undefined) {
    if (patch.researcher === null) {
      delete next.researcher;
    } else {
      next.researcher = {
        openalex_id: patch.researcher.openalexId,
        display_name: patch.researcher.displayName,
        ...(patch.researcher.affiliation ? { affiliation: patch.researcher.affiliation } : {}),
        ...(patch.researcher.orcid ? { orcid: patch.researcher.orcid } : {}),
        ...(patch.researcher.worksCount !== undefined ? { works_count: patch.researcher.worksCount } : {}),
        ...(patch.researcher.citedByCount !== undefined ? { cited_by_count: patch.researcher.citedByCount } : {}),
      };
    }
  }

  if (patch.routerKey !== undefined) {
    if (!KEY_PATTERN.test(patch.routerKey)) {
      throw new Error("Invalid Router key format.");
    }
    const sealed = await protectSecret(patch.routerKey);
    delete next.router_key;
    delete next.router_key_dpapi;
    if (sealed.dpapi) next.router_key_dpapi = sealed.dpapi;
    else if (sealed.plain) next.router_key = sealed.plain;
  }

  if (patch.storageKey !== undefined) {
    const sealed = await protectSecret(patch.storageKey);
    delete next.storage_key;
    delete next.storage_key_dpapi;
    if (sealed.dpapi) next.storage_key_dpapi = sealed.dpapi;
    else if (sealed.plain) next.storage_key = sealed.plain;
  }

  await writePrivateJson(routerCredentialsFile(home), next);
  return toPublicProfile(next, home);
}

export function toPublicProfile(profile: StoredRouterProfile, home = os.homedir()): PublicRouterProfile {
  const hasStoredKey = Boolean(profile.router_key || profile.router_key_dpapi);
  const hasEnvKey = Boolean(process.env.ROUTER_KEY_FILE && fs.existsSync(process.env.ROUTER_KEY_FILE));
  const hasLegacyWinKey = process.platform === "win32" && fs.existsSync(legacyWindowsCredentialsFile(home));
  const hasAgentSetupKey = Boolean(findSingleAgentSetupKeyPath(home));
  const baseUrl = normalizeBaseUrl(
    process.env.ROUTER_BASE_URL || profile.base_url || readLegacyBaseUrl(home) || DEFAULT_ROUTER_URL,
  );
  return {
    hasKey: hasStoredKey || hasEnvKey || hasLegacyWinKey || hasAgentSetupKey,
    handle: profile.handle,
    displayName: profile.display_name,
    baseUrl,
    storageLinked: Boolean(profile.storage_linked),
    storageSpace: profile.storage_space,
    onboardingCompleted: Boolean(profile.onboarding_completed),
    starterWorkspacePath: profile.starter_workspace_path,
    starterTemplate: profile.starter_template,
    ...(profile.researcher?.openalex_id && profile.researcher?.display_name
      ? {
          researcher: {
            openalexId: profile.researcher.openalex_id,
            displayName: profile.researcher.display_name,
            ...(profile.researcher.affiliation ? { affiliation: profile.researcher.affiliation } : {}),
            ...(profile.researcher.orcid ? { orcid: profile.researcher.orcid } : {}),
            ...(typeof profile.researcher.works_count === "number"
              ? { worksCount: profile.researcher.works_count }
              : {}),
            ...(typeof profile.researcher.cited_by_count === "number"
              ? { citedByCount: profile.researcher.cited_by_count }
              : {}),
          },
        }
      : {}),
  };
}

function readLegacyBaseUrl(home = os.homedir()): string | undefined {
  try {
    const parsed = JSON.parse(fs.readFileSync(legacyWindowsCredentialsFile(home), "utf8")) as { base_url?: string };
    return typeof parsed?.base_url === "string" ? parsed.base_url : undefined;
  } catch {
    return undefined;
  }
}

function findSingleAgentSetupKeyPath(home = os.homedir()): string | null {
  const accountsDir = path.join(routerHomeDir(home), "accounts");
  try {
    const entries = fs.readdirSync(accountsDir, { withFileTypes: true }).filter((entry) => entry.isDirectory());
    const found: string[] = [];
    for (const entry of entries) {
      const candidate = path.join(accountsDir, entry.name, "router-key");
      if (fs.existsSync(candidate)) found.push(candidate);
    }
    return found.length === 1 ? found[0]! : null;
  } catch {
    return null;
  }
}

export async function loadActiveRouterKey(home = os.homedir()): Promise<string | null> {
  // 1. Explicit ROUTER_KEY_FILE
  const envFile = process.env.ROUTER_KEY_FILE?.trim();
  if (envFile) {
    try {
      const key = (await fs.promises.readFile(envFile, "utf8")).trim();
      if (KEY_PATTERN.test(key)) return key;
    } catch {
      return null;
    }
    return null;
  }

  // 2. ~/.router/credentials.json
  const stored = readStoredProfileSync(home);
  if (stored.router_key || stored.router_key_dpapi) {
    const opened = await unprotectSecret(stored.router_key, stored.router_key_dpapi);
    if (opened && KEY_PATTERN.test(opened)) return opened;
  }

  // 3. Legacy Windows DPAPI ~/.config/router/credentials.json
  if (process.platform === "win32") {
    const legacyFile = legacyWindowsCredentialsFile(home);
    if (fs.existsSync(legacyFile)) {
      try {
        const legacy = JSON.parse(await fs.promises.readFile(legacyFile, "utf8")) as { router_key?: string };
        if (typeof legacy.router_key === "string" && legacy.router_key.trim()) {
          const opened = await unprotectSecret(undefined, legacy.router_key.trim());
          if (opened && KEY_PATTERN.test(opened)) return opened;
        }
      } catch {
        // Fall through
      }
    }
  }

  // 4. Single account created by agent-setup.mjs
  const singleAgentKey = findSingleAgentSetupKeyPath(home);
  if (singleAgentKey) {
    try {
      const key = (await fs.promises.readFile(singleAgentKey, "utf8")).trim();
      if (KEY_PATTERN.test(key)) return key;
    } catch {
      return null;
    }
  }

  return null;
}

export async function loadActiveStorageKey(home = os.homedir()): Promise<string | null> {
  const stored = readStoredProfileSync(home);
  if (stored.storage_key || stored.storage_key_dpapi) {
    return unprotectSecret(stored.storage_key, stored.storage_key_dpapi);
  }
  return null;
}

/**
 * Evaluates the effective local privacy rule for a workspace folder and session type.
 * Mirrors `plugins/teleport-router/hooks/privacy.mjs` so the Router app and standalone
 * Claude Code hooks enforce the exact same folder and attended-only boundaries.
 */
export function resolveEffectivePrivacyLevel(input: {
  cwd?: string;
  background?: boolean;
  settings?: LocalPrivacySettings;
  home?: string;
  platform?: NodeJS.Platform;
}): "on" | "read" | "off" {
  const home = input.home ?? os.homedir();
  const platform = input.platform ?? process.platform;
  const settings = input.settings ?? loadPrivacySettings(home);
  const target = input.cwd ? comparablePath(absoluteFolder(input.cwd, home, platform), platform) : null;

  let chosen: PrivacyRule = settings.default;
  let bestLength = -1;

  if (target) {
    for (const [rawRuleFolder, rule] of Object.entries(settings.folders)) {
      const ruleFolder = comparablePath(absoluteFolder(rawRuleFolder, home, platform), platform);
      if (!ruleFolder) continue;
      if (folderContains(ruleFolder, target) && ruleFolder.length > bestLength) {
        bestLength = ruleFolder.length;
        chosen = rule;
      }
    }
  }

  if (chosen === "attended") {
    return input.background ? "off" : "on";
  }
  return chosen;
}

function absoluteFolder(value: string, home: string, platform: NodeJS.Platform): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  const p = platform === "win32" ? path.win32 : path.posix;
  let folder = trimmed;
  if (folder === "~") folder = home;
  else if (/^~[\\/]/.test(folder)) folder = p.join(home, folder.slice(2));
  if (!p.isAbsolute(folder)) return null;
  return p.resolve(folder);
}

function comparablePath(folder: string | null, platform: NodeJS.Platform): string | null {
  if (!folder) return null;
  let normalized = folder.replace(/\\/g, "/");
  if (platform === "win32" || platform === "darwin") normalized = normalized.toLowerCase();
  return normalized.length > 1 ? normalized.replace(/\/+$/, "") : normalized;
}

function folderContains(rule: string, folder: string): boolean {
  if (rule === folder || rule === "/") return true;
  return folder.startsWith(rule.endsWith("/") ? rule : `${rule}/`);
}

/**
 * Produces a PBKDF2-SHA256 / AES-256-GCM encrypted recovery JSON payload containing the
 * person's Router account key and optional TinyCloud storage key.
 */
export function buildEncryptedRecoveryPayload(input: {
  password: string;
  handle: string;
  baseUrl: string;
  routerKey: string;
  storageKey?: string | null;
}): string {
  if (input.password.length < 12) {
    throw new Error("Choose a recovery password of at least 12 characters.");
  }
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const iterations = 600_000;
  const derived = pbkdf2Sync(input.password, salt, iterations, 32, "sha256");
  try {
    const plaintext = Buffer.from(
      JSON.stringify({
        handle: input.handle,
        router: input.baseUrl,
        routerKey: input.routerKey,
        ...(input.storageKey ? { storageKey: input.storageKey } : {}),
        exportedAt: new Date().toISOString(),
      }),
      "utf8",
    );
    const cipher = createCipheriv("aes-256-gcm", derived, iv);
    const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();
    return (
      JSON.stringify(
        {
          version: 1,
          format: "teleport-router-recovery-v1",
          handle: input.handle,
          router: input.baseUrl,
          kdf: { name: "PBKDF2", hash: "SHA-256", iterations, salt: salt.toString("base64url") },
          cipher: {
            name: "AES-256-GCM",
            iv: iv.toString("base64url"),
            tag: tag.toString("base64url"),
            ciphertext: encrypted.toString("base64url"),
          },
          createdAt: new Date().toISOString(),
        },
        null,
        2,
      ) + "\n"
    );
  } finally {
    derived.fill(0);
  }
}

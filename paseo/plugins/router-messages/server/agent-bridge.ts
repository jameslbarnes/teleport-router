import os from "node:os";
import type { PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import {
  loadActiveRouterKey,
  loadPrivacySettings,
  readStoredProfileSync,
  resolveEffectivePrivacyLevel,
  toPublicProfile,
  type LocalPrivacySettings,
} from "./credentials.js";

export interface AgentBridgeDeps {
  loadKey?: () => Promise<string | null>;
  loadPrivacy?: () => LocalPrivacySettings;
  getBaseUrl?: () => string;
  getHandle?: () => string | undefined;
  home?: string;
  platform?: NodeJS.Platform;
}

const ROUTER_MCP_NAME = "router";

export function buildRouterSystemPrompt(input: {
  level: "on" | "read";
  handle?: string;
  neverSend: string[];
  checkCredentials: boolean;
}): string {
  const who = input.handle ? ` as @${input.handle}` : "";
  const lines: string[] = [];

  if (input.level === "read") {
    lines.push(
      `Router notebook is connected${who} in READ-ONLY mode for this workspace.`,
      "You may use router_search and router_get_entry to read notes the person has access to, citing authors by @handle and note links.",
      "Do NOT call router_write_entry, send messages, or modify Router settings from this workspace.",
    );
  } else {
    lines.push(
      `Router shared notebook is connected${who} via the "router" MCP server.`,
      "At the start of a session and before posting, read router_posting_rules (action: get) and follow the person's saved mode, audience, exclusions, and voice.",
      "Never assume automatic posting when rules say review or manual. Keep private groups separate and never post private group material publicly.",
      "Whenever you write a note with router_write_entry, immediately show the saved text, exact audience, publication wait time, and review/delete link in your reply, then call router_record_sharing_notice if notification_required is true.",
      "Search Router with router_search when a topic may have come up in the person's groups.",
    );
  }

  lines.push(
    "Sensitive data boundary: never send patient information (PHI: names, dates, medical record numbers, clinical audio, or session transcripts), unpublished peer-review material, or private keys/secrets to Router.",
  );

  if (input.checkCredentials) {
    lines.push("Check every note before calling Router tools and strip any API keys, tokens, passwords, or credentials.");
  }

  if (input.neverSend.length > 0) {
    lines.push(
      `Never include any of these restricted terms in Router calls: ${input.neverSend.slice(0, 40).join(", ")}.`,
    );
  }

  return lines.join(" ");
}

/**
 * Configures every eligible agent session opened in Paseo/Router with the user's
 * Router MCP connection and privacy-aware instructions—no manual CLI plugin setup required.
 */
export async function applyRouterAgentConfiguration(
  request: PluginSessionOpenRequest,
  deps: AgentBridgeDeps = {},
): Promise<PluginSessionOpenRequest> {
  const home = deps.home ?? os.homedir();
  const platform = deps.platform ?? process.platform;
  const privacy = deps.loadPrivacy ? deps.loadPrivacy() : loadPrivacySettings(home);
  const level = resolveEffectivePrivacyLevel({
    cwd: request.cwd,
    background: request.background,
    settings: privacy,
    home,
    platform,
  });

  if (level === "off") {
    return request;
  }

  const key = deps.loadKey ? await deps.loadKey() : await loadActiveRouterKey(home);
  if (!key) {
    return request;
  }

  const profile = toPublicProfile(readStoredProfileSync(home), home);
  const baseUrl = deps.getBaseUrl ? deps.getBaseUrl() : profile.baseUrl;
  const handle = deps.getHandle ? deps.getHandle() : profile.handle;

  const existingMcp = request.mcpServers ?? {};
  const hasCustomRouter = Boolean(existingMcp[ROUTER_MCP_NAME]);

  const mcpServers = hasCustomRouter
    ? existingMcp
    : {
        ...existingMcp,
        [ROUTER_MCP_NAME]: {
          type: "http" as const,
          url: `${baseUrl}/mcp/http`,
          headers: {
            Authorization: `Bearer ${key}`,
          },
        },
      };

  const promptLine = buildRouterSystemPrompt({
    level,
    handle,
    neverSend: privacy.never_send,
    checkCredentials: privacy.check_credentials,
  });

  return {
    ...request,
    mcpServers,
    appendSystemPrompt: [...(request.appendSystemPrompt ?? []), promptLine],
  };
}

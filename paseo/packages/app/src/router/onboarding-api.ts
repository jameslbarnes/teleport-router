export interface PluginRpcClient {
  invokePluginRpc(pluginId: string, method: string, input: unknown): Promise<unknown>;
}

export interface ProviderReadiness {
  id: "antigravity" | "claude" | "codex";
  name: string;
  status: "ready" | "needs_login" | "not_installed" | "error";
  version?: string;
  account?: string;
  detail?: string;
  canAutoInstall: boolean;
  canBrowserLogin: boolean;
}

export interface ResearcherProfile {
  openalexId: string;
  displayName: string;
  affiliation?: string;
  orcid?: string;
  worksCount?: number;
  citedByCount?: number;
  hint?: string;
}

export interface OnboardingStatusData {
  ok: true;
  hasKey: boolean;
  handle?: string;
  displayName?: string;
  baseUrl: string;
  storageLinked: boolean;
  storageSpace?: string;
  onboardingCompleted: boolean;
  starterWorkspacePath?: string;
  starterTemplate?: "research-lab" | "general";
  researcher?: ResearcherProfile;
  postingRules: {
    saved: boolean;
    mode?: "automatic" | "review" | "manual";
    audience?: string;
    destinations?: string[];
    instructions?: string;
    revision?: number;
  };
  privacy: {
    default: "on" | "read" | "off" | "attended";
    folders: Record<string, "on" | "read" | "off" | "attended">;
    neverSend: string[];
    checkCredentials: boolean;
    sensitiveDataAcknowledged: boolean;
  };
  providers: ProviderReadiness[];
  platform: "darwin" | "win32" | "linux";
}

export interface InvitePreviewData {
  token: string;
  groupId: string;
  groupName: string;
  description?: string;
  private: boolean;
  audience?: string;
  alreadyMember: boolean;
  hasGroupOnlyRules: boolean;
}

export type RpcFail = { ok: false; message: string };

const PLUGIN_ID = "router-messages";

export async function callRouterRpc<T>(
  client: PluginRpcClient,
  method: string,
  input: Record<string, unknown>,
): Promise<T | RpcFail> {
  try {
    const result = await client.invokePluginRpc(PLUGIN_ID, method, input);
    return result as T | RpcFail;
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : "Could not reach the local Router service.",
    };
  }
}

export const routerOnboardingApi = {
  status: (client: PluginRpcClient) =>
    callRouterRpc<OnboardingStatusData>(client, "router-messages.onboarding.status", {}),

  inspectInvite: (client: PluginRpcClient, invite: string) =>
    callRouterRpc<{ ok: true; preview: InvitePreviewData }>(
      client,
      "router-messages.onboarding.inspect-invite",
      { invite },
    ),

  createAccountAndJoin: (
    client: PluginRpcClient,
    input: { handle: string; displayName?: string; invite?: string; setupStorage?: boolean },
  ) =>
    callRouterRpc<{
      ok: true;
      handle: string;
      displayName?: string;
      joinedGroup?: { id: string; name: string; private: boolean };
      storageState: "connected" | "pending" | "skipped";
      storageNote?: string;
    }>(client, "router-messages.onboarding.create-account-and-join", {
      setupStorage: true,
      ...input,
    }),

  signInExisting: (
    client: PluginRpcClient,
    input: { routerKey: string; baseUrl?: string; invite?: string },
  ) =>
    callRouterRpc<{
      ok: true;
      handle: string;
      displayName?: string;
      joinedGroup?: { id: string; name: string; private: boolean };
    }>(client, "router-messages.onboarding.sign-in-existing", input),

  savePostingRules: (
    client: PluginRpcClient,
    input: { preset: "ask-group" | "auto-group" | "manual" | "custom"; groupId?: string; customInstructions?: string },
  ) =>
    callRouterRpc<{ ok: true; postingRules: OnboardingStatusData["postingRules"] }>(
      client,
      "router-messages.onboarding.save-posting-rules",
      input,
    ),

  savePrivacy: (
    client: PluginRpcClient,
    input: {
      default?: "on" | "read" | "off" | "attended";
      neverSend?: string[];
      checkCredentials?: boolean;
      sensitiveDataAcknowledged?: boolean;
    },
  ) =>
    callRouterRpc<{ ok: true; privacy: OnboardingStatusData["privacy"] }>(
      client,
      "router-messages.onboarding.save-privacy",
      input,
    ),

  installAntigravity: (client: PluginRpcClient) =>
    callRouterRpc<{ ok: true; provider: ProviderReadiness; summary: string }>(
      client,
      "router-messages.onboarding.install-provider",
      { provider: "antigravity" },
    ),

  loginAntigravity: (client: PluginRpcClient) =>
    callRouterRpc<{ ok: true; provider: ProviderReadiness; summary: string }>(
      client,
      "router-messages.onboarding.login-provider",
      { provider: "antigravity" },
    ),

  installClaude: (client: PluginRpcClient) =>
    callRouterRpc<{ ok: true; provider: ProviderReadiness; summary: string }>(
      client,
      "router-messages.onboarding.install-provider",
      { provider: "claude" },
    ),

  loginClaude: (client: PluginRpcClient) =>
    callRouterRpc<{ ok: true; provider: ProviderReadiness; summary: string }>(
      client,
      "router-messages.onboarding.login-provider",
      { provider: "claude" },
    ),

  setupStarterWorkspace: (
    client: PluginRpcClient,
    input: { folderName?: string; template?: "research-lab" | "general"; groupName?: string },
  ) =>
    callRouterRpc<{ ok: true; workspacePath: string; createdFiles: string[] }>(
      client,
      "router-messages.onboarding.setup-starter-workspace",
      { folderName: "Router Lab", template: "research-lab", ...input },
    ),

  searchResearchers: (
    client: PluginRpcClient,
    input: { query: string; mode?: "author" | "work" },
  ) =>
    callRouterRpc<{ ok: true; candidates: ResearcherProfile[] }>(
      client,
      "router-messages.onboarding.search-researchers",
      input,
    ),

  saveResearcherProfile: (
    client: PluginRpcClient,
    researcher: ResearcherProfile | null,
  ) =>
    callRouterRpc<{ ok: true; researcher: ResearcherProfile | null }>(
      client,
      "router-messages.onboarding.save-researcher-profile",
      { researcher },
    ),

  complete: (client: PluginRpcClient) =>
    callRouterRpc<{ ok: true }>(client, "router-messages.onboarding.complete", {}),
};

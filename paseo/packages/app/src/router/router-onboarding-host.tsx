import { useCallback, useEffect, useState } from "react";
import { useRouter } from "expo-router";
import { isNative } from "@/constants/platform";
import { listenToDesktopEvent } from "@/desktop/electron/events";
import { getDesktopHost } from "@/desktop/host";
import { useLocalDaemonServerId } from "@/hooks/use-is-local-daemon";
import { getOnboardingModel } from "@/onboarding/internal/onboarding-instance";
import { useHostRuntimeClient, useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import { buildHostWorkspaceRoute, buildHostAgentDetailRoute } from "@/utils/host-routes";
import { routerOnboardingApi, type OnboardingStatusData } from "./onboarding-api";
import { RouterOnboardingWizard } from "./router-onboarding-wizard";

interface RouterInviteEventPayload {
  token?: unknown;
  url?: unknown;
}

/**
 * Mounted once beside Paseo's OnboardingHost.
 *
 * - Automatically opens the Router first-time onboarding wizard when the local host has no
 *   completed Router setup yet.
 * - Opens immediately whenever a `router://invite/<token>` deep link arrives from Electron
 *   or when the user clicks "Set up Router" in the Router column / Settings.
 * - Creates the user's starter folder workspace and optional first chat on completion.
 */
export function RouterOnboardingHost() {
  if (isNative) return null;
  return <RouterOnboardingGate />;
}

function RouterOnboardingGate() {
  const router = useRouter();
  const serverId = useLocalDaemonServerId();
  const isConnected = useHostRuntimeIsConnected(serverId ?? "");
  const client = useHostRuntimeClient(serverId ?? "");

  const [open, setOpen] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const [status, setStatus] = useState<OnboardingStatusData | null>(null);
  const [pendingInvite, setPendingInvite] = useState<string | null>(null);

  const loadStatus = useCallback(
    async (forceOpen = false, invite?: string | null) => {
      if (!client || !isConnected) return;
      const res = await routerOnboardingApi.status(client);
      if (!res.ok) return;
      setStatus(res);
      if (invite) {
        setPendingInvite(invite);
        setOpen(true);
        return;
      }
      if (forceOpen) {
        setOpen(true);
        return;
      }
      if (!res.onboardingCompleted && !dismissed) {
        setOpen(true);
      }
    },
    [client, dismissed, isConnected],
  );

  // Router owns the first-run experience in this build; mark Paseo's generic welcome done
  // immediately so the two setup dialogs never stack on top of each other.
  useEffect(() => {
    void getOnboardingModel().complete();
  }, []);

  useEffect(() => {
    if (!isConnected || !client) return;
    void loadStatus(false);
  }, [client, isConnected, loadStatus]);

  // Listen for in-app "Set up Router" events from the Router column or Settings.
  useEffect(() => {
    if (typeof window === "undefined") return;
    const handler = (event: Event) => {
      const detail = (event as CustomEvent<{ invite?: string }>).detail;
      setDismissed(false);
      void loadStatus(true, detail?.invite ?? null);
    };
    window.addEventListener("router:open-onboarding", handler);
    return () => window.removeEventListener("router:open-onboarding", handler);
  }, [loadStatus]);

  // Listen for `router://invite/<token>` deep links delivered by Electron main process.
  useEffect(() => {
    const host = getDesktopHost();
    if (typeof host?.events?.on !== "function") return;
    let disposed = false;
    let unlisten: (() => void) | null = null;
    void (async () => {
      try {
        unlisten = await listenToDesktopEvent<RouterInviteEventPayload>("router-invite", (payload) => {
          const invite =
            typeof payload?.token === "string"
              ? payload.token
              : typeof payload?.url === "string"
                ? payload.url
                : null;
          if (!invite) return;
          setDismissed(false);
          setPendingInvite(invite);
          void loadStatus(true, invite);
        });
        const pendingFn = (host as { getPendingRouterInvite?: () => Promise<string | null> })
          .getPendingRouterInvite;
        if (typeof pendingFn === "function") {
          const queued = await pendingFn();
          if (!disposed && queued) {
            setDismissed(false);
            setPendingInvite(queued);
            void loadStatus(true, queued);
          }
        }
      } catch {
        // Non-desktop runtime; ignore.
      }
    })();
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [loadStatus]);

  const handleFinish = useCallback(
    async (result: {
      workspacePath: string;
      starterPrompt?: { title: string; prompt: string };
      preferredProvider?: "antigravity" | "claude" | "codex";
    }) => {
      setOpen(false);
      setDismissed(true);
      if (!client || !serverId || !result.workspacePath) return;
      try {
        const created = await client.createWorkspace({
          source: { kind: "directory", path: result.workspacePath },
          ...(result.starterPrompt && result.preferredProvider
            ? {
                agent: {
                  provider: result.preferredProvider,
                  title: result.starterPrompt.title,
                  initialPrompt: result.starterPrompt.prompt,
                },
              }
            : {}),
        });
        const workspaceId = (created as { workspace?: { id?: string } })?.workspace?.id;
        const agentId = (created as { agent?: { id?: string } })?.agent?.id;
        if (agentId) {
          router.push(buildHostAgentDetailRoute(serverId, agentId, workspaceId));
        } else if (workspaceId) {
          router.push(buildHostWorkspaceRoute(serverId, workspaceId));
        }
      } catch {
        // Workspace folder was already created on disk; user can open it anytime.
      }
    },
    [client, router, serverId],
  );

  if (!open || !client || !serverId || !status) return null;

  return (
    <RouterOnboardingWizard
      client={client}
      serverId={serverId}
      initialStatus={status}
      initialInvite={pendingInvite}
      onFinish={handleFinish}
      onDismiss={() => {
        setOpen(false);
        setDismissed(true);
      }}
    />
  );
}

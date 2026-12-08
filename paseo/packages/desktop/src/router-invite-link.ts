/**
 * Parses `router://invite/<token>` deep links (and invitation URLs passed via argv)
 * so clicking "Open in Router" on a web invitation link jumps directly into the
 * Router onboarding wizard with the group invitation pre-loaded.
 */

export interface RouterInviteDeepLink {
  token: string;
  url: string;
}

const TOKEN_PATTERN = /^[A-Za-z0-9_-]{6,100}$/;

export function parseRouterInviteLink(raw: string): RouterInviteDeepLink | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  try {
    const parsed = new URL(trimmed);
    const protocol = parsed.protocol.toLowerCase();

    if (protocol === "router:") {
      // router://invite/<token> or router://invite?token=<token>
      const host = parsed.hostname.toLowerCase();
      const parts = parsed.pathname.split("/").filter(Boolean);
      let candidate: string | null = null;
      if (host === "invite") {
        candidate = parts[0] ? decodeURIComponent(parts[0]) : parsed.searchParams.get("token");
      } else if (parts[0]?.toLowerCase() === "invite" && parts[1]) {
        candidate = decodeURIComponent(parts[1]);
      }
      if (candidate && TOKEN_PATTERN.test(candidate)) {
        return { token: candidate, url: trimmed };
      }
      return null;
    }

    if (protocol === "https:" && parsed.pathname === "/join") {
      const candidate = parsed.searchParams.get("channelinvite");
      if (candidate && TOKEN_PATTERN.test(candidate)) {
        return { token: candidate, url: trimmed };
      }
    }
  } catch {
    return null;
  }

  return null;
}

export function parseRouterInviteLinkFromArgv(argv: readonly string[]): RouterInviteDeepLink | null {
  for (const arg of argv) {
    const match = parseRouterInviteLink(arg);
    if (match) return match;
  }
  return null;
}

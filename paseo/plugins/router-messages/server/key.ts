import {
  DEFAULT_ROUTER_URL,
  KEY_PATTERN,
  loadActiveRouterKey,
  readStoredProfileSync,
  toPublicProfile,
} from "./credentials.js";

/**
 * Where the person's Router key comes from, on the machine that runs this plugin's server.
 *
 * Delegates to `credentials.ts`, which supports:
 * - `ROUTER_KEY_FILE` (explicit protected file)
 * - `~/.router/credentials.json` (cross-platform Router desktop onboarding store)
 * - legacy Windows DPAPI `~/.config/router/credentials.json` (`save-key.ps1`)
 * - single `~/.router/accounts/<handle>/router-key` (`agent-setup.mjs`)
 *
 * The key is kept in server memory, sent only to the Router, and never returned, logged,
 * or put in an error message.
 */
export type KeyLoader = () => Promise<string>;
export { KEY_PATTERN };
export const DEFAULT_BASE = DEFAULT_ROUTER_URL;

export class KeyProblem extends Error {}

export function defaultKeyLoader(): KeyLoader {
  return async () => {
    const key = await loadActiveRouterKey();
    if (!key) {
      throw new KeyProblem("No Router account is connected yet. Finish setup in Router to get started.");
    }
    return key;
  };
}

/** The Router's address: ROUTER_BASE_URL, else the one saved with the account, else the public Router. */
export function savedBaseUrl(): string {
  return toPublicProfile(readStoredProfileSync()).baseUrl;
}

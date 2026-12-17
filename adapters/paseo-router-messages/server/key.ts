import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Where the person's Router key comes from, on the machine that runs this plugin's server.
 *
 * - `ROUTER_KEY_FILE`: a protected plain-text file holding only the key (any platform).
 * - Otherwise, on Windows: `~/.config/router/credentials.json`, written by `save-key.ps1`, with the key
 *   encrypted for this Windows user (DPAPI). It is decrypted with one PowerShell call.
 *
 * The key is kept in the server's memory, sent only to the Router, and never returned, logged or put in
 * an error message.
 */
export type KeyLoader = () => Promise<string>;
export const KEY_PATTERN = /^[A-Za-z0-9_-]{32,64}$/;
export const DEFAULT_BASE = "https://router.teleport.computer";

export class KeyProblem extends Error {}

export const credentialsPath = () => process.env.ROUTER_CREDENTIALS || path.join(os.homedir(), ".config", "router", "credentials.json");

/** PowerShell decrypts the saved key and writes it to stdout, which only this process reads. */
const DECRYPT = "$ErrorActionPreference='Stop';$r=Get-Content -LiteralPath $env:ROUTER_CREDENTIALS -Raw|ConvertFrom-Json;[Console]::Out.Write(([pscredential]::new('router',($r.router_key|ConvertTo-SecureString))).GetNetworkCredential().Password)";

export function defaultKeyLoader(): KeyLoader {
  const keyFile = process.env.ROUTER_KEY_FILE;
  if (keyFile) return async () => {
    let key: string;
    try { key = (await fs.promises.readFile(keyFile, "utf8")).trim(); }
    catch { throw new KeyProblem("The Router key file named by ROUTER_KEY_FILE can't be read."); }
    if (!KEY_PATTERN.test(key)) throw new KeyProblem("The file named by ROUTER_KEY_FILE doesn't hold a Router key.");
    return key;
  };
  const file = credentialsPath();
  const decryptOnce = () => new Promise<string>((resolve, reject) => {
    execFile("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", DECRYPT],
      { env: { ...process.env, ROUTER_CREDENTIALS: file }, windowsHide: true, timeout: 30_000, maxBuffer: 64 * 1024 }, (error, stdout) => {
        const key = String(stdout ?? "").trim();
        // PowerShell's own output and errors are never passed on.
        if (error || !KEY_PATTERN.test(key)) reject(new KeyProblem("Couldn't decrypt the saved Router key. Save it again with save-key.ps1."));
        else resolve(key);
      });
  });
  return async () => {
    if (process.platform !== "win32" || !fs.existsSync(file)) {
      throw new KeyProblem("No Router key is saved on this machine. Set ROUTER_KEY_FILE to a protected file holding your key.");
    }
    try {
      return await decryptOnce();
    } catch {
      // One short retry guards against transient PowerShell startup/DPAPI hiccups during plugin reload.
      await new Promise(resolve => setTimeout(resolve, 400));
      return await decryptOnce();
    }
  };
}

/** The Router's address: ROUTER_BASE_URL, else the one saved with the key, else the public Router. HTTPS only. */
export function savedBaseUrl(file = credentialsPath()): string {
  const valid = (value: unknown) => typeof value === "string" && /^https:\/\/[a-z0-9.-]+(:\d+)?\/?$/i.test(value) ? value.replace(/\/$/, "") : undefined;
  const fromEnv = valid(process.env.ROUTER_BASE_URL);
  if (fromEnv) return fromEnv;
  try { return valid(JSON.parse(fs.readFileSync(file, "utf8"))?.base_url) ?? DEFAULT_BASE; } catch { return DEFAULT_BASE; }
}

import { chromium } from "@playwright/test";
import { readFile, stat, mkdir } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";

/**
 * READ-ONLY: runs James's desktop app (a copy of its web files from the Mac, with the renderer script
 * swapped for the one given) in Chromium against Tulip's Paseo daemon. Opens workspace A, opens the
 * Router tab in its right-hand column, switches to workspace B, and reports what B's right-hand column
 * shows. Types nothing, sends nothing.
 *
 * Usage: node tests/mac-app-check.mjs <app-dist dir> <renderer script> <daemon url> <server id> <workspace A> <workspace B> <screenshot dir>
 */
const [appDist, rendererPath, daemonUrl, serverId, workspaceA, workspaceB, out] = process.argv.slice(2);
if (!out) throw new Error("Usage: node tests/mac-app-check.mjs <app-dist> <renderer> <daemon url> <server id> <workspace A> <workspace B> <dir>");
await mkdir(out, { recursive: true });
const root = resolve(appDist);
const daemon = new URL(daemonUrl);
const config = { listen: daemon.host, useTls: daemon.protocol === "https:", label: "tulip" };
const html = (await readFile(resolve(root, "index.html"), "utf8"))
  .replace(/\/_expo\/static\/js\/web\/index-workspace-threads-[a-f0-9]+\.js/, "/_expo/static/js/web/index-workspace-threads-under-test.js")
  .replace("</head>", `<script>window.__PASEO_INITIAL_DAEMON_CONNECTION__=${JSON.stringify(config)}</script></head>`);
const types = { ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".woff2": "font/woff2", ".ttf": "font/ttf", ".ico": "image/x-icon" };

const browser = await chromium.launch({ headless: true });
const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
const errors = [];
page.on("pageerror", error => errors.push(error.message.slice(0, 300)));
await page.route("**/*", async route => {
  const request = route.request(), url = new URL(request.url());
  if (url.origin !== daemon.origin) return route.continue();
  if (request.resourceType() === "document") return route.fulfill({ contentType: "text/html", body: html });
  if (url.pathname === "/_expo/static/js/web/index-workspace-threads-under-test.js") return route.fulfill({ path: resolve(rendererPath), contentType: "text/javascript" });
  const file = resolve(root, `.${decodeURIComponent(url.pathname)}`);
  if (!file.startsWith(`${root}${sep}`) || !(await stat(file).catch(() => null))?.isFile()) return route.continue();
  return route.fulfill({ path: file, contentType: types[extname(file)] ?? "application/octet-stream" });
});
const report = { steps: [] };
const explorerTabs = async () => page.evaluate(() => [...document.querySelectorAll('[role="tab"]')].map(tab => (tab.getAttribute("aria-label") || tab.textContent || "").trim()).filter(Boolean).slice(0, 30));
try {
  await page.goto(daemon.origin);
  await page.waitForTimeout(6000);
  await page.goto(new URL(`/h/${serverId}/workspace/${workspaceA}`, daemon.origin).toString());
  await page.waitForTimeout(8000);
  report.steps.push("workspace A");
  report.tabsA = await explorerTabs();
  await page.screenshot({ path: `${out}/a-before.png` });
  const button = page.getByRole("button", { name: /^Router(:| messages)/ }).first();
  if (await button.count()) { await button.click(); report.steps.push("header button"); }
  else { await page.keyboard.press("Control+K"); await page.waitForTimeout(800); await page.keyboard.type("Open Router messages"); await page.waitForTimeout(1200); await page.keyboard.press("Enter"); report.steps.push("command"); }
  await page.getByTestId("router-messages").first().waitFor({ timeout: 30_000 });
  await page.waitForTimeout(3000);
  report.routerVisibleA = await page.getByTestId("router-messages").first().isVisible();
  await page.screenshot({ path: `${out}/a-router.png` });
  await page.goto(new URL(`/h/${serverId}/workspace/${workspaceB}`, daemon.origin).toString());
  await page.waitForTimeout(8000);
  report.steps.push("workspace B");
  report.tabsB = await explorerTabs();
  report.routerVisibleB = (await page.getByTestId("router-messages").count()) ? await page.getByTestId("router-messages").first().isVisible() : false;
  await page.screenshot({ path: `${out}/b.png` });
} catch (error) {
  report.error = String(error).slice(0, 400);
  await page.screenshot({ path: `${out}/failure.png` }).catch(() => {});
} finally {
  report.errors = errors.slice(0, 5);
  console.log(JSON.stringify(report));
  await browser.close();
}

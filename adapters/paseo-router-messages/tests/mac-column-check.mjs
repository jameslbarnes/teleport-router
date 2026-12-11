import { chromium } from "@playwright/test";
import { readFile, stat, mkdir } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";

/**
 * READ-ONLY check of the "one Router column" app change: James's desktop app (web files copied from his
 * Mac, renderer script swapped for the one under test) in Chromium against Tulip's Paseo daemon.
 * Types nothing into any chat and sends nothing; it only opens, hides and closes the right-hand column.
 *
 * Usage: node tests/mac-column-check.mjs <app-dist> <renderer> <daemon url> <server id> <out dir> <workspace>...
 * (at least 5 workspaces: A, B, C, D, E)
 */
const [appDist, rendererPath, daemonUrl, serverId, out, ...workspaces] = process.argv.slice(2);
if (workspaces.length < 5) throw new Error("Usage: node tests/mac-column-check.mjs <app-dist> <renderer> <daemon url> <server id> <out> <A> <B> <C> <D> <E>");
const [A, B, C, D, E] = workspaces;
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
const errors = [], warnings = [];
page.on("pageerror", error => errors.push(error.message.slice(0, 300)));
page.on("console", message => { if (/router-column/.test(message.text())) warnings.push(message.text().slice(0, 300)); });
await page.route("**/*", async route => {
  const request = route.request(), url = new URL(request.url());
  if (url.origin !== daemon.origin) return route.continue();
  if (request.resourceType() === "document") return route.fulfill({ contentType: "text/html", body: html });
  if (url.pathname === "/_expo/static/js/web/index-workspace-threads-under-test.js") return route.fulfill({ path: resolve(rendererPath), contentType: "text/javascript" });
  const file = resolve(root, `.${decodeURIComponent(url.pathname)}`);
  if (!file.startsWith(`${root}${sep}`) || !(await stat(file).catch(() => null))?.isFile()) return route.continue();
  return route.fulfill({ path: file, contentType: types[extname(file)] ?? "application/octet-stream" });
});

const report = { steps: [], debug: [] };
// "Showing" means the column is open with the Router tab selected, as the column itself reports it
// (a panel switched away from can stay drawn underneath, so visibility alone would mislead).
const routerShowing = async () => {
  const seen = await page.evaluate(() => window.__routerColumn ? { ...window.__routerColumn.remembered(), explorer: window.__routerColumn.explorer() } : null).catch(() => null);
  report.debug.push(seen);
  if (seen?.explorer) return !seen.explorer.hidden && /router-messages/.test(seen.explorer.focused ?? "");
  const panel = page.getByTestId("router-messages");
  for (let i = 0, n = await panel.count(); i < n; i++) if (await panel.nth(i).isVisible()) return true;
  return false;
};
const go = async (workspace, label) => {
  await page.goto(new URL(`/h/${serverId}/workspace/${workspace}`, daemon.origin).toString());
  await page.waitForTimeout(8000);
  report.steps.push(`${label}: router ${await routerShowing() ? "showing" : "not showing"}`);
  await page.screenshot({ path: `${out}/${label}.png` });
};
// In-app navigation: the app's own router, no page reload.
const goInApp = async (workspace, label) => {
  await page.evaluate(path => { window.history.pushState(null, "", path); window.dispatchEvent(new PopStateEvent("popstate")); }, `/h/${serverId}/workspace/${workspace}`);
  await page.waitForTimeout(6000);
  report.steps.push(`${label} (in app): router ${await routerShowing() ? "showing" : "not showing"}`);
  await page.screenshot({ path: `${out}/${label}.png` });
};
const toggleColumn = async label => {
  const toggle = page.getByRole("button", { name: /explorer|right sidebar|toggle.*sidebar/i }).last();
  report.steps.push(`${label}: toggle "${await toggle.getAttribute("aria-label").catch(() => "?")}"`);
  await toggle.click();
  await page.waitForTimeout(1500);
};
try {
  await page.goto(daemon.origin);
  await page.waitForTimeout(6000);
  await go(A, "A-start");
  const button = page.getByRole("button", { name: /^Router(:| messages)/ }).first();
  if (await button.count()) await button.click(); else throw new Error("No Router header button in A");
  await page.getByTestId("router-messages").first().waitFor({ timeout: 30_000 });
  await page.waitForTimeout(2000);
  report.steps.push(`A after opening: router ${await routerShowing() ? "showing" : "not showing"}`);
  await goInApp(B, "B");
  await go(C, "C");
  report.headerButtons = await page.evaluate(() => [...document.querySelectorAll('[role="button"][aria-label]')].map(b => b.getAttribute("aria-label")).filter(l => /explorer|sidebar|panel/i.test(l)).slice(0, 12));
  await toggleColumn("C hide");
  report.steps.push(`C after hide: router ${await routerShowing() ? "showing" : "not showing"}`);
  await goInApp(D, "D");
  await toggleColumn("D show");
  report.steps.push(`D after show: router ${await routerShowing() ? "showing" : "not showing"}`);
  // The right-hand column's tab cards (test ids workspace-tab-<tab id>), clicked where they are on screen.
  // The column's tab strip scrolls sideways: bring the card into view before clicking it.
  const cardBox = (testid, inner) => page.evaluate(({ testid, inner }) => {
    const card = [...document.querySelectorAll(`[data-testid="${testid}"]`)].find(el => { const b = el.getBoundingClientRect(); return b.left > 1270 && b.width > 0; });
    if (!card) return null;
    card.scrollIntoView({ block: "nearest", inline: "center" });
    // A card's own buttons (Close) can sit beside it in the DOM: look in its parent, within its width.
    const cb = card.getBoundingClientRect();
    const target = inner ? [...(card.parentElement ?? card).querySelectorAll("[aria-label]")].find(el => { const b = el.getBoundingClientRect(); return el.getAttribute("aria-label") === inner && b.left >= cb.left - 1 && b.right <= cb.right + 1; }) : card;
    if (!target) return null;
    const b = target.getBoundingClientRect();
    return { x: b.left + b.width / 2, y: b.top + b.height / 2 };
  }, { testid, inner });
  const ROUTER_CARD = "workspace-tab-plugin_workspace_15_router-messages_8_messages";
  // Picking Files in D holds in D only.
  const files = await cardBox("workspace-tab-files");
  if (files) { await page.mouse.click(files.x, files.y); await page.waitForTimeout(1500); report.steps.push(`D after picking Files: router ${await routerShowing() ? "showing" : "not showing"}`); }
  else report.steps.push("D: no Files card found");
  await goInApp(E, "E");
  await goInApp(D, "D again, Files kept");
  // Closing the Router tab in E: other workspaces close it too when you get there.
  await goInApp(E, "E again");
  const card = await cardBox(ROUTER_CARD);
  if (card) {
    await page.mouse.move(card.x, card.y); await page.waitForTimeout(600);
    const close = await cardBox(ROUTER_CARD, "Close");
    if (close) { await page.mouse.click(close.x, close.y); await page.waitForTimeout(1500); report.steps.push(`E after closing Router: router ${await routerShowing() ? "showing" : "not showing"}`); }
    else report.steps.push("E: no Close button on the Router card");
  } else report.steps.push("E: no Router card found");
  await goInApp(B, "B after close");
  report.routerCardInB = !!(await cardBox(ROUTER_CARD));
  // Opening Router again (Command Center, which works in any workspace) brings it back everywhere.
  await page.keyboard.press("Control+K"); await page.waitForTimeout(800);
  await page.keyboard.type("Open Router messages"); await page.waitForTimeout(1200);
  await page.keyboard.press("Enter"); await page.waitForTimeout(2500);
  report.steps.push(`B after reopening: router ${await routerShowing() ? "showing" : "not showing"}`);
  await goInApp(C, "C after reopening");
  report.state = await page.evaluate(() => ({ state: localStorage.getItem("router-column.state"), closed: localStorage.getItem("router-column.closed") }));
} catch (error) {
  report.error = String(error).slice(0, 400);
  await page.screenshot({ path: `${out}/failure.png` }).catch(() => {});
} finally {
  report.errors = errors.slice(0, 5);
  report.warnings = warnings.slice(0, 5);
  console.log(JSON.stringify(report, null, 1));
  await browser.close();
}

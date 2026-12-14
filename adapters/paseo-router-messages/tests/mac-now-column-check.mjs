import { chromium } from "@playwright/test";
import { readFile, stat, mkdir } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";

/**
 * READ-ONLY check of the Router column on plugin pages such as Now: James's desktop app (web files copied
 * from his Mac, renderer script swapped for the one under test) in Chromium against Tulip's Paseo daemon.
 * Types nothing into any chat, presses none of Now's own keys and sends nothing; it only opens, hides,
 * resizes and closes the right-hand column, in a fresh browser profile (nothing saved on the Mac).
 *
 * Usage: node tests/mac-now-column-check.mjs <app-dist> <renderer> <daemon url> <server id> <out dir> <workspace A> <workspace B>
 */
const [appDist, rendererPath, daemonUrl, serverId, out, A, B] = process.argv.slice(2);
if (!B) throw new Error("Usage: node tests/mac-now-column-check.mjs <app-dist> <renderer> <daemon url> <server id> <out> <A> <B>");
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
page.on("console", message => { if (/router-column|router-now/i.test(message.text()) || message.type() === "error") warnings.push(message.text().slice(0, 300)); });
await page.route("**/*", async route => {
  const request = route.request(), url = new URL(request.url());
  if (url.origin !== daemon.origin) return route.continue();
  if (request.resourceType() === "document") return route.fulfill({ contentType: "text/html", body: html });
  if (url.pathname === "/_expo/static/js/web/index-workspace-threads-under-test.js") return route.fulfill({ path: resolve(rendererPath), contentType: "text/javascript" });
  const file = resolve(root, `.${decodeURIComponent(url.pathname)}`);
  if (!file.startsWith(`${root}${sep}`) || !(await stat(file).catch(() => null))?.isFile()) return route.continue();
  return route.fulfill({ path: file, contentType: types[extname(file)] ?? "application/octet-stream" });
});

const report = { steps: [], checks: [], debug: [] };
const check = (name, ok, detail) => report.checks.push(`${ok ? "PASS" : "FAIL"} ${name}${detail === undefined ? "" : `: ${typeof detail === "string" ? detail : JSON.stringify(detail)}`}`);
const remembered = () => page.evaluate(() => window.__routerColumn ? { ...window.__routerColumn.remembered(), explorer: window.__routerColumn.explorer() } : null).catch(() => null);
const shot = label => page.screenshot({ path: `${out}/${label.replace(/[^a-z0-9 ,.-]+/gi, "_")}.png` });
// In a workspace: the column is open with the Router tab selected, as the column itself reports it.
const workspaceRouterShowing = async () => {
  const seen = await remembered();
  report.debug.push(seen);
  return !!seen?.explorer && !seen.explorer.hidden && /router-messages/.test(seen.explorer.focused ?? "");
};
// On a plugin page: the Router column and the Router panel inside it are drawn.
const nowColumn = async () => {
  const column = page.getByTestId("router-now-column");
  if (!(await column.count()) || !(await column.first().isVisible())) return null;
  const box = await column.first().boundingBox();
  const panel = column.first().getByTestId("router-messages");
  const panelVisible = (await panel.count()) > 0 && await panel.first().isVisible();
  return { x: Math.round(box.x), width: Math.round(box.width), panelVisible };
};
// The Router panel's width in a workspace (the visible one in the right-hand column).
const workspacePanelWidth = () => page.evaluate(() => {
  const panels = [...document.querySelectorAll('[data-testid="router-messages"]')].map(el => el.getBoundingClientRect()).filter(b => b.width > 0 && b.left > 900);
  return panels.length ? Math.round(panels[0].width) : null;
});
const goInApp = async (path, label, wait = 6000) => {
  await page.evaluate(target => { window.history.pushState(null, "", target); window.dispatchEvent(new PopStateEvent("popstate")); }, path);
  await page.waitForTimeout(wait);
  report.steps.push(`${label}: ${new URL(page.url()).pathname}`);
};
const toWorkspace = id => `/h/${serverId}/workspace/${id}`;
const toggleExplorer = async label => {
  const toggle = page.getByRole("button", { name: /explorer|right sidebar|toggle.*sidebar/i }).last();
  report.steps.push(`${label}: toggle "${await toggle.getAttribute("aria-label").catch(() => "?")}"`);
  await toggle.click();
  await page.waitForTimeout(1500);
};

try {
  await page.goto(daemon.origin);
  await page.waitForTimeout(6000);
  await page.goto(new URL(toWorkspace(A), daemon.origin).toString());
  await page.waitForTimeout(8000);
  const button = page.getByRole("button", { name: /^Router(:| messages)/ }).first();
  if (await button.count()) await button.click(); else throw new Error("No Router header button in A");
  await page.getByTestId("router-messages").first().waitFor({ timeout: 30_000 });
  await page.waitForTimeout(2000);
  check("A: Router column showing after opening", await workspaceRouterShowing());
  const widthA = await workspacePanelWidth();
  report.steps.push(`A panel width ${widthA}`);
  await shot("1 A with Router");

  // Open Now from the left sidebar, as James does.
  const nowLink = page.getByText("Now", { exact: true }).first();
  if (await nowLink.count()) { await nowLink.click(); await page.waitForTimeout(6000); }
  let nowPath = new URL(page.url()).pathname;
  if (!/\/plugin\//.test(nowPath)) { await goInApp(`/h/${serverId}/plugin/paseo-kanban/surface/board`, "Now by address"); nowPath = new URL(page.url()).pathname; }
  report.steps.push(`Now at ${nowPath}`);
  const title = await page.getByTestId("plugin-surface-title").first().textContent().catch(() => null);
  check("Now page open", /\/plugin\//.test(nowPath), title);
  let column = await nowColumn();
  check("Now: Router column showing", !!column?.panelVisible, column);
  check("Now: column right-aligned", !!column && column.x + column.width >= 1598, column);
  const state1 = await remembered();
  check("Now: column width matches the workspace column", !!column && Math.abs(column.width - (state1?.rec?.width ?? 320)) <= 2, { column: column?.width, rec: state1?.rec?.width, workspacePanel: widthA });
  const pageBox = await page.getByTestId("plugin-surface-title").first().boundingBox().catch(() => null);
  check("Now: page title left of the column", !!pageBox && !!column && pageBox.x + pageBox.width < column.x, pageBox);
  await shot("2 Now with Router");

  // Hide with the header button; the workspace column is hidden too.
  const hide = page.getByRole("button", { name: "Hide Router" });
  check("Now: header has Hide Router", (await hide.count()) === 1);
  await hide.first().click();
  await page.waitForTimeout(1500);
  column = await nowColumn();
  check("Now: hidden after Hide Router", !column);
  check("record says hidden", (await remembered())?.rec?.shown === false, (await remembered())?.rec);
  check("Now: header now has Show Router", (await page.getByRole("button", { name: "Show Router" }).count()) === 1);
  const titleAfter = await page.getByTestId("plugin-surface-title").first().textContent().catch(() => null);
  check("Now: page still there after hiding", titleAfter === title, titleAfter);
  await shot("3 Now hidden");
  await goInApp(toWorkspace(A), "A after hiding on Now");
  check("A: column hidden after hiding on Now", !(await workspaceRouterShowing()));
  await shot("4 A hidden");

  // Show in the workspace; Now shows it again.
  await toggleExplorer("A show");
  check("A: Router showing after Show", await workspaceRouterShowing());
  await goInApp(nowPath, "Now again");
  column = await nowColumn();
  check("Now: showing again after showing in A", !!column?.panelVisible, column);

  // Cmd+E (Ctrl+E here, off the Mac) hides and shows it on Now.
  await page.mouse.click(700, 500);
  await page.keyboard.press("Control+E");
  await page.waitForTimeout(1200);
  check("Now: Ctrl+E hides", !(await nowColumn()));
  await page.keyboard.press("Control+E");
  await page.waitForTimeout(1500);
  column = await nowColumn();
  check("Now: Ctrl+E shows", !!column?.panelVisible, column);

  // Resize by dragging the column's left edge 120 px to the left.
  const handle = page.getByTestId("router-now-column").first().getByTestId("workspace-explorer-sidebar-resize-handle");
  const handleBox = (await handle.count()) ? await handle.first().boundingBox() : null;
  check("Now: resize handle present", !!handleBox, handleBox);
  const before = column?.width ?? 0;
  if (handleBox) {
    const x = handleBox.x + handleBox.width / 2, y = handleBox.y + handleBox.height / 2;
    await page.mouse.move(x, y); await page.mouse.down();
    for (let i = 1; i <= 12; i++) { await page.mouse.move(x - 10 * i, y); await page.waitForTimeout(30); }
    await page.mouse.up();
    await page.waitForTimeout(1500);
  }
  column = await nowColumn();
  const state2 = await remembered();
  check("Now: column wider after dragging", !!column && column.width >= before + 100, { before, after: column?.width, rec: state2?.rec?.width });
  check("record has the new width", !!column && Math.abs((state2?.rec?.width ?? 0) - column.width) <= 2, state2?.rec);
  await shot("5 Now resized");
  await goInApp(toWorkspace(A), "A after resizing on Now");
  const widthA2 = await workspacePanelWidth();
  check("A: workspace column took the new width", widthA !== null && widthA2 !== null && Math.abs((widthA2 - widthA) - ((column?.width ?? 0) - before)) <= 4, { before: widthA, after: widthA2 });
  await shot("6 A resized");

  // Close the Router tab in A: Now no longer shows it; Show Router on Now brings it back everywhere.
  const ROUTER_CARD = "workspace-tab-plugin_workspace_15_router-messages_8_messages";
  const cardBox = (testid, inner) => page.evaluate(({ testid, inner }) => {
    const card = [...document.querySelectorAll(`[data-testid="${testid}"]`)].find(el => { const b = el.getBoundingClientRect(); return b.left > 900 && b.width > 0; });
    if (!card) return null;
    card.scrollIntoView({ block: "nearest", inline: "center" });
    const cb = card.getBoundingClientRect();
    const target = inner ? [...(card.parentElement ?? card).querySelectorAll("[aria-label]")].find(el => { const b = el.getBoundingClientRect(); return el.getAttribute("aria-label") === inner && b.left >= cb.left - 1 && b.right <= cb.right + 1; }) : card;
    if (!target) return null;
    const b = target.getBoundingClientRect();
    return { x: b.left + b.width / 2, y: b.top + b.height / 2 };
  }, { testid, inner });
  const card = await cardBox(ROUTER_CARD);
  if (card) {
    await page.mouse.move(card.x, card.y); await page.waitForTimeout(600);
    const close = await cardBox(ROUTER_CARD, "Close");
    if (close) { await page.mouse.click(close.x, close.y); await page.waitForTimeout(1500); }
    check("A: Router tab closed", !!close && !(await workspaceRouterShowing()));
  } else check("A: Router card found", false);
  await goInApp(nowPath, "Now after closing in A");
  check("Now: no column after closing the tab", !(await nowColumn()));
  const show = page.getByRole("button", { name: "Show Router" });
  check("Now: header offers Show Router", (await show.count()) === 1);
  await shot("7 Now after close");
  if (await show.count()) { await show.first().click(); await page.waitForTimeout(2000); }
  column = await nowColumn();
  check("Now: Show Router brings it back", !!column?.panelVisible, column);
  check("closed mark cleared", (await remembered())?.closed === false, await remembered());
  await goInApp(toWorkspace(B), "B after reopening on Now");
  check("B: Router showing after reopening on Now", await workspaceRouterShowing());
  await goInApp(toWorkspace(A), "A after reopening on Now");
  check("A: Router tab back after reopening on Now", await workspaceRouterShowing());
  await shot("8 A after reopening");
  report.state = await page.evaluate(() => ({ state: localStorage.getItem("router-column.state"), closed: localStorage.getItem("router-column.closed") }));
} catch (error) {
  report.error = String(error).slice(0, 400);
  await page.screenshot({ path: `${out}/failure.png` }).catch(() => {});
} finally {
  report.errors = errors.slice(0, 8);
  report.warnings = warnings.slice(0, 8);
  report.debug = report.debug.slice(-3);
  report.summary = `${report.checks.filter(c => c.startsWith("PASS")).length} passed, ${report.checks.filter(c => c.startsWith("FAIL")).length} failed`;
  console.log(JSON.stringify(report, null, 1));
  await browser.close();
}

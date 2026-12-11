import { chromium } from "@playwright/test";
import { readFile, stat, mkdir } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";

/**
 * READ-ONLY check that the right-hand column holds Router only: James's desktop app (Mac web files + the
 * renderer under test) in Chromium against Tulip's Paseo daemon, fresh browser profile. The tab layout lives
 * in this browser's own storage, so the simulated tab opens below change nothing on the daemon or the Mac.
 * Types nothing, opens no chat, terminal or browser tab.
 * Usage: node tests/mac-column-only-check.mjs <app-dist> <renderer> <daemon url> <server id> <out> <A> <B>
 */
const [appDist, rendererPath, daemonUrl, serverId, out, A, B] = process.argv.slice(2);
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

const report = { checks: [], states: [] };
const check = (name, ok, detail) => report.checks.push(`${ok ? "PASS" : "FAIL"} ${name}${detail === undefined ? "" : `: ${JSON.stringify(detail)}`}`);
const shot = label => page.screenshot({ path: `${out}/${label.replace(/[^a-z0-9 ,.-]+/gi, "_")}.png` });
const goInApp = async (path, wait = 6000) => {
  await page.evaluate(target => { window.history.pushState(null, "", target); window.dispatchEvent(new PopStateEvent("popstate")); }, path);
  await page.waitForTimeout(wait);
};
const toggleExplorer = async () => {
  const buttons = page.getByRole("button", { name: /^(Close|Open) Explorer sidebar$/ });
  for (let i = 0, n = await buttons.count(); i < n; i++) {
    const button = buttons.nth(i);
    if (!(await button.isVisible())) continue;
    report.toggles = [...(report.toggles ?? []), await button.getAttribute("aria-label")];
    await button.click();
    await page.waitForTimeout(1800);
    return;
  }
  report.toggles = [...(report.toggles ?? []), "no visible Explorer toggle"];
};

// The layout as the store has it: every pane's tabs by kind, which pane is the column, what is selected.
const state = label => page.evaluate(label => {
  const store = window.__r?.(3391)?.useWorkspaceLayoutStore;
  if (!store) return { label, error: "no layout store" };
  const s = store.getState(), key = window.__routerColumn?.remembered?.().active;
  const layout = key && s.layoutByWorkspace[key];
  if (!layout) return { label, key, error: "no layout" };
  const explorerId = s.explorerSidebarPaneIdByWorkspace[key];
  const panes = [];
  (function walk(n) { if (!n) return; if (n.kind === "pane") panes.push(n.pane); else n.group?.children.forEach(walk); })(layout.root);
  const describe = t => t.target.kind === "plugin" ? `plugin:${t.target.pluginId}/${t.target.panelId}` : t.target.kind;
  const column = panes.find(p => p.id === explorerId);
  const others = panes.filter(p => p.id !== explorerId);
  return { label, key, focusedPaneId: layout.focusedPaneId,
    column: column ? { id: column.id, hidden: !!column.hidden, tabs: column.tabs.map(describe), selected: describe(column.tabs.find(t => t.tabId === column.focusedTabId) ?? { target: { kind: "none" } }) } : null,
    middle: others.map(p => ({ id: p.id, tabs: p.tabs.map(describe), selected: describe(p.tabs.find(t => t.tabId === p.focusedTabId) ?? { target: { kind: "none" } }) })) };
}, label);
// What is on screen in the column: the thin bar, any tab cards, the Router panel.
const screen = () => page.evaluate(() => {
  const r = el => { const b = el.getBoundingClientRect(); return { l: Math.round(b.left), t: Math.round(b.top), w: Math.round(b.width), h: Math.round(b.height) }; };
  const visible = el => el.getClientRects().length && el.getBoundingClientRect().width > 0;
  const edge = [...document.querySelectorAll('[data-testid="workspace-explorer-sidebar-resize-handle"]')].find(visible);
  const bar = [...document.querySelectorAll('[data-testid="router-column-bar"]')].find(visible);
  const panel = [...document.querySelectorAll('[data-testid="router-messages"]')].find(visible);
  const left = edge ? edge.getBoundingClientRect().left : Infinity;
  // Tab cards actually showing inside the column: the middle's own tab row can run on behind the column,
  // clipped, so a card counts only if it is the element on screen at its own centre.
  const showing = el => { const b = el.getBoundingClientRect(), x = b.left + b.width / 2, y = b.top + b.height / 2; const hit = document.elementFromPoint(x, y); return x >= left && !!hit && (el === hit || el.contains(hit)); };
  const cards = [...document.querySelectorAll('[data-testid^="workspace-tab"]')].filter(el => visible(el) && showing(el)).map(el => el.dataset.testid);
  const slot = document.querySelector('[data-testid="thread-composer-slot"]');
  const closeButton = [...document.querySelectorAll('[aria-label="Close Explorer sidebar"]')].find(visible);
  return { edge: edge ? r(edge) : null, bar: bar ? r(bar) : null, panel: panel ? r(panel) : null, cards, slotRight: slot ? Math.round(slot.getBoundingClientRect().right) : null,
    closeButton: closeButton ? r(closeButton) : null };
});
const onlyRouter = S => !!S.column && S.column.tabs.length === 1 && S.column.tabs[0] === "plugin:router-messages/messages";
// Open a tab into the column through the app's own store action, as the app itself would.
const openInColumn = (target, intent) => page.evaluate(({ target, intent }) => {
  const s = window.__r(3391).useWorkspaceLayoutStore.getState(), key = window.__routerColumn.remembered().active;
  return s.openTab({ workspaceKey: key, target, intent, placement: { mode: "pane", paneId: s.explorerSidebarPaneIdByWorkspace[key] } });
}, { target, intent });

try {
  await page.goto(daemon.origin);
  await page.waitForTimeout(6000);
  await page.goto(new URL(`/h/${serverId}/workspace/${A}`, daemon.origin).toString());
  await page.waitForTimeout(8000);
  const button = page.getByRole("button", { name: /^Router(:| messages)/ }).first();
  if (await button.count()) await button.click();
  await page.getByTestId("router-messages").first().waitFor({ timeout: 30_000 });
  await page.waitForTimeout(2500);

  let S = await state("A opened"); report.states.push(S);
  let D = await screen(); report.screenA = D;
  check("A: the column holds Router only", onlyRouter(S), S.column);
  check("A: no tab cards in the column", D.cards.length === 0, D.cards);
  check("A: thin bar about 36 px tall above Router", !!D.bar && Math.abs(D.bar.h - 36) <= 2 && !!D.panel && D.panel.t >= D.bar.t + D.bar.h - 1, { bar: D.bar, panelTop: D.panel?.t });
  check("A: message box still stops at the column", !!D.edge && D.slotRight !== null && Math.abs(D.slotRight - D.edge.l) <= 3, { slotRight: D.slotRight, edge: D.edge?.l });
  report.closeButtonA = D.closeButton;
  await shot("1 A");

  await toggleExplorer();
  S = await state("A hidden"); report.states.push(S);
  check("A hidden: column hidden, still Router only", !!S.column?.hidden && onlyRouter(S), S.column);
  await toggleExplorer();
  S = await state("A shown again"); D = await screen(); report.states.push(S);
  check("A shown again: Router only, bar back", !S.column?.hidden && onlyRouter(S) && !!D.bar && D.cards.length === 0, { column: S.column, bar: D.bar, cards: D.cards });

  // Files opened into the column (as "reveal in files" would): closed again.
  const middleBefore = S.middle.map(p => p.selected);
  await openInColumn({ kind: "files" }, "reveal");
  await page.waitForTimeout(1200);
  S = await state("after Files opened into the column"); report.states.push(S);
  check("Files opened into the column is closed, Router selected", onlyRouter(S) && S.column.selected === "plugin:router-messages/messages", S.column);

  // A pull request added in the background (as the app's automatic pull-request tab does): closed.
  await openInColumn({ kind: "pull_request" }, "background");
  await page.waitForTimeout(1200);
  S = await state("after background pull request"); report.states.push(S);
  check("Background pull request is closed, middle unchanged", onlyRouter(S) && !S.middle.some(p => p.tabs.includes("pull_request")) && JSON.stringify(S.middle.map(p => p.selected)) === JSON.stringify(middleBefore), { column: S.column, middle: S.middle });

  // A pull request opened on purpose (it arrives selected): moves to the middle and is selected there.
  await openInColumn({ kind: "pull_request" }, "reveal");
  await page.waitForTimeout(1500);
  S = await state("after revealed pull request"); D = await screen(); report.states.push(S);
  const prPane = S.middle.find(p => p.tabs.includes("pull_request"));
  check("Revealed pull request moves to the middle and is selected", onlyRouter(S) && !!prPane && prPane.selected === "pull_request" && S.focusedPaneId === prPane.id, { column: S.column, middle: S.middle, focusedPaneId: S.focusedPaneId });
  check("Column still shows Router with the thin bar", !!D.bar && D.cards.length === 0 && !!D.panel, { bar: D.bar, cards: D.cards });
  await shot("2 A pull request in the middle");

  await goInApp(`/h/${serverId}/workspace/${B}`);
  S = await state("B"); D = await screen(); report.states.push(S); report.screenB = D;
  check("B: the column holds Router only", onlyRouter(S), S.column);
  check("B: thin bar, no tab cards", !!D.bar && Math.abs(D.bar.h - 36) <= 2 && D.cards.length === 0, { bar: D.bar, cards: D.cards });
  await shot("3 B");

  await goInApp(`/h/${serverId}/workspace/${A}`);
  S = await state("back to A"); report.states.push(S);
  check("Back in A: Router only, pull request still in the middle", onlyRouter(S) && S.middle.some(p => p.tabs.includes("pull_request")), { column: S.column, middle: S.middle });
} catch (error) {
  report.error = String(error).slice(0, 400);
  await page.screenshot({ path: `${out}/failure.png` }).catch(() => {});
} finally {
  check("No page errors", errors.length === 0, errors.slice(0, 4));
  check("No column warnings", warnings.length === 0, warnings.slice(0, 4));
  report.summary = `${report.checks.filter(c => c.startsWith("PASS")).length} passed, ${report.checks.filter(c => c.startsWith("FAIL")).length} failed`;
  console.log(JSON.stringify(report, null, 1));
  await browser.close();
}

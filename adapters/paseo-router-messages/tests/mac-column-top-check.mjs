import { chromium } from "@playwright/test";
import { readFile, stat, mkdir } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";

/**
 * READ-ONLY check that the Router-only right-hand column has no strip above Router and that its open/close
 * button stays in the conversation header, as on the Mac: James's desktop app (Mac web files + the renderer
 * under test) in Chromium against Tulip's Paseo daemon, fresh browser profile. Before any workspace opens,
 * the app's own answer to "who owns the column button" is switched to the Mac's ("window"), so the Mac
 * placement is what renders. Tab opens are simulated in this browser's own layout store. Types nothing.
 * Usage: node tests/mac-column-top-check.mjs <app-dist> <renderer> <daemon url> <server id> <out> <A> <B>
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

const report = { checks: [], views: [] };
const check = (name, ok, detail) => report.checks.push(`${ok ? "PASS" : "FAIL"} ${name}${detail === undefined ? "" : `: ${JSON.stringify(detail)}`}`);
const shot = label => page.screenshot({ path: `${out}/${label.replace(/[^a-z0-9 ,.-]+/gi, "_")}.png` });
const goInApp = async (path, wait = 7000) => {
  await page.evaluate(target => { window.history.pushState(null, "", target); window.dispatchEvent(new PopStateEvent("popstate")); }, path);
  await page.waitForTimeout(wait);
};

// The column, Router's panel, the open/close buttons on screen, and the store's view of the column.
const view = label => page.evaluate(label => {
  const r = el => { const b = el.getBoundingClientRect(); return { l: Math.round(b.left), t: Math.round(b.top), w: Math.round(b.width), h: Math.round(b.height) }; };
  const visible = el => el.getClientRects().length && el.getBoundingClientRect().width > 0;
  const edge = [...document.querySelectorAll('[data-testid="workspace-explorer-sidebar-resize-handle"]')].find(visible);
  const dock = [...document.querySelectorAll('[data-testid="workspace-explorer-sidebar"]')].find(visible);
  const panel = [...document.querySelectorAll('[data-testid="router-messages"]')].find(visible);
  const left = edge ? edge.getBoundingClientRect().left : Infinity;
  const showing = el => { const b = el.getBoundingClientRect(), x = b.left + b.width / 2, y = b.top + b.height / 2; const hit = document.elementFromPoint(x, y); return x >= left && !!hit && (el === hit || el.contains(hit)); };
  const cards = [...document.querySelectorAll('[data-testid^="workspace-tab"]')].filter(el => visible(el) && showing(el)).map(el => el.dataset.testid);
  const buttons = [...document.querySelectorAll('[aria-label="Close Explorer sidebar"],[aria-label="Open Explorer sidebar"]')].filter(visible).map(el => ({ label: el.getAttribute("aria-label"), ...r(el) }));
  const slot = document.querySelector('[data-testid="thread-composer-slot"]');
  const S = window.__r(3391).useWorkspaceLayoutStore.getState(), key = window.__routerColumn.remembered().active;
  const layout = S.layoutByWorkspace[key], explorerId = S.explorerSidebarPaneIdByWorkspace[key];
  const panes = []; (function walk(n) { if (!n) return; if (n.kind === "pane") panes.push(n.pane); else n.group?.children.forEach(walk); })(layout?.root);
  const describe = t => t.target.kind === "plugin" ? `plugin:${t.target.pluginId}/${t.target.panelId}` : t.target.kind;
  const column = panes.find(p => p.id === explorerId);
  return { label, edge: edge ? r(edge) : null, dock: dock ? r(dock) : null, panel: panel ? r(panel) : null, bar: !!document.querySelector('[data-testid="router-column-bar"]'),
    cards, buttons, slotRight: slot ? Math.round(slot.getBoundingClientRect().right) : null,
    routerOnly: window.__r(3391).routerOnlyColumnNow?.() ?? null, ownerCalls: window.__ownerCalls ?? 0,
    column: column ? { hidden: !!column.hidden, tabs: column.tabs.map(describe) } : null,
    middle: panes.filter(p => p.id !== explorerId).map(p => ({ tabs: p.tabs.map(describe), selected: describe(p.tabs.find(t => t.tabId === p.focusedTabId) ?? { target: { kind: "none" } }) })) };
}, label);
const onlyRouter = V => !!V.column && V.column.tabs.length === 1 && V.column.tabs[0] === "plugin:router-messages/messages";
const assertOpen = (name, V) => {
  check(`${name}: the column holds Router only`, onlyRouter(V) && V.routerOnly === true, { column: V.column, routerOnly: V.routerOnly });
  check(`${name}: no strip above Router (panel starts at the column's top)`, !V.bar && !!V.panel && !!V.dock && Math.abs(V.panel.t - V.dock.t) <= 1 && V.cards.length === 0, { panelTop: V.panel?.t, columnTop: V.dock?.t, bar: V.bar, cards: V.cards });
  const inHeader = V.buttons.filter(b => b.label === "Close Explorer sidebar" && V.edge && b.l + b.w <= V.edge.l);
  const inColumn = V.buttons.filter(b => V.edge && b.l >= V.edge.l);
  check(`${name}: close button in the conversation header, none in the column`, inHeader.length === 1 && inColumn.length === 0, V.buttons);
  check(`${name}: message box stops at the column`, !!V.edge && V.slotRight !== null && Math.abs(V.slotRight - V.edge.l) <= 3, { slotRight: V.slotRight, edge: V.edge?.l });
};
const clickVisible = async label => {
  const buttons = page.getByRole("button", { name: label, exact: true });
  for (let i = 0, n = await buttons.count(); i < n; i++) {
    if (!(await buttons.nth(i).isVisible())) continue;
    await buttons.nth(i).click();
    await page.waitForTimeout(1800);
    return true;
  }
  return false;
};
const openInColumn = (target, intent) => page.evaluate(({ target, intent }) => {
  const s = window.__r(3391).useWorkspaceLayoutStore.getState(), key = window.__routerColumn.remembered().active;
  return s.openTab({ workspaceKey: key, target, intent, placement: { mode: "pane", paneId: s.explorerSidebarPaneIdByWorkspace[key] } });
}, { target, intent });

try {
  await page.goto(daemon.origin);
  await page.waitForTimeout(6000);
  // Mac placement: the app's own owner answer becomes "window" (desktop with traffic lights).
  await page.evaluate(() => {
    const toggle = window.__r(5430), original = toggle.resolveWorkspaceExplorerToggleOwner;
    toggle.resolveWorkspaceExplorerToggleOwner = input => { window.__ownerCalls = (window.__ownerCalls ?? 0) + 1; return original(input) === "mobile" ? "mobile" : "window"; };
  });
  await goInApp(`/h/${serverId}/workspace/${A}`, 9000);
  const button = page.getByRole("button", { name: /^Router(:| messages)/ }).first();
  if (await button.count()) await button.click();
  await page.getByTestId("router-messages").first().waitFor({ timeout: 30_000 });
  await page.waitForTimeout(2500);

  let V = await view("A open"); report.views.push(V);
  check("Mac placement in use", V.ownerCalls > 0, V.ownerCalls);
  assertOpen("A", V);
  await shot("1 A open");

  const closed = await clickVisible("Close Explorer sidebar");
  V = await view("A closed"); report.views.push(V);
  check("A: header button closes the column", closed && !!V.column?.hidden && !V.panel, { clicked: closed, column: V.column });
  check("A closed: open button in the header", V.buttons.some(b => b.label === "Open Explorer sidebar"), V.buttons);
  await shot("2 A closed");
  const opened = await clickVisible("Open Explorer sidebar");
  V = await view("A reopened"); report.views.push(V);
  check("A: header button reopens it", opened && !V.column?.hidden && !!V.panel, { clicked: opened, column: V.column });
  assertOpen("A reopened", V);

  await openInColumn({ kind: "files" }, "reveal");
  await page.waitForTimeout(1200);
  V = await view("after Files into the column"); report.views.push(V);
  assertOpen("After Files opened into the column", V);
  await openInColumn({ kind: "pull_request" }, "reveal");
  await page.waitForTimeout(1500);
  V = await view("after revealed pull request"); report.views.push(V);
  check("Revealed pull request goes to the middle, selected", V.middle.some(p => p.selected === "pull_request"), V.middle);
  assertOpen("After the pull request", V);

  await goInApp(`/h/${serverId}/workspace/${B}`);
  V = await view("B"); report.views.push(V);
  assertOpen("B", V);
  await shot("3 B");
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

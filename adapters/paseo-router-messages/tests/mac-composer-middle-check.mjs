import { chromium } from "@playwright/test";
import { readFile, stat, mkdir } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";

/**
 * READ-ONLY check that the agent's message box sits under the middle column only and the Router column
 * runs down to the bottom bar: James's desktop app (Mac web files + the renderer under test) in Chromium
 * against Tulip's Paseo daemon, fresh browser profile. Types nothing, clicks nothing inside a chat.
 * Usage: node tests/mac-composer-middle-check.mjs <app-dist> <renderer> <daemon url> <server id> <out> <A> <B>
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

const report = { checks: [], layouts: [] };
const check = (name, ok, detail) => report.checks.push(`${ok ? "PASS" : "FAIL"} ${name}${detail === undefined ? "" : `: ${JSON.stringify(detail)}`}`);
const shot = label => page.screenshot({ path: `${out}/${label.replace(/[^a-z0-9 ,.-]+/gi, "_")}.png` });
// Where everything sits: the strip's two slots, the visible Router panel and its column, the page padding.
const layout = label => page.evaluate(label => {
  const r = el => { if (!el) return null; const b = el.getBoundingClientRect(); return { l: Math.round(b.left), t: Math.round(b.top), r: Math.round(b.right), b: Math.round(b.bottom), w: Math.round(b.width), h: Math.round(b.height) }; };
  const main = document.querySelector('[data-testid="paseo-main-content"]');
  const slot = document.querySelector('[data-testid="thread-composer-slot"]');
  const actions = document.querySelector('[data-testid="thread-action-slot"]');
  const editor = [...document.querySelectorAll('[data-testid="thread-composer-editor"]')].find(el => el.getClientRects().length);
  const edge = [...document.querySelectorAll('[data-testid="workspace-explorer-sidebar-resize-handle"]')].find(el => el.getClientRects().length && el.getBoundingClientRect().height > 0);
  const panel = [...document.querySelectorAll('[data-testid="router-messages"]')].find(el => el.getClientRects().length && el.getBoundingClientRect().width > 0);
  // The Router column's own box: walk up from the panel to the widest ancestor that still starts at the column edge.
  let column = null;
  if (panel && edge) { for (let el = panel; el && el !== main; el = el.parentElement) { const b = el.getBoundingClientRect(); if (Math.abs(b.left - edge.getBoundingClientRect().left) <= 2 && b.width <= 900) column = el; } }
  const corner = edge && slot ? document.elementFromPoint(Math.round(edge.getBoundingClientRect().left + 40), Math.round(slot.getBoundingClientRect().top + 20)) : null;
  return { label, main: r(main), mainPad: main?.style.paddingBottom ?? null, slot: r(slot), slotMarginRight: slot?.style.marginRight ?? null, editor: r(editor), actions: r(actions),
    edge: r(edge), panel: r(panel), column: r(column),
    cornerInRouter: !!(corner && panel && (panel.contains(corner) || column?.contains(corner))), cornerTag: corner ? `${corner.tagName}:${corner.dataset?.testid ?? ""}` : null };
}, label);
const goInApp = async (path, wait = 6000) => {
  await page.evaluate(target => { window.history.pushState(null, "", target); window.dispatchEvent(new PopStateEvent("popstate")); }, path);
  await page.waitForTimeout(wait);
};
// The right-hand column's own toggle ("Close Explorer sidebar" / "Open Explorer sidebar"), the visible one.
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
const assertSplit = (name, L) => {
  const near = (a, b, d = 3) => a !== null && b !== null && Math.abs(a - b) <= d;
  check(`${name}: message box stops at the Router column`, !!L.slot && !!L.edge && near(L.slot.r, L.edge.l), { slotRight: L.slot?.r, columnLeft: L.edge?.l });
  check(`${name}: bar spans the full width`, !!L.actions && !!L.main && near(L.actions.l, L.main.l) && near(L.actions.r, L.main.r), { bar: L.actions, main: L.main });
  check(`${name}: Router column runs down to the bar`, !!L.column && !!L.actions && near(L.column.b, L.actions.t, 4), { columnBottom: L.column?.b, barTop: L.actions?.t });
  check(`${name}: corner beside the box belongs to Router`, L.cornerInRouter, L.cornerTag);
  check(`${name}: page shortened by the bar only`, !!L.actions && L.mainPad === `${L.actions.h}px`, { pad: L.mainPad, bar: L.actions?.h });
};

try {
  await page.goto(daemon.origin);
  await page.waitForTimeout(6000);
  await page.goto(new URL(`/h/${serverId}/workspace/${A}`, daemon.origin).toString());
  await page.waitForTimeout(8000);
  const button = page.getByRole("button", { name: /^Router(:| messages)/ }).first();
  if (await button.count()) await button.click();
  await page.getByTestId("router-messages").first().waitFor({ timeout: 30_000 });
  await page.waitForTimeout(2500);
  let L = await layout("A open"); report.layouts.push(L);
  assertSplit("A", L);
  await shot("1 A split");

  await toggleExplorer();
  L = await layout("A hidden"); report.layouts.push(L);
  check("A hidden: message box full width again", !!L.slot && !!L.main && Math.abs(L.slot.r - L.main.r) <= 2 && !L.slotMarginRight, { slot: L.slot, margin: L.slotMarginRight });
  check("A hidden: page shortened by the whole strip as before", !!L.slot && !!L.actions && L.mainPad === `${L.slot.h + L.actions.h}px`, { pad: L.mainPad, slot: L.slot?.h, bar: L.actions?.h });
  await shot("2 A hidden");

  await toggleExplorer();
  L = await layout("A shown again"); report.layouts.push(L);
  assertSplit("A shown again", L);

  // Drag the column's edge 100 px to the left: the message box follows.
  const edge = L.edge;
  if (edge) {
    const x = edge.l + 0.5, y = Math.round((edge.t + edge.b) / 2);
    await page.mouse.move(x, y); await page.mouse.down();
    for (let i = 1; i <= 10; i++) { await page.mouse.move(x - 10 * i, y); await page.waitForTimeout(30); }
    await page.mouse.up();
    await page.waitForTimeout(1800);
  }
  const resized = await layout("A resized"); report.layouts.push(resized);
  check("A resized: column wider", !!resized.edge && !!edge && resized.edge.l <= edge.l - 90, { before: edge?.l, after: resized.edge?.l });
  assertSplit("A resized", resized);
  await shot("3 A resized");

  await goInApp(`/h/${serverId}/workspace/${B}`);
  L = await layout("B"); report.layouts.push(L);
  assertSplit("B", L);
  await shot("4 B");

  const nowLink = page.getByText("Now", { exact: true }).first();
  if (await nowLink.count()) { await nowLink.click(); await page.waitForTimeout(6000); }
  L = await layout("Now"); report.layouts.push(L);
  const nowColumn = await page.getByTestId("router-now-column").first().boundingBox().catch(() => null);
  check("Now: Router column runs down to the bar", !!nowColumn && !!L.actions && Math.abs(nowColumn.y + nowColumn.height - L.actions.t) <= 4, { column: nowColumn, barTop: L.actions?.t });
  check("Now: bar spans the full width", !!L.actions && !!L.main && Math.abs(L.actions.l - L.main.l) <= 3 && Math.abs(L.actions.r - L.main.r) <= 3);
  await shot("5 Now");
} catch (error) {
  report.error = String(error).slice(0, 400);
  await page.screenshot({ path: `${out}/failure.png` }).catch(() => {});
} finally {
  report.errors = errors.slice(0, 8);
  report.summary = `${report.checks.filter(c => c.startsWith("PASS")).length} passed, ${report.checks.filter(c => c.startsWith("FAIL")).length} failed`;
  console.log(JSON.stringify(report, null, 1));
  await browser.close();
}

import { chromium } from "@playwright/test";
import { readFile, stat, mkdir } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";

/**
 * READ-ONLY probe: where the bottom message box strip, the middle column and the right-hand column sit in
 * James's desktop app (Mac web files + a renderer) against Tulip's daemon. Opens one workspace and the
 * Router column; types nothing.
 * Usage: node tests/mac-dock-probe.mjs <app-dist> <renderer> <daemon url> <server id> <out dir> <workspace>
 */
const [appDist, rendererPath, daemonUrl, serverId, out, A] = process.argv.slice(2);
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
await page.route("**/*", async route => {
  const request = route.request(), url = new URL(request.url());
  if (url.origin !== daemon.origin) return route.continue();
  if (request.resourceType() === "document") return route.fulfill({ contentType: "text/html", body: html });
  if (url.pathname === "/_expo/static/js/web/index-workspace-threads-under-test.js") return route.fulfill({ path: resolve(rendererPath), contentType: "text/javascript" });
  const file = resolve(root, `.${decodeURIComponent(url.pathname)}`);
  if (!file.startsWith(`${root}${sep}`) || !(await stat(file).catch(() => null))?.isFile()) return route.continue();
  return route.fulfill({ path: file, contentType: types[extname(file)] ?? "application/octet-stream" });
});
try {
  await page.goto(daemon.origin);
  await page.waitForTimeout(6000);
  await page.goto(new URL(`/h/${serverId}/workspace/${A}`, daemon.origin).toString());
  await page.waitForTimeout(8000);
  const button = page.getByRole("button", { name: /^Router(:| messages)/ }).first();
  if (await button.count()) await button.click();
  await page.getByTestId("router-messages").first().waitFor({ timeout: 30_000 });
  await page.waitForTimeout(2500);
  const report = await page.evaluate(() => {
    const r = el => { const b = el.getBoundingClientRect(); return [Math.round(b.left), Math.round(b.top), Math.round(b.width), Math.round(b.height)]; };
    const describe = el => ({ tag: el.tagName, testid: el.dataset?.testid ?? null, rect: r(el), pad: el.style.paddingBottom || null, overflow: getComputedStyle(el).overflow, display: getComputedStyle(el).display, dir: getComputedStyle(el).flexDirection, kids: el.children.length });
    const main = document.querySelector('[data-testid="paseo-main-content"]');
    const handle = [...document.querySelectorAll('[data-testid="workspace-explorer-sidebar-resize-handle"]')].find(el => el.getBoundingClientRect().width > 0);
    const chain = [];
    for (let el = handle; el && el !== main?.parentElement; el = el.parentElement) {
      const d = describe(el);
      d.siblings = [...(el.parentElement?.children ?? [])].map(s => s === el ? "*" : `${s.dataset?.testid ?? s.tagName}:${r(s).join(",")}`);
      chain.push(d);
    }
    const dock = document.querySelector('[data-testid="thread-composer-dock"]');
    const slot = document.querySelector('[data-testid="thread-composer-slot"]');
    const actions = document.querySelector('[data-testid="thread-action-slot"]');
    return { main: main && describe(main), dock: dock && describe(dock), slot: slot && describe(slot), actions: actions && describe(actions), chain };
  });
  console.log(JSON.stringify(report, null, 1));
  await page.screenshot({ path: `${out}/probe.png` });
} catch (error) {
  console.log(JSON.stringify({ error: String(error).slice(0, 400) }));
} finally {
  await browser.close();
}

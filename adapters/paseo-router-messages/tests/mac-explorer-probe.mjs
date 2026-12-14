import { chromium } from "@playwright/test";
import { readFile, stat } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";

// READ-ONLY probe: the app from the Mac (renderer swapped) against Tulip; opens one workspace with the
// Router column showing and lists the elements in the right-hand column's tab strip (role, label,
// test id, text) so tests can click its tab cards. Usage: same first five args as mac-column-check.mjs
// plus one workspace id.
const [appDist, rendererPath, daemonUrl, serverId, out, workspace] = process.argv.slice(2);
const root = resolve(appDist), daemon = new URL(daemonUrl);
const html = (await readFile(resolve(root, "index.html"), "utf8"))
  .replace(/\/_expo\/static\/js\/web\/index-workspace-threads-[a-f0-9]+\.js/, "/_expo/static/js/web/index-workspace-threads-under-test.js")
  .replace("</head>", `<script>window.__PASEO_INITIAL_DAEMON_CONNECTION__=${JSON.stringify({ listen: daemon.host, useTls: false, label: "tulip" })}</script></head>`);
const browser = await chromium.launch({ headless: true });
const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
await page.route("**/*", async route => {
  const request = route.request(), url = new URL(request.url());
  if (url.origin !== daemon.origin) return route.continue();
  if (request.resourceType() === "document") return route.fulfill({ contentType: "text/html", body: html });
  if (url.pathname.endsWith("index-workspace-threads-under-test.js")) return route.fulfill({ path: resolve(rendererPath), contentType: "text/javascript" });
  const file = resolve(root, `.${decodeURIComponent(url.pathname)}`);
  if (!file.startsWith(`${root}${sep}`) || !(await stat(file).catch(() => null))?.isFile()) return route.continue();
  return route.fulfill({ path: file, contentType: { ".js": "text/javascript", ".css": "text/css", ".png": "image/png", ".json": "application/json" }[extname(file)] ?? "application/octet-stream" });
});
try {
  await page.goto(daemon.origin); await page.waitForTimeout(6000);
  await page.goto(new URL(`/h/${serverId}/workspace/${workspace}`, daemon.origin).toString()); await page.waitForTimeout(8000);
  const button = page.getByRole("button", { name: /^Router(:| messages)/ }).first();
  if (await button.count()) await button.click();
  await page.waitForTimeout(4000);
  // Click the Files card in the right-hand column and see what the column reports.
  const box = await page.evaluate(() => { const card = [...document.querySelectorAll('[data-testid="workspace-tab-files"]')].find(el => el.getBoundingClientRect().left > 1270); if (!card) return null; const b = card.getBoundingClientRect(); return { x: b.left + b.width / 2, y: b.top + b.height / 2, w: b.width, h: b.height, hit: document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2)?.closest("[data-testid]")?.getAttribute("data-testid") }; });
  console.log("files card", JSON.stringify(box), "before", JSON.stringify(await page.evaluate(() => window.__routerColumn?.explorer())));
  if (box) {
    await page.screenshot({ path: `${out}/probe-before-files.png` });
    await page.mouse.click(box.x, box.y);
    await page.waitForTimeout(1500);
    console.log("after click", JSON.stringify(await page.evaluate(() => window.__routerColumn?.explorer())));
    await page.screenshot({ path: `${out}/probe-after-files.png` });
  }
  const found = await page.evaluate(() => [...document.querySelectorAll("*")].filter(el => {
    const box = el.getBoundingClientRect();
    return box.left > 1270 && box.top < 130 && box.width > 0 && box.height > 0 && (el.getAttribute("role") || el.getAttribute("aria-label") || el.getAttribute("data-testid"));
  }).map(el => ({ tag: el.tagName, role: el.getAttribute("role"), label: (el.getAttribute("aria-label") || "").slice(0, 60), testid: el.getAttribute("data-testid"), text: (el.textContent || "").trim().slice(0, 40) })).slice(0, 40));
  console.log(JSON.stringify(found, null, 1));
} finally { await browser.close(); }

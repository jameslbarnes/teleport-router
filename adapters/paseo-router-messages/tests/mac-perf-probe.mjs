import { chromium } from "@playwright/test";
import { readFile, stat, mkdir, writeFile } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";

/**
 * READ-ONLY performance probe of James's desktop app code (Mac web files + a renderer build) in Chromium
 * against Tulip's Paseo daemon, fresh browser profile. Types nothing and clicks nothing inside a chat; the
 * Router column stays on its conversation list, so no notes are marked as seen. Per phase it records the
 * page's CPU (process and main thread), layout and script time, DOM size, heap, the daemon messages it
 * receives, and a CPU profile summarised by script.
 * Usage: node tests/mac-perf-probe.mjs <app-dist> <renderer> <daemon url> <server id> <out> <workspace> [block-plugin]
 */
const [appDist, rendererPath, daemonUrl, serverId, out, workspace, mode = "normal", secondsArg = "20"] = process.argv.slice(2);
const blockPlugin = mode === "block-plugin";
// "no-board-refresh": the Now board's 30-second full re-read of every agent and workspace is skipped
// (its live updates still run), to measure what that re-read costs.
const noBoardRefresh = mode === "no-board-refresh";
// "route-only": the daemon's messages pass through Playwright unchanged (the baseline for the next mode).
// "simulate-archive": chats with no activity for 3 days (not running, no open ask) and workspaces with no
// activity for 3 days (not pinned) are left out of the list answers, as if they were archived.
const routeSockets = mode === "route-only" || mode === "simulate-archive";
const simulateArchive = mode === "simulate-archive";
const phaseSeconds = Number(secondsArg) || 20;
const filtered = { agentsKept: 0, agentsDropped: 0, workspacesKept: 0, workspacesDropped: 0, messages: 0, bytes: 0 };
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
const errors = [], pluginRequests = new Set();
page.on("pageerror", error => errors.push(error.message.slice(0, 300)));
await page.route("**/*", async route => {
  const request = route.request(), url = new URL(request.url());
  if (/plugin/i.test(url.pathname)) pluginRequests.add(url.pathname.slice(0, 160));
  if (blockPlugin && /router-messages/i.test(url.pathname)) return route.abort();
  if (url.origin !== daemon.origin) return route.continue();
  if (request.resourceType() === "document") return route.fulfill({ contentType: "text/html", body: html });
  if (url.pathname === "/_expo/static/js/web/index-workspace-threads-under-test.js") return route.fulfill({ path: resolve(rendererPath), contentType: "text/javascript" });
  const file = resolve(root, `.${decodeURIComponent(url.pathname)}`);
  if (!file.startsWith(`${root}${sep}`) || !(await stat(file).catch(() => null))?.isFile()) return route.continue();
  return route.fulfill({ path: file, contentType: types[extname(file)] ?? "application/octet-stream" });
});

if (routeSockets) {
  const cutoff = Date.now() - 3 * 86400000;
  const recent = value => !!value && Date.parse(value) >= cutoff;
  const keepAgent = agent => !agent || ["running", "initializing"].includes(agent.status) || recent(agent.updatedAt) || recent(agent.lastUserMessageAt) || agent.labels?.["ask.status"] === "open";
  const keepWorkspace = workspace => !workspace || !!workspace.pinnedAt || recent(workspace.activityAt) || recent(workspace.statusEnteredAt);
  await page.routeWebSocket(url => new URL(url).host === daemon.host, ws => {
    const server = ws.connectToServer();
    ws.onMessage(message => server.send(message));
    server.onMessage(message => {
      const text = typeof message === "string" ? message : null;
      if (text) { filtered.messages++; filtered.bytes += text.length; }
      const kind = text && text.slice(0, 120).match(/"type":"(fetch_agents_response|fetch_workspaces_response)"/)?.[1];
      if (!simulateArchive || !kind) return ws.send(message);
      try {
        const data = JSON.parse(text);
        const payload = data.message?.payload;
        if (!payload || !Array.isArray(payload.entries)) return ws.send(message);
        const before = payload.entries.length;
        payload.entries = kind === "fetch_agents_response" ? payload.entries.filter(entry => keepAgent(entry.agent)) : payload.entries.filter(keepWorkspace);
        const kept = payload.entries.length;
        if (kind === "fetch_agents_response") { filtered.agentsKept += kept; filtered.agentsDropped += before - kept; }
        else { filtered.workspacesKept += kept; filtered.workspacesDropped += before - kept; }
        ws.send(JSON.stringify(data));
      } catch { ws.send(message); }
    });
  });
}

await page.addInitScript(skip => {
  if (skip === "no-board-refresh") {
    const setIntervalBefore = window.setInterval;
    window.__boardRefreshSkipped = 0;
    window.setInterval = function (callback, ms, ...rest) {
      if (ms === 30000 && typeof callback === "function" && /stopObservations/.test(String(callback))) { window.__boardRefreshSkipped++; return 0; }
      return setIntervalBefore.call(this, callback, ms, ...rest);
    };
  }
  // "no-animations": CSS and scripted animations stopped, and the running-dots clock slowed to 4 a second.
  const stopAnimations = skip === "no-animations";
  if (stopAnimations) {
    document.addEventListener("DOMContentLoaded", () => {
      const style = document.createElement("style");
      style.textContent = "*, *::before, *::after { animation: none !important; transition: none !important; }";
      document.head.append(style);
    });
    setInterval(() => { for (const animation of document.getAnimations()) if (animation.playState === "running") animation.cancel(); }, 1000);
  }
  // Animation frames requested per second, and a sample of who requests them (every 40th call).
  window.__raf = { count: 0, callers: {} };
  const rafBefore = window.requestAnimationFrame;
  window.requestAnimationFrame = function (callback) {
    if (stopAnimations && typeof callback === "function" && /getSyncedLoaderStep/.test(String(callback))) return setTimeout(() => callback(performance.now()), 250);
    const raf = window.__raf;
    if (++raf.count % 40 === 1) {
      const where = String(new Error().stack).split("\n").slice(2, 7).map(line => line.trim().replace(/https?:\/\/[^/]+/, "").replace("/_expo/static/js/web/index-workspace-threads-under-test.js", "B").slice(0, 110)).join(" < ");
      raf.callers[where] = (raf.callers[where] ?? 0) + 1;
    }
    return rafBefore.call(this, callback);
  };
  const sends = [];
  window.__sends = sends;
  const original = WebSocket.prototype.send;
  WebSocket.prototype.send = function (data) {
    try {
      const text = typeof data === "string" ? data : "";
      const kind = (text.match(/"type"\s*:\s*"([a-z_.]+_request|plugin\.rpc\.invoke\.request)"/) || [])[1];
      if (kind && sends.length < 400) {
        // The list requests get their whole call chain, to find who asks for them.
        const deep = /fetch_(agents|workspaces)_request/.test(kind), limit = Error.stackTraceLimit;
        Error.stackTraceLimit = deep ? 80 : 12;
        const stack = String(new Error().stack);
        Error.stackTraceLimit = limit;
        sends.push({ at: Date.now(), kind, head: text.slice(0, 360), stack: stack.split("\n").slice(2, deep ? 80 : 12).map(line => line.trim().replace(/https?:\/\/[^/]+/, "").replace("/_expo/static/js/web/index-workspace-threads-under-test.js", "B").slice(0, 140)) });
      }
    } catch {}
    return original.call(this, data);
  };
}, mode);
const cdp = await page.context().newCDPSession(page);
await cdp.send("Performance.enable", { timeDomain: "threadTicks" });
await cdp.send("Network.enable");
await cdp.send("Profiler.enable");
await cdp.send("Profiler.setSamplingInterval", { interval: 500 });

// Daemon messages, by kind: the first "type" fields in each frame.
let frames = null;
const kindOf = text => {
  const found = [...String(text).slice(0, 400).matchAll(/"type"\s*:\s*"([^"]{1,60})"/g)].map(m => m[1]).slice(0, 3);
  return found.length ? found.join(">") : "other";
};
cdp.on("Network.webSocketFrameReceived", event => {
  if (!frames) return;
  const data = event.response?.payloadData ?? "";
  const kind = kindOf(data);
  const entry = frames.received[kind] ??= { count: 0, bytes: 0 };
  entry.count += 1; entry.bytes += data.length;
  frames.totalIn += data.length; frames.countIn += 1;
});
cdp.on("Network.webSocketFrameSent", event => {
  if (!frames) return;
  const data = event.response?.payloadData ?? "";
  const kind = kindOf(data);
  const entry = frames.sent[kind] ??= { count: 0, bytes: 0 };
  entry.count += 1; entry.bytes += data.length;
});

const metrics = async () => Object.fromEntries((await cdp.send("Performance.getMetrics")).metrics.map(m => [m.name, m.value]));
const report = { blockPlugin, phases: [], pluginRequests: [], errors };

async function measure(label, seconds) {
  frames = { received: {}, sent: {}, totalIn: 0, countIn: 0 };
  const before = await metrics();
  const rafBefore = await page.evaluate(() => { window.__raf.callers = {}; return window.__raf.count; });
  await cdp.send("Profiler.start");
  const wall0 = Date.now();
  await page.waitForTimeout(seconds * 1000);
  const { profile } = await cdp.send("Profiler.stop");
  const after = await metrics();
  const wall = (Date.now() - wall0) / 1000;
  const d = name => (after[name] ?? 0) - (before[name] ?? 0);
  // Self time per script and per function.
  const self = new Map();
  const nodes = new Map(profile.nodes.map(node => [node.id, node]));
  for (let i = 0; i < profile.samples.length; i++) {
    const node = nodes.get(profile.samples[i]);
    self.set(node.id, (self.get(node.id) ?? 0) + (profile.timeDeltas[i] ?? 0));
  }
  const byScript = new Map(), byFunction = new Map();
  for (const [id, micros] of self) {
    const frame = nodes.get(id).callFrame;
    const script = frame.url ? frame.url.replace(/^https?:\/\/[^/]+/, "").slice(0, 120) : `(${frame.functionName || "program"})`;
    byScript.set(script, (byScript.get(script) ?? 0) + micros);
    const key = `${frame.functionName || "(anonymous)"} ${script}:${frame.lineNumber}:${frame.columnNumber}`;
    byFunction.set(key, (byFunction.get(key) ?? 0) + micros);
  }
  const top = (map, n) => [...map].sort((a, b) => b[1] - a[1]).slice(0, n).map(([k, v]) => [k, Math.round(v / 1000)]);
  const phase = {
    label, wallSeconds: Math.round(wall),
    processCpuPercent: Math.round(100 * d("ProcessTime") / wall),
    mainThreadCpuPercent: Math.round(100 * d("ThreadTime") / wall),
    scriptMsPerSecond: Math.round(1000 * d("ScriptDuration") / wall),
    layoutMsPerSecond: Math.round(1000 * d("LayoutDuration") / wall),
    styleMsPerSecond: Math.round(1000 * d("RecalcStyleDuration") / wall),
    layoutsPerSecond: Math.round(d("LayoutCount") / wall),
    styleRecalcsPerSecond: Math.round(d("RecalcStyleCount") / wall),
    domNodes: after.Nodes, listeners: after.JSEventListeners,
    heapMB: Math.round((after.JSHeapUsedSize ?? 0) / 1e6),
    daemonKBPerSecond: Math.round(frames.totalIn / 1024 / wall), daemonMessagesPerSecond: Math.round(frames.countIn / wall),
    received: Object.fromEntries(Object.entries(frames.received).sort((a, b) => b[1].bytes - a[1].bytes).slice(0, 12)),
    sent: Object.fromEntries(Object.entries(frames.sent).sort((a, b) => b[1].count - a[1].count).slice(0, 8)),
    profileMsByScript: top(byScript, 10),
    profileTopFunctionsMs: top(byFunction, 25),
  };
  // Who asked for animation frames, and which animations are running right now.
  const raf = await page.evaluate(() => ({ count: window.__raf.count, callers: Object.entries(window.__raf.callers).sort((a, b) => b[1] - a[1]).slice(0, 8) }));
  phase.animationFramesPerSecond = Math.round((raf.count - rafBefore) / wall);
  phase.animationFrameCallers = raf.callers;
  phase.runningAnimations = await page.evaluate(() => {
    const groups = {};
    for (const animation of document.getAnimations()) {
      if (animation.playState !== "running") continue;
      const target = animation.effect?.target;
      const where = target ? `${target.tagName}${target.dataset?.testid ? `[${target.dataset.testid}]` : ""}${target.getAttribute?.("aria-label") ? `(${target.getAttribute("aria-label").slice(0, 40)})` : ""} in ${(target.closest?.("[data-testid]")?.dataset?.testid ?? "?")}` : "?";
      const key = `${animation.animationName || animation.transitionProperty || animation.constructor.name}: ${where}`;
      groups[key] = (groups[key] ?? 0) + 1;
    }
    return Object.entries(groups).sort((a, b) => b[1] - a[1]).slice(0, 15);
  });
  report.phases.push(phase);
  await writeFile(`${out}/profile-${label.replace(/[^a-z0-9]+/gi, "-")}.cpuprofile`, JSON.stringify(profile));
  frames = null;
  return phase;
}

const shot = label => page.screenshot({ path: `${out}/${label.replace(/[^a-z0-9 ,.-]+/gi, "_")}.png` });
const goInApp = async (path, wait = 6000) => {
  await page.evaluate(target => { window.history.pushState(null, "", target); window.dispatchEvent(new PopStateEvent("popstate")); }, path);
  await page.waitForTimeout(wait);
};
const visiblePanel = () => page.evaluate(() => [...document.querySelectorAll('[data-testid="router-messages"]')].some(el => el.getClientRects().length && el.getBoundingClientRect().width > 0));
const toggleExplorer = async () => {
  const buttons = page.getByRole("button", { name: /^(Close|Open) Explorer sidebar$/ });
  for (let i = 0, n = await buttons.count(); i < n; i++) {
    const button = buttons.nth(i);
    if (!(await button.isVisible())) continue;
    const name = await button.getAttribute("aria-label");
    await button.click();
    await page.waitForTimeout(1500);
    return name;
  }
  return "no visible Explorer toggle";
};

await page.goto(`${daemon.origin}/`, { waitUntil: "domcontentloaded" });
await page.waitForTimeout(12000);
await goInApp(`/h/${serverId}/workspace/${workspace}`, 10000);
// Open the Router column if it isn't showing (fresh profile), via the header button.
if (!(await visiblePanel())) {
  const header = page.getByRole("button", { name: /^Router( messages|: \d+ new for you)$/ }).first();
  if (await header.isVisible().catch(() => false)) { await header.click(); await page.waitForTimeout(4000); }
}
report.routerVisibleAtStart = await visiblePanel();
await shot("1 workspace");
await page.waitForTimeout(6000);
await measure(report.routerVisibleAtStart ? "workspace, Router column open (list)" : "workspace, Router column not showing", phaseSeconds);
if (report.routerVisibleAtStart) {
  report.toggled = await toggleExplorer();
  report.routerVisibleAfterToggle = await visiblePanel();
  await shot("2 column closed");
  await page.waitForTimeout(4000);
  await measure("workspace, right-hand column closed", phaseSeconds);
}
report.pluginRequests = [...pluginRequests].slice(0, 30);
report.sends = await page.evaluate(() => window.__sends);
report.mode = mode;
report.filtered = filtered;
report.boardRefreshSkipped = await page.evaluate(() => window.__boardRefreshSkipped ?? null);
await writeFile(`${out}/report.json`, JSON.stringify(report, null, 2));
console.log(JSON.stringify(report.phases.map(({ received, sent, profileTopFunctionsMs, ...rest }) => rest), null, 1));
await browser.close();

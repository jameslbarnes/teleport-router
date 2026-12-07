import { chromium } from "@playwright/test";
import { mkdir } from "node:fs/promises";
import { startHarness } from "./harness.ts";

// READ-ONLY look at the column with the real Router and the key saved on this machine. The harness
// refuses every write (send, publish, delete, undo); read marks go to a temporary file. Screenshots go
// to the folder given as the first argument (keep them private: they show real notes). Prints counts
// and request paths only, never note text.
const out = process.argv[2];
if (!out) throw new Error("Usage: node --import tsx tests/live-preview.mjs <private screenshot folder>");
await mkdir(out, { recursive: true });
const harness = await startHarness({ mode: "live", readSinceMs: 2 * 24 * 60 * 60_000 });
const browser = await chromium.launch({ headless: true });
const page = await browser.newPage({ viewport: { width: 400, height: 900 } });
const errors = [];
page.on("pageerror", error => errors.push(error.message));
const started = Date.now();
try {
  await page.goto(`${harness.url}?poll=2500`);
  await page.getByTestId("router-conversation-public").waitFor({ timeout: 60_000 });
  const firstAnswerMs = Date.now() - started;
  await page.waitForTimeout(20_000); // let the groups, own notes and history fill in
  await page.screenshot({ path: `${out}/live-list.png` });
  const state = await page.evaluate(() => window.routerTest.store.getState());
  const conversations = state.data?.conversations ?? [];
  const summary = {
    firstAnswerMs, live: state.live.state,
    conversations: { total: conversations.length, groups: conversations.filter(c => c.kind === "group").length, direct: conversations.filter(c => c.kind === "dm").length, self: conversations.filter(c => c.kind === "self").length },
    unread: conversations.reduce((sum, c) => sum + c.unread, 0), unreadForMe: conversations.reduce((sum, c) => sum + c.unreadForMe, 0), waiting: conversations.reduce((sum, c) => sum + c.waiting, 0),
  };
  const group = conversations.find(c => c.kind === "group");
  if (group) {
    await page.getByTestId(`router-conversation-${group.key}`).click();
    await page.getByTestId("router-composer").waitFor();
    await page.waitForTimeout(3000);
    await page.screenshot({ path: `${out}/live-group.png` });
    summary.groupMessagesShown = await page.getByTestId("router-message").count() + await page.getByTestId("router-message-mine").count();
    await page.getByTestId("router-back").click();
  }
  const dm = conversations.find(c => c.kind === "dm");
  if (dm) {
    await page.getByTestId(`router-conversation-${dm.key}`).click();
    await page.getByTestId("router-composer").waitFor();
    await page.waitForTimeout(3000);
    await page.screenshot({ path: `${out}/live-direct.png` });
    await page.getByTestId("router-back").click();
  }
  // A minute of looking: how often the Router is asked.
  const mark = Date.now();
  await page.waitForTimeout(60_000);
  const minute = harness.calls.filter(call => call.at >= mark);
  const byPath = {};
  for (const call of harness.calls) { const key = `${call.method} ${call.path.replace(/\/api\/(entry|entries|channels|users)\/[^/]+/, "/api/$1/:id")}`; byPath[key] = (byPath[key] ?? 0) + 1; }
  console.log(JSON.stringify({ ...summary, requestsTotal: harness.calls.length, requestsInQuietMinute: minute.length, failures: harness.calls.filter(c => c.status >= 400).map(c => `${c.method} ${c.path.split("/").slice(0, 3).join("/")} ${c.status}`), byPath, errors }, null, 1));
} finally {
  await browser.close();
  await harness.close();
}

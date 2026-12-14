import { chromium } from "@playwright/test";
import { mkdir } from "node:fs/promises";

// "Give to my agent" in the real Paseo web client: from the home screen, open one of your own waiting
// notes, give it to a NEW chat in the given workspace with a harmless instruction, and report the chat it
// started. It presses nothing else (no Publish, no Delete, no Send in the Router composer). Archive the
// chat it reports afterwards. Usage:
//   node tests/live-give.mjs <app url> <server id> <workspace id> <private screenshot folder>
const [appUrl, serverId, workspaceId, out] = process.argv.slice(2);
if (!appUrl || !serverId || !workspaceId || !out) throw new Error("Usage: node tests/live-give.mjs <app url> <server id> <workspace id> <folder>");
await mkdir(out, { recursive: true });
const browser = await chromium.launch({ headless: true });
const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
const errors = [];
page.on("pageerror", error => errors.push(error.message));
page.setDefaultTimeout(30_000);
const step = [];
try {
  await page.goto(appUrl);
  await page.waitForTimeout(5000);
  await page.goto(new URL(`/h/${serverId}/workspace/${workspaceId}`, appUrl).toString());
  await page.waitForTimeout(6000);
  await page.getByRole("button", { name: /^Router(:| messages)/ }).first().click();
  await page.getByTestId("router-messages").first().waitFor();
  await page.waitForTimeout(6000);
  const waiting = page.getByTestId("router-waiting-note").first();
  await waiting.waitFor();
  step.push(`waiting notes on home: ${await page.getByTestId("router-waiting-note").count()}`);
  // The note's text, not its buttons: opens the note's page.
  await waiting.getByRole("button").first().click();
  await page.getByTestId("router-note-give").first().click();
  const sheet = page.getByTestId("router-handoff");
  await sheet.waitFor();
  await page.waitForTimeout(1500);
  step.push(`chats offered: ${await sheet.getByTestId("router-give-chat").count()}`);
  await sheet.getByTestId("router-give-ask").fill("This is a test of the Router column's Give to my agent button. Reply with the single word OK and do nothing else: no tools, no posting.");
  await sheet.getByTestId("router-give-new").click();
  await page.screenshot({ path: `${out}/give-1-sheet.png` });
  await sheet.getByTestId("router-give-send").click();
  await page.waitForTimeout(6000);
  const error = await sheet.getByTestId("router-give-error").textContent().catch(() => null);
  if (error) throw new Error(`sheet error: ${error}`);
  step.push(`sheet closed: ${(await sheet.count()) === 0}`);
  step.push(`url after: ${new URL(page.url()).pathname}`);
  await page.screenshot({ path: `${out}/give-2-after.png` });
  console.log(JSON.stringify({ result: "OK", step, errors }));
} catch (error) {
  await page.screenshot({ path: `${out}/give-failure.png` }).catch(() => {});
  console.log(JSON.stringify({ result: "FAILED", step, error: String(error).slice(0, 400), errors }));
} finally { await browser.close(); }

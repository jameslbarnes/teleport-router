import { chromium } from "@playwright/test";
import { mkdir } from "node:fs/promises";

// READ-ONLY check of the installed plugin in the real Paseo web client: opens one workspace, opens the
// Router tab in the right-hand Explorer column through the Command Center, and takes screenshots. It
// never types into the composer or presses Send. Usage:
//   node tests/app-check.mjs <app url> <server id> <workspace id> <private screenshot folder>
const [appUrl, serverId, workspaceId, out] = process.argv.slice(2);
if (!appUrl || !serverId || !workspaceId || !out) throw new Error("Usage: node tests/app-check.mjs <app url> <server id> <workspace id> <folder>");
await mkdir(out, { recursive: true });
const browser = await chromium.launch({ headless: true });
const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
const errors = [];
page.on("pageerror", error => errors.push(error.message));
page.setDefaultTimeout(30_000);
const step = [];
try {
  // A fresh web client hydrates its host first; then the workspace route opens.
  await page.goto(appUrl);
  await page.waitForTimeout(5000);
  await page.goto(new URL(`/h/${serverId}/workspace/${workspaceId}`, appUrl).toString());
  await page.waitForTimeout(6000);
  step.push("opened workspace");
  await page.screenshot({ path: `${out}/app-1-workspace.png` });
  // The header button, if this client shows plugin header buttons; else the Command Center.
  const headerButton = page.getByRole("button", { name: /^Router(:| messages)/ }).first();
  if (await headerButton.count()) {
    step.push(`header button: ${await headerButton.getAttribute("aria-label")}`);
    await headerButton.click();
    step.push("clicked header button");
  } else {
    await page.keyboard.press("Control+K");
    await page.waitForTimeout(800);
    await page.keyboard.type("Open Router messages");
    await page.waitForTimeout(1200);
    await page.screenshot({ path: `${out}/app-2-command.png` });
    await page.keyboard.press("Enter");
    step.push("ran command");
  }
  await page.getByTestId("router-messages").first().waitFor({ timeout: 30_000 });
  step.push("panel mounted");
  await page.waitForTimeout(8000);
  await page.screenshot({ path: `${out}/app-3-router-column.png` });
  const listed = await page.locator('[data-testid^="router-conversation-"]').count();
  step.push(`conversations listed: ${listed}`);
  // The most recently active group.
  const group = page.locator('[data-testid^="router-conversation-group:"]');
  if (await group.count()) {
    await group.first().click();
    await page.getByTestId("router-composer").first().waitFor();
    await page.waitForTimeout(4000);
    await page.screenshot({ path: `${out}/app-4-group.png` });
    step.push("opened a group");
    await page.getByTestId("router-back").first().click();
  }
  console.log(JSON.stringify({ result: "OK", step, errors }));
} catch (error) {
  await page.screenshot({ path: `${out}/app-failure.png` }).catch(() => {});
  console.log(JSON.stringify({ result: "FAILED", step, error: String(error).slice(0, 400), errors, text: (await page.locator("body").innerText().catch(() => "")).slice(0, 600) }));
} finally { await browser.close(); }

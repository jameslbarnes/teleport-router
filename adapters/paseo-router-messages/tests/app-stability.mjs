import { chromium } from "@playwright/test";

// READ-ONLY: in the real Paseo web client, opens the Router column in one workspace, opens the most
// recently active group, and samples it every 40 ms for 6 s at two column widths: how often the folded
// notes, message heights and scroll position change. Prints counts only.
// Usage: node tests/app-stability.mjs <app url> <server id> <workspace id>
const [appUrl, serverId, workspaceId] = process.argv.slice(2);
const browser = await chromium.launch({ headless: true });
const results = {};
try {
  for (const width of [1600, 1800]) {
    const page = await browser.newPage({ viewport: { width, height: 1000 } });
    await page.goto(appUrl);
    await page.waitForTimeout(5000);
    await page.goto(new URL(`/h/${serverId}/workspace/${workspaceId}`, appUrl).toString());
    await page.waitForTimeout(8000);
    const button = page.getByRole("button", { name: /^Router(:| messages)/ }).first();
    if (await button.count()) { await button.click(); results[`${width}-opened`] = "header button"; }
    else {
      await page.screenshot({ path: process.env.SHOT_DIR ? `${process.env.SHOT_DIR}/no-button-${width}.png` : `test-results/no-button-${width}.png` });
      await page.keyboard.press("Control+K"); await page.waitForTimeout(800);
      await page.keyboard.type("Open Router messages"); await page.waitForTimeout(1200);
      await page.keyboard.press("Enter");
      results[`${width}-opened`] = "command";
    }
    await page.getByTestId("router-messages").first().waitFor({ timeout: 30_000 });
    await page.locator('[data-testid^="router-conversation-group:"]').first().click();
    await page.getByTestId("router-composer").first().waitFor();
    await page.waitForTimeout(6000);
    const samples = await page.evaluate(async () => {
      const out = [];
      for (let i = 0; i < 150; i++) {
        const stream = document.querySelector('[data-testid="router-stream"]');
        const rows = [...document.querySelectorAll('[data-testid^="router-message"]')].map(row => Math.round(row.getBoundingClientRect().height));
        out.push({ more: document.querySelectorAll('[data-testid="router-more"]').length, rows: rows.join(","), scroll: Math.round(stream?.scrollTop ?? 0), count: rows.length });
        await new Promise(resolve => setTimeout(resolve, 40));
      }
      return out;
    });
    const changes = key => samples.slice(1).filter((sample, i) => sample[key] !== samples[i][key]).length;
    results[width] = { messages: samples.at(-1).count, folded: samples.at(-1).more, foldChanges: changes("more"), heightChanges: changes("rows"), scrollChanges: changes("scroll") };
    await page.close();
  }
  console.log(JSON.stringify(results));
} finally { await browser.close(); }

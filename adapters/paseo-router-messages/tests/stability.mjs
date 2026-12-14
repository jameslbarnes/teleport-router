import { chromium } from "@playwright/test";
import assert from "node:assert/strict";
import { startHarness } from "./harness.ts";

// Does the open conversation hold still? Samples the page every 40 ms for 4 s, at two column widths,
// and counts how often the folded notes, the message heights and the scroll position change.
// Run: node --import tsx tests/stability.mjs
const harness = await startHarness({ mode: "fake" });
const browser = await chromium.launch({ headless: true });
const results = {};
try {
  for (const width of [340, 380, 420]) {
    const page = await browser.newPage({ viewport: { width, height: 860 } });
    await page.goto(`${harness.url}?poll=700`);
    await page.getByTestId("router-conversation-group:field-notes").click();
    await page.getByTestId("router-composer").waitFor();
    await page.waitForTimeout(2500);
    const samples = await page.evaluate(async () => {
      const out = [];
      for (let i = 0; i < 100; i++) {
        const stream = document.querySelector('[data-testid="router-stream"]');
        const rows = [...document.querySelectorAll('[data-testid^="router-message"]')].map(row => Math.round(row.getBoundingClientRect().height));
        out.push({ more: document.querySelectorAll('[data-testid="router-more"]').length, rows: rows.join(","), scroll: Math.round(stream?.scrollTop ?? 0) });
        await new Promise(resolve => setTimeout(resolve, 40));
      }
      return out;
    });
    const changes = key => samples.slice(1).filter((sample, i) => sample[key] !== samples[i][key]).length;
    results[width] = { foldChanges: changes("more"), heightChanges: changes("rows"), scrollChanges: changes("scroll") };
    await page.close();
  }
  console.log(JSON.stringify(results));
  for (const [width, result] of Object.entries(results)) {
    assert.equal(result.foldChanges, 0, `folding flickers at ${width} px`);
    assert.equal(result.heightChanges, 0, `message heights change at ${width} px`);
    assert.equal(result.scrollChanges, 0, `the conversation scrolls by itself at ${width} px`);
  }
  console.log(JSON.stringify({ result: "PASS" }));
} finally {
  await browser.close();
  await harness.close();
}

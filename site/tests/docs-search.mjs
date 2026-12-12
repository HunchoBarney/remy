import assert from "node:assert/strict";
import { createRequire } from "node:module";

const [origin, library = "playwright"] = process.argv.slice(2);
const { chromium } = createRequire(import.meta.url)(library);
const browser = await chromium.launch({ channel: "chrome" });
try {
  const page = await browser.newPage({ viewport: { width: 390, height: 420 } });
  await page.goto(`${origin}/docs`, { waitUntil: "networkidle" });
  await page.getByRole("button", { name: "Search docs" }).click();
  const search = page.getByRole("combobox");
  await search.fill("microphone");
  await page.getByRole("option").first().waitFor();
  await search.press("ArrowUp");
  const visible = await page
    .locator("[role=option][aria-selected=true]")
    .evaluate((row) => {
      const rect = row.getBoundingClientRect();
      const list = row.parentElement.getBoundingClientRect();
      return rect.top >= list.top - 1 && rect.bottom <= list.bottom + 1;
    });
  await search.fill("plans");
  await search.press("Enter");
  await page.waitForTimeout(300);
  const stale = new URL(page.url()).pathname !== "/docs";
  console.log({ visible, stale });
  assert.equal(stale, false);
  assert.equal(visible, true);
  await page.getByRole("option", { name: /Plans/ }).waitFor();
  await search.press("Enter");
  await page.waitForURL(`${origin}/docs/plans`);
} finally {
  await browser.close();
}

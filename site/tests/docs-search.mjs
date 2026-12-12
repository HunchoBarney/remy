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
  const pending = await search.evaluate(async (input) => {
    const change = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    ).set;
    change.call(input, "plans");
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await Promise.resolve();
    const options = document.querySelectorAll("[role=option]").length;
    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );
    return options;
  });
  await page.getByRole("option", { name: /Plans/ }).waitFor({ timeout: 5000 });
  const stale = new URL(page.url()).pathname !== "/docs";
  console.log({ visible, pending, stale });
  assert.equal(pending, 0);
  assert.equal(stale, false);
  assert.equal(visible, true);
  await search.press("Enter");
  await page.waitForURL(`${origin}/docs/plans`);
} finally {
  await browser.close();
}

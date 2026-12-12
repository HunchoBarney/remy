import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

const guide = (slug) =>
  readFile(new URL(`../content/docs/${slug}.mdx`, import.meta.url), "utf8");

test("Fire TV setup enables TV control before starting discovery", async () => {
  const devices = await guide("devices");
  const steps = devices.split("## Fire TV")[1].match(/^\d+\. .+$/gm);
  const enable = steps.findIndex((step) => step.includes("Control my TV"));
  const scan = steps.findIndex((step) => step.includes("Set up…"));
  assert.ok(enable >= 0 && enable < scan);
});

test("the spoken Messages example separates recipient and body with saying", async () => {
  const talking = await guide("talking");
  const example = talking.match(/“Text [^”]+”/i)?.[0] ?? "";
  assert.match(example, /^“Text \S+(?: \S+){0,3} saying .+”$/i);
});

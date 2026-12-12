import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

const { home, outputs } = JSON.parse(
  readFileSync(new URL("../product-shots.json", import.meta.url), "utf8"),
);
const expected = [
  "og-image.png",
  ...["light", "dark"].flatMap((theme) =>
    home.widths.map(
      (width) =>
        `media/home-${home.revision.slice(0, 7)}/${theme}-${width}.webp`,
    ),
  ),
];
if (expected.length !== Object.keys(outputs).length) {
  throw new Error("Product shot manifest has missing or extra files");
}
for (const path of expected) {
  const bytes = readFileSync(new URL(`../public/${path}`, import.meta.url));
  if (createHash("sha256").update(bytes).digest("hex") !== outputs[path]) {
    throw new Error(
      `Product shot ${path} differs from the pinned gallery export`,
    );
  }
}

/**
 * Writes the Home preview's Needs you scene from the brain's own rules: every fixture in test/fixtures/needs-you.ts as
 * Feed.get sends it, times relative to the fixture's now (which the preview pins its clock to), plus each message's text for the detail card.
 * Run from brain/: node --experimental-transform-types scripts/needs-fixtures.ts ../nodes/mac/Home/src/bridge/mock-needs.json
 */
import { writeFileSync } from "node:fs";
import { arrange } from "../src/feed.ts";
import { explain } from "../src/feed-line.ts";
import { ITEMS, NOW, TZ } from "../test/fixtures/needs-you.ts";

const rel = (at: number) => at - NOW;
const items = arrange(ITEMS.map(({ body, ref, ...item }) => ({ ...item, ...explain(item, body, NOW, TZ) })), NOW, TZ)
  .map((item) => ({ ...item, at: rel(item.at), ...(item.due_at !== undefined ? { due_at: rel(item.due_at) } : {}), ...(item.sent_at !== undefined ? { sent_at: rel(item.sent_at) } : {}) }));
const bodies = Object.fromEntries(ITEMS.flatMap((item) => (item.body ?? item.snippet ? [[item.id, item.body ?? item.snippet]] : [])));
writeFileSync(process.argv[2], JSON.stringify({ now: NOW, items, bodies }, null, 1) + "\n");

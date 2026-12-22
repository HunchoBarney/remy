import assert from "node:assert/strict";
import { test } from "node:test";
import OpenAI from "openai";
import { buildAgent, instructions, Turn } from "../src/agent.ts";
import { SqlMemory } from "../src/memory.ts";
import { ERRAND_GUIDE, spoken, WEB_SEARCH_GUIDE, webSearch, written } from "../src/tools/web-search.ts";
import { MEMORY_GUIDE } from "../src/tools/memory.ts";
import { memorySql } from "./sqlite.ts";

test("an answer he reads keeps its lines and loses the same marks", () => {
  const answer = "Two things **tomorrow** ([x.com](https://x.com)):\r\n\r\n\r\n- Lunch   with Jordan \n- [Investor update](https://y.com) .\n";
  assert.equal(written(answer), "Two things tomorrow:\n\n- Lunch with Jordan\n- Investor update.");
  assert.equal(spoken(answer), "Two things tomorrow: - Lunch with Jordan - Investor update.");
});

test("spoken strips citations, links and markdown from a search answer", () => {
  assert.equal(
    spoken("**Sunny**, 64°F in Fremont today ([weather.com](https://weather.com/x?utm_source=openai)). See [the forecast](https://nws.gov) or https://example.com/a ."),
    "Sunny, 64°F in Fremont today. See the forecast or.",
  );
  assert.equal(spoken("## Lakers\nThe Lakers won 112–104."), "Lakers The Lakers won 112–104.");
  assert.equal(spoken("Done."), "Done.");
});

test("web search is OpenAI's hosted tool with low context near the person's time zone", () => {
  const search = webSearch("America/Los_Angeles") as any;
  assert.equal(search.type, "hosted_tool");
  assert.equal(search.providerData.type, "web_search");
  assert.equal(search.providerData.search_context_size, "low");
  assert.deepEqual(search.providerData.user_location, { type: "approximate", timezone: "America/Los_Angeles" });
});

test("the agent offers web search and memory, and tells the model when to use them", () => {
  const node = { device: "mac", tools: [], screen: false, call: async () => ({ ok: true }), status: () => {} };
  const agent = buildAgent(new OpenAI({ apiKey: "x" }), "gpt-6.2-sol", new Turn(node, "hi"), {} as any, "America/Los_Angeles", new SqlMemory(memorySql()));
  const names = agent.tools.map((t) => t.name);
  for (const name of ["web_search", "remember", "forget", "recall"]) assert.ok(names.includes(name), name);
  assert.ok(agent.tools.length <= 32, "jarvis-keys allows at most 32 tools");
  assert.match(String(agent.instructions), /web_search/);
  assert.ok(String(agent.instructions).includes(ERRAND_GUIDE));
  assert.match(String(agent.instructions), /remember/);
});

test("Remy is told to do the work, ask only what he alone knows, and name where web facts came from (KAR-381)", () => {
  assert.match(instructions(true), /Do the work; don't hand it to him/);
  assert.match(instructions(false), /what only he knows/);
  assert.match(WEB_SEARCH_GUIDE, /according to <site>/);
  assert.doesNotMatch(WEB_SEARCH_GUIDE, /no sources/);
  assert.match(MEMORY_GUIDE, /ask once, and remember his answer/);
  assert.match(ERRAND_GUIDE, /official page/);
  assert.match(ERRAND_GUIDE, /at most three options/);
  assert.match(ERRAND_GUIDE, /one or two short sentences, no lists/);
  assert.match(ERRAND_GUIDE, /keep private details out of web searches/);
  assert.match(ERRAND_GUIDE, /Before submitting, paying, buying, booking, signing or cancelling, get his explicit yes for that step through the confirmation flow/);
  assert.match(ERRAND_GUIDE, /if there's no confirmation flow for it, stop at preparation/);
  assert.equal(spoken("Renewal is $84 according to dmv.ca.gov ([dmv.ca.gov](https://www.dmv.ca.gov/x?utm_source=openai))."), "Renewal is $84 according to dmv.ca.gov.");
});

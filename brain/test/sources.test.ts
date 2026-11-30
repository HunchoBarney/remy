import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentInputItem } from "@openai/agents";
import { site, sourcesOf } from "../src/sources.ts";

const AT = Date.UTC(2026, 10, 30, 2);
const answer = (annotations: unknown[]) => ({
  type: "message", role: "assistant", status: "completed",
  content: [{ type: "output_text", text: "Renewal is $84 according to dmv.ca.gov.", providerData: { annotations } }],
}) as AgentInputItem;
const search = (urls: string[]) => ({
  type: "hosted_tool_call", name: "web_search_call", status: "completed",
  providerData: { type: "web_search_call", action: { type: "search", query: "ca registration renewal fee", sources: urls.map((url) => ({ type: "url", url })) } },
}) as unknown as AgentInputItem;

test("sources are the reply's url citations, named by the page's own host and dated when checked", () => {
  const items = [search(["https://www.example.com/other"]), answer([
    { type: "url_citation", url: "https://www.dmv.ca.gov/portal/vehicle-registration/?utm_source=openai", title: "Ignore this title", start_index: 0, end_index: 10 },
    { type: "url_citation", url: "https://www.dmv.ca.gov/portal/vehicle-registration/?utm_source=openai", title: "Twice", start_index: 11, end_index: 20 },
    { type: "url_citation", url: "http://insecure.example/x", title: "Not https", start_index: 21, end_index: 30 },
  ])];
  assert.deepEqual(sourcesOf(items, AT), [{ url: "https://www.dmv.ca.gov/portal/vehicle-registration/", site: "dmv.ca.gov", checked_at: AT }]);
});

test("without citations, the pages the search read are the sources, at most five", () => {
  const urls = Array.from({ length: 7 }, (_, n) => `https://site${n}.example/page`);
  const found = sourcesOf([search(urls), answer([])], AT);
  assert.deepEqual(found.map((source) => source.site), ["site0.example", "site1.example", "site2.example", "site3.example", "site4.example"]);
});

test("a run with no web search has no sources", () => {
  assert.deepEqual(sourcesOf([answer([])], AT), []);
  assert.equal(site("https://www.weather.gov/mtr/"), "weather.gov");
});

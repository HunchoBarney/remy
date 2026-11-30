import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentInputItem } from "@openai/agents";
import OpenAI from "openai";
import { buildAgent, Turn } from "../src/agent.ts";
import { SqlMemory } from "../src/memory.ts";
import { site, sourcesOf } from "../src/sources.ts";
import { Transcript } from "../src/transcript.ts";
import { memorySql } from "./sqlite.ts";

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

test("voice keeps citation deep links and falls back only to successfully opened pages", () => {
  const link = "https://agency.example/app#/renewal:~:text=fee";
  const opened = (status: string, url: string) => ({
    type: "hosted_tool_call", name: "web_search_call", status,
    providerData: { type: "web_search_call", action: { type: "open_page", url } },
  }) as AgentInputItem;
  const calls = [opened("failed", "https://agency.example/unread"), opened("completed", "https://agency.example/read")];
  assert.deepEqual(sourcesOf([...calls, answer([{ type: "url_citation", url: link }])], AT).map((source) => source.url), [link]);
  assert.deepEqual(sourcesOf(calls, AT).map((source) => source.url), ["https://agency.example/read"]);
});

test("a run with no web search has no sources", () => {
  assert.deepEqual(sourcesOf([answer([])], AT), []);
  assert.equal(site("https://www.weather.gov/mtr/"), "weather.gov");
});

test("a Remy turn keeps its sources in the chat transcript, and an old transcript table gains the column", () => {
  const sql = memorySql();
  sql.exec("CREATE TABLE transcript (seq INTEGER PRIMARY KEY AUTOINCREMENT, conversation TEXT NOT NULL, at INTEGER NOT NULL, who TEXT NOT NULL, via TEXT, text TEXT NOT NULL, actions TEXT, exchange TEXT)");
  const transcript = new Transcript(sql, () => AT);
  new Transcript(sql, () => AT);
  const cited = [{ url: "https://www.dmv.ca.gov/portal/vehicle-registration/", site: "dmv.ca.gov", checked_at: AT }];
  const turn = transcript.add({ who: "remy", text: "Renewal is $84 according to dmv.ca.gov.", sources: cited });
  assert.deepEqual(transcript.get(turn.id)?.sources, cited);
  assert.equal(transcript.add({ who: "remy", text: "Done." }).sources, undefined);
});

test("the search's own page list is asked for only with WEB_SEARCH_SOURCES on, which production leaves unset", () => {
  const node = { device: "mac", tools: [], screen: false, call: async () => ({ ok: true }), status: () => {} };
  const settings = (env: Record<string, string>) => (buildAgent(new OpenAI({ apiKey: "x" }), "gpt-6.2-sol", new Turn(node, "hi"), env as any, "America/Los_Angeles", new SqlMemory(memorySql())).modelSettings.providerData);
  assert.deepEqual(settings({}), { include: ["reasoning.encrypted_content"] });
  assert.deepEqual(settings({ WEB_SEARCH_SOURCES: "on" }), { include: ["reasoning.encrypted_content", "web_search_call.action.sources"], max_tool_calls: 3 });
});

test("when every citation is unusable, the pages the search read stand in", () => {
  const found = sourcesOf([search(["https://www.weather.gov/mtr/"]), answer([{ type: "url_citation", url: "http://plain.example/x", start_index: 0, end_index: 3 }])], AT);
  assert.deepEqual(found.map((source) => source.url), ["https://www.weather.gov/mtr/"]);
});

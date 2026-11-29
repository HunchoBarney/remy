import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Runner, system, user } from "@openai/agents";
import { buildAgent, cacheable, type NodeLink, Turn } from "../src/agent.ts";
import { type Budget, keysClient } from "../src/keys.ts";
import { PromptCache } from "../src/prompt-cache.ts";

const INSTALL = "a".repeat(64);
const OTHER = "b".repeat(64);
const MODEL = "gpt-6.2-sol";

test("the eval rejects a cache arm on a model that would skip the experiment", () => {
  for (const arm of ["control", "guide_30m"]) {
    const result = spawnSync(process.execPath, [
      "--experimental-transform-types", "--no-warnings", fileURLToPath(new URL("../evals/run.ts", import.meta.url)),
      "--cache-arm", arm, "--model", "gpt-6-luna",
    ], { encoding: "utf8", env: { ...process.env, REMY_KEYS_TOKEN: "", REMY_KEYS_TOKEN_FILE: "" } });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /--cache-arm requires --model gpt-6\.2-sol/);
  }
});

function gateway(override?: (body: Record<string, any>, number: number) => Response | undefined) {
  const bodies: Record<string, any>[] = [];
  const env = { KEYS_URL: "https://keys.invalid", KEYS_TOKEN: "fixture-install", KEYS: { async fetch(request: Request) {
    const body = await request.json() as Record<string, any>;
    const n = bodies.push(body);
    const mock = override?.(body, n);
    if (mock) return mock;
    return Response.json({
      id: `resp_fixture_${n}`, object: "response", status: "completed", model: MODEL, service_tier: "default",
      output: [{ type: "message", id: `msg_fixture_${n}`, role: "assistant", status: "completed", content: [{ type: "output_text", text: "Done.", annotations: [] }] }],
      usage: { input_tokens: 2000, output_tokens: 10, input_tokens_details: { cached_tokens: 1200, cache_write_tokens: 200 } },
      ...(body.prompt_cache_options?.comparison_response_id ? { prompt_cache_diagnostics: {
        type: "cache_miss", reason: "tools_changed", cache_missed_tokens: 800, comparison_reusable_tokens: 2000,
        prompt: "private-fixture", comparison_response_id: body.prompt_cache_options.comparison_response_id,
      } } : {}),
    });
  } } } as Parameters<typeof keysClient>[0];
  return { bodies, env };
}

test("the brain preserves supported cache options and still forces store off", async () => {
  const g = gateway();
  const client = keysClient(g.env);
  await client.responses.create({ model: MODEL, input: "test" });
  await client.responses.create({ model: MODEL, input: "test", store: true, prompt_cache_options: {
    mode: "implicit", ttl: "30m", comparison_response_id: "resp_fixture_1",
  } } as any);
  assert.equal(g.bodies[0].prompt_cache_options, undefined);
  assert.equal(g.bodies[0].prompt_cache_key, undefined);
  assert.deepEqual(g.bodies[1].prompt_cache_options, { mode: "implicit", ttl: "30m", comparison_response_id: "resp_fixture_1" });
  assert.ok(g.bodies.every((body) => body.store === false));
});

test("diagnostics compare only recent completed calls from the same install and family; logs only safe fields", async (t) => {
  const logs: string[] = [];
  t.mock.method(console, "log", (line: string) => logs.push(line));
  const g = gateway();
  const cache = new PromptCache({ PROMPT_CACHE_DIAGNOSTICS: "on" });
  const call = (install: string, family: "agent" | "judge") =>
    keysClient(g.env, undefined, undefined, "ultrafast", undefined, cache.for(install, family)).responses.create({ model: MODEL, input: "secret request text" });
  await call(INSTALL, "agent");
  await call(OTHER, "agent");
  await call(INSTALL, "judge");
  await call(INSTALL, "agent");
  await call(OTHER, "agent");
  assert.deepEqual(g.bodies.map((body) => body.prompt_cache_options?.comparison_response_id),
    [undefined, undefined, undefined, "resp_fixture_1", "resp_fixture_2"]);
  const rows = logs.map((line) => JSON.parse(line));
  assert.equal(rows[0].diagnosis, undefined);
  assert.deepEqual([rows[3].family, rows[3].cached, rows[3].requested_tier, rows[3].served_tier], ["agent", 1200, "ultrafast", "default"]);
  assert.deepEqual([rows[3].diagnosis, rows[3].reason, rows[3].missed_tokens, rows[3].reusable_tokens], ["cache_miss", "tools_changed", 800, 2000]);
  assert.equal(rows[3].cents, 0.192);
  assert.equal(typeof rows[3].comparison_age_ms, "number");
  assert.doesNotMatch(logs.join("\n"), /fixture|secret request|"id"|aaaaaaaaaaaa/);
});

test("a comparison never uses an old or incomplete response as its baseline", () => {
  const cache = new PromptCache({ PROMPT_CACHE_DIAGNOSTICS: "on" }).for(INSTALL, "agent")!;
  cache.remember({ id: "resp_good", status: "completed" }, 0);
  cache.remember({ id: "resp_incomplete", status: "incomplete" }, 10);
  cache.remember({ id: "not-a-provider-id", status: "completed" }, 20);
  assert.equal(cache.prior(30)?.id, "resp_good");
  assert.equal(cache.prior(55 * 60_000), undefined);
});

test("an evicted comparison retries without the ID once and takes one budget hold", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const g = gateway((body) => body.prompt_cache_options?.comparison_response_id === "resp_evicted"
    ? Response.json({ error: { code: "comparison_not_owned" } }, { status: 400 }) : undefined);
  const cache = new PromptCache({ PROMPT_CACHE_DIAGNOSTICS: "on" }).for(INSTALL, "agent")!;
  cache.remember({ id: "resp_evicted", status: "completed" }, Date.now());
  let checks = 0;
  const charged: number[] = [];
  const budget: Budget = { async check(held) { checks++; return { held }; }, charge(cents) { charged.push(cents); } };
  const client = keysClient(g.env, undefined, undefined, undefined, budget, cache);
  await client.responses.create({ model: MODEL, input: "test", prompt_cache_options: { mode: "implicit", ttl: "30m" } });
  assert.equal(checks, 1);
  assert.deepEqual(charged, [0.192]);
  assert.deepEqual(g.bodies.map((body) => body.prompt_cache_options),
    [{ mode: "implicit", ttl: "30m", comparison_response_id: "resp_evicted" }, { mode: "implicit", ttl: "30m" }]);
  assert.equal(JSON.parse(log.mock.calls[0].arguments[0]).diagnosis, "comparison_not_owned");
  assert.equal(cache.prior(Date.now())?.id, "resp_fixture_2");
});

test("the real SDK marks exactly the stable guide in the opted-in treatment; control and other installs are unmarked", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const g = gateway();
  const node: NodeLink = { device: "Fixture Mac", tools: [], screen: false, status() {}, async call() { assert.fail("Fixture has no live tools"); } };
  const runner = new Runner({ tracingDisabled: true, callModelInputFilter: cacheable });
  const run = async (arm: string, install: string) => {
    const cache = new PromptCache({ PROMPT_CACHE_GUIDE_AB: arm, PROMPT_CACHE_GUIDE_EVAL_INSTALL: INSTALL });
    const turn = new Turn(node, "What's the score?");
    const client = keysClient(g.env, undefined, undefined, undefined, undefined, cache.for(install, "agent"));
    const agent = buildAgent(client, MODEL, turn, {}, "UTC", {} as never);
    assert.equal((await runner.run(agent, [system("Dynamic clock and local data"), user(turn.request)])).finalOutput, "Done.");
  };
  await run("guide_30m", INSTALL);
  await run("control", INSTALL);
  await run("guide_30m", OTHER);
  await run("", INSTALL);
  const [treatment, control, other, off] = g.bodies;
  assert.equal(treatment.input[0].role, "developer");
  assert.equal(treatment.input[0].content[0].type, "input_text");
  assert.notEqual(treatment.input[0].content[0].text, "Dynamic clock and local data");
  assert.deepEqual(treatment.input[0].content[0].prompt_cache_breakpoint, { mode: "explicit", ttl: "30m" });
  assert.deepEqual(treatment.prompt_cache_options, { mode: "implicit", ttl: "30m" });
  assert.equal(treatment.prompt_cache_key, "remy-guide-ab-v1:guide_30m");
  assert.equal(control.prompt_cache_key, "remy-guide-ab-v1:control");
  delete treatment.input[0].content[0].prompt_cache_breakpoint;
  delete treatment.prompt_cache_key;
  delete control.prompt_cache_key;
  assert.deepEqual(treatment, control);
  assert.equal(other.prompt_cache_options, undefined);
  assert.equal(off.prompt_cache_options, undefined);
  assert.equal(other.input[0].content, control.input[0].content[0].text);
  assert.deepEqual(other.input.slice(1), control.input.slice(1));
  assert.deepEqual(other.tools, control.tools);
  assert.deepEqual(off, other);
  assert.deepEqual(log.mock.calls.map((entry) => JSON.parse(entry.arguments[0]).trial), ["guide_30m", "control"]);
});

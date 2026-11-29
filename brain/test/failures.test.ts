import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { screenTrouble } from "../src/agent.ts";
import { failedReply, transient } from "../src/keys.ts";
import { memorySql } from "./sqlite.ts";

const WORKERS = "export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }";
registerHooks({
  resolve: (specifier, context, next) => specifier === "cloudflare:workers"
    ? { url: `data:text/javascript,${encodeURIComponent(WORKERS)}`, shortCircuit: true }
    : next(specifier, context),
});
const { Home } = await import("../src/index.ts");

const usage = { input_tokens: 1, output_tokens: 1, total_tokens: 2, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } };
const said = (text: string) => [{ type: "message", id: "m", role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [] }] }];
const look = [{ type: "computer_call", id: "cc1", call_id: "cc1", action: { type: "screenshot" }, pending_safety_checks: [], status: "completed" }];
const open = (args: Record<string, unknown>) => [{ type: "function_call", id: "fc1", call_id: "c1", name: "open", arguments: JSON.stringify(args), status: "completed" }];
const CUA_DOWN = "Install Cua Driver in Applications before connecting.";
const HELPER = "I can't control the screen right now because Remy's screen helper didn't start. Quit and reopen Remy, then try again.";
const SHOT = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

/**
 * One request on a Mac with the screen allowed: the model answers its nth call with model(n), an output or a status to
 * fail with, and the node answers each tool call with node(tool, args).
 */
async function request(text: string, model: (n: number, body: any) => unknown[] | number, node: (tool: string, args: any) => Record<string, unknown>, prepare?: (home: InstanceType<typeof Home>) => void) {
  const stored = new Map<string, unknown>();
  const work: Promise<unknown>[] = [];
  const ctx = {
    storage: {
      sql: memorySql(),
      get: async (key: string) => structuredClone(stored.get(key)),
      put: async (key: string | Record<string, unknown>, value?: unknown) => {
        for (const [k, v] of typeof key === "string" ? [[key, value]] : Object.entries(key)) stored.set(k as string, structuredClone(v));
      },
      delete: async (keys: string | string[]) => { for (const key of [keys].flat()) stored.delete(key); },
      setAlarm: async () => {},
    },
    getWebSockets: () => [],
    waitUntil: (promise: Promise<unknown>) => { work.push(promise); },
  };
  const bodies: any[] = [];
  const KEYS = { fetch: async (request: Request) => {
    const body = await request.json();
    bodies.push(body);
    const output = model(bodies.length, body);
    if (typeof output === "number") return Response.json({ error: { message: "upstream exploded at keys.internal:8443" } }, { status: output });
    return Response.json({ id: `r${bodies.length}`, object: "response", status: "completed", output, usage });
  } };
  const directory = { spendCheck: async () => ({ held: 0 }), spendCharge: async () => {}, callsTake: async (_home: string, _service: string, count: number) => ({ granted: count }) };
  const home = new Home(ctx as never, {
    KEYS, KEYS_URL: "https://keys.test", KEYS_TOKEN: "t", MODEL: "gpt-6.2-sol",
    DIRECTORY: { idFromName: () => "directory", get: () => directory },
  } as never);
  prepare?.(home);
  const sent: any[] = [];
  const calls: [string, any][] = [];
  const ws = {
    serializeAttachment() {},
    deserializeAttachment: () => ({ home: "owner", device: "mac", timeZone: "UTC", screen: true }),
    send: (message: string) => {
      const parsed = JSON.parse(message);
      sent.push(parsed);
      if (parsed.type !== "call") return;
      calls.push([parsed.tool, parsed.args]);
      setTimeout(() => home.webSocketMessage(ws as never, JSON.stringify({ type: "result", id: parsed.id, ...node(parsed.tool, parsed.args) })), 0);
    },
  };
  await home.webSocketMessage(ws as never, JSON.stringify({ type: "request", id: "r", text }));
  for (let i = 0; i < 600 && !sent.some((message) => message.type === "reply"); i++) await new Promise((resolve) => setTimeout(resolve, 5));
  await Promise.allSettled(work);
  return { reply: sent.find((message) => message.type === "reply"), bodies, calls };
}

const screenOffered = (body: any) => (body.tools ?? []).some((t: any) => /computer/.test(t.type) || ["get_window_state", "click", "type_text"].includes(t.name));
const screenshots = (calls: [string, any][]) => calls.filter(([tool, args]) => tool === "computer" && args.action?.type === "screenshot").length;
const busy = { ok: false, error: "Mail's Accessibility window is in use by another run.", busy: { app: "Mail", run: "other" } };
const skipBusyWait = (home: InstanceType<typeof Home>) => home["waits"].set("other", "r");

test("KAR-355: a lost batch reply is indeterminate, not a clean failure", async ({ mock }) => {
  const sent: Record<string, unknown>[] = [];
  const ws = {
    deserializeAttachment: () => ({ device: "mac" }),
    send: (data: string) => { sent.push(JSON.parse(data)); },
  } as unknown as WebSocket;
  const home = new Home({ storage: { sql: memorySql(), get: async () => undefined }, getWebSockets: () => [ws] } as never, {} as never);
  const node = await home["link"](ws, "test-run", Date.now());
  mock.timers.enable({ apis: ["setTimeout"] });
  const batch = node.call("run_steps", { steps: [{ click: { element_token: "fixture-token" } }] });
  const read = node.call("get_window_state", { pid: 1, window_id: 2 });
  mock.timers.tick(30_000);
  assert.deepEqual(await batch, { ok: false, effect: "indeterminate", error: "run_steps took too long. Inspect the window; do not repeat the batch." });
  assert.deepEqual(await read, { ok: false, error: "get_window_state took too long" });
  assert.deepEqual(sent.map((message) => message.tool), ["run_steps", "get_window_state"]);
});

test("KAR-320: a screenshot that fails twice reruns the request without the screen, and a direct tool does it", async () => {
  const { reply, bodies, calls } = await request("open Safari", (n) => (n === 1 ? look : n === 2 ? said("Your screen looks blank.") : open({ app: "Safari", final: true })),
    (tool) => (tool === "computer" ? { ok: false, error: CUA_DOWN } : { ok: true, text: "Opened Safari." }));
  assert.equal(screenshots(calls), 2, "the failed screenshot is tried once more");
  assert.equal(bodies.length, 3);
  assert.equal(screenOffered(bodies[0]), true);
  assert.equal(screenOffered(bodies[2]), false, "the fallback run is offered no computer tool");
  assert.match(JSON.stringify(bodies[2].input), /The screen can't be used this turn/);
  assert.deepEqual([reply.text, reply.state], ["Opened Safari.", "done"]);
});

test("KAR-320: a run a direct tool already finished after a failed screenshot isn't run again without the screen", async () => {
  const { reply, bodies } = await request("open Safari", (n) => (n === 1 ? look : n === 2 ? open({ app: "Safari", final: true }) : said("Opening Safari again.")),
    (tool) => (tool === "computer" ? { ok: false, error: CUA_DOWN } : { ok: true, text: "Opened Safari." }));
  assert.equal(bodies.length, 2, "no fallback run");
  assert.deepEqual([reply.text, reply.state], ["Opened Safari.", "done"]);
});

test("KAR-320: a screenshot that fails twice with no other way through says the screen helper didn't start, never the node's words", async () => {
  const { reply, bodies } = await request("click the blue button", (n) => (n === 1 ? look : n === 2 ? said("Done.") : 502),
    () => ({ ok: false, error: CUA_DOWN }));
  assert.equal(bodies.length, 3);
  assert.ok(JSON.stringify(bodies[2].input).includes(HELPER), "the fallback run is told the sentence to say");
  assert.deepEqual([reply.text, reply.state], [HELPER, "error"]);
  assert.doesNotMatch(reply.text, /Cua Driver|Applications|connecting|keys\.internal/);
});

test("KAR-320: a screenshot that fails once and then works is retried, and the run carries on with the screen", async () => {
  let shots = 0;
  const { reply, bodies, calls } = await request("what's on my screen", (n) => (n === 1 ? look : said("Safari is showing the news.")),
    () => (++shots === 1 ? { ok: false, error: "Cua timed out. A dispatched action may have completed; inspect before retrying." } : { ok: true, image: SHOT }));
  assert.equal(screenshots(calls), 2);
  assert.equal(bodies.length, 2, "no fallback run");
  assert.match(JSON.stringify(bodies[1].input), /data:image\/png;base64,iVBOR/);
  assert.deepEqual([reply.text, reply.state], ["Safari is showing the news.", "done"]);
});

test("KAR-320: a click that misses, or an app another run holds, isn't a broken screen, so there's no fallback run", async () => {
  const click = [{ type: "computer_call", id: "cc1", call_id: "cc1", action: { type: "click", x: 10, y: 10, button: "left" }, pending_safety_checks: [], status: "completed" }];
  for (const failed of [{ ok: false, error: "Nothing to click at that point." }, busy]) {
    const { reply, bodies } = await request("click send", (n) => (n === 1 ? click : said("I couldn't click it.")),
      (_tool, args) => (args.action?.type === "screenshot" ? { ok: true, image: SHOT } : failed), skipBusyWait);
    assert.equal(bodies.length, 2, "no fallback run");
    assert.equal(screenOffered(bodies[1]), true);
    assert.deepEqual([reply.text, reply.state], ["I couldn't click it.", "done"]);
  }
});

for (const mode of ["valid", "action failed", "screenshot missing"]) {
  test(`KAR-355: a computer fallback with ${mode} sends paired, usable Responses outputs`, async () => {
    const png = "iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAADUlEQVR4nGP4z8AARAAI/gH/xp559wAAAABJRU5ErkJggg==";
    const ax = [{ type: "function_call", id: "fc_ax", call_id: "call_ax", name: "click",
      arguments: JSON.stringify({ pid: 1, window_id: 2, element_token: "fixture-token" }), status: "completed" }];
    const actions = [
      { type: "move", x: 1, y: 0 },
      { type: "scroll", x: 1, y: 0, scroll_x: 0, scroll_y: 100 },
      { type: "click", x: 1, y: 0, button: "left" },
    ];
    const batch = [{ type: "computer_call", id: "cc_batch", call_id: "call_batch", actions, pending_safety_checks: [], status: "completed" }];
    let captures = 0;
    const { reply, bodies, calls } = await request("click the button in the window", (n, body) => {
      if (body.input.some((item: any) => item.type === "computer_call_output" && !URL.canParse(item.output.image_url))) return 400;
      return [ax, look, batch][n - 1] ?? said(mode === "screenshot missing" && n === 5 ? "I couldn't use the screen just now. Try again in a moment." : "I couldn't confirm it.");
    }, (tool, args) => {
      if (tool === "click") return { ok: false, error: "The AX target changed." };
      if (args.action?.type === "click" && mode === "action failed") return { ok: false, error: "No target at that point." };
      if (args.action?.type === "screenshot") return ++captures > 1 && mode === "screenshot missing" ? { ok: true } : { ok: true, image: png };
      return { ok: true };
    }, (home) => void home["ctx"].storage.put("nodeTools", [{
      name: "click", description: "Click an exact AX element",
      input_schema: { type: "object", properties: { pid: { type: "integer" }, window_id: { type: "integer" }, element_token: { type: "string" } } },
    }]));
    const input = bodies[3].input as any[];
    const pairs = input.filter((item) => /^(computer|function)_call(_output)?$/.test(item.type))
      .map((item) => [item.type, item.call_id]);
    assert.deepEqual(pairs, [
      ["function_call", "call_ax"], ["function_call_output", "call_ax"],
      ["computer_call", "cc1"], ["computer_call_output", "cc1"],
      ["computer_call", "call_batch"], ["computer_call_output", "call_batch"],
    ]);
    const batchCall = input.find((item) => item.type === "computer_call" && item.call_id === "call_batch");
    assert.deepEqual(batchCall.actions, actions);
    assert.equal(batchCall.action, undefined);
    const urls = input.filter((item) => item.type === "computer_call_output").map((item) => item.output.image_url);
    assert.deepEqual(urls, [png, mode === "valid" ? png : SHOT].map((image) => `data:image/png;base64,${image}`));
    const failureNote = (item: any) => item.role === "developer" && JSON.stringify(item.content).includes("the image is a placeholder");
    assert.equal(input.some(failureNote), mode !== "valid");
    assert.deepEqual(calls.map(([tool, args]) => tool === "computer" ? args.action.type : tool), [
      "click", "screenshot", "move", "scroll", "click",
      ...(mode === "action failed" ? [] : mode === "screenshot missing" ? ["screenshot", "screenshot"] : ["screenshot"]),
    ]);
    assert.equal(reply.state, "done");
    assert.equal(bodies.length, mode === "screenshot missing" ? 5 : 4);
    if (mode === "screenshot missing") {
      assert.equal(screenOffered(bodies[4]), false);
      assert.ok(bodies[4].input.every((item: any) => !/^(computer|function)_call/.test(item.type)));
    }
  });
}

test("KAR-320: a screenshot of an app another run holds isn't retried or taken for a broken screen", async () => {
  const { reply, bodies, calls } = await request("what's in Mail", (n) => (n === 1 ? look : said("Mail is busy with another run.")),
    () => busy, skipBusyWait);
  assert.equal(screenshots(calls), 1, "a busy app isn't asked again");
  assert.equal(bodies.length, 2, "no fallback run");
  assert.equal(screenOffered(bodies[1]), true);
  assert.deepEqual([reply.text, reply.state], ["Mail is busy with another run.", "done"]);
});

test("KAR-320: a screenshot retry that finds a busy app isn't taken for a broken screen", async () => {
  let shots = 0;
  const { reply, bodies, calls } = await request("what's in Mail", (n) => (n === 1 ? look : said("Mail is busy with another run.")),
    () => (++shots === 1 ? { ok: false, error: "No screenshot." } : busy), skipBusyWait);
  assert.equal(screenshots(calls), 2, "only the initial failure gets a retry");
  assert.equal(bodies.length, 2, "no fallback run");
  assert.equal(screenOffered(bodies[1]), true);
  assert.deepEqual([reply.text, reply.state], ["Mail is busy with another run.", "done"]);
});

test("KAR-320: a model 5xx before anything was done is retried once; after a step it isn't, and the reply says to check", async () => {
  const fresh = await request("hi there", (n) => (n === 1 ? 502 : said("Hi.")), () => ({ ok: true }));
  assert.deepEqual([fresh.bodies.length, fresh.reply.text, fresh.reply.state], [2, "Hi.", "done"]);

  const twice = await request("hi there", () => 502, () => ({ ok: true }));
  assert.deepEqual([twice.bodies.length, twice.reply.text, twice.reply.state], [2, "I couldn't finish that because my model didn't answer. Try again in a moment.", "error"]);

  const partway = await request("open Notes and write a list", (n) => (n === 1 ? open({ app: "Notes" }) : 502), () => ({ ok: true, text: "Opened Notes." }));
  assert.equal(partway.bodies.length, 2, "not retried once a step ran");
  assert.deepEqual([partway.reply.text, partway.reply.state], ["Something went wrong partway through, so check what changed before you try again.", "error"]);
});

test("KAR-320: screenTrouble turns the node's error into one plain sentence that says what to do", () => {
  assert.equal(screenTrouble("Remy can't see the screen without Screen Recording. Use the accessibility tools instead."),
    "I can't see your screen because Remy doesn't have Screen Recording. Turn it on in System Settings, Privacy & Security, Screen Recording.");
  assert.equal(screenTrouble("Remy needs Accessibility to click."),
    "I can't control the screen because Remy doesn't have Accessibility. Turn it on in System Settings, Privacy & Security, Accessibility.");
  for (const error of [CUA_DOWN, "The required Cua Driver Local build is missing from Applications. Restore the pinned migration dependency before connecting.", "driver crashed"]) {
    assert.equal(screenTrouble(error), HELPER, error);
  }
  assert.equal(screenTrouble("no screenshot"), "I couldn't use the screen just now. Try again in a moment.");
});

test("KAR-320: only timeouts, 5xx and dropped connections are worth asking again, and no reply repeats the error", () => {
  assert.equal(transient(Object.assign(new Error("Internal"), { status: 502 })), true);
  assert.equal(transient(Object.assign(new Error("Bad"), { status: 400 })), false);
  assert.equal(transient(Object.assign(new Error("limit"), { status: 429, code: "daily_limit" })), false);
  assert.equal(transient(new Error("Request timed out.")), true);
  assert.equal(transient(new Error("Connection error.")), true);
  assert.equal(transient(new Error("needs consent")), false);
  const leaked = new Error("ECONNRESET at keys.internal:8443 token=jv1_secret");
  for (const acted of [false, true]) assert.doesNotMatch(failedReply(leaked, acted), /ECONNRESET|keys\.internal|jv1_/);
});

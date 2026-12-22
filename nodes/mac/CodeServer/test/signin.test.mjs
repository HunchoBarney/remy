// The adapter's sign-in rules against a stubbed T3 client: the busy hold that keeps idle exit
// away from a sign-in in progress, and the URL check on what auth.connect may relay.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, describe, test } from "node:test";
import { pathToFileURL } from "node:url";
import { bundle } from "../build.mjs";
import { sleep } from "./harness.mjs";

const GOOD_URL = "https://auth.openai.com/oauth/authorize?client_id=app&code_challenge=abc&state=xyz";

let dir;
let Adapter;
let signInLink;
before(async () => {
  dir = mkdtempSync(join(tmpdir(), "remy-signin-test-"));
  const file = join(dir, "adapter.mjs");
  await bundle("src/adapter.ts", file);
  ({ Adapter, signInLink } = await import(pathToFileURL(file).href));
});
const adapters = [];
afterEach(() => Promise.all(adapters.splice(0).map((adapter) => adapter.shutdown())));
after(() => rmSync(dir, { recursive: true, force: true }));

/** A T3 client whose sign-in flow the test drives by pushing auth states. */
const stubT3 = (authorizationUrl, answers = {}) => {
  const calls = [];
  const subscriptions = [];
  const rpc = new Proxy({}, { get: (_, name) => (payload) => ({ name, payload }) });
  const state = (phase, url = null) => ({ instanceId: "codex", phase, flowId: "flow-1", authorizationUrl: url, interaction: null });
  const client = {
    rpc,
    calls,
    async call({ name, payload }) {
      calls.push(name);
      if (answers[name]) return answers[name](state);
      if (name === "provider.auth.start") return state("waiting", authorizationUrl);
      if (name === "provider.auth.cancel") return state("cancelled");
      throw new Error(`unexpected ${name}`);
    },
    subscribe({ name }, onItem) {
      const subscription = { name, onItem, cancelled: false };
      subscriptions.push(subscription);
      return async () => {
        subscription.cancelled = true;
      };
    },
    async close() {},
    push(phase, url) {
      for (const subscription of subscriptions) if (!subscription.cancelled) subscription.onItem(state(phase, url));
    },
    subscriptions,
  };
  return client;
};

const startAdapter = ({ client, idleExitSeconds, signInHoldMs }) => {
  const lines = [];
  const exits = [];
  const adapter = new Adapter({
    options: { baseDir: dir, allowedRoots: [dir], serverEntry: undefined, idleExitSeconds },
    diagnostics: { log() {}, redact() {} },
    write: (line) => lines.push(JSON.parse(line)),
    exit: (code) => exits.push(code),
    signInHoldMs,
  });
  adapters.push(adapter);
  adapter.greeted = true;
  adapter.connection = {
    client,
    server: { stop: async () => true, killNow() {}, exited: new Promise(() => {}) },
    cancelAuthWatch: async () => {},
    cancelThreadWatch: async () => {},
  };
  let nextId = 1;
  const request = async (method, params = {}) => {
    const id = nextId++;
    adapter.receive({ kind: "line", text: JSON.stringify({ id, method, params }) });
    for (let waited = 0; waited < 5000; waited += 10) {
      const reply = lines.find((line) => line.id === id);
      if (reply) return reply;
      await sleep(10);
    }
    throw new Error(`no reply to ${method}`);
  };
  const idleExited = () => lines.some((line) => line.event === "idle.exit");
  return { adapter, lines, exits, request, idleExited };
};

const waitUntil = async (predicate, ms) => {
  for (let waited = 0; waited < ms && !predicate(); waited += 10) await sleep(10);
  return predicate();
};

describe("sign-in keeps the helper busy", () => {
  test("no idle exit while the sign-in is in progress; idle exit once T3's flow succeeds", async () => {
    const client = stubT3(GOOD_URL);
    const helper = startAdapter({ client, idleExitSeconds: 0.2, signInHoldMs: 60_000 });
    const reply = await helper.request("auth.connect");
    assert.deepEqual(reply.result, { url: GOOD_URL });
    await sleep(800);
    assert.equal(helper.idleExited(), false, "idle exit waits for the sign-in");
    assert.deepEqual(helper.exits, []);
    client.push("verifying");
    await sleep(400);
    assert.equal(helper.idleExited(), false, "verifying is still in progress");
    client.push("succeeded");
    assert.ok(await waitUntil(() => helper.exits.length > 0, 2000), "idle exit follows the finished sign-in");
    assert.equal(helper.idleExited(), true);
    assert.deepEqual(helper.exits, [0]);
    assert.ok(client.subscriptions.every((subscription) => subscription.cancelled));
  });

  for (const phase of ["failed", "cancelled"]) {
    test(`a ${phase} sign-in releases the hold`, async () => {
      const client = stubT3(GOOD_URL);
      const helper = startAdapter({ client, idleExitSeconds: 0.2, signInHoldMs: 60_000 });
      await helper.request("auth.connect");
      await sleep(500);
      assert.equal(helper.idleExited(), false);
      client.push(phase);
      assert.ok(await waitUntil(() => helper.exits.length > 0, 2000));
    });
  }

  test("the hold ends at its cap and idle exit applies again", async () => {
    const client = stubT3(GOOD_URL);
    const helper = startAdapter({ client, idleExitSeconds: 0.2, signInHoldMs: 600 });
    await helper.request("auth.connect");
    await sleep(400);
    assert.equal(helper.idleExited(), false);
    assert.ok(await waitUntil(() => helper.exits.length > 0, 2000), "idle exit after the cap");
    assert.ok(client.subscriptions.every((subscription) => subscription.cancelled));
  });
});

describe("pressing Connect again", () => {
  const provider = (status) => () => ({ providers: [{ instanceId: "codex", enabled: true, auth: { status }, installed: true }] });

  test("while the page waits it opens the same one, and the helper stays busy throughout", async () => {
    const client = stubT3(GOOD_URL);
    const helper = startAdapter({ client, idleExitSeconds: 0.2, signInHoldMs: 60_000 });
    await helper.request("auth.connect");
    assert.deepEqual((await helper.request("auth.connect")).result, { url: GOOD_URL });
    assert.equal(client.calls.filter((name) => name === "provider.auth.start").length, 1);
    await sleep(500);
    assert.equal(helper.idleExited(), false);
    client.push("succeeded");
    assert.ok(await waitUntil(() => helper.exits.length > 0, 2000));
  });

  test("once he has finished in the browser there is no page to open and nothing starts over", async () => {
    const client = stubT3(GOOD_URL, { "server.refreshProviders": provider("authenticated") });
    const helper = startAdapter({ client, idleExitSeconds: 0.3, signInHoldMs: 60_000 });
    await helper.request("auth.connect");
    client.push("verifying");
    assert.equal((await helper.request("auth.connect")).error?.code, "stale");
    await sleep(600);
    assert.equal(helper.idleExited(), false, "the sign-in being checked still holds the helper");
    client.push("succeeded");
    assert.equal((await helper.request("auth.connect")).error?.code, "stale", "his account hasn't reached Swift yet");
    assert.equal(client.calls.filter((name) => name === "provider.auth.start").length, 1);
  });

  for (const phase of ["failed", "cancelled"]) {
    test(`after a ${phase} sign-in it starts a new one`, async () => {
      const client = stubT3(GOOD_URL);
      const helper = startAdapter({ client, idleExitSeconds: 0, signInHoldMs: 60_000 });
      await helper.request("auth.connect");
      client.push("verifying");
      client.push(phase);
      assert.deepEqual((await helper.request("auth.connect")).result, { url: GOOD_URL });
      assert.equal(client.calls.filter((name) => name === "provider.auth.start").length, 2);
    });
  }

  test("signed out again since, it starts a new one", async () => {
    const client = stubT3(GOOD_URL, { "server.refreshProviders": provider("unauthenticated") });
    const helper = startAdapter({ client, idleExitSeconds: 0, signInHoldMs: 60_000 });
    await helper.request("auth.connect");
    client.push("succeeded");
    assert.deepEqual((await helper.request("auth.connect")).result, { url: GOOD_URL });
    assert.equal(client.calls.filter((name) => name === "provider.auth.start").length, 2);
  });

  test("a sign-in whose page comes late still holds the helper after one that couldn't start", async () => {
    let attempts = 0;
    const client = stubT3(GOOD_URL, {
      "provider.auth.start": (state) => {
        if (attempts++ === 0) throw new Error("no");
        return state("starting");
      },
    });
    const helper = startAdapter({ client, idleExitSeconds: 0.2, signInHoldMs: 60_000 });
    assert.equal((await helper.request("auth.connect")).error?.code, "unavailable");
    const second = helper.request("auth.connect");
    await sleep(500);
    assert.equal(helper.idleExited(), false);
    client.push("waiting", GOOD_URL);
    assert.deepEqual((await second).result, { url: GOOD_URL });
    await sleep(500);
    assert.equal(helper.idleExited(), false);
  });
});

describe("auth.connect relays only a bare auth.openai.com URL", () => {
  const refused = [
    "https://user:pass@auth.openai.com/oauth/authorize?state=x",
    "https://user@auth.openai.com/oauth/authorize?state=x",
    "https://auth.openai.com:443/oauth/authorize?state=x",
    "https://auth.openai.com:8443/oauth/authorize?state=x",
    "https://auth.openai.com/oauth/authorize?state=x&login_hint=person%40example.com",
    "https://auth.openai.com/oauth/authorize?id_token_hint=eyJ.fake.token&state=x",
    "https://auth.openai.com/oauth/authorize?LOGIN_HINT=x",
    "http://auth.openai.com/oauth/authorize",
    "https://auth.openai.com.example.com/oauth/authorize",
  ];
  for (const url of refused) {
    test(`refuses ${url}`, async () => {
      const client = stubT3(url);
      const helper = startAdapter({ client, idleExitSeconds: 0, signInHoldMs: 60_000 });
      const reply = await helper.request("auth.connect");
      assert.equal(reply.error?.code, "unavailable");
      assert.equal(JSON.stringify(helper.lines).includes("auth.openai.com"), false, "the URL never crosses stdio");
      assert.ok(client.calls.includes("provider.auth.cancel"), "T3's flow is cancelled");
      assert.ok(client.subscriptions.every((subscription) => subscription.cancelled));
      assert.equal(helper.adapter.signIn, undefined);
    });
  }

  test("signInLink: no URL yet, a good URL, and the interaction URL", () => {
    assert.equal(signInLink({ authorizationUrl: null }), undefined);
    assert.equal(signInLink({ authorizationUrl: GOOD_URL }), GOOD_URL);
    assert.equal(signInLink({ authorizationUrl: null, interaction: { type: "browser", url: GOOD_URL } }), GOOD_URL);
    for (const url of refused) assert.equal(signInLink({ authorizationUrl: url }), null, url);
  });
});

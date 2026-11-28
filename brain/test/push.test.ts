import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { confirmPush, Push, registration, replyPush, type Transport } from "../src/push.ts";
import { memorySql } from "./sqlite.ts";

const WORKERS = "export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }";
registerHooks({
  resolve: (specifier, context, next) => specifier === "cloudflare:workers"
    ? { url: "data:text/javascript," + encodeURIComponent(WORKERS), shortCircuit: true }
    : next(specifier, context),
});
const { Home } = await import("../src/index.ts");

type Socket = { sent: any[]; closed: number[]; serializeAttachment(value: unknown): void; deserializeAttachment(): any; send(message: string): void; close(code: number): void };

function socket(attachment: Record<string, unknown>): Socket {
  let state = structuredClone(attachment);
  const sent: any[] = [];
  const closed: number[] = [];
  return {
    sent, closed,
    serializeAttachment: (value) => { state = structuredClone(value) as Record<string, unknown>; },
    deserializeAttachment: () => structuredClone(state),
    send: (message) => {
      if (closed.length) throw new TypeError("Can't call WebSocket send() after close().");
      sent.push(JSON.parse(message));
    },
    close: (code) => { closed.push(code); },
  };
}

const usage = { input_tokens: 1, output_tokens: 1, total_tokens: 2, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } };
const call = (id: string, name: string, args: unknown) => ({ type: "function_call", id: "fc_" + id, call_id: id, name, arguments: JSON.stringify(args), status: "completed" });
const say = (text: string) => ({ type: "message", id: "m", role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [] }] });

/** A P-256 key as an APNs .p8 file holds it, and its public half to check the provider token with. */
async function apnsKey() {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]) as CryptoKeyPair;
  const der = Buffer.from(await crypto.subtle.exportKey("pkcs8", pair.privateKey)).toString("base64");
  return { pem: "-----BEGIN PRIVATE KEY-----\n" + der.match(/.{1,64}/g)!.join("\n") + "\n-----END PRIVATE KEY-----\n", publicKey: pair.publicKey };
}

const TOKEN = "ab".repeat(32);
const IOS = { device: { kind: "ios", name: "Karanvir's iPhone" }, runs: true };

/** A home whose model answers with script(body), with APNs configured and its transport stubbed: every push lands in `pushes`. */
async function home(script: (body: any) => unknown[] | Promise<unknown[]>, answer: () => { status: number; reason?: string } = () => ({ status: 200 })) {
  const stored = new Map<string, unknown>();
  const sockets: Socket[] = [];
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
    getWebSockets: () => sockets.filter((ws) => !ws.closed.length),
    acceptWebSocket: (ws: Socket) => { sockets.push(ws); },
    waitUntil: (promise: Promise<unknown>) => { work.push(promise); },
  };
  const keys = { status: 200 };
  const KEYS = { fetch: async (request: Request) => request.method === "GET" ? new Response("{}", { status: keys.status }) : Response.json({ id: "r", object: "response", status: "completed", output: await script(await request.json()), usage }) };
  const directory = { bound: "owner" as string | null, spendCheck: async () => undefined, spendCharge: async () => {}, home: async () => directory.bound, kindOf: async (_node: string, kind: string) => (directory.bound ? kind : null) };
  const instance = new Home(ctx as never, {
    KEYS, KEYS_URL: "https://keys.test", KEYS_TOKEN: "t", MODEL: "gpt-test", DIRECTORY: { idFromName: () => "directory", get: () => directory },
  } as never);
  const key = await apnsKey();
  const pushes: { url: string; headers: Record<string, string>; body: any }[] = [];
  const transport: Transport = async (request) => {
    pushes.push({ ...request, body: JSON.parse(request.body) });
    return answer();
  };
  (instance as any).push = new Push({ APNS_KEY: key.pem, APNS_KEY_ID: "KEY1234567", APNS_TEAM_ID: "TEAM123456" }, transport);
  const tell = (ws: Socket, message: Record<string, unknown>) => instance.webSocketMessage(ws as never, JSON.stringify(message));
  const settled = async () => {
    for (let i = 0; i < 20; i++) {
      await Promise.allSettled(work);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  };
  /** A socket the Worker routed (it carries its install, whose registered kind the Directory confirms at hello), or with `install: null` one it didn't. */
  const connect = async (conn: string, hello: Record<string, unknown>, node = conn.padEnd(64, "0"), install: string | null = "jv1_" + node.slice(0, 43)) => {
    const ws = socket({ home: "owner", node, conn, at: sockets.length + 1, checked: Date.now(), ...(install ? { install } : {}) });
    sockets.push(ws);
    await tell(ws, { type: "hello", tools: [], time_zone: "UTC", ...hello });
    return ws;
  };
  const close = async (ws: Socket) => {
    ws.closed.push(1001);
    await instance.webSocketClose(ws as never);
  };
  return { instance, tell, settled, connect, close, stored, pushes, directory, keys, publicKey: key.publicKey };
}

/** What a push sealed for its install, opened with the key the brain gave the install at register. */
async function opened(push: { body: any }, key: string, node: string) {
  const aes = await crypto.subtle.importKey("raw", Buffer.from(key, "base64url"), "AES-GCM", false, ["decrypt"]);
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: Buffer.from(push.body.remy.iv, "base64url"), additionalData: new TextEncoder().encode(node) }, aes, Buffer.from(push.body.remy.data, "base64url"));
  return JSON.parse(new TextDecoder().decode(plain));
}

/** Everything a push sends Apple except the sealed data. */
const outside = (push: { url: string; headers: Record<string, string>; body: any }) => JSON.stringify({ ...push, body: { ...push.body, remy: { ...push.body.remy, data: "" } } });

const errors = (ws: Socket) => ws.sent.filter((message) => message.type === "error").map((message) => message.error);

test("push.register takes a 64–200 character hex token and a known env, and nothing else", () => {
  assert.deepEqual(registration({ token: "AB".repeat(32), env: "sandbox" }), { token: TOKEN, env: "sandbox" });
  assert.deepEqual(registration({ token: "a".repeat(200), env: "production" }), { token: "a".repeat(200), env: "production" });
  assert.equal(registration({ token: "a".repeat(63), env: "sandbox" }), undefined);
  assert.equal(registration({ token: "a".repeat(201), env: "sandbox" }), undefined);
  assert.equal(registration({ token: "zz".repeat(32), env: "sandbox" }), undefined);
  assert.equal(registration({ token: TOKEN + "/../x", env: "sandbox" }), undefined);
  assert.equal(registration({ token: TOKEN, env: "staging" }), undefined);
  assert.equal(registration({ token: 42, env: "sandbox" }), undefined);
});

test("an iPhone's push.register is stored by its install's SHA-256 and replaced by the next; a bad token or another kind of device is refused", async () => {
  const { tell, connect, stored } = await home(() => [say("ok")]);
  const phone = await connect("phone-1", IOS);
  await tell(phone, { type: "push.register", token: TOKEN, env: "sandbox", install: "f".repeat(64) });
  const first = stored.get("push:" + "phone-1".padEnd(64, "0")) as any;
  assert.deepEqual({ ...first, key: undefined }, { token: TOKEN, env: "sandbox", key: undefined }, "keyed by the socket's install, not by anything the node said");
  assert.match(first.key, /^[A-Za-z0-9_-]{43}$/, "a 256-bit key in base64url without padding");
  assert.deepEqual(phone.sent.filter((message) => message.type === "push.registered"), [{ type: "push.registered", env: "sandbox", key: first.key }]);
  await tell(phone, { type: "push.register", token: "cd".repeat(40), env: "production" });
  const second = stored.get("push:" + "phone-1".padEnd(64, "0")) as any;
  assert.deepEqual([second.token, second.env], ["cd".repeat(40), "production"]);
  assert.notEqual(second.key, first.key, "registering again rotates the key");
  assert.equal(phone.sent.filter((message) => message.type === "push.registered").at(-1).key, second.key);
  await tell(phone, { type: "push.register", token: "nothex", env: "sandbox" });
  assert.deepEqual(errors(phone), ["bad_push_token"]);
  assert.deepEqual(stored.get("push:" + "phone-1".padEnd(64, "0")), second, "a bad register keeps the last good one");

  const mac = await connect("mac-1", { device: "mac" });
  const pc = await connect("pc-1", { device: { kind: "windows", name: "PC" } });
  await tell(mac, { type: "push.register", token: TOKEN, env: "sandbox" });
  await tell(pc, { type: "push.register", token: TOKEN, env: "sandbox" });
  assert.deepEqual([errors(mac), errors(pc)], [["push_refused"], ["push_refused"]]);
  assert.deepEqual([...stored.keys()].filter((key) => key.startsWith("push:")), ["push:" + "phone-1".padEnd(64, "0")]);
});

test("only an install registered as an iPhone gets iPhone behaviour: a hello that says ios is not enough", async () => {
  let leave: (() => Promise<void>) | undefined;
  const { tell, connect, close, settled, instance } = await home(async () => {
    await leave?.();
    return [say("Done.")];
  });
  const unregistered = await connect("phone-1", IOS, "phone-1".padEnd(64, "0"), null);
  assert.equal(unregistered.deserializeAttachment().kind, "ios");
  await tell(unregistered, { type: "push.register", token: TOKEN, env: "sandbox" });
  assert.deepEqual(errors(unregistered), ["push_refused"]);
  let aborted: boolean | undefined;
  leave = async () => {
    leave = undefined;
    const run = [...(instance as any).runs.values()][0];
    await close(unregistered);
    aborted = run.turn.abort.signal.aborted;
  };
  await tell(unregistered, { type: "request", id: "r1", text: "turn on dark mode" });
  await settled();
  assert.equal(aborted, true, "its run stops with its socket, like any other device's");
});

test("a phone that reconnected stops its own run with a bare stop from its new socket", async () => {
  let again: Socket | undefined;
  let phone: Socket;
  let aborted: boolean | undefined;
  const setup = await home(async () => {
    if (!again) {
      const run = [...(setup.instance as any).runs.values()][0];
      await setup.close(phone);
      again = await setup.connect("phone-2", IOS, "phone-1".padEnd(64, "0"));
      const pc = await setup.connect("pc-1", { device: { kind: "windows", name: "PC" } });
      await setup.tell(pc, { type: "stop" });
      assert.equal(run.turn.abort.signal.aborted, false, "another device's bare stop doesn't reach it");
      await setup.tell(again, { type: "stop" });
      aborted = run.turn.abort.signal.aborted;
    }
    return [say("Done.")];
  });
  phone = await setup.connect("phone-1", IOS);
  await setup.tell(phone, { type: "request", id: "r1", text: "turn on dark mode" });
  await setup.settled();
  assert.equal(aborted, true);
  assert.deepEqual(again!.sent.filter((message) => message.type === "reply").map((message) => message.text), ["Okay, I stopped."]);
});

test("a sign-out stops every run the install asked for, one whose socket has already gone too", async () => {
  let phone: Socket;
  let aborted: boolean | undefined;
  const setup = await home(async () => {
    if (aborted === undefined) {
      const run = [...(setup.instance as any).runs.values()][0];
      await setup.close(phone);
      assert.equal(run.turn.abort.signal.aborted, false, "the app going to the background doesn't stop it");
      await setup.instance.signOut();
      aborted = run.turn.abort.signal.aborted;
    }
    return [say("Done.")];
  });
  phone = await setup.connect("phone-1", IOS);
  await setup.tell(phone, { type: "push.register", token: TOKEN, env: "sandbox" });
  await setup.tell(phone, { type: "request", id: "r1", text: "turn on dark mode" });
  await setup.settled();
  assert.equal(aborted, true);
  assert.equal(setup.pushes.length, 0, "a stopped run's reply isn't pushed");
});

test("one provider token serves every Home for 50 minutes, and a 403 mints a new one only after 20", async () => {
  const key = await apnsKey();
  const env = { APNS_KEY: key.pem, APNS_KEY_ID: "SHARED0001", APNS_TEAM_ID: "TEAM123456" };
  let status = 200;
  const used: string[] = [];
  const transport: Transport = async (request) => {
    used.push(request.headers.authorization);
    return status === 200 ? { status } : { status, reason: "InvalidProviderToken" };
  };
  const to = { token: TOKEN, env: "sandbox" as const, key: Buffer.alloc(32).toString("base64url") };
  const note = confirmPush("c1", "Send it?", Date.now());
  const real = Date.now;
  let offset = 0;
  Date.now = () => real() + offset;
  try {
    await new Push(env, transport).send(to, "n", note);
    await new Push(env, transport).send(to, "n", note);
    assert.equal(new Set(used).size, 1, "a second Home reuses the first's token");
    offset = 49 * 60 * 1000;
    await new Push(env, transport).send(to, "n", note);
    assert.equal(new Set(used).size, 1, "still good at 49 minutes");
    offset = 51 * 60 * 1000;
    status = 403;
    await new Push(env, transport).send(to, "n", note);
    assert.equal(new Set(used).size, 2, "a new one after 50 minutes");
    offset += 19 * 60 * 1000;
    status = 200;
    await new Push(env, transport).send(to, "n", note);
    assert.equal(new Set(used).size, 2, "a 403 doesn't mint again within 20 minutes");
    offset += 2 * 60 * 1000;
    await new Push(env, transport).send(to, "n", note);
    assert.equal(new Set(used).size, 3, "after 20 minutes a refused token is replaced");
  } finally {
    Date.now = real;
  }
});

test("nothing is pushed to an install jarvis-keys revoked, and its token goes; nor while jarvis-keys can't say", async () => {
  for (const [status, kept] of [[403, false], [401, false], [503, true]] as const) {
    const { tell, connect, close, settled, stored, pushes, keys } = await home(() => [say("Done.")]);
    const phone = await connect("phone-1", IOS);
    await tell(phone, { type: "push.register", token: TOKEN, env: "sandbox" });
    const request = tell(phone, { type: "request", id: "r1", text: "turn on dark mode" });
    await close(phone);
    keys.status = status;
    await request;
    await settled();
    assert.equal(pushes.length, 0, String(status));
    assert.equal(stored.has("push:" + "phone-1".padEnd(64, "0")), kept, String(status));
  }
});

test("an install gets at most 10 pushes a minute and 60 an hour, each collapsed by its id; push.register is rate-limited like the window", async () => {
  const { tell, connect, close, instance, pushes } = await home(() => [say("Done.")]);
  const phone = await connect("phone-1", IOS);
  for (let i = 0; i < 70; i++) await tell(phone, { type: "push.register", token: TOKEN, env: "sandbox" });
  const registered = phone.sent.filter((message) => message.type === "push.registered").length;
  assert.ok(registered >= 55 && registered <= 60, String(registered));
  await close(phone);
  const asker = phone.deserializeAttachment();
  const real = Date.now;
  let offset = 0;
  Date.now = () => real() + offset;
  try {
    for (let i = 0; i < 12; i++) await (instance as any).notify(asker, replyPush("r" + i, "Done."));
    assert.equal(pushes.length, 10, "10 a minute");
    assert.deepEqual(pushes.map((push) => push.headers["apns-collapse-id"]), Array.from({ length: 10 }, (_, i) => "r" + i));
    for (let minute = 1; minute <= 7; minute++) {
      offset = minute * 61_000;
      for (let i = 0; i < 12; i++) await (instance as any).notify(asker, replyPush(`m${minute}-${i}`, "Done."));
    }
    assert.ok(pushes.length >= 60 && pushes.length <= 68, String(pushes.length) + ": the hour's 60, and what it refilled");
  } finally {
    Date.now = real;
  }
});

test("a confirm.answer is acted on only after jarvis-keys admits the install afresh", async () => {
  for (const status of [403, 503]) {
    const { phone, tell, keys, instance, settled } = await asking(false);
    const id = (instance as any).pendingConfirm.id;
    keys.status = status;
    await tell(phone, { type: "confirm.answer", id, yes: true });
    await settled();
    assert.deepEqual(phone.sent.filter((message) => message.type === "confirm.cleared"), [], String(status));
    assert.equal((instance as any).pendingConfirm?.id, id, "the yes did nothing");
    assert.deepEqual(phone.closed, status === 403 ? [4003] : []);
  }
  const { phone, tell, instance, settled } = await asking(false);
  const id = (instance as any).pendingConfirm.id;
  await tell(phone, { type: "confirm.answer", id, yes: false });
  await settled();
  assert.deepEqual(phone.sent.filter((message) => message.type === "confirm.cleared").map((message) => message.outcome), ["no"]);
});

test("an iPhone's run with no socket of its install open for the cap is stopped; one whose phone came back goes on", async () => {
  for (const back of [false, true]) {
    let phone: Socket;
    let aborted: boolean | undefined;
    const setup = await home(async () => {
      if (aborted === undefined) {
        const run = [...(setup.instance as any).runs.values()][0];
        (setup.instance as any).alone = 20;
        await setup.close(phone);
        if (back) await setup.connect("phone-2", IOS, "phone-1".padEnd(64, "0"));
        await new Promise((resolve) => setTimeout(resolve, 60));
        aborted = run.turn.abort.signal.aborted;
      }
      return [say("Done.")];
    });
    phone = await setup.connect("phone-1", IOS);
    await setup.tell(phone, { type: "request", id: "r1", text: "turn on dark mode" });
    await setup.settled();
    assert.equal(aborted, !back, back ? "its phone came back" : "alone past the cap");
  }
});

test("an iPhone's run is stopped once its phone has left, come back and left again for the cap", async () => {
  let phone: Socket;
  let aborted: boolean | undefined;
  const setup = await home(async () => {
    if (aborted === undefined) {
      const run = [...(setup.instance as any).runs.values()][0];
      (setup.instance as any).alone = 20;
      await setup.close(phone);
      const again = await setup.connect("phone-2", IOS, "phone-1".padEnd(64, "0"));
      await new Promise((resolve) => setTimeout(resolve, 40));
      assert.equal(run.turn.abort.signal.aborted, false, "its phone was back when the first cap ran out");
      await setup.close(again);
      await new Promise((resolve) => setTimeout(resolve, 60));
      aborted = run.turn.abort.signal.aborted;
    }
    return [say("Done.")];
  });
  phone = await setup.connect("phone-1", IOS);
  await setup.tell(phone, { type: "request", id: "r1", text: "turn on dark mode" });
  await setup.settled();
  assert.equal(aborted, true);
});

test("the topic is APNS_TOPIC's and the host is the registration's env; nothing else picks either", async () => {
  const key = await apnsKey();
  const urls: string[] = [];
  const topics: string[] = [];
  const transport: Transport = async (request) => {
    urls.push(request.url);
    topics.push(request.headers["apns-topic"]);
    return { status: 200 };
  };
  const push = new Push({ APNS_KEY: key.pem, APNS_KEY_ID: "TOPIC00001", APNS_TEAM_ID: "TEAM123456", APNS_TOPIC: "com.example.remy" }, transport);
  const sealedTo = (env: string, token = TOKEN) => ({ token, env, key: Buffer.alloc(32).toString("base64url") }) as any;
  assert.equal(await push.send(sealedTo("production"), "n", replyPush("r1", "Done.")), "sent");
  assert.equal(await push.send(sealedTo("sandbox"), "n", replyPush("r2", "Done.")), "sent");
  assert.equal(await push.send(sealedTo("evil.example.com"), "n", replyPush("r3", "Done.")), "failed");
  assert.equal(await push.send(sealedTo("sandbox", TOKEN + "/../../x"), "n", replyPush("r4", "Done.")), "failed");
  assert.deepEqual(urls, ["https://api.push.apple.com/3/device/" + TOKEN, "https://api.sandbox.push.apple.com/3/device/" + TOKEN]);
  assert.deepEqual(topics, ["com.example.remy", "com.example.remy"]);
});

test("once DEVICE_KEYS asks for it, push.register needs a socket that proved its device key", async () => {
  const { tell, connect, stored, instance } = await home(() => [say("ok")]);
  (instance as any).env.DEVICE_KEYS = "required";
  const phone = await connect("phone-1", IOS);
  await tell(phone, { type: "push.register", token: TOKEN, env: "sandbox" });
  assert.deepEqual(errors(phone), ["device_key_required"]);
  assert.equal(stored.has("push:" + "phone-1".padEnd(64, "0")), false);
  phone.serializeAttachment({ ...phone.deserializeAttachment(), keyed: true });
  await tell(phone, { type: "push.register", token: TOKEN, env: "sandbox" });
  assert.equal(stored.has("push:" + "phone-1".padEnd(64, "0")), true);
});

test("with any APNs secret missing nothing is sent and push_skipped is logged", async () => {
  const logged: string[] = [];
  const log = console.log;
  console.log = (line: string) => { logged.push(line); };
  let called = 0;
  const transport: Transport = async () => { called++; return { status: 200 }; };
  try {
    for (const env of [{}, { APNS_KEY: "k", APNS_KEY_ID: "id" }, { APNS_KEY_ID: "id", APNS_TEAM_ID: "team" }]) {
      assert.equal(await new Push(env, transport).send({ token: TOKEN, env: "sandbox", key: "k" }, "n", confirmPush("c1", "Send it?", Date.now())), "skipped");
    }
  } finally {
    console.log = log;
  }
  assert.equal(called, 0);
  assert.deepEqual(logged.map((line) => JSON.parse(line)), Array(3).fill({ event: "push_skipped", reason: "unconfigured", kind: "confirm" }));
});

/** A phone whose own send_text tool asks for a yes, and which goes away (when `leaves`) as soon as it has asked. */
async function asking(leaves: boolean, readPhone = false) {
  const prompt = "Text Sam “" + "running late, ".repeat(20) + "”?";
  const setup = await home(() => {
    if (readPhone) for (const run of (setup.instance as any).runs.values()) run.turn.private = true;
    return [call("c1", "send_text", { to: "Sam", text: "running late" })];
  });
  const phone = await setup.connect("phone-1", { ...IOS, tools: [{ name: "send_text", description: "Send a text.", input_schema: { type: "object", properties: {} } }] });
  await setup.tell(phone, { type: "push.register", token: TOKEN, env: "sandbox" });
  phone.send = (message: string) => {
    const parsed = JSON.parse(message);
    phone.sent.push(parsed);
    if (parsed.type !== "call") return;
    queueMicrotask(() => {
      void setup.tell(phone, { type: "result", id: parsed.id, ok: false, consent: prompt });
      if (leaves) {
        phone.closed.push(1001);
        void setup.instance.webSocketClose(phone as never);
      }
    });
  };
  await setup.tell(phone, { type: "request", id: "r1", text: "text Sam I'm running late" });
  await setup.settled();
  return { ...setup, phone, prompt };
}

test("a confirm for an iPhone's request is pushed once its socket has closed, with the confirm's id and expiry; never while it's open", async () => {
  const { pushes, publicKey, prompt, instance, stored } = await asking(true);
  assert.equal(pushes.length, 1);
  const [push] = pushes;
  assert.equal(push.url, "https://api.sandbox.push.apple.com/3/device/" + TOKEN);
  assert.equal(push.headers["apns-topic"], "com.karanvirkang.remy.ios");
  assert.equal(push.headers["apns-push-type"], "alert");
  const confirm = (instance as any).pendingConfirm;
  const expires = confirm.at + 5 * 60 * 1000;
  assert.equal(push.headers["apns-expiration"], String(Math.floor(expires / 1000)));
  assert.equal(push.body.confirm, confirm.id);
  assert.equal(push.body.expires_at, expires);
  assert.equal(push.headers["apns-collapse-id"], confirm.id);
  assert.deepEqual(push.body.aps, { alert: { title: "Remy", body: "Remy needs your OK" }, category: "REMY_CONFIRM", "mutable-content": 1, sound: "default" });
  assert.equal(push.body.remy.v, 1);
  assert.equal(Buffer.from(push.body.remy.iv, "base64url").length, 12);
  assert.ok(!/Sam|running late|Text/.test(outside(push)), "nothing outside the sealed data says what the step is");
  const said = await opened(push, (stored.get("push:" + "phone-1".padEnd(64, "0")) as any).key, "phone-1".padEnd(64, "0"));
  assert.equal(said.title, "Remy needs your yes");
  assert.equal([...said.body].length, 180);
  assert.ok(prompt.startsWith(said.body.slice(0, -1)));
  await assert.rejects(opened(push, (stored.get("push:" + "phone-1".padEnd(64, "0")) as any).key, "phone-2".padEnd(64, "0")), "sealed to this install alone");

  const [bearer, jwt] = push.headers.authorization.split(" ");
  assert.equal(bearer, "bearer");
  const [header, claims, signature] = jwt.split(".");
  assert.deepEqual(JSON.parse(Buffer.from(header, "base64url").toString()), { alg: "ES256", kid: "KEY1234567" });
  assert.equal(JSON.parse(Buffer.from(claims, "base64url").toString()).iss, "TEAM123456");
  assert.ok(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, publicKey, Buffer.from(signature, "base64url"), new TextEncoder().encode(header + "." + claims)), "a valid ES256 signature");

  const open = await asking(false);
  assert.equal(open.pushes.length, 0, "an open socket shows the confirm itself");
  assert.equal(open.phone.sent.filter((message) => message.type === "confirm").length, 1);
});

test("a confirm from a run that read his iPhone is pushed without its prompt, which can hold codes and messages", async () => {
  const { pushes, instance, stored } = await asking(true, true);
  assert.equal(pushes.length, 1);
  assert.equal((await opened(pushes[0], (stored.get("push:" + "phone-1".padEnd(64, "0")) as any).key, "phone-1".padEnd(64, "0"))).body, "A step needs your yes. Open Remy to see it.");
  assert.ok(!JSON.stringify(pushes[0].body).includes("Sam"));
  assert.ok((instance as any).pending.includes("Sam"), "the app still gets the prompt once it's open");
});

test("an iPhone revoked from its newer socket stops the run its earlier socket asked for, and a no from that socket cancels its held step", async () => {
  {
    let phone: Socket;
    let again: Socket | undefined;
    let aborted: boolean | undefined;
    const setup = await home(async () => {
      if (aborted === undefined) {
        const run = [...(setup.instance as any).runs.values()][0];
        await setup.close(phone);
        again = await setup.connect("phone-2", IOS, "phone-1".padEnd(64, "0"));
        setup.keys.status = 401;
        await setup.tell(again, { type: "confirm.answer", id: "c1", yes: true });
        await new Promise((resolve) => setTimeout(resolve, 20));
        assert.deepEqual(again.closed, [4003]);
        aborted = run.turn.abort.signal.aborted;
      }
      return [say("Done.")];
    });
    phone = await setup.connect("phone-1", IOS);
    await setup.tell(phone, { type: "push.register", token: TOKEN, env: "sandbox" });
    await setup.tell(phone, { type: "request", id: "r1", text: "turn on dark mode" });
    await setup.settled();
    assert.equal(aborted, true, "the revoke reaches the run though another socket asked for it");
    assert.equal(setup.stored.has("push:" + "phone-1".padEnd(64, "0")), false);
    assert.equal(setup.pushes.length, 0);
  }
  {
    const TOOLS = [{ name: "timer_set", description: "Set a timer.", input_schema: { type: "object", properties: {} } }];
    let phone: Socket;
    let again: Socket | undefined;
    const { tell, connect, close, settled } = await home(async () => {
      if (again) return [say("Okay.")];
      await close(phone);
      again = await connect("phone-2", { ...IOS, tools: TOOLS }, "phone-1".padEnd(64, "0"));
      again.send = (message: string) => {
        const parsed = JSON.parse(message);
        again!.sent.push(parsed);
        if (parsed.type === "call") queueMicrotask(async () => {
          await tell(again!, { type: "asking", id: parsed.id, prompt: "Set it?" });
          await tell(again!, { type: "request", id: "r2", text: "no" });
          await tell(again!, { type: "stop", run: "r1" });
        });
      };
      return [call("c1", "timer_set", { minutes: 10 })];
    });
    phone = await connect("phone-1", { ...IOS, tools: TOOLS });
    await tell(phone, { type: "request", id: "r1", text: "set a timer for 10 minutes" });
    await settled();
    const r2 = again!.sent.filter((message) => message.type === "reply" && message.id === "r2").map((message) => message.text);
    assert.equal(r2.length, 1);
    assert.match(r2[0], /cancelled it on the/, "the no answers the held step, not a new request");
  }
});

test("a signed-out iPhone's run stops, and its token goes with it", async () => {
  let phone: Socket;
  let aborted: boolean | undefined;
  const setup = await home(async () => {
    if (aborted === undefined) {
      const run = [...(setup.instance as any).runs.values()][0];
      await setup.instance.signOut();
      await setup.instance.webSocketClose(phone as never);
      aborted = run.turn.abort.signal.aborted;
    }
    return [say("Your Mac is now in dark mode.")];
  });
  phone = await setup.connect("phone-1", IOS);
  await setup.tell(phone, { type: "push.register", token: TOKEN, env: "sandbox" });
  await setup.tell(phone, { type: "request", id: "r1", text: "turn on dark mode" });
  await setup.settled();
  assert.deepEqual(phone.closed, [4003]);
  assert.equal(aborted, true, "a sign-out isn't the app going to the background");
  assert.equal(setup.stored.has("push:" + "phone-1".padEnd(64, "0")), false);
  assert.equal(setup.pushes.length, 0);
});

test("the confirm an iPhone was asked is sent again, the same, to its install's next socket while it's still open; never to another install", async () => {
  const { connect, instance } = await asking(true);
  const sent = (instance as any).pendingConfirm.sent;
  assert.equal(sent.type, "confirm");
  const again = await connect("phone-2", IOS, "phone-1".padEnd(64, "0"));
  assert.deepEqual(again.sent.filter((message) => message.type === "confirm"), [sent], "the same id, prompt, kind, app and expires_at");
  const other = await connect("phone-9", IOS);
  assert.deepEqual(other.sent.filter((message) => message.type === "confirm"), []);
  (instance as any).pendingConfirm.at -= 5 * 60 * 1000 + 1;
  const late = await connect("phone-3", IOS, "phone-1".padEnd(64, "0"));
  assert.deepEqual(late.sent.filter((message) => message.type === "confirm"), [], "not once it has expired");
});

test("a confirm for a Mac's request is never pushed", async () => {
  const { tell, connect, close, settled, stored, pushes } = await home(() => [call("c1", "new_note", { title: "Plan", body: "Sam" })]);
  const mac = await connect("mac-1", { device: "mac" });
  stored.set("push:" + "mac-1".padEnd(64, "0"), { token: TOKEN, env: "sandbox" });
  mac.send = (message: string) => {
    const parsed = JSON.parse(message);
    mac.sent.push(parsed);
    if (parsed.type === "call") queueMicrotask(() => {
      void tell(mac, { type: "result", id: parsed.id, ok: false, consent: "Write the note?" });
      void close(mac);
    });
  };
  await tell(mac, { type: "request", id: "r1", text: "text Sam" });
  await settled();
  assert.equal(mac.sent.filter((message) => message.type === "confirm").length, 1, "the Mac's request did stop for a yes");
  assert.equal(pushes.length, 0);
});

test("an iPhone's run goes on after its socket closes, and its reply is pushed; a reply it's there for isn't", async () => {
  let leave: (() => Promise<void>) | undefined;
  const { tell, connect, close, settled, pushes, stored } = await home(() => {
    void leave?.();
    leave = undefined;
    return [say("Your Mac is now in dark mode.")];
  });
  const phone = await connect("phone-1", IOS);
  await tell(phone, { type: "push.register", token: TOKEN, env: "production" });
  await tell(phone, { type: "request", id: "r1", text: "turn on dark mode" });
  await settled();
  assert.equal(pushes.length, 0, "the phone was there for its reply");
  assert.equal(phone.sent.filter((message) => message.type === "reply").length, 1);

  leave = () => close(phone);
  await tell(phone, { type: "request", id: "r2", text: "turn on dark mode again" });
  await settled();
  assert.equal(pushes.length, 1);
  assert.equal(pushes[0].url, "https://api.push.apple.com/3/device/" + TOKEN);
  assert.deepEqual({ ...pushes[0].body, remy: undefined }, { aps: { alert: { title: "Remy", body: "Remy answered" }, category: "REMY_REPLY", "mutable-content": 1, sound: "default" }, request: "r2", remy: undefined });
  assert.equal(pushes[0].headers["apns-collapse-id"], "r2");
  assert.ok(!outside(pushes[0]).includes("dark mode"), "nothing outside the sealed data has the reply");
  assert.deepEqual(await opened(pushes[0], (stored.get("push:" + "phone-1".padEnd(64, "0")) as any).key, "phone-1".padEnd(64, "0")), { title: "Remy", body: "Your Mac is now in dark mode." });
  assert.equal(pushes[0].headers["apns-expiration"], undefined);
});

test("an install unbound from the home loses its token when its socket is signed out", async () => {
  const { tell, connect, stored, directory } = await home(() => [say("Done.")]);
  const phone = await connect("phone-1", IOS, "phone-1".padEnd(64, "0"), "jv1_" + "x".repeat(43));
  await tell(phone, { type: "push.register", token: TOKEN, env: "sandbox" });
  assert.ok(stored.has("push:" + "phone-1".padEnd(64, "0")));
  directory.bound = null;
  phone.serializeAttachment({ ...phone.deserializeAttachment(), checked: 0 });
  await tell(phone, { type: "push.register", token: TOKEN, env: "sandbox" });
  assert.deepEqual(phone.closed, [4003]);
  assert.equal(stored.has("push:" + "phone-1".padEnd(64, "0")), false);
});

test("a phone that reconnects mid-run gets the reply on its new socket, and nothing is pushed", async () => {
  let again: Awaited<ReturnType<typeof connect>> | undefined;
  let phone: Awaited<ReturnType<typeof connect>>;
  const { tell, connect, close, settled, pushes } = await home(async () => {
    if (!again) {
      await close(phone);
      again = await connect("phone-2", IOS, "phone-1".padEnd(64, "0"));
    }
    return [say("Your Mac is now in dark mode.")];
  });
  phone = await connect("phone-1", IOS);
  await tell(phone, { type: "push.register", token: TOKEN, env: "sandbox" });
  await tell(phone, { type: "request", id: "r1", text: "turn on dark mode" });
  await settled();
  assert.deepEqual(phone.sent.filter((message) => message.type === "reply"), [], "nothing reached the closed socket");
  assert.deepEqual(again!.sent.filter((message) => message.type === "reply").map((message) => [message.id, message.text]), [["r1", "Your Mac is now in dark mode."]]);
  assert.equal(pushes.length, 0);
});

test("a phone that reconnects mid-run answers the run's next call to it from its new socket", async () => {
  const TOOLS = [{ name: "timer_set", description: "Set a timer.", input_schema: { type: "object", properties: {} } }];
  let again: Awaited<ReturnType<typeof connect>> | undefined;
  let phone: Awaited<ReturnType<typeof connect>>;
  const outputs: string[] = [];
  const { tell, connect, close, settled } = await home(async (body) => {
    const output = (body.input as any[]).find((item) => item.type === "function_call_output" && item.call_id === "c1");
    if (output) {
      outputs.push(JSON.stringify(output.output));
      return [say("Your timer is set.")];
    }
    await close(phone);
    again = await connect("phone-2", { ...IOS, tools: TOOLS }, "phone-1".padEnd(64, "0"));
    again.send = (message: string) => {
      const parsed = JSON.parse(message);
      again!.sent.push(parsed);
      if (parsed.type === "call") queueMicrotask(() => tell(again!, { type: "result", id: parsed.id, ok: true, text: "Timer set for 10 minutes" }));
    };
    return [call("c1", "timer_set", { minutes: 10 })];
  });
  phone = await connect("phone-1", { ...IOS, tools: TOOLS });
  await tell(phone, { type: "request", id: "r1", text: "set a timer for 10 minutes" });
  await settled();
  assert.equal(again!.sent.filter((message) => message.type === "call").length, 1, "the call went to the new socket");
  assert.equal(outputs.length, 1);
  assert.match(outputs[0], /Timer set for 10 minutes/, "its result counts, so the step isn't retried");
  assert.deepEqual(again!.sent.filter((message) => message.type === "reply").map((message) => message.text), ["Your timer is set."]);
});

test("APNs' 410 or BadDeviceToken drops the stored token, and so does an install no longer bound to the home", async () => {
  for (const answer of [{ status: 410, reason: "Unregistered" }, { status: 400, reason: "BadDeviceToken" }, { status: 500, reason: "InternalServerError" }]) {
    const { tell, connect, close, settled, stored, pushes } = await home(() => [say("Done.")], () => answer);
    const phone = await connect("phone-1", IOS);
    await tell(phone, { type: "push.register", token: TOKEN, env: "sandbox" });
    const request = tell(phone, { type: "request", id: "r1", text: "turn on dark mode" });
    await close(phone);
    await request;
    await settled();
    assert.equal(pushes.length, 1);
    assert.equal(stored.has("push:" + "phone-1".padEnd(64, "0")), answer.status === 500, answer.reason);
  }

  {
    const NEWER = "cd".repeat(32);
    const setup = await home(() => [say("Done.")], () => {
      setup.stored.set("push:" + "phone-1".padEnd(64, "0"), { token: NEWER, env: "sandbox", key: "newer" });
      return { status: 410, reason: "Unregistered" };
    });
    const phone = await setup.connect("phone-1", IOS);
    await setup.tell(phone, { type: "push.register", token: TOKEN, env: "sandbox" });
    const request = setup.tell(phone, { type: "request", id: "r1", text: "turn on dark mode" });
    await setup.close(phone);
    await request;
    await setup.settled();
    assert.equal(setup.pushes.length, 1);
    assert.deepEqual(setup.stored.get("push:" + "phone-1".padEnd(64, "0")), { token: NEWER, env: "sandbox", key: "newer" }, "a token registered while APNs refused the old one stays");
  }

  const { tell, connect, close, settled, stored, pushes, directory } = await home(() => [say("Done.")]);
  const phone = await connect("phone-1", IOS);
  await tell(phone, { type: "push.register", token: TOKEN, env: "sandbox" });
  directory.bound = null;
  const request = tell(phone, { type: "request", id: "r1", text: "turn on dark mode" });
  await close(phone);
  await request;
  await settled();
  assert.equal(pushes.length, 0);
  assert.equal(stored.has("push:" + "phone-1".padEnd(64, "0")), false);
});

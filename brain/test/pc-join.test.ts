import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { mock, test } from "node:test";
import { Accounts } from "../src/accounts.ts";
import { DEVICE_KEY, DEVICE_PROOF, DeviceKeys, proofMessage, type ProofPurpose } from "../src/device-keys.ts";
import { type InstallState, type PCJoinActivation, type PCJoinCommand, type PCJoinOutcome, sha256 } from "../src/homes.ts";
import { memorySql } from "./sqlite.ts";

const workers = "export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export class WorkerEntrypoint extends DurableObject {}";
registerHooks({
  resolve: (specifier, context, next) => specifier === "cloudflare:workers"
    ? { url: "data:text/javascript," + encodeURIComponent(workers), shortCircuit: true }
    : next(specifier, context),
});
const { default: worker, Directory, Home } = await import("../src/index.ts");
type Live = Extract<InstallState, { ok: true }>;
const keyBytes = (bytes: ArrayBuffer) => Buffer.from(bytes).toString("base64url");

async function fixture(enabled = true) {
  const sql = memorySql();
  const accounts = new Accounts(sql);
  const devices = new DeviceKeys(sql);
  const records = new Map<string, Live>();
  let alarm: number | null = null;
  const receipts = new Map<string, PCJoinOutcome>();
  const superseded = new Set<string>();
  const confirmed = new Set<string>();
  let grants = 0;
  let revokes = 0;
  let pcCode = 0;
  const control = { alarmFails: false, grantFails: false, confirmFails: false, appliedHold: undefined as (() => Promise<void>) | undefined, revokeFails: false, cancelHold: undefined as (() => Promise<void>) | undefined, withdrawHold: undefined as (() => Promise<void>) | undefined, gatewayAt: undefined as number | undefined, revokeHold: undefined as (() => Promise<void>) | undefined, grantHold: undefined as (() => Promise<void>) | undefined };
  const ctx = { waitUntil: (task: Promise<unknown>) => { void task; }, storage: { sql, getAlarm: async () => alarm, setAlarm: async (at: number) => {
    if (control.alarmFails) throw new Error("alarm unavailable");
    alarm = at;
  } } };
  const values = new Map<string, unknown>();
  const sockets: ReturnType<typeof socket>[] = [];
  const work: Promise<unknown>[] = [];
  const homeCtx = {
    storage: {
      sql: memorySql(),
      get: async (key: string) => structuredClone(values.get(key)),
      put: async (key: string | Record<string, unknown>, value?: unknown) => {
        for (const [name, content] of typeof key === "string" ? [[key, value]] : Object.entries(key)) values.set(name as string, structuredClone(content));
      },
      delete: async (key: string) => values.delete(key),
      setAlarm: async () => {},
    },
    getWebSockets: () => sockets.filter((ws) => !ws.closed),
    waitUntil: (promise: Promise<unknown>) => work.push(promise),
  };
  let forwarded: Headers | undefined;
  const env = {
    PC_SIGN_IN: enabled ? "on" : undefined,
    DEVICE_KEYS: "required",
    ACCOUNT_SIGN_OUT: "on",
    BRAIN_URL: "https://brain.test",
    KEYS_URL: "https://keys.test",
    KEYS: { fetch: async (request: Request) => {
      const item = records.get(await sha256((request.headers.get("authorization") ?? "").slice(7)));
      return new Response(null, { status: item && !item.revoked ? 200 : 401 });
    } },
    KEYS_ADMIN: {
      getInstall: async ({ tokenHash }: { tokenHash: string }) => records.get(tokenHash) ? { ...records.get(tokenHash)! } : { ok: false, error: "unknown_install" },
      pcJoin: async (command: PCJoinCommand, input: PCJoinActivation): Promise<PCJoinOutcome> => {
        if (command === "activate") await control.grantHold?.();
        if (command === "withdraw") await control.withdrawHold?.();
        if (command === "cancel") await control.cancelHold?.();
        const prior = receipts.get(input.join);
        if (command === "withdraw") {
          const applicant = records.get(input.applicant);
          if (prior === "applied" && !superseded.has(input.join) && applicant
            && (input.grant.kind === "owner" ? applicant.tier === "developer" && !applicant.account : applicant.account === input.home)) {
            applicant.tier = "none";
            applicant.account = undefined;
          }
          receipts.set(input.join, "revoked");
          return "revoked";
        }
        if (prior === "applied" && superseded.has(input.join)) return "superseded";
        if (prior === "applied" && confirmed.has(input.join)) return records.get(input.applicant)?.revoked ? "confirmed_revoked" : "confirmed";
        if (prior === "applied" && records.get(input.applicant)?.revoked) return "revoked";
        if (command === "confirm") {
          if (prior !== "applied") return "refused";
          confirmed.add(input.join);
          if (control.confirmFails) throw new Error("confirmation reply lost");
          return "confirmed";
        }
        if (prior) return prior;
        if (command === "cancel") {
          receipts.set(input.join, "revoked");
          return "revoked";
        }
        if (input.expires <= (control.gatewayAt ?? Date.now())) return "expired";
        if (command === "status") return "pending";
        const issuer = records.get(input.issuer);
        const applicant = records.get(input.applicant);
        if (issuer?.revoked || applicant?.revoked) return "revoked";
        if (!issuer || !applicant || applicant.account || applicant.tier !== null) return "refused";
        if (input.grant.kind === "owner" && issuer.tier !== "developer") return "refused";
        if (input.grant.kind !== "owner" && issuer.account !== input.home) return "refused";
        grants++;
        Object.assign(applicant, {
          tier: input.grant.kind === "owner" ? "developer" : input.grant.kind === "billing" ? null : "member",
          account: input.grant.kind === "owner" ? undefined : input.home,
        });
        receipts.set(input.join, "applied");
        await control.appliedHold?.();
        if (control.grantFails) throw new Error("reply lost");
        return "applied";
      },
      revoke: async ({ tokenHash }: { tokenHash: string }) => {
        revokes++;
        const record = records.get(tokenHash)!;
        record.revoked = true;
        await control.revokeHold?.();
        if (control.revokeFails) throw new Error("revoke reply lost");
        return { ...record };
      },
    },
    DIRECTORY: { idFromName: (name: string) => name, get: () => directoryRPC },
    HOME: { idFromName: (name: string) => name, get: () => ({
      fetch: (request: Request) => { forwarded = request.headers; return new Response(null); },
      joinAsk: home.joinAsk.bind(home),
      deviceAdded: home.deviceAdded.bind(home),
      reverify: async () => {},
      wipe: async () => {},
      installSignedOut: async () => {},
    }) },
  };
  let directory = new Directory(ctx as never, env as never);
  const directoryRPC = new Proxy(directory, { get(_target, name) {
    const member = Reflect.get(directory, name);
    return typeof member === "function" ? async (...args: unknown[]) => member.apply(directory, args) : member;
  } });
  const home = new Home(homeCtx as never, env as never);
  const request = (path: string, headers: HeadersInit, body?: object) =>
    worker.fetch(new Request("https://brain.test" + path, { method: body ? "POST" : "GET", headers, body: body && JSON.stringify(body) }), env as never);
  const node = async (label: string, bound?: string) => {
    const token = "jv1_" + label.repeat(43).slice(0, 43);
    const hash = await sha256(token);
    const record: Live = { ok: true, installID: label, tier: bound === "owner" ? "developer" : bound ? "member" : null,
      account: bound === "owner" ? undefined : bound, revoked: false, plan: null, trialEndsAt: null };
    records.set(hash, record);
    const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
    const key = keyBytes(await crypto.subtle.exportKey("raw", pair.publicKey));
    if (bound) {
      accounts.join(hash, bound, "mac");
      assert.equal(devices.register(hash, key), true);
    }
    const headers = { authorization: "Bearer " + token, "content-type": "application/json" };
    const prove = async (purpose: ProofPurpose, as = { key, pair }) => {
      const result = await request("/v1/device/challenge", headers, {});
      assert.equal(result.status, 200);
      const { nonce } = await result.json() as { nonce: string };
      const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, as.pair.privateKey, proofMessage(purpose, nonce, hash));
      return { ...headers, [DEVICE_KEY]: as.key, [DEVICE_PROOF]: nonce + "." + keyBytes(sig) };
    };
    return { hash, token, record, key, pair, headers, prove };
  };
  async function tell(ws: ReturnType<typeof socket>, message: Record<string, unknown>) {
    await home.webSocketMessage(ws as never, JSON.stringify(message));
    while (work.length) await Promise.all(work.splice(0));
  }
  return { sql, accounts, devices, directory, sockets, env, request, node, tell, control, superseded, confirmed, grants: () => grants,
    nextPCCode: () => pcCode++, revokes: () => revokes, alarm: () => alarm, forwarded: () => forwarded, resetAlarm: () => { alarm = null; },
    restartDirectory: () => (directory = new Directory(ctx as never, env as never)) };
}

function socket(state: Record<string, unknown>) {
  return {
    closed: false,
    sent: [] as Record<string, any>[],
    deserializeAttachment: () => structuredClone(state),
    serializeAttachment: (next: Record<string, unknown>) => { state = structuredClone(next); },
    send(message: string) { this.sent.push(JSON.parse(message)); },
    close() { this.closed = true; },
  };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;
type Node = Awaited<ReturnType<Fixture["node"]>>;
const prefix = "/v1/account/join";

async function connect(b: Fixture, node: Node, optIn: boolean, proof = true) {
  if (proof) {
    const headers = new Headers(await node.prove("node"));
    headers.set("x-remy-device-registered-key", "not-a-proven-key");
    assert.equal((await b.request("/v1/node", headers)).status, 200);
    assert.equal(b.forwarded()?.get("x-remy-device-keyed"), "1");
    assert.equal(b.forwarded()?.get("x-remy-device-registered-key"), b.env.PC_SIGN_IN === "on" ? node.key : null);
  }
  const ws = socket({ install: node.token, node: node.hash, home: node.record.account ?? "owner", keyed: proof,
    registeredKey: proof ? b.forwarded()?.get("x-remy-device-registered-key") : undefined });
  b.sockets.push(ws);
  await b.tell(ws, { type: "hello", tools: [], time_zone: "UTC", pc_join_issuer: optIn });
  return ws;
}

async function http(b: Fixture, node: Node, op: "start" | "status" | "cancel" | "complete", body: object,
  headers?: HeadersInit, ip = "192.0.2.1") {
  const signed = new Headers(headers ?? await node.prove(`pc_join_${op}`));
  signed.set("cf-connecting-ip", ip);
  const reply = await b.request(op === "start" ? prefix : prefix + "/" + op, signed, body);
  return { status: reply.status, body: await reply.json() as Record<string, any> };
}

async function mint(b: Fixture, ws: Awaited<ReturnType<typeof connect>>, id = "mint") {
  const random = crypto.getRandomValues.bind(crypto);
  const entropy = mock.method(crypto, "getRandomValues", (bytes: Uint8Array) => {
    if (!(bytes instanceof Uint8Array) || bytes.length !== 8) return random(bytes);
    const serial = b.nextPCCode();
    bytes.fill(0);
    bytes[0] = (serial >> 8) & 15;
    bytes[1] = (serial >> 4) & 15;
    bytes[2] = serial & 15;
    return bytes;
  });
  try {
    await b.tell(ws, { type: "devices.link", pc_sign_in: true, id });
    return ws.sent.find((message) => message.id === id)!;
  } finally {
    entropy.mock.restore();
  }
}

async function pending(b: Fixture, ws: Awaited<ReturnType<typeof connect>>, pc: Node, id?: string) {
  const minted = await mint(b, ws, id);
  assert.match(minted.code, /^PC-[A-Z2-9]{4}-[A-Z2-9]{4}$/, `PC join mint: ${minted.error ?? "no valid code"}`);
  const input = { code: minted.code, operation: crypto.randomUUID() };
  const start = await http(b, pc, "start", input);
  assert.equal(start.body.state, "pending");
  return { input, start, join: start.body.join as string, fingerprint: start.body.fingerprint as string };
}

const answer = (join: string, fingerprint: string, source?: string, allow = true) =>
  ({ type: "devices.join.answer", id: "answer", join, fingerprint, allow, source });

test("PC join stays off and legacy link mint remains unchanged", async () => {
  const b = await fixture(false);
  const mac = await b.node("a", "owner");
  const ws = await connect(b, mac, true);
  assert.equal(ws.sent.find((m) => m.type === "features")!.types.includes("devices.pc_sign_in"), false);
  for (const suffix of ["", "/status", "/cancel", "/complete"]) {
    assert.equal((await b.request(prefix + suffix, mac.headers, {})).status, 404);
  }
  assert.equal((await mint(b, ws)).error, "not_allowed");
  await b.tell(ws, { type: "devices.link", id: "legacy" });
  const legacy = ws.sent.find((m) => m.id === "legacy")!;
  assert.match(legacy.code, /^[A-Z2-9]{6}$/);
  assert.equal(legacy.url, "https://brain.test/link/" + legacy.code);
  assert.equal(legacy.app_url, "remy://link?code=" + legacy.code);
});

test("only the opted-in, registered issuer sees and approves a Windows join; the applicant completes once", async () => {
  const b = await fixture();
  const mac = await b.node("a", "owner");
  const other = await b.node("b", "owner");
  const pc = await b.node("c");
  const old = await connect(b, mac, false);
  const keyless = await connect(b, mac, true, false);
  const issuer = await connect(b, mac, true);
  const sibling = await connect(b, other, true);
  assert.equal((await mint(b, old)).error, "not_allowed");
  assert.equal((await mint(b, keyless)).error, "device_key_required");
  assert.ok(issuer.sent.find((m) => m.type === "features")!.types.includes("devices.pc_sign_in"));
  const { input, start, join, fingerprint } = await pending(b, issuer, pc);
  assert.deepEqual(Object.keys(issuer.sent.find((m) => m.id === "mint")!).sort(), ["code", "expires_at", "id", "pc_sign_in", "type"]);
  assert.equal((await b.request("/link/" + input.code, {})).status, 404);
  assert.equal((await mint(b, issuer, "again")).error, "join_pending");
  assert.equal((await http(b, pc, "start", input)).body.join, join);
  assert.equal(issuer.sent.filter((m) => m.type === "devices.join").length, 1);
  assert.equal(old.sent.concat(keyless.sent, sibling.sent).some((m) => m.type === "devices.join"), false);
  assert.deepEqual(issuer.sent.find((m) => m.type === "devices.join")!.device, { id: pc.hash, name: "Windows PC", kind: "windows", fingerprint });
  issuer.closed = true;
  const reconnected = await connect(b, mac, true);
  assert.equal(reconnected.sent.find((m) => m.type === "devices.join")?.join, join);
  for (const [ws, message] of [[reconnected, answer(join, fingerprint)], [reconnected, answer(join, fingerprint, "voice")],
    [reconnected, answer(join, "wrong", "tap")], [sibling, answer(join, fingerprint, "tap")],
    [old, answer(join, fingerprint, "tap")], [reconnected, { ...answer(join, fingerprint, "tap"), endorse: {} }]] as const) {
    await b.tell(ws, message);
    assert.equal(ws.sent.at(-1)?.error, "not_allowed");
  }
  assert.equal((await http(b, pc, "status", { join })).body.state, "pending");
  assert.equal((await http(b, pc, "complete", { join })).body.state, "pending");
  assert.equal(b.directory.home(pc.hash), null);
  await b.tell(reconnected, answer(join, fingerprint, "tap"));
  assert.equal(reconnected.sent.at(-1)?.outcome, "allowed");
  assert.equal((await http(b, pc, "status", { join })).body.state, "approved");
  assert.equal(b.devices.key(pc.hash), null);
  assert.equal((await http(b, pc, "complete", { join })).body.state, "bound");
  assert.equal(b.directory.home(pc.hash), "owner");
  assert.equal(b.accounts.pinned(pc.hash), "windows");
  assert.equal(b.devices.key(pc.hash), pc.key);
  assert.equal(b.grants(), 1);
  assert.equal((await http(b, pc, "cancel", { join })).body.state, "bound");
  assert.equal((await http(b, pc, "start", input)).body.join, join);
  assert.equal((await http(b, pc, "start", input)).body.state, "bound");
  assert.equal((await http(b, pc, "complete", { join })).body.state, "bound");
  assert.equal(b.grants(), 1);
  assert.equal(start.body.expires_at <= Date.now() + 600_000, true);
});

test("a stale PC join issuer socket cannot block the live issuer's acknowledgement", async () => {
  const b = await fixture();
  const mac = await b.node("a", "owner");
  const pc = await b.node("b");
  const stale = await connect(b, mac, true);
  const live = await connect(b, mac, true);
  const { join, fingerprint } = await pending(b, live, pc);
  stale.send = () => { throw new Error("closed"); };

  await b.tell(live, answer(join, fingerprint, "tap"));
  assert.equal(stale.closed, true);
  assert.deepEqual(live.sent.find((message) => message.id === "answer"), { type: "devices.join.cleared", id: "answer", join, outcome: "allowed" });
});

test("fresh proof, same token and same key are required on every PC join route", async () => {
  const b = await fixture();
  const mac = await b.node("a", "owner");
  const pc = await b.node("b");
  const stranger = await b.node("c");
  const issuer = await connect(b, mac, true);
  const { input, join, fingerprint } = await pending(b, issuer, pc);
  await b.tell(issuer, answer(join, fingerprint, "tap"));
  for (const op of ["start", "status", "cancel", "complete"] as const) {
    const body = op === "start" ? input : { join };
    assert.equal((await http(b, pc, op, body, pc.headers)).body.error, "device_proof_required");
    assert.equal((await http(b, pc, op, body, await pc.prove("node"))).body.error, "device_proof_invalid");
    const wrongKey = await pc.prove(`pc_join_${op}`, stranger);
    assert.equal((await http(b, pc, op, body, wrongKey)).body.error, op === "start" ? "invalid_join" : "unknown_join");
    if (op !== "start") assert.deepEqual((await http(b, stranger, op, body)).body, { error: "unknown_join" });
  }
  assert.equal(b.grants(), 0);
  assert.equal(b.directory.home(pc.hash), null);
  assert.equal((await http(b, pc, "complete", { join })).body.state, "bound");
});

test("denial, cancellation and expiry are terminal without granting anything", async () => {
  const b = await fixture();
  const mac = await b.node("a", "owner");
  const pc = await b.node("b");
  const issuer = await connect(b, mac, true);
  const denied = await pending(b, issuer, pc, "deny");
  await b.tell(issuer, answer(denied.join, denied.fingerprint, "tap", false));
  assert.equal((await http(b, pc, "complete", { join: denied.join })).body.state, "denied");
  assert.equal((await http(b, pc, "start", denied.input)).body.state, "denied");
  assert.equal((await http(b, pc, "start", { ...denied.input, operation: crypto.randomUUID() })).body.error, "invalid_join");

  const cancelled = await pending(b, issuer, pc, "cancel");
  assert.equal((await http(b, pc, "cancel", { join: cancelled.join })).body.state, "cancelled");
  await b.tell(issuer, answer(cancelled.join, cancelled.fingerprint, "tap"));
  assert.equal(issuer.sent.at(-1)?.error, "not_allowed");
  assert.equal((await http(b, pc, "complete", { join: cancelled.join })).body.state, "cancelled");

  const expired = await pending(b, issuer, pc, "expire");
  b.sql.exec("UPDATE pc_join_tickets SET expires = ? WHERE id = ?", Date.now() - 100, expired.join);
  assert.equal((await http(b, pc, "status", { join: expired.join })).body.state, "expired");
  assert.equal((await http(b, pc, "complete", { join: expired.join })).body.state, "expired");
  assert.equal(b.grants(), 0);
  assert.equal(b.revokes(), 0);
  assert.equal(b.directory.home(pc.hash), null);
  assert.equal(b.devices.key(pc.hash), null);
});

test("five misses lock a code prefix and twenty misses limit the caller's IP", async () => {
  const b = await fixture();
  const mac = await b.node("a", "owner");
  const pc = await b.node("b");
  const issuer = await connect(b, mac, true);
  const code = (await mint(b, issuer)).code as string;
  const last = code.endsWith("2") ? "3" : "2";
  const otherCode = code.slice(0, -1) + last;
  const claim = (candidate: string, ip = "192.0.2.1") =>
    http(b, pc, "start", { code: candidate, operation: crypto.randomUUID() }, undefined, ip);
  for (let i = 0; i < 5; i++) assert.deepEqual((await claim(otherCode)).body, { error: "invalid_join" });
  assert.deepEqual((await claim(code, "192.0.2.2")).body, { error: "invalid_join" });
  for (let i = 5; i < 20; i++) assert.equal((await claim("no-code")).status, 403);
  assert.deepEqual(await claim("no-code"), { status: 429, body: { error: "rate_limited" } });
  assert.equal((await claim("no-code", "192.0.2.3")).status, 403);
  assert.equal(issuer.sent.some((m) => m.type === "devices.join"), false);
});

test("a used, moved, retired, revoked, unknown or already granted install cannot claim", async () => {
  const b = await fixture();
  const mac = await b.node("a", "owner");
  const pc = await b.node("b");
  const priorOwner = await b.node("c");
  const priorInvite = await b.node("d");
  const moved = await b.node("e");
  const retired = await b.node("f");
  const revoked = await b.node("g");
  const demoted = await b.node("h");
  const unknown = await b.node("i");
  const made = await b.accounts.invite({ name: "Fixture home" });
  b.accounts.bind(priorOwner.hash, "owner");
  b.accounts.join(priorInvite.hash, made.account.id, "windows");
  b.accounts.unbind(priorOwner.hash);
  b.accounts.unbind(priorInvite.hash);
  b.sql.exec("INSERT INTO relinks (install, home, expires, at, moved_to, key, code) VALUES (?, ?, ?, ?, ?, ?, ?)",
    moved.hash, "owner", Date.now(), Date.now(), "0".repeat(64), moved.key, await sha256("moved code fixture"));
  b.accounts.join(retired.hash, made.account.id, "windows");
  assert.equal(b.accounts.beginSignOut(retired.hash, null), true);
  b.accounts.leave(retired.hash);
  demoted.record.tier = "none";
  const sent = await revoked.prove("pc_join_start");
  const missing = await unknown.prove("pc_join_start");
  revoked.record.revoked = true;
  const bFixtureGet = b.env.KEYS_ADMIN.getInstall;
  b.env.KEYS_ADMIN.getInstall = async ({ tokenHash }) => tokenHash === unknown.hash ? { ok: false, error: "unknown_install" } : bFixtureGet({ tokenHash });
  const issuer = await connect(b, mac, true);
  const input = { code: (await mint(b, issuer)).code, operation: crypto.randomUUID() };
  for (const install of [priorOwner, priorInvite, retired, demoted]) {
    assert.equal((await http(b, install, "start", input)).status, 403);
  }
  const movedProof = b.devices.challenge(moved.hash)!;
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, moved.pair.privateKey,
    proofMessage("pc_join_start", movedProof.nonce, moved.hash));
  assert.equal((await http(b, moved, "start", input, { ...moved.headers, [DEVICE_KEY]: moved.key,
    [DEVICE_PROOF]: movedProof.nonce + "." + keyBytes(sig) })).status, 403);
  assert.deepEqual(await http(b, revoked, "start", input, sent), { status: 410, body: { error: "revoked" } });
  assert.deepEqual(await http(b, unknown, "start", input, missing), { status: 401, body: { error: "unknown_install" } });
  assert.equal((await http(b, pc, "start", input)).body.state, "pending");
  assert.equal(issuer.sent.filter((m) => m.type === "devices.join").length, 1);
});

test("an issuer key reset or applicant revocation stops approval; an issuer revocation stops completion", async () => {
  const b = await fixture();
  const mac = await b.node("a", "owner");
  const pc = await b.node("b");
  const other = await b.node("c");
  const issuer = await connect(b, mac, true);
  const open = await pending(b, issuer, pc, "reset");
  b.devices.forget([mac.hash]);
  assert.equal(b.devices.register(mac.hash, other.key), true);
  await b.tell(issuer, answer(open.join, open.fingerprint, "tap"));
  assert.equal(issuer.sent.at(-1)?.error, "not_allowed");
  assert.equal((await http(b, pc, "complete", { join: open.join })).body.state, "revoked");

  const nextIssuer = await b.node("f", "owner");
  const nextSocket = await connect(b, nextIssuer, true);
  const waitingPC = await b.node("g");
  const waiting = await pending(b, nextSocket, waitingPC, "applicant");
  const prepared = await waitingPC.prove("pc_join_complete");
  waitingPC.record.revoked = true;
  await b.tell(nextSocket, answer(waiting.join, waiting.fingerprint, "tap"));
  assert.equal(nextSocket.sent.at(-1)?.error, "not_allowed");
  assert.notEqual((await http(b, waitingPC, "complete", { join: waiting.join }, prepared)).body.state, "bound");

  const second = await b.node("d", "owner");
  const next = await connect(b, second, true);
  const join = await pending(b, next, other);
  await b.tell(next, answer(join.join, join.fingerprint, "tap"));
  second.record.revoked = true;
  assert.equal((await http(b, other, "complete", { join: join.join })).body.state, "revoked");
  assert.equal(b.grants(), 0);
});

test("completion fences node admission, and issuer revocation wins an in-flight grant", async () => {
  const b = await fixture();
  const mac = await b.node("a", "owner");
  const pc = await b.node("b");
  const issuer = await connect(b, mac, true);
  const { join, fingerprint } = await pending(b, issuer, pc);
  await b.tell(issuer, answer(join, fingerprint, "tap"));

  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  b.control.grantHold = () => { entered.resolve(); return finish.promise; };
  const completing = http(b, pc, "complete", { join });
  try {
    await entered.promise;
    assert.ok(b.alarm(), "the retry alarm exists before invoking the gateway");
    assert.equal(b.directory.home(pc.hash), null);
    assert.equal(pc.record.tier, null);
    assert.equal((await b.request("/v1/node", await pc.prove("node"))).status, 403);
    assert.equal((await b.request("/v1/account", pc.headers)).status, 503);
    assert.equal((await http(b, pc, "cancel", { join })).body.state, "approved");
    assert.equal((await http(b, pc, "complete", { join })).status, 409);
    mac.record.revoked = true;
  } finally {
    finish.resolve();
  }
  assert.equal((await completing).body.state, "revoked");
  assert.equal(pc.record.revoked, false);
  assert.equal(pc.record.tier, null);
  assert.equal(b.grants(), 0);
  assert.equal(b.revokes(), 0);
  assert.equal(b.directory.home(pc.hash), null);
  assert.equal(b.devices.key(pc.hash), null);
});

test("alarm failure sends no grant; a lost grant response reconciles after restart", async () => {
  const b = await fixture();
  const home = (await b.accounts.invite({})).account.id;
  const mac = await b.node("a", home);
  const pc = await b.node("b");
  const issuer = await connect(b, mac, true);
  const { join, fingerprint } = await pending(b, issuer, pc);
  await b.tell(issuer, answer(join, fingerprint, "tap"));
  b.control.alarmFails = true;
  assert.equal((await http(b, pc, "complete", { join })).status, 503);
  assert.equal(b.grants(), 0);
  assert.equal(b.directory.home(pc.hash), null);
  assert.equal((await http(b, pc, "status", { join })).body.state, "approved");

  b.control.alarmFails = false;
  b.control.grantFails = true;
  assert.equal((await http(b, pc, "complete", { join })).status, 503);
  assert.equal(b.grants(), 1);
  assert.equal(pc.record.account, home);
  assert.equal(b.directory.home(pc.hash), null);
  const restarted = b.restartDirectory();
  assert.equal(restarted.home(pc.hash), null);
  assert.equal((await http(b, pc, "complete", { join })).body.state, "bound");
  assert.equal(b.grants(), 1, "do not write another grant when the first committed");
  assert.equal(restarted.home(pc.hash), home);
  assert.equal(b.devices.key(pc.hash), pc.key);
  const completeProof = await pc.prove("pc_join_complete");
  const statusProof = await pc.prove("pc_join_status");
  pc.record.revoked = true;
  assert.equal((await http(b, pc, "complete", { join }, completeProof)).body.state, "revoked");
  assert.equal((await http(b, pc, "status", { join }, statusProof)).body.state, "revoked");
});

test("the alarm reconciles a committed receipt after the deadline without granting again", async () => {
  const b = await fixture();
  const mac = await b.node("a", "owner");
  const pc = await b.node("b");
  const issuer = await connect(b, mac, true);
  const { join, fingerprint } = await pending(b, issuer, pc);
  await b.tell(issuer, answer(join, fingerprint, "tap"));
  b.control.grantFails = true;
  assert.equal((await http(b, pc, "complete", { join })).status, 503);
  assert.equal(pc.record.tier, "developer");
  b.control.gatewayAt = Date.now() + 600_000;
  b.resetAlarm();
  const restarted = b.restartDirectory();
  await restarted.alarm();
  assert.equal(restarted.home(pc.hash), "owner");
  assert.equal(b.devices.key(pc.hash), pc.key);
  assert.equal((await http(b, pc, "status", { join })).body.state, "bound");
  assert.equal(b.grants(), 1);
  assert.equal(b.revokes(), 0);
  assert.equal(b.alarm(), null);
});

test("positive issuer revocation permanently closes a pending join across all its receipts", async () => {
  const b = await fixture();
  const mac = await b.node("a", "owner");
  const pc = await b.node("b");
  const issuer = await connect(b, mac, true);
  const pendingJoin = await pending(b, issuer, pc);
  const original = b.env.KEYS_ADMIN.getInstall;
  b.env.KEYS_ADMIN.getInstall = (ref) => ref.tokenHash === mac.hash ? Promise.reject(new Error("unreachable")) : original(ref);
  assert.equal((await http(b, pc, "complete", { join: pendingJoin.join })).status, 503);
  b.env.KEYS_ADMIN.getInstall = original;
  assert.equal((await http(b, pc, "status", { join: pendingJoin.join })).body.state, "pending");

  mac.record.revoked = true;
  assert.equal((await http(b, pc, "complete", { join: pendingJoin.join })).body.state, "revoked");
  mac.record.revoked = false;
  for (const op of ["status", "cancel", "complete"] as const) {
    assert.equal((await http(b, pc, op, { join: pendingJoin.join })).body.state, "revoked");
  }
  assert.equal((await http(b, pc, "start", pendingJoin.input)).body.state, "revoked");
  await b.tell(issuer, answer(pendingJoin.join, pendingJoin.fingerprint, "tap"));
  assert.equal(issuer.sent.at(-1)?.error, "not_allowed");
  assert.equal(b.grants(), 0);
});

test("resetting the issuer key cancels an authorized but unactivated join at the gateway", async () => {
  const b = await fixture();
  const mac = await b.node("a", "owner");
  const pc = await b.node("b");
  const issuer = await connect(b, mac, true);
  const { join, fingerprint } = await pending(b, issuer, pc);
  await b.tell(issuer, answer(join, fingerprint, "tap"));
  const entered = Promise.withResolvers<void>();
  const continueGrant = Promise.withResolvers<void>();
  b.control.grantHold = () => { entered.resolve(); return continueGrant.promise; };
  const completing = http(b, pc, "complete", { join });
  try {
    await entered.promise;
    assert.equal(pc.record.tier, null, "the durable authorization is not itself a grant");
    const reset = await b.directory.admin(new Request("https://brain.test/admin/installs/" + mac.hash + "/device-key/reset", { method: "POST" }), "binding");
    assert.equal(reset.status, 200);
    assert.equal(b.devices.key(mac.hash), null);
  } finally {
    continueGrant.resolve();
  }
  assert.equal((await completing).body.state, "revoked");
  assert.equal(b.directory.home(pc.hash), null);
  assert.equal(b.devices.key(pc.hash), null);
  assert.equal(b.grants(), 0);
});

test("issuer removal intent blocks completion despite a stale gateway read", async () => {
  const b = await fixture();
  const mac = await b.node("a", "owner");
  const pc = await b.node("b");
  const issuer = await connect(b, mac, true);
  const { join, fingerprint } = await pending(b, issuer, pc);
  await b.tell(issuer, answer(join, fingerprint, "tap"));
  const seen = Promise.withResolvers<void>();
  const respond = Promise.withResolvers<void>();
  const removing = Promise.withResolvers<void>();
  const removed = Promise.withResolvers<void>();
  const original = b.env.KEYS_ADMIN.getInstall;
  b.env.KEYS_ADMIN.getInstall = async (ref) => {
    const snapshot = await original(ref);
    if (ref.tokenHash === mac.hash) { seen.resolve(); await respond.promise; }
    return snapshot;
  };
  b.control.revokeHold = () => { removing.resolve(); return removed.promise; };
  const completing = http(b, pc, "complete", { join });
  await seen.promise;
  const removal = b.directory.deviceRemove("owner", mac.hash);
  try {
    await removing.promise;
    assert.equal(b.accounts.home(mac.hash), "owner", "the gateway revoke reply is still in flight");
    assert.equal(b.directory.home(mac.hash), null, "pending removal already denies a new node");
    assert.equal(b.accounts.deviceRemovalPending(mac.hash), true);
    respond.resolve();
    assert.equal((await completing).status, 503);
    assert.equal(b.grants(), 0);
  } finally {
    respond.resolve();
    removed.resolve();
  }
  assert.equal(await removal, "removed");
  assert.equal((await http(b, pc, "complete", { join })).body.state, "revoked");
  assert.equal(pc.record.tier, null);
});

test("an activation racing its deadline never receives a late grant", async () => {
  const b = await fixture();
  const mac = await b.node("a", "owner");
  const pc = await b.node("b");
  const issuer = await connect(b, mac, true);
  const { join, fingerprint } = await pending(b, issuer, pc);
  await b.tell(issuer, answer(join, fingerprint, "tap"));
  b.control.grantHold = async () => { b.control.gatewayAt = Date.now() + 600_000; };
  assert.equal((await http(b, pc, "complete", { join })).body.state, "expired");
  assert.equal(b.grants(), 0);
  assert.equal(pc.record.tier, null);
  assert.equal(b.directory.home(pc.hash), null);
});

test("home revocation fences in-flight activation without revoking an independent install", async () => {
  const b = await fixture();
  const home = (await b.accounts.invite({})).account.id;
  const mac = await b.node("a", home);
  const pc = await b.node("b");
  const issuer = await connect(b, mac, true);
  const { join, fingerprint } = await pending(b, issuer, pc);
  await b.tell(issuer, answer(join, fingerprint, "tap"));
  const entered = Promise.withResolvers<void>();
  const apply = Promise.withResolvers<void>();
  const withdrawing = Promise.withResolvers<void>();
  const withdraw = Promise.withResolvers<void>();
  b.control.grantHold = () => { entered.resolve(); return apply.promise; };
  b.control.withdrawHold = () => { withdrawing.resolve(); return withdraw.promise; };
  const completing = http(b, pc, "complete", { join });
  await entered.promise;
  const revocation = b.directory.admin(new Request("https://brain.test/admin/accounts/" + home + "/revoke", { method: "POST" }), "binding");
  try {
    await withdrawing.promise;
    assert.equal(b.accounts.revoked(home), false, "the local home is not retired before the gateway fence");
    assert.equal(b.directory.home(pc.hash), null);
    pc.record.tier = "developer";
    withdraw.resolve();
    assert.equal((await revocation).status, 200);
    assert.equal(b.accounts.revoked(home), true);
  } finally {
    withdraw.resolve();
    apply.resolve();
  }
  assert.equal((await completing).body.state, "revoked");
  assert.equal(pc.record.revoked, false);
  assert.equal(pc.record.tier, "developer");
  assert.equal(b.grants(), 0);
  assert.equal(b.directory.home(pc.hash), null);
});

test("a bound receipt fails closed while removal waits and its lost reply is recovered by the alarm", async () => {
  const b = await fixture();
  const mac = await b.node("a", "owner");
  const pc = await b.node("b");
  const issuer = await connect(b, mac, true);
  const { join, fingerprint } = await pending(b, issuer, pc);
  await b.tell(issuer, answer(join, fingerprint, "tap"));
  assert.equal((await http(b, pc, "complete", { join })).body.state, "bound");
  const signed = await pc.prove("pc_join_status");
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const original = b.env.KEYS_ADMIN.pcJoin;
  b.env.KEYS_ADMIN.pcJoin = async (command, input) => {
    const snapshot = await original(command, input);
    if (command === "status" && input.applicant === pc.hash) { entered.resolve(); await resume.promise; }
    return snapshot;
  };
  const receipt = http(b, pc, "status", { join }, signed);
  await entered.promise;
  b.control.revokeFails = true;
  try {
    assert.equal(await b.directory.deviceRemove("owner", pc.hash), "unavailable");
    assert.equal(b.accounts.deviceRemovalPending(pc.hash), true);
    assert.equal(b.accounts.home(pc.hash), "owner");
    assert.equal(b.directory.home(pc.hash), null);
    assert.ok(b.alarm());
  } finally {
    resume.resolve();
  }
  const read = await receipt;
  assert.ok(read.status === 503 || read.body.state === "revoked");
  b.control.revokeFails = false;
  b.resetAlarm();
  const restarted = b.restartDirectory();
  await restarted.alarm();
  assert.equal(b.accounts.deviceRemovalPending(pc.hash), false);
  assert.equal(b.accounts.home(pc.hash), null);
  assert.equal(b.devices.key(pc.hash), null);
});

for (const retire of ["sign-out", "remove"] as const) {
  test(`issuer ${retire} fences activation before making retirement final`, async () => {
    const b = await fixture();
    const home = (await b.accounts.invite({})).account.id;
    const mac = await b.node("a", home);
    const pc = await b.node("b");
    const issuer = await connect(b, mac, true);
    const { join, fingerprint } = await pending(b, issuer, pc);
    await b.tell(issuer, answer(join, fingerprint, "tap"));
    const signOutProof = await mac.prove("sign_out");
    const activating = Promise.withResolvers<void>();
    const activate = Promise.withResolvers<void>();
    const cancelling = Promise.withResolvers<void>();
    const cancel = Promise.withResolvers<void>();
    b.control.grantHold = () => { activating.resolve(); return activate.promise; };
    b.control.cancelHold = () => { cancelling.resolve(); return cancel.promise; };
    const completion = http(b, pc, "complete", { join });
    await activating.promise;
    const retirement = retire === "sign-out" ? b.request("/v1/account/sign-out", signOutProof, {}).then((result) => result.status)
      : b.directory.deviceRemove(home, mac.hash);
    try {
      await cancelling.promise;
      assert.equal(b.accounts.retired(mac.hash), false);
      assert.equal(b.accounts.home(mac.hash), home);
      assert.equal(pc.record.tier, null);
      cancel.resolve();
      assert.equal(await retirement, retire === "sign-out" ? 200 : "removed");
      assert.equal(b.accounts.home(mac.hash), null);
    } finally {
      cancel.resolve();
      activate.resolve();
    }
    assert.equal((await completion).body.state, "revoked");
    assert.equal(b.grants(), 0);
  });
}

test("home revoke withdraws a committed but not yet bound join grant after a lost reply", async () => {
  const b = await fixture();
  const home = (await b.accounts.invite({})).account.id;
  const mac = await b.node("a", home);
  const pc = await b.node("b");
  const issuer = await connect(b, mac, true);
  const { join, fingerprint } = await pending(b, issuer, pc);
  await b.tell(issuer, answer(join, fingerprint, "tap"));
  b.control.grantFails = true;
  assert.equal((await http(b, pc, "complete", { join })).status, 503);
  assert.equal(pc.record.account, home);
  assert.equal(b.directory.home(pc.hash), null);
  assert.equal((await b.directory.admin(new Request("https://brain.test/admin/accounts/" + home + "/revoke", { method: "POST" }), "binding")).status, 200);
  assert.equal(pc.record.revoked, false);
  assert.equal(pc.record.account, undefined);
  assert.equal(pc.record.tier, "none");
  assert.equal((await http(b, pc, "status", { join })).body.state, "revoked");
});

test("an applied reply cannot write membership while home revoke waits for exact withdrawal", async () => {
  const b = await fixture();
  const home = (await b.accounts.invite({})).account.id;
  const mac = await b.node("a", home);
  const pc = await b.node("b");
  const issuer = await connect(b, mac, true);
  const { join, fingerprint } = await pending(b, issuer, pc);
  await b.tell(issuer, answer(join, fingerprint, "tap"));
  const applied = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<void>();
  const withdrawing = Promise.withResolvers<void>();
  const withdraw = Promise.withResolvers<void>();
  b.control.appliedHold = () => { applied.resolve(); return reply.promise; };
  b.control.withdrawHold = () => { withdrawing.resolve(); return withdraw.promise; };

  const completion = http(b, pc, "complete", { join });
  await applied.promise;
  const revocation = b.directory.admin(new Request("https://brain.test/admin/accounts/" + home + "/revoke", { method: "POST" }), "binding");
  try {
    await withdrawing.promise;
    assert.equal(pc.record.account, home, "gateway activation committed before withdrawal");
    assert.equal(b.accounts.revoked(home), false, "withdrawal has not reached the gateway");
    reply.resolve();
    assert.equal((await completion).status, 503);
    assert.equal(b.accounts.home(pc.hash), null);
    assert.equal(b.devices.key(pc.hash), null);
  } finally {
    reply.resolve();
    withdraw.resolve();
  }
  assert.equal((await revocation).status, 200);
  assert.equal(pc.record.revoked, false, "broad home revocation never treated the applicant as a member");
  assert.equal(pc.record.account, undefined);
  assert.equal(b.revokes(), 1, "only the existing issuer's credential was revoked");
  assert.equal((await http(b, pc, "status", { join })).body.state, "revoked");
});

test("a lost activation receipt cannot claim a replacement grant even with the same account and tier", async () => {
  const b = await fixture();
  const home = (await b.accounts.invite({})).account.id;
  const mac = await b.node("a", home);
  const pc = await b.node("b");
  const issuer = await connect(b, mac, true);
  const { join, fingerprint } = await pending(b, issuer, pc);
  await b.tell(issuer, answer(join, fingerprint, "tap"));
  b.control.grantFails = true;
  assert.equal((await http(b, pc, "complete", { join })).status, 503);
  assert.equal(pc.record.account, home);
  assert.equal(pc.record.tier, "member");
  b.superseded.add(join);
  assert.equal((await http(b, pc, "complete", { join })).body.state, "revoked");
  assert.equal(b.accounts.home(pc.hash), null);
  assert.equal(b.devices.key(pc.hash), null);
  assert.equal(pc.record.account, home);
  assert.equal(pc.record.revoked, false);
});

test("issuer removal recovers after restart without getting stuck on a superseded receipt", async () => {
  const b = await fixture();
  const home = (await b.accounts.invite({})).account.id;
  const mac = await b.node("a", home);
  const pc = await b.node("b");
  const issuer = await connect(b, mac, true);
  const { join, fingerprint } = await pending(b, issuer, pc);
  await b.tell(issuer, answer(join, fingerprint, "tap"));
  b.control.grantFails = true;
  assert.equal((await http(b, pc, "complete", { join })).status, 503);
  const original = b.env.KEYS_ADMIN.pcJoin;
  b.env.KEYS_ADMIN.pcJoin = (command, input) => command === "cancel" ? Promise.reject(new Error("transport failure")) : original(command, input);
  assert.equal(await b.directory.deviceRemove(home, mac.hash), "unavailable");
  assert.equal(b.accounts.deviceRemovalPending(mac.hash), true);
  b.env.KEYS_ADMIN.pcJoin = original;
  b.resetAlarm();
  b.superseded.add(join);
  pc.record.account = undefined;
  pc.record.tier = "developer";
  const restarted = b.restartDirectory();
  await restarted.alarm();
  assert.equal(b.accounts.deviceRemovalPending(mac.hash), false);
  assert.equal(restarted.home(mac.hash), null);
  assert.equal((await http(b, pc, "complete", { join })).body.state, "revoked");
  assert.equal(pc.record.revoked, false);
  assert.equal(pc.record.tier, "developer");
  assert.equal(restarted.home(pc.hash), null);
});

test("an unbound revoked grant remains in the cleanup journal until exact withdrawal", async () => {
  const b = await fixture();
  const mac = await b.node("a", "owner");
  const pc = await b.node("b");
  const issuer = await connect(b, mac, true);
  const { join, fingerprint } = await pending(b, issuer, pc);
  await b.tell(issuer, answer(join, fingerprint, "tap"));
  b.control.grantFails = true;
  assert.equal((await http(b, pc, "complete", { join })).status, 503);
  assert.equal(pc.record.tier, "developer");
  assert.equal(b.accounts.home(pc.hash), null);

  const signed = await pc.prove("pc_join_status");
  pc.record.revoked = true;
  b.control.withdrawHold = async () => { throw new Error("withdraw unavailable"); };
  assert.equal((await http(b, pc, "status", { join }, signed)).status, 503);
  assert.equal(b.sql.exec("SELECT closing FROM pc_join_tickets WHERE id = ?", join).toArray()[0].closing, "revoked");

  pc.record.revoked = false;
  assert.equal((await http(b, pc, "complete", { join })).status, 503);
  assert.equal(b.accounts.home(pc.hash), null, "restoring the credential cannot resurrect a closing join");
  b.control.withdrawHold = undefined;
  b.resetAlarm();
  const restarted = b.restartDirectory();
  await restarted.alarm();
  assert.equal(pc.record.tier, "none");
  assert.equal(pc.record.revoked, false);
  assert.equal(b.devices.key(pc.hash), null);
  assert.equal((await http(b, pc, "complete", { join })).body.state, "revoked");
  assert.equal(restarted.home(pc.hash), null);
});

test("restart preserves a confirmed grant revoked after a lost confirmation reply", async () => {
  const b = await fixture();
  const mac = await b.node("a", "owner");
  const pc = await b.node("b");
  const issuer = await connect(b, mac, true);
  const { join, fingerprint } = await pending(b, issuer, pc);
  await b.tell(issuer, answer(join, fingerprint, "tap"));
  b.control.confirmFails = true;
  assert.equal((await http(b, pc, "complete", { join })).status, 503);
  assert.equal(b.directory.home(pc.hash), null);
  assert.equal(b.confirmed.has(join), true);
  assert.equal(b.sql.exec("SELECT finalizing FROM pc_join_tickets WHERE id = ?", join).toArray()[0].finalizing, 1);

  const statusProof = await pc.prove("pc_join_status");
  pc.record.revoked = true;
  b.control.confirmFails = false;
  b.resetAlarm();
  const restarted = b.restartDirectory();
  await restarted.alarm();
  assert.equal(restarted.home(pc.hash), "owner", "the original confirmation is still durable");
  assert.equal((await http(b, pc, "status", { join }, statusProof)).body.state, "revoked");
  assert.equal((await b.request("/v1/node", pc.headers)).status, 401, "recovery does not restore admission");
  assert.equal(pc.record.tier, "developer", "do not withdraw the confirmed grant");
  pc.record.revoked = false;
  assert.equal((await http(b, pc, "complete", { join })).body.state, "bound");
  assert.equal(b.grants(), 1);
  assert.equal(b.alarm(), null);
});

test("gateway revocation wins while the final status reply is held before confirmation", async () => {
  const b = await fixture();
  const mac = await b.node("a", "owner");
  const pc = await b.node("b");
  const issuer = await connect(b, mac, true);
  const { join, fingerprint } = await pending(b, issuer, pc);
  await b.tell(issuer, answer(join, fingerprint, "tap"));
  const seen = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const original = b.env.KEYS_ADMIN.pcJoin;
  b.env.KEYS_ADMIN.pcJoin = async (command, input) => {
    const snapshot = await original(command, input);
    if (command === "status" && snapshot === "applied") { seen.resolve(); await release.promise; }
    return snapshot;
  };
  const completion = http(b, pc, "complete", { join });
  try {
    await seen.promise;
    assert.equal(b.accounts.home(pc.hash), null);
    pc.record.revoked = true;
  } finally {
    release.resolve();
  }
  assert.equal((await completion).body.state, "revoked");
  assert.equal(b.confirmed.has(join), false);
  assert.equal(b.accounts.home(pc.hash), null);
  assert.equal(b.devices.key(pc.hash), null);
  assert.equal(pc.record.tier, "none");
});

test("KAR-475: the local Mac receipt pair requires and forwards only its own Mac's registered key", async () => {
  const b = await fixture(false);
  const account = "acct_0123456789abcdef0123";
  const mac = await b.node("a", account);
  const other = await b.node("b", account);
  const env = b.env as Record<string, unknown>;
  const forwardedKey = async (node: Node) => {
    assert.equal((await b.request("/v1/node", await node.prove("node"))).status, 200);
    return b.forwarded()?.get("x-remy-device-registered-key") ?? null;
  };
  env.REQUEST_RECEIPTS = "on";
  env.LOCAL_MAC_RECEIPT_PAIR = `${mac.hash}:${account}`;
  assert.equal(await forwardedKey(mac), null);
  env.ENVIRONMENT = "local";
  assert.equal(await forwardedKey(mac), mac.key);
  assert.equal(await forwardedKey(other), null);
  assert.equal((await b.request("/v1/node", mac.headers)).status, 401);
  assert.equal(b.directory.localMacReceiptKey(mac.hash, account), mac.key);
  assert.equal(b.directory.localMacReceiptKey(mac.hash, "acct_ffffffffffffffffffff"), null);
  assert.equal(b.directory.localMacReceiptKey(other.hash, account), null);
  const pc = await b.node("c");
  b.accounts.join(pc.hash, account, "windows");
  assert.equal(b.devices.register(pc.hash, pc.key), true);
  env.LOCAL_MAC_RECEIPT_PAIR = `${pc.hash}:${account}`;
  assert.equal(b.directory.localMacReceiptKey(pc.hash, account), null);
  env.LOCAL_MAC_RECEIPT_PAIR = `${mac.hash}:acct_ffffffffffffffffffff`;
  assert.equal((await b.request("/v1/node", await mac.prove("node"))).status, 401);
  env.LOCAL_MAC_RECEIPT_PAIR = `${mac.hash}:${account}`;
  env.REQUEST_RECEIPTS = undefined;
  assert.equal(await forwardedKey(mac), null);
});

test("KAR-475: a freshly redeemed pair install, not pinned to a kind yet, can still make its first Mac connect", async () => {
  const b = await fixture(false);
  const account = "acct_0123456789abcdef0123";
  const mac = await b.node("a", account);
  b.sql.exec("UPDATE homes SET kind = NULL WHERE install = ?", mac.hash);
  assert.equal(b.accounts.pinned(mac.hash), null);
  Object.assign(b.env as Record<string, unknown>, { ENVIRONMENT: "local", REQUEST_RECEIPTS: "on", LOCAL_MAC_RECEIPT_PAIR: `${mac.hash}:${account}` });
  assert.equal((await b.request("/v1/node", await mac.prove("node"))).status, 200);
  assert.equal(b.forwarded()?.get("x-remy-device-registered-key"), mac.key);
  b.accounts.kind(mac.hash, "windows");
  assert.equal(b.directory.localMacReceiptKey(mac.hash, account), null);
  assert.equal((await b.request("/v1/node", await mac.prove("node"))).status, 401);
});

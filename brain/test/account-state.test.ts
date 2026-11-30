import assert from "node:assert/strict";
import { test } from "node:test";
import { Accounts } from "../src/accounts.ts";
import { admin, api, type ApiDeps } from "../src/api.ts";
import { ApprovalKeys } from "../src/approval-keys.ts";
import { CHALLENGE_MS, DEVICE_PROOF, DeviceKeys, LIVE_CHALLENGES, proofMessage, type ProofPurpose } from "../src/device-keys.ts";
import { type InstallAdmin, type InstallState, sha256 } from "../src/homes.ts";
import { Inbox } from "../src/inbox.ts";
import { LINKS_PER_HOUR, Links } from "../src/links.ts";
import { memorySql } from "./sqlite.ts";

const token = (n: number) => "jv1_" + String(n).padStart(43, "a");
const live: InstallState = { ok: true, installID: "fake", tier: null, plan: null, revoked: false, trialEndsAt: null };

function fixture() {
  const sql = memorySql();
  const accounts = new Accounts(sql);
  const devices = new DeviceKeys(sql);
  const links = new Links(sql, accounts, devices);
  const deps: ApiDeps = {
    checkInstall: async () => 200, accounts, devices, links, approvals: new ApprovalKeys(sql), inbox: new Inbox(sql),
    admission: { getInstall: async () => live } as InstallAdmin,
    accountStateIP: (request) => sha256(request.headers.get("cf-connecting-ip") ?? ""),
  };
  const call = (raw = token(1), ip = "192.0.2.1", headers: HeadersInit = {}, path = "/v1/account/state", body?: object) => {
    const sent = new Headers(headers);
    sent.set("authorization", "Bearer " + raw);
    sent.set("cf-connecting-ip", ip);
    if (body) sent.set("content-type", "application/json");
    return api(new Request("https://brain" + path, {
      method: path === "/v1/account/state" || path === "/v1/account" ? "GET" : "POST", headers: sent,
      ...(body ? { body: JSON.stringify(body) } : {}),
    }), deps);
  };
  return { sql, accounts, devices, links, deps, call };
}

test("account state is off by default and a registered key proves only the new read, with a fresh nonce", async () => {
  const { accounts, devices, deps, call } = fixture();
  const enabled = deps.accountStateIP;
  deps.accountStateIP = undefined;
  assert.equal(await call(), null);
  deps.accountStateIP = enabled;
  assert.deepEqual(await (await call())!.json(), { state: "unbound" });

  const install = await sha256(token(1));
  const { account } = await accounts.invite({ name: "Desk\u202e <Rig> " + "a".repeat(45) });
  accounts.bind(install, account.id);
  assert.deepEqual(await (await call())!.json(), { state: "bound" }, "keyless status contains no label");
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]) as CryptoKeyPair;
  devices.register(install, Buffer.from(await crypto.subtle.exportKey("raw", pair.publicKey)).toString("base64url"));
  const proof = async (purpose: ProofPurpose) => {
    const { nonce } = devices.challenge(install)!;
    const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pair.privateKey, proofMessage(purpose, nonce, install));
    return { [DEVICE_PROOF]: nonce + "." + Buffer.from(signature).toString("base64url") };
  };
  assert.deepEqual(await (await call())!.json(), { error: "device_proof_required" });
  assert.deepEqual(await (await call(token(1), undefined, await proof("node")))!.json(), { error: "device_proof_invalid" });
  const sent = await proof("account_state");
  const bound = (await call(token(1), undefined, sent))!;
  assert.equal(bound.headers.get("cache-control"), "no-store");
  assert.deepEqual(await bound.json(), { state: "bound", home_name: "Desk Rig " + "a".repeat(31) });
  assert.deepEqual(await (await call(token(1), undefined, sent))!.json(), { error: "device_proof_invalid" });

  for (const status of [401, 403, 503]) {
    deps.checkInstall = async () => status;
    assert.deepEqual(await (await call(token(1), undefined, await proof("account_state")))!.json(), { state: "unavailable" });
  }
  deps.checkInstall = async () => 200;

  const checking = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  deps.admission!.getInstall = async () => { checking.resolve(); await release.promise; return live; };
  const inFlight = call(token(1), undefined, await proof("account_state"));
  await checking.promise;
  devices.forget([install]);
  release.resolve();
  assert.deepEqual(await (await inFlight)!.json(), { error: "device_proof_invalid" }, "a key reset while admission is checked cannot disclose a label");
});

test("authoritative gateway state distinguishes unknown from revoked and an outage", async () => {
  const { accounts, deps, call } = fixture();
  const install = await sha256(token(1));
  let mode: "unknown" | "revoked" | "outage" = "unknown";
  deps.checkInstall = async () => mode === "outage" ? 503 : 401;
  deps.admission!.getInstall = async (ref) => {
    assert.deepEqual(ref, { tokenHash: install });
    if (mode === "outage") throw new Error("unavailable");
    return mode === "revoked" ? { ...live, revoked: true } : { ok: false, error: "unknown_install" };
  };
  accounts.bind(install, "owner");
  const asked = async () => { const reply = (await call())!; return [reply.status, await reply.json()]; };
  assert.deepEqual(await asked(), [401, { state: "unknown" }]);
  mode = "revoked";
  assert.deepEqual(await asked(), [410, { state: "revoked" }]);
  mode = "outage";
  assert.deepEqual(await asked(), [503, { state: "unavailable" }]);
});

test("account state limits the caller's install and IP without exposing a shared bucket's reset", async (t) => {
  const { call, deps } = fixture();
  let reads = 0;
  let now = Date.parse("2026-11-30T02:00:01Z");
  t.mock.method(Date, "now", () => now);
  deps.admission!.getInstall = async () => { reads++; return live; };
  for (let i = 0; i < 12; i++) assert.equal((await call())!.status, 200);
  const local = (await call(token(1), "192.0.2.2"))!;
  assert.equal(local.status, 429);
  assert.equal(local.headers.get("retry-after"), "59");
  assert.deepEqual(await local.json(), { error: "rate_limited", retry_after: 59, reset_at: now + 59_000 });
  for (let i = 2; i <= 49; i++) assert.equal((await call(token(i)))!.status, 200);
  const shared = (await call(token(50)))!;
  assert.equal(shared.status, 429);
  assert.equal(shared.headers.get("retry-after"), null);
  assert.deepEqual(await shared.json(), { error: "rate_limited" });
  assert.equal(reads, 60);
  assert.equal((await call(token(50), "192.0.2.2"))!.status, 200);
  now += 59_000;
  assert.equal((await call())!.status, 200);
});

test("challenge and redeem expose only active caller windows, and the old response stays unchanged when disabled", async (t) => {
  const { call, deps, sql } = fixture();
  const now = Date.parse("2026-11-30T02:12:34Z");
  t.mock.method(Date, "now", () => now);
  const wanted = async (reply: Response, reset_at: number) => {
    const retry_after = Math.ceil((reset_at - now) / 1000);
    assert.equal(reply.status, 429);
    assert.equal(reply.headers.get("retry-after"), String(retry_after));
    assert.deepEqual(await reply.json(), { error: "rate_limited", retry_after, reset_at });
  };
  const challenge = () => call(token(1), undefined, {}, "/v1/device/challenge");
  for (let i = 0; i < LIVE_CHALLENGES; i++) assert.equal((await challenge())!.status, 200);
  await wanted((await challenge())!, now + CHALLENGE_MS + 1);
  const redeem = (raw: string) => call(raw, undefined, {}, "/v1/account/redeem", { code: "invalid" });
  const hour = Math.floor(now / 3_600_000);
  sql.exec("INSERT INTO redeem_tries(install, hour, count) VALUES (?, ?, 10), ('*', ?, 100)", await sha256(token(1)), hour, hour);
  await wanted((await redeem(token(1)))!, (hour + 1) * 3_600_000);
  const shared = (await redeem(token(2)))!;
  assert.equal(shared.status, 429);
  assert.equal(shared.headers.get("retry-after"), null);
  assert.deepEqual(await shared.json(), { error: "rate_limited" });
  deps.accountStateIP = undefined;
  const old = (await challenge())!;
  assert.equal(old.status, 429);
  assert.equal(old.headers.get("retry-after"), null);
  assert.deepEqual(await old.json(), { error: "rate_limited" });
});

test("the link mint retry time is the issuer's first slot, not the last mint", async () => {
  const { accounts, links } = fixture();
  const install = await sha256(token(1));
  const now = Date.parse("2026-11-30T02:12:34Z");
  accounts.bind(install, "owner");
  for (let i = 0; i < LINKS_PER_HOUR; i++) assert.ok("code" in await links.mint(install, now + i * 1000));
  assert.deepEqual(await links.mint(install, now + 12_000, true), { error: "rate_limited", reset_at: now + 3_600_000 });
  assert.ok("code" in await links.mint(install, now + 3_600_000, true));
});

test("a keyed revoked install can learn it was revoked with a scoped challenge, but cannot use that nonce on other routes", async () => {
  const { devices, deps, call } = fixture();
  const install = await sha256(token(1));
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]) as CryptoKeyPair;
  devices.register(install, Buffer.from(await crypto.subtle.exportKey("raw", pair.publicKey)).toString("base64url"));
  deps.checkInstall = async () => 403;
  deps.admission!.getInstall = async () => ({ ...live, revoked: true });
  assert.equal((await call(token(1), undefined, {}, "/v1/device/challenge"))!.status, 401);
  const challenge = () => call(token(1), undefined, {}, "/v1/account/state/challenge");
  const issued = (await challenge())!;
  assert.equal(issued.status, 200);
  const { nonce } = await issued.json() as { nonce: string };
  const proof = async (purpose: ProofPurpose) => {
    const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pair.privateKey, proofMessage(purpose, nonce, install));
    return nonce + "." + Buffer.from(signature).toString("base64url");
  };
  assert.deepEqual(await devices.check(install, "node", { proof: await proof("node") }, false), { refused: "device_proof_invalid" });
  const read = (await call(token(1), undefined, { [DEVICE_PROOF]: await proof("account_state") }))!;
  assert.equal(read.status, 410);
  assert.deepEqual(await read.json(), { state: "revoked" });
  for (let i = 0; i < LIVE_CHALLENGES; i++) assert.equal((await challenge())!.status, 200);
  assert.equal((await challenge())!.status, 429);
  assert.ok(devices.challenge(install), "recovery challenges do not exhaust the legacy quota");
});

test("account state stays unavailable during revocation, then reflects an authorized restore and new binding", async () => {
  const { accounts, deps, call } = fixture();
  const install = await sha256(token(1));
  const { account } = await accounts.invite({ name: "Desk" });
  accounts.bind(install, account.id);
  const replies = async () => {
    const reply = (await call())!;
    return [reply.status, await reply.json()];
  };
  const revoking = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  let revoked = false;
  deps.admission!.getInstall = async () => ({ ...live, revoked });
  deps.checkInstall = async () => revoked ? 403 : 200;
  deps.admission!.revoke = async () => {
    revoking.resolve();
    await finish.promise;
    revoked = true;
    return { ...live, revoked };
  };
  deps.admission!.setTier = async () => ({ ...live, revoked });
  accounts.join(install, account.id, "mac");
  assert.deepEqual(await replies(), [200, { state: "bound" }]);
  const removing = admin(new Request("https://brain/admin/accounts/" + account.id + "/revoke", { method: "POST" }), deps, "binding");
  await revoking.promise;
  const observing = Promise.withResolvers<void>();
  const releaseRead = Promise.withResolvers<void>();
  let overlapping: ReturnType<typeof replies> | undefined;
  try {
    assert.equal(accounts.home(install), null);
    assert.deepEqual(await replies(), [503, { state: "unavailable" }]);
    deps.admission!.getInstall = async () => {
      const snapshot = { ...live, revoked };
      observing.resolve();
      await releaseRead.promise;
      return snapshot;
    };
    overlapping = replies();
    await observing.promise;
  } finally { finish.resolve(); }
  try {
    assert.equal((await removing).status, 200);
  } finally { releaseRead.resolve(); }
  assert.deepEqual(await overlapping, [503, { state: "unavailable" }], "pre-confirmation gateway results cannot cross the cleared fence");
  assert.deepEqual(await replies(), [410, { state: "revoked" }]);
  revoked = false;
  const replacement = await accounts.invite({ name: "New home" });
  const signedIn = (await call(token(1), undefined, {}, "/v1/account/redeem", { code: replacement.code }))!;
  assert.equal(signedIn.status, 200);
  assert.equal(accounts.home(install), replacement.account.id);
  assert.deepEqual(await replies(), [200, { state: "bound" }]);
});

test("a read spanning an entire revoke of an already-unbound install cannot report stale unbound", async () => {
  const { accounts, deps, call } = fixture();
  const install = await sha256(token(1));
  const { account } = await accounts.invite({});
  accounts.join(install, account.id, "mac");
  accounts.unbind(install);
  const captured = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  deps.admission!.getInstall = async () => { captured.resolve(); await release.promise; return live; };
  deps.admission!.revoke = async () => ({ ...live, revoked: true });
  const reading = call();
  await captured.promise;
  try {
    const revoked = await admin(new Request("https://brain/admin/accounts/" + account.id + "/revoke", { method: "POST" }), deps, "binding");
    assert.equal(revoked.status, 200);
    assert.equal(accounts.accountRevocation(install).pending, false);
  } finally { release.resolve(); }
  const reply = (await reading)!;
  assert.equal(reply.status, 503);
  assert.deepEqual(await reply.json(), { state: "unavailable" });
});

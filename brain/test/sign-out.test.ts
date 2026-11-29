import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { Accounts } from "../src/accounts.ts";
import { api, type ApiDeps } from "../src/api.ts";
import { ApprovalKeys } from "../src/approval-keys.ts";
import { DEVICE_KEY, DEVICE_PROOF, DeviceKeys, type ProofPurpose, proofMessage } from "../src/device-keys.ts";
import { sha256 } from "../src/homes.ts";
import { Inbox } from "../src/inbox.ts";
import { OwnerPasskeys } from "../src/passkeys.ts";
import { memorySql } from "./sqlite.ts";

const WORKERS = "export class DurableObject {} export class WorkerEntrypoint {}";
registerHooks({
  resolve: (specifier, context, next) => specifier === "cloudflare:workers"
    ? { url: "data:text/javascript," + encodeURIComponent(WORKERS), shortCircuit: true }
    : next(specifier, context),
});
const { default: worker } = await import("../src/index.ts");

const b64url = (data: ArrayBuffer | Uint8Array) => Buffer.from(data instanceof Uint8Array ? data : new Uint8Array(data)).toString("base64url");
const token = (n: number) => `jv1_${String(n).repeat(43).slice(0, 43)}`;
type Enclave = Awaited<ReturnType<typeof enclave>>;

/** A Mac's Secure Enclave key, as WebCrypto stands in for it: its X-Remy-Device-Key value and a signer. */
async function enclave() {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]) as CryptoKeyPair;
  const header = b64url(await crypto.subtle.exportKey("raw", pair.publicKey));
  return { header, sign: async (message: Uint8Array) => b64url(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pair.privateKey, message)) };
}

function brain() {
  const sql = memorySql();
  const revoked = new Set<string>();
  const calls: string[] = [];
  const closed: string[][] = [];
  let canRevoke = true;
  let closeFails = false;
  const admission = {
    getInstall: async ({ tokenHash }: { tokenHash: string }) => ({ ok: true, installID: tokenHash, tier: null, plan: null, revoked: revoked.has(tokenHash), trialEndsAt: null }),
    revoke: async ({ tokenHash }: { tokenHash: string }) => {
      calls.push(`revoke ${tokenHash.slice(0, 6)}`);
      if (!canRevoke) return { ok: false, error: "unavailable" };
      revoked.add(tokenHash);
      return { ok: true };
    },
    setTier: async () => ({ ok: true }),
  };
  const deps: ApiDeps = {
    checkInstall: async (sent) => (revoked.has(await sha256(sent)) ? 401 : 200), accounts: new Accounts(sql), devices: new DeviceKeys(sql),
    approvals: new ApprovalKeys(sql), passkeys: new OwnerPasskeys(sql), inbox: new Inbox(sql), admission: admission as never,
    deviceRelinkUntil: new Date(Date.now() + 60_000).toISOString(),
    installSignedOut: async (home, install) => {
      if (closeFails) throw new Error("home unreachable");
      closed.push([home, install]);
    },
  };
  const call = async (method: string, path: string, sent: string, init: { body?: unknown; headers?: Record<string, string> } = {}) => {
    const reply = await api(new Request(`https://brain${path}`, {
      method,
      headers: { authorization: `Bearer ${sent}`, ...(init.body === undefined ? {} : { "content-type": "application/json" }), ...init.headers },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    }), deps);
    return { status: reply!.status, body: await reply!.json() as Record<string, any> };
  };
  const proof = async (sent: string, key: Enclave, purpose: ProofPurpose) => {
    const nonce = (await call("POST", "/v1/device/challenge", sent)).body.nonce as string;
    return { [DEVICE_KEY]: key.header, [DEVICE_PROOF]: `${nonce}.${await key.sign(proofMessage(purpose, nonce, await sha256(sent)))}` };
  };
  const redeem = async (sent: string, code: string, key?: Enclave) =>
    call("POST", "/v1/account/redeem", sent, { body: { code }, ...(key ? { headers: await proof(sent, key, "redeem") } : {}) });
  const signOut = async (sent: string, key?: Enclave, init: { body?: unknown; purpose?: ProofPurpose } = {}) =>
    call("POST", "/v1/account/sign-out", sent, { body: init.body, ...(key ? { headers: await proof(sent, key, init.purpose ?? "sign_out") } : {}) });
  return { sql, deps, call, redeem, signOut, calls, closed,
    age: (install: string) => sql.exec("UPDATE homes SET at = ? WHERE install = ?", Date.now() - 2 * 86_400_000, install),
    allowRevoke: (allowed: boolean) => { canRevoke = allowed; },
    failClose: (fails: boolean) => { closeFails = fails; } };
}

test("the public Worker forwards sign-out to the Directory", async () => {
  const request = new Request("https://brain/v1/account/sign-out", { method: "POST" });
  const { deps } = brain();
  const response = await worker.fetch(request, {
    DIRECTORY: { idFromName: () => "directory", get: () => ({ fetch: (request: Request) => api(request, deps) }) },
  } as never);
  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { error: "unknown_install" });
});

test("a Mac signs itself out and no other device: the install comes from its token, never the body", async () => {
  const { sql, deps, call, redeem, signOut, calls, closed } = brain();
  const sam = await deps.accounts.invite({ name: "Sam" });
  const mac = await enclave();
  assert.equal((await redeem(token(1), sam.code, mac)).body.device_key, "registered");
  const install = await sha256(token(1));
  const other = await sha256(token(2));
  const otherKey = await enclave();
  sql.exec("INSERT INTO homes (install, home, at) VALUES (?, ?, ?)", other, sam.account.id, Date.now());
  assert.ok(deps.devices.register(other, otherKey.header));
  const bob = await deps.accounts.invite({ name: "Bob" });
  await redeem(token(3), bob.code, await enclave());
  const bobs = await sha256(token(3));
  calls.length = 0;

  const reply = await signOut(token(1), mac, { body: { install: other, device: other } });
  assert.deepEqual(reply, { status: 200, body: { signed_out: true } });
  assert.deepEqual(calls, [`revoke ${install.slice(0, 6)}`], "only the caller's token is revoked");
  assert.equal(deps.accounts.home(install), null);
  assert.equal(deps.devices.key(install), null);
  assert.deepEqual(closed, [[sam.account.id, install]]);
  assert.equal(deps.accounts.home(other), sam.account.id, "the other Mac in the home keeps its binding");
  assert.equal(deps.devices.key(other), otherKey.header, "and its key");
  assert.equal(deps.accounts.home(bobs), bob.account.id, "another account is untouched");

  calls.length = 0;
  assert.deepEqual(await signOut(token(1), mac), { status: 401, body: { error: "unknown_install" } }, "a replayed token is refused");
  assert.deepEqual(await call("GET", "/v1/account", token(1)), { status: 401, body: { error: "unknown_install" } });
  assert.deepEqual(calls, []);
  assert.equal(deps.accounts.home(other), sam.account.id);
});

test("a sign-out needs a fresh sign_out proof by the key the install registered", async () => {
  const { deps, redeem, signOut, calls } = brain();
  const sam = await deps.accounts.invite({});
  const mac = await enclave();
  await redeem(token(1), sam.code, mac);
  const install = await sha256(token(1));
  calls.length = 0;
  assert.deepEqual(await signOut(token(1)), { status: 401, body: { error: "device_proof_required" } }, "a copied token alone");
  assert.deepEqual(await signOut(token(1), await enclave()), { status: 401, body: { error: "device_proof_invalid" } }, "another key");
  assert.deepEqual(await signOut(token(1), mac, { purpose: "redeem" }), { status: 401, body: { error: "device_proof_invalid" } }, "a proof made for redeem");
  assert.deepEqual(calls, [], "nothing is revoked");
  assert.equal(deps.accounts.home(install), sam.account.id);
  assert.equal(deps.devices.key(install), mac.header);
});

test("an unbound, unknown or owner token signs nothing out", async () => {
  const { deps, redeem, signOut, calls } = brain();
  assert.deepEqual(await signOut(token(1)), { status: 403, body: { error: "no_account" } }, "a token in no home");
  assert.deepEqual(await signOut("not-a-token"), { status: 401, body: { error: "unknown_install" } });
  const { code } = await deps.accounts.ownerCode();
  await redeem(token(2), code);
  assert.deepEqual(await signOut(token(2)), { status: 409, body: { error: "owner_home" } }, "the owner's Mac is removed from the dashboard");
  assert.equal(deps.accounts.home(await sha256(token(2))), "owner");
  assert.deepEqual(calls, []);
});

test("required device keys refuse sign-out by an unenrolled key", async () => {
  const { deps, redeem, signOut, calls } = brain();
  const sam = await deps.accounts.invite({});
  await redeem(token(1), sam.code);
  deps.deviceKeysRequired = true;
  const install = await sha256(token(1));
  assert.deepEqual(await signOut(token(1), await enclave()), { status: 401, body: { error: "device_key_required" } });
  assert.deepEqual(calls, []);
  assert.equal(deps.accounts.home(install), sam.account.id);
});

test("when jarvis-keys can't revoke the token, nothing is signed out and a retry works", async () => {
  const { deps, redeem, signOut, allowRevoke, closed } = brain();
  const sam = await deps.accounts.invite({});
  const mac = await enclave();
  await redeem(token(1), sam.code, mac);
  const install = await sha256(token(1));
  allowRevoke(false);
  assert.deepEqual(await signOut(token(1), mac), { status: 502, body: { error: "keys_unavailable" } });
  assert.equal(deps.accounts.home(install), sam.account.id);
  assert.equal(deps.devices.key(install), mac.header);
  assert.deepEqual(closed, []);
  allowRevoke(true);
  assert.equal((await signOut(token(1), mac)).status, 200);
  assert.equal(deps.accounts.home(install), null);
});

test("once the token is revoked a failure closing its sockets still signs it out, and a retry reads unknown_install", async () => {
  const { deps, redeem, signOut, failClose } = brain();
  const sam = await deps.accounts.invite({});
  const mac = await enclave();
  await redeem(token(1), sam.code, mac);
  const install = await sha256(token(1));
  failClose(true);
  assert.deepEqual(await signOut(token(1), mac), { status: 200, body: { signed_out: true } });
  assert.equal(deps.accounts.home(install), null);
  assert.equal(deps.devices.key(install), null);
  assert.deepEqual(await signOut(token(1), mac), { status: 401, body: { error: "unknown_install" } });
});

test("the signed-out Mac redeems its spent invite again from a new token with the same key, and no other device can", async () => {
  const { sql, deps, redeem, signOut } = brain();
  const sam = await deps.accounts.invite({ name: "Sam" });
  const mac = await enclave();
  await redeem(token(1), sam.code, mac);
  const other = await sha256(token(6));
  const otherKey = await enclave();
  deps.accounts.join(other, sam.account.id, "ios");
  assert.ok(deps.devices.register(other, otherKey.header));
  assert.equal((await signOut(token(1), mac)).status, 200);
  assert.deepEqual(await redeem(token(2), sam.code), { status: 410, body: { error: "used_up" } }, "no proof");
  assert.deepEqual(await redeem(token(3), sam.code, await enclave()), { status: 410, body: { error: "used_up" } }, "a leaked code on another device");
  const back = await redeem(token(4), sam.code, mac);
  assert.deepEqual([back.status, back.body.account?.id, back.body.device_key], [200, sam.account.id, "registered"]);
  assert.equal(deps.accounts.home(await sha256(token(4))), sam.account.id);
  assert.equal(deps.accounts.home(other), sam.account.id, "the rejoining Mac doesn't remove another device");
  assert.equal(deps.devices.key(other), otherKey.header);
  assert.deepEqual(await redeem(token(5), sam.code, mac), { status: 410, body: { error: "used_up" } }, "spent again once it's used");
  assert.equal(sql.exec("SELECT COUNT(*) AS n FROM sign_out_rearms").toArray()[0]?.n, 0);
});

test("the re-armed invite lapses after 24 hours", async () => {
  const { sql, deps, redeem, signOut } = brain();
  const sam = await deps.accounts.invite({});
  const mac = await enclave();
  await redeem(token(1), sam.code, mac);
  await signOut(token(1), mac);
  sql.exec("UPDATE sign_out_rearms SET expires = ?", Date.now() - 1);
  assert.deepEqual(await redeem(token(2), sam.code, mac), { status: 410, body: { error: "used_up" } });
});

test("a keyless Mac that signs out leaves its invite spent and its unused re-link code dead", async () => {
  const { deps, redeem, signOut, age } = brain();
  const sam = await deps.accounts.invite({});
  await redeem(token(1), sam.code);
  const install = await sha256(token(1));
  age(install);
  const mac = await enclave();
  const issued = await deps.accounts.relinkCode(install, mac.header);
  assert.ok("code" in issued);
  assert.deepEqual(await signOut(token(1)), { status: 200, body: { signed_out: true } });
  assert.equal((await redeem(token(2), issued.code, mac)).status, 400, "the re-link code is gone");
  assert.deepEqual(await redeem(token(3), sam.code, mac), { status: 410, body: { error: "used_up" } });
});

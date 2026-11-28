import assert from "node:assert/strict";
import { test } from "node:test";
import { Accounts } from "../src/accounts.ts";
import { ApprovalKeys } from "../src/approval-keys.ts";
import { admin, api, type ApiDeps } from "../src/api.ts";
import { CHALLENGE_MS, DEVICE_KEY, DEVICE_PROOF, DeviceKeys, LIVE_CHALLENGES, type ProofPurpose, proofMessage } from "../src/device-keys.ts";
import { OWNER, route, type Routing, sha256 } from "../src/homes.ts";
import { Inbox } from "../src/inbox.ts";
import { memorySql } from "./sqlite.ts";

const install = (n: number) => `jv1_${String(n).repeat(43).slice(0, 43)}`;
const b64url = (data: ArrayBuffer) => Buffer.from(data).toString("base64url");
type Proof = { key?: string; proof?: string };

/** A node's hardware key, as the Secure Enclave or TPM would hold it: the public point to register, and a signer. */
async function deviceKey() {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
  const key = b64url(await crypto.subtle.exportKey("raw", pair.publicKey));
  const sign = async (purpose: ProofPurpose, nonce: string, token: string) =>
    `${nonce}.${b64url(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pair.privateKey, proofMessage(purpose, nonce, await sha256(token))))}`;
  return { key, sign };
}

function brain({ required = false } = {}) {
  const sql = memorySql();
  const devices = new DeviceKeys(sql);
  const deps: ApiDeps = { checkInstall: async () => 200, accounts: new Accounts(sql), devices, approvals: new ApprovalKeys(sql), deviceKeysRequired: required, inbox: new Inbox(sql) };
  const routing: Routing = {
    checkInstall: deps.checkInstall,
    directory: { home: async (key) => deps.accounts.home(key), proof: (key, sent) => devices.check(key, "node", sent, required) },
  };
  const headers = (token: string, proof?: Proof) => ({
    authorization: `Bearer ${token}`,
    ...(proof?.key ? { [DEVICE_KEY]: proof.key } : {}),
    ...(proof?.proof ? { [DEVICE_PROOF]: proof.proof } : {}),
  });
  const challenge = async (token: string) => {
    const reply = await api(new Request("https://brain/v1/device/challenge", { method: "POST", headers: headers(token) }), deps);
    return { status: reply!.status, nonce: (await reply!.json() as { nonce: string }).nonce };
  };
  const nonce = async (token: string) => (await challenge(token)).nonce;
  const connect = (token: string, proof?: Proof) => route(new Request("https://brain/v1/node", { headers: headers(token, proof) }), routing);
  /** A node that holds `device`: it asks for a challenge and signs it. */
  const proven = async (token: string, device: Awaited<ReturnType<typeof deviceKey>>, purpose: ProofPurpose = "node") =>
    ({ key: device.key, proof: await device.sign(purpose, await nonce(token), token) });
  const redeem = async (token: string, code: string, proof?: Proof) => {
    const reply = await api(new Request("https://brain/v1/account/redeem", { method: "POST", headers: { ...headers(token, proof), "content-type": "application/json" }, body: JSON.stringify({ code }) }), deps);
    return { status: reply!.status, body: await reply!.json() as Record<string, unknown> };
  };
  const dashboard = async (path: string, via: "binding" | "cli" = "binding") => {
    const reply = await admin(new Request(`https://brain${path}`, { method: "POST", headers: { authorization: "Bearer cli" } }), { ...deps, cliToken: "cli" }, via);
    return { status: reply.status, body: await reply.json().catch(() => null) as Record<string, any> | null };
  };
  const keyOf = async (token: string) => devices.key(await sha256(token));
  return { deps, devices, challenge, nonce, connect, proven, redeem, dashboard, keyOf };
}

/** A new install signed in with an invite code and its device key, as a Mac does at sign-in. */
async function linked(b: ReturnType<typeof brain>, token: string) {
  const device = await deviceKey();
  const { code, account } = await b.deps.accounts.invite({});
  const reply = await b.redeem(token, code, await b.proven(token, device, "redeem"));
  assert.deepEqual(reply, { status: 200, body: { account, device_key: "registered" } });
  return { device, account, code };
}

test("KAR-286: a copied install token is refused once its device has registered a key, whatever key the copier brings", async () => {
  const b = brain();
  const { device: mac, account } = await linked(b, install(1));
  const thief = await deviceKey();
  assert.deepEqual(await b.connect(install(1), await b.proven(install(1), mac)), { home: account.id, install: install(1), keyed: true }, "the connection is marked as proven with the device's key");
  assert.deepEqual(await b.connect(install(1)), { refused: 401, reason: "device_proof_required" }, "the token alone, as a copier has it");
  assert.deepEqual(await b.connect(install(1), await b.proven(install(1), thief)), { refused: 401, reason: "device_proof_invalid" }, "the copier's own key");
  const forged = { key: mac.key, proof: (await b.proven(install(1), thief)).proof };
  assert.deepEqual(await b.connect(install(1), forged), { refused: 401, reason: "device_proof_invalid" }, "the Mac's public key with the copier's signature");
  assert.deepEqual(await b.connect(install(1), { proof: (await b.proven(install(1), thief)).proof }), { refused: 401, reason: "device_proof_invalid" }, "no key header");
  assert.deepEqual(await b.connect(install(1), { proof: await mac.sign("node", await b.nonce(install(1)), install(1)) }), { home: account.id, install: install(1), keyed: true }, "the Mac itself needs no key header");
});

test("KAR-286 K-01: a redeem that fails registers no key, so a copier's wrong code can't claim the install", async () => {
  const b = brain();
  const thief = await deviceKey();
  assert.equal((await b.redeem(install(1), "WRONG-CODE-0000", await b.proven(install(1), thief, "redeem"))).status, 400);
  assert.equal(await b.keyOf(install(1)), null);
  await linked(b, install(1));
  assert.notEqual(await b.keyOf(install(1)), thief.key);
});

test("KAR-286 K-02: an install that exists today never registers a key on its token, by connecting or by redeeming again; it re-links with a new token", async () => {
  const b = brain();
  const thief = await deviceKey();
  const mac = await deviceKey();
  const { code, account } = await b.deps.accounts.invite({});
  assert.deepEqual(await b.redeem(install(1), code), { status: 200, body: { account } }, "today's Mac, which sends no key");
  assert.deepEqual(await b.connect(install(1), await b.proven(install(1), thief)), { home: account.id, install: install(1), proven: thief.key }, "a valid proof is admitted while DEVICE_KEYS is off, naming the key it proved for a re-link");
  assert.equal(await b.keyOf(install(1)), null, "but a connect never registers");
  assert.deepEqual(await b.redeem(install(1), code, await b.proven(install(1), thief, "redeem")), { status: 200, body: { account, device_key: "relink_required" } });
  assert.equal(await b.keyOf(install(1)), null, "nor does the same token redeeming its code again");
  const again = (await b.dashboard(`/admin/accounts/${account.id}/code`)).body!.code as string;
  assert.deepEqual(await b.redeem(install(1), again, await b.proven(install(1), thief, "redeem")), { status: 200, body: { account, device_key: "relink_required" } }, "nor a reissued code on a token that signed in before");
  assert.equal(await b.keyOf(install(1)), null);
  const fresh = (await b.dashboard(`/admin/accounts/${account.id}/code`)).body!.code as string;
  assert.deepEqual(await b.redeem(install(2), fresh, await b.proven(install(2), mac, "redeem")), { status: 200, body: { account, device_key: "registered" } });
  assert.equal(await b.keyOf(install(2)), mac.key);
  assert.deepEqual(await b.connect(install(1)), { refused: 403, reason: "invite_required" }, "the old token is signed out");
});

test("KAR-286 K-02: a new token joining the owner's home with an owner code registers its key; the owner's bound install doesn't", async () => {
  const b = brain();
  const mac = await deviceKey();
  b.deps.accounts.bind(await sha256(install(1)), OWNER);
  const { code } = await b.deps.accounts.ownerCode();
  assert.deepEqual(await b.redeem(install(1), code, await b.proven(install(1), mac, "redeem")), { status: 409, body: { error: "already_bound" } });
  assert.equal(await b.keyOf(install(1)), null);
  assert.deepEqual(await b.redeem(install(2), code, await b.proven(install(2), mac, "redeem")), { status: 200, body: { account: { id: OWNER }, device_key: "registered" } });
  assert.deepEqual(await b.connect(install(2)), { refused: 401, reason: "device_proof_required" });
});

test("KAR-286 K-03: each challenge is spent only by the proof that names it, so a token holder can't void the device's", async () => {
  const b = brain();
  const { device: mac, account } = await linked(b, install(1));
  const mine = await b.nonce(install(1));
  await b.nonce(install(1));
  assert.deepEqual(await b.connect(install(1), { proof: "garbage.proof" }), { refused: 401, reason: "device_proof_invalid" });
  assert.deepEqual(await b.connect(install(1), { proof: await mac.sign("node", mine, install(1)) }), { home: account.id, install: install(1), keyed: true }, "a newer challenge and a bad proof left it live");
  assert.deepEqual(await b.connect(install(1), { proof: await mac.sign("node", mine, install(1)) }), { refused: 401, reason: "device_proof_invalid" }, "replayed");
  for (let n = (await b.challenge(install(1))).status === 200 ? 2 : 0; n <= LIVE_CHALLENGES; n++) await b.nonce(install(1));
  assert.equal((await b.challenge(install(1))).status, 429, "a full set of live challenges refuses another rather than dropping one");
});

test("KAR-286: a proof is good once, for its own install and purpose, and only within a minute", async () => {
  const b = brain();
  const { device: mac } = await linked(b, install(1));
  await linked(b, install(2));
  assert.deepEqual(await b.connect(install(2), { proof: await mac.sign("node", await b.nonce(install(2)), install(1)) }), { refused: 401, reason: "device_proof_invalid" }, "signed for another install");
  assert.deepEqual(await b.connect(install(1), { proof: await mac.sign("node", await b.nonce(install(2)), install(1)) }), { refused: 401, reason: "device_proof_invalid" }, "another install's challenge");
  assert.deepEqual(await b.connect(install(1), { proof: await mac.sign("redeem", await b.nonce(install(1)), install(1)) }), { refused: 401, reason: "device_proof_invalid" }, "signed for redeem");
  const stale = b.devices.challenge(await sha256(install(1)), Date.now() - CHALLENGE_MS - 1)!;
  assert.deepEqual(await b.connect(install(1), { proof: await mac.sign("node", stale.nonce, install(1)) }), { refused: 401, reason: "device_proof_invalid" }, "expired");
  assert.deepEqual(await b.redeem(install(1), "REMY-0000-0000", await b.proven(install(1), mac, "node")), { status: 401, body: { error: "device_proof_invalid" } }, "a node proof doesn't redeem");
});

test("KAR-286: a key or signature that isn't base64url of any bytes is refused as invalid, not thrown", async () => {
  const b = brain();
  const { device: mac } = await linked(b, install(1));
  assert.deepEqual(await b.connect(install(1), { key: "A", proof: await mac.sign("node", await b.nonce(install(1)), install(1)) }), { refused: 401, reason: "device_proof_invalid" });
  assert.deepEqual(await b.connect(install(1), { proof: `${await b.nonce(install(1))}.A` }), { refused: 401, reason: "device_proof_invalid" });
});

test("KAR-286: two first registrations racing keep one key, and the other redeem is refused", async () => {
  const b = brain();
  const mac = await deviceKey();
  const thief = await deviceKey();
  const { code } = await b.deps.accounts.invite({});
  const [first, second] = await Promise.all([
    b.redeem(install(1), code, await b.proven(install(1), mac, "redeem")),
    b.redeem(install(1), code, await b.proven(install(1), thief, "redeem")),
  ]);
  assert.deepEqual([first.status, second.status].sort(), [200, 401]);
  assert.equal(await b.keyOf(install(1)), first.status === 200 ? mac.key : thief.key);
});

test("KAR-286: with DEVICE_KEYS=required only an install that registered at sign-in gets in", async () => {
  const b = brain({ required: true });
  const old = await deviceKey();
  const { code } = await b.deps.accounts.invite({});
  assert.deepEqual(await b.redeem(install(1), code), { status: 401, body: { error: "device_key_required" } });
  b.deps.accounts.bind(await sha256(install(2)), OWNER);
  assert.deepEqual(await b.connect(install(2)), { refused: 401, reason: "device_key_required" });
  assert.deepEqual(await b.connect(install(2), await b.proven(install(2), old)), { refused: 401, reason: "device_key_required" }, "a connect can't register");
  const { device: mac, account } = await linked(b, install(3));
  assert.deepEqual(await b.connect(install(3), await b.proven(install(3), mac)), { home: account.id, install: install(3), keyed: true });
  assert.equal((await b.challenge("nope")).status, 401, "the challenge route needs a known install");
});

test("KAR-286: with DEVICE_KEYS=required a redeem that can't register a key is refused before it spends the code", async () => {
  const b = brain({ required: true });
  const { device: old, account } = await linked(b, install(1));
  await b.dashboard(`/admin/installs/${await sha256(install(1))}/device-key/reset`);
  const code = (await b.dashboard(`/admin/accounts/${account.id}/code`)).body!.code as string;
  assert.deepEqual(await b.redeem(install(1), code, await b.proven(install(1), old, "redeem")), { status: 401, body: { error: "device_key_required" } }, "a token that signed in before");
  assert.equal(b.deps.accounts.home(await sha256(install(1))), null);
  assert.equal(await b.keyOf(install(1)), null);
  const legacy = `install:${await sha256(install(3))}`;
  b.deps.accounts.bind(await sha256(install(3)), legacy);
  assert.deepEqual(await b.redeem(install(3), code, await b.proven(install(3), old, "redeem")), { status: 401, body: { error: "device_key_required" } }, "a legacy install:* token");
  assert.equal(b.deps.accounts.home(await sha256(install(3))), legacy);
  const mac = await deviceKey();
  assert.deepEqual(await b.redeem(install(2), code, await b.proven(install(2), mac, "redeem")), { status: 200, body: { account, device_key: "registered" } }, "the code is still good for the new Mac");
});

test("KAR-286 K-05: removing, reissuing and revoking drop the key, the dashboard lists and resets it, and admin.mjs can't reset", async () => {
  const b = brain();
  await linked(b, install(1));
  const two = await linked(b, install(2));
  await linked(b, install(3));
  const hash = await sha256(install(3));
  const reverified: string[] = [];
  b.deps.reverify = async (home, key) => { reverified.push(`${home}:${key.slice(0, 8)}`); };
  assert.equal((await b.dashboard(`/admin/installs/${hash}/device-key/reset`, "cli")).status, 403);
  assert.deepEqual(await b.dashboard(`/admin/installs/${hash}/device-key/reset`), { status: 200, body: { install: hash, deviceKey: false } });
  assert.equal(await b.keyOf(install(3)), null);
  assert.deepEqual(reverified, [`${b.deps.accounts.home(hash)}:${hash.slice(0, 8)}`], "its sockets are closed so it proves its key again");
  assert.equal((await b.dashboard(`/admin/installs/${await sha256(install(1))}/revoke`)).status, 200);
  assert.equal(await b.keyOf(install(1)), null);
  assert.equal((await b.dashboard(`/admin/accounts/${two.account.id}/code`)).status, 201);
  assert.equal(await b.keyOf(install(2)), null);
  await linked(b, install(4));
  const four = b.deps.accounts.home(await sha256(install(4)))!;
  assert.equal((await b.dashboard(`/admin/accounts/${four}/revoke`)).status, 200);
  assert.equal(await b.keyOf(install(4)), null);
});

test("KAR-286: the dashboard's install list says which installs have a device key", async () => {
  const b = brain();
  await linked(b, install(1));
  b.deps.accounts.bind(await sha256(install(2)), OWNER);
  const reply = await admin(new Request("https://brain/admin/installs"), b.deps, "binding");
  const rows = (await reply.json() as { installs: { install: string; deviceKey: boolean }[] }).installs;
  assert.deepEqual(Object.fromEntries(rows.map((row) => [row.install, row.deviceKey])), { [await sha256(install(1))]: true, [await sha256(install(2))]: false });
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { Accounts } from "../src/accounts.ts";
import { api, type ApiDeps } from "../src/api.ts";
import { CHALLENGE_MS, DEVICE_KEY, DEVICE_PROOF, DeviceKeys, type ProofPurpose, proofMessage } from "../src/devices.ts";
import { OWNER, route, type Routing, sha256 } from "../src/homes.ts";
import { Inbox } from "../src/inbox.ts";
import { memorySql } from "./sqlite.ts";

const install = (n: number) => `jv1_${String(n).repeat(43).slice(0, 43)}`;
const b64url = (data: ArrayBuffer) => Buffer.from(data).toString("base64url");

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
  const deps: ApiDeps = { checkInstall: async () => 200, accounts: new Accounts(sql), devices, deviceKeysRequired: required, inbox: new Inbox(sql) };
  const routing: Routing = {
    checkInstall: deps.checkInstall,
    directory: { home: async (key) => deps.accounts.home(key), proof: (key, sent) => devices.check(key, "node", sent, required) },
  };
  const challenge = async (token: string) => {
    const reply = await api(new Request("https://brain/v1/device/challenge", { method: "POST", headers: { authorization: `Bearer ${token}` } }), deps);
    assert.equal(reply?.status, 200);
    return (await reply!.json() as { nonce: string; expires: number }).nonce;
  };
  const headers = (token: string, proof?: { key?: string; proof?: string }) => ({
    authorization: `Bearer ${token}`,
    ...(proof?.key ? { [DEVICE_KEY]: proof.key } : {}),
    ...(proof?.proof ? { [DEVICE_PROOF]: proof.proof } : {}),
  });
  const connect = (token: string, proof?: { key?: string; proof?: string }) => route(new Request("https://brain/v1/node", { headers: headers(token, proof) }), routing);
  /** A node that holds `device`: it asks for a challenge, signs it and connects with the proof. */
  const proven = async (token: string, device: Awaited<ReturnType<typeof deviceKey>>, purpose: ProofPurpose = "node") =>
    ({ key: device.key, proof: await device.sign(purpose, await challenge(token), token) });
  const redeem = async (token: string, code: string, proof?: { key?: string; proof?: string }) => {
    const reply = await api(new Request("https://brain/v1/account/redeem", { method: "POST", headers: { ...headers(token, proof), "content-type": "application/json" }, body: JSON.stringify({ code }) }), deps);
    return { status: reply!.status, body: await reply!.json() as Record<string, unknown> };
  };
  const signIn = async (token: string) => deps.accounts.bind(await sha256(token), OWNER);
  return { deps, devices, challenge, connect, proven, redeem, signIn };
}

test("KAR-286: a copied install token is refused once its device has registered a key, whatever key the copier brings", async () => {
  const { connect, proven, signIn, challenge } = brain();
  const mac = await deviceKey();
  const thief = await deviceKey();
  await signIn(install(1));
  assert.deepEqual(await connect(install(1), await proven(install(1), mac)), { home: OWNER, install: install(1) });
  assert.deepEqual(await connect(install(1)), { refused: 401, reason: "device_proof_required" }, "the token alone, as a copier has it");
  assert.deepEqual(await connect(install(1), await proven(install(1), thief)), { refused: 401, reason: "device_proof_invalid" }, "the copier's own key");
  const forged = { key: mac.key, proof: (await proven(install(1), thief)).proof };
  assert.deepEqual(await connect(install(1), forged), { refused: 401, reason: "device_proof_invalid" }, "the Mac's public key with the copier's signature");
  assert.deepEqual(await connect(install(1), { proof: (await proven(install(1), thief)).proof }), { refused: 401, reason: "device_proof_invalid" }, "a proof without the key header");
  const nonce = await challenge(install(1));
  assert.deepEqual(await connect(install(1), { proof: await mac.sign("node", nonce, install(1)) }), { home: OWNER, install: install(1) }, "the Mac itself, registered, needs no key header");
});

test("KAR-286: a proof is good once, for its own install and purpose, and only within a minute", async () => {
  const { connect, challenge, signIn, devices } = brain();
  const mac = await deviceKey();
  await signIn(install(1));
  await signIn(install(2));
  const nonce = await challenge(install(1));
  const proof = { key: mac.key, proof: await mac.sign("node", nonce, install(1)) };
  assert.deepEqual(await connect(install(1), proof), { home: OWNER, install: install(1) });
  assert.deepEqual(await connect(install(1), proof), { refused: 401, reason: "device_proof_invalid" }, "replayed");
  const other = await challenge(install(2));
  assert.deepEqual(await connect(install(2), { key: mac.key, proof: await mac.sign("node", other, install(1)) }), { refused: 401, reason: "device_proof_invalid" }, "signed for another install");
  const redeemOnly = await challenge(install(1));
  assert.deepEqual(await connect(install(1), { proof: await mac.sign("redeem", redeemOnly, install(1)) }), { refused: 401, reason: "device_proof_invalid" }, "signed for redeem");
  const stale = devices.challenge(await sha256(install(1)), Date.now() - CHALLENGE_MS - 1);
  assert.deepEqual(await connect(install(1), { proof: await mac.sign("node", stale.nonce, install(1)) }), { refused: 401, reason: "device_proof_invalid" }, "expired");
  const replaced = await challenge(install(1));
  await challenge(install(1));
  assert.deepEqual(await connect(install(1), { proof: await mac.sign("node", replaced, install(1)) }), { refused: 401, reason: "device_proof_invalid" }, "superseded by a newer challenge");
});

test("KAR-286 migration: today's installs keep connecting without a key, register one on their next proof, and never fall back after", async () => {
  const { connect, proven, signIn, devices } = brain();
  const mac = await deviceKey();
  await signIn(install(1));
  assert.deepEqual(await connect(install(1)), { home: OWNER, install: install(1) }, "no key yet, and DEVICE_KEYS isn't required");
  assert.equal(devices.key(await sha256(install(1))), null);
  assert.deepEqual(await connect(install(1), { key: mac.key, proof: "bad.proof" }), { refused: 401, reason: "device_proof_invalid" }, "a proof that's sent must be good");
  assert.equal(devices.key(await sha256(install(1))), null);
  assert.deepEqual(await connect(install(1), await proven(install(1), mac)), { home: OWNER, install: install(1) });
  assert.equal(devices.key(await sha256(install(1))), mac.key);
  assert.deepEqual(await connect(install(1)), { refused: 401, reason: "device_proof_required" });
});

test("KAR-286 migration: two first proofs racing across the signature check register one key, and the other is refused", async () => {
  const sql = memorySql();
  const devices = new DeviceKeys(sql);
  const mac = await deviceKey();
  const thief = await deviceKey();
  const hash = await sha256(install(1));
  const { nonce } = devices.challenge(hash);
  const macProof = { key: mac.key, proof: await mac.sign("node", nonce, install(1)) };
  const thiefProof = { key: thief.key, proof: await thief.sign("node", "second", install(1)) };
  const first = devices.check(hash, "node", macProof, false);
  sql.exec("INSERT OR REPLACE INTO device_challenges (install, nonce, expires) VALUES (?, ?, ?)", hash, "second", Date.now() + CHALLENGE_MS);
  const second = devices.check(hash, "node", thiefProof, false);
  assert.deepEqual(await Promise.all([first, second]), [null, "device_proof_invalid"]);
  assert.equal(devices.key(hash), mac.key);
});

test("KAR-286: a key or signature that isn't base64url of any bytes is refused as invalid, not thrown", async () => {
  const { connect, challenge, signIn } = brain();
  const mac = await deviceKey();
  await signIn(install(1));
  assert.deepEqual(await connect(install(1), { key: "A", proof: await mac.sign("node", await challenge(install(1)), install(1)) }), { refused: 401, reason: "device_proof_invalid" });
  assert.deepEqual(await connect(install(1), { key: mac.key, proof: `${await challenge(install(1))}.A` }), { refused: 401, reason: "device_proof_invalid" });
});

test("KAR-286: with DEVICE_KEYS=required an install with no key is refused, and one that proves a key is admitted and registered", async () => {
  const { connect, proven, signIn } = brain({ required: true });
  const mac = await deviceKey();
  await signIn(install(1));
  assert.deepEqual(await connect(install(1)), { refused: 401, reason: "device_proof_required" });
  assert.deepEqual(await connect(install(1), await proven(install(1), mac)), { home: OWNER, install: install(1) });
});

test("KAR-286: redeem registers the device key, and a copied token can't redeem or connect without it", async () => {
  const { deps, connect, proven, redeem } = brain();
  const mac = await deviceKey();
  const thief = await deviceKey();
  const first = await deps.accounts.invite({});
  assert.equal((await redeem(install(1), first.code, await proven(install(1), mac, "redeem"))).status, 200);
  assert.deepEqual(await connect(install(1)), { refused: 401, reason: "device_proof_required" });
  assert.deepEqual(await redeem(install(1), first.code), { status: 401, body: { error: "device_proof_required" } });
  assert.deepEqual(await redeem(install(1), first.code, await proven(install(1), thief, "redeem")), { status: 401, body: { error: "device_proof_invalid" } });
  assert.deepEqual(await redeem(install(1), first.code, await proven(install(1), mac, "node")), { status: 401, body: { error: "device_proof_invalid" } }, "a node proof doesn't redeem");
  assert.equal((await redeem(install(1), first.code, await proven(install(1), mac, "redeem"))).status, 200);
  assert.deepEqual(await connect(install(1), await proven(install(1), mac)), { home: first.account.id, install: install(1) });
});

test("KAR-286: with DEVICE_KEYS=required redeem needs a proof; the challenge route needs a known install", async () => {
  const { deps, redeem, proven } = brain({ required: true });
  const { code } = await deps.accounts.invite({});
  assert.deepEqual(await redeem(install(1), code), { status: 401, body: { error: "device_proof_required" } });
  assert.equal((await redeem(install(1), code, await proven(install(1), await deviceKey(), "redeem"))).status, 200);
  const unknown = await api(new Request("https://brain/v1/device/challenge", { method: "POST", headers: { authorization: "Bearer nope" } }), deps);
  assert.equal(unknown?.status, 401);
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { Accounts } from "../src/accounts.ts";
import { api, type ApiDeps, finishSignOut } from "../src/api.ts";
import { ApprovalKeys } from "../src/approval-keys.ts";
import { DEVICE_KEY, DEVICE_PROOF, DeviceKeys, type ProofPurpose, proofMessage } from "../src/device-keys.ts";
import { sha256 } from "../src/homes.ts";
import { Inbox } from "../src/inbox.ts";
import { OwnerPasskeys } from "../src/passkeys.ts";
import { memorySql } from "./sqlite.ts";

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
  let retries = 0;
  let loseReply = false;
  let scheduleFails = false;
  const admission = {
    getInstall: async ({ tokenHash }: { tokenHash: string }) => ({ ok: true, installID: tokenHash, tier: null, plan: null, revoked: revoked.has(tokenHash), trialEndsAt: null }),
    revoke: async ({ tokenHash }: { tokenHash: string }) => {
      calls.push(`revoke ${tokenHash.slice(0, 6)}`);
      if (!canRevoke) return { ok: false, error: "unavailable" };
      revoked.add(tokenHash);
      if (loseReply) throw new Error("connection reset");
      return { ok: true };
    },
    setTier: async (ref: string | { tokenHash: string }, tier: string) => {
      calls.push(`tier ${(typeof ref === "string" ? await sha256(ref) : ref.tokenHash).slice(0, 6)} ${tier}`);
      return { ok: true };
    },
  };
  const deps: ApiDeps = {
    checkInstall: async (sent) => (revoked.has(await sha256(sent)) ? 401 : 200), accounts: new Accounts(sql), devices: new DeviceKeys(sql),
    approvals: new ApprovalKeys(sql), passkeys: new OwnerPasskeys(sql), inbox: new Inbox(sql), admission: admission as never,
    deviceRelinkUntil: new Date(Date.now() + 60_000).toISOString(), signOutEnabled: true,
    installSignedOut: async (home, install) => {
      if (closeFails) throw new Error("home unreachable");
      closed.push([home, install]);
    },
    retrySignOuts: async () => {
      if (scheduleFails) throw new Error("storage unavailable");
      retries++;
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
  return { sql, deps, call, redeem, signOut, calls, closed, retries: () => retries,
    age: (install: string) => sql.exec("UPDATE homes SET at = ? WHERE install = ?", Date.now() - 2 * 86_400_000, install),
    allowRevoke: (allowed: boolean) => { canRevoke = allowed; },
    failClose: (fails: boolean) => { closeFails = fails; },
    loseReply: (lost: boolean) => { loseReply = lost; },
    failSchedule: (fails: boolean) => { scheduleFails = fails; } };
}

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

test("while ACCOUNT_SIGN_OUT is off, the route signs nothing out", async () => {
  const { deps, redeem, signOut, calls, closed } = brain();
  deps.signOutEnabled = false;
  const sam = await deps.accounts.invite({});
  const mac = await enclave();
  await redeem(token(1), sam.code, mac);
  const install = await sha256(token(1));
  assert.deepEqual(await signOut(token(1), mac), { status: 404, body: { error: "not_found" } });
  assert.equal(deps.accounts.home(install), sam.account.id);
  assert.equal(deps.accounts.retired(install), false);
  assert.ok(!calls.some((call) => call.startsWith("revoke")));
  assert.deepEqual(closed, []);
  assert.ok(deps.accounts.beginSignOut(install, mac.header));
  assert.deepEqual(await signOut(token(1)), { status: 409, body: { error: "signing_out" } }, "one turned off mid sign-out still reads pending, never a refusal");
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
  assert.deepEqual(calls.filter((c) => c.startsWith("revoke")), [], "nothing is revoked");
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

test("once the token is revoked, a sign-out whose home can't close its sockets stays pending and the alarm finishes it", async () => {
  const { deps, redeem, signOut, failClose, closed, retries } = brain();
  const sam = await deps.accounts.invite({});
  const mac = await enclave();
  await redeem(token(1), sam.code, mac);
  const install = await sha256(token(1));
  failClose(true);
  assert.deepEqual(await signOut(token(1), mac), { status: 200, body: { signed_out: true } });
  assert.equal(deps.accounts.home(install), null);
  assert.equal(deps.devices.key(install), null);
  assert.deepEqual(deps.accounts.signingOut(install)?.home, sam.account.id, "still pending, without the bearer");
  assert.equal(retries(), 1, "the alarm was asked to finish it");
  assert.deepEqual(await signOut(token(1), mac), { status: 401, body: { error: "unknown_install" } });
  assert.equal(await finishSignOut(deps, install), false, "the home is still out of reach");
  failClose(false);
  assert.equal(await finishSignOut(deps, install), true);
  assert.deepEqual(closed, [[sam.account.id, install]]);
  assert.equal(deps.accounts.signingOut(install), null);
  assert.deepEqual(deps.accounts.signOuts(), []);
});

test("a sign-out whose request died before the revoke is revoked and finished by the alarm, and waits while jarvis-keys is down", async () => {
  const { deps, redeem, calls, closed, allowRevoke } = brain();
  const sam = await deps.accounts.invite({});
  const mac = await enclave();
  await redeem(token(1), sam.code, mac);
  const install = await sha256(token(1));
  assert.ok(deps.accounts.beginSignOut(install, deps.devices.key(install)));
  assert.equal(deps.accounts.beginSignOut(install, deps.devices.key(install)), false, "one sign-out at a time");
  assert.deepEqual(await deps.accounts.relinkCode(install, mac.header), { error: "no_account" }, "it can't re-link meanwhile");
  calls.length = 0;
  allowRevoke(false);
  assert.equal(await finishSignOut(deps, install), false);
  assert.equal(deps.accounts.home(install), sam.account.id, "nothing leaves before the token is revoked");
  allowRevoke(true);
  assert.equal(await finishSignOut(deps, install), true);
  assert.deepEqual(calls, [`revoke ${install.slice(0, 6)}`, `revoke ${install.slice(0, 6)}`]);
  assert.equal(deps.accounts.home(install), null);
  assert.deepEqual(closed, [[sam.account.id, install]]);
});

test("a revoke whose reply is lost keeps the sign-out for the alarm to finish, and the token reads unknown_install", async () => {
  const { deps, redeem, signOut, loseReply, closed } = brain();
  const sam = await deps.accounts.invite({});
  const mac = await enclave();
  await redeem(token(1), sam.code, mac);
  const install = await sha256(token(1));
  loseReply(true);
  assert.deepEqual(await signOut(token(1), mac), { status: 503, body: { error: "unavailable" } });
  assert.deepEqual(deps.accounts.signOuts(), [install], "kept for the alarm");
  assert.deepEqual(await signOut(token(1), mac), { status: 401, body: { error: "unknown_install" } });
  loseReply(false);
  assert.equal(await finishSignOut(deps, install), true);
  assert.equal(deps.accounts.home(install), null);
  assert.deepEqual(closed, [[sam.account.id, install]]);
});

test("the request and the alarm share one revoke, so a refusal can't come back while the other's may still commit", async () => {
  const { deps, redeem, signOut } = brain();
  const sam = await deps.accounts.invite({});
  const mac = await enclave();
  await redeem(token(1), sam.code, mac);
  const install = await sha256(token(1));
  let calls = 0;
  let answer!: (state: { ok: boolean; error?: string }) => void;
  (deps.admission as { revoke: unknown }).revoke = () => { calls++; return new Promise((resolve) => { answer = resolve; }); };
  const request = signOut(token(1), mac);
  while (!answer) await new Promise((resolve) => setTimeout(resolve, 1));
  const alarm = finishSignOut(deps, install);
  answer({ ok: false, error: "unavailable" });
  assert.deepEqual(await request, { status: 502, body: { error: "keys_unavailable" } });
  assert.equal(await alarm, false);
  assert.equal(calls, 1, "one revoke in flight, not two");
  assert.deepEqual(deps.accounts.signOuts(), []);
  assert.equal(deps.accounts.home(install), sam.account.id);
});

test("while a sign-out is pending, a retry hears signing_out before any proof is checked", async () => {
  const { deps, redeem, signOut } = brain();
  const sam = await deps.accounts.invite({});
  const mac = await enclave();
  await redeem(token(1), sam.code, mac);
  assert.ok(deps.accounts.beginSignOut(await sha256(token(1)), mac.header));
  assert.deepEqual(await signOut(token(1)), { status: 409, body: { error: "signing_out" } });
});

test("a sign-out whose retry can't be scheduled revokes nothing and changes nothing", async () => {
  const { deps, redeem, signOut, failSchedule, calls } = brain();
  const sam = await deps.accounts.invite({});
  const mac = await enclave();
  await redeem(token(1), sam.code, mac);
  const install = await sha256(token(1));
  calls.length = 0;
  failSchedule(true);
  assert.deepEqual(await signOut(token(1), mac), { status: 503, body: { error: "unavailable" } });
  assert.deepEqual(calls, []);
  assert.equal(deps.accounts.home(install), sam.account.id);
  assert.equal(deps.accounts.retired(install), false);
  failSchedule(false);
  assert.equal((await signOut(token(1), mac)).status, 200);
});

test("a refused revoke leaves an unused re-link code where it was", async () => {
  const { sql, deps, redeem, signOut, age, allowRevoke } = brain();
  const sam = await deps.accounts.invite({});
  await redeem(token(1), sam.code);
  const install = await sha256(token(1));
  age(install);
  assert.ok("code" in await deps.accounts.relinkCode(install, (await enclave()).header));
  allowRevoke(false);
  assert.deepEqual(await signOut(token(1)), { status: 502, body: { error: "keys_unavailable" } });
  assert.equal(sql.exec("SELECT COUNT(*) AS n FROM relinks WHERE install = ?", install).toArray()[0]?.n, 1);
  assert.equal(deps.accounts.retired(install), false);
});

test("a stale sign-out never re-arms an invite the owner reissued and another Mac redeemed", async () => {
  const { sql, deps, redeem } = brain();
  const sam = await deps.accounts.invite({});
  const mac = await enclave();
  await redeem(token(1), sam.code, mac);
  const install = await sha256(token(1));
  assert.ok(deps.accounts.beginSignOut(install, deps.devices.key(install)));
  const again = await deps.accounts.reissue(sam.account.id);
  assert.ok(again);
  assert.equal((await redeem(token(2), again.code, await enclave())).status, 200);
  assert.equal(await finishSignOut(deps, install), true);
  assert.equal(sql.exec("SELECT COUNT(*) AS n FROM sign_out_rearms").toArray()[0]?.n, 0);
  assert.deepEqual(await redeem(token(3), again.code, mac), { status: 410, body: { error: "used_up" } });
});

test("once it starts signing out, the install is never bound again: a stale redeem or join changes nothing and its peers stay", async () => {
  const { sql, deps, redeem } = brain();
  const sam = await deps.accounts.invite({});
  const mac = await enclave();
  await redeem(token(1), sam.code, mac);
  const install = await sha256(token(1));
  const peer = await sha256(token(9));
  sql.exec("INSERT INTO homes (install, home, at) VALUES (?, ?, ?)", peer, sam.account.id, Date.now());
  assert.ok(deps.accounts.beginSignOut(install, deps.devices.key(install)));
  assert.deepEqual(await deps.accounts.redeem(install, sam.code), { status: 410, error: "used_up" }, "mid sign-out");
  assert.equal(deps.accounts.home(peer), sam.account.id);
  assert.equal(await finishSignOut(deps, install), true);
  assert.deepEqual(await deps.accounts.redeem(install, sam.code), { status: 410, error: "used_up" }, "after it");
  deps.accounts.join(install, sam.account.id, "mac");
  assert.equal(deps.accounts.home(install), null);
  assert.equal(deps.accounts.home(peer), sam.account.id);
});

test("without the jarvis-keys binding a sign-out is refused and nothing changes", async () => {
  const { deps, redeem, signOut } = brain();
  const sam = await deps.accounts.invite({});
  const mac = await enclave();
  await redeem(token(1), sam.code, mac);
  deps.admission = undefined;
  assert.deepEqual(await signOut(token(1), mac), { status: 503, body: { error: "unavailable" } });
  assert.equal(deps.accounts.home(await sha256(token(1))), sam.account.id);
  assert.deepEqual(deps.accounts.signOuts(), []);
});

test("the signed-out Mac redeems its spent invite again from a new token with the same key, no other device can, and a linked peer keeps everything", async () => {
  const { sql, deps, redeem, signOut, calls } = brain();
  const sam = await deps.accounts.invite({ name: "Sam" });
  const mac = await enclave();
  await redeem(token(1), sam.code, mac);
  const peer = await sha256(token(9));
  const peerKey = await enclave();
  sql.exec("INSERT INTO homes (install, home, at) VALUES (?, ?, ?)", peer, sam.account.id, Date.now());
  assert.ok(deps.devices.register(peer, peerKey.header));
  assert.equal((await signOut(token(1), mac)).status, 200);
  calls.length = 0;
  assert.deepEqual(await redeem(token(2), sam.code), { status: 410, body: { error: "used_up" } }, "no proof");
  assert.deepEqual(await redeem(token(3), sam.code, await enclave()), { status: 410, body: { error: "used_up" } }, "a leaked code on another device");
  const back = await redeem(token(4), sam.code, mac);
  assert.deepEqual([back.status, back.body.account?.id, back.body.device_key], [200, sam.account.id, "registered"]);
  assert.equal(deps.accounts.home(await sha256(token(4))), sam.account.id);
  assert.deepEqual(await redeem(token(5), sam.code, mac), { status: 410, body: { error: "used_up" } }, "spent again once it's used");
  assert.equal(sql.exec("SELECT COUNT(*) AS n FROM sign_out_rearms").toArray()[0]?.n, 0);
  assert.equal(deps.accounts.home(peer), sam.account.id, "the linked peer stays in the home");
  assert.equal(deps.devices.key(peer), peerKey.header, "with its key");
  assert.ok(!calls.includes(`tier ${peer.slice(0, 6)} none`), "and its grant");
});

test("a finished sign-out keeps only the token fence: the re-arm lives in its own row, and a reissued invite drops it", async () => {
  const { sql, deps, redeem, signOut } = brain();
  const sam = await deps.accounts.invite({});
  const mac = await enclave();
  await redeem(token(1), sam.code, mac);
  assert.equal((await signOut(token(1), mac)).status, 200);
  assert.deepEqual(sql.exec("SELECT rearm_code, rearm_key FROM sign_outs").toArray().map((row) => [row.rearm_code, row.rearm_key]), [[null, null]]);
  assert.ok(deps.accounts.retired(await sha256(token(1))));
  assert.equal(sql.exec("SELECT COUNT(*) AS n FROM sign_out_rearms").toArray()[0]?.n, 1);
  await deps.accounts.reissue(sam.account.id);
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
  assert.deepEqual(await deps.accounts.relinkCode(install, mac.header), { error: "no_account" }, "and none comes after");
  assert.deepEqual(await redeem(token(3), sam.code, mac), { status: 410, body: { error: "used_up" } });
});

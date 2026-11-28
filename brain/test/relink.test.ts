import assert from "node:assert/strict";
import { test } from "node:test";
import { Accounts, RELINK_MS } from "../src/accounts.ts";
import { admin, api, type ApiDeps, relinkOpen } from "../src/api.ts";
import { ApprovalKeys } from "../src/approval-keys.ts";
import { DEVICE_KEY, DEVICE_PROOF, DeviceKeys, proofMessage } from "../src/device-keys.ts";
import { OWNER, sha256 } from "../src/homes.ts";
import { Inbox } from "../src/inbox.ts";
import { OwnerPasskeys } from "../src/passkeys.ts";
import type { Plan } from "../src/plans.ts";
import { memorySql } from "./sqlite.ts";

const b64url = (data: ArrayBuffer | Uint8Array) => Buffer.from(data instanceof Uint8Array ? data : new Uint8Array(data)).toString("base64url");
const token = (n: number) => `jv1_${String(n).repeat(43).slice(0, 43)}`;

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
  const notices: string[] = [];
  const closed: string[] = [];
  let canRevoke = true;
  const admission = {
    getInstall: async ({ tokenHash }: { tokenHash: string }) => ({
      ok: true, installID: tokenHash, tier: null, plan: null, revoked: revoked.has(tokenHash), trialEndsAt: null,
    }),
    revoke: async ({ tokenHash }: { tokenHash: string }) => {
      calls.push(`revoke ${tokenHash.slice(0, 6)}`);
      if (!canRevoke) return { ok: false, error: "unavailable" };
      revoked.add(tokenHash);
      return { ok: true };
    },
    setTier: async (ref: string | { tokenHash: string }, tier: string, plan?: Plan) => {
      const tokenHash = typeof ref === "string" ? await sha256(ref) : ref.tokenHash;
      calls.push(`tier ${tokenHash.slice(0, 6)} ${tier}${plan ? " " + plan : ""}`);
      return { ok: true };
    },
  };
  const deps: ApiDeps = {
    checkInstall: async (sent) => (revoked.has(await sha256(sent)) ? 401 : 200), accounts: new Accounts(sql), devices: new DeviceKeys(sql),
    approvals: new ApprovalKeys(sql), passkeys: new OwnerPasskeys(sql), inbox: new Inbox(sql), admission: admission as never,
    deviceRelinkUntil: new Date(Date.now() + 60_000).toISOString(),
    notify: async (home, text) => { notices.push(`${home}: ${text}`); },
    reverify: async (_home, install, retired) => { if (retired) closed.push(install); },
  };
  const call = async (path: string, sent: string, init: { body?: unknown; headers?: Record<string, string> } = {}) => {
    const reply = await api(new Request(`https://brain${path}`, {
      method: init.body === undefined && path === "/v1/account" ? "GET" : "POST",
      headers: { authorization: `Bearer ${sent}`, ...(init.body === undefined ? {} : { "content-type": "application/json" }), ...init.headers },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    }), deps);
    return { status: reply!.status, body: await reply!.json() as Record<string, any> };
  };
  /** A redeem from `sent`, with a proof by `key` when one is given. */
  const redeem = async (sent: string, code: string, key?: Awaited<ReturnType<typeof enclave>>) => {
    if (!key) return call("/v1/account/redeem", sent, { body: { code } });
    const nonce = (await call("/v1/device/challenge", sent)).body.nonce as string;
    const proof = `${nonce}.${await key.sign(proofMessage("redeem", nonce, await sha256(sent)))}`;
    return call("/v1/account/redeem", sent, { body: { code }, headers: { [DEVICE_KEY]: key.header, [DEVICE_PROOF]: proof } });
  };
  return { sql, deps, call, redeem, calls, notices, closed, revoked,
    age: (install: string) => sql.exec("UPDATE homes SET at = ?, kind = COALESCE(kind, 'mac') WHERE install = ?", Date.now() - 2 * 86_400_000, install),
    allowRevoke: (allowed: boolean) => { canRevoke = allowed; } };
}

test("a keyless Mac re-links itself: its new token proves the Secure Enclave key the old socket proved and takes over the account, and the old token is revoked first", async () => {
  const { deps, call, redeem, calls, notices, closed, age } = brain();
  const sam = await deps.accounts.invite({ name: "Sam" });
  assert.equal((await redeem(token(1), sam.code)).status, 200);
  const old = await sha256(token(1));
  age(old);
  deps.accounts.kind(old, "mac", "Sam's MacBook");
  assert.equal((await call("/v1/account", token(1))).body.device_key, "none");
  const mac = await enclave();
  const issued = await deps.accounts.relinkCode(old, mac.header);
  assert.ok("code" in issued);
  calls.length = 0;
  const reply = await redeem(token(2), issued.code, mac);
  assert.deepEqual([reply.status, reply.body.device_key, reply.body.relinked, reply.body.account?.id], [200, "registered", true, sam.account.id]);
  const fresh = await sha256(token(2));
  assert.deepEqual(calls, [`revoke ${old.slice(0, 6)}`, `tier ${fresh.slice(0, 6)} member`], "the old token is revoked before the new one gets its tier");
  assert.equal(deps.accounts.home(fresh), sam.account.id);
  assert.equal(deps.accounts.home(old), null);
  assert.deepEqual(deps.accounts.device(fresh), { kind: "mac", name: "Sam's MacBook" }, "the kind it was pinned to and its name move with it");
  assert.equal(deps.devices.key(fresh), mac.header);
  assert.deepEqual(closed, [old]);
  assert.deepEqual(notices, [`${sam.account.id}: This Mac secured its sign-in. Install ${fresh.slice(0, 12)}.`]);
  assert.equal((await call("/v1/account", token(2))).body.device_key, "registered");
  assert.deepEqual(await call("/v1/account", token(1)), { status: 410, body: { error: "moved", at: deps.accounts.movedAt(old) } }, "the old token reads as moved, not signed out");
  assert.deepEqual(deps.accounts.relinks().map((row) => [row.from, row.to, row.home]), [[old, fresh, sam.account.id]]);
  assert.deepEqual(await deps.accounts.relinkCode(old, mac.header), { error: "already_relinked" }, "a moved install gets no second code");
  const again = await redeem(token(2), issued.code);
  assert.equal(again.status, 401, "a retry still has to prove the key");
});

test("a re-link code works only with the key that asked for it, once, from a new token, for 10 minutes", async () => {
  const { deps, redeem, age } = brain();
  const { code } = await deps.accounts.ownerCode();
  await redeem(token(1), code);
  const old = await sha256(token(1));
  age(old);
  const mac = await enclave();
  const issued = await deps.accounts.relinkCode(old, mac.header);
  assert.ok("code" in issued);
  assert.equal((await redeem(token(2), issued.code, await enclave())).status, 401, "a copied token's own key");
  assert.equal((await redeem(token(2), issued.code)).status, 401, "no proof");
  assert.equal((await redeem(token(1), issued.code, mac)).status, 409, "the old token itself");
  assert.equal((await redeem(token(2), issued.code, mac)).body.account?.id, OWNER, "the owner's Mac re-links the same way");
  assert.equal((await redeem(token(3), issued.code, mac)).status, 410, "spent");
  const sam = await deps.accounts.invite({});
  await redeem(token(4), sam.code);
  const secondOld = await sha256(token(4));
  age(secondOld);
  const late = await deps.accounts.relinkCode(secondOld, mac.header, Date.now() - RELINK_MS - 1);
  assert.ok("code" in late);
  assert.equal((await redeem(token(5), late.code, mac)).status, 410, "expired");
  assert.equal(deps.devices.key(await sha256(token(5))), null, "a refused re-link registers no key");
});

test("re-linking an additional Mac preserves the original invite binding", async () => {
  const { deps, redeem, age } = brain();
  const sam = await deps.accounts.invite({});
  assert.equal((await redeem(token(1), sam.code)).status, 200);
  const linked = await sha256(token(2));
  deps.accounts.join(linked, sam.account.id, "mac");
  age(linked);
  const mac = await enclave();
  const issued = await deps.accounts.relinkCode(linked, mac.header);
  assert.ok("code" in issued);
  assert.equal((await redeem(token(3), issued.code, mac)).status, 200);
  assert.equal((await redeem(token(1), sam.code)).status, 200);
  assert.equal(deps.accounts.home(await sha256(token(3))), sam.account.id);
});

test("re-link codes: none for an install that isn't signed in, and each request counts against the redeem limit", async () => {
  const { deps, redeem, age } = brain();
  assert.deepEqual(await deps.accounts.relinkCode(await sha256(token(1)), "k"), { error: "no_account" });
  const sam = await deps.accounts.invite({});
  await redeem(token(1), sam.code);
  const old = await sha256(token(1));
  assert.deepEqual(await deps.accounts.relinkCode(old, "k"), { error: "too_recent" });
  age(old);
  assert.ok("code" in (await deps.accounts.relinkCode(old, "k")));
  for (let n = 0; n < 9; n++) assert.deepEqual(await deps.accounts.relinkCode(old, "k"), { error: "pending" });
  assert.deepEqual(await deps.accounts.relinkCode(old, "k"), { error: "rate_limited" });
  deps.accounts.revoke(sam.account.id);
  assert.deepEqual(await deps.accounts.relinkCode(old, "k"), { error: "no_account" }, "a revoked account");
});

test("self re-link is off by default, stops at the deadline or required mode, and never admits the new token before revocation", async () => {
  const { deps, redeem, call, age, allowRevoke, notices } = brain();
  const sam = await deps.accounts.invite({});
  await redeem(token(1), sam.code);
  const old = await sha256(token(1));
  age(old);
  const mac = await enclave();
  const issued = await deps.accounts.relinkCode(old, mac.header);
  assert.ok("code" in issued);
  const cutoff = deps.deviceRelinkUntil;
  deps.deviceRelinkUntil = undefined;
  assert.equal((await redeem(token(2), issued.code, mac)).body.error, "relink_closed");
  deps.deviceRelinkUntil = cutoff;
  deps.deviceKeysRequired = true;
  assert.equal((await redeem(token(2), issued.code, mac)).body.error, "relink_closed");
  deps.deviceKeysRequired = false;
  const now = Date.now();
  assert.equal(relinkOpen(cutoff, false, now + 60_000), false);
  allowRevoke(false);
  assert.equal((await redeem(token(2), issued.code, mac)).status, 503);
  assert.equal((await call("/v1/account", token(2))).status, 503);
  assert.deepEqual(notices, []);
  allowRevoke(true);
  deps.deviceRelinkUntil = undefined;
  deps.admission!.getInstall = async () => { throw new Error("source admission unreachable"); };
  assert.equal((await redeem(token(2), issued.code, mac)).status, 200, "an already-started move is recoverable across the cutoff");
  assert.equal((await redeem(token(2), issued.code, mac)).status, 200, "the success response can be retried");
  assert.equal(notices.length, 1);
});

test("an initial re-link requires current source admission and revalidates the source binding afterwards", async () => {
  const { deps, redeem, calls, age } = brain();
  const sam = await deps.accounts.invite({});
  assert.equal((await redeem(token(1), sam.code)).status, 200);
  const old = await sha256(token(1));
  const fresh = await sha256(token(2));
  age(old);
  const mac = await enclave();
  const issued = await deps.accounts.relinkCode(old, mac.header);
  assert.ok("code" in issued);
  const admission = deps.admission!;
  const read = admission.getInstall;
  calls.length = 0;
  admission.getInstall = async (ref) => {
    assert.deepEqual(ref, { tokenHash: old });
    return { ok: false, error: "unknown_install" };
  };
  assert.equal((await redeem(token(2), issued.code, mac)).status, 410);
  admission.getInstall = async (ref) => {
    const state = await read(ref);
    assert.ok(state.ok);
    return { ...state, revoked: true };
  };
  assert.equal((await redeem(token(2), issued.code, mac)).status, 410);
  admission.getInstall = async () => { throw new Error("offline"); };
  assert.equal((await redeem(token(2), issued.code, mac)).status, 503);
  assert.equal(deps.accounts.home(old), sam.account.id);
  admission.getInstall = async (ref) => {
    const state = await read(ref);
    deps.accounts.unbind(old);
    deps.accounts.join(old, sam.account.id, "mac");
    return state;
  };
  assert.equal((await redeem(token(2), issued.code, mac)).status, 410, "a new binding must age again");
  assert.equal(deps.accounts.home(old), sam.account.id);
  assert.equal(deps.accounts.home(fresh), null);
  assert.equal(deps.devices.key(fresh), null);
  assert.deepEqual(calls, []);
});

test("a re-link needs revocation and socket closure support, and can retry a failed socket closure", async () => {
  const { deps, redeem, calls, notices, age } = brain();
  const sam = await deps.accounts.invite({});
  assert.equal((await redeem(token(1), sam.code)).status, 200);
  const old = await sha256(token(1));
  age(old);
  const mac = await enclave();
  const issued = await deps.accounts.relinkCode(old, mac.header);
  assert.ok("code" in issued);

  const { admission, reverify } = deps;
  deps.admission = undefined;
  assert.equal((await redeem(token(2), issued.code, mac)).status, 503);
  deps.admission = admission;
  deps.reverify = undefined;
  assert.equal((await redeem(token(2), issued.code, mac)).status, 503);
  assert.equal(deps.accounts.home(old), sam.account.id);

  calls.length = 0;
  deps.reverify = async () => { throw new Error("home unavailable"); };
  assert.equal((await redeem(token(2), issued.code, mac)).status, 503);
  assert.deepEqual(calls, []);
  assert.deepEqual(notices, []);
  deps.reverify = reverify;
  assert.equal((await redeem(token(2), issued.code, mac)).status, 200);
  assert.equal(notices.length, 1);
});

test("admin plan changes and admission backfill cannot grant a pending replacement token", async () => {
  const { deps, redeem, calls, age, allowRevoke } = brain();
  const sam = await deps.accounts.invite({});
  assert.equal((await redeem(token(1), sam.code)).status, 200);
  const old = await sha256(token(1));
  const fresh = await sha256(token(2));
  age(old);
  const mac = await enclave();
  const issued = await deps.accounts.relinkCode(old, mac.header);
  assert.ok("code" in issued);
  allowRevoke(false);
  assert.equal((await redeem(token(2), issued.code, mac)).status, 503);

  let currentPlan: Plan | null = null;
  deps.setPlan = (_id, plan) => { currentPlan = plan; return true; };
  deps.planOf = () => currentPlan;
  const post = (path: string, body?: unknown) => admin(new Request(`https://brain${path}`, {
    method: "POST",
    ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
  }), deps, "binding");
  calls.length = 0;
  const plan = await post(`/admin/accounts/${sam.account.id}/plan`, { plan: "pro" });
  assert.equal(plan.status, 200);
  assert.equal((await plan.json() as { installs: number }).installs, 0);
  assert.equal((await post("/admin/admit")).status, 200);
  assert.equal(calls.some((call) => call.startsWith(`tier ${fresh.slice(0, 6)} `)), false);

  allowRevoke(true);
  assert.equal((await redeem(token(2), issued.code, mac)).status, 200);
  assert.ok(calls.includes(`tier ${fresh.slice(0, 6)} member pro`));
});

test("an ordinary redeem waiting on a code lookup cannot admit a replacement that became pending", async () => {
  const { deps, redeem, calls, age, allowRevoke } = brain();
  const sam = await deps.accounts.invite({});
  assert.equal((await redeem(token(1), sam.code)).status, 200);
  const old = await sha256(token(1));
  const fresh = await sha256(token(2));
  age(old);
  const mac = await enclave();
  const issued = await deps.accounts.relinkCode(old, mac.header);
  assert.ok("code" in issued);

  let entered!: () => void;
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => { entered = resolve; });
  const resume = new Promise<void>((resolve) => { release = resolve; });
  const lookup = deps.accounts.relinking.bind(deps.accounts);
  deps.accounts.relinking = async (code) => {
    if (code === sam.code) {
      entered();
      await resume;
    }
    return lookup(code);
  };
  calls.length = 0;
  const ordinary = redeem(token(2), sam.code);
  await waiting;
  allowRevoke(false);
  try {
    assert.equal((await redeem(token(2), issued.code, mac)).status, 503);
    assert.ok(deps.accounts.pendingRelink(fresh));
  } finally {
    release();
  }
  assert.equal((await ordinary).status, 503);
  assert.deepEqual(calls, [`revoke ${old.slice(0, 6)}`]);
  allowRevoke(true);
  assert.equal((await redeem(token(2), issued.code, mac)).status, 200);
  assert.deepEqual(calls, [`revoke ${old.slice(0, 6)}`, `revoke ${old.slice(0, 6)}`, `tier ${fresh.slice(0, 6)} member`]);
});

test("initial re-link cannot claim a replacement while its owner grant is in flight", async () => {
  const { deps, redeem, age } = brain();
  const sam = await deps.accounts.invite({});
  assert.equal((await redeem(token(1), sam.code)).status, 200);
  const old = await sha256(token(1));
  const fresh = await sha256(token(2));
  age(old);
  const mac = await enclave();
  const issued = await deps.accounts.relinkCode(old, mac.header);
  assert.ok("code" in issued);
  deps.ownerGrant = true;
  const admission = deps.admission!;
  const set = admission.setTier;
  let entered!: () => void;
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => { entered = resolve; });
  const resume = new Promise<void>((resolve) => { release = resolve; });
  admission.setTier = async (...args) => {
    entered();
    await resume;
    return set(...args);
  };
  const grant = admin(new Request(`https://brain/admin/installs/${fresh}/owner`, { method: "POST" }), deps, "binding");
  await waiting;
  try {
    assert.equal((await redeem(token(2), issued.code, mac)).status, 410);
    assert.equal(deps.accounts.home(old), sam.account.id);
    assert.equal(deps.devices.key(fresh), null);
  } finally {
    release();
  }
  assert.equal((await grant).status, 200);
  assert.equal(deps.accounts.home(fresh), OWNER);
});

test("the dashboard re-link feed is private, bounded, and filterable even with migration off", async () => {
  const { sql, deps } = brain();
  deps.deviceRelinkUntil = undefined;
  deps.cliToken = "cli";
  const home = `acct_${"a".repeat(20)}`;
  const now = Date.now();
  const add = (n: number, account: string, at: number, finished: number | null = at) => {
    const from = n.toString(16).padStart(64, "0");
    const to = (1000 + n).toString(16).padStart(64, "0");
    sql.exec("INSERT INTO relinks (install, home, key, code, expires, moved_to, at, finished_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      from, account, "public-key", from, at, to, at, finished);
    return { from, to, home: account, at };
  };
  const recent = Array.from({ length: 55 }, (_, i) => add(i, home, now - 1000 - i));
  const owner = add(100, OWNER, now - 400);
  add(101, OWNER, now - 31 * 86_400_000);
  add(102, OWNER, now - 100, null);
  const delayed = add(103, OWNER, now - 32 * 86_400_000, now - 200);

  const request = (query = "", via: "binding" | "cli" = "binding") =>
    admin(new Request(`https://brain/admin/relinks${query}`, { headers: { authorization: "Bearer cli" } }), deps, via);
  assert.deepEqual(await (await request()).json(), { relinks: [delayed, owner, ...recent.slice(0, 48)] });
  assert.deepEqual(await (await request(`?home=${home}`)).json(), { relinks: recent.slice(0, 50) });
  assert.deepEqual(await (await request("?home=owner")).json(), { relinks: [delayed, owner] });
  assert.deepEqual(await (await request(`?home=acct_${"b".repeat(20)}`)).json(), { relinks: [] });
  assert.equal((await request("?home=bad")).status, 400);
  assert.equal((await request("", "cli")).status, 403);
});

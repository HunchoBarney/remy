import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { Accounts } from "../src/accounts.ts";
import { ApprovalKeys, endorseMessage, fingerprint, registerMessage } from "../src/approval-keys.ts";
import { DEVICE_KEY, DEVICE_PROOF, DeviceKeys, proofMessage } from "../src/device-keys.ts";
import { api, type ApiDeps } from "../src/api.ts";
import { type InstallAdmin, OWNER, sha256 } from "../src/homes.ts";
import { Inbox } from "../src/inbox.ts";
import { type JoinAsk, LINK_ALPHABET, LINKS_PER_HOUR, linkCode, Links } from "../src/links.ts";
import { memorySql } from "./sqlite.ts";

const WORKERS = "export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }";
registerHooks({
  resolve: (specifier, context, next) => specifier === "cloudflare:workers"
    ? { url: "data:text/javascript," + encodeURIComponent(WORKERS), shortCircuit: true }
    : next(specifier, context),
});
const { default: worker, Directory, Home } = await import("../src/index.ts");

const install = (n: number) => `jv1_${String(n).repeat(43).slice(0, 43)}`;
const b64url = (data: ArrayBuffer) => Buffer.from(new Uint8Array(data)).toString("base64url");

/** A node's hardware key: its public point, and a signer for a redeem proof over a nonce. */
async function deviceKey() {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]) as CryptoKeyPair;
  const key = b64url(await crypto.subtle.exportKey("raw", pair.publicKey));
  const sign = async (nonce: string, token: string) =>
    `${nonce}.${b64url(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pair.privateKey, proofMessage("redeem", nonce, await sha256(token))))}`;
  return { key, sign };
}

/** A brain's sign-in routes with device links, the joins it asks the minting device about, and jarvis-keys' tier calls. */
function brain() {
  const sql = memorySql();
  const accounts = new Accounts(sql);
  const devices = new DeviceKeys(sql);
  const asked: JoinAsk[] = [];
  const tiers: string[] = [];
  const admission = {
    setTier: async (ref: { tokenHash?: string } | string, tier: string) => { tiers.push(`${typeof ref === "string" ? await sha256(ref) : ref.tokenHash} ${tier}`); return { ok: true }; },
  } as unknown as InstallAdmin;
  const deps: ApiDeps = {
    checkInstall: async () => 200,
    accounts,
    devices,
    approvals: new ApprovalKeys(sql),
    inbox: new Inbox(sql),
    ownerGrant: true,
    signOut: async () => {},
    admission,
    links: new Links(sql, accounts, devices),
    askJoin: async (ask) => { asked.push(ask); },
  };
  const keys = new Map<string, Awaited<ReturnType<typeof deviceKey>>>();
  /** A redeem from `token`'s own hardware key with a fresh proof, or with none when `proved` is false. */
  const redeem = async (token: string, body: Record<string, unknown>, proved = true) => {
    if (!keys.has(token)) keys.set(token, await deviceKey());
    const device = keys.get(token)!;
    const nonce = deps.devices.challenge(await sha256(token))!.nonce;
    const proof = proved ? { [DEVICE_KEY]: device.key, [DEVICE_PROOF]: await device.sign(nonce, token) } : {};
    const reply = await api(new Request("https://brain/v1/account/redeem", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...proof }, body: JSON.stringify(body) }), deps);
    return { status: reply!.status, body: await reply!.json() as Record<string, any> };
  };
  const shown = async (token: string) => fingerprint(await sha256(keys.get(token)!.key));
  return { sql, accounts, deps, links: deps.links!, asked, tiers, redeem, shown };
}

test("the device-key fingerprint both screens show is 80 bits in 4 groups, matching the vector in docs/node-protocol.md", async () => {
  const key = "BNcXIWzo2cxIhUAyuOnJTI9ixnFkpWjFqnN8wkp5JeWhAiMkb8rIXW6MXDVZ0UbtcMNXBnqBpSFqXlPmCtTpv2k";
  assert.equal(await sha256(key), "20e22c6414f2a7c741e3e5bf740c28882e483494bb66af99ad44ed05dde2bb0d");
  assert.equal(fingerprint(await sha256(key)), "EDRC-YZAU-6KT4-OQPD");
});

test("a link code reads however it's typed and never holds a letter that looks like another", () => {
  assert.equal(linkCode("k7q-2xp"), "K7Q2XP");
  assert.equal(linkCode(" k7 q2 xp "), "K7Q2XP");
  assert.equal(linkCode("K7Q2X"), null);
  assert.equal(linkCode("K7Q2X0"), null, "no 0");
  assert.equal(linkCode("K7Q2XI"), null, "no I");
});

test("device link: a signed-in device mints a code, a new install redeems it and waits, only the minting device's Allow binds it beside the others, and the code works once", async () => {
  const { accounts, deps, links, asked, tiers, redeem, shown } = brain();
  const mac = await sha256(install(1));
  accounts.bind(mac, OWNER);
  assert.deepEqual(await links.mint(await sha256(install(9))), { error: "no_account" }, "an install in no home can't mint");
  const minted = await links.mint(mac);
  assert.ok(!("error" in minted));
  assert.ok(minted.expires > Date.now() + 9 * 60_000);

  const pc = await sha256(install(2));
  assert.deepEqual(await redeem(install(2), { code: minted.code }, false), { status: 401, body: { error: "device_key_required" } }, "a claim needs a device key");
  const waiting = await redeem(install(2), { code: minted.code.toLowerCase(), device: { kind: "windows", name: "Desk PC" } });
  assert.equal(waiting.status, 202);
  const print = await shown(install(2));
  assert.match(print, /^[A-Z2-7]{4}(-[A-Z2-7]{4}){3}$/);
  assert.deepEqual(waiting.body, { waiting: true, expires_at: minted.expires, fingerprint: print }, "the new device shows its key's fingerprint");
  assert.equal(asked.length, 1);
  assert.deepEqual({ ...asked[0], link: undefined }, { link: undefined, by: mac, home: OWNER, install: pc, kind: "windows", name: "Desk PC", fingerprint: print, expires: minted.expires }, "and so does the Allow");
  assert.equal(accounts.home(pc), null, "nothing is bound before the Allow");
  assert.equal(deps.devices.key(pc), null, "nor is its key registered");
  assert.deepEqual(tiers, [], "and nothing is admitted");

  assert.equal((await redeem(install(3), { code: minted.code })).status, 410, "another install can't take a claimed code");
  assert.equal((await redeem(install(2), { code: minted.code })).status, 202, "the claimer keeps waiting");
  assert.equal(asked.length, 1, "and the minting device is asked once");
  assert.deepEqual(links.asks(mac).map((ask) => ask.install), [pc], "a device that comes online is asked again");

  assert.equal(links.decide(asked[0].link, pc, asked[0].fingerprint, true), null, "only the minting device decides");
  const decided = links.decide(asked[0].link, mac, asked[0].fingerprint, true);
  assert.deepEqual(decided, { install: pc, home: OWNER, kind: "windows", name: "Desk PC" });
  assert.ok(deps.devices.key(pc), "the claimed key is registered on the Allow");
  assert.equal(accounts.home(pc), OWNER);
  assert.equal(accounts.pinned(pc), "windows", "pinned to the kind it said");
  assert.equal(links.decide(asked[0].link, mac, asked[0].fingerprint, false), null, "decided once");
  assert.deepEqual(links.asks(mac), []);

  const admitted = await redeem(install(2), { code: minted.code });
  assert.equal(admitted.status, 200);
  assert.deepEqual(admitted.body, { account: { id: OWNER }, device_key: "registered" });
  assert.deepEqual(tiers.map((line) => line.split(" ")[0]), [pc], "admitted once allowed");
  assert.equal((await redeem(install(4), { code: minted.code })).status, 410, "a used code is used up");
});

for (const required of [false, true]) {
  test(`a device-link poll that overlaps Allow admits the proved key (required=${required})`, async () => {
    const { accounts, deps, links, asked, redeem } = brain();
    deps.deviceKeysRequired = required;
    const mac = await sha256(install(1));
    const pc = await sha256(install(2));
    accounts.bind(mac, OWNER);
    const minted = await links.mint(mac);
    assert.ok(!("error" in minted));
    assert.equal((await redeem(install(2), { code: minted.code })).status, 202);

    const [ask] = asked;
    const check = deps.devices.check.bind(deps.devices);
    deps.devices.check = async (...args) => {
      const result = await check(...args);
      assert.ok("unregistered" in result && result.unregistered);
      assert.equal(links.decide(ask.link, mac, ask.fingerprint, true)?.install, pc);
      return result;
    };
    assert.deepEqual(await redeem(install(2), { code: minted.code }), {
      status: 200, body: { account: { id: OWNER }, device_key: "registered" },
    });
  });
}

test("a link has a single immutable claimant, and only the displayed fingerprint can allow it", { timeout: 5_000 }, async () => {
  const { accounts, deps, links } = brain();
  const mac = await sha256(install(1));
  const first = await sha256(install(2));
  const second = await sha256(install(3));
  accounts.bind(mac, OWNER);
  const minted = await links.mint(mac);
  assert.ok(!("error" in minted));
  const keys = ["fixture-first-key", "fixture-second-key"];
  const savedDigest = crypto.subtle.digest;
  let arrived = 0;
  let proceed!: () => void;
  const both = new Promise<void>((resolve) => { proceed = resolve; });
  const results = await (async () => {
    crypto.subtle.digest = async function (algorithm, bytes) {
      if (keys.includes(new TextDecoder().decode(bytes))) {
        if (++arrived === 2) proceed();
        await both;
      }
      return savedDigest.call(this, algorithm, bytes);
    };
    try {
      return await Promise.all([links.claim(first, minted.code, undefined, keys[0]), links.claim(second, minted.code, undefined, keys[1])]);
    } finally {
      crypto.subtle.digest = savedDigest;
    }
  })();
  const winner = results.findIndex((result) => result && "waiting" in result);
  assert.ok(winner >= 0);
  assert.deepEqual(results[1 - winner], { status: 410, error: "used_up" });
  const [ask] = links.asks(mac);
  const installs = [first, second];
  assert.equal(ask.install, installs[winner]);
  assert.equal(ask.fingerprint, fingerprint(await sha256(keys[winner])));
  const wrong = fingerprint(await sha256(keys[1 - winner]));
  assert.equal(links.decide(ask.link, mac, wrong, true), null);
  assert.equal(accounts.home(ask.install), null);
  assert.equal(deps.devices.key(ask.install), null);
  assert.deepEqual(await links.claim(ask.install, minted.code, undefined, keys[1 - winner]), { status: 401, error: "device_proof_invalid" });
  assert.equal(links.decide(ask.link, mac, ask.fingerprint, true)?.install, ask.install);
  assert.equal(accounts.home(ask.install), OWNER);
  assert.equal(deps.devices.key(ask.install), keys[winner]);
  assert.equal(accounts.home(installs[1 - winner]), null);
});

test("an Allow cannot bind an install whose registered key changed while its claim was pending", async () => {
  const { accounts, deps, links } = brain();
  const mac = await sha256(install(1));
  const pc = await sha256(install(2));
  accounts.bind(mac, OWNER);
  const minted = await links.mint(mac);
  assert.ok(!("error" in minted));
  const claim = await links.claim(pc, minted.code, undefined, "shown-key");
  assert.ok(claim && "waiting" in claim && claim.ask);
  assert.ok(deps.devices.register(pc, "other-key"));
  assert.equal(links.decide(claim.ask.link, mac, claim.ask.fingerprint, true), null);
  assert.equal(accounts.home(pc), null);
  assert.equal(deps.devices.key(pc), "other-key");
});

test("an install that signed out after claiming a code is never linked: an Allow registers no key, binds nothing and reports nothing", async () => {
  const { accounts, deps, links, sql } = brain();
  const mac = await sha256(install(1));
  const pc = await sha256(install(2));
  accounts.bind(mac, OWNER);
  const minted = await links.mint(mac);
  assert.ok(!("error" in minted));
  const claim = await links.claim(pc, minted.code, undefined, "pc-key");
  assert.ok(claim && "waiting" in claim && claim.ask);
  sql.exec("INSERT INTO sign_outs (install, home, at, left_home, finished_at) VALUES (?, ?, ?, 1, ?)", pc, "acct_0123456789abcdef0123", Date.now(), Date.now());
  assert.equal(links.decide(claim.ask.link, mac, claim.ask.fingerprint, true), null, "no success to report or endorse");
  assert.equal(deps.devices.key(pc), null, "no key registered");
  assert.equal(accounts.home(pc), null, "nothing bound");
  assert.deepEqual(links.asks(mac), [], "the join is closed");
  assert.deepEqual(await links.claim(pc, minted.code, undefined, "pc-key"), { status: 410, error: "used_up" });
});

test("a peer whose link was allowed before the minting device signed out still finishes signing in", async () => {
  const { accounts, deps, links, sql, asked, redeem } = brain();
  const mac = await sha256(install(1));
  const pc = await sha256(install(2));
  accounts.bind(mac, OWNER);
  const minted = await links.mint(mac);
  assert.ok(!("error" in minted));
  assert.equal((await redeem(install(2), { code: minted.code })).status, 202);
  assert.equal(links.decide(asked[0].link, mac, asked[0].fingerprint, true)?.install, pc);
  sql.exec("INSERT INTO sign_outs (install, home, at) VALUES (?, ?, ?)", mac, OWNER, Date.now());
  const admitted = await redeem(install(2), { code: minted.code });
  assert.deepEqual([admitted.status, admitted.body.device_key], [200, "registered"]);
  assert.equal(deps.accounts.home(pc), OWNER);
});

test("a minting device that signed out can't mint, and its pending join can't be claimed or allowed", async () => {
  const { accounts, deps, links, sql } = brain();
  const mac = await sha256(install(1));
  const pc = await sha256(install(2));
  accounts.bind(mac, OWNER);
  const minted = await links.mint(mac);
  assert.ok(!("error" in minted));
  const claim = await links.claim(pc, minted.code, undefined, "pc-key");
  assert.ok(claim && "waiting" in claim && claim.ask);
  sql.exec("INSERT INTO sign_outs (install, home, at) VALUES (?, ?, ?)", mac, OWNER, Date.now());
  assert.deepEqual(await links.mint(mac), { error: "no_account" });
  assert.deepEqual(await links.claim(pc, minted.code, undefined, "pc-key"), { status: 410, error: "used_up" });
  assert.equal(links.decide(claim.ask.link, mac, claim.ask.fingerprint, true), null);
  assert.equal(deps.devices.key(pc), null);
  assert.equal(accounts.home(pc), null);
});

test("device link: a Deny binds nothing, an expired code is used up, a new code replaces the unused one, and minting is limited per hour", async () => {
  const { accounts, deps, links, asked, redeem } = brain();
  const mac = await sha256(install(1));
  accounts.bind(mac, OWNER);
  const first = await links.mint(mac);
  const second = await links.mint(mac);
  assert.ok(!("error" in first) && !("error" in second));
  assert.equal((await redeem(install(2), { code: first.code })).status, 410, "the newer code replaced it");
  assert.equal((await redeem(install(2), { code: second.code })).status, 202);
  assert.deepEqual(links.decide(asked[0].link, mac, asked[0].fingerprint, false)?.install, await sha256(install(2)));
  assert.equal(accounts.home(await sha256(install(2))), null, "denied: not bound");
  assert.equal(deps.devices.key(await sha256(install(2))), null, "and no device key left behind");
  assert.equal((await redeem(install(2), { code: second.code })).status, 410);

  const late = await links.mint(mac);
  assert.ok(!("error" in late));
  assert.equal(await links.claim(await sha256(install(5)), late.code, undefined, "k", late.expires + 1).then((claimed) => claimed && "error" in claimed && claimed.error), "used_up");
  for (let n = 3; n < LINKS_PER_HOUR; n++) assert.ok(!("error" in await links.mint(mac)));
  assert.deepEqual(await links.mint(mac), { error: "rate_limited" });
});

test("device link: past the global wrong-code limit, a link code isn't even tried", async () => {
  const { accounts, links, sql, redeem } = brain();
  const mac = await sha256(install(1));
  accounts.bind(mac, OWNER);
  const minted = await links.mint(mac);
  assert.ok(!("error" in minted));
  sql.exec("INSERT INTO redeem_tries (install, hour, count) VALUES ('*', ?, 100)", Math.floor(Date.now() / 3_600_000));
  assert.equal((await redeem(install(2), { code: minted.code })).status, 429);
  assert.deepEqual(links.asks(mac), [], "the code wasn't claimed");
});

test("device link: a wrong code counts toward the invite path's limit on wrong codes", async () => {
  const { accounts, links, redeem } = brain();
  const mac = await sha256(install(1));
  accounts.bind(mac, OWNER);
  const minted = await links.mint(mac);
  assert.ok(!("error" in minted));
  const wrong = [...minted.code].map((char) => LINK_ALPHABET[(LINK_ALPHABET.indexOf(char) + 1) % LINK_ALPHABET.length]).join("");
  for (let n = 0; n < 10; n++) assert.equal((await redeem(install(2), { code: wrong })).status, 400, "a wrong code is an invalid code");
  assert.equal((await redeem(install(2), { code: minted.code })).status, 429, "and past the limit even the right one waits an hour");
  assert.equal(accounts.home(await sha256(install(2))), null);
});

test("device link: an install in another home can't claim a code or be allowed in after claiming one, and a code from a device that left the home does nothing", async () => {
  const { accounts, links, asked, redeem } = brain();
  const mac = await sha256(install(1));
  accounts.bind(mac, OWNER);
  const other = "acct_0123456789abcdef0123";
  accounts.bind(await sha256(install(3)), other);
  const first = await links.mint(mac);
  assert.ok(!("error" in first));
  assert.equal((await redeem(install(3), { code: first.code })).status, 409, "bound to another home");

  const late = await sha256(install(4));
  assert.equal((await redeem(install(4), { code: first.code })).status, 202);
  accounts.bind(late, other);
  assert.equal(links.decide(asked[0].link, mac, asked[0].fingerprint, true), null, "it signed in to another home before the Allow");
  assert.equal(accounts.home(late), other, "and stays there");
  assert.deepEqual(links.asks(mac), [], "nothing is left to ask");

  const second = await links.mint(mac);
  assert.ok(!("error" in second));
  assert.equal((await redeem(install(5), { code: second.code })).status, 202);
  accounts.unbind(mac);
  assert.equal(links.decide(asked[1].link, mac, asked[1].fingerprint, true), null, "a device that left can't allow a join");
  assert.equal(accounts.home(await sha256(install(5))), null);
  accounts.bind(mac, OWNER);
  const third = await links.mint(mac);
  assert.ok(!("error" in third));
  accounts.unbind(mac);
  assert.equal((await redeem(install(6), { code: third.code })).status, 410, "nor its code be claimed");
});

test("a link's page shows its code and opens Remy, and anything that isn't a code is not found", async () => {
  const page = await worker.fetch(new Request("https://brain.test/link/k7q2xp"), {} as never);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, />K7Q2XP</);
  assert.match(html, /href="remy:\/\/link\?code=K7Q2XP"/);
  assert.equal((await worker.fetch(new Request("https://brain.test/link/%3Cscript%3E"), {} as never)).status, 404);
});

/** A Directory on an in-memory database, as the Worker runs it. */
function directory(env: Record<string, unknown> = {}) {
  const sql = memorySql();
  const asked: unknown[] = [];
  const dir = new Directory({ storage: { sql }, waitUntil: () => {} } as never, { HOME: { idFromName: (name: string) => name, get: () => ({ joinAsk: async (ask: unknown) => { asked.push(ask); } }) }, ...env } as never);
  const inner = dir as unknown as { accounts: Accounts; approvals: ApprovalKeys; links: Links };
  return { dir, ...inner, asked };
}

async function approvalKey() {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]) as CryptoKeyPair;
  const key = b64url(await crypto.subtle.exportKey("spki", pair.publicKey));
  const sign = async (message: string) => b64url(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pair.privateKey, new TextEncoder().encode(message)));
  return { key, keySha: await sha256(key), sign };
}

/** A home of one device whose approval key is trusted, and a new install that claimed its link code holding a pending key. */
async function joining(env: Record<string, unknown>) {
  const d = directory(env);
  const home = "acct_0123456789abcdef0123";
  const mac = await sha256(install(1));
  const pc = await sha256(install(2));
  d.accounts.bind(mac, OWNER);
  const macKey = await approvalKey();
  const n0 = d.approvals.nonce(mac, "register")!.nonce;
  await d.approvals.hold(mac, OWNER, n0, { alg: "es256", key: macKey.key, signature: await macKey.sign(registerMessage(n0, mac, "es256", macKey.key)) }, null);
  assert.ok(d.approvals.trust(mac, macKey.keySha, "passkey"));
  const minted = await d.links.mint(mac);
  assert.ok(!("error" in minted));
  const claimed = await d.links.claim(pc, minted.code, { kind: "windows", name: "Desk PC" }, "pc-device-key");
  assert.ok(claimed && "ask" in claimed && claimed.ask);
  const pcKey = await approvalKey();
  const n1 = "redeem-nonce";
  assert.ok(await d.approvals.hold(pc, OWNER, n1, { alg: "es256", key: pcKey.key, signature: await pcKey.sign(registerMessage(n1, pc, "es256", pcKey.key)) }, null));
  return { ...d, mac, pc, macKey, pcKey, link: claimed.ask.link };
}

test("D-1: the minting device's Allow endorses the new install's pending approval key with its own trusted key; a bad endorsement still links but leaves the key pending", async () => {
  const { dir, approvals, mac, pc, macKey, pcKey, link } = await joining({});
  const [offer] = dir.linkAsks(mac) as (JoinAsk & { approval?: { nonce: string; key_sha256: string } })[];
  assert.equal(offer.approval?.key_sha256, pcKey.keySha, "the ask names the key to endorse");
  const signature = await macKey.sign(endorseMessage(offer.approval!.nonce, mac, pc, pcKey.keySha));
  const decided = await dir.linkDecide(link, mac, offer.fingerprint, true, { nonce: offer.approval!.nonce, signature });
  assert.equal(decided?.endorsed, true);
  assert.equal(approvals.trusted(pc, OWNER)?.by, mac);

  const bad = await joining({});
  const [ask] = bad.dir.linkAsks(bad.mac) as (JoinAsk & { approval?: { nonce: string } })[];
  const forged = await bad.pcKey.sign(endorseMessage(ask.approval!.nonce, bad.mac, bad.pc, bad.pcKey.keySha));
  assert.equal((await bad.dir.linkDecide(bad.link, bad.mac, ask.fingerprint, true, { nonce: ask.approval!.nonce, signature: forged }))?.endorsed, false);
  assert.equal(bad.accounts.home(bad.pc), OWNER, "the device is linked");
  assert.equal(bad.approvals.trusted(bad.pc, OWNER), null, "its key isn't trusted on first use");
  assert.ok(bad.approvals.pending(bad.pc));
});

test("D-1: a minting device with no trusted approval key is offered nothing to endorse with, and an Allow registers the claimed device key", async () => {
  const d = await joining({});
  d.approvals.forget([d.mac]);
  const [offer] = d.dir.linkAsks(d.mac) as (JoinAsk & { approval?: unknown })[];
  assert.equal(offer.approval, undefined);
  assert.equal(offer.fingerprint, fingerprint(await sha256("pc-device-key")));
  const decided = await d.dir.linkDecide(d.link, d.mac, offer.fingerprint, true);
  assert.equal(decided?.endorsed, false);
  assert.equal(d.approvals.trusted(d.pc, OWNER), null, "its approval key stays pending");
  assert.equal((d.dir as unknown as { devices: DeviceKeys }).devices.key(d.pc), "pc-device-key");
});

test("device.remove at the Directory takes out only a device in the sender's own home", async () => {
  const revoked: string[] = [];
  const { dir, accounts } = directory({ KEYS_ADMIN: { revoke: async ({ tokenHash }: { tokenHash: string }) => { revoked.push(tokenHash); return { ok: true }; } } });
  const mine = await sha256(install(1));
  const theirs = await sha256(install(2));
  accounts.bind(mine, OWNER);
  accounts.bind(theirs, "acct_0123456789abcdef0123");
  assert.equal(await dir.deviceRemove(OWNER, theirs), "not_found");
  assert.equal(accounts.home(theirs), "acct_0123456789abcdef0123", "another home's device stays");
  assert.deepEqual(revoked, [], "and isn't revoked");
  assert.equal(await dir.deviceRemove(OWNER, mine), "removed");
  assert.equal(accounts.home(mine), null);
  assert.deepEqual(revoked, [mine]);
});

type Socket = { sent: any[]; closed: number[]; serializeAttachment(value: unknown): void; deserializeAttachment(): any; send(message: string): void; close(code: number): void };

function socket(attachment: Record<string, unknown>): Socket {
  let state = structuredClone(attachment);
  const sent: any[] = [];
  const closed: number[] = [];
  return {
    sent, closed,
    serializeAttachment: (value) => { state = structuredClone(value) as Record<string, unknown>; },
    deserializeAttachment: () => structuredClone(state),
    send: (message) => { sent.push(JSON.parse(message)); },
    close: (code) => { closed.push(code); },
  };
}

const MAC = "a".repeat(64);
const PC = "b".repeat(64);

/** A home whose Directory knows two installs, a Mac and a PC, and the device-link calls it got. */
function home(env: Record<string, unknown> = {}, House: typeof Home = Home) {
  const stored = new Map<string, unknown>();
  const sockets: Socket[] = [];
  const work: Promise<unknown>[] = [];
  const calls: unknown[][] = [];
  const asks: Record<string, unknown[]> = {};
  const installs = [{ install: MAC, at: 1, kind: "mac" }, { install: PC, at: 2, kind: "windows" }];
  const directory = {
    spendCheck: async () => undefined, spendCharge: async () => {}, home: async () => "owner", kindOf: async (_install: string, said: string) => said, milestone: async () => {},
    homeInstalls: async () => installs,
    linkAsks: async (by: string) => asks[by] ?? [],
    linkMint: async (by: string) => { calls.push(["mint", by]); return { code: "K7Q2XP", expires: 1_000 }; },
    linkDecide: async (link: string, by: string, fingerprint: string, allowed: boolean, endorse?: unknown) => {
      calls.push(["decide", link, by, fingerprint, allowed, endorse]);
      return link === "j1" && by === MAC && fingerprint === "ABCD-EFGH-JKLM-NPQR" ? { install: "c".repeat(64), home: "owner", kind: "ios", name: "Sam's iPhone", endorsed: false } : null;
    },
    deviceRemove: async (_home: string, install: string) => {
      calls.push(["remove", install]);
      const at = installs.findIndex((row) => row.install === install);
      if (at < 0) return "not_found";
      installs.splice(at, 1);
      return "removed";
    },
  };
  const ctx = {
    storage: {
      sql: memorySql(),
      get: async (key: string) => structuredClone(stored.get(key)),
      put: async (key: string | Record<string, unknown>, value?: unknown) => {
        for (const [k, v] of typeof key === "string" ? [[key, value]] : Object.entries(key)) stored.set(k as string, structuredClone(v));
      },
      delete: async (keys: string | string[]) => { for (const key of [keys].flat()) stored.delete(key); },
      transactionSync: <T>(change: () => T) => change(),
      setAlarm: async () => {},
      getAlarm: async () => null,
    },
    getWebSockets: () => sockets.filter((ws) => !ws.closed.length),
    waitUntil: (promise: Promise<unknown>) => { work.push(promise); },
  };
  const KEYS = { fetch: async () => new Response(null, { status: 200 }) };
  const instance = new House(ctx as never, {
    KEYS, KEYS_URL: "https://keys.test", KEYS_TOKEN: "t", MODEL: "gpt-test", BRAIN_URL: "https://brain.test", DIRECTORY: { idFromName: () => "directory", get: () => directory }, ...env,
  } as never);
  const settled = async () => {
    for (let i = 0; i < 10; i++) {
      await Promise.allSettled(work);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  };
  const tell = async (ws: Socket, message: Record<string, unknown>) => {
    await instance.webSocketMessage(ws as never, JSON.stringify(message));
    await settled();
  };
  const connect = async (node: string, device: Record<string, unknown>, extra: Record<string, unknown> = {}) => {
    const ws = socket({ home: "owner", node, conn: crypto.randomUUID(), at: Date.now(), checked: Date.now(), keyed: true, ...extra });
    sockets.push(ws);
    await tell(ws, { type: "hello", tools: [], time_zone: "UTC", device });
    await settled();
    return ws;
  };
  return { instance, tell, settled, connect, calls, asks, stored, sockets };
}

const last = (ws: Socket, type: string) => ws.sent.filter((message) => message.type === type).at(-1);

test("devices: every device hears the home's list on each connect and disconnect, marked with which one it is", async () => {
  const { instance, connect, settled } = home();
  const mac = await connect(MAC, { kind: "mac", name: "Karanvir's MacBook Pro" });
  assert.deepEqual(last(mac, "devices").devices, [
    { id: MAC, kind: "mac", name: "Karanvir's MacBook Pro", linked_at: 1, online: true, this: true },
    { id: PC, kind: "windows", name: "PC", linked_at: 2, online: false },
  ]);
  const pc = await connect(PC, { kind: "windows", name: "Desk PC" });
  assert.deepEqual(last(mac, "devices").devices[1], { id: PC, kind: "windows", name: "Desk PC", linked_at: 2, online: true });
  assert.equal(last(pc, "devices").devices[1].this, true);
  pc.closed.push(1000);
  await instance.webSocketClose(pc as never);
  await settled();
  const gone = last(mac, "devices").devices[1];
  assert.equal(gone.online, false);
  assert.ok(gone.seen_at > 0, "and when it was last online");
  await connect(PC, { kind: "windows", name: "Desk PC", computer: "DESK-1" });
  assert.equal(last(mac, "devices").devices[1].computer, "DESK-1", "a PC that is known already can start to say its computer's name");
});

test("devices.link mints a code with its page and app link; the minting device alone is asked to allow a join, again when it reconnects, and its Allow tells the home", async () => {
  const { instance, tell, connect, calls, asks, settled } = home();
  const mac = await connect(MAC, { kind: "mac", name: "Mac" });
  const pc = await connect(PC, { kind: "windows", name: "PC" });
  await tell(mac, { type: "devices.link", id: "l1" });
  assert.deepEqual(last(mac, "devices.link"), { type: "devices.link", id: "l1", code: "K7Q2XP", url: "https://brain.test/link/K7Q2XP", app_url: "remy://link?code=K7Q2XP", expires_at: 1_000 });
  assert.deepEqual(calls[0], ["mint", MAC]);

  const ask: JoinAsk = { link: "j1", by: MAC, home: "owner", install: "c".repeat(64), kind: "ios", name: "Sam's iPhone", fingerprint: "ABCD-EFGH-JKLM-NPQR", expires: 2_000 };
  await instance.joinAsk(ask);
  const join = { type: "devices.join", join: "j1", device: { id: "c".repeat(64), name: "Sam's iPhone", kind: "ios", fingerprint: "ABCD-EFGH-JKLM-NPQR" }, expires_at: 2_000 };
  assert.deepEqual(last(mac, "devices.join"), join);
  assert.equal(last(pc, "devices.join"), undefined, "only the device that showed the code");
  asks[MAC] = [ask];
  const again = await connect(MAC, { kind: "mac", name: "Mac" });
  assert.deepEqual(last(again, "devices.join"), join, "asked again on connect");

  await tell(mac, { type: "devices.join.answer", id: "missing", join: "j1", allow: true });
  assert.deepEqual(last(mac, "error"), { type: "error", id: "missing", error: "invalid" });
  assert.equal(calls.filter(([type]) => type === "decide").length, 0);
  await tell(mac, { type: "devices.join.answer", id: "a1", join: "j1", fingerprint: ask.fingerprint, allow: true });
  assert.deepEqual(calls.find(([type]) => type === "decide"), ["decide", "j1", MAC, ask.fingerprint, true, undefined]);
  await settled();
  assert.deepEqual(last(mac, "devices.join.cleared"), { type: "devices.join.cleared", id: "a1", join: "j1", outcome: "allowed" });
  assert.deepEqual(last(again, "devices.join.cleared"), { type: "devices.join.cleared", join: "j1", outcome: "allowed" }, "its other windows clear the ask");
  assert.ok(pc.sent.some((message) => message.type === "activity" && /added to your home/.test(JSON.stringify(message))), "the home hears a device was added");
  assert.ok(last(pc, "devices"), "and gets the new list");
  await tell(pc, { type: "devices.join.answer", id: "a2", join: "j1", fingerprint: ask.fingerprint, allow: true });
  assert.deepEqual(last(pc, "devices.join.cleared"), { type: "devices.join.cleared", id: "a2", join: "j1", outcome: "expired" }, "nothing to decide for another device");
});

test("a stale device socket cannot block a new hello or acknowledgement of an accepted join", async () => {
  const { instance, tell, connect, settled } = home();
  const mac = await connect(MAC, { kind: "mac", name: "Mac" });
  const stale = await connect(MAC, { kind: "mac", name: "Mac" });
  stale.send = () => { throw new Error("closed"); };
  const pc = await connect(PC, { kind: "windows", name: "PC" });
  assert.ok(last(pc, "ready"), "the new device gets ready even if an activity recipient closed");
  assert.deepEqual(stale.closed, [1011]);

  const staleAgain = await connect(MAC, { kind: "mac", name: "Mac" });
  const ask: JoinAsk = { link: "j1", by: MAC, home: "owner", install: "c".repeat(64), kind: "ios", name: "Sam's iPhone", fingerprint: "ABCD-EFGH-JKLM-NPQR", expires: 2_000 };
  await instance.joinAsk(ask);
  staleAgain.send = () => { throw new Error("closed"); };
  await tell(mac, { type: "devices.join.answer", id: "a1", join: ask.link, fingerprint: ask.fingerprint, allow: true });
  await settled();
  assert.deepEqual(last(mac, "devices.join.cleared"), { type: "devices.join.cleared", id: "a1", join: "j1", outcome: "allowed" });
  assert.ok(pc.sent.some((message) => message.type === "activity" && /added to your home/.test(JSON.stringify(message))));
});

test("device.remove takes another device out and closes it, and its push registration goes; a device can't remove itself", async () => {
  const { tell, connect, calls, stored } = home();
  stored.set(`push:${PC}`, { token: "t", env: "sandbox" });
  const mac = await connect(MAC, { kind: "mac", name: "Mac" });
  const pc = await connect(PC, { kind: "windows", name: "PC" });
  await tell(mac, { type: "device.remove", id: "r0", device: MAC });
  assert.deepEqual(last(mac, "error"), { type: "error", id: "r0", error: "this_device" });
  await tell(mac, { type: "device.remove", id: "r1", device: PC });
  assert.deepEqual(calls.at(-1), ["remove", PC]);
  assert.deepEqual(pc.closed, [4003]);
  assert.equal(stored.has(`push:${PC}`), false, "a removed iPhone gets no more pushes");
  assert.deepEqual(last(mac, "devices"), { type: "devices", id: "r1", devices: [{ id: MAC, kind: "mac", name: "Mac", linked_at: 1, online: true, this: true }] });
  await tell(mac, { type: "device.remove", id: "r2", device: PC });
  assert.deepEqual(last(mac, "error"), { type: "error", id: "r2", error: "not_found" });
});

test("work on a computer ends when that leaves his home, and what it had written stays", async () => {
  for (const way of ["removed", "signed out"]) {
    const { instance, tell, connect } = home({ CORE: "on" }, (await import("./unbilled-home.ts")).UnbilledHome);
    const mac = await connect(MAC, { kind: "mac", name: "Mac" });
    const pc = await connect(PC, { kind: "windows", name: "PC" });
    for (const ws of [mac, pc]) await tell(ws, { type: "hello", tools: [], time_zone: "UTC", device: { kind: ws === mac ? "mac" : "windows", name: "PC" }, capabilities: ["core.v1", "runner.v1"] });
    await tell(pc, { type: "runner.hello", name: "PC", engines: ["codex"], parallel: 1, folders: [], runs: [] });
    const { runner } = last(pc, "runner.ready") as { runner: string };
    await tell(mac, { type: "core.change", id: "go", key: "press-0001", command: { op: "thread.create", text: "Fix it", runner } });
    const { run } = (last(pc, "runner.command") as { command: { run: string } }).command;
    await tell(pc, { type: "runner.report", run, seq: 1, reports: [{ type: "state", state: "running" }] });
    await tell(pc, { type: "runner.live", run, from: 0, text: "It is in the login" });
    if (way === "removed") await tell(mac, { type: "device.remove", id: "r1", device: PC });
    else await instance.installSignedOut(PC);
    const { store } = (instance as any).core();
    const { state, thread } = store.need("run", run);
    assert.equal(state, "failed", way);
    assert.equal(store.get("runner", runner), undefined, way);
    assert.deepEqual(store.events(thread, { limit: 9 }).events.flatMap(({ body }: any) => (body.type === "message" ? [body.text] : [])), ["Fix it", "It is in the login"], way);
  }
});

test("a signed-out install is retired at the home's door: an upgrade the Worker already let through is refused", async () => {
  const { instance, connect } = home();
  const token = install(1);
  const node = await sha256(token);
  const ws = await connect(node, { kind: "mac", name: "Mac" });
  await instance.installSignedOut(node);
  assert.deepEqual(ws.closed, [4003]);
  const late = await instance.fetch(new Request("https://home/", { headers: { upgrade: "websocket", "x-remy-billing": token } }));
  assert.equal(late.status, 403);
});

test("minting a code, answering a join and removing a device need a keyed socket, with DEVICE_KEYS unset too; the list stays open", async () => {
  const { tell, connect, calls } = home();
  const mac = await connect(MAC, { kind: "mac", name: "Mac" }, { keyed: undefined });
  for (const message of [{ type: "devices.link", id: "k1" }, { type: "devices.join.answer", id: "k2", join: "j1", allow: true }, { type: "device.remove", id: "k3", device: PC }]) await tell(mac, message);
  assert.deepEqual(mac.sent.filter((message) => message.type === "error").map((message) => [message.id, message.error]), [["k1", "device_key_required"], ["k2", "device_key_required"], ["k3", "device_key_required"]]);
  assert.deepEqual(calls, []);
  await tell(mac, { type: "devices.list", id: "k4" });
  assert.equal(last(mac, "devices").id, "k4");
  assert.ok(!last(mac, "features").types.includes("devices.link"), "an unkeyed socket isn't offered linking");
  const keyed = await connect(MAC, { kind: "mac", name: "Mac" });
  assert.ok(last(keyed, "features").types.includes("devices.link"), "a keyed one is");
  await tell(keyed, { type: "devices.link", id: "k5" });
  assert.equal(last(keyed, "devices.link").code, "K7Q2XP");
});

test("the disabled account state routes return legacy 404 before Worker Directory dispatch", async () => {
  let resolves = 0;
  let calls = 0;
  const env = { DIRECTORY: {
    idFromName: () => { resolves++; return "directory"; },
    get: () => ({ fetch: () => { calls++; return new Response("fixture"); } }),
  } };
  for (const [path, method] of [["state", "GET"], ["state/challenge", "POST"]]) {
    const request = new Request("https://brain/v1/account/" + path, { method });
    const legacy = await worker.fetch(request, env as never);
    assert.equal(legacy.status, 404);
    assert.equal(await legacy.text(), "Not found\n");
  }
  assert.equal(resolves, 0);
  assert.equal(calls, 0);
  const enabled = await worker.fetch(new Request("https://brain/v1/account/state"), { ...env, ACCOUNT_STATE: "on" } as never);
  assert.equal(await enabled.text(), "fixture");
  assert.equal(calls, 1);
});

test("an overlapping Directory prune cannot postpone an invite demotion repair", async (t) => {
  const now = Date.parse("2026-11-30T04:00:00Z");
  t.mock.method(Date, "now", () => now);
  const sql = memorySql();
  const journaled = Promise.withResolvers<void>();
  const exec = sql.exec;
  sql.exec = (query, ...bindings) => {
    const rows = exec(query, ...bindings);
    if (query.startsWith("INSERT INTO invite_demotions")) journaled.resolve();
    return rows;
  };
  const pruning = Promise.withResolvers<void>();
  const releasePrune = Promise.withResolvers<void>();
  let holdPrune = false;
  let deadline: number | null = null;
  const storage = {
    sql,
    getAlarm: async () => deadline,
    setAlarm: async (at: number) => {
      if (holdPrune && at === now + 86_400_000) {
        pruning.resolve();
        await releasePrune.promise;
      }
      deadline = at;
    },
  };
  let demotionDeadline: number | null | undefined;
  let restored = false;
  let unavailable = true;
  const live = { ok: true, installID: "fake", tier: null, plan: null, revoked: false, trialEndsAt: null };
  const KEYS_ADMIN = {
    getInstall: async () => {
      if (unavailable) throw new Error("temporary outage");
      return live;
    },
    setTier: async (_: unknown, tier: string) => {
      if (tier === "none") {
        demotionDeadline = deadline;
        return { ok: false };
      }
      restored = true;
      return live;
    },
  };
  const dir = new Directory({ storage } as never, { KEYS_ADMIN } as never);
  const accounts = new Accounts(sql);
  const { account } = await accounts.invite({});
  const holder = await sha256(install(1));
  accounts.join(holder, account.id, "mac");
  await dir.requestRecorded(account.id, { id: "request", at: now, app: "remy", outcome: "ok", steps: 0, ms: 10, cents: 0 });
  deadline = null;
  holdPrune = true;
  const busy = dir.alarm();
  await pruning.promise;
  const response = dir.admin(new Request("https://brain/admin/accounts/" + account.id + "/code", { method: "POST" }), "binding");
  try {
    await journaled.promise;
    assert.equal(demotionDeadline, undefined, "no gateway write before the repair wake");
  } finally {
    holdPrune = false;
    releasePrune.resolve();
  }
  await busy;
  assert.equal((await response).status, 502);
  assert.equal(demotionDeadline, now + 60_000);
  assert.equal(deadline, now + 60_000);
  assert.equal(sql.exec("SELECT install FROM invite_demotions").toArray()[0]?.install, holder);
  deadline = now - 1;
  await dir.requestRecorded(account.id, { id: "request-2", at: now, app: "remy", outcome: "ok", steps: 0, ms: 10, cents: 0 });
  assert.equal(deadline, now - 1, "daily pruning cannot replace a due repair wake");
  unavailable = false;
  deadline = null;
  await dir.alarm();
  assert.equal(restored, true);
  assert.equal(sql.exec("SELECT install FROM invite_demotions").toArray().length, 0);
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { Accounts, normalizeCode } from "../src/accounts.ts";
import { ApprovalKeys } from "../src/approval-keys.ts";
import { DeviceKeys } from "../src/device-keys.ts";
import { admin, api, type ApiDeps, CRASH_BYTES, repairInviteDemotions } from "../src/api.ts";
import { type InstallAdmin, type InstallRef, type InstallState, type InstallTier, INVITE_REQUIRED, OWNER, route, sha256 } from "../src/homes.ts";
import { Inbox, redact } from "../src/inbox.ts";
import { isPlan, type Plan } from "../src/plans.ts";
import { rpcStub } from "./rpc.ts";
import { memorySql } from "./sqlite.ts";

const install = (n: number) => `jv1_${String(n).repeat(43).slice(0, 43)}`;
/** Stands for the dashboard over the BrainAdmin binding, which needs no token. */
const ADMIN = "binding";
/** admin.mjs's CLI_TOKEN on the public URL. */
const CLI = "cli-secret";

/**
 * jarvis-keys' InstallAdmin, keyed by the token's hash: each install's tier and whether it's revoked, a member's
 * account and trial's end, the top-ups each account was given, and every call made.
 */
function keysAdmin() {
  const installs = new Map<string, { tier: InstallTier | null; revoked: boolean }>();
  const plans = new Map<string, Plan>();
  const members = new Map<string, { account?: string; trialEndsAt?: number }>();
  const topups = new Map<string, Set<string>>();
  const calls: string[] = [];
  let down = false;
  const hash = async (install: InstallRef) => (typeof install === "string" ? sha256(install) : install.tokenHash);
  const state = (key: string): InstallState => {
    const found = installs.get(key) ?? { tier: null, revoked: false };
    const { account, trialEndsAt } = members.get(key) ?? {};
    return { ok: true, installID: key.slice(0, 8), ...found, plan: plans.get(key) ?? null, trialEndsAt: trialEndsAt ?? null, ...(account ? { account } : {}) };
  };
  const admin: InstallAdmin = rpcStub<InstallAdmin>({
    async setTier(install, tier, plan, options) {
      if (down) throw new Error("unreachable");
      const key = await hash(install);
      calls.push(`setTier ${key.slice(0, 8)} ${tier}${plan === undefined ? "" : ` ${plan}`}`);
      if (plan !== undefined && (tier !== "member" || !isPlan(plan))) return { ok: false, error: "unknown_plan" };
      installs.set(key, { tier, revoked: installs.get(key)?.revoked ?? false });
      if (plan) plans.set(key, plan);
      else plans.delete(key);
      if (tier === "member" && options) members.set(key, options);
      else members.delete(key);
      return state(key);
    },
    async addTopup(install, purchaseId, month) {
      if (down) throw new Error("unreachable");
      const key = await hash(install);
      calls.push(`addTopup ${key.slice(0, 8)} ${purchaseId} ${month}`);
      const account = members.get(key)?.account ?? key;
      const given = topups.get(account) ?? new Set<string>();
      topups.set(account, given.add(purchaseId));
      return { ...(state(key) as InstallState & { ok: true }), topups: given.size, liveSecondsLimit: null };
    },
    async revoke(install) {
      if (down) throw new Error("unreachable");
      const key = await hash(install);
      calls.push(`revoke ${key.slice(0, 8)}`);
      installs.set(key, { tier: installs.get(key)?.tier ?? null, revoked: true });
      return state(key);
    },
    async getInstall(install) {
      if (down) throw new Error("unreachable");
      return state(await hash(install));
    },
  });
  return { admin, installs, plans, members, topups, calls, outage: (on: boolean) => { down = on; } };
}

function brain(statuses: Record<string, number> = {}) {
  const sql = memorySql();
  const signedOut: string[] = [];
  const wiped: string[] = [];
  const keys = keysAdmin();
  const deps: ApiDeps = {
    checkInstall: async (token) => statuses[token] ?? 200,
    accounts: new Accounts(sql),
    devices: new DeviceKeys(sql),
    approvals: new ApprovalKeys(sql),
    inbox: new Inbox(sql),
    cliToken: CLI,
    ownerGrant: true,
    signOut: async (home) => { signedOut.push(home); },
    wipe: async (home) => { wiped.push(home); },
    admission: keys.admin,
  };
  /** A call from a Mac with its install token, from admin.mjs with any other token, or from the dashboard with ADMIN. */
  const call = async (method: string, path: string, token: string, body?: unknown, type = "application/json") => {
    const request = new Request(`https://brain${path}`, {
      method,
      headers: { ...(token === ADMIN ? {} : { authorization: `Bearer ${token}` }), ...(body === undefined ? {} : { "content-type": type }) },
      ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
    });
    const reply = path.startsWith("/admin/") ? await admin(request, deps, token === ADMIN ? "binding" : "cli") : await api(request, deps);
    assert.ok(reply, `${method} ${path} is a route`);
    return { status: reply.status, body: await reply.json().catch(() => null) as Record<string, any> | null };
  };
  const invite = async (body: Record<string, unknown> = {}) => (await call("POST", "/admin/invites", ADMIN, body)).body as { code: string; account: { id: string; name?: string } };
  const routing = { checkInstall: deps.checkInstall, directory: { home: async (key: string) => deps.accounts.home(key), proof: async (key: string) => deps.devices.check(key, "node", {}, false) } };
  const connect = (token: string) => route(new Request("https://brain/v1/node", { headers: { authorization: `Bearer ${token}` } }), routing);
  const tier = async (token: string) => keys.installs.get(await sha256(token)) ?? { tier: null, revoked: false };
  /** A new code for an account, from the owner's reissue. */
  const reissue = async (id: string) => (await call("POST", `/admin/accounts/${id}/code`, ADMIN)).body?.code as string;
  /** Signs installs in to the owner's home, as feedback and crash reports need. */
  const signIn = async (...ns: number[]) => { for (const n of ns) deps.accounts.bind(await sha256(install(n)), OWNER); };
  return { sql, deps, call, invite, connect, signedOut, wiped, keys, tier, signIn, reissue };
}

/** A brain whose accounts keep plans the way the Directory's Spend.plans does, and jarvis-keys' plan for a token. */
function planned() {
  const b = brain();
  const stored = new Map<string, Plan>();
  b.deps.setPlan = (id, plan) => {
    if (!b.deps.accounts.list().some((account) => account.id === id)) return false;
    if (plan) stored.set(id, plan);
    else stored.delete(id);
    return true;
  };
  b.deps.planOf = (id) => stored.get(id) ?? null;
  const planAt = async (token: string) => b.keys.plans.get(await sha256(token)) ?? null;
  const short = async (token: string) => (await sha256(token)).slice(0, 8);
  return { ...b, stored, planAt, short };
}

test("KAR-262: signing in passes the account's plan to jarvis-keys, and an account on no plan passes none", async () => {
  const { call, invite, keys, planAt, short } = planned();
  const sam = await invite();
  assert.deepEqual((await call("POST", `/admin/accounts/${sam.account.id}/plan`, ADMIN, { plan: "max" })).body, { id: sam.account.id, plan: "max", installs: 0, failed: 0 });
  assert.equal((await call("POST", "/v1/account/redeem", install(1), { code: sam.code })).status, 200);
  const kim = await invite();
  assert.equal((await call("POST", "/v1/account/redeem", install(2), { code: kim.code })).status, 200);
  assert.deepEqual(keys.calls, [`setTier ${await short(install(1))} member max`, `setTier ${await short(install(2))} member`]);
  assert.deepEqual([await planAt(install(1)), await planAt(install(2))], ["max", null]);
});

test("KAR-262: setting a plan stores it and puts every Mac on the account on it at jarvis-keys; no plan is passed as none", async () => {
  const { call, invite, keys, deps, tier, planAt, short, stored } = planned();
  const sam = await invite();
  await call("POST", "/v1/account/redeem", install(1), { code: sam.code });
  deps.accounts.bind(await sha256(install(2)), sam.account.id);
  const other = await invite();
  await call("POST", "/v1/account/redeem", install(3), { code: other.code });
  keys.calls.length = 0;
  assert.deepEqual(await call("POST", `/admin/accounts/${sam.account.id}/plan`, ADMIN, { plan: "pro" }), { status: 200, body: { id: sam.account.id, plan: "pro", installs: 2, failed: 0 } });
  assert.equal(stored.get(sam.account.id), "pro");
  assert.deepEqual(keys.calls.sort(), [`setTier ${await short(install(1))} member pro`, `setTier ${await short(install(2))} member pro`].sort());
  assert.deepEqual([await planAt(install(1)), await planAt(install(2)), await planAt(install(3))], ["pro", "pro", null]);
  assert.deepEqual((await tier(install(2))).tier, "member");
  keys.calls.length = 0;
  assert.deepEqual((await call("POST", `/admin/accounts/${sam.account.id}/plan`, ADMIN, { plan: null })).body, { id: sam.account.id, plan: null, installs: 2, failed: 0 });
  assert.deepEqual(keys.calls.sort(), [`setTier ${await short(install(1))} member`, `setTier ${await short(install(2))} member`].sort());
  assert.deepEqual([await planAt(install(1)), await planAt(install(2))], [null, null]);
  assert.equal(stored.has(sam.account.id), false);
});

test("KAR-262: a Mac jarvis-keys couldn't move to the new plan is reported as failed, and the brain keeps the plan", async () => {
  const { call, invite, keys, deps, planAt, stored } = planned();
  const sam = await invite();
  await call("POST", "/v1/account/redeem", install(1), { code: sam.code });
  deps.accounts.bind(await sha256(install(2)), sam.account.id);
  const broken = await sha256(install(2));
  const real = keys.admin.setTier;
  keys.admin.setTier = async (ref, wanted, plan) => {
    if (typeof ref !== "string" && ref.tokenHash === broken) throw new Error("rpc dropped");
    return real(ref, wanted, plan);
  };
  const errors = console.error;
  console.error = () => {};
  try {
    assert.deepEqual(await call("POST", `/admin/accounts/${sam.account.id}/plan`, ADMIN, { plan: "max" }), { status: 200, body: { id: sam.account.id, plan: "max", installs: 1, failed: 1 } });
  } finally {
    console.error = errors;
  }
  assert.equal(stored.get(sam.account.id), "max");
  assert.deepEqual([await planAt(install(1)), await planAt(install(2))], ["max", null]);
  deps.admission = undefined;
  assert.deepEqual((await call("POST", `/admin/accounts/${sam.account.id}/plan`, ADMIN, { plan: "standard" })).body, { id: sam.account.id, plan: "standard", installs: 2, failed: 0 });
  assert.equal(stored.get(sam.account.id), "standard");
});

test("KAR-262: the backfill counts a member on the wrong plan as needing a fix, reports it on a dry run, and fixes it", async () => {
  const { call, invite, keys, deps, planAt, stored, short } = planned();
  deps.accounts.bind(await sha256(install(1)), OWNER);
  const sam = await invite();
  await call("POST", "/v1/account/redeem", install(2), { code: sam.code });
  const kim = await invite();
  await call("POST", "/v1/account/redeem", install(3), { code: kim.code });
  stored.set(sam.account.id, "pro");
  await keys.admin.setTier({ tokenHash: await sha256(install(1)) }, "developer");
  keys.calls.length = 0;
  const dry = (await call("POST", "/admin/admit?dry=1", ADMIN)).body;
  assert.deepEqual([dry?.total, dry?.ok], [3, 2]);
  const wrong = dry?.installs.find((row: { ok: boolean }) => !row.ok);
  assert.deepEqual([wrong.want, wrong.wantPlan, wrong.tier, wrong.plan], ["member", "pro", "member", null]);
  assert.equal(dry?.installs.find((row: { want: string }) => row.want === "developer").wantPlan, undefined);
  assert.deepEqual(keys.calls, []);
  const done = (await call("POST", "/admin/admit", ADMIN)).body;
  assert.deepEqual([done?.total, done?.ok], [3, 3]);
  assert.ok(keys.calls.includes(`setTier ${await short(install(1))} developer`));
  assert.ok(keys.calls.includes(`setTier ${await short(install(2))} member pro`));
  assert.ok(keys.calls.includes(`setTier ${await short(install(3))} member`));
  assert.deepEqual([await planAt(install(2)), await planAt(install(3))], ["pro", null]);
});

test("KAR-262: when a Mac signs in to an account while the owner's grant runs, its member tier is put back with the account's plan", async () => {
  const { call, invite, keys, deps, planAt, stored, short } = planned();
  const sam = await invite();
  stored.set(sam.account.id, "max");
  const hash = await sha256(install(1));
  const real = keys.admin.setTier;
  keys.admin.setTier = async (ref, wanted, plan) => {
    const state = await real(ref, wanted, plan);
    if (wanted === "developer") deps.accounts.bind(hash, sam.account.id);
    return state;
  };
  const errors = console.error;
  console.error = () => {};
  try {
    assert.deepEqual(await call("POST", `/admin/installs/${hash}/owner`, ADMIN), { status: 409, body: { error: "already_bound" } });
  } finally {
    console.error = errors;
  }
  assert.deepEqual(keys.calls, [`setTier ${await short(install(1))} developer`, `setTier ${await short(install(1))} member max`]);
  assert.equal(await planAt(install(1)), "max");
});

test("KAR-296: every member call passes the account to jarvis-keys, with a trial's end, and the backfill fixes a member missing its account", async () => {
  const { call, invite, keys, deps, stored } = planned();
  const ends = Date.parse("2026-12-08T00:00:00Z");
  deps.trialEndsOf = (id) => (stored.get(id) === "trial" ? ends : null);
  const owner = await sha256(install(1));
  deps.accounts.bind(owner, OWNER);
  await keys.admin.setTier({ tokenHash: owner }, "developer");
  const sam = await invite();
  await call("POST", "/v1/account/redeem", install(2), { code: sam.code });
  const member = await sha256(install(2));
  assert.deepEqual(keys.members.get(member), { account: sam.account.id });
  assert.deepEqual((await call("POST", `/admin/accounts/${sam.account.id}/plan`, ADMIN, { plan: "trial" })).body, { id: sam.account.id, plan: "trial", installs: 1, failed: 0 });
  assert.deepEqual(keys.members.get(member), { account: sam.account.id, trialEndsAt: ends });
  assert.equal(keys.members.has(owner), false, "a developer carries no account");
  keys.members.delete(member);
  const dry = (await call("POST", "/admin/admit?dry=1", ADMIN)).body;
  assert.deepEqual([dry?.total, dry?.ok], [2, 1]);
  assert.equal((await call("POST", "/admin/admit", ADMIN)).body?.ok, 2);
  assert.deepEqual(keys.members.get(member), { account: sam.account.id, trialEndsAt: ends });
});

test("KAR-296: an Add more this month is binding-only, applies once per id, and reaches jarvis-keys on one install, past a failure but not past wrong_month", async () => {
  const { call, invite, keys, deps, stored } = planned();
  const given = new Map<string, Set<string>>();
  deps.topup = (account, id) => {
    if (!deps.accounts.list().some((row) => row.id === account)) return "not_found";
    if (!stored.has(account)) return "no_plan";
    const ids = given.get(account) ?? new Set<string>();
    given.set(account, ids.add(id));
    return { month: "2026-12", usage: { topups: ids.size } };
  };
  const pushed: number[] = [];
  deps.usageChanged = () => void pushed.push(keys.calls.length);
  const sam = await invite();
  assert.deepEqual(await call("POST", `/admin/accounts/${sam.account.id}/topup`, ADMIN, { id: "early" }), { status: 409, body: { error: "no_installs" } });
  assert.equal(given.size, 0, "a top-up for an account with no Mac isn't recorded, so its Live minutes aren't lost");
  await call("POST", "/v1/account/redeem", install(1), { code: sam.code });
  deps.accounts.bind(await sha256(install(2)), sam.account.id);
  await keys.admin.setTier({ tokenHash: await sha256(install(2)) }, "member", undefined, { account: sam.account.id });
  const path = `/admin/accounts/${sam.account.id}/topup`;
  assert.deepEqual(await call("POST", path, CLI, { id: "buy-1" }), { status: 403, body: { error: "binding_only" } });
  assert.deepEqual(await call("POST", path, ADMIN, { id: "buy-1" }), { status: 409, body: { error: "no_plan" } });
  assert.deepEqual(await call("POST", "/admin/accounts/nope/topup", ADMIN, {}), { status: 404, body: { error: "not_found" } });
  assert.equal((await call("POST", path, ADMIN, { id: "not an id!" })).status, 400);
  stored.set(sam.account.id, "pro");
  keys.calls.length = 0;
  const added = { id: "buy-1", month: "2026-12", usage: { topups: 1 }, installs: 1, failed: 0 };
  assert.deepEqual(await call("POST", path, ADMIN, { id: "buy-1" }), { status: 200, body: added });
  assert.deepEqual(await call("POST", path, ADMIN, { id: "buy-1" }), { status: 200, body: added }, "the same id never applies twice");
  assert.equal(keys.calls.length, 2, "one install each time");
  assert.deepEqual(pushed, [1, 2], "the Home hears usage only after jarvis-keys has the top-up");
  assert.equal(keys.topups.get(sam.account.id)?.size, 1);

  const real = keys.admin.addTopup!;
  let replies: ("throw" | "wrong_month")[] = ["throw"];
  keys.admin.addTopup = async (ref, id, month) => {
    const reply = replies.shift();
    if (reply === "throw") throw new Error("rpc dropped");
    return reply ? { ok: false, error: reply } : real(ref, id, month);
  };
  const errors = console.error;
  const logged: string[] = [];
  console.error = (line: string) => { logged.push(line); };
  try {
    keys.calls.length = 0;
    assert.deepEqual((await call("POST", path, ADMIN, { id: "buy-2" })).body, { id: "buy-2", month: "2026-12", usage: { topups: 2 }, installs: 1, failed: 1 });
    assert.equal(keys.calls.length, 1, "the next install took it");
    replies = ["wrong_month"];
    assert.deepEqual((await call("POST", path, ADMIN, { id: "buy-3" })).body, { id: "buy-3", month: "2026-12", usage: { topups: 3 }, installs: 0, failed: 1 });
    assert.equal(keys.calls.length, 1, "no fallback past wrong_month");
    delete (keys.admin as Partial<InstallAdmin>).addTopup;
    keys.calls.length = 0;
    assert.deepEqual(await call("POST", path, ADMIN, {}).then((reply) => [reply.status, reply.body?.usage, reply.body?.installs, reply.body?.failed]), [200, { topups: 4 }, 0, 1], "a jarvis-keys without addTopup is a failure, not a crash");
    assert.deepEqual(JSON.parse(logged.at(-1)!), { event: "topup_sync_failed", errors: ["no_add_topup"] }, "and isn't tried on every install");
  } finally {
    console.error = errors;
  }
});

test("the admin command puts an account on a paid plan and back on the beta's caps, and refuses unknown plans and accounts", async () => {
  const { call, invite, deps } = brain();
  const plans = new Map<string, string | null>();
  deps.setPlan = (id, plan) => {
    if (!deps.accounts.list().some((account) => account.id === id)) return false;
    plans.set(id, plan);
    return true;
  };
  const { account } = await invite({ name: "Sam" });
  assert.deepEqual(await call("POST", `/admin/accounts/${account.id}/plan`, ADMIN, { plan: "pro" }), { status: 200, body: { id: account.id, plan: "pro", installs: 0, failed: 0 } });
  assert.equal(plans.get(account.id), "pro");
  assert.deepEqual(await call("POST", `/admin/accounts/${account.id}/plan`, ADMIN, { plan: null }), { status: 200, body: { id: account.id, plan: null, installs: 0, failed: 0 } });
  assert.equal(plans.get(account.id), null);
  assert.equal((await call("POST", `/admin/accounts/${account.id}/plan`, ADMIN, { plan: "gold" })).status, 400);
  assert.equal((await call("POST", `/admin/accounts/${account.id}/plan`, ADMIN, {})).status, 400);
  assert.equal((await call("POST", "/admin/accounts/acct_00000000000000000000/plan", ADMIN, { plan: "pro" })).status, 404);
  assert.equal((await call("POST", `/admin/accounts/${account.id}/plan`, "wrong", { plan: "pro" })).status, 401);
});

test("a tester redeems their invite code once and reaches their own home from then on", async () => {
  const { call, invite, connect } = brain();
  const { code, account } = await invite({ name: "Sam" });
  assert.match(code, /^REMY-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/);
  assert.deepEqual(await connect(install(1)), { refused: 403, reason: INVITE_REQUIRED });
  assert.deepEqual(await call("GET", "/v1/account", install(1)), { status: 404, body: { error: "no_account" } });
  const typed = code.toLowerCase().replace(/-/g, " ").replace(/0/g, "o");
  assert.deepEqual(await call("POST", "/v1/account/redeem", install(1), { code: typed }), { status: 200, body: { account: { id: account.id, name: "Sam" } } });
  assert.deepEqual(await call("GET", "/v1/account", install(1)), { status: 200, body: { account: { id: account.id, name: "Sam" }, device_key: "none" } });
  assert.deepEqual(await connect(install(1)), { home: account.id, install: install(1) });
  assert.deepEqual(await call("POST", "/v1/account/redeem", install(1), { code }), { status: 200, body: { account: { id: account.id, name: "Sam" } } });
});

test("KAR-243: a code signs in only the first Mac that redeems it; a reinstall needs a reissued code, and two people never share a home", async () => {
  const { call, invite, connect, reissue } = brain();
  const sam = await invite();
  const kim = await invite();
  assert.notEqual(sam.account.id, kim.account.id);
  assert.equal((await call("POST", "/v1/account/redeem", install(1), { code: sam.code })).status, 200);
  assert.deepEqual(await call("POST", "/v1/account/redeem", install(2), { code: sam.code }), { status: 410, body: { error: "used_up" } });
  assert.equal((await call("POST", "/v1/account/redeem", install(1), { code: sam.code })).status, 200);
  const again = await reissue(sam.account.id);
  assert.deepEqual(await call("POST", "/v1/account/redeem", install(2), { code: sam.code }), { status: 400, body: { error: "invalid" } });
  assert.equal((await call("POST", "/v1/account/redeem", install(2), { code: again })).status, 200);
  assert.deepEqual(await call("POST", "/v1/account/redeem", install(3), { code: again }), { status: 410, body: { error: "used_up" } });
  assert.deepEqual(await call("POST", "/v1/account/redeem", install(2), { code: kim.code }), { status: 409, body: { error: "already_bound" } });
  assert.deepEqual(await connect(install(2)), { home: sam.account.id, install: install(2) });
  assert.deepEqual(await connect(install(1)), { refused: 403, reason: INVITE_REQUIRED });
  assert.deepEqual(await connect(install(3)), { refused: 403, reason: INVITE_REQUIRED });
  assert.equal((await call("POST", "/admin/accounts/acct_nope/code", ADMIN)).status, 404);
});

test("KAR-243: a reissued code can't pull a Mac out of another home, and a revoked account gets no new code", async () => {
  const { call, invite, connect, reissue, deps } = brain();
  const sam = await invite();
  const kim = await invite();
  await call("POST", "/v1/account/redeem", install(1), { code: sam.code });
  await call("POST", "/v1/account/redeem", install(2), { code: kim.code });
  deps.accounts.bind(await sha256(install(3)), OWNER);
  const again = await reissue(sam.account.id);
  for (const mac of [2, 3]) assert.deepEqual(await call("POST", "/v1/account/redeem", install(mac), { code: again }), { status: 409, body: { error: "already_bound" } });
  assert.deepEqual(await connect(install(2)), { home: kim.account.id, install: install(2) });
  assert.deepEqual(await connect(install(1)), { refused: 403, reason: INVITE_REQUIRED });
  assert.equal((await call("POST", "/v1/account/redeem", install(4), { code: again })).status, 200);
  await call("POST", `/admin/accounts/${kim.account.id}/revoke`, ADMIN);
  assert.equal((await call("POST", `/admin/accounts/${kim.account.id}/code`, ADMIN)).status, 404);
  assert.deepEqual(await call("POST", "/v1/account/redeem", install(5), { code: kim.code }), { status: 410, body: { error: "used_up" } });
});

test("an account is on one Mac at a time: signing in on one signs the other out, and only the current code's Mac gets back in", async () => {
  const { call, invite, connect, reissue } = brain();
  const { code, account } = await invite();
  await call("POST", "/v1/account/redeem", install(1), { code });
  const second = await reissue(account.id);
  await call("POST", "/v1/account/redeem", install(2), { code: second });
  assert.deepEqual(await connect(install(1)), { refused: 403, reason: INVITE_REQUIRED });
  assert.deepEqual(await call("GET", "/v1/account", install(1)), { status: 404, body: { error: "no_account" } });
  assert.deepEqual(await connect(install(2)), { home: account.id, install: install(2) });
  for (let n = 0; n < 3; n++) {
    assert.equal((await call("POST", "/v1/account/redeem", install(1), { code })).status, 400);
    assert.equal((await call("POST", "/v1/account/redeem", install(2), { code: second })).status, 200);
  }
  assert.deepEqual(await connect(install(1)), { refused: 403, reason: INVITE_REQUIRED });
  assert.deepEqual(await connect(install(2)), { home: account.id, install: install(2) });
  assert.deepEqual((await call("GET", "/admin/accounts", ADMIN)).body?.accounts.map((row: { used: number; uses: number; signedIn: boolean }) => [row.used, row.uses, row.signedIn]), [[1, 1, true]]);
});

test("the owner's install answers as the owner and can't be moved to another account", async () => {
  const { deps, call, invite } = brain();
  deps.accounts.bind(await sha256(install(1)), OWNER);
  assert.deepEqual(await call("GET", "/v1/account", install(1)), { status: 200, body: { account: { id: OWNER }, device_key: "none" } });
  const { code } = await invite();
  assert.deepEqual(await call("POST", "/v1/account/redeem", install(1), { code }), { status: 409, body: { error: "already_bound" } });
  assert.deepEqual(await call("GET", "/v1/account", install(1)), { status: 200, body: { account: { id: OWNER }, device_key: "none" } });
});

test("wrong codes are refused, and an install that keeps guessing is held off for the hour", async () => {
  const { call, invite } = brain();
  const { code } = await invite();
  assert.deepEqual(await call("POST", "/v1/account/redeem", install(1), { code: "REMY-0000-000" }), { status: 400, body: { error: "invalid" } });
  for (let n = 0; n < 9; n++) assert.equal((await call("POST", "/v1/account/redeem", install(1), { code: "REMY-ZZZZ-ZZZZ" })).status, 400);
  assert.deepEqual(await call("POST", "/v1/account/redeem", install(1), { code }), { status: 429, body: { error: "rate_limited" } });
  assert.equal((await call("POST", "/v1/account/redeem", install(2), { code })).status, 200);
});

test("JARA-147-05/21: installs are free, so past 100 wrong codes an hour across every install a guess gets 429, while a code that works still signs in", async () => {
  const accounts = new Accounts(memorySql());
  const { code } = await accounts.invite({});
  const owner = await accounts.ownerCode();
  const hour = 60 * 60 * 1000;
  const now = Date.now();
  for (let n = 0; n < 10; n++) {
    for (let guess = 0; guess < 10; guess++) assert.deepEqual(await accounts.redeem(`guesser-${n}`, "REMY-ZZZZ-ZZZZ", now), { status: 400, error: "invalid" });
  }
  assert.deepEqual(await accounts.redeem("guesser-new", "REMY-ZZZZ-ZZZY", now + 1), { status: 429, error: "rate_limited" });
  assert.equal("account" in await accounts.redeem("tester", code, now + 1), true);
  assert.deepEqual(await accounts.redeem("guesser-new", code, now + 1), { status: 410, error: "used_up" });
  assert.deepEqual(await accounts.redeem("mine", owner.code, now + 1), { account: { id: OWNER } });
  assert.deepEqual(await accounts.redeem("guesser-0", code, now + 1), { status: 429, error: "rate_limited" });
  assert.deepEqual(await accounts.redeem("guesser-new", "REMY-ZZZZ-ZZZY", now + hour), { status: 400, error: "invalid" });
});

test("JARA-147-21: a wrong code past the global limit still counts against its install, so the lockout never lifts the per-install limit", async () => {
  const accounts = new Accounts(memorySql());
  const now = Date.now();
  for (let n = 0; n < 10; n++) {
    for (let guess = 0; guess < 10; guess++) await accounts.redeem(`flooder-${n}`, "REMY-ZZZZ-ZZZZ", now);
  }
  for (let guess = 0; guess < 10; guess++) assert.deepEqual(await accounts.redeem("guesser", "REMY-ZZZZ-ZZZY", now), { status: 429, error: "rate_limited" });
  const { code } = await accounts.invite({});
  assert.deepEqual(await accounts.redeem("guesser", code, now), { status: 429, error: "rate_limited" });
  assert.equal("account" in await accounts.redeem("tester", code, now), true);
});

test("KAR-243: an account from before single-use codes keeps its Mac, and the installs it signed out can't use the old code", async () => {
  const sql = memorySql();
  const before = new Accounts(sql);
  sql.exec("ALTER TABLE accounts DROP COLUMN code_install");
  const plain = "ABCD2345";
  sql.exec("INSERT INTO accounts (id, name, code, uses, at) VALUES ('acct_old', NULL, ?, 5, 1)", await sha256(normalizeCode(plain)!));
  for (const mac of ["mac-a", "mac-b"]) sql.exec("INSERT INTO sign_ins (account, install) VALUES ('acct_old', ?)", mac);
  sql.exec("INSERT INTO homes (install, home, at) VALUES ('mac-b', 'acct_old', 1)");
  sql.exec("INSERT INTO accounts (id, name, code, uses, at) VALUES ('acct_gone', NULL, ?, 5, 2)", await sha256(normalizeCode("WXYZ6789")!));
  sql.exec("INSERT INTO sign_ins (account, install) VALUES ('acct_gone', 'mac-d')");
  assert.equal(before.home("mac-b"), "acct_old");
  const accounts = new Accounts(sql);
  new Accounts(sql);
  assert.deepEqual(await accounts.redeem("mac-b", plain), { account: { id: "acct_old" } });
  assert.deepEqual(await accounts.redeem("mac-a", plain), { status: 410, error: "used_up" });
  assert.deepEqual(await accounts.redeem("mac-c", plain), { status: 410, error: "used_up" });
  assert.equal(accounts.home("mac-b"), "acct_old");
  assert.deepEqual(await accounts.redeem("mac-d", "WXYZ6789"), { status: 410, error: "used_up" });
  assert.deepEqual(accounts.list().map((row) => [row.id, row.used, row.signedIn]), [["acct_gone", 1, false], ["acct_old", 1, true]]);
  const fresh = await accounts.invite({});
  assert.equal("account" in await accounts.redeem("mac-e", fresh.code), true);
});

test("JARA-147-22: a reissue signs out the Mac holding the account", async () => {
  const { call, invite, connect, tier, keys, signedOut } = brain();
  const { code, account } = await invite();
  await call("POST", "/v1/account/redeem", install(1), { code });
  keys.outage(true);
  assert.deepEqual(await call("POST", `/admin/accounts/${account.id}/code`, ADMIN), { status: 502, body: { error: "keys_unavailable" } });
  keys.outage(false);
  assert.deepEqual(await connect(install(1)), { home: account.id, install: install(1) });
  assert.equal((await call("POST", "/v1/account/redeem", install(1), { code })).status, 200);
  const issued = await call("POST", `/admin/accounts/${account.id}/code`, ADMIN);
  assert.deepEqual([issued.status, issued.body?.signedOut], [201, 1]);
  assert.deepEqual(await connect(install(1)), { refused: 403, reason: INVITE_REQUIRED });
  assert.deepEqual(await tier(install(1)), { tier: "none", revoked: false });
  assert.deepEqual(signedOut, [account.id]);
  assert.deepEqual((await call("POST", `/admin/accounts/${account.id}/code`, ADMIN)).body?.signedOut, 0);
});

test("JARA-147-22: a reissue for the owner's home or an install's own home is not found and leaves its Macs' tier and binding alone", async () => {
  const { deps, call, tier, signedOut } = brain();
  const owner = await sha256(install(1));
  assert.equal((await call("POST", "/v1/account/redeem", install(1), { code: (await deps.accounts.ownerCode()).code })).status, 200);
  const stray = await sha256(install(2));
  deps.accounts.bind(stray, `install:${stray}`);
  for (const id of [OWNER, `install:${stray}`]) {
    assert.deepEqual(await call("POST", `/admin/accounts/${encodeURIComponent(id)}/code`, ADMIN), { status: 404, body: { error: "not_found" } });
  }
  assert.deepEqual(await tier(install(1)), { tier: "developer", revoked: false });
  assert.equal(deps.accounts.home(owner), OWNER);
  assert.equal(deps.accounts.home(stray), `install:${stray}`);
  assert.deepEqual(signedOut, []);
});

test("revoking an account signs out its Macs and turns its code off", async () => {
  const { call, invite, connect, wiped } = brain();
  const { code, account } = await invite();
  await call("POST", "/v1/account/redeem", install(1), { code });
  assert.deepEqual(await call("POST", `/admin/accounts/${account.id}/revoke`, ADMIN), { status: 200, body: { id: account.id, revoked: true, installs: 1, failed: 0 } });
  assert.deepEqual(wiped, [account.id]);
  assert.deepEqual(await connect(install(1)), { refused: 403, reason: INVITE_REQUIRED });
  assert.deepEqual(await call("GET", "/v1/account", install(1)), { status: 404, body: { error: "no_account" } });
  assert.deepEqual(await call("POST", "/v1/account/redeem", install(1), { code }), { status: 410, body: { error: "used_up" } });
  assert.deepEqual((await call("GET", "/admin/accounts", ADMIN)).body?.accounts.map((row: { revoked: boolean; signedIn: boolean }) => [row.revoked, row.signedIn]), [[true, false]]);
});

test("revoking an account deletes the feedback it sent and keeps everyone else's", async () => {
  const { sql, call, invite, signIn } = brain();
  await signIn(2);
  const { code, account } = await invite();
  await call("POST", "/v1/account/redeem", install(1), { code });
  assert.equal((await call("POST", "/v1/feedback", install(1), { text: "from the tester" })).status, 201);
  assert.equal((await call("POST", "/v1/feedback", install(2), { text: "from the owner" })).status, 201);
  assert.deepEqual(sql.exec("SELECT home FROM feedback ORDER BY home").toArray().map((row) => row.home), [account.id, OWNER].sort());
  assert.equal((await call("POST", `/admin/accounts/${account.id}/revoke`, ADMIN)).status, 200);
  assert.deepEqual(sql.exec("SELECT text, home FROM feedback").toArray().map((row) => [row.text, row.home]), [["from the owner", OWNER]]);
});

test("a revoke whose wipe fails has already deleted the account's feedback (J1)", async () => {
  const { sql, deps, call, invite } = brain();
  const { code, account } = await invite();
  await call("POST", "/v1/account/redeem", install(1), { code });
  assert.equal((await call("POST", "/v1/feedback", install(1), { text: "from the tester" })).status, 201);
  deps.wipe = async () => { throw new Error("composio down"); };
  assert.equal((await call("POST", `/admin/accounts/${account.id}/revoke`, ADMIN)).status, 502);
  assert.deepEqual(sql.exec("SELECT home FROM feedback").toArray(), []);
});

test("codes are stored only as their hash", async () => {
  const { sql, invite } = brain();
  const { code } = await invite();
  const stored = JSON.stringify(sql.exec("SELECT * FROM accounts").toArray());
  assert.equal(stored.includes(normalizeCode(code)!), false);
  assert.ok(stored.includes(await sha256(normalizeCode(code)!)));
});

test("unknown installs and an unreachable jarvis-keys are refused before anything is read", async () => {
  const { call } = brain({ [install(1)]: 403, [install(2)]: 503 });
  assert.deepEqual(await call("GET", "/v1/account", install(1)), { status: 401, body: { error: "unknown_install" } });
  assert.deepEqual(await call("GET", "/v1/account", "not-a-token"), { status: 401, body: { error: "unknown_install" } });
  assert.deepEqual(await call("POST", "/v1/feedback", install(2), { text: "hi" }), { status: 503, body: { error: "unavailable" } });
});

test("feedback is stored with the home that sent it and nothing else that says who, and an email address, phone number or home folder in it is taken out", async () => {
  const { sql, call, signIn } = brain();
  await signIn(1);
  const phone = "+1 (415) 555-0134";
  const sent = await call("POST", "/v1/feedback", install(1), {
    text: `Mail to sam.lee+x@example.co.uk failed, call me on ${phone}. Log at /Users/samlee/Library/Logs. Build 2026-11-25 v1.2.3`,
    requests: ["req_1", "req-2"], app: { version: "1.0", build: "42" }, os: "macOS 26.1", sentAt: "2026-11-25T20:00:00Z",
  });
  assert.equal(sent.status, 201);
  const [row] = (await call("GET", "/admin/feedback", ADMIN)).body?.feedback;
  assert.deepEqual(row, {
    id: sent.body?.id, day: row.day,
    text: "Mail to [email] failed, call me on [phone]. Log at ~/Library/Logs. Build 2026-11-25 v1.2.3",
    requests: ["req_1", "req-2"], app: { version: "1.0", build: "42" }, os: "macOS 26.1", home: OWNER,
  });
  const [stored] = sql.exec("SELECT text FROM feedback").toArray();
  assert.doesNotMatch(String(stored.text), /555-0134/);
  const everything = JSON.stringify(["feedback", "crashes", "sent_today"].map((table) => sql.exec(`SELECT * FROM ${table}`).toArray()));
  for (const personal of [install(1), "samlee", "example.co.uk", phone]) assert.equal(everything.includes(personal), false, personal);
});

test("gaze diagnostics on feedback keep only known counts and flags, never text", async () => {
  const { sql, call, signIn } = brain();
  await signIn(1, 2);
  const sent = await call("POST", "/v1/feedback", install(1), {
    text: "Gaze picked the wrong button",
    gaze: {
      allowed: true, buttons: false, on: true, calibrated: "yes", camera: "allowed", sigma: [0.041, 0.057],
      counts: { frames: 1200, face_frames: 1100, picks: 3, unsure: -1, targets: 2.5, nexts: "4", screen_text: 9 },
      screen: "Inbox – sam@example.com", point: { x: 10, y: 20 },
    },
  });
  assert.equal(sent.status, 201);
  const [row] = (await call("GET", "/admin/feedback", ADMIN)).body?.feedback;
  assert.deepEqual(row.gaze, { allowed: true, buttons: false, on: true, camera: "allowed", sigma: [0.041, 0.057], counts: { frames: 1200, face_frames: 1100, picks: 3 } });
  assert.equal(JSON.stringify(sql.exec("SELECT * FROM feedback").toArray()).includes("Inbox"), false);

  for (const gaze of [undefined, "on", [1, 2], { camera: "webcam", sigma: [1], counts: [] }]) {
    const plain = await call("POST", "/v1/feedback", install(2), { text: "hi", gaze });
    assert.equal(plain.status, 201);
  }
  assert.equal((await call("GET", "/admin/feedback", ADMIN)).body?.feedback.filter((r: { gaze?: unknown }) => r.gaze).length, 1);
});

test("a feedback table from before gaze gains the column and keeps its rows", async () => {
  const sql = memorySql();
  sql.exec("CREATE TABLE feedback (id TEXT PRIMARY KEY, day TEXT NOT NULL, text TEXT NOT NULL, requests TEXT NOT NULL, app TEXT NOT NULL, os TEXT, at INTEGER NOT NULL)");
  sql.exec("INSERT INTO feedback (id, day, text, requests, app, os, at) VALUES ('old', '2026-11-25', 'hi', '[]', '{}', NULL, 1)");
  const inbox = new Inbox(sql);
  new Inbox(sql);
  assert.ok("id" in inbox.feedback(install(1), { text: "new", gaze: { on: false } }));
  assert.deepEqual(inbox.feedbackList().map((r) => [r.text, r.gaze]), [["new", { on: false }], ["hi", undefined]]);
});

test("feedback it can't use is refused, and each install sends at most 20 a day", async () => {
  const { call, signIn } = brain();
  await signIn(1, 2);
  assert.equal((await call("POST", "/v1/feedback", install(1), { text: " " })).status, 400);
  assert.equal((await call("POST", "/v1/feedback", install(1), { text: "x".repeat(4001) })).status, 400);
  assert.equal((await call("POST", "/v1/feedback", install(1), { text: "hi", requests: ["a b"] })).status, 400);
  assert.equal((await call("POST", "/v1/feedback", install(1), { text: "hi", requests: Array(11).fill("a") })).status, 400);
  assert.equal((await call("POST", "/v1/feedback", install(1), "hi", "text/plain")).status, 415);
  assert.equal((await call("POST", "/v1/feedback", install(1), { text: "x".repeat(17_000) })).status, 413);
  for (let n = 0; n < 20; n++) assert.equal((await call("POST", "/v1/feedback", install(1), { text: "hi" })).status, 201);
  assert.deepEqual(await call("POST", "/v1/feedback", install(1), { text: "hi" }), { status: 429, body: { error: "rate_limited" } });
  assert.equal((await call("POST", "/v1/feedback", install(2), { text: "hi" })).status, 201);
});

test("a crash report is kept without its install id or home folder names, and one the Mac shouldn't retry is refused", async () => {
  const { sql, call, signIn } = brain();
  await signIn(1);
  const envelope = {
    schema: 1, kind: "diagnostic", install: "5B1C9E2A-1111-4222-8333-944455556666",
    app: { bundle: "com.karanvirkang.jarvis", version: "1.0", build: "42" }, os: "macOS 26.1", arch: "arm64", sentAt: "2026-11-25T20:00:00Z",
    payload: { crashDiagnostics: [{ callStackTree: { binaryPath: "/Users/samlee/remy-local/Remy.app/Contents/MacOS/Remy" } }] },
  };
  const sent = await call("POST", "/v1/crash-reports", install(1), envelope);
  assert.equal(sent.status, 201);
  const [listed] = (await call("GET", "/admin/crashes", ADMIN)).body?.crashes;
  assert.equal(listed.id, sent.body?.id);
  const report = (await call("GET", `/admin/crashes/${sent.body?.id}`, ADMIN)).body;
  assert.equal(report?.payload.crashDiagnostics[0].callStackTree.binaryPath, "~/remy-local/Remy.app/Contents/MacOS/Remy");
  const everything = JSON.stringify(sql.exec("SELECT * FROM crashes").toArray());
  for (const personal of [envelope.install, install(1), "samlee"]) assert.equal(everything.includes(personal), false, personal);
  assert.equal((await call("POST", "/v1/crash-reports", install(1), { ...envelope, app: { ...envelope.app, bundle: "com.example.other" } })).status, 422);
  assert.equal((await call("POST", "/v1/crash-reports", install(1), { ...envelope, schema: 2 })).status, 422);
  assert.equal((await call("POST", "/v1/crash-reports", install(1), { ...envelope, payload: { blob: "x".repeat(CRASH_BYTES) } })).status, 413);
});

test("a streamed body with no length is cut off at the limit instead of read to the end", async () => {
  const { deps, signIn } = brain();
  await signIn(1);
  let pulled = 0;
  const endless = new ReadableStream<Uint8Array>({ pull: (controller) => { pulled += 1; controller.enqueue(new Uint8Array(64 * 1024).fill(32)); } });
  const reply = await api(new Request("https://brain/v1/feedback", {
    method: "POST", body: endless, duplex: "half", headers: { authorization: `Bearer ${install(1)}`, "content-type": "application/json" },
  } as RequestInit), deps);
  assert.equal(reply?.status, 413);
  assert.ok(pulled < 10, `read ${pulled} chunks`);
});

test("crash reports older than 30 days are gone even when no new report arrives", async () => {
  const { deps } = brain();
  const day = 24 * 60 * 60 * 1000;
  const envelope = { schema: 1, kind: "diagnostic", app: { bundle: "com.karanvirkang.jarvis" }, payload: {} };
  const old = deps.inbox.crash(install(1), envelope, Date.now() - 31 * day) as { id: string };
  assert.deepEqual(deps.inbox.crashList(), []);
  assert.equal(deps.inbox.crashReport(old.id), null);
});

test("KAR-269: on the public URL admin.mjs's token only reads and runs the backfill; inviting, revoking, wiping and the owner's home need the binding", async () => {
  const { deps, call, invite, wiped } = brain();
  deps.usage = () => ({ homes: [] });
  const { account } = await invite();
  assert.equal((await call("GET", "/admin/feedback", "wrong")).status, 401);
  assert.equal((await call("GET", "/admin/feedback", install(1))).status, 401);
  for (const path of ["/admin/accounts", "/admin/usage", "/admin/installs", "/admin/installs?home=owner"]) {
    assert.equal((await call("GET", path, CLI)).status, 200, path);
  }
  for (const path of ["/admin/feedback", "/admin/crashes", "/admin/crashes/nope"]) {
    assert.deepEqual(await call("GET", path, CLI), { status: 403, body: { error: "binding_only" } }, path);
  }
  assert.equal((await call("POST", "/admin/admit?dry=1", CLI)).status, 200);
  const mine = await sha256(install(1));
  for (const path of ["/admin/invites", `/admin/accounts/${account.id}/code`, `/admin/accounts/${account.id}/revoke`, `/admin/installs/${mine}/revoke`, `/admin/installs/${mine}/owner`, "/admin/owner-code"]) {
    assert.deepEqual(await call("POST", path, CLI, {}), { status: 403, body: { error: "binding_only" } }, path);
  }
  assert.deepEqual(await call("GET", "/admin/requests", CLI), { status: 403, body: { error: "binding_only" } });
  assert.equal(deps.accounts.home(mine), null);
  assert.deepEqual(wiped, []);
  assert.equal((await call("GET", "/admin/accounts", CLI)).body?.accounts.length, 1);
  assert.equal((await call("POST", "/admin/invites", ADMIN, { name: 42 })).status, 400);
  assert.equal((await call("POST", "/admin/accounts/acct_nope/revoke", ADMIN)).status, 404);
  deps.cliToken = undefined;
  assert.equal((await call("GET", "/admin/accounts", CLI)).status, 404);
  assert.equal((await call("GET", "/admin/feedback", ADMIN)).status, 200);
  assert.equal(await api(new Request("https://brain/admin/feedback", { headers: { authorization: `Bearer ${CLI}` } }), deps), null);
});

test("redaction keeps dates, versions and short numbers", () => {
  assert.equal(redact("On 2026-11-25 at 10:30, v26.1.0 (25B78) took 1234 ms"), "On 2026-11-25 at 10:30, v26.1.0 (25B78) took 1234 ms");
  assert.equal(redact("text 415.555.0134 or 07700 900123"), "text [phone] or [phone]");
  assert.equal(redact("Call 4155550134 2125550199"), "Call [phone] [phone]");
  assert.equal(redact("Call 4155550134 (2026-11-25)").includes("4155550134"), false);
  assert.equal(redact("order 12345678901234567890"), "order 12345678901234567890");
});

test("KAR-236: redeeming an invite admits the install as a member at jarvis-keys, and the install it signs out loses the grant", async () => {
  const { call, invite, tier, keys, reissue } = brain();
  const { code, account } = await invite();
  assert.equal((await call("POST", "/v1/account/redeem", install(1), { code })).status, 200);
  assert.deepEqual(await tier(install(1)), { tier: "member", revoked: false });
  assert.equal((await call("POST", "/v1/account/redeem", install(2), { code: await reissue(account.id) })).status, 200);
  assert.deepEqual(await tier(install(2)), { tier: "member", revoked: false });
  assert.deepEqual(await tier(install(1)), { tier: "none", revoked: false });
  const third = await reissue(account.id);
  keys.outage(true);
  assert.deepEqual(await call("POST", "/v1/account/redeem", install(3), { code: third }), { status: 503, body: { error: "unavailable" } });
  keys.outage(false);
  assert.deepEqual((await call("POST", "/v1/account/redeem", install(3), { code: third })).body, { account: { id: account.id } });
  assert.deepEqual(await tier(install(3)), { tier: "member", revoked: false });
});

test("KAR-236: revoking an account revokes every install that ever signed in to it at jarvis-keys and deletes the home's data, and can be run again", async () => {
  const { call, invite, tier, wiped, keys, reissue } = brain();
  const { code, account } = await invite();
  await call("POST", "/v1/account/redeem", install(1), { code });
  await call("POST", "/v1/account/redeem", install(2), { code: await reissue(account.id) });
  keys.outage(true);
  assert.deepEqual((await call("POST", `/admin/accounts/${account.id}/revoke`, ADMIN)).body, { id: account.id, revoked: true, installs: 0, failed: 2 });
  keys.outage(false);
  assert.deepEqual((await call("POST", `/admin/accounts/${account.id}/revoke`, ADMIN)).body, { id: account.id, revoked: true, installs: 2, failed: 0 });
  assert.deepEqual([await tier(install(1)), await tier(install(2))].map((state) => state.revoked), [true, true]);
  assert.deepEqual(wiped, [account.id, account.id]);
});

test("JARA-139-06: an admin revoke unbinds an install from any home, the owner's included, revokes it at jarvis-keys and signs it out", async () => {
  const { deps, call, connect, signedOut, tier } = brain();
  const owner = await sha256(install(1));
  deps.accounts.bind(owner, OWNER);
  assert.deepEqual((await call("GET", "/admin/installs?home=owner", ADMIN)).body?.installs.map((row: { install: string; home: string }) => [row.install, row.home]), [[owner, OWNER]]);
  assert.deepEqual(await call("POST", `/admin/installs/${owner}/revoke`, ADMIN), { status: 200, body: { install: owner, home: OWNER, revoked: true } });
  assert.deepEqual(await connect(install(1)), { refused: 403, reason: INVITE_REQUIRED });
  assert.deepEqual(signedOut, [OWNER]);
  assert.equal((await tier(install(1))).revoked, true);
  assert.equal((await call("POST", `/admin/installs/${owner}/revoke`, ADMIN)).status, 404);
  assert.equal((await call("POST", "/admin/installs/not-a-hash/revoke", ADMIN)).status, 400);
});

test("JARA-139-06: an admin revoke that can't reach jarvis-keys leaves the install bound, so running it again revokes it there", async () => {
  const { deps, call, keys, signedOut, tier } = brain();
  const owner = await sha256(install(1));
  deps.accounts.bind(owner, OWNER);
  keys.outage(true);
  assert.deepEqual(await call("POST", `/admin/installs/${owner}/revoke`, ADMIN), { status: 502, body: { error: "keys_unavailable" } });
  assert.equal(deps.accounts.home(owner), OWNER);
  assert.deepEqual(signedOut, []);
  keys.outage(false);
  assert.deepEqual(await call("POST", `/admin/installs/${owner}/revoke`, ADMIN), { status: 200, body: { install: owner, home: OWNER, revoked: true } });
  assert.equal((await tier(install(1))).revoked, true);
  assert.equal(deps.accounts.home(owner), null);
});

test("KAR-242: an owner code signs one install in to the owner's home as a developer, once, and only for 15 minutes", async () => {
  const { deps, call, connect, invite, tier } = brain();
  const { status, body } = await call("POST", "/admin/owner-code", ADMIN);
  assert.equal(status, 201);
  assert.match(body?.code, /^REMY-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/);
  assert.deepEqual(await call("POST", "/v1/account/redeem", install(1), { code: body?.code }), { status: 200, body: { account: { id: OWNER } } });
  assert.deepEqual(await connect(install(1)), { home: OWNER, install: install(1) });
  assert.deepEqual(await tier(install(1)), { tier: "developer", revoked: false });
  assert.equal((await call("POST", "/v1/account/redeem", install(1), { code: body?.code })).status, 200);
  assert.deepEqual(await call("POST", "/v1/account/redeem", install(2), { code: body?.code }), { status: 410, body: { error: "used_up" } });
  const stale = await deps.accounts.ownerCode(Date.now() - 16 * 60 * 1000);
  assert.deepEqual(await call("POST", "/v1/account/redeem", install(3), { code: stale.code }), { status: 410, body: { error: "used_up" } });
  const fresh = await deps.accounts.ownerCode();
  const { code } = await invite();
  await call("POST", "/v1/account/redeem", install(4), { code });
  assert.deepEqual(await call("POST", "/v1/account/redeem", install(4), { code: fresh.code }), { status: 409, body: { error: "already_bound" } });
  const stored = JSON.stringify(deps.accounts.installs());
  assert.equal(stored.includes(install(1)), false);
});

test("the owner puts a new Mac of his in his home by its install's hash, with no code to type, and nothing else can be put there that way", async () => {
  const { deps, call, connect, invite, tier, keys } = brain();
  const mine = await sha256(install(1));
  assert.deepEqual(await connect(install(1)), { refused: 403, reason: INVITE_REQUIRED });
  assert.deepEqual(await call("POST", `/admin/installs/${mine}/owner`, ADMIN), { status: 200, body: { install: mine, home: OWNER, tier: "developer" } });
  assert.deepEqual(await connect(install(1)), { home: OWNER, install: install(1) });
  assert.deepEqual(await tier(install(1)), { tier: "developer", revoked: false });
  assert.equal((await call("POST", "/v1/feedback", install(1), { text: "hi" })).status, 201);
  assert.equal((await call("POST", `/admin/installs/${mine}/owner`, ADMIN)).status, 200);
  assert.equal((await call("POST", `/admin/installs/${mine}/owner`, install(1))).status, 401);
  assert.equal((await call("POST", `/admin/installs/${mine.slice(0, 12)}/owner`, ADMIN)).status, 400);
  const { code } = await invite();
  await call("POST", "/v1/account/redeem", install(2), { code });
  assert.deepEqual(await call("POST", `/admin/installs/${await sha256(install(2))}/owner`, ADMIN), { status: 409, body: { error: "already_bound" } });
  const anonymous = await sha256(install(3));
  deps.accounts.bind(anonymous, `install:${anonymous}`);
  keys.outage(true);
  assert.deepEqual(await call("POST", `/admin/installs/${anonymous}/owner`, ADMIN), { status: 502, body: { error: "keys_unavailable" } });
  assert.equal(deps.accounts.home(anonymous), `install:${anonymous}`);
  keys.outage(false);
  assert.equal((await call("POST", `/admin/installs/${anonymous}/owner`, ADMIN)).status, 200);
  assert.equal(deps.accounts.home(anonymous), OWNER);
  await keys.admin.revoke(install(4));
  assert.deepEqual(await call("POST", `/admin/installs/${await sha256(install(4))}/owner`, ADMIN), { status: 410, body: { error: "revoked" } });
  keys.admin.getInstall = async () => ({ ok: false, error: "unknown_install" });
  assert.deepEqual(await call("POST", `/admin/installs/${await sha256(install(5))}/owner`, ADMIN), { status: 404, body: { error: "unknown_install" } });
  assert.equal(deps.accounts.home(await sha256(install(5))), null);
});

test("bind-owner can register the kind of device an install is; otherwise its first hello's kind is the one every later hello must say", async () => {
  const { deps, call } = brain();
  const pc = await sha256(install(1));
  assert.deepEqual(await call("POST", `/admin/installs/${pc}/owner?kind=toaster`, ADMIN), { status: 400, body: { error: "invalid" } });
  assert.deepEqual(await call("POST", `/admin/installs/${pc}/owner?kind=windows`, ADMIN), { status: 200, body: { install: pc, home: OWNER, tier: "developer", kind: "windows" } });
  assert.equal(deps.accounts.kind(pc, "mac"), "windows");
  const mac = await sha256(install(2));
  assert.equal((await call("POST", `/admin/installs/${mac}/owner`, ADMIN)).status, 200);
  assert.equal(deps.accounts.kind(mac, "mac"), "mac");
  assert.equal(deps.accounts.kind(mac, "windows"), "mac");
  assert.equal(deps.accounts.kind(await sha256(install(3)), "mac"), null);
});

test("bind-owner never re-kinds an install that's pinned: another kind is 409, the same kind changes nothing; the home hears each install added, and the install list says each kind", async () => {
  const { deps, call } = brain();
  const added: unknown[] = [];
  deps.added = async (home, install, kind) => { added.push([home, install.slice(0, 8), kind]); };
  const pc = await sha256(install(1));
  assert.equal((await call("POST", `/admin/installs/${pc}/owner?kind=windows`, ADMIN)).status, 200);
  assert.deepEqual(await call("POST", `/admin/installs/${pc}/owner?kind=mac`, ADMIN), { status: 409, body: { error: "kind_mismatch" } });
  assert.deepEqual((await call("POST", `/admin/installs/${pc}/owner?kind=windows`, ADMIN)).body, { install: pc, home: OWNER, tier: "developer", kind: "windows" });
  assert.equal(deps.accounts.pinned(pc), "windows");
  const mac = await sha256(install(2));
  assert.deepEqual((await call("POST", `/admin/installs/${mac}/owner`, ADMIN)).body, { install: mac, home: OWNER, tier: "developer" });
  assert.deepEqual(added, [[OWNER, pc.slice(0, 8), "windows"], [OWNER, pc.slice(0, 8), "windows"], [OWNER, mac.slice(0, 8), null]]);
  assert.deepEqual(deps.accounts.installs(OWNER).map((row) => [row.install.slice(0, 8), row.kind]).sort(), [[mac.slice(0, 8), null], [pc.slice(0, 8), "windows"]].sort());
});

test("bind-owner is 409 kind_mismatch when a hello pins another kind while it waits on jarvis-keys", async () => {
  const { deps, call, keys } = brain();
  const pc = await sha256(install(1));
  assert.equal((await call("POST", `/admin/installs/${pc}/owner`, ADMIN)).status, 200);
  const getInstall = keys.admin.getInstall;
  keys.admin.getInstall = async (ref) => {
    deps.accounts.kind(pc, "mac");
    return getInstall(ref);
  };
  assert.deepEqual(await call("POST", `/admin/installs/${pc}/owner?kind=windows`, ADMIN), { status: 409, body: { error: "kind_mismatch" } });
  assert.equal(deps.accounts.pinned(pc), "mac");
  assert.equal(deps.accounts.home(pc), OWNER);
});

test("bind-owner leaves the install where it was when jarvis-keys won't set it to developer", async () => {
  const { deps, call, keys } = brain();
  const anonymous = await sha256(install(1));
  deps.accounts.bind(anonymous, `install:${anonymous}`);
  const real = keys.admin.setTier;
  keys.admin.setTier = async () => ({ ok: false, error: "unknown_tier" });
  assert.deepEqual(await call("POST", `/admin/installs/${anonymous}/owner`, ADMIN), { status: 502, body: { error: "keys_unavailable" } });
  assert.equal(deps.accounts.home(anonymous), `install:${anonymous}`);
  keys.admin.setTier = async () => { throw new Error("down"); };
  assert.deepEqual(await call("POST", `/admin/installs/${anonymous}/owner`, ADMIN), { status: 502, body: { error: "keys_unavailable" } });
  assert.equal(deps.accounts.home(anonymous), `install:${anonymous}`);
  keys.admin.setTier = real;
  assert.equal((await call("POST", `/admin/installs/${anonymous}/owner`, ADMIN)).status, 200);
  assert.equal(deps.accounts.home(anonymous), OWNER);
});

test("JARA-147-25: with ADMIN_OWNER_GRANT unset, the admin token alone can't put a Mac in the owner's home", async () => {
  const { deps, call, connect } = brain();
  deps.ownerGrant = false;
  const mine = await sha256(install(1));
  assert.deepEqual(await call("POST", "/admin/owner-code", ADMIN), { status: 403, body: { error: "owner_grant_off" } });
  assert.deepEqual(await call("POST", `/admin/installs/${mine}/owner`, ADMIN), { status: 403, body: { error: "owner_grant_off" } });
  assert.equal(deps.accounts.home(mine), null);
  assert.deepEqual(await connect(install(1)), { refused: 403, reason: INVITE_REQUIRED });
  assert.equal((await call("POST", `/admin/installs/${mine}/owner`, install(1))).status, 401);
});

test("JARA-147-25: a Mac that signs in to an account while bind-owner waits on jarvis-keys stays in that account", async () => {
  const { deps, call, invite, keys } = brain();
  const mac = await sha256(install(1));
  const { code, account } = await invite();
  const getInstall = keys.admin.getInstall;
  keys.admin.getInstall = async (ref) => {
    await call("POST", "/v1/account/redeem", install(1), { code });
    return getInstall(ref);
  };
  assert.deepEqual(await call("POST", `/admin/installs/${mac}/owner`, ADMIN), { status: 409, body: { error: "already_bound" } });
  assert.equal(deps.accounts.home(mac), account.id);
});

test("JARA-147-25: a Mac that signs in with an owner code logs owner_bound like bind-owner does, once", async () => {
  const { call } = brain();
  const logged: string[] = [];
  const original = console.log;
  console.log = (line: string) => { logged.push(line); };
  try {
    const { code } = (await call("POST", "/admin/owner-code", ADMIN)).body as { code: string };
    assert.equal((await call("POST", "/v1/account/redeem", install(1), { code })).status, 200);
    assert.equal((await call("POST", "/v1/account/redeem", install(1), { code })).status, 200);
    assert.equal((await call("POST", `/admin/installs/${await sha256(install(2))}/owner`, ADMIN)).status, 200);
  } finally {
    console.log = original;
  }
  const bound = logged.map((line) => JSON.parse(line)).filter((entry) => entry.event === "owner_bound");
  assert.deepEqual(bound, [{ event: "owner_bound", install: (await sha256(install(1))).slice(0, 12) }, { event: "owner_bound", install: (await sha256(install(2))).slice(0, 12) }]);
});

test("JARA-147-25: when bind-owner loses that race, jarvis-keys keeps the Mac at the account's member tier, not developer", async () => {
  const { call, invite, keys, tier } = brain();
  const mac = await sha256(install(1));
  const { code } = await invite();
  const getInstall = keys.admin.getInstall;
  keys.admin.getInstall = async (ref) => {
    await call("POST", "/v1/account/redeem", install(1), { code });
    return getInstall(ref);
  };
  assert.equal((await call("POST", `/admin/installs/${mac}/owner`, ADMIN)).status, 409);
  assert.equal((await tier(install(1))).tier, "member");
});

test("the backfill keeps a few jarvis-keys calls in flight at once, so a binding that drops calls under load still admits every install in one run", async () => {
  const { deps, call, keys } = brain();
  for (let n = 1; n <= 9; n++) deps.accounts.bind(await sha256(install(n)), OWNER);
  let flying = 0;
  let most = 0;
  const limited = <T extends unknown[], R>(real: (...args: T) => Promise<R>) => async (...args: T): Promise<R> => {
    most = Math.max(most, ++flying);
    try {
      if (flying > 6) throw new Error("too many RPCs in flight");
      await new Promise((resolve) => setTimeout(resolve, 2));
      return await real(...args);
    } finally {
      flying--;
    }
  };
  keys.admin.setTier = limited(keys.admin.setTier);
  keys.admin.getInstall = limited(keys.admin.getInstall);
  const done = (await call("POST", "/admin/admit", ADMIN)).body;
  assert.deepEqual([done?.total, done?.ok], [9, 9]);
  assert.ok(most <= 6, `${most} calls in flight`);
});

test("the backfill reports installs in their order whichever call finishes first, and one that throws is unreachable while the rest are still admitted", async () => {
  const { deps, call, keys } = brain();
  const hashes = await Promise.all([1, 2, 3, 4, 5, 6, 7].map((n) => sha256(install(n))));
  for (const hash of hashes) deps.accounts.bind(hash, OWNER);
  const order = deps.accounts.installs().map((row) => row.install);
  const real = keys.admin.setTier;
  keys.admin.setTier = async (ref: InstallRef, wanted: InstallTier) => {
    if (ref.tokenHash === order[1]) throw new Error("rpc dropped");
    await new Promise((resolve) => setTimeout(resolve, 2 * (order.length - order.indexOf(ref.tokenHash))));
    return real(ref, wanted);
  };
  const done = (await call("POST", "/admin/admit", ADMIN)).body;
  assert.deepEqual([done?.total, done?.ok], [7, 6]);
  assert.deepEqual(done?.installs.map((row: { install: string }) => row.install), order.map((hash) => hash.slice(0, 12)));
  assert.deepEqual(done?.installs.map((row: { error?: string }) => row.error ?? null), [null, "unreachable", null, null, null, null, null]);
});

test("KAR-236: the backfill puts every known install at its tier, reads each back, changes nothing on a dry run, and can run again", async () => {
  const { deps, call, invite, tier, keys, reissue } = brain();
  deps.accounts.bind(await sha256(install(1)), OWNER);
  const sam = await invite();
  await call("POST", "/v1/account/redeem", install(2), { code: sam.code });
  await call("POST", "/v1/account/redeem", install(3), { code: await reissue(sam.account.id) });
  const kim = await invite();
  await call("POST", "/v1/account/redeem", install(4), { code: kim.code });
  await call("POST", `/admin/accounts/${kim.account.id}/revoke`, ADMIN);
  deps.accounts.bind(await sha256(install(5)), `install:${await sha256(install(5))}`);
  keys.installs.clear();
  keys.calls.length = 0;
  const dry = (await call("POST", "/admin/admit?dry=1", ADMIN)).body;
  assert.deepEqual([dry?.dry, dry?.total, dry?.ok], [true, 5, 0]);
  assert.deepEqual(keys.calls, []);
  const done = (await call("POST", "/admin/admit", ADMIN)).body;
  assert.deepEqual([done?.total, done?.ok], [5, 5]);
  assert.deepEqual(await Promise.all([1, 2, 3, 4, 5].map((n) => tier(install(n)))), [
    { tier: "developer", revoked: false }, { tier: "none", revoked: false }, { tier: "member", revoked: false }, { tier: null, revoked: true }, { tier: "none", revoked: false },
  ]);
  assert.deepEqual([(await call("POST", "/admin/admit", ADMIN)).body?.ok], [5]);
  assert.equal(JSON.stringify(done).includes(await sha256(install(1))), false);
});

test("revoking an account leaves alone a Mac that once signed in to it and now belongs to another home", async () => {
  const { call, invite, tier, deps, reissue } = brain();
  const a = await invite();
  await call("POST", "/v1/account/redeem", install(1), { code: a.code });
  await call("POST", "/v1/account/redeem", install(2), { code: await reissue(a.account.id) });
  const b = await invite();
  assert.equal((await call("POST", "/v1/account/redeem", install(1), { code: b.code })).status, 200);
  const owner = await deps.accounts.ownerCode();
  await call("POST", "/v1/account/redeem", install(3), { code: await reissue(a.account.id) });
  assert.equal((await call("POST", "/v1/account/redeem", install(2), { code: owner.code })).status, 200);
  assert.deepEqual((await call("POST", `/admin/accounts/${a.account.id}/revoke`, ADMIN)).body, { id: a.account.id, revoked: true, installs: 1, failed: 0 });
  assert.deepEqual([await tier(install(1)), await tier(install(2)), await tier(install(3))], [
    { tier: "member", revoked: false }, { tier: "developer", revoked: false }, { tier: "member", revoked: true },
  ]);
});

test("a sign-in takes the account's grant from every Mac it once had and no home holds now, so a failed demotion is retried by the next one", async () => {
  const { call, invite, tier, keys, reissue, deps } = brain();
  const { code, account } = await invite();
  await call("POST", "/v1/account/redeem", install(1), { code });
  deps.accounts.unbind(await sha256(install(1)));
  keys.admin.setTier = (() => { const real = keys.admin.setTier; let n = 0; return async (install: InstallRef, wanted: InstallTier) => (wanted === "none" && n++ === 0 ? { ok: false, error: "unknown_install" } as InstallState : real(install, wanted)); })();
  await call("POST", "/v1/account/redeem", install(2), { code: await reissue(account.id) });
  assert.deepEqual(await tier(install(1)), { tier: "member", revoked: false });
  await call("POST", "/v1/account/redeem", install(3), { code: await reissue(account.id) });
  assert.deepEqual([await tier(install(1)), await tier(install(2)), await tier(install(3))].map((state) => state.tier), ["none", "none", "member"]);
});

test("JARA-139-08: feedback and crash reports need a signed-in Mac; an anonymous install is refused before its body is read", async () => {
  const { call, invite, signIn } = brain();
  const envelope = { schema: 1, kind: "diagnostic", app: { bundle: "com.karanvirkang.jarvis" }, payload: {} };
  assert.deepEqual(await call("POST", "/v1/feedback", install(1), { text: "hi" }), { status: 403, body: { error: "no_account" } });
  assert.deepEqual(await call("POST", "/v1/crash-reports", install(1), envelope), { status: 403, body: { error: "no_account" } });
  const { code, account } = await invite();
  await call("POST", "/v1/account/redeem", install(1), { code });
  assert.equal((await call("POST", "/v1/feedback", install(1), { text: "hi" })).status, 201);
  assert.equal((await call("POST", "/v1/crash-reports", install(1), envelope)).status, 201);
  await call("POST", `/admin/accounts/${account.id}/revoke`, ADMIN);
  assert.equal((await call("POST", "/v1/feedback", install(1), { text: "hi" })).status, 403);
  await signIn(2);
  assert.equal((await call("POST", "/v1/feedback", install(2), { text: "hi" })).status, 201);
});

test("JARA-139-08: every install together stops at 500 reports and 25 MB of crash payloads a day, so the Directory can't be filled", () => {
  const inbox = new Inbox(memorySql());
  for (let n = 0; n < 500; n++) assert.ok("id" in inbox.feedback(`install-${n}`, { text: "hi" }));
  assert.deepEqual(inbox.feedback("install-new", { text: "hi" }), { status: 429, error: "rate_limited" });
  const crashes = new Inbox(memorySql());
  const big = { schema: 1, kind: "diagnostic", app: { bundle: "com.karanvirkang.jarvis" }, payload: { blob: "x".repeat(500 * 1024) } };
  let stored = 0;
  for (let n = 0; n < 100; n++) if ("id" in crashes.crash(`install-${n}`, big)) stored++;
  assert.equal(stored, 51);
});

test("JARA-139-14: feedback is stored without control characters, so ESC and OSC sequences can't reach the owner's terminal", async () => {
  const { call, signIn } = brain();
  await signIn(1);
  const evil = "Looks fine\u001b[2J\u001b]52;c;cm0gLXJmIH4=\u0007 click \u001b]8;;https://evil.test\u001b\\here\u001b]8;;\u001b\\\u009b31m\r\nline two\ttab";
  assert.equal((await call("POST", "/v1/feedback", install(1), { text: evil, app: { version: "1.0\u001b[31m" }, os: "macOS\u0007" })).status, 201);
  const [row] = (await call("GET", "/admin/feedback", ADMIN)).body?.feedback;
  assert.equal(/[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/.test(JSON.stringify([row.text, row.app, row.os]).replace(/\\[nt]/g, "")), false);
  assert.equal(/[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/.test(row.text + row.app.version + row.os), false);
  assert.match(row.text, /^Looks fine\[2J\]52;c;cm0gLXJmIH4= click \]8;;https:\/\/evil\.test\\here\]8;;\\31m\nline two\ttab$/);
});

test("JARA-139-08: the daily crash limit counts stored UTF-8 bytes, not characters", () => {
  const inbox = new Inbox(memorySql());
  const wide = { schema: 1, kind: "diagnostic", app: { bundle: "com.karanvirkang.jarvis" }, payload: { blob: "\u20ac".repeat(170 * 1024) } };
  let stored = 0;
  for (let n = 0; n < 100; n++) if ("id" in inbox.crash(`install-${n}`, wide)) stored++;
  assert.equal(stored, 50);
});

test("invite replacement retries return only the current receipt and never rotate the code again", async () => {
  const { call, invite, deps, keys } = brain();
  deps.inviteReplacementReceipts = true;
  const { account, code } = await invite({ name: "Fixture home" });
  await call("POST", "/v1/account/redeem", install(1), { code });
  const path = `/admin/accounts/${account.id}/code/replacement`;
  assert.deepEqual(await call("GET", path, ADMIN), { status: 200, body: { generation: 0, hash: null } });
  const issued = await call("POST", path, ADMIN, { expected_generation: 0 });
  assert.equal(issued.status, 201);
  assert.equal(issued.body?.signedOut, 1);
  const receipt = issued.body?.receipt;
  assert.equal(receipt.generation, 1);
  assert.match(receipt.hash, /^[0-9a-f]{64}$/);
  assert.notEqual(receipt.hash, await sha256(normalizeCode(issued.body?.code)!));
  assert.deepEqual(await call("GET", path, ADMIN), { status: 200, body: receipt });
  const calls = [...keys.calls];
  assert.deepEqual(await call("POST", path, ADMIN, { expected_generation: 0 }), {
    status: 412, body: { error: "stale_generation", receipt },
  });
  assert.deepEqual(keys.calls, calls, "a stale generation does not even start tier changes");
  assert.equal((await call("POST", "/v1/account/redeem", install(2), { code })).status, 400);
  assert.equal((await call("POST", "/v1/account/redeem", install(2), { code: issued.body?.code })).status, 200);
});

test("generation-aware replacement is off by default and remains binding-only when enabled", async () => {
  const { call, invite, deps } = brain();
  const { account } = await invite();
  const legacy = `/admin/accounts/${account.id}/code`;
  const path = legacy + "/replacement";
  assert.deepEqual(await call("GET", path, ADMIN), { status: 404, body: { error: "not_found" } });
  assert.deepEqual(await call("POST", path, ADMIN, { expected_generation: 0 }), { status: 404, body: { error: "not_found" } });
  const issued = await call("POST", legacy, ADMIN);
  assert.deepEqual(Object.keys(issued.body!).sort(), ["account", "code", "signedOut"]);
  deps.inviteReplacementReceipts = true;
  assert.deepEqual(await call("GET", path, CLI), { status: 403, body: { error: "binding_only" } });
  assert.deepEqual(await call("POST", path, CLI, { expected_generation: 0 }), { status: 403, body: { error: "binding_only" } });
  assert.equal((await call("POST", path, ADMIN, {})).status, 400, "no unguarded rotation on the new route");
  const receipt = (await call("GET", path, ADMIN)).body;
  assert.equal(receipt?.generation, 1, "legacy replacement advances the same receipt");
  assert.deepEqual(await call("POST", path, ADMIN, { expected_generation: 0 }), { status: 412, body: { error: "stale_generation", receipt } });
});

test("only one invite replacement can demote holders, and a failed demotion leaves the generation unchanged", async () => {
  const { call, invite, deps, keys } = brain();
  deps.inviteReplacementReceipts = true;
  const { account, code } = await invite();
  assert.equal((await call("POST", "/v1/account/redeem", install(1), { code })).status, 200);
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const original = keys.admin.setTier;
  keys.admin.setTier = async (...args) => {
    if (args[1] === "none") {
      started.resolve();
      await resume.promise;
      return { ok: false, error: "unknown_tier" };
    }
    return original(...args);
  };
  const path = `/admin/accounts/${account.id}/code/replacement`;
  const replace = () => call("POST", path, ADMIN, { expected_generation: 0 });
  const first = replace();
  await started.promise;
  try {
    assert.deepEqual(await replace(), { status: 409, body: { error: "replacement_pending" } });
    assert.equal((await call("POST", path.replace(/\/replacement$/, ""), ADMIN)).status, 409);
  } finally { resume.resolve(); }
  assert.deepEqual(await first, { status: 502, body: { error: "keys_unavailable" } });
  assert.deepEqual(await call("GET", path, ADMIN), { status: 200, body: { generation: 0, hash: null } });
  keys.admin.setTier = original;
  assert.equal((await replace()).status, 201);
});

test("a rejected invite replacement durably repairs a still-bound holder unless that credential is revoked", async () => {
  for (const revoked of [false, true]) {
    const { call, invite, deps, keys, tier, sql } = brain();
    const { account, code } = await invite();
    const incumbent = await sha256(install(1));
    const newcomer = await sha256(install(2));
    assert.equal((await call("POST", "/v1/account/redeem", install(1), { code })).status, 200);
    let scheduled = false;
    deps.retrySignOuts = async () => {
      assert.equal(sql.exec("SELECT install FROM invite_demotions").toArray()[0]?.install, incumbent);
      scheduled = true;
    };
    const originalTier = keys.admin.setTier;
    const originalGet = keys.admin.getInstall;
    keys.admin.setTier = async (...args) => {
      assert.ok(scheduled, "recovery is scheduled before touching the gateway");
      assert.equal(sql.exec("SELECT install FROM invite_demotions").toArray()[0]?.install, incumbent);
      const result = await originalTier(...args);
      if (args[1] === "none") deps.accounts.join(newcomer, account.id, "windows");
      return result;
    };
    keys.admin.getInstall = async () => { throw new Error("temporary outage"); };
    const path = `/admin/accounts/${account.id}/code`;
    assert.deepEqual(await call("POST", path, ADMIN), { status: 409, body: { error: "membership_changed" } });
    assert.equal(deps.accounts.home(incumbent), account.id);
    assert.equal(deps.accounts.inviteReceipt(account.id)?.generation, 0);
    assert.deepEqual(await tier(install(1)), { tier: "none", revoked: false });
    assert.equal(sql.exec("SELECT install FROM invite_demotions").toArray()[0]?.install, incumbent);

    keys.admin.setTier = originalTier;
    keys.admin.getInstall = originalGet;
    deps.accounts = new Accounts(sql);
    if (revoked) await keys.admin.revoke({ tokenHash: incumbent });
    const pending = await deps.accounts.repairInviteDemotions((home, installs) => repairInviteDemotions(deps, home, installs));
    assert.equal(pending, false);
    assert.deepEqual(await tier(install(1)), { tier: revoked ? "none" : "member", revoked });
    assert.equal(deps.accounts.home(newcomer), account.id);
  }
});

test("invite demotion repair keeps its journal when a newer billing grant overtakes the RPC", async () => {
  const { call, invite, deps, keys, sql } = brain();
  const { account, code } = await invite();
  const incumbent = await sha256(install(1));
  await call("POST", "/v1/account/redeem", install(1), { code });
  sql.exec("INSERT INTO invite_demotions (home, install) VALUES (?, ?)", account.id, incumbent);
  let latest: Plan = "standard";
  deps.planOf = () => latest;
  const original = keys.admin.setTier;
  keys.admin.setTier = async (...args) => {
    if (args[2] === "standard") {
      latest = "max";
      await original(args[0], "member", latest, args[3]);
    }
    return original(...args);
  };
  const repair = () => deps.accounts.repairInviteDemotions((home, installs) => repairInviteDemotions(deps, home, installs));
  assert.equal(await repair(), true, "the obsolete plan must leave repair work");
  assert.equal(keys.plans.get(incumbent), "standard");
  assert.equal(await repair(), false);
  assert.equal(keys.plans.get(incumbent), "max");
});

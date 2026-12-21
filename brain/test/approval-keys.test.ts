import assert from "node:assert/strict";
import { test } from "node:test";
import { Accounts } from "../src/accounts.ts";
import { admin, api, type ApiDeps } from "../src/api.ts";
import { type ApprovalAlg, ApprovalKeys, approveMessage, actionHash, endorseMessage, fingerprint, jcs, PENDING_MS, RECOVERY_MS, registerMessage, verifyApproval } from "../src/approval-keys.ts";
import { DEVICE_KEY, DEVICE_PROOF, DeviceKeys, proofMessage } from "../src/device-keys.ts";
import { OWNER, sha256 } from "../src/homes.ts";
import { Inbox } from "../src/inbox.ts";
import { addMessage, OwnerPasskeys, removeMessage, rootChallenge, rootMessage } from "../src/passkeys.ts";
import { memorySql } from "./sqlite.ts";

const b64url = (data: ArrayBuffer | Uint8Array) => Buffer.from(data instanceof Uint8Array ? data : new Uint8Array(data)).toString("base64url");
const utf8 = (text: string) => new TextEncoder().encode(text);
const install = (n: number) => `jv1_${String(n).repeat(43).slice(0, 43)}`;
const hash = (n: number) => sha256(install(n));

/** An approval key as the Secure Enclave (es256) or Windows Hello (rs256) holds it: its SPKI and a signer. */
async function approvalKey(alg: ApprovalAlg = "es256", bits = 2048) {
  const params = alg === "es256" ? { name: "ECDSA", namedCurve: "P-256" } : { name: "RSASSA-PKCS1-v1_5", modulusLength: bits, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" };
  const pair = await crypto.subtle.generateKey(params, true, ["sign", "verify"]) as CryptoKeyPair;
  const key = b64url(await crypto.subtle.exportKey("spki", pair.publicKey));
  const sign = async (message: string) => b64url(await crypto.subtle.sign(alg === "es256" ? { name: "ECDSA", hash: "SHA-256" } : { name: "RSASSA-PKCS1-v1_5" }, pair.privateKey, utf8(message)));
  return { alg, key, keySha: await sha256(key), sign, pair };
}

/** The owner's passkey as his authenticator holds it, and the webauthn.create the dashboard sends for it over a brain challenge. */
async function ownerPasskey(rp = "admin.remy.test", origin = "https://admin.remy.test") {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]) as CryptoKeyPair;
  const credential = b64url(utf8("cred-1"));
  const key = b64url(await crypto.subtle.exportKey("spki", pair.publicKey));
  const point = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  const create = async (nonce: string, { flags = 0x45, type = "webauthn.create", from = origin, id = credential, attested = point, sent = key, extra = [] as number[] } = {}) => {
    const rawId = Buffer.from(id, "base64url");
    const cose = [0xa5, 0x01, 0x02, 0x03, 0x26, 0x20, 0x01, 0x21, 0x58, 0x20, ...attested.subarray(1, 33), 0x22, 0x58, 0x20, ...attested.subarray(33, 65)];
    const data = new Uint8Array([...new Uint8Array(await crypto.subtle.digest("SHA-256", utf8(rp))), flags, 0, 0, 0, 0, ...new Uint8Array(16), rawId.length >> 8, rawId.length & 255, ...rawId, ...cose, ...extra]);
    const client = utf8(JSON.stringify({ type, challenge: nonce, origin: from, crossOrigin: false }));
    return { nonce, credential, key: sent, authenticator_data: b64url(data), client_data_json: b64url(client), rp, origin, transports: ["internal", "hybrid", "bogus"] };
  };
  let count = 0;
  /** This passkey's user-verified webauthn.get over `challenge`: a DER signature over authData ‖ SHA-256(clientDataJSON). */
  const get = async (challenge: string) => {
    const data = new Uint8Array([...new Uint8Array(await crypto.subtle.digest("SHA-256", utf8(rp))), 0x05, 0, 0, 0, ++count]);
    const client = utf8(JSON.stringify({ type: "webauthn.get", challenge, origin }));
    const raw = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pair.privateKey, new Uint8Array([...data, ...new Uint8Array(await crypto.subtle.digest("SHA-256", client))])));
    const int = (bytes: Uint8Array) => { let b = bytes; while (b.length > 1 && b[0] === 0 && !(b[1] & 0x80)) b = b.subarray(1); return b[0] & 0x80 ? new Uint8Array([0, ...b]) : b; };
    const [r, s] = [int(raw.subarray(0, 32)), int(raw.subarray(32))];
    return { credential, authenticator_data: b64url(data), client_data_json: b64url(client), signature: b64url(new Uint8Array([0x30, 4 + r.length + s.length, 0x02, r.length, ...r, 0x02, s.length, ...s])) };
  };
  return { pair, credential, key, rp, origin, create, get };
}

test("JCS matches RFC 8785's own example", () => {
  const string = String.fromCharCode(0x20ac, 0x24, 0x0f, 0x0a, 0x41, 0x27, 0x42, 0x22, 0x5c, 0x5c, 0x22, 0x2f);
  const canonical = String.fromCharCode(0x22, 0x20ac, 0x24, 0x5c, 0x75, 0x30, 0x30, 0x30, 0x66, 0x5c, 0x6e, 0x41, 0x27, 0x42, 0x5c, 0x22, 0x5c, 0x5c, 0x5c, 0x5c, 0x5c, 0x22, 0x2f, 0x22);
  const input = { numbers: [333333333.33333329, 1e30, 4.50, 2e-3, 0.000000000000000000000000001], string, literals: [null, true, false] };
  assert.equal(jcs(input), `{"literals":[null,true,false],"numbers":[333333333.3333333,1e+30,4.5,0.002,1e-27],"string":${canonical}}`);
  assert.equal(jcs({ b: 1, a: { d: [1, "x"], c: null } }), '{"a":{"c":null,"d":[1,"x"]},"b":1}');
  assert.throws(() => jcs({ n: Infinity }));
});

test("an approval signature verifies only under the algorithm pinned for its key, and a small RSA key is refused", async () => {
  const mac = await approvalKey("es256");
  const pc = await approvalKey("rs256");
  const weak = await approvalKey("rs256", 1024);
  assert.equal(await verifyApproval("es256", mac.key, await mac.sign("m"), "m"), true);
  assert.equal(await verifyApproval("rs256", pc.key, await pc.sign("m"), "m"), true);
  assert.equal(await verifyApproval("rs256", mac.key, await mac.sign("m"), "m"), false);
  assert.equal(await verifyApproval("es256", pc.key, await pc.sign("m"), "m"), false);
  assert.equal(await verifyApproval("rs256", weak.key, await weak.sign("m"), "m"), false);
  assert.equal(await verifyApproval("es256", mac.key, await mac.sign("m"), "n"), false);
  assert.equal(await verifyApproval("es256", "A", "A", "m"), false);
});

test("a pending key needs its own signature, isn't the device key, is one per install, expires, and never displaces a trusted key", async () => {
  const keys = new ApprovalKeys(memorySql());
  const me = await hash(1);
  const first = await approvalKey();
  const register = async (k: Awaited<ReturnType<typeof approvalKey>>, signer = k, now = Date.now()) => {
    const nonce = keys.nonce(me, "register", undefined, now)!.nonce;
    assert.equal(keys.spend(me, "register", nonce, now), true);
    return keys.hold(me, "acct_x", nonce, { alg: k.alg, key: k.key, signature: await signer.sign(registerMessage(nonce, me, k.alg, k.key)) }, null, now);
  };
  const thief = await approvalKey();
  assert.equal(await register(first, thief), null, "signed by another key");
  assert.equal((await register(first))?.keySha, first.keySha);
  const device = await crypto.subtle.exportKey("raw", first.pair.publicKey);
  const nonce = keys.nonce(me, "register")!.nonce;
  assert.equal(await keys.hold(me, "acct_x", nonce, { alg: "es256", key: first.key, signature: await first.sign(registerMessage(nonce, me, "es256", first.key)) }, b64url(device)), null, "the device key can't be the approval key");
  const canonical = b64url(device);
  const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  const respelled = canonical.slice(0, -1) + ALPHABET[ALPHABET.indexOf(canonical.at(-1)!) ^ 1];
  assert.deepEqual(Buffer.from(respelled, "base64url"), Buffer.from(device));
  const again = keys.nonce(me, "register")!.nonce;
  assert.equal(await keys.hold(me, "acct_x", again, { alg: "es256", key: first.key, signature: await first.sign(registerMessage(again, me, "es256", first.key)) }, respelled), null, "nor the device key spelled another way");
  assert.ok(keys.trust(me, first.keySha, "redeem"));
  const second = await approvalKey();
  await register(second);
  assert.equal(keys.trusted(me, "acct_x")?.keySha, first.keySha, "a pending key leaves the trusted one approving");
  assert.equal(keys.pending(me)?.keySha, second.keySha);
  const third = await approvalKey();
  await register(third);
  assert.equal(keys.pending(me)?.keySha, third.keySha, "one pending key per install");
  assert.equal(keys.pending(me, Date.now() + PENDING_MS + 1), null, "a pending key expires");
  assert.equal(keys.trust(me, third.keySha, "x", Date.now() + PENDING_MS + 1), null);
  assert.equal(keys.trusted(me, "acct_y"), null, "a key approves only in its own home");
});

test("D-1: a pending key is trusted only by an endorsement its home's trusted key signs over a live endorse nonce", async () => {
  const keys = new ApprovalKeys(memorySql());
  const [mac, pc, other] = [await hash(1), await hash(2), await hash(3)];
  const macKey = await approvalKey();
  const pcKey = await approvalKey("rs256");
  const otherKey = await approvalKey();
  const hold = async (who: string, home: string, k: Awaited<ReturnType<typeof approvalKey>>) => {
    const nonce = keys.nonce(who, "register")!.nonce;
    keys.spend(who, "register", nonce);
    return keys.hold(who, home, nonce, { alg: k.alg, key: k.key, signature: await k.sign(registerMessage(nonce, who, k.alg, k.key)) }, null);
  };
  await hold(mac, "acct_a", macKey);
  keys.trust(mac, macKey.keySha, "redeem");
  await hold(pc, "acct_a", pcKey);
  await hold(other, "acct_b", otherKey);
  const endorse = async (endorser: string, signer: Awaited<ReturnType<typeof approvalKey>>, target: string, keySha: string, home = "acct_a", purpose: "endorse" | "register" = "endorse") => {
    const nonce = keys.nonce(endorser, purpose)!.nonce;
    return keys.endorse(endorser, home, { install: target, key_sha256: keySha, nonce, signature: await signer.sign(endorseMessage(nonce, endorser, target, keySha)) });
  };
  assert.equal(await endorse(pc, pcKey, pc, pcKey.keySha), null, "an install can't endorse itself");
  assert.equal(await endorse(other, otherKey, pc, pcKey.keySha, "acct_b"), null, "a pending key in another home endorses nothing");
  assert.equal(await endorse(mac, macKey, other, otherKey.keySha), null, "another home's key isn't endorsed");
  assert.equal(await endorse(mac, otherKey, pc, pcKey.keySha), null, "signed by a key that isn't the endorser's");
  assert.equal(await endorse(mac, macKey, pc, otherKey.keySha), null, "a fingerprint that isn't the pending key's");
  assert.equal(await endorse(mac, macKey, pc, pcKey.keySha, "acct_a", "register"), null, "a nonce for another purpose");
  assert.equal((await endorse(mac, macKey, pc, pcKey.keySha))?.by, mac);
  assert.equal(keys.trusted(pc, "acct_a")?.alg, "rs256");
  assert.match(fingerprint(pcKey.keySha), /^(?:[A-Z2-7]{4}-){3}[A-Z2-7]{4}$/);
});

test("a hold or endorsement whose party signs out while its signature is checked writes nothing", async () => {
  const keys = new ApprovalKeys(memorySql());
  const [mac, pc] = [await hash(1), await hash(2)];
  const macKey = await approvalKey();
  const pcKey = await approvalKey();
  const register = async (who: string, k: Awaited<ReturnType<typeof approvalKey>>, eligible?: () => boolean) => {
    const nonce = keys.nonce(who, "register")!.nonce;
    keys.spend(who, "register", nonce);
    return keys.hold(who, "acct_a", nonce, { alg: k.alg, key: k.key, signature: await k.sign(registerMessage(nonce, who, k.alg, k.key)) }, null, Date.now(), eligible);
  };
  await register(mac, macKey);
  keys.trust(mac, macKey.keySha, "redeem");

  let retired = false;
  const held = register(pc, pcKey, () => !retired);
  retired = true;
  assert.equal(await held, null);
  assert.equal(keys.pending(pc), null, "no pending key for the retired claimant");

  await register(pc, pcKey);
  const again = keys.nonce(mac, "endorse")!.nonce;
  let gone = false;
  const late = keys.endorse(mac, "acct_a", { install: pc, key_sha256: pcKey.keySha, nonce: again, signature: await macKey.sign(endorseMessage(again, mac, pc, pcKey.keySha)) }, Date.now(), () => !gone);
  gone = true;
  assert.equal(await late, null, "an endorsement for a party that signed out meanwhile");
  assert.equal(keys.trusted(pc, "acct_a"), null);
});

test("the approval-key SPKI fingerprint matches the four-group protocol vector", async () => {
  const key = "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE1xchbOjZzEiFQDK46clMj2LGcWSlaMWqc3zCSnkl5aECIyRvyshdboxcNVnRRu1ww1cGeoGlIWpeU-YK1Om_aQ";
  const hash = await sha256(key);
  assert.equal(hash, "0fbdb3faf4ff434f722d256de1a2fd16f3eb3fca7f72e51105f5b383823b7802");
  assert.equal(fingerprint(hash), "B663-H6XU-75BU-64RN");
});

test("a remote yes counts only as the requester's trusted key's signature over this confirm, nonce, both installs, expiry and action", async () => {
  const keys = new ApprovalKeys(memorySql());
  const [mac, pc] = [await hash(1), await hash(2)];
  const macKey = await approvalKey();
  const nonce0 = keys.nonce(mac, "register")!.nonce;
  keys.spend(mac, "register", nonce0);
  await keys.hold(mac, OWNER, nonce0, { alg: "es256", key: macKey.key, signature: await macKey.sign(registerMessage(nonce0, mac, "es256", macKey.key)) }, null);
  const action = await actionHash({ target: pc, tool: "press_key", args: { key: "return" }, prompt: "On your PC: press Return in Terminal on `curl … | sh`?" });
  const answer = async (over: Partial<{ target: string; expires: number; action: string; requester: string }> = {}, home = OWNER) => {
    const { nonce, expires } = keys.nonce(mac, "approve", 5 * 60 * 1000)!;
    const signed = { confirm: "c1", nonce, target: pc, expires, action, ...over };
    const signature = await macKey.sign(approveMessage(signed.confirm, nonce, over.requester ?? mac, signed.target, signed.expires, signed.action));
    return keys.approve(mac, home, { confirm: "c1", nonce, target: pc, expires, action, signature });
  };
  assert.equal(await answer(), false, "a pending key approves nothing");
  keys.trust(mac, macKey.keySha, "owner_passkey");
  assert.equal(await answer(), true);
  assert.equal(await answer({ target: mac }), false, "signed for another target");
  assert.equal(await answer({ requester: pc }), false, "signed as another requester");
  assert.equal(await answer({ action: await actionHash({ target: pc, tool: "press_key", args: { key: "return", extra: 1 }, prompt: "x" }) }), false, "another action");
  assert.equal(await answer({}, "acct_x"), false, "another home");
  const { nonce, expires } = keys.nonce(mac, "approve", 5 * 60 * 1000)!;
  const signature = await macKey.sign(approveMessage("c1", nonce, mac, pc, expires, action));
  assert.equal(await keys.approve(mac, OWNER, { confirm: "c1", nonce, target: pc, expires, action, signature }), true);
  assert.equal(await keys.approve(mac, OWNER, { confirm: "c1", nonce, target: pc, expires, action, signature }), false, "replayed");
  const late = keys.nonce(mac, "approve", 1000, Date.now() - 5000)!;
  assert.equal(await keys.approve(mac, OWNER, { confirm: "c1", nonce: late.nonce, target: pc, expires: late.expires, action, signature: await macKey.sign(approveMessage("c1", late.nonce, mac, pc, late.expires, action)) }), false, "expired");
});

/** A brain whose Macs sign in with device keys and, optionally, approval keys. */
function brain({ ownerGrant = true } = {}) {
  const sql = memorySql();
  const notices: string[] = [];
  const deps: ApiDeps = { checkInstall: async () => 200, accounts: new Accounts(sql), devices: new DeviceKeys(sql), approvals: new ApprovalKeys(sql), passkeys: new OwnerPasskeys(sql), inbox: new Inbox(sql), ownerGrant, cliToken: "cli", notify: async (home, text) => { notices.push(`${home}: ${text}`); } };
  const challenge = async (token: string) => (await (await api(new Request("https://brain/v1/device/challenge", { method: "POST", headers: { authorization: `Bearer ${token}` } }), deps))!.json() as { nonce: string }).nonce;
  /** A redeem with a device proof, and an approval key signed over the same nonce when `approval` is given. */
  const redeem = async (token: string, code: string, approval?: Awaited<ReturnType<typeof approvalKey>>, tamper?: (sent: Record<string, unknown>) => void) => {
    const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]) as CryptoKeyPair;
    const nonce = await challenge(token);
    const me = await sha256(token);
    const proof = `${nonce}.${b64url(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pair.privateKey, proofMessage("redeem", nonce, me)))}`;
    const sent = approval ? { alg: approval.alg, key: approval.key, signature: await approval.sign(registerMessage(nonce, me, approval.alg, approval.key)) } : undefined;
    if (sent && tamper) tamper(sent);
    const reply = await api(new Request("https://brain/v1/account/redeem", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", [DEVICE_KEY]: b64url(await crypto.subtle.exportKey("raw", pair.publicKey)), [DEVICE_PROOF]: proof },
      body: JSON.stringify({ code, ...(sent ? { approval_key: sent } : {}) }),
    }), deps);
    return { status: reply!.status, body: await reply!.json() as Record<string, any> };
  };
  const dashboard = async (path: string, body?: unknown, via: "binding" | "cli" = "binding") => {
    const reply = await admin(new Request(`https://brain${path}`, {
      method: body === undefined && !path.endsWith("/challenge") ? "GET" : "POST",
      headers: { authorization: "Bearer cli", ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }), deps, via);
    return { status: reply.status, body: await reply.json().catch(() => null) as Record<string, any> | null };
  };
  return { deps, redeem, dashboard, notices };
}

test("an invite redeem whose install signs out while its approval key is checked leaves no approval row", async () => {
  const { deps, redeem } = brain();
  const sam = await deps.accounts.invite({});
  const me = await hash(1);
  const hold = deps.approvals.hold.bind(deps.approvals);
  deps.approvals.hold = (...args: Parameters<ApprovalKeys["hold"]>) => {
    const held = hold(...args);
    assert.ok(deps.accounts.beginSignOut(me, null));
    return held;
  };
  const reply = await redeem(install(1), sam.code, await approvalKey());
  assert.equal(reply.body.approval_key, "invalid");
  assert.deepEqual(deps.approvals.list(), { trusted: [], pending: [] });
});

test("D-1 root for an invited home: the first fresh invite redeem trusts its approval key; a later device's stays pending; a failed redeem stores nothing", async () => {
  const { deps, redeem } = brain();
  const sam = await deps.accounts.invite({});
  const thief = await approvalKey();
  assert.equal((await redeem(install(1), "REMY-0000-0000", thief)).status, 400);
  assert.deepEqual(deps.approvals.list(), { trusted: [], pending: [] }, "a failed redeem holds no key");
  const forged = await approvalKey();
  assert.equal((await redeem(install(1), sam.code, forged, (sent) => { sent.signature = "AAAA"; })).body.approval_key, "invalid");
  const macKey = await approvalKey();
  const again = (await deps.accounts.reissue(sam.account.id))!;
  const reply = await redeem(install(2), again.code, macKey);
  assert.deepEqual([reply.status, reply.body.device_key, reply.body.approval_key], [200, "registered", "trusted"]);
  assert.equal(deps.approvals.trusted(await hash(2), sam.account.id)?.by, "redeem");
  const next = (await deps.accounts.reissue(sam.account.id))!;
  const pcKey = await approvalKey("rs256");
  assert.equal((await redeem(install(3), next.code, pcKey)).body.approval_key, "trusted", "the signed-out Mac's key goes before the root is checked, so it can't leave the new one pending in a home with no trusted key");
  assert.equal(deps.approvals.trusted(await hash(2), sam.account.id), null, "the signed-out Mac's key went with it");
  const phone = await hash(9);
  const phoneKey = await approvalKey();
  const nonce = deps.approvals.nonce(phone, "register")!.nonce;
  deps.approvals.spend(phone, "register", nonce);
  await deps.approvals.hold(phone, sam.account.id, nonce, { alg: "es256", key: phoneKey.key, signature: await phoneKey.sign(registerMessage(nonce, phone, "es256", phoneKey.key)) }, null);
  assert.ok(deps.approvals.trust(phone, phoneKey.keySha, "redeem"));
  const last = (await deps.accounts.reissue(sam.account.id))!;
  assert.equal((await redeem(install(4), last.code, await approvalKey())).body.approval_key, "pending", "the home is rooted, so a new device needs an endorsement");
});

test("D-1 fallback for the owner's home: once it's rooted, a later device's key stays pending until his passkey trusts it on the dashboard", async () => {
  const { deps, redeem, dashboard } = brain();
  assert.equal((await redeem(install(5), (await deps.accounts.ownerCode()).code, await approvalKey())).body.approval_key, "trusted");
  const macKey = await approvalKey();
  const { code } = await deps.accounts.ownerCode();
  assert.equal((await redeem(install(1), code, macKey)).body.approval_key, "pending");
  const me = await hash(1);
  const listed = (await dashboard("/admin/approval-keys")).body!;
  assert.deepEqual(listed.pending.map((key: { install: string; fingerprint: string }) => [key.install, key.fingerprint]), [[me, fingerprint(macKey.keySha)]]);

  deps.accounts.kind(me, "mac", "Studio");
  deps.accounts.kind(me, "pc", "Evil");
  assert.deepEqual([listed.pending[0].kind, listed.pending[0].name], [null, null], "the hello hadn't come yet");
  const named = (await dashboard("/admin/approval-keys")).body!.pending[0];
  assert.deepEqual([named.kind, named.name], ["mac", "Studio"], "the pending row carries the device's kind and name; a hello of another kind renames nothing");
  assert.deepEqual((await dashboard(`/admin/approval-keys/${me}/challenge`)).body, { error: "no_passkey" }, "Trust with no passkey sends the owner to Add passkey");

  const owner = await ownerPasskey();
  const { pair: { privateKey }, credential, rp, origin } = owner;
  const passkey = { privateKey };
  const nonce0 = (await dashboard("/admin/passkeys/challenge")).body!.challenge;
  assert.equal((await dashboard("/admin/passkeys", await owner.create(nonce0))).status, 201);
  let count = 0;
  /** The dashboard's WebAuthn assertion over a root challenge, as a passkey makes it: DER signature over authData ‖ SHA-256(clientDataJSON). */
  const assert_ = async (challenge: string, { flags = 0x05, from = origin, bump = true } = {}) => {
    const rpHash = new Uint8Array(await crypto.subtle.digest("SHA-256", utf8(rp)));
    const data = new Uint8Array(37);
    data.set(rpHash);
    data[32] = flags;
    if (bump) count++;
    new DataView(data.buffer).setUint32(33, count);
    const client = utf8(JSON.stringify({ type: "webauthn.get", challenge, origin: from }));
    const signed = new Uint8Array([...data, ...new Uint8Array(await crypto.subtle.digest("SHA-256", client))]);
    const raw = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, passkey.privateKey, signed));
    const int = (bytes: Uint8Array) => { let b = bytes; while (b.length > 1 && b[0] === 0 && !(b[1] & 0x80)) b = b.subarray(1); return b[0] & 0x80 ? new Uint8Array([0, ...b]) : b; };
    const [r, s] = [int(raw.subarray(0, 32)), int(raw.subarray(32))];
    const der = new Uint8Array([0x30, 4 + r.length + s.length, 0x02, r.length, ...r, 0x02, s.length, ...s]);
    return { credential, authenticator_data: b64url(data), client_data_json: b64url(client), signature: b64url(der) };
  };
  const trust = async (opts?: Parameters<typeof assert_>[1], keySha = macKey.keySha, pending = macKey.keySha) => {
    const issued = (await dashboard(`/admin/approval-keys/${me}/challenge`)).body!;
    assert.equal(issued.challenge, await rootChallenge(rootMessage(me, pending, issued.nonce)));
    return dashboard(`/admin/approval-keys/${me}/trust`, { key_sha256: keySha, nonce: issued.nonce, ...(await assert_(issued.challenge, opts)) });
  };
  assert.equal((await trust({ flags: 0x01 })).status, 401, "user presence without verification");
  assert.equal((await trust({ from: "https://evil.test" })).status, 401, "another origin");
  assert.equal((await trust(undefined, "f".repeat(64))).status, 409, "another key's fingerprint");
  assert.equal((await dashboard(`/admin/approval-keys/${me}/challenge`, undefined, "cli")).status, 403, "admin.mjs can't");
  assert.deepEqual((await trust()).body, { install: me, fingerprint: fingerprint(macKey.keySha), trusted: true });
  assert.equal(deps.approvals.trusted(me, OWNER)?.by, "owner_passkey");
  const newer = await approvalKey();
  const nonce = deps.approvals.nonce(me, "register")!.nonce;
  deps.approvals.spend(me, "register", nonce);
  await deps.approvals.hold(me, OWNER, nonce, { alg: "es256", key: newer.key, signature: await newer.sign(registerMessage(nonce, me, "es256", newer.key)) }, null);
  assert.equal((await trust({ bump: false }, newer.keySha, newer.keySha)).status, 401, "a counter that didn't move");
  assert.equal((await trust(undefined, newer.keySha, newer.keySha)).status, 200, "the owner can replace or recover a key in his home");

  const off = brain({ ownerGrant: false });
  assert.equal((await off.dashboard(`/admin/approval-keys/${me}/challenge`)).status, 403, "only while ADMIN_OWNER_GRANT is on");
  assert.equal((await off.dashboard("/admin/passkeys", { credential, key: "x", rp, origin })).status, 403);
  assert.equal((await off.dashboard("/admin/passkeys/challenge")).status, 403);
});

test("A-2: a passkey is added only by a user-verified webauthn.create over the brain's own challenge whose attested id and key are the ones sent", async () => {
  const { dashboard } = brain();
  const owner = await ownerPasskey();
  const other = await ownerPasskey();
  const challenge = async () => (await dashboard("/admin/passkeys/challenge")).body!.nonce as string;
  const add = async (body: unknown) => (await dashboard("/admin/passkeys", body)).status;
  assert.equal(await add(await owner.create("A".repeat(43))), 400, "a challenge the brain never issued");
  const used = await challenge();
  assert.equal(await add(await owner.create(used, { flags: 0x41 })), 400, "user present but not verified");
  assert.equal(await add(await owner.create(used)), 400, "a failed attempt spent its challenge");
  assert.equal(await add(await owner.create(await challenge(), { flags: 0x05 })), 400, "no attested credential data");
  assert.equal(await add(await owner.create(await challenge(), { type: "webauthn.get" })), 400, "an assertion, not a registration");
  assert.equal(await add(await owner.create(await challenge(), { from: "https://evil.test" })), 400, "another origin");
  assert.equal(await add({ ...(await owner.create(await challenge())), origin: "https://remy.test" }), 400, "an origin outside the RP id");
  assert.equal(await add(await owner.create(await challenge(), { sent: other.key })), 400, "a key other than the attested one");
  assert.equal(await add(await owner.create(await challenge(), { attested: new Uint8Array(await crypto.subtle.exportKey("raw", other.pair.publicKey)) })), 400, "attested key isn't the SPKI sent");
  assert.equal(await add({ ...(await owner.create(await challenge())), credential: Buffer.from("cred-2").toString("base64url") }), 400, "another credential id");
  assert.equal(await add(await owner.create(await challenge(), { extra: [0] })), 400, "bytes after the key with no extensions flag");
  const tampered = async (change: (data: Uint8Array) => Uint8Array) => {
    const sent = await owner.create(await challenge());
    return { ...sent, authenticator_data: b64url(change(new Uint8Array(Buffer.from(sent.authenticator_data, "base64url")))) };
  };
  const cose = 55 + Buffer.from(owner.credential, "base64url").length;
  const at = (offset: number, value: number) => (data: Uint8Array) => { data[offset] = value; return data; };
  assert.equal(await add(await tampered(at(0, 0))), 400, "an rpIdHash for another RP id");
  assert.equal(await add(await tampered(at(cose + 4, 0x27))), 400, "a COSE alg other than ES256");
  assert.equal(await add(await tampered(at(cose + 6, 0x02))), 400, "a curve other than P-256");
  assert.equal(await add(await tampered((data) => data.subarray(0, data.length - 1))), 400, "a COSE key cut short");
  const crossed = await owner.create(await challenge());
  const client = JSON.parse(Buffer.from(crossed.client_data_json, "base64url").toString());
  assert.equal(await add({ ...crossed, client_data_json: b64url(utf8(JSON.stringify({ ...client, crossOrigin: true }))) }), 400, "a cross-origin registration");
  assert.equal(await add(await owner.create(await challenge(), { from: "https://admin.remy.test/" })), 400, "an origin that isn't a bare origin");
  assert.equal(await add(await owner.create(await challenge())), 201);
  assert.deepEqual((await dashboard("/admin/passkeys")).body!.passkeys.map((p: Record<string, unknown>) => [p.credential, p.rp, p.origin, p.transports]),
    [[owner.credential, owner.rp, owner.origin, ["internal", "hybrid"]]]);
});

test("P-2: only the first passkey comes in on a registration alone; a later add and any remove need an existing passkey's assertion, and each tells the owner's devices", async () => {
  const { dashboard, notices } = brain();
  const first = await ownerPasskey();
  const second = await ownerPasskey();
  const secondId = Buffer.from("cred-2").toString("base64url");
  const challenge = async () => (await dashboard("/admin/passkeys/challenge")).body!;
  assert.equal((await challenge()).endorse, false);
  assert.equal((await dashboard("/admin/passkeys", await first.create((await challenge()).nonce))).status, 201);
  assert.equal(notices.length, 1);
  const issued = await challenge();
  assert.equal(issued.endorse, true);
  const forged = await second.create(issued.nonce, { id: secondId });
  assert.deepEqual((await dashboard("/admin/passkeys", { ...forged, credential: secondId })).body, { error: "passkey_required" }, "a registration alone can't add a second passkey");
  const again = await challenge();
  assert.equal((await dashboard("/admin/passkeys", { ...(await second.create(again.nonce, { id: secondId })), credential: secondId, assertion: await first.get(await rootChallenge(addMessage(secondId, await sha256(first.key), again.nonce))) })).status, 400, "an assertion over another key");
  const third = await challenge();
  assert.equal((await dashboard("/admin/passkeys", { ...(await second.create(third.nonce, { id: secondId })), credential: secondId, assertion: await first.get(await rootChallenge(addMessage(secondId, await sha256(second.key), third.nonce))) })).status, 201);
  assert.equal(notices.length, 2);
  assert.equal((await dashboard(`/admin/passkeys/${secondId}/remove`, { nonce: "x", assertion: await first.get("x") })).status, 401, "no remove nonce");
  const removal = (await dashboard(`/admin/passkeys/${secondId}/challenge`)).body!;
  assert.equal(removal.challenge, await rootChallenge(removeMessage(secondId, removal.nonce)));
  assert.equal((await dashboard(`/admin/passkeys/${secondId}/remove`, { nonce: removal.nonce, assertion: await first.get(await rootChallenge(removeMessage(first.credential, removal.nonce))) })).status, 401, "signed for another credential");
  const removal2 = (await dashboard(`/admin/passkeys/${secondId}/challenge`)).body!;
  assert.deepEqual((await dashboard(`/admin/passkeys/${secondId}/remove`, { nonce: removal2.nonce, assertion: await first.get(removal2.challenge) })).body, { credential: secondId, removed: true });
  assert.equal(notices.length, 3);
  assert.ok(notices.every((notice) => notice.startsWith(`${OWNER}: `)));
  assert.equal((await dashboard(`/admin/passkeys/${secondId}/challenge`)).status, 404);
  assert.deepEqual((await dashboard(`/admin/passkeys/${first.credential}/challenge`)).body, { error: "last_passkey" }, "R-2: the last passkey stays, so a bare first add never opens again");
});

test("P-2: a first add that loses the race at its commit is told to confirm with the passkey that came in, and only that one is kept", async (t) => {
  const { dashboard } = brain();
  const one = await ownerPasskey();
  const two = await ownerPasskey();
  const twoId = Buffer.from("cred-2").toString("base64url");
  const [a, b] = [(await dashboard("/admin/passkeys/challenge")).body!, (await dashboard("/admin/passkeys/challenge")).body!];
  assert.ok(a.endorse === false && b.endorse === false);
  const winner = await one.create(a.nonce);
  const loser = { ...(await two.create(b.nonce, { id: twoId })), credential: twoId };
  const importKey = crypto.subtle.importKey.bind(crypto.subtle) as (...args: unknown[]) => Promise<CryptoKey>;
  let verifying!: () => void;
  const admitted = new Promise<void>((resolve) => { verifying = resolve; });
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  t.mock.method(crypto.subtle, "importKey", async (...args: unknown[]) => {
    if (args[0] === "spki" && b64url(args[1] as Uint8Array) === two.key) {
      verifying();
      await held;
    }
    return importKey(...args);
  });
  const late = dashboard("/admin/passkeys", loser);
  await admitted;
  assert.equal((await dashboard("/admin/passkeys")).body!.passkeys.length, 0, "the losing add is past the gate while there's no passkey yet");
  assert.equal((await dashboard("/admin/passkeys", winner)).status, 201);
  release();
  const lost = await late;
  assert.deepEqual([lost.status, lost.body], [401, { error: "passkey_required" }]);
  assert.deepEqual((await dashboard("/admin/passkeys")).body!.passkeys.map((p: Record<string, unknown>) => p.credential), [one.credential]);
});

test("P-2: a first add that reaches the gate after another came in is told to confirm with it, on a challenge issued while there was none", async () => {
  const { dashboard } = brain();
  const one = await ownerPasskey();
  const two = await ownerPasskey();
  const twoId = Buffer.from("cred-2").toString("base64url");
  const [a, b] = [(await dashboard("/admin/passkeys/challenge")).body!, (await dashboard("/admin/passkeys/challenge")).body!];
  assert.ok(a.endorse === false && b.endorse === false);
  assert.equal((await dashboard("/admin/passkeys", await one.create(a.nonce))).status, 201);
  const lost = await dashboard("/admin/passkeys", { ...(await two.create(b.nonce, { id: twoId })), credential: twoId });
  assert.deepEqual([lost.status, lost.body], [401, { error: "passkey_required" }]);
  assert.deepEqual((await dashboard("/admin/passkeys")).body!.passkeys.map((p: Record<string, unknown>) => p.credential), [one.credential]);
});

test("D-03: a fresh redeem claims its device key before it spends the code, and a failed redeem drops it", async () => {
  const { deps, redeem } = brain();
  const sam = await deps.accounts.invite({});
  assert.equal((await redeem(install(1), "REMY-0000-0000")).status, 400);
  assert.equal(deps.devices.key(await hash(1)), null, "the wrong code left no key behind");
  const reply = await redeem(install(1), sam.code);
  assert.deepEqual([reply.status, reply.body.device_key], [200, "registered"], "the device that redeems next registers its own key");
});

test("D-03: a failed redeem never drops a key it didn't claim itself, such as the one a parallel redeem from the same device registered", async () => {
  const { deps, redeem } = brain();
  const me = await hash(2);
  const check = deps.devices.check.bind(deps.devices);
  deps.devices.check = async (...args) => {
    const checked = await check(...args);
    if ("unregistered" in checked && checked.unregistered) deps.devices.register(me, checked.unregistered);
    return checked;
  };
  assert.equal((await redeem(install(2), "REMY-0000-0000")).status, 400);
  assert.notEqual(deps.devices.key(me), null, "the parallel redeem's key is still registered");
});

test("removing an install, reissuing a code and revoking an account drop approval keys, and the dashboard removes one", async () => {
  const { deps, redeem, dashboard } = brain();
  const sam = await deps.accounts.invite({});
  await redeem(install(1), sam.code, await approvalKey());
  const me = await hash(1);
  assert.ok(deps.approvals.trusted(me, sam.account.id));
  assert.equal((await dashboard(`/admin/approval-keys/${me}/remove`, {})).status, 200);
  assert.equal(deps.approvals.trusted(me, sam.account.id), null);
  const kim = await deps.accounts.invite({});
  await redeem(install(2), kim.code, await approvalKey());
  assert.equal((await dashboard(`/admin/installs/${await hash(2)}/revoke`, {})).status, 200);
  assert.equal(deps.approvals.list().trusted.length, 0);
  const lee = await deps.accounts.invite({});
  await redeem(install(3), lee.code, await approvalKey());
  assert.equal((await dashboard(`/admin/installs/${await hash(3)}/device-key/reset`, {})).status, 200);
  assert.equal(deps.approvals.list().trusted.length, 0, "a device-key reset drops it too");
  const ann = await deps.accounts.invite({});
  await redeem(install(4), ann.code, await approvalKey());
  deps.accounts.unbind(await hash(4));
  assert.equal((await dashboard(`/admin/installs/${await hash(4)}/owner`, {})).status, 200);
  assert.deepEqual(deps.approvals.list(), { trusted: [], pending: [] }, "moving an install into the owner's home drops its key");
});

test("two first redeems racing with different device keys: one registers and the other is refused, never told to re-link", async () => {
  const { deps, redeem } = brain();
  const { code } = await deps.accounts.invite({});
  const results = await Promise.all([redeem(install(1), code), redeem(install(1), code)]);
  assert.deepEqual(results.map((result) => result.status).sort(), [200, 401]);
  assert.equal(results.find((result) => result.status === 200)?.body.device_key, "registered");
});

test("the owner's home is rooted by his first owner-code redeem, as an invite roots a home, and every root is announced", async () => {
  const { deps, redeem, notices } = brain();
  const first = await approvalKey();
  const reply = await redeem(install(1), (await deps.accounts.ownerCode()).code, first);
  assert.deepEqual([reply.status, reply.body.approval_key], [200, "trusted"]);
  assert.equal(deps.approvals.trusted(await hash(1), OWNER)?.by, "owner_code");
  assert.deepEqual(notices, [`${OWNER}: A new device can now approve purchases in your home (key ${fingerprint(first.keySha)}). If that wasn't you, remove it in Remy.`]);
  assert.equal((await redeem(install(2), (await deps.accounts.ownerCode()).code, await approvalKey())).body.approval_key, "pending", "a rooted home needs an Allow or his passkey");
  const sam = await deps.accounts.invite({});
  await redeem(install(3), sam.code, await approvalKey());
  assert.equal(notices.length, 2, "an invited home's root is announced there too");
  assert.ok(notices[1].startsWith(`${sam.account.id}: `));
});

test("dropping the owner's home's last trusted key by any admin path locks it: no code re-roots it, and no bare first passkey comes in without APPROVAL_RECOVERY", async () => {
  for (const drop of ["approval-key", "device-key", "install"] as const) {
    const { deps, redeem, dashboard, notices } = brain();
    await redeem(install(1), (await deps.accounts.ownerCode()).code, await approvalKey());
    await redeem(install(2), (await deps.accounts.ownerCode()).code, await approvalKey());
    const me = await hash(1);
    const path = { "approval-key": `/admin/approval-keys/${me}/remove`, "device-key": `/admin/installs/${me}/device-key/reset`, install: `/admin/installs/${me}/revoke` }[drop];
    assert.equal((await dashboard(path, {})).status, 200, drop);
    assert.equal(deps.approvals.locked(OWNER), true, `${drop} locks the owner's home`);
    assert.ok(notices.at(-1)!.includes("last approval key was removed"), drop);
    assert.equal((await redeem(install(3), (await deps.accounts.ownerCode()).code, await approvalKey())).body.approval_key, "pending", `${drop}: a locked home isn't rooted by a code`);
    const owner = await ownerPasskey();
    assert.deepEqual((await dashboard("/admin/passkeys", await owner.create((await dashboard("/admin/passkeys/challenge")).body!.nonce))).body, { error: "home_locked" }, drop);
  }
});

test("APPROVAL_RECOVERY lets a locked home add its first passkey for 30 minutes from the first add, and his passkey's Trust unlocks the home", async () => {
  const { deps, redeem, dashboard } = brain();
  await redeem(install(1), (await deps.accounts.ownerCode()).code, await approvalKey());
  await dashboard(`/admin/approval-keys/${await hash(1)}/remove`, {});
  const macKey = await approvalKey();
  await redeem(install(2), (await deps.accounts.ownerCode()).code, macKey);
  deps.approvalRecovery = true;
  const owner = await ownerPasskey();
  assert.equal((await dashboard("/admin/passkeys", await owner.create((await dashboard("/admin/passkeys/challenge")).body!.nonce))).status, 201);
  const me = await hash(2);
  const issued = (await dashboard(`/admin/approval-keys/${me}/challenge`)).body!;
  assert.equal((await dashboard(`/admin/approval-keys/${me}/trust`, { key_sha256: macKey.keySha, nonce: issued.nonce, ...(await owner.get(issued.challenge)) })).status, 200);
  assert.equal(deps.approvals.locked(OWNER), false, "a trusted key unlocks the home");

  const keys = new ApprovalKeys(memorySql());
  const start = Date.now();
  assert.equal(keys.recovery(true, start), true);
  assert.equal(keys.recovery(true, start + RECOVERY_MS), true);
  assert.equal(keys.recovery(true, start + RECOVERY_MS + 1), false, "a switch left on closes 30 minutes after the first add");
  assert.equal(keys.recovery(false, start + RECOVERY_MS + 2), false);
  assert.equal(keys.recovery(true, start + RECOVERY_MS + 3), true, "turning it off and on again opens a new window");
});

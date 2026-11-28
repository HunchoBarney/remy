import assert from "node:assert/strict";
import { test } from "node:test";
import { ApprovalKeys, approveMessage, actionHash } from "../src/approval-keys.ts";
import { pays, remoteConfirm, type RemoteStep, remoteYes } from "../src/remote-approval.ts";
import { memorySql } from "./sqlite.ts";

const b64url = (data: ArrayBuffer) => Buffer.from(new Uint8Array(data)).toString("base64url");
const requester = "a".repeat(64);
const target = "b".repeat(64);
const home = "acct_x";

/** A requester whose approval key the home trusts, and a signer for its yes. */
async function trustedRequester() {
  const keys = new ApprovalKeys(memorySql());
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]) as CryptoKeyPair;
  const key = b64url(await crypto.subtle.exportKey("spki", pair.publicKey));
  const sign = async (message: string) => b64url(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pair.privateKey, new TextEncoder().encode(message)));
  const nonce = keys.nonce(requester, "register")!.nonce;
  keys.spend(requester, "register", nonce);
  const held = await keys.hold(requester, home, nonce, { alg: "es256", key, signature: await sign(`remy-approval-register-v1\n${nonce}\n${requester}\nes256\n${key}`) }, null);
  assert.ok(held && keys.trust(requester, held.keySha, "redeem"));
  return { keys, sign };
}

const step = (over: Partial<RemoteStep> = {}): RemoteStep => ({
  confirm: "c1", requester, target, home, tool: "click", args: { x: 10, y: 20 }, prompt: "Click Send in Mail on your Mac?", expires: Date.now() + 60_000, ...over,
});

test("the pay tier: buying or paying tools and questions, or a target that says pay; an ordinary step isn't", () => {
  for (const tool of ["STRIPE_CREATE_PAYMENT", "AMAZON_PLACE_ORDER", "checkout", "VENMO_SEND_MONEY", "PAYPAL_PAY"]) assert.equal(pays({ tool, prompt: "Go ahead?" }), true, tool);
  for (const prompt of ["Buy these AirPods for $179?", "Place the order on your PC?", "Pay Sam $20 with Venmo?", "Subscribe to Netflix?", "Check out the cart?"]) assert.equal(pays({ tool: "click", prompt }), true, prompt);
  assert.equal(pays({ tool: "click", prompt: "Click OK?", said: "pay" }), true, "the target can raise the tier");
  for (const prompt of ["Click Send in Mail?", "Here's a tip: open Settings?", "Wire up the dock?", "Reorder these tabs?"]) assert.equal(pays({ tool: "click", prompt }), false, prompt);
  assert.equal(pays({ tool: "REORDER_LIST", prompt: "Go?" }), false);
});

test("an ordinary remote yes is bound to the action the brain holds: changed args, prompt or target, or a late yes, are refused", async () => {
  const keys = new ApprovalKeys(memorySql());
  const held = step();
  const fields = await remoteConfirm(keys, held);
  assert.deepEqual(fields, { action: await actionHash(held) }, "no approve nonce for an ordinary step");
  assert.equal(await remoteYes(keys, { ...held, ...fields }, undefined, false), "ok");
  assert.equal(await remoteYes(keys, { ...held, ...fields, args: { x: 10, y: 21 } }, undefined, false), "refused");
  assert.equal(await remoteYes(keys, { ...held, ...fields, prompt: "Click OK?" }, undefined, false), "refused");
  assert.equal(await remoteYes(keys, { ...held, ...fields, target: "c".repeat(64) }, undefined, false), "refused");
  assert.equal(await remoteYes(keys, { ...held, ...fields }, undefined, false, held.expires + 1), "refused");
  assert.equal(await remoteYes(keys, { ...held, ...fields, args: { n: Infinity } }, undefined, false), "refused", "args JCS can't hash");
});

test("A-3: a pay-tier yes is the requester's approval key over the brain's own confirm, nonce, installs, expiry and action, once", async () => {
  const { keys, sign } = await trustedRequester();
  const held = step({ tool: "AMAZON_PLACE_ORDER", args: { cart: "c-9" }, prompt: "Place the order for $42 on your PC?" });
  const fields = await remoteConfirm(keys, held);
  const action = await actionHash(held);
  assert.deepEqual(fields, { action, approval: { nonce: fields.approval!.nonce, expires: held.expires, target, action } });
  const nonce = fields.approval!.nonce;
  const kept = { ...held, ...fields };
  const good = await sign(approveMessage("c1", nonce, requester, target, held.expires, action));
  assert.equal(await remoteYes(keys, kept, good, false), "approval_key_required", "APPROVAL_KEYS off refuses every pay-tier step");
  assert.equal(await remoteYes(keys, kept, await sign(approveMessage("c1", nonce, requester, target, held.expires, "f".repeat(64))), true), "refused", "signed over the client's action");
  const second = { ...held, ...(await remoteConfirm(keys, held)) };
  const late = held.expires + 60_000;
  assert.equal(await remoteYes(keys, second, await sign(approveMessage("c1", second.approval!.nonce, requester, target, late, action)), true), "refused", "signed over the client's expiry");
  const third = { ...held, ...(await remoteConfirm(keys, held)) };
  const signed = await sign(approveMessage("c1", third.approval!.nonce, requester, target, held.expires, action));
  assert.equal(await remoteYes(keys, { ...third, args: { cart: "c-10" } }, signed, true), "refused", "the args changed after the confirm");
  const fourth = { ...held, ...(await remoteConfirm(keys, held)) };
  const yes = await sign(approveMessage("c1", fourth.approval!.nonce, requester, target, held.expires, action));
  assert.equal(await remoteYes(keys, fourth, yes, true), "ok");
  assert.equal(await remoteYes(keys, fourth, yes, true), "refused", "the nonce is single-use");
});

test("a pay-tier step from a requester with no trusted key gets no nonce and needs an approval key", async () => {
  const keys = new ApprovalKeys(memorySql());
  const held = step({ prompt: "Buy it?" });
  const fields = await remoteConfirm(keys, held);
  assert.equal(fields.approval, undefined);
  assert.equal(await remoteYes(keys, { ...held, ...fields }, "AAAA", true), "approval_key_required");
});

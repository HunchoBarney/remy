import assert from "node:assert/strict";
import { test } from "node:test";
import { ApprovalKeys, approveMessage, actionHash } from "../src/approval-keys.ts";
import { cloudLabel, pays, remoteConfirm, type RemoteStep, remoteYes, remoteYesHome } from "../src/remote-approval.ts";
import { memorySql } from "./sqlite.ts";

const b64url = (data: ArrayBuffer) => Buffer.from(new Uint8Array(data)).toString("base64url");
const requester = "a".repeat(64);
const target = "b".repeat(64);
const home = "acct_x";

test("the remote-yes home list expires at UTC midnight and fails closed on malformed or duplicate entries", () => {
  const demo = "acct_" + "a".repeat(20);
  const other = "acct_" + "b".repeat(20);
  const before = Date.parse("2027-01-08T23:59:59Z");
  const expiry = Date.parse("2027-01-09T00:00:00Z");
  assert.equal(remoteYesHome(` ${other}, ${demo}@2027-01-09 `, demo, before), true);
  assert.equal(remoteYesHome(other, other, expiry), false, "every entry must expire");
  assert.equal(remoteYesHome(`${demo}@2027-01-09`, demo, expiry), false);
  for (const list of [undefined, "", "on", other, `${demo}@2027-02-30`, `${demo}@`, `${demo}@2027-01-09,${demo}`]) {
    assert.equal(remoteYesHome(list, demo, before), false, list);
  }
});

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
  confirm: "c1", requester, target, home, tool: "click", args: { x: 10, y: 20 }, prompt: "Click Send in Mail on your Mac?", app: "com.apple.mail", expires: Date.now() + 60_000, said: "send", ...over,
});

/** JARA-171's probe of the pay tier on #167: every one of these buys, books, bills or moves money. */
const PROBE: [string, string, Record<string, unknown>?][] = [
  ["mac__press", "Press Book now for the $412 flight to Denver?"],
  ["pc__click", "Click Reserve for the hotel, $180 a night?"],
  ["mac__click", "Click Renew for Adobe Creative Cloud?"],
  ["mac__click", "Click Upgrade to Pro ($20/month)?"],
  ["mac__click", "Click Place bid on eBay?"],
  ["mac__click", "Click Transfer $500 to savings?"],
  ["PAYPAL_CREATE_PAYOUT", "Send Alex $50?"],
  ["VENMO_SEND", "Send Alex $50?"],
  ["COINBASE_SEND_CRYPTO", "Send 0.1 BTC to this wallet?"],
  ["SQUARE_CREATE_REFUND", "Go ahead?", { payment_id: "p_1" }],
  ["STRIPE_CREATE_INVOICE", "Go ahead?", { customer: "cus_1" }],
  ["UBER_REQUEST_RIDE", "Go ahead?", { to: "SFO" }],
  ["DOORDASH_CREATE_DELIVERY", "Go ahead?", { store: "s_1" }],
  ["mac__click", "Click Place your order?"],
  ["mac__click", "Click Confirm purchase?"],
  ["pc__click", "Click Pay now?"],
  ["mac__click", "Click checkout?"],
  ["VENMO_SEND_MONEY", "Send $50 to Alex on Venmo?"],
  ["STRIPE_CREATE_PAYMENT_INTENT", "Go ahead?", { amount: 2000 }],
  ["pc__type_text", "Type into the gift amount field?", { text: "€25" }],
];

/** Pay steps the first fix still let through: a currency code or amount key in the args, other tool name shapes, a card number. */
const MORE: [string, string, Record<string, unknown>][] = [
  ["mac__click", "Click Confirm?", { amount: 50, currency: "USD" }],
  ["pc__click", "Approve the total of 49.99?", {}],
  ["sendPayment", "Confirm?", {}],
  ["stripe-create-charge", "Confirm?", {}],
  ["COMPOSIO_STRIPE_CREATE", "Go ahead?", {}],
  ["mac__type_text", "Type into the field?", { text: "4242 4242 4242 4242" }],
  ["mac__click", "Click Confirm?", { paymentMethod: "pm_1" }],
];

test("P-1: currency codes, amount keys, camelCase or kebab tool names, a toolkit anywhere in the name and a card number are pay", () => {
  for (const [tool, prompt, args] of MORE) assert.equal(pays({ tool, prompt, args, said: "other" }), true, `${tool}: ${prompt} ${JSON.stringify(args)}`);
});

test("P-1: the pay tier fails closed: all 20 of JARA-171's probe steps are pay, even when the target labels them send", () => {
  for (const [tool, prompt, args = { x: 1, y: 2 }] of PROBE) assert.equal(pays({ tool, prompt, args, said: "send" }), true, `${tool}: ${prompt}`);
});

test("the target's label: pay, a missing label or an unknown one is pay, and so is a requester over the hourly limit; send, delete and other keep an ordinary step ordinary", () => {
  const press = { tool: "click", args: { x: 1, y: 2 }, prompt: "Click Send in Mail?", app: "mail.exe" };
  assert.equal(pays({ ...press, said: "pay" }), true);
  assert.equal(pays(press), true, "no label from the target");
  assert.equal(pays({ ...press, said: "harmless" }), true, "a label the brain doesn't know");
  assert.equal(pays({ ...press, said: "send", overLimit: true }), true, "past REMOTE_CONSEQUENTIAL_PER_HOUR");
  for (const said of ["send", "delete", "other"]) assert.equal(pays({ ...press, said }), false, said);
  for (const prompt of ["Press Return in Terminal?", "Click Delete on the draft?", "Quit Safari?", "Reorder these tabs?"]) assert.equal(pays({ ...press, prompt, said: "other" }), false, prompt);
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

test("opaque browser input needs step-up; a send in known webmail does not", () => {
  const action = step({ tool: "computer", said: "other", prompt: "Press Continue?", app: "chrome.exe" });
  assert.equal(pays(action), true, "the address bar wasn't readable");
  assert.equal(pays({ ...action, app: "com.apple.Safari", host: "example.test" }), true);
  assert.equal(pays({ ...action, app: "", host: "example.test" }), true);
  assert.equal(pays({ ...action, app: "" }), true, "the target supplied neither app nor host");
  assert.equal(pays({ ...action, app: "custom.exe", host: "example.test" }), true, "a reported host counts even if the app name is unfamiliar");
  assert.equal(pays({ ...action, app: "custom.exe" }), true, "an unfamiliar executable is not proof of native context");
  assert.equal(pays({ ...action, app: "notepad.exe" }), false, "a positively recognized native context stays ordinary");
  assert.equal(pays({ ...action, app: "" }, true), false, "preflight can wait for the target's context before deciding");
  assert.equal(pays({ ...action, app: "", prompt: "Buy now?" }, true), true, "known payments still fail closed before dispatch");
  assert.equal(pays({ ...action, host: "mail.google.com" }), true, "the control is opaque even on webmail");
  const send = { ...action, said: "send", prompt: "Send the message to Sam?" };
  assert.equal(pays({ ...send, app: "mail.exe" }), false);
  assert.equal(pays({ ...send, host: "mail.google.com" }), false);
  assert.equal(pays({ ...send, host: "mail.google.com.example.test" }), true);
  assert.equal(pays({ ...send, host: "mail.google.com", prompt: "Send payment?" }), true);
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

test("R-1: a store as the target's front app or page host, a store named in the question or args, or a buy word in another language is pay", () => {
  const press = { tool: "press_key", args: { key: "return" }, prompt: "Press Return?", said: "send", app: "Terminal" };
  assert.equal(pays(press), false);
  for (const where of [{ app: "com.valvesoftware.steam" }, { host: "www.amazon.co.uk" }, { app: "App Store" }, { host: "apps.apple.com" }, { host: "www.etsy.com" }]) assert.equal(pays({ ...press, ...where }), true, JSON.stringify(where));
  for (const prompt of ["Press Return in the Amazon window?", "Confirm on the Steam window?", "Jetzt kaufen klicken?", "¿Hacer clic en Comprar?", "Cliquer sur Acheter ?", "「購入する」をクリックしますか?", "点击立即购买?", "Нажать «Купить»?"]) assert.equal(pays({ ...press, prompt }), true, prompt);
  assert.equal(pays({ ...press, args: { text: "ebay" } }), true, "a store named in the args");
  assert.equal(pays({ ...press, prompt: "Press Return in Terminal?", app: "Terminal" }), false);
});

test("R-3: the brain labels its own cloud steps: send, reply, post and invite are send; delete and archive are delete; money and commerce are pay; anything unmapped is pay", () => {
  for (const tool of ["GMAIL_SEND_EMAIL", "GMAIL_REPLY_TO_THREAD", "SLACK_POST_MESSAGE", "GOOGLECALENDAR_INVITE_ATTENDEES"]) assert.equal(cloudLabel(tool), "send", tool);
  for (const tool of ["GMAIL_DELETE_MESSAGE", "GMAIL_ARCHIVE_EMAIL", "NOTION_REMOVE_BLOCK"]) assert.equal(cloudLabel(tool), "delete", tool);
  for (const tool of ["STRIPE_CREATE_INVOICE", "SHOPIFY_CREATE_ORDER", "UBER_REQUEST_RIDE", "SPOTIFY_UPGRADE_PLAN", "NETFLIX_SUBSCRIBE", "GITHUB_SEND_PAYMENT"]) assert.equal(cloudLabel(tool), "pay", tool);
  assert.equal(cloudLabel("GOOGLECALENDAR_CREATE_EVENT"), "other");
  for (const tool of ["AWS_EC2_RUN_INSTANCES", "GOOGLE_CLOUD_CREATE_VM", "AZURE_CREATE_RESOURCE_GROUP", "VERCEL_CREATE_DEPLOYMENT", "CLOUDFLARE_CREATE_WORKER"]) assert.equal(cloudLabel(tool), "pay", `${tool} bills`);
  assert.equal(cloudLabel("VERCEL_DELETE_DEPLOYMENT"), "delete");
  for (const tool of ["GITHUB_MERGE_PULL_REQUEST", "SOMEAPP_DO_THING"]) assert.equal(cloudLabel(tool), "pay", `${tool} is unmapped`);
  assert.equal(pays({ tool: "GMAIL_SEND_EMAIL", args: { to: "sam@example.com", body: "See you at 6" }, prompt: "Send the email to Sam?", said: cloudLabel("GMAIL_SEND_EMAIL") }), false, "a Gmail send doesn't need Face ID");
});

test("R-1: a store written in camelCase, text in NFD or full width, and a long run of comma-separated digits", () => {
  const press = { tool: "press_key", args: { key: "return" }, prompt: "Press Return?", said: "send" };
  for (const app of ["eBay", "DoorDash", "iTunes", "StubHub", "SeatGeek", "GrubHub"]) assert.equal(pays({ ...press, app }), true, app);
  for (const prompt of ["Cliquer sur Re\u0301server ?", "\uff22\uff55\uff59 now?", "SATIN AL?"]) assert.equal(pays({ ...press, prompt }), true, prompt);
  const digits = "1,".repeat(8000);
  const started = performance.now();
  assert.equal(pays({ ...press, app: "Terminal", prompt: digits, args: { text: digits } }), false);
  assert.ok(performance.now() - started < 100, "linear in the prompt's length");
});

test("R-3: payroll, sponsorship, pledge, trade, fund, gift card and ad spend tools are pay, and a double underscore keeps the toolkit", () => {
  for (const tool of ["GUSTO_CREATE_PAYROLL", "GITHUB_CREATE_SPONSORSHIP", "PATREON_CREATE_PLEDGE", "ETRADE_CREATE_TRADE", "WALLET_ADD_FUNDS", "GIFTCARD_SEND_GIFT_CARD", "GOOGLEADS_CREATE_CAMPAIGN", "FACEBOOK_CREATE_AD", "LINKEDIN_UPDATE_BUDGET", "STRIPE__CREATE_PRODUCT"]) assert.equal(cloudLabel(tool), "pay", tool);
  for (const tool of ["GMAIL_SEND_EMAIL", "GMAIL_ADD_LABEL_TO_EMAIL", "GMAIL_CREATE_EMAIL_DRAFT", "GOOGLECALENDAR_CREATE_EVENT", "NOTION_ADD_PAGE_CONTENT"]) assert.notEqual(cloudLabel(tool), "pay", tool);
});

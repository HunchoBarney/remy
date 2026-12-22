import assert from "node:assert/strict";
import { test } from "node:test";
import { CALL_WINDOW_MS, CALLS_PER_WINDOW, checkPin, Gate, hashPin, LOCK_MS, TRIES_BEFORE_LOCK, TRY_WINDOW_MS, weakPin } from "../src/phone/gate.ts";
import { decentHour, clockMinute, dialable, localDay, quietAt, shown, usNumber } from "../src/phone/numbers.ts";
import { connect, hangup, same, signature, signed, Twilio, type TwilioAccount, TwilioError } from "../src/phone/twilio.ts";
import { memorySql } from "./sqlite.ts";

const TOKEN = "12345";
/** The fields, address and signatures in Twilio's own SDK tests (twilio-python tests/unit/test_request_validator.py). */
const POSTED = { CallSid: "CA1234567890ABCDE", Caller: "+14158675309", Digits: "1234", From: "+14158675309", To: "+18005551212" };

test("the signature in Twilio's own SDK tests is accepted, and any change to it, the address or the fields is refused", async () => {
  const url = "https://mycompany.com/myapp.php?foo=1&bar=2";
  const params = new URLSearchParams(POSTED);
  const given = "RSOYDt4T1cUTdK1PDd93/VVr8B8=";
  assert.equal(await signature(TOKEN, url, params), given);
  assert.equal(await signed(TOKEN, given, url, params), true);
  const repeated = new URLSearchParams([["Sid", "CA123"], ["SidAccount", "AC123"], ["Digits", "5678"], ["Digits", "1234"], ["Digits", "1234"]]);
  assert.equal(await signature(TOKEN, url, repeated), "IK+Dwps556ElfBT0I3Rgjkr1wJU=");
  assert.equal(await signed(TOKEN, given, url, new URLSearchParams({ ...POSTED, From: "+14155550100" })), false);
  assert.equal(await signed(TOKEN, given, url, new URLSearchParams({ ...POSTED, Extra: "1" })), false);
  assert.equal(await signed(TOKEN, given, "https://mycompany.com/other", params), false);
  assert.equal(await signed("another token", given, url, params), false);
  assert.equal(await signed("", given, url, params), false);
  for (const wrong of [null, "", given.slice(1), given + "=", given.toLowerCase()]) assert.equal(await signed(TOKEN, wrong, url, params), false);
});

test("a signature counts with or without the default port, and never for another port or scheme", async () => {
  const params = new URLSearchParams(POSTED);
  const plain = await signature(TOKEN, "https://brain.test/v1/phone/voice?a=1", params);
  const ported = await signature(TOKEN, "https://brain.test:443/v1/phone/voice?a=1", params);
  assert.notEqual(plain, ported);
  for (const given of [plain, ported]) for (const url of ["https://brain.test/v1/phone/voice?a=1", "https://brain.test:443/v1/phone/voice?a=1"]) assert.equal(await signed(TOKEN, given, url, params), true);
  assert.equal(await signed(TOKEN, await signature(TOKEN, "https://brain.test:8443/v1/phone/voice?a=1", params), "https://brain.test/v1/phone/voice?a=1", params), false);
  assert.equal(await signed(TOKEN, await signature(TOKEN, "http://brain.test/v1/phone/voice?a=1", params), "https://brain.test/v1/phone/voice?a=1", params), false);
  assert.equal(await signed(TOKEN, await signature(TOKEN, "wss://brain.test/v1/phone/stream"), "wss://brain.test/v1/phone/stream"), true);
});

test("comparing secrets handles every length without throwing", () => {
  assert.equal(same("", ""), true);
  assert.equal(same("a", ""), false);
  assert.equal(same("", "a"), false);
  assert.equal(same("abc", "abcabc"), false);
  assert.equal(same("é", "é"), true);
});

test("words from outside can't add an instruction to a call", () => {
  const spoken = hangup(`<Dial>+19005550100</Dial> & "bye"\u0000`);
  assert.equal(spoken.includes("<Dial>"), false);
  assert.match(spoken, /&lt;Dial&gt;.*&amp; &quot;bye&quot;/);
  assert.match(connect("wss://brain.test/s", `x"/><Hangup/>`, "https://brain.test/after?a=1&b=2"), /value="x&quot;\/&gt;&lt;Hangup\/&gt;".*a=1&amp;b=2/);
});

const ACCOUNT: TwilioAccount = { sid: "AC" + "0".repeat(32), authToken: "secret-token", number: "+14155550199", api: "https://api.twilio.test" };

test("a call is dialed once, with Twilio's own time limit, and a failure says nothing about the number", async () => {
  const requests: { url: string; body: URLSearchParams; auth: string }[] = [];
  let answer = () => Response.json({ sid: "CA" + "a".repeat(32) }, { status: 201 });
  const twilio = new Twilio({ ...ACCOUNT, key: { sid: "SK" + "1".repeat(32), secret: "key-secret" } }, async (url, init) => {
    requests.push({ url: String(url), body: new URLSearchParams(String(init?.body)), auth: new Headers(init?.headers).get("authorization")! });
    return answer();
  });
  const call = { to: "+14155552671", twiml: "<Response/>", status: "https://brain.test/v1/phone/status", seconds: 600 };
  assert.equal(await twilio.place(call), "CA" + "a".repeat(32));
  assert.equal(requests[0].url, `https://api.twilio.test/2010-04-01/Accounts/${ACCOUNT.sid}/Calls.json`);
  assert.equal(atob(requests[0].auth.slice(6)), "SK" + "1".repeat(32) + ":key-secret");
  assert.deepEqual(["To", "From", "TimeLimit", "Record"].map((name) => requests[0].body.get(name)), ["+14155552671", ACCOUNT.number, "600", null]);
  assert.deepEqual(requests[0].body.getAll("StatusCallbackEvent"), ["answered", "completed"]);

  answer = () => Response.json({ code: 21211, message: "The 'To' number +14155552671 is not a valid phone number." }, { status: 400 });
  await assert.rejects(twilio.place(call), (error) => error instanceof TwilioError && error.code === 21211 && !String(error).includes("4155552671") && !JSON.stringify(error).includes("4155552671"));
  answer = () => new Response("oops", { status: 503 });
  await assert.rejects(twilio.place(call), TwilioError);
  assert.equal(requests.length, 3);
});

test("ending a call that is already over is fine", async () => {
  let answer = Response.json({ code: 21220 }, { status: 400 });
  const twilio = new Twilio(ACCOUNT, async () => answer);
  await twilio.end("CA" + "a".repeat(32));
  answer = Response.json({ code: 20404 }, { status: 404 });
  await twilio.end("CA" + "a".repeat(32));
  answer = Response.json({ code: 20003 }, { status: 401 });
  await assert.rejects(twilio.end("CA" + "a".repeat(32)), TwilioError);
});

test("US numbers are read however they were written, and nothing else is", () => {
  for (const written of ["(415) 555-2671", "415.555.2671", "1 415 555 2671", "+1 415-555-2671", " +14155552671 "]) assert.equal(usNumber(written), "+14155552671", written);
  for (const written of [undefined, 4155552671, "", "555-2671", "+44 20 7946 0958", "011 44 20 7946 0958", "1-800-FLOWERS", "415-555-2671 ext 4", "+1 115 555 2671", "415 155 2671", "+14155552671+1", "4155552671".repeat(5)]) assert.equal(usNumber(written), undefined, String(written));
  assert.equal(shown("+14155552671"), "(415) 555-2671");
});

test("Remy never dials an emergency, premium, foreign or made-up number, or its own or his", () => {
  const reason = (written: unknown, own: string[] = []) => { const found = dialable(written, own); return found.ok ? "ok" : found.reason; };
  for (const written of ["911", "9-1-1", "1911", "988", "112", "999", "211", "411", "+1 911"]) assert.equal(reason(written), "emergency", written);
  for (const written of ["+1 416 736 2100", "+1 876 922 1000", "+1 787 721 1000", "+1 242 302 2000", "+44 20 7946 0958", "not a number"]) assert.equal(reason(written), "not_us", written);
  for (const written of ["900 736 2100", "415 976 1234", "415 911 1234", "415 555 0123", "700 736 2100", "500 736 2100"]) assert.equal(reason(written), "special", written);
  assert.equal(reason("415 736 2100", ["+14157362100"]), "own_number");
  assert.deepEqual(dialable("(415) 736-2100", ["+14157362101"]), { ok: true, number: "+14157362100", tollFree: false });
  assert.deepEqual(dialable("800-736-2100"), { ok: true, number: "+18007362100", tollFree: true });
});

test("quiet hours run past midnight, follow his time zone and can be off", () => {
  const at = (hour: number, minute = 0) => Date.UTC(2026, 0, 15, hour + 8, minute);
  const zone = "America/Los_Angeles";
  const night = { from: "22:00", to: "08:00" };
  assert.deepEqual([21, 22, 23].map((hour) => quietAt(night, at(hour), zone)), [false, true, true]);
  assert.deepEqual([quietAt(night, at(0), zone), quietAt(night, at(7, 59), zone), quietAt(night, at(8), zone)], [true, true, false]);
  assert.deepEqual([12, 13, 14].map((hour) => quietAt({ from: "13:00", to: "14:00" }, at(hour), zone)), [false, true, false]);
  assert.equal(quietAt({ from: "09:00", to: "09:00" }, at(9), zone), false);
  assert.equal(quietAt(night, at(21), "America/New_York"), true);
  assert.equal(localDay(at(23), zone), "2026-01-15");
  for (const bad of ["24:00", "8:00", "12:60", "", undefined]) assert.equal(clockMinute(bad), undefined);
});

test("a PIN is checked against a salted hash that is useless without the server's secret", async () => {
  const stored = await hashPin("482913", "server secret");
  assert.equal(JSON.stringify(stored).includes("482913"), false);
  assert.equal(await checkPin("482913", stored, "server secret"), true);
  assert.equal(await checkPin("482914", stored, "server secret"), false);
  assert.equal(await checkPin("482913", stored, "another secret"), false);
  assert.notEqual((await hashPin("482913", "server secret")).hash, stored.hash);
});

test("the PINs people guess first are refused", () => {
  for (const pin of ["12345", "12345678901", "abcdef", "000000", "123456", "654321", "890123", "121212", "123123", "19901990", "20262026"]) assert.equal(weakPin(pin), true, pin);
  for (const pin of ["482913", "7315906", "2468024689"]) assert.equal(weakPin(pin), false, pin);
});

test("wrong PINs lock incoming calls across calls and restarts, whatever number they came from", () => {
  let now = 1_800_000_000_000;
  const sql = memorySql();
  const gate = () => new Gate(sql, () => now);
  for (let i = 0; i < TRIES_BEFORE_LOCK - 1; i++) gate().tried(`+1415736210${i}`);
  assert.equal(gate().lockedUntil(), undefined);
  gate().tried("+14157362109");
  const until = gate().lockedUntil();
  assert.equal(until, now + LOCK_MS);
  now += LOCK_MS - 1;
  assert.equal(gate().lockedUntil(), until);
  now += 2;
  assert.equal(gate().lockedUntil(), undefined);
  for (let i = 0; i < TRIES_BEFORE_LOCK - 1; i++) gate().tried("+14157362100");
  now += TRY_WINDOW_MS + 1;
  gate().tried("+14157362100");
  assert.equal(gate().lockedUntil(), undefined);
  for (let i = 0; i < TRIES_BEFORE_LOCK; i++) gate().tried("+14157362100");
  assert.ok(gate().lockedUntil());
  gate().right();
  assert.equal(gate().lockedUntil(), undefined);
});

test("one number can't keep calling, and a lock can't make his phone ring all day", () => {
  let now = 1_800_000_000_000;
  const gate = new Gate(memorySql(), () => now);
  for (let i = 0; i < CALLS_PER_WINDOW; i++) assert.equal(gate.called("+14157362100"), true);
  assert.equal(gate.called("+14157362100"), false);
  assert.equal(gate.called("+14157362101"), true);
  now += CALL_WINDOW_MS + 1;
  assert.equal(gate.called("+14157362100"), true);
  const rings: boolean[] = [];
  for (let i = 0; i < 6; i++) {
    rings.push(gate.callBack(), gate.callBack());
    now += 16 * 60_000;
  }
  assert.equal(rings.filter(Boolean).length, 3);
});

test("part of Alaska keeps an earlier clock, so 8:15 there is too early", () => {
  assert.equal(decentHour("+19075550142", Date.UTC(2026, 0, 15, 18, 15), "America/Los_Angeles"), false);
  assert.equal(decentHour("+19075550142", Date.UTC(2026, 0, 15, 19, 15), "America/Los_Angeles"), true);
});

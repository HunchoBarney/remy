import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
// @ts-expect-error a plain script, without types
import { addStorage, brainURL, check, setUp, sign, turnOff } from "../scripts/phone-setup.mjs";
import { signature } from "../src/phone/twilio.ts";

const SID = "AC" + "1".repeat(32), TOKEN = "2".repeat(32), BASE = "https://brain.test", NUMBER = "+14155550100";
const READY = { number: NUMBER, voice: "ready", owner_number_set: false, pin_set: false, calls_for_you: false };

function world(options: { account?: Record<string, unknown>; numbers?: unknown[]; found?: unknown; status?: number; refuses?: boolean; garbled?: boolean; answers?: string[]; secrets?: string[] } = {}) {
  const said: string[] = [], puts: [string, string, string][] = [], connected: Record<string, string>[] = [];
  const answers = options.answers ?? [SID, TOKEN];
  const send = async (url: string, init: RequestInit) => {
    const { hostname, pathname } = new URL(url);
    if (hostname === "brain.test" && options.garbled) return new Response("<html>");
    if (hostname === "brain.test") return Response.json(options.found ?? READY, { status: options.status ?? 200 });
    if (new Headers(init.headers).get("authorization") !== `Basic ${btoa(`${SID}:${TOKEN}`)}`) return new Response("{}", { status: 401 });
    if (init.method === "POST" && options.refuses) return new Response("{}", { status: 500 });
    if (init.method === "POST") connected.push({ path: pathname, ...Object.fromEntries(new URLSearchParams(String(init.body))) });
    if (pathname.endsWith("IncomingPhoneNumbers.json")) return Response.json({ incoming_phone_numbers: options.numbers ?? [{ sid: "PN1", phone_number: NUMBER, capabilities: { voice: true }, voice_url: "https://demo.twilio.com/welcome/voice/" }] });
    return Response.json({ status: "active", type: "Full", ...options.account });
  };
  const run = (heard: (question: string) => void = () => {}) => setUp({
    wait: 0, base: BASE, send, say: (line: string) => said.push(line), list: async () => options.secrets ?? [],
    put: async (folder: string, name: string, value: string) => { puts.push([folder, name, value]); },
    ask: async (question: string, valid: (text: string) => true | string) => { heard(question); const answer = answers.shift()!; assert.equal(valid(answer), true); return answer; },
  });
  return { said, puts, connected, run, send };
}

test("the setup saves what the Brain needs, points the number at Remy and switches the phone on last", async () => {
  const { said, puts, connected, run } = world();
  await run();
  assert.deepEqual(puts.map(([folder, name]) => `${folder} ${name}`), [". TWILIO_ACCOUNT_SID", ". TWILIO_AUTH_TOKEN", ". TWILIO_NUMBER", ". PHONE_SECRET", "../jarvis-keys PHONE_LIVE", ". PHONE"]);
  assert.equal(puts.at(-2)![2], "on");
  assert.match(puts.at(-1)![2], /^on-\w+$/, "a new value each time, which drops what was waiting to dial from before");
  assert.ok(puts[3][2].length >= 32);
  assert.deepEqual(connected, [{ path: `/2010-04-01/Accounts/${SID}/IncomingPhoneNumbers/PN1.json`, VoiceUrl: `${BASE}/v1/phone/voice`, VoiceMethod: "POST", VoiceFallbackUrl: "", VoiceApplicationSid: "", TrunkSid: "", StatusCallback: `${BASE}/v1/phone/status`, StatusCallbackMethod: "POST" }]);
  assert.match(said.join("\n"), /\(415\) 555-0100 is ready[\s\S]*add your phone number, then choose a PIN/);
  for (const secret of [SID, TOKEN, puts[3][2]]) assert.equal(said.join().includes(secret), false);
});

test("running it again keeps his PIN working", async () => {
  const { puts, run } = world({ secrets: ["PHONE_SECRET"] });
  await run();
  assert.equal(puts.some(([, name]) => name === "PHONE_SECRET"), false);
});

test("a wrong token, a trial account or no number stops before anything is saved", async () => {
  for (const [options, why] of [[{ answers: [SID, "3".repeat(32)] }, /doesn't accept/], [{ account: { type: "Trial" } }, /trial account/], [{ account: { status: "suspended" } }, /suspended/],
    [{ numbers: [{ sid: "PN2", phone_number: "+442071838750", capabilities: { voice: true } }] }, /no US number/]] as const) {
    const { puts, connected, run } = world(options as never);
    await assert.rejects(() => run(), why);
    assert.equal(puts.length + connected.length, 0);
  }
});

test("a number that already answers with something else is replaced only after a yes", async () => {
  const numbers = [{ sid: "PN1", phone_number: NUMBER, capabilities: { voice: true }, voice_url: "https://shop.example/ivr" }];
  const no = world({ numbers, answers: [SID, TOKEN, "no"] });
  await no.run();
  assert.equal(no.puts.length + no.connected.length, 0);
  const yes = world({ numbers, answers: [SID, TOKEN, "yes"] });
  await yes.run();
  assert.equal(yes.connected.length, 1);
  for (const [set, name] of [[{ trunk_sid: "TK1" }, /SIP trunk/], [{ voice_application_sid: "AP1" }, /TwiML app/]] as const) {
    const asked: string[] = [];
    const routed = world({ numbers: [{ ...numbers[0], voice_url: "", ...set }], answers: [SID, TOKEN, "no"] });
    await routed.run((question) => asked.push(question));
    assert.match(asked.at(-1)!, name);
    assert.equal(routed.puts.length + routed.connected.length, 0);
  }
});

test("a phone that is being changed is off until everything fits, and stays off when a step fails", async () => {
  const again = world({ secrets: ["PHONE", "PHONE_SECRET"] });
  await again.run();
  assert.deepEqual([again.puts[0], again.puts.at(-1)!.slice(0, 2)], [[".", "PHONE", "off"], [".", "PHONE"]]);
  assert.match(again.puts.at(-1)![2], /^on-/);
  const failed = world({ secrets: ["PHONE", "PHONE_SECRET"], refuses: true });
  await assert.rejects(() => failed.run(), /Twilio answered 500\..* The phone is off\./);
  assert.equal(failed.puts.some(([, , value]) => value === "on"), false);
  const last = new Map(failed.puts.map(([folder, name, value]) => [`${folder} ${name}`, value]));
  assert.deepEqual([last.get(". PHONE"), last.get("../jarvis-keys PHONE_LIVE")], ["off", "off"]);
  const unready = world({ found: { ...READY, voice: "refused with 403" } });
  await unready.run();
  assert.deepEqual(unready.puts.slice(-2), [[".", "PHONE", "off"], ["../jarvis-keys", "PHONE_LIVE", "off"]]);
  assert.match(unready.said.join("\n"), /refuses live voice[\s\S]*The phone is off/);
  const garbled = world({ garbled: true });
  await garbled.run();
  assert.deepEqual(garbled.puts.slice(-2), [[".", "PHONE", "off"], ["../jarvis-keys", "PHONE_LIVE", "off"]]);
  const puts: string[] = [];
  await turnOff(async (folder: string, name: string, value: string) => { puts.push(`${folder} ${name} ${value}`); });
  assert.deepEqual(puts, [". PHONE off", "../jarvis-keys PHONE_LIVE off"]);
});

test("the check says what to do about each thing that would stop a call", async () => {
  const of = async (options: { found?: unknown; status?: number }) => (await check({ base: BASE, token: TOKEN, number: NUMBER, send: world(options).send })).problems.join();
  assert.equal(await of({}), "");
  assert.match(await of({ status: 404 }), /Deploy it/);
  assert.match(await of({ status: 403 }), /different Auth Token/);
  assert.match(await of({ found: { ...READY, voice: "refused with 403" } }), /developer tier/);
  assert.match(await of({ found: { ...READY, voice: "refused with 404" } }), /jarvis-keys doesn't have the phone's storage/);
  assert.match(await of({ found: { ...READY, number: "+14155550111" } }), /has \(415\) 555-0111/);
});

test("it signs as the Brain expects, and reads the Brain's address from its own settings", async () => {
  assert.equal(sign(TOKEN, `${BASE}/v1/phone/check`), await signature(TOKEN, `${BASE}/v1/phone/check`, new URLSearchParams()));
  assert.match(brainURL(), /^https:\/\/[^/]+$/);
});

const config = (folder: string) => readFileSync(new URL(`../${folder}/wrangler.toml`, import.meta.url), "utf8");
const classes = (toml: string) => ({
  bound: [...toml.matchAll(/^class_name = "(\w+)"/gm)].map(([, name]) => name),
  migrated: [...toml.matchAll(/^\[\[migrations\]\]\ntag = "([\w-]+)"\nnew_sqlite_classes = \["(\w+)"\]/gm)].map(([, tag, name]) => `${tag} ${name}`),
});

test("the Brain's own settings hold no phone storage, so a deploy can be rolled back until the phone is switched on", () => {
  assert.deepEqual(classes(config(".")), { bound: ["Home", "Directory"], migrated: ["v1 Home", "v2 Directory"] });
});

test("the first run adds the phone's storage to both Workers only after a yes, and the next one goes on", async () => {
  const files: Record<string, string> = { ".": config("."), "../jarvis-keys": config("../jarvis-keys") };
  const before = { ...files }, said: string[] = [];
  const run = (answer: string) => addStorage({ ask: async () => answer, say: (line: string) => said.push(line), read: (folder: string) => files[folder], write: (folder: string, toml: string) => { files[folder] = toml; } });
  assert.equal(await run("no"), false);
  assert.deepEqual(files, before);
  assert.equal(await run("yes"), false);
  assert.match(said.join("\n"), /can't roll either back[\s\S]*commit both files/);
  assert.deepEqual(classes(files["."]), { bound: ["Home", "Directory", "PhoneLine"], migrated: ["v1 Home", "v2 Directory", "phone-v1 PhoneLine"] });
  assert.equal(classes(files["../jarvis-keys"]).migrated.at(-1), "phone-v1 PhoneLive");
  const after = { ...files };
  assert.equal(await run("no"), true, "nothing left to ask");
  assert.deepEqual(files, after);
});

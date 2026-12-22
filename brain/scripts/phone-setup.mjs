#!/usr/bin/env node
// Switches on Remy's phone number (docs/phone.md). It asks for the Twilio details, checks them, puts them straight into
// the deployed Workers' secret stores, points the number at Remy and checks that a call would work. It prints no
// secret, writes none to disk and passes none as an argument. The first run adds the phone's storage to both Workers'
// wrangler.toml and stops there, since they have to be deployed with it. Run it from brain/:
//
//   node scripts/phone-setup.mjs          set everything up, or change the number or the token later
//   node scripts/phone-setup.mjs check    ask again whether a call would work
//   node scripts/phone-setup.mjs off      stop answering and making calls; every setting is kept
import { spawn } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const API = "https://api.twilio.com/2010-04-01";
const shown = (number) => number.replace(/^\+1(\d{3})(\d{3})(\d{4})$/, "($1) $2-$3");

export const brainURL = (toml = readFileSync(join(root, "wrangler.toml"), "utf8")) => /^BRAIN_URL\s*=\s*"([^"]+)"/m.exec(toml)[1].replace(/\/+$/, "");
export const sign = (token, url, params = {}) => createHmac("sha1", token).update(url + Object.keys(params).sort().map((name) => name + params[name]).join("")).digest("base64");

const STORAGE = { ".": ["PHONE_LINE", "PhoneLine"], "../jarvis-keys": ["PHONE_CALLS", "PhoneLive"] };
/** A Worker's wrangler.toml with the phone's storage in it, or unchanged when it's there already. It goes after the migrations of `toml` so Cloudflare runs it last. */
export function withStorage(toml, [name, className]) {
  if (toml.includes(`class_name = "${className}"`)) return toml;
  const last = [...toml.matchAll(/^\[\[migrations\]\]\n(?:[^\n[].*\n)*/gm)].at(-1);
  if (!last) throw new Error("This wrangler.toml has no migrations to add the phone's storage after.");
  const at = last.index + last[0].length;
  return `${toml.slice(0, at)}\n[[migrations]]\ntag = "phone-v1"\nnew_sqlite_classes = ["${className}"]\n\n[[durable_objects.bindings]]\nname = "${name}"\nclass_name = "${className}"\n${toml.slice(at)}`;
}

/** Adds the phone's storage to both Workers' settings. True when it was all there, so the setup can go on. */
export async function addStorage({ ask, say, read = (folder) => readFileSync(join(root, folder, "wrangler.toml"), "utf8"), write = (folder, toml) => writeFileSync(join(root, folder, "wrangler.toml"), toml) }) {
  const missing = Object.entries(STORAGE).map(([folder, storage]) => ({ folder, toml: read(folder), next: withStorage(read(folder), storage) })).filter(({ toml, next }) => toml !== next);
  if (!missing.length) return true;
  say("The phone needs its own storage in jarvis-keys and the Brain. Once they're deployed with it, Cloudflare can't roll either back to a version from before it. You can still switch the phone off, or deploy a newer version.");
  if (!/^yes$/i.test(await ask("Add it to both wrangler.toml files? (yes/no) ", (text) => /^(yes|no)$/i.test(text) || "Type yes or no."))) {
    say("Nothing was changed.");
    return false;
  }
  for (const { folder, next } of missing) write(folder, next);
  say("Added. Now commit both files, so later deploys keep the phone, deploy jarvis-keys and then the Brain, and run this again.");
  return false;
}

/** What Twilio says about the account and its numbers. Throws a sentence he can act on. */
export function twilio({ sid, token, send = fetch }) {
  const call = async (path, form) => {
    const reply = await send(`${API}/Accounts/${sid}${path}`, {
      method: form ? "POST" : "GET", headers: { authorization: `Basic ${Buffer.from(`${sid}:${token}`).toString("base64")}`, ...(form ? { "content-type": "application/x-www-form-urlencoded" } : {}) },
      ...(form ? { body: new URLSearchParams(form).toString() } : {}), signal: AbortSignal.timeout(15_000),
    });
    if (reply.status === 401) throw new Error("Twilio doesn't accept that Account SID and Auth Token together. Copy both again from console.twilio.com.");
    if (!reply.ok) throw new Error(`Twilio answered ${reply.status}. Try again in a minute.`);
    return reply.json();
  };
  return {
    async account() {
      const account = await call(".json");
      if (account.status !== "active") throw new Error(`This Twilio account is ${account.status}. Open console.twilio.com to see why.`);
      if (account.type === "Trial") throw new Error("This is a trial account, and Twilio blocks live audio on trials. Upgrade it at console.twilio.com, then run this again.");
    },
    async numbers() {
      const { incoming_phone_numbers: numbers } = await call("/IncomingPhoneNumbers.json?PageSize=50");
      const usable = numbers.filter((one) => one.capabilities?.voice && /^\+1\d{10}$/.test(one.phone_number));
      if (!usable.length) throw new Error("This account has no US number that takes calls. Buy a local one at console.twilio.com under Phone Numbers, then run this again.");
      return usable;
    },
    /** Points the number at Remy. A SIP trunk or app set on it would win over these addresses, so both are cleared. */
    connect: (number, base) => call(`/IncomingPhoneNumbers/${number}.json`, {
      VoiceUrl: `${base}/v1/phone/voice`, VoiceMethod: "POST", VoiceFallbackUrl: "", VoiceApplicationSid: "", TrunkSid: "", StatusCallback: `${base}/v1/phone/status`, StatusCallbackMethod: "POST",
    }),
  };
}

/** Asks the deployed Brain whether a call would work, signed as Twilio signs. Returns what is wrong, in order. */
export async function check({ base, token, number, send = fetch }) {
  const url = `${base}/v1/phone/check`;
  let reply;
  try { reply = await send(url, { method: "POST", headers: { "x-twilio-signature": sign(token, url), "content-type": "application/x-www-form-urlencoded" }, body: "", signal: AbortSignal.timeout(20_000) }); } catch {
    return { problems: ["Remy's Brain can't be reached. Check your connection and run the check again."] };
  }
  if (reply.status === 404) return { problems: ["The deployed Brain doesn't have the phone's storage or isn't switched on. Deploy it from this folder, then run this again."] };
  if (reply.status === 403) return { problems: ["The deployed Brain has a different Auth Token. Run this script again and paste the current one."] };
  if (!reply.ok) return { problems: [`The Brain answered ${reply.status}. Look at its logs.`] };
  const found = await reply.json().catch(() => undefined);
  if (!found) return { problems: ["The Brain's answer couldn't be read. Look at its logs."] };
  return { found, problems: [
    ...(number && found.number !== number ? [`The Brain has ${shown(found.number)}, not ${shown(number)}. Run this script again.`] : []),
    ...(found.voice === "ready" ? [] : [/refused with 404/.test(found.voice) ? "jarvis-keys doesn't have the phone's storage or isn't switched on. Deploy it from this folder, then run this script again."
      : /refused with (401|402|403|429)/.test(found.voice) ? "jarvis-keys refuses live voice to the Brain's own token. Put that install on the developer tier (jarvis-keys/README.md)."
      : `Remy's voice can't start (${found.voice}). Look at jarvis-keys' logs.`]),
  ], todo: [
    ...(found.owner_number_set ? [] : ["add your phone number"]), ...(found.pin_set ? [] : ["choose a PIN"]), ...(found.calls_for_you ? [] : ["turn on “Let Remy call businesses for me”, if you want it"]),
  ] };
}

/** Sets one secret of a Worker. The value goes in on stdin, so it's in no argument, file or history. */
const secret = (folder, name, value) => new Promise((done, fail) => {
  const child = spawn("npx", ["wrangler", "secret", "put", name], { cwd: join(root, folder), stdio: ["pipe", "ignore", "pipe"] });
  let wrong = "";
  child.stderr.on("data", (data) => { wrong += data; });
  child.on("error", fail);
  child.on("close", (code) => code === 0 ? done() : fail(new Error(`Cloudflare didn't take ${name}. ${/not (?:authenticated|logged in)/i.test(wrong) ? "Run `npx wrangler login` first." : "Run `npx wrangler secret list` here to see why."}`)));
  child.stdin.end(value);
});
const names = (folder) => new Promise((done, fail) => {
  const child = spawn("npx", ["wrangler", "secret", "list", "--format", "json"], { cwd: join(root, folder), stdio: ["ignore", "pipe", "ignore"] });
  let out = "";
  child.stdout.on("data", (data) => { out += data; });
  child.on("error", fail);
  child.on("close", (code) => { try { if (code) throw 0; done(JSON.parse(out.slice(out.indexOf("["))).map((one) => one.name)); } catch { fail(new Error("Cloudflare didn't list the Brain's secrets. Run `npx wrangler login`, then this again.")); } });
});

/** Stops answering and making calls, in the Brain first, and lets no voice session start. */
export async function turnOff(put = secret) {
  await put(".", "PHONE", "off");
  await put("../jarvis-keys", "PHONE_LIVE", "off");
}

/** Everything the setup does, in an order that switches the phone on only once the rest is in place. */
export async function setUp({ ask, say, base, send = fetch, put = secret, list = names, wait }) {
  const sid = await ask("Account SID (starts with AC): ", (text) => /^AC[0-9a-f]{32}$/.test(text) || "That isn't an Account SID. It's AC and 32 characters.");
  const token = await ask("Auth Token (hidden): ", (text) => /^[0-9a-f]{32}$/.test(text) || "That isn't an Auth Token. It's 32 characters.", true);
  const account = twilio({ sid, token, send });
  await account.account();
  const numbers = await account.numbers();
  numbers.forEach((one, at) => say(`  ${at + 1}. ${shown(one.phone_number)}`));
  const pick = numbers.length === 1 ? 1 : Number(await ask("Which number is Remy's? ", (text) => numbers[Number(text) - 1] ? true : `Type 1 to ${numbers.length}.`));
  const { sid: id, phone_number: number, voice_url: before, voice_application_sid: app, trunk_sid: trunk } = numbers[pick - 1];
  const other = trunk ? "a SIP trunk" : app ? "a TwiML app" : before && !before.startsWith(`${base}/`) && !/^https?:\/\/demo\.twilio\.com\//.test(before) ? URL.parse(before)?.host ?? "another address" : undefined;
  if (other) {
    const yes = await ask(`${shown(number)} already answers with something else (${other}). Replace it? (yes/no) `, (text) => /^(yes|no)$/i.test(text) || "Type yes or no.");
    if (!/^yes$/i.test(yes)) return say("Nothing was changed.");
  }
  say("Saving to Cloudflare…");
  const had = await list(".");
  // Changing a phone that is on: it stays off until every part fits together again.
  if (had.includes("PHONE")) await put(".", "PHONE", "off");
  await put(".", "TWILIO_ACCOUNT_SID", sid);
  await put(".", "TWILIO_AUTH_TOKEN", token);
  await put(".", "TWILIO_NUMBER", number);
  if (!had.includes("PHONE_SECRET")) await put(".", "PHONE_SECRET", randomBytes(32).toString("base64url"));
  try {
    await account.connect(id, base);
    await put("../jarvis-keys", "PHONE_LIVE", "on");
    // A new value each time, so nothing that was waiting to dial from before is dialed now.
    await put(".", "PHONE", `on-${Date.now().toString(36)}`);
  } catch (error) {
    const off = await turnOff(put).then(() => true, () => false);
    throw new Error(`${error.message} ${off ? "The phone is off." : "Remy couldn't switch the phone off either: run this script with `off`."} Run this again when that's fixed.`);
  }
  const result = await finish({ base, token, number, send, say, wait }).catch((error) => ({ problems: [error.message] }));
  if (result.problems.length) say(await turnOff(put).then(() => "The phone is off. Run this again when that's fixed.", () => "Remy couldn't switch the phone off: run this script with `off`."));
  return result;
}

async function finish({ base, token, number, send, say, tries = 6, wait = 5_000 }) {
  let result;
  for (let i = 0; i < tries; i++) {
    result = await check({ base, token, number, send });
    if (!result.problems.length) break;
    if (i < tries - 1) await new Promise((done) => setTimeout(done, wait));
  }
  for (const problem of result.problems) say(`✗ ${problem}`);
  if (result.problems.length) return result;
  say(`✓ ${shown(result.found.number)} is ready.`);
  if (result.todo.length) say(`Now open Remy, go to Settings → Phone, and ${result.todo.join(", then ")}.`);
  say("Then press “Call me now” there. That call is the real test.");
  return result;
}

function prompter() {
  const lines = createInterface({ input: process.stdin, output: process.stdout, terminal: process.stdin.isTTY });
  const ask = async (question, valid, hidden) => {
    for (;;) {
      const write = lines._writeToOutput;
      const answer = await new Promise((done) => {
        lines.question(question, done);
        if (hidden) lines._writeToOutput = () => {};
      });
      if (hidden) { lines._writeToOutput = write; process.stdout.write("\n"); }
      const verdict = valid(answer.trim());
      if (verdict === true) return answer.trim();
      console.log(verdict);
    }
  };
  return { ask, close: () => lines.close() };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { ask, close } = prompter();
  try {
    const base = brainURL();
    if (process.argv[2] === "off") {
      await turnOff();
      console.log("Remy's phone is off. Callers now reach nothing, and your number and settings are kept. Run this script again to switch it back on.");
    } else if (process.argv[2] === "check") {
      const token = await ask("Auth Token (hidden): ", (text) => text ? true : "Paste the token.", true);
      const result = await finish({ base, token, send: fetch, say: console.log, tries: 1 });
      process.exitCode = result.problems.length ? 1 : 0;
    } else if (await addStorage({ ask, say: console.log })) {
      const result = await setUp({ ask, say: console.log, base });
      process.exitCode = result?.problems?.length ? 1 : 0;
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  } finally { close(); }
}

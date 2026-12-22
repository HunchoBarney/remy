import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { after, before, test } from "node:test"
import { person } from "../lib/person.mjs"
import { storeModel } from "../lib/phone.mjs"
import { startRig } from "../rig.mjs"

/** Calls in the new app, which opens when the Brain has the shared threads. */
const HIM = "+14157362199", COLE = "+14157362150", MISSION = "+14157362151"
const sleep = (ms) => new Promise((done) => setTimeout(done, ms))
async function until(find, why, ms = 15_000) {
  for (const started = Date.now(); Date.now() - started < ms; await sleep(20)) if (find()) return find()
  throw new Error("never happened: " + why)
}

let rig, me, page
before(async () => {
  rig = await startRig({ connected: ["gmail", "googlecalendar"], core: true, phone: true })
  await until(() => rig.mac.features?.includes("core.v1") && rig.mac.features.includes("phone.v1"), "the connection")
  rig.mac.write({ type: "phone.set", id: "rig-" + randomUUID(), changes: { owner_number: HIM, pin: "482913", owner_name: "Sam Rivera", callback_number: HIM, calls_for_you: true } })
  me = await person(rig)
  page = me.page
  page.setDefaultTimeout(8_000)
  await me.sees("Design review", 20_000)
})
after(async () => { await me?.close(); await rig?.stop() })
const card = () => page.getByRole("group", { name: /^Phone call: / })
const line = () => page.getByRole("region", { name: "Phone calls" })
const area = (name) => page.getByRole("button", { name, exact: true }).first().click()
/** He asks from Home's own box, which opens a thread. */
async function asks(text) {
  await page.keyboard.press("Meta+n")
  const box = page.getByRole("textbox", { name: "Ask Remy" }).last()
  await box.fill(text)
  // Right after launch the box is there before Remy is, and nothing can be sent.
  await page.getByRole("main").getByRole("button", { name: "Remy" }).waitFor()
  await box.press("Enter")
}

test("he asks for a store to be called, watches it from any page, answers what they ask, and gets the result in his thread", async () => {
  storeModel(rig, [
    { after: /seventy nine dollars/, tool: "ask_him", args: { question: "They have three at $79. Hold one until six?" } },
    { after: /Yes please, under Sam/, tool: "finish", args: { outcome: "answered", summary: "They have three DeWalt 20V chargers at $79 and are holding one until 6 PM under Sam.", follow_ups: [] } },
  ])
  const starting = rig.phone.live.next(30_000)
  await asks("Call Cole Hardware on 4th and see if they have a DeWalt 20V charger")
  await card().getByText(/^Calling in 0:0/).waitFor()
  await card().getByText("(415) 736-2150").waitFor()
  await card().getByText("“I'm calling to ask if you have a DeWalt 20V charger in stock.”").waitFor()
  await me.shot("next-calling")
  await area("Mail")
  await line().getByText(/Calling in 0:0/).first().waitFor()
  await line().getByRole("button", { name: /^Cancel the call to Cole Hardware/ }).waitFor()
  await me.shot("next-mail-calling")
  const voice = await starting
  voice.hears("Yes, three of them, seventy nine dollars, want me to hold one?")
  await line().getByRole("button", { name: /Needs your answer$/ }).waitFor()
  await line().getByRole("button", { name: /^Hang up on Cole Hardware/ }).waitFor()
  await area("Home")
  await card().getByText("They have three at $79. Hold one until six?").waitFor()
  assert.equal(await line().count(), 0, "the card is enough where it shows")
  await me.shot("next-question")
  await card().getByRole("textbox").fill("Yes please, under Sam")
  await page.keyboard.press("Enter")
  voice.hears("Got it, held till six for Sam")
  await rig.phone.twilio.last(COLE).over
  await page.getByRole("log", { name: "Conversation" }).getByText(/are holding one until 6 PM under Sam/).waitFor({ timeout: 20_000 })
  await me.shot("next-result")
  assert.deepEqual(me.errors, [])
})

test("Cancel in the countdown means no call", async () => {
  storeModel(rig, [], { who: "Mission Tools", number: "(415) 736-2151" })
  const placed = rig.phone.twilio.placed.length
  await asks("Call Mission Tools and see if they have a DeWalt 20V charger")
  await card().getByText(/^Calling in 0:0/).waitFor()
  await card().getByRole("button", { name: "Cancel" }).click()
  await card().getByRole("button", { name: "Cancel" }).waitFor({ state: "detached" })
  await sleep(9_000)
  assert.equal(rig.phone.twilio.placed.length, placed)
})

for (const [how, press] of [
  ["Hang up on the card", () => card().getByRole("button", { name: "Hang up" }).click()],
  ["Hang up on another page", async () => { await area("Mail"); await line().getByRole("button", { name: /^Hang up on/ }).click() }],
  ["Stop everything", () => page.keyboard.press("Meta+.")],
]) test(`${how} ends a call that is going`, async () => {
  const [who, number] = how === "Hang up on the card" ? ["Cole Hardware", COLE] : ["Mission Tools", MISSION]
  storeModel(rig, [], { who, number })
  const starting = rig.phone.live.next(30_000)
  await asks(`Call ${who} and see if they have a DeWalt 20V charger`)
  await card().getByRole("button", { name: "Call now" }).click()
  await starting
  await card().getByText("On the phone", { exact: true }).waitFor()
  // Home ignores a second press on the same spot within half a second, so a double-click on "Call now" doesn't hang up.
  await sleep(600)
  await press()
  await Promise.race([rig.phone.twilio.last(number).over, sleep(8_000).then(() => { throw new Error("the call went on") })])
  await line().waitFor({ state: "detached" })
  await card().getByRole("button", { name: "Hang up" }).waitFor({ state: "detached" })
  assert.deepEqual(me.errors, [])
})

import assert from "node:assert/strict"
import { after, before, test } from "node:test"
import { person } from "../lib/person.mjs"
import { storeModel } from "../lib/phone.mjs"
import { startRig } from "../rig.mjs"

const HIM = "(415) 736-2199", PIN = "482913"
const sleep = (ms) => new Promise((done) => setTimeout(done, ms))
async function until(find, why, ms = 15_000) {
  for (const started = Date.now(); Date.now() - started < ms; await sleep(20)) if (find()) return find()
  throw new Error("never happened: " + why)
}
let rig, me, page
before(async () => {
  rig = await startRig({ connected: ["gmail", "googlecalendar"], phone: true })
  me = await person(rig)
  page = me.page
  page.setDefaultTimeout(8_000)
  await me.sees("Design review", 20_000)
})
after(async () => { await me?.close(); await rig?.stop() })
const field = async (open, fill) => {
  await page.getByRole("button", { name: open }).click()
  await fill()
  await page.getByRole("dialog").getByRole("button", { name: "Save" }).click()
  await page.getByRole("dialog").waitFor({ state: "hidden" })
}

test("he sets up the phone in Settings, and Remy calls him from there", async () => {
  await me.go("Settings")
  await page.getByRole("button", { name: "Phone", exact: true }).click()
  await me.shot("phone-setup")
  await me.sees("Remy refuses every call until you add your number and a PIN")
  await field("Your number: add", () => page.getByLabel("Your number", { exact: true }).last().fill("4157362199"))
  await field("Set PIN", async () => {
    await page.getByLabel("New PIN", { exact: true }).fill(PIN)
    await page.getByLabel("New PIN again").fill(PIN)
  })
  await field("Name Remy gives: add", () => page.getByLabel("Name Remy gives", { exact: true }).last().fill("Sam Rivera"))
  await field("Callback number: add", () => page.getByLabel("Callback number", { exact: true }).last().fill("4157362199"))
  await page.getByRole("switch", { name: "Let Remy call businesses for me" }).click()
  await page.getByRole("switch", { name: "Let Remy call businesses for me", checked: true }).waitFor()
  await me.sees(HIM)
  await me.shot("phone-settings")
  const voice = rig.phone.live.next()
  await me.click("Call me now")
  const call = await until(() => rig.phone.twilio.last("+14157362199"), "his phone to ring")
  await call.connected()
  assert.match(call.said, /it's Remy/)
  await sleep(300)
  call.type(PIN)
  await voice
  await call.hangUp()
  assert.deepEqual(me.errors, [])
})

const hour = Number(new Date().toLocaleString("en-US", { timeZone: "America/Los_Angeles", hour: "numeric", hourCycle: "h23" }))
test("he asks for a store to be called, watches it, answers what they ask, and reads the result", { skip: (hour < 9 || hour >= 20) && "Remy only calls stores from 9 to 8 in San Francisco" }, async () => {
  storeModel(rig, [
    { after: /seventy nine dollars/, tool: "ask_him", args: { question: "They have three at $79. Hold one until six?" } },
    { after: /Yes please, under Sam/, tool: "finish", args: { outcome: "answered", summary: "They have three DeWalt 20V chargers at $79 and are holding one until 6 PM under Sam.", follow_ups: ["Pick it up before 6 PM"] } },
  ])
  await me.go("Chat")
  const starting = rig.phone.live.next(30_000)
  await me.ask("Call Cole Hardware on 4th and see if they have a DeWalt 20V charger")
  await me.sees("“I'm calling to ask if you have a DeWalt 20V charger in stock.”")
  await me.sees("To find out: In stock? Price? Can they hold one?")
  await me.sees(/Calling in 0:0/)
  await me.shot("chat-calling")
  await me.go("Tasks")
  await page.getByRole("region", { name: "Phone calls" }).getByText("(415) 736-2150").waitFor()
  await me.shot("tasks-calling")
  const voice = await starting
  voice.hears("Yes, three of them, seventy nine dollars, want me to hold one?")
  await me.sees(/Needs your answer/)
  await me.go("Chat")
  await me.sees("They have three at $79. Hold one until six?")
  await me.shot("chat-question")
  await page.getByRole("main").getByRole("textbox").first().fill("Yes please, under Sam")
  await page.keyboard.press("Enter")
  const call = rig.phone.twilio.last("+14157362150")
  voice.hears("Got it, held till six for Sam")
  await call.over
  await me.sees(/are holding one until 6 PM under Sam/, 20_000)
  await me.sees("Pick it up before 6 PM")
  await me.shot("chat-result")
  assert.deepEqual(me.errors, [])
})

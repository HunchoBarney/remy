import assert from "node:assert/strict"
import { after, before, describe, test } from "node:test"
import { setClock } from "../lib/clock.mjs"
import { person } from "../lib/person.mjs"
import { startRig } from "../rig.mjs"

before(setClock)

/** Receipts are off in today's wrangler.toml. voice-receipts.test.mjs runs the same journeys with them on. */
const receipts = process.env.REMY_RIG_RECEIPTS === "on"
describe(receipts ? "with request receipts" : "as the Brain ships", () => {
let rig, me
const mic = () => me.page.getByRole("button", { name: "Talk to Remy" })
const off = () => me.page.getByRole("button", { name: "Stop talking" })
/** The click is over before the Mac has heard of it, so he can speak once Home shows the microphone open. */
const open = async () => { await mic().click(); await off().waitFor() }
const until = async (check, wait = 10_000) => { for (const from = Date.now(); Date.now() - from < wait;) { if (await check()) return true; await new Promise((done) => setTimeout(done, 30)) } return false }
before(async () => { rig = await startRig({ connected: ["gmail", "googlecalendar"], talk: true, brainVars: receipts ? { REQUEST_RECEIPTS: "on", PC_SIGN_IN: "on" } : {} }); me = await person(rig); await me.go("Chat") })
after(async () => { await me?.close(); await rig?.stop() })

test("he presses the button, asks out loud, and the answer is read out and lands in the same chat", async () => {
  await open()
  const turn = await rig.mac.speak("What's on my calendar tomorrow?")
  assert.match(turn.answer, /Lunch with Jordan/)
  assert.ok(turn.aloud)
  await me.sees(/Lunch with Jordan/)
  await me.shot("voice-answer")
})

test("asking for an email out loud puts up a card; a spoken yes sends nothing and a tap sends it once", async () => {
  const asked = await rig.mac.speak("Reply to Dana saying Both changes are fine, please send it")
  assert.equal(asked.state, "confirm")
  for (const yes of ["yes", "yes, send it", "go ahead"]) assert.match((await rig.mac.speak(yes)).answer, /needs a tap/)
  assert.equal(rig.services.outbox.length, 0)
  await me.shot("voice-card")
  await me.page.getByRole("button", { name: /^(Send|Yes|Send it|Reply)$/ }).first().click()
  assert.ok(await until(() => rig.services.outbox.length > 0))
  await new Promise((done) => setTimeout(done, 1500))
  assert.deepEqual(rig.services.outbox.map(({ to }) => to), ["dana@acme.co"])
})

test("a typed yes begun for one card doesn't send the one that took its place; begun again, it sends what he sees", async () => {
  const before = rig.services.outbox.length
  const email = async (words) => assert.equal((await rig.mac.speak(`Reply to Dana saying ${words}, please send it`)).state, "confirm")
  await email("Lunch works")
  await me.page.getByRole("textbox", { name: "Ask Remy" }).or(me.page.getByPlaceholder("Ask Remy")).first().fill("ye")
  await email("Dinner works")
  assert.match((await me.ask("yes")).text, /needs a tap/)
  await new Promise((done) => setTimeout(done, 1000))
  assert.equal(rig.services.outbox.length, before)
  const again = await me.ask("yes")
  if (receipts) {
    assert.match(again.text, /confirmation card/, "with receipts on, every yes is a tap")
    await me.page.getByRole("button", { name: /^(Send|Yes|Send it|Reply)$/ }).first().click()
  }
  assert.ok(await until(() => rig.services.outbox.length > before))
  assert.deepEqual(rig.services.outbox.slice(before).map(({ body }) => /Dinner works/.test(body)), [true])
})

test("closing the microphone leaves the work going, and its answer lands in the chat unread", async () => {
  const clear = rig.fault("GMAIL_FETCH_EMAILS", { delay: 2500 })
  const pending = rig.mac.speak("Find the parking permit email")
  await until(() => rig.mac.said.at(-1).text.startsWith("Find"))
  await new Promise((done) => setTimeout(done, 1200))
  await off().click()
  const turn = await pending
  clear()
  assert.equal(turn.aloud, false)
  assert.match(turn.answer, /permit/i)
  await me.sees(/Find the parking permit email/)
  await mic().waitFor()
})

test("“stop that” stops the work he typed", async () => {
  const clear = rig.fault("GMAIL_FETCH_EMAILS", { delay: 6000 })
  const typed = me.ask("Find the parking permit email").catch((error) => error)
  await until(() => rig.mac.frames.some(({ to, message }) => to === "brain" && message.via === "typed"))
  await new Promise((done) => setTimeout(done, 1500))
  await open()
  const from = Date.now()
  const turn = await rig.mac.speak("stop that")
  assert.match(turn.answer, /stop/i)
  assert.ok(Date.now() - from < 5000, "stopping waits for nothing")
  assert.ok(await until(() => ![...rig.mac.runs.values()].some((run) => run.state === "running"), 15_000), "nothing is left looking busy")
  clear()
  await typed
})

test("losing the connection while he waits gets a plain answer, and talking works again after", async () => {
  if (!rig.mac.talking) await open()
  const clear = rig.fault("GMAIL_FETCH_EMAILS", { delay: 4000 })
  const pending = rig.mac.speak("Find the parking permit email", { wait: 70_000 })
  await until(() => rig.mac.said.at(-1).answer === undefined && rig.mac.frames.at(-1))
  await new Promise((done) => setTimeout(done, 1200))
  rig.mac.setOnline(false)
  await new Promise((done) => setTimeout(done, 1500))
  rig.mac.setOnline(true)
  const turn = await pending
  clear()
  assert.ok(turn.answer, "he isn't left waiting in silence")
  assert.ok(await until(() => rig.mac.talks))
  assert.match((await rig.mac.speak("What's on my calendar tomorrow?")).answer, /Lunch with Jordan/)
})

test("small talk Live answered is in the chat after a restart, beside what he typed", async () => {
  assert.ok(rig.mac.chats("How are you today?", "Good, thanks. Ready when you are."))
  await me.sees("Ready when you are.")
  await rig.restart()
  await me.reopen()
  // The page that was open while Remy was away may have asked it for something.
  me.errors.splice(0, me.errors.length, ...me.errors.filter((error) => !error.includes("ERR_CONNECTION_REFUSED")))
  await me.go("Chat")
  await me.sees("Ready when you are.")
  await me.sees("Find the parking permit email")
})

test("how long each spoken turn took, with a model that answers at once", (t) => {
  for (const { text, ms, state } of rig.mac.said) t.diagnostic(`${ms} ms  ${state}  ${text}`)
  assert.equal(rig.mac.features.includes("request.receipts.v1"), receipts)
  assert.deepEqual(me.errors, [])
})
})

if (!receipts) for (const [name, options] of [["today's Mac", {}], ["a Brain with voice off", { talk: true, brainVars: { APP_VOICE: "off" } }]]) {
  test("no talk button, and nothing said aloud, with " + name, async () => {
    const plain = await startRig({ connected: ["googlecalendar"], ...options })
    const other = await person(plain)
    try {
      await other.go("Chat")
      assert.match((await other.ask("What's on my calendar tomorrow?")).text, /Lunch with Jordan/)
      assert.equal(await other.page.getByRole("button", { name: "Talk to Remy" }).count(), 0)
    } finally { await other.close(); await plain.stop() }
  })
}

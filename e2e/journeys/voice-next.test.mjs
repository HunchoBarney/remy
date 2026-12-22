import assert from "node:assert/strict"
import { after, before, test } from "node:test"
import { person } from "../lib/person.mjs"
import { startRig } from "../rig.mjs"

/** Talking in the new app, where work is in threads. */
let rig, me
const until = async (what, look, wait = 10_000) => { for (const from = Date.now(); Date.now() - from < wait;) { const found = await look(); if (found) return found; await new Promise((done) => setTimeout(done, 30)) } assert.fail(what) }
const get = (query) => rig.mac.ask({ type: "core.get", query })
const threads = async () => (await get({ op: "list", kind: "thread" })).changes.map(({ object }) => object)
const said = async (id) => (await get({ op: "read", kind: "thread", id })).events.flatMap(({ body }) => (body.type === "message" ? [[body.from, body.text]] : []))
const mic = () => me.page.getByRole("button", { name: "Talk to Remy" }).first()
const pill = () => me.page.getByRole("group", { name: "Microphone open" })
const area = (name) => me.page.getByRole("navigation", { name: "Areas" }).getByRole("button", { name, exact: true }).click()

before(async () => { rig = await startRig({ core: true, connected: ["gmail", "googlecalendar"], talk: true, keysVars: { RESPONSES_PER_MINUTE: "600" } }); me = await person(rig); await mic().waitFor() })
after(async () => { await me?.close(); await rig?.stop() })

test("what he says on Home starts a conversation that opens in front of him, and the answer is read out", async () => {
  await mic().click()
  await pill().waitFor()
  const turn = await rig.mac.speak("What's on my calendar tomorrow?")
  assert.match(turn.answer, /Lunch with Jordan/)
  assert.ok(turn.aloud)
  await me.sees(/Lunch with Jordan/)
  assert.deepEqual((await threads()).map(({ title }) => title), ["What's on my calendar tomorrow?"])
  await me.shot("voice-next-answer")
})

test("what he says next goes on in the conversation he is looking at", async () => {
  await rig.mac.speak("Find the parking permit email")
  const [one, ...more] = await threads()
  assert.equal(more.length, 0)
  assert.deepEqual((await said(one.id)).filter(([from]) => from === "me").map(([, text]) => text), ["What's on my calendar tomorrow?", "Find the parking permit email"])
})

test("an email waits for his tap: a spoken yes sends nothing, and a tap sends it once", async () => {
  assert.match((await rig.mac.speak("Reply to Dana saying Both changes are fine, please send it")).answer, /needs your tap first/)
  for (const yes of ["yes", "yes, send it", "go ahead"]) assert.match((await rig.mac.speak(yes)).answer, /needs a tap/)
  assert.equal(rig.services.outbox.length, 0)
  await me.shot("voice-next-card")
  await me.page.getByRole("main").getByRole("button", { name: /^(Send|Yes|Send it|Reply)$/ }).first().click()
  await until("the email never went", () => rig.services.outbox.length > 0)
  await new Promise((done) => setTimeout(done, 1500))
  assert.deepEqual(rig.services.outbox.map(({ to }) => to), ["dana@acme.co"])
})

test("with the Dock open his words go there and he stays where he is, and closing the microphone works from any area", async () => {
  await area("Calendar")
  await pill().waitFor()
  await me.page.getByTitle("Remy (⌘J)").click()
  const before = (await threads()).length
  assert.match((await rig.mac.speak("What's on my calendar tomorrow?")).answer, /Lunch with Jordan/)
  await me.page.getByRole("complementary", { name: "Remy" }).getByText(/Lunch with Jordan/).first().waitFor()
  assert.equal((await threads()).length, before + 1)
  await me.shot("voice-next-dock")
  await me.page.getByRole("button", { name: "Close microphone" }).click()
  await pill().waitFor({ state: "detached" })
  assert.equal(rig.mac.talking, false)
})

test("closing the microphone before the page hears of a new conversation doesn't send his next words there", async () => {
  await me.page.getByTitle("Remy (⌘J)").click()
  await me.page.getByRole("complementary", { name: "Remy" }).waitFor({ state: "detached" })
  const before = (await threads()).map(({ id }) => id)
  const send = rig.mac.send.bind(rig.mac), late = []
  rig.mac.send = (message) => (message.type === "core.changed" ? late.push(message) : send(message))
  rig.mac.talk("listening")
  await pill().waitFor()
  await rig.mac.speak("What's on my calendar tomorrow?")
  await me.page.getByRole("button", { name: "Close microphone" }).click()
  await pill().waitFor({ state: "detached" })
  rig.mac.send = send
  late.forEach(send)
  rig.mac.talk("listening")
  await pill().waitFor()
  await rig.mac.speak("Find the parking permit email")
  assert.equal((await threads()).filter(({ id }) => !before.includes(id)).length, 2)
})

test("with the window closed, each talk is a new conversation, and what he says in it stays there", async () => {
  await me.page.getByRole("button", { name: "Close microphone" }).click()
  await pill().waitFor({ state: "detached" })
  const errors = me.errors
  await me.close()
  await until("the page never closed", () => !rig.mac.pages.size)
  const before = (await threads()).map(({ id }) => id)
  const fresh = async () => (await threads()).filter(({ id }) => !before.includes(id))
  rig.mac.talk("listening")
  await rig.mac.speak("What's on my calendar tomorrow?")
  rig.mac.talk("standby")
  assert.equal((await fresh()).length, 1)
  rig.mac.talk("listening")
  await rig.mac.speak("Find the parking permit email")
  assert.equal((await fresh()).length, 2)
  me = await person(rig)
  await me.sees(/parking permit/i)
  await rig.mac.speak("What's on my calendar tomorrow?")
  assert.equal((await fresh()).length, 2)
  assert.deepEqual(errors, [])
})

test("nothing in the page broke", () => assert.deepEqual(me.errors, []))

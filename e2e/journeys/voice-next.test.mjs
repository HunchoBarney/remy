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

/** Where the page last said his words go. */
const aim = () => rig.mac.pageFrames.findLast(({ to, message }) => to === "mac" && message.type === "core.watch" && message.talk !== undefined)?.message.talk
const since = async (before) => (await threads()).filter(({ id }) => !before.includes(id))
const his = async (id) => (await said(id)).filter(([from]) => from === "me").map(([, text]) => text)

test("a conversation from an earlier talk that arrives late doesn't take what he says in the next one", async () => {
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
  rig.mac.talk("listening")
  await pill().waitFor()
  rig.mac.send = send
  late.forEach(send)
  await new Promise((done) => setTimeout(done, 300))
  await rig.mac.speak("Find the parking permit email")
  assert.equal((await since(before)).length, 2)
  rig.mac.talk("standby")
})

test("with the window closed, each talk is a new conversation, which opens with the window and goes on there", async () => {
  await pill().waitFor({ state: "detached" })
  const errors = [...me.errors]
  await me.close()
  await until("the page never closed", () => !rig.mac.pages.size)
  const before = (await threads()).map(({ id }) => id)
  rig.mac.talk("listening")
  await rig.mac.speak("What's on my calendar tomorrow?")
  rig.mac.talk("standby")
  assert.equal((await since(before)).length, 1)
  rig.mac.talk("listening")
  await rig.mac.speak("Find the parking permit email")
  const now = (await since(before)).find(({ title }) => /parking permit/.test(title))
  me = await person(rig)
  await pill().waitFor()
  await until("the conversation he is in never opened", () => aim() === now.id)
  await rig.mac.speak("What's on my calendar tomorrow?")
  assert.equal((await since(before)).length, 2)
  assert.deepEqual(await his(now.id), ["Find the parking permit email", "What's on my calendar tomorrow?"])
  rig.mac.talk("standby")
  assert.deepEqual(errors, [])
})

test("a talk that starts as the window opens doesn't go on in the last one", async () => {
  for (const first of ["the talk", "the page"]) {
    const errors = [...me.errors]
    await me.close()
    await until("the page never closed", () => !rig.mac.pages.size)
    const before = (await threads()).map(({ id }) => id)
    if (first === "the talk") {
      rig.mac.talk("listening")
      me = await person(rig)
      await pill().waitFor()
      await new Promise((done) => setTimeout(done, 300))
      await rig.mac.speak("Find the parking permit email")
    } else {
      const hello = rig.mac.hello.bind(rig.mac)
      let held
      rig.mac.hello = () => { held = true }
      const opening = person(rig)
      await until("the page never started", () => held)
      rig.mac.talk("listening")
      await rig.mac.speak("Find the parking permit email")
      rig.mac.hello = hello
      hello()
      me = await opening
      await pill().waitFor()
    }
    const [now, ...more] = await since(before)
    assert.equal(more.length, 0, first)
    await until("the conversation he is in never opened", () => aim() === now.id)
    rig.mac.talk("standby")
    assert.deepEqual(errors, [])
  }
})

test("what he says while the connection is down goes to the conversation he is looking at", async () => {
  rig.mac.talk("listening")
  await pill().waitFor()
  await rig.mac.speak("What's on my calendar tomorrow?")
  const first = (await threads()).find(({ id }) => id === aim())
  const words = (await his(first.id)).length
  const before = (await threads()).map(({ id }) => id)
  rig.mac.setOnline(false)
  await until("the connection never dropped", () => !rig.mac.features)
  await area("Calendar")
  await until("the page never said he moved", () => aim() === null)
  const answer = rig.mac.speak("Find the parking permit email")
  await new Promise((done) => setTimeout(done, 500))
  rig.mac.setOnline(true)
  await answer
  const [now, ...more] = await since(before)
  assert.equal(more.length, 0)
  assert.equal((await his(first.id)).length, words)
  await until("the new conversation never opened", () => aim() === now.id)
  rig.mac.talk("standby")
})

test("coming back to where he was while the connection is down counts too", async () => {
  const there = aim(), words = (await his(there)).length
  await area("Calendar")
  await until("the page never said he moved", () => aim() === null)
  const before = (await threads()).map(({ id }) => id)
  rig.mac.talk("listening")
  await pill().waitFor()
  rig.mac.setOnline(false)
  await until("the connection never dropped", () => !rig.mac.features)
  await area("Home")
  await until("the page never said he moved", () => aim() === there)
  const answer = rig.mac.speak("What's on my calendar tomorrow?")
  await new Promise((done) => setTimeout(done, 500))
  await area("Calendar")
  await until("the page never said he came back", () => aim() === null)
  rig.mac.setOnline(true)
  await answer
  await rig.mac.speak("Find the parking permit email")
  assert.equal((await his(there)).length, words + 1)
  assert.equal((await since(before)).length, 1)
  rig.mac.talk("standby")
})

test("nothing in the page broke", () => assert.deepEqual(me.errors, []))

import assert from "node:assert/strict"
import { after, before, test } from "node:test"
import { person } from "../lib/person.mjs"
import { startRig } from "../rig.mjs"

/** Talking in the new app while the connection to the Brain drops. */
let rig, me
const until = async (what, look, wait = 10_000) => { for (const from = Date.now(); Date.now() - from < wait;) { const found = await look(); if (found) return found; await new Promise((done) => setTimeout(done, 30)) } assert.fail(what) }
const get = (query) => rig.mac.ask({ type: "core.get", query })
const threads = async () => (await get({ op: "list", kind: "thread" })).changes.map(({ object }) => object)
const said = async (id) => (await get({ op: "read", kind: "thread", id })).events.flatMap(({ body }) => (body.type === "message" ? [[body.from, body.text]] : []))
const pill = () => me.page.getByRole("group", { name: "Microphone open" })
const area = (name) => me.page.getByRole("navigation", { name: "Areas" }).getByRole("button", { name, exact: true }).click()
/** Where the page last said his words go. */
const aim = () => rig.mac.pageFrames.findLast(({ to, message }) => to === "mac" && message.type === "core.watch" && message.talk !== undefined)?.message.talk
const since = async (before) => (await threads()).filter(({ id }) => !before.includes(id))
const his = async (id) => (await said(id)).filter(([from]) => from === "me").map(([, text]) => text)

before(async () => { rig = await startRig({ core: true, connected: ["gmail", "googlecalendar"], talk: true, keysVars: { RESPONSES_PER_MINUTE: "600" } }); me = await person(rig) })
after(async () => { await me?.close(); await rig?.stop() })

test("what he says while the connection is down goes to the conversation he is looking at", async () => {
  rig.mac.talk("listening")
  await pill().waitFor()
  await rig.mac.speak("What's on my calendar tomorrow?")
  const first = await until("the conversation never opened", aim)
  const words = (await his(first)).length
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
  assert.equal((await his(first)).length, words)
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

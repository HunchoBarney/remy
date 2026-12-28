import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { after, before, test } from "node:test"
import { person } from "../lib/person.mjs"
import { addPc } from "../lib/runner.mjs"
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
const aimed = () => rig.mac.pageFrames.findLast(({ to, message }) => to === "mac" && message.type === "core.watch" && message.talk !== undefined)?.message
const aim = () => aimed()?.talk
const since = async (before) => (await threads()).filter(({ id }) => !before.includes(id))
const his = async (id) => (await said(id)).filter(([from]) => from === "me").map(([, text]) => text)
/** A conversation in front of him, with the last talk over. */
const conversation = async () => {
  await pill().waitFor({ state: "hidden" })
  if (!aim()) await area("Home")
  return until("no conversation opened", aim)
}
/** Until the Mac holds this many things he said while it has no connection. */
const holds = (count) => until("the Mac never held his words", () => rig.mac.held.size === count)
/** Holds what the page says to the Mac, as a busy page would, until `release`. */
const holdPage = async () => {
  const path = "**/native/remy?*", waiting = []
  let release
  const released = new Promise((done) => { release = done })
  await me.page.route(path, (route) => { const sent = released.then(() => route.continue()); waiting.push(sent); return sent })
  return { release: async () => { release(); await Promise.all(waiting); await me.page.unroute(path) } }
}

before(async () => { rig = await startRig({ core: true, connected: ["gmail", "googlecalendar"], talk: true, brainVars: { RUNNERS: "on" }, keysVars: { RESPONSES_PER_MINUTE: "600" } }); me = await person(rig); await me.page.getByRole("button", { name: "Talk to Remy" }).first().waitFor() })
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
  await holds(1)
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
  await holds(1)
  await area("Calendar")
  await until("the page never said he came back", () => aim() === null)
  rig.mac.setOnline(true)
  await answer
  await rig.mac.speak("Find the parking permit email")
  assert.equal((await his(there)).length, words + 1)
  assert.equal((await since(before)).length, 1)
  rig.mac.talk("standby")
})

test("what he says before the page hears the connection is back goes where he is looking now", async () => {
  const there = await conversation()
  await area("Calendar")
  await until("the page never said he moved", () => aim() === null)
  const words = (await his(there)).length, before = (await threads()).map(({ id }) => id)
  rig.mac.talk("listening")
  await pill().waitFor()
  rig.mac.setOnline(false)
  await until("the connection never dropped", () => !rig.mac.features)
  const held = []
  for (const [place, text] of [["Home", "What's on my calendar tomorrow?"], ["Calendar", "Find the parking permit email"], ["Home", "What's on my calendar today?"]]) {
    await area(place)
    await until("the page never said he moved", () => (aim() === null) === (place === "Calendar"))
    held.push(rig.mac.speak(text))
    await holds(held.length)
  }
  await area("Calendar")
  await until("the page never said he moved", () => aim() === null)
  const slow = await holdPage()
  rig.mac.setOnline(true)
  await Promise.all(held)
  await rig.mac.speak("What's the weather tomorrow?")
  await rig.mac.speak("And on Friday?")
  assert.deepEqual((await his(there)).slice(words), ["What's on my calendar tomorrow?", "What's on my calendar today?"])
  const made = await Promise.all((await since(before)).map(({ id }) => his(id)))
  assert.deepEqual(made.sort(), [["Find the parking permit email"], ["What's the weather tomorrow?", "And on Friday?"]])
  await slow.release()
  await until("the new conversation never opened", aim)
  rig.mac.talk("standby")
})

test("a second drop that loses where he went doesn't send his next words to where he was", async () => {
  const there = await conversation()
  const words = (await his(there)).length, before = (await threads()).map(({ id }) => id)
  rig.mac.talk("listening")
  await pill().waitFor()
  await until("the brain never heard where he is", () => aim() === there && rig.mac.frames.some(({ to, message }) => to === "mac" && message.id === aimed().id))
  rig.mac.setOnline(false)
  await until("the connection never dropped", () => !rig.mac.features)
  await area("Calendar")
  await until("the page never said he moved", () => aim() === null)
  const { write } = rig.mac, lost = []
  rig.mac.write = function (message) { return message.type === "core.watch" ? lost.push(message) : write.call(this, message) }
  rig.mac.setOnline(true)
  await until("the page never said it again", () => lost.length)
  rig.mac.setOnline(false)
  await until("the connection never dropped", () => !rig.mac.features)
  delete rig.mac.write
  const answer = rig.mac.speak("What's on my calendar tomorrow?")
  await holds(1)
  rig.mac.setOnline(true)
  await answer
  assert.equal((await his(there)).length, words)
  assert.deepEqual(await Promise.all((await since(before)).map(({ id }) => his(id))), [["What's on my calendar tomorrow?"]])
  await until("the new conversation never opened", aim)
  rig.mac.talk("standby")
})

test("what he says next goes on in the conversation his held words began, also once the page has said again where he is", async () => {
  await conversation()
  await area("Calendar")
  await until("the page never said he moved", () => aim() === null)
  const before = (await threads()).map(({ id }) => id)
  rig.mac.talk("listening")
  await pill().waitFor()
  rig.mac.setOnline(false)
  await until("the connection never dropped", () => !rig.mac.features)
  await area("Home")
  await area("Calendar")
  await until("the page never said he came back", () => aim() === null)
  const first = rig.mac.speak("Find the parking permit email")
  await holds(1)
  const { id } = aimed(), { send } = rig.mac
  // The page hasn't heard which conversation his words began.
  rig.mac.send = function (message) { return send.call(this, message.type === "voice" ? { ...message, said: [] } : message) }
  rig.mac.setOnline(true)
  await until("the page never said it again", () => aimed().id !== id)
  assert.equal(aim(), null)
  await rig.mac.speak("What's on my calendar today?")
  await first
  assert.deepEqual(await Promise.all((await since(before)).map(({ id }) => his(id))), [["Find the parking permit email", "What's on my calendar today?"]])
  delete rig.mac.send
  rig.mac.talk("listening")
  await until("the new conversation never opened", aim)
  rig.mac.talk("standby")
})

test("a conversation he moved on from while the connection was down doesn't take him back", async () => {
  const there = await conversation()
  await area("Calendar")
  await until("the page never said he moved", () => aim() === null)
  const words = (await his(there)).length, before = (await threads()).map(({ id }) => id)
  rig.mac.talk("listening")
  await pill().waitFor()
  rig.mac.setOnline(false)
  await until("the connection never dropped", () => !rig.mac.features)
  await area("Home")
  await area("Calendar")
  await until("the page never said he came back", () => aim() === null)
  const held = rig.mac.speak("Find the parking permit email")
  await holds(1)
  await area("Home")
  await until("the page never said he moved", () => aim() === there)
  rig.mac.setOnline(true)
  await held
  await rig.mac.speak("What's on my calendar tomorrow?")
  await rig.mac.speak("What's on my calendar today?")
  assert.deepEqual((await his(there)).slice(words), ["What's on my calendar tomorrow?", "What's on my calendar today?"])
  assert.deepEqual(await Promise.all((await since(before)).map(({ id }) => his(id))), [["Find the parking permit email"]])
  assert.equal(aim(), there)
  rig.mac.talk("standby")
})

test("a Stop he says as the connection drops, for work on a PC that is offline, is never called done", async () => {
  const pc = await addPc(rig, "Studio PC")
  const refused = await rig.mac.ask({ type: "core.change", key: randomUUID(), command: { op: "thread.create", title: "Rename the seed job", text: "Rename the seed job", runner: pc.id } })
  assert.equal(refused.code, "refused")
  assert.equal(pc.started.length, 0)
  const made = await rig.cloud.priorRun(rig.account, pc.id, "Rename the seed job")
  const run = async () => (await get({ op: "list", kind: "run" })).changes.map(({ object }) => object).find(({ thread }) => thread === made)
  await until("it never started", async () => (await run()).state === "running")
  await area("Home")
  await me.page.getByRole("button", { name: /Rename the seed job/ }).first().click()
  await until("the conversation never opened", () => aim() === made)
  pc.close()
  await until("the PC still online", async () => (await get({ op: "list", kind: "runner" })).changes.find(({ object }) => object.id === pc.id)?.object.online === false)
  rig.mac.talk("listening")
  await pill().waitFor()
  const stop = rig.mac.speak("Stop")
  await until("he never stopped it", async () => (await run()).stopping)
  rig.mac.setOnline(false)
  await until("the connection never dropped", () => !rig.mac.features)
  // Longer than the Brain waits for the PC, so its first answer reaches nobody.
  await new Promise((done) => setTimeout(done, 3_000))
  rig.mac.setOnline(true)
  assert.match((await stop).answer, /hasn't said that it has, so it may still be going/)
  const { state, stopping } = await run()
  assert.deepEqual({ state, stopping }, { state: "running", stopping: true })
  rig.mac.talk("standby")
})

test("nothing in the page broke", () => assert.deepEqual(me.errors, []))

import assert from "node:assert/strict"
import { after, before, test } from "node:test"
import { person } from "../lib/person.mjs"
import { startRig } from "../rig.mjs"

let rig, me
before(async () => {
  rig = await startRig({ connected: ["gmail", "googlecalendar"] })
  me = await person(rig)
  me.page.setDefaultTimeout(8_000)
  await me.sees("Design review", 20_000)
  await me.go("Chat")
})
after(async () => { await me?.close(); await rig?.stop() })
const settle = (ms) => new Promise((done) => setTimeout(done, ms))
const conversation = () => me.page.getByRole("main").innerText()

test("a list in an answer is shown as a list", async () => {
  rig.model.override = () => "Two things tomorrow:\n\n- Lunch with Jordan\n- Investor update"
  try {
    await me.ask("What matters tomorrow?")
    await me.sees(/Investor update/)
    assert.match(await conversation(), /\n\W*Investor update/)
  } finally { rig.model.override = undefined }
})

test("what Remy used is named in plain words", async () => {
  await me.ask("What's on my calendar tomorrow?")
  await settle(500)
  assert.doesNotMatch(await conversation(), /[A-Z]{4,}_[A-Z_]{4,}/)
})

test("while Remy works, the conversation shows it and offers Stop", async () => {
  rig.model.thinks = 6_000
  try {
    const answer = me.ask("Plan tomorrow", { wait: 60_000 })
    await settle(3_000)
    const stop = await me.page.getByRole("main").getByRole("button", { name: /stop/i }).count()
    await answer
    assert.ok(stop > 0, "no Stop in the conversation 3 s after asking")
  } finally { rig.model.thinks = 900 }
})

test("the words of an answer reach the page as they are written, then its turn replaces them", async () => {
  const from = rig.mac.pageFrames.length
  const { turn } = await me.ask("Plan tomorrow")
  const frames = rig.mac.pageFrames.slice(from).filter(({ to }) => to === "page").map(({ message }) => message)
  const asked = rig.mac.pageFrames.slice(from).find(({ to, message }) => to === "mac" && message.type === "request").message.id
  const words = frames.filter(({ type }) => type === "reply.partial")
  assert.ok(words.length > 2, words.length + " partial frames")
  assert.deepEqual([...new Set(words.map(({ id }) => id))], [asked])
  for (const { text } of words) assert.ok((turn.markdown ?? turn.text).startsWith(text), text)
  assert.ok(frames.findLastIndex(({ type }) => type === "reply.partial") < frames.findIndex((one) => one.turn?.id === turn.id))
})

test("a to-do added in Chat can be read back and ticked off in Chat", async () => {
  await me.ask("Add water the plants to my to-do list")
  assert.match((await me.ask("What's on my to-do list?")).text, /Water the plants/i)
  assert.match((await me.ask("Mark water the plants as done")).text, /Checked off .Water the plants./i)
  assert.doesNotMatch((await me.ask("What's left on my to-do list?")).text, /Water the plants/i)
})

test("Wi-Fi dropping for two seconds doesn't lose the answer", { todo: "The Brain stops a Mac's request as soon as its connection closes" }, async () => {
  rig.model.thinks = 4_000
  try {
    const answer = me.ask("Plan tomorrow", { wait: 60_000 })
    await settle(2_500)
    rig.mac.setOnline(false)
    await settle(2_000)
    rig.mac.setOnline(true)
    assert.match((await answer).text, /Lunch with Jordan/)
  } finally { rig.model.thinks = 900; await settle(6_000) }
})

test("nothing in the page broke", () => assert.deepEqual(me.errors, []))

test("a question about an app that isn't connected offers to connect it", { todo: "Chat can only say to go to Settings" }, async () => {
  await me.close()
  await rig.stop()
  rig = await startRig({ connected: ["gmail"] })
  me = await person(rig)
  await me.go("Chat")
  assert.match((await me.ask("What's on my calendar tomorrow?")).text, /isn't connected/)
  await me.page.getByRole("main").getByRole("button", { name: /Connect/ }).first().waitFor({ timeout: 4_000 })
})

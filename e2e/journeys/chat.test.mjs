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

test("Wi-Fi dropping for two seconds doesn't lose the answer", async () => {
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

for (const [when, off] of [["while Wi-Fi was off", 4_000], ["after Wi-Fi came back", 500]]) {
  test("an answer finished " + when + " is in Chat, and nobody is said to have stopped it", async () => {
    const said = "Board call at four, " + when + "."
    const question = "When is the board call, " + when + "?"
    rig.model.override = () => said
    rig.model.thinks = 2_500
    try {
      const asked = me.ask(question, { wait: 60_000 })
      await settle(1_000)
      rig.mac.setOnline(false)
      await settle(off)
      rig.mac.setOnline(true)
      assert.equal((await asked).text, said)
      await me.sees(said, 15_000)
      assert.equal((await conversation()).split(said).length, 2, "the answer is there once")
      assert.equal((await conversation()).split(question).length, 2, "the question is there once")
      assert.doesNotMatch(await conversation(), /I stopped|lost its connection/)
    } finally { rig.model.override = undefined; rig.model.thinks = 900 }
  })
}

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

test("with receipts on, a dropped connection costs neither the answer nor a second question", async () => {
  await me.close()
  await rig.stop()
  rig = await startRig({ connected: ["gmail", "googlecalendar"], brainVars: { REQUEST_RECEIPTS: "on", PC_SIGN_IN: "on" } })
  me = await person(rig)
  await me.go("Chat")
  assert.ok(rig.mac.features.includes("request.receipts.v1"))
  rig.model.override = () => "Board call at four."
  rig.model.thinks = 1_500
  const answer = me.ask("When is the board call?", { wait: 60_000 })
  await settle(700)
  rig.mac.setOnline(false)
  await settle(4_000)
  rig.mac.setOnline(true)
  assert.equal((await answer).text, "Board call at four.")
  await me.sees("Board call at four.")
  const said = await conversation()
  assert.equal(said.split("When is the board call?").length, 2, "the question is there once")
  assert.equal(said.split("Board call at four.").length, 2, "the answer is there once")
  assert.doesNotMatch(said, /I stopped|lost its connection/)
})

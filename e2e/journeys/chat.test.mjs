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

test("asking six things at once gets six answers, the last ones after waiting their turn", async () => {
  const from = rig.mac.frames.length
  const box = me.page.getByRole("textbox", { name: "Ask Remy" }).or(me.page.getByPlaceholder("Ask Remy")).first()
  let working = 0, most = 0
  const until = async (look) => { for (let tries = 0; tries < 100 && !await look(); tries++) await settle(10) }
  const { respond } = rig.model
  /** Chat's own calls, streamed or not: the check of an answer asks for JSON. */
  const asks = (body) => JSON.stringify(body.input).includes("Research topic number") && body.text?.format?.type !== "json_schema"
  rig.model.respond = async (body) => {
    if (!asks(body)) return respond(body)
    most = Math.max(most, ++working)
    try { return await respond(body) } finally { working-- }
  }
  rig.model.thinks = 3_000
  rig.model.override = (body) => asks(body) ? "Answered" : undefined
  try {
    for (let n = 1; n <= 6; n++) { await box.fill("Research topic number " + n); await me.page.keyboard.press("Enter"); await until(async () => !await box.inputValue()) }
    const heard = (type) => rig.mac.frames.slice(from).filter(({ to, message }) => to === "mac" && message.type === type).map(({ message }) => message)
    for (let tries = 0; heard("reply").length < 6 && tries < 200; tries++) await settle(100)
    assert.deepEqual(heard("reply").map(({ text }) => text), Array(6).fill("Answered"))
    assert.equal(new Set(heard("status").filter(({ state }) => state === "queued").map(({ id }) => id)).size, 2)
    assert.ok(most <= 4, most + " at once")
  } finally { Object.assign(rig.model, { respond, thinks: 900, override: undefined }) }
})

test("nothing in the page broke", () => assert.deepEqual(me.errors, []))

test("a question about an app that isn't connected offers to connect it, then goes on by itself", async () => {
  await me.close()
  await rig.stop()
  rig = await startRig({ connected: ["gmail"] })
  me = await person(rig)
  await me.go("Chat")
  assert.match((await me.ask("What's on my calendar tomorrow?")).text, /isn't connected/)
  await me.page.getByRole("main").getByRole("button", { name: "Connect Google Calendar" }).click({ timeout: 4_000 })
  for (let tries = 0; !rig.opened.length && tries < 100; tries++) await settle(50)
  await me.signInPage()
  await me.sees("I connected Google Calendar. Go on with what I asked: “What's on my calendar tomorrow?”", 20_000)
  await me.sees(/Lunch with Jordan/, 20_000)
})

for (const receipts of [false, true]) test("a dropped connection costs neither the answer nor a second question " + (receipts ? "with receipts on" : "as it ships"), async (t) => {
  await me.close()
  await rig.stop()
  rig = await startRig({ connected: ["gmail", "googlecalendar"], brainVars: receipts ? { REQUEST_RECEIPTS: "on", PC_SIGN_IN: "on" } : {} })
  me = await person(rig)
  await me.go("Chat")
  const { mac } = rig
  assert.equal(mac.features.includes("request.receipts.v1"), receipts)
  const question = "When is the board call?"
  const reply = "Board call at four."
  rig.model.override = () => reply

  const from = mac.frames.length, fromPage = mac.pageFrames.length
  const finalAnswer = (message) => message.type === "turn" && message.turn.who === "remy" && message.turn.text === reply
    || message.type === "reply" && message.text === reply
  const cut = Promise.withResolvers()
  const handle = mac.handle
  let droppedSocket, droppedAt, recoveredAt
  t.mock.method(mac, "handle", function (message) {
    if (!finalAnswer(message)) return handle.call(this, message)
    if (!droppedSocket) {
      droppedSocket = this.socket
      droppedAt = this.frames.length - from - 1
      droppedSocket.once("close", cut.resolve)
      return this.setOnline(false)
    }
    if (this.socket === droppedSocket) return
    recoveredAt ??= this.frames.length - from - 1
    return handle.call(this, message)
  })

  const answer = me.ask(question, { wait: 60_000 })
  try {
    await Promise.race([cut.promise, answer.then(({ text }) => {
      assert.equal(text, reply)
      assert.fail("Chat finished before the simulated drop")
    })])
    assert.ok(!mac.pageFrames.slice(fromPage).some(({ to, message }) => to === "page" && finalAnswer(message)), "the original answer never reached Chat")
  } finally {
    mac.setOnline(true)
  }
  assert.equal((await answer).text, reply)
  await me.sees(reply)
  const said = await conversation()
  assert.equal(said.split(question).length, 2, "the question is there once")
  assert.equal(said.split(reply).length, 2, "the answer is there once")
  assert.doesNotMatch(said, /I stopped|lost its connection/)

  const sent = (message) => message.type === "request" && message.text === question
  assert.equal(mac.pageFrames.slice(fromPage).filter(({ to, message }) => to === "mac" && sent(message)).length, 1, "Chat submitted once")
  const frames = mac.frames.slice(from)
  const requests = frames.filter(({ to, message }) => to === "brain" && sent(message))
  assert.equal(requests.length, 1, "the Mac sent the question once")
  assert.ok(frames.indexOf(requests[0]) < droppedAt, "the question was sent before the cut")
  const { id } = requests[0].message
  const recovery = frames.findIndex(({ to, message }, at) => at > droppedAt && to === "brain" && (receipts
    ? message.type === "request.status" && message.request === id
    : message.type === "request.resume" && message.id === id))
  assert.ok(recovery > droppedAt && recovery < recoveredAt, "the same answer came back through recovery on a new connection")
})

for (const receipts of [false, true]) test("the Brain dying in the middle of a question " + (receipts ? "with request receipts on" : "as it ships") + " is said in Chat, and one press asks it again", async () => {
  await me.close()
  await rig.stop()
  rig = await startRig({ connected: ["gmail", "googlecalendar"], brainVars: receipts ? { REQUEST_RECEIPTS: "on", PC_SIGN_IN: "on" } : {} })
  me = await person(rig)
  await me.go("Chat")
  rig.model.override = () => "Board call at four."
  rig.model.thinks = 20_000
  const cut = me.ask("When is the board call?", { wait: 60_000 })
  for (const until = Date.now() + 20_000; !rig.model.requests.some(({ body }) => JSON.stringify(body.input).includes("When is the board call?")); await settle(50)) assert.ok(Date.now() < until, "the question never reached the model")
  rig.model.thinks = 900
  await rig.cloud.crash()
  assert.equal((await cut).text, "I restarted before I could answer “When is the board call?”.")
  const again = me.page.getByRole("main").getByRole("button", { name: "Ask again" })
  await again.waitFor()
  assert.doesNotMatch(await conversation(), /I stopped|lost its connection/)
  assert.equal(await me.page.getByLabel("Remy is working").count(), 0)
  await me.shot("cut-off" + (receipts ? "-receipts" : ""))
  await again.click()
  await me.sees("Board call at four.", 20_000)
  await again.waitFor({ state: "detached" })
  assert.equal((await conversation()).split("I restarted before").length, 2, "said once")
})

test("the Brain dying with a card up says it wasn't sent, and dying during the send says to check", async () => {
  rig.model.override = undefined
  await me.ask("Reply to Dana saying Both changes are fine, please send it")
  await rig.cloud.crash()
  await me.sees(/I lost the card for “Reply to Dana.*”\. It wasn’t approved, so nothing on it was sent or changed\./, 20_000)
  assert.equal(rig.services.outbox.length, 0)
  await me.shot("cut-off-card")

  const clear = rig.fault("GMAIL_REPLY_TO_THREAD", { delay: 20_000 })
  const from = rig.mac.frames.length
  await me.ask("Reply to Dana saying Lunch works, please send it")
  const card = rig.mac.frames.slice(from).find(({ message }) => message.type === "confirm").message
  rig.mac.write({ type: "confirm.answer", id: card.id, yes: true, source: "tap" })
  await settle(1_500)
  clear()
  await rig.cloud.crash()
  await me.sees(/while I was working on “Reply to Dana saying Lunch works.*A change may already have gone through, so check before asking again\./, 20_000)
  await me.shot("cut-off-change")
})

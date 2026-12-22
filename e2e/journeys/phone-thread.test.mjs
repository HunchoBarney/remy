import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { after, before, test } from "node:test"
import { storeModel } from "../lib/phone.mjs"
import { startRig } from "../rig.mjs"

const HIM = "+14157362199", STORE = "+14157362150"
const sleep = (ms) => new Promise((done) => setTimeout(done, ms))
async function until(find, why, ms = 15_000) {
  for (const started = Date.now(); Date.now() - started < ms; await sleep(50)) {
    const found = await find()
    if (found) return found
  }
  throw new Error("never happened: " + why)
}
const hour = Number(new Date().toLocaleString("en-US", { timeZone: "America/Los_Angeles", hour: "numeric", hourCycle: "h23" }))
const closed = (hour < 9 || hour >= 20) && "Remy only calls stores from 9 to 8 in San Francisco"

let rig
const brain = (type) => rig.mac.frames.flatMap((frame) => frame.to === "mac" && frame.message.type === type ? [frame.message] : [])
const get = (query) => rig.mac.ask({ type: "core.get", query })
const change = (command) => rig.mac.ask({ type: "core.change", key: randomUUID(), command })
const read = async (id) => JSON.stringify(await get({ op: "read", kind: "thread", id }))
async function phone(message) {
  const id = "rig-" + randomUUID()
  rig.mac.write({ ...message, id })
  return until(() => rig.mac.frames.find((frame) => frame.to === "mac" && frame.message.id === id)?.message, message.type)
}
/** He asks for the store to be called; back come the call and its thread. */
async function called() {
  const before = brain("phone.call").length
  rig.mac.receive({ type: "request", id: "typed-" + Math.random(), text: "Call Cole Hardware on 4th and see if they have a DeWalt 20V charger" })
  const { call } = await until(() => brain("phone.call").slice(before).find((frame) => frame.call.state === "starting"), "the call shown before it's dialed")
  return { call, thread: "thr_call_" + call.id }
}

before(async () => {
  rig = await startRig({ core: true, phone: true })
  await until(() => rig.mac.features?.includes("core.v1") && rig.mac.features.includes("phone.v1"), "the connection")
  await get({ op: "open" })
  await phone({ type: "phone.set", changes: { owner_number: HIM, pin: "482913", owner_name: "Sam Rivera", callback_number: HIM, calls_for_you: true } })
})
after(() => rig?.stop())

test("a store call is a thread: he answers their question there, the result lands in it, and deleting the call deletes it", { skip: closed }, async () => {
  storeModel(rig, [
    { after: /seventy nine dollars/, tool: "ask_him", args: { question: "They have three at $79. Hold one until six?" } },
    { after: /Yes please, under Sam/, tool: "finish", args: { outcome: "answered", summary: "They have three at $79 and are holding one until 6 PM under Sam.", follow_ups: [] } },
  ])
  const starting = rig.phone.live.next(30_000)
  const { call, thread } = await called()
  await phone({ type: "phone.call.shown", call: call.id })
  const voice = await starting
  voice.hears("Yes, three of them, seventy nine dollars, want me to hold one?")
  const question = await until(async () => (await get({ op: "list", kind: "request", thread, state: ["open"] })).changes[0]?.object, "their question in the thread")
  assert.match(JSON.stringify(question), /Hold one until six\?/)
  await change({ op: "request.answer", request: question.id, answers: { [question.questions[0].id]: ["Yes please, under Sam"] } })
  await until(() => voice.appends.some((one) => /Yes please, under Sam/.test(one.content)), "his answer on the call")
  voice.hears("Got it, held till six for Sam")
  await rig.phone.twilio.last(STORE).over
  await until(async () => /holding one until 6 PM under Sam/.test(await read(thread)), "the result in the thread")
  assert.match(await read(thread), /held till six for Sam/)
  assert.equal((await phone({ type: "phone.call.delete", call: call.id })).type, "phone")
  assert.equal((await get({ op: "read", kind: "thread", id: thread })).type, "error")
})

test("Stop on the thread drops the call before it's dialed", { skip: closed }, async () => {
  storeModel(rig, [])
  const placed = rig.phone.twilio.placed.length
  const { call, thread } = await called()
  await change({ op: "run.stop", thread })
  await until(() => brain("phone.call").some((frame) => frame.call.id === call.id && frame.call.state === "cancelled"), "the call to be dropped")
  await until(async () => (await get({ op: "list", kind: "run", thread })).changes[0]?.object.state === "stopped", "its run to stop")
  await sleep(9_000)
  assert.equal(rig.phone.twilio.placed.length, placed)
})

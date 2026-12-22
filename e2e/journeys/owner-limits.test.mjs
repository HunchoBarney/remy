import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { afterEach, test } from "node:test"
import { person } from "../lib/person.mjs"
import { startRig } from "../rig.mjs"

const TASKS = 30
const wait = (ms) => new Promise((done) => setTimeout(done, ms))
let rig, me
const start = async (keysVars, core = false) => {
  rig = await startRig({ owner: true, core, connected: ["gmail", "googlecalendar"], keysVars })
  me = await person(rig)
  me.page.setDefaultTimeout(8_000)
  await me.go("Chat")
  for (let tries = 0; !rig.mac.features && tries < 200; tries++) await wait(50)
}
afterEach(async () => { await me?.close(); await rig?.stop(); rig = me = undefined })

test(`with limits of the owner's own, ${TASKS} tasks run more at once than everyone's limits let them, and never more than his`, { timeout: 180_000 }, async () => {
  await start({ OWNER_RESPONSES_IN_FLIGHT: "12", OWNER_RESPONSES_PER_MINUTE: "120" }, true)
  const { respond } = rig.model
  let running = 0, most = 0
  rig.model.respond = async (body) => {
    most = Math.max(most, ++running)
    try { return await respond(body) } finally { running-- }
  }
  rig.model.thinks = 2_000
  rig.model.override = (body) => JSON.stringify(body.input).includes("Job number") ? "Finished" : undefined
  const started = Date.now()
  const made = await Promise.all(Array.from({ length: TASKS }, async (_, i) => {
    const { made } = await rig.mac.ask({ type: "core.change", key: randomUUID(), command: { op: "thread.create", title: `Job ${i}`, text: `Job number ${i}` } })
    return made
  }))
  let runs
  do {
    await wait(250)
    const { changes } = await rig.mac.ask({ type: "core.get", query: { op: "list", kind: "run", limit: 100 } })
    runs = changes.map(({ object }) => object).filter(({ thread }) => made.includes(thread))
  } while (runs.some(({ state }) => !["done", "failed", "stopped"].includes(state)) && Date.now() - started < 120_000)
  console.log(JSON.stringify({ tasks_ms: Date.now() - started, most }))
  assert.equal(runs.length, TASKS)
  assert.deepEqual(runs.filter(({ state }) => state !== "done").map(({ reason }) => reason), [])
  assert.ok(most > 4 && most <= 12, `${most} calls at once`)
})

test("near the owner's monthly limit he is warned, an answer that has begun finishes past it, and the next question is told why not", { timeout: 120_000 }, async () => {
  await start({ OWNER_MONTHLY_CENTS: "300" })
  const { respond } = rig.model
  let asked = 0, first = 0, question
  rig.model.respond = async (body) => {
    const [status, reply] = await respond(body)
    // Home's own calls, such as sorting mail, cost nothing here and don't count.
    const his = JSON.stringify(body.input).includes(question)
    return [status, { ...reply, usage: { ...reply.usage, input_tokens: 0, output_tokens: his && !asked++ ? first : 0 } }]
  }
  /** Costs `cents` in its first call. He waits on it, so it runs on Ultrafast, at three times the Standard price. */
  const ask = (text, cents) => { asked = 0; question = text; first = cents * 1_000 / 3; return me.ask(text, { wait: 60_000 }) }
  assert.match((await ask("What's on my calendar tomorrow?", 250)).text, /Lunch with Jordan/)
  assert.ok(asked > 1, "the answer took one call")
  await me.sees(/Remy has used 8\d% of your spending limit for this month/)
  await me.shot("spending-limit-nearly-used")
  assert.match((await ask("Plan tomorrow", 60)).text, /Lunch with Jordan/)
  assert.ok(asked > 1, "the answer took one call")
  assert.equal((await ask("What's on my calendar tomorrow?", 0)).text, "Remy has reached the spending limit you set for this month. It resets on the 1st.")
  assert.equal(asked, 0)
})

test("in the shared core, work that has begun finishes past the owner's monthly limit, he is told, and new work says why it didn't start", { timeout: 120_000 }, async () => {
  await start({ OWNER_MONTHLY_CENTS: "300" }, true)
  const { respond } = rig.model
  let asked = 0, question
  rig.model.respond = async (body) => {
    const [status, reply] = await respond(body)
    const his = JSON.stringify(body.input).includes(question)
    return [status, { ...reply, usage: { ...reply.usage, input_tokens: 0, output_tokens: his && !asked++ ? 400_000 : 0 } }]
  }
  const run = async (text) => {
    asked = 0
    question = text
    const { made } = await rig.mac.ask({ type: "core.change", key: randomUUID(), command: { op: "thread.create", title: text, text } })
    for (let tries = 0; tries < 200; tries++, await wait(100)) {
      const { changes } = await rig.mac.ask({ type: "core.get", query: { op: "list", kind: "run", thread: made } })
      if (["done", "failed", "stopped"].includes(changes[0]?.object.state)) return changes[0].object
    }
    assert.fail("the work never ended")
  }
  assert.equal((await run("What's on my calendar tomorrow?")).state, "done")
  assert.ok(asked > 1, "the answer took one call")
  await me.sees("Remy has reached your spending limit for this month")
  await me.shot("spending-limit-reached")
  const { state, reason } = await run("Plan tomorrow")
  assert.deepEqual([state, reason, asked], ["failed", "Remy has reached the spending limit you set for this month. It resets on the 1st.", 0])
})

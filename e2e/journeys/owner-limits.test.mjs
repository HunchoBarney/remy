import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { afterEach, test } from "node:test"
import { person } from "../lib/person.mjs"
import { startRig } from "../rig.mjs"

const TASKS = 30
const wait = (ms) => new Promise((done) => setTimeout(done, ms))
let rig, me
const start = async (keysVars) => {
  rig = await startRig({ owner: true, core: true, connected: ["gmail", "googlecalendar"], keysVars })
  me = await person(rig)
  me.page.setDefaultTimeout(8_000)
  await me.go("Chat")
  for (let tries = 0; !rig.mac.features && tries < 200; tries++) await wait(50)
}
afterEach(async () => { await me?.close(); await rig?.stop(); rig = me = undefined })

test(`with limits of the owner's own, ${TASKS} tasks run more at once than everyone's limits let them, and never more than his`, { timeout: 180_000 }, async () => {
  await start({ OWNER_RESPONSES_IN_FLIGHT: "12", OWNER_RESPONSES_PER_MINUTE: "120" })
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

test("at the owner's monthly limit, Chat says so and when it ends, and the model isn't asked", { timeout: 120_000 }, async () => {
  await start({ OWNER_MONTHLY_CENTS: "0" })
  const { respond } = rig.model
  let asked = 0
  rig.model.respond = (body) => { asked++; return respond(body) }
  const answer = await me.ask("Plan tomorrow", { wait: 60_000 })
  console.log(JSON.stringify({ said: answer.text.slice(0, 200), ms: answer.ms }))
  assert.match(answer.text, /reached the spending limit you set for this month\. It resets on the 1st\./)
  assert.equal(asked, 0)
})

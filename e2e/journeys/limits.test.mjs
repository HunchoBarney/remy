import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { after, before, test } from "node:test"
import { person } from "../lib/person.mjs"
import { startRig } from "../rig.mjs"

const TASKS = 20
const wait = (ms) => new Promise((done) => setTimeout(done, ms))
let rig, me
before(async () => {
  rig = await startRig({ core: true, connected: ["gmail", "googlecalendar"] })
  me = await person(rig)
  me.page.setDefaultTimeout(8_000)
  await me.go("Chat")
  for (let tries = 0; !rig.mac.features && tries < 200; tries++) await wait(50)
})
after(async () => { await me?.close(); await rig?.stop() })

test(`${TASKS} tasks and a question in Chat, on the limits jarvis-keys sets: Chat goes first, waiting tasks say so, and nothing fails`, { timeout: 300_000 }, async () => {
  const { respond } = rig.model
  const asked = []
  // How many tasks began while the question waited: from asking it, or from its last call, to its next one.
  let running = 0, most = 0, began = 0
  const passed = []
  rig.model.respond = async (body) => {
    const input = JSON.stringify(body.input), task = input.includes("Job number")
    asked.push(input)
    most = Math.max(most, ++running)
    if (task) began++
    else passed.push(began)
    try { return await respond(body) } finally { running--; if (!task) began = 0 }
  }
  rig.model.thinks = 2_000
  rig.model.override = (body) => JSON.stringify(body.input).includes("Job number") ? "Finished" : undefined
  // The limits count by the minute, and in its last 15 seconds the tasks may use all that is left of it.
  const second = (Date.now() / 1_000) % 60
  if (second > 25) await wait((60 - second) * 1_000 + 500)
  const started = Date.now()
  const made = await Promise.all(Array.from({ length: TASKS }, async (_, i) => {
    const { made } = await rig.mac.ask({ type: "core.change", key: randomUUID(), command: { op: "thread.create", title: `Job ${i}`, text: `Job number ${i}` } })
    return made
  }))
  await wait(1_000)
  began = 0
  passed.length = 0
  const answer = await me.ask("Plan tomorrow", { wait: 60_000 })
  const ahead = [...passed]
  let runs
  do {
    await wait(500)
    const { changes } = await rig.mac.ask({ type: "core.get", query: { op: "list", kind: "run", limit: 100 } })
    runs = changes.map(({ object }) => object).filter(({ thread }) => made.includes(thread))
  } while (runs.some(({ state }) => !["done", "failed", "stopped"].includes(state)) && Date.now() - started < 240_000)
  const waited = new Set(rig.mac.frames.filter(({ message }) => message.type === "core.live" && message.step === "Waiting for its turn").map(({ message }) => message.log))
  console.log(JSON.stringify({ chat: [answer.ms, answer.text.slice(0, 80)], tasks_ms: Date.now() - started, calls: asked.length, tasks_ahead_of_each_call: ahead, most, waited: waited.size, states: runs.map(({ state, reason }) => reason ?? state) }))
  assert.equal(runs.length, TASKS)
  assert.deepEqual(runs.filter(({ state }) => state !== "done").map(({ reason }) => reason), [])
  assert.doesNotMatch(answer.text, /error on my side|too many requests/i)
  assert.ok(ahead.length && ahead.every((tasks) => tasks < TASKS / 2), `the question waited behind ${ahead} tasks`)
  assert.ok(most <= 4, `${most} calls at once`)
  assert.ok(waited.size >= TASKS / 2, `only ${waited.size} tasks said they were waiting`)
})

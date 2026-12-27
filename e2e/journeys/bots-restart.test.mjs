import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, test } from "node:test"
import { setClock } from "../lib/clock.mjs"
import { startRig } from "../rig.mjs"

const dir = mkdtempSync(join(tmpdir(), "remy-rig-bots-"))
const wait = (ms) => new Promise((done) => setTimeout(done, ms))
// Well past the time his daily bot runs, so it never starts by itself in the middle of one.
setClock()
let rig
/** The same home, with the shared core on or off. */
const start = async (core) => {
  await rig?.stop()
  rig = await startRig({ brainVars: { RIG_SCRIPTED_WORK: "on" }, dir, core })
  await until(() => rig.mac.features, "the Mac to come online")
}
const until = async (ready, what, ms = 30_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await wait(50)) { const found = await ready(); if (found) return found }
  assert.fail("waited too long for " + what)
}
const get = (query) => rig.mac.ask({ type: "core.get", query })
const change = (command) => rig.mac.ask({ type: "core.change", key: randomUUID(), command })
const objects = ({ changes = [] }, kind) => changes.filter((change) => change.kind === kind && change.object).map(({ object }) => object)
const save = (bot) => rig.mac.ask({ type: "bots.change", command: { op: "save", consent: true, bot: { avatar: 1, instructions: "Say what is due.", tasks: "off", calendar: "off", trigger: "manual", ...bot } } })
after(async () => { await rig?.stop() })

test("the bots he had are there when the shared core is switched on, once", async () => {
  await start(false)
  await save({ name: "Morning list", tasks: "allow", trigger: "daily", time: 450 })
  await start(true)
  for (let i = 0; i < 2; i++) {
    const found = objects(await get({ op: "open" }), "agent").filter(({ name }) => name === "Morning list")
    assert.deepEqual(found.map(({ tools, read_only, schedule }) => ({ tools, read_only, schedule })), [{ tools: ["tasks"], read_only: true, schedule: { minute: 450, time_zone: "America/Los_Angeles" } }])
  }
})

test("a bot whose Brain is killed in the middle of its work goes on by itself and answers once", async () => {
  const agent = objects(await get({ op: "open" }), "agent").find(({ name }) => name === "Morning list").id
  const asked = () => rig.model.requests.filter(({ body }) => JSON.stringify(body.input).includes("on my to-do list"))
  rig.model.thinks = 3_000
  const { made: thread } = await change({ op: "thread.create", agent, text: "What is on my to-do list?" })
  // Once while it decides what to do, and once after it has read his to-dos.
  for (const read of [false, true]) {
    await until(() => asked().some(({ body }) => JSON.stringify(body.input).includes("function_call_output") === read), read ? "it to have read his to-dos" : "its first thought")
    await rig.cloud.crash()
  }
  rig.model.thinks = 200
  const run = await until(async () => {
    const [run] = objects(await get({ op: "list", kind: "run", thread }).catch(() => ({ changes: [] })), "run")
    return run && !["queued", "running"].includes(run.state) && run
  }, "the bot to finish", 90_000)
  assert.equal(run.state, "done")
  assert.ok(asked().length >= 4, "each thought that was cut off is asked again")
  const { events } = await get({ op: "events", log: thread })
  assert.equal(events.filter(({ body }) => body.type === "message" && body.from === "agent").length, 1)
  assert.equal(events.filter(({ body }) => body.type === "step" && body.state === "done").length, 1, "it read his to-dos once")
})

test("with the core switched off again, his old bots are as they were", async () => {
  await start(false)
  const { bots } = await rig.mac.ask({ type: "bots.get" })
  const { name, time, trigger, paused } = bots.find(({ name }) => name === "Morning list")
  assert.deepEqual({ name, time, trigger, paused }, { name: "Morning list", time: 450, trigger: "daily", paused: false })
})

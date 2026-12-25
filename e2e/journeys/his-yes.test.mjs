import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { after, before, test } from "node:test"
import { person } from "../lib/person.mjs"
import { startRig } from "../rig.mjs"

const wait = (ms) => new Promise((done) => setTimeout(done, ms))
const second = () => (Date.now() / 1_000) % 60
const until = async (what, look, ms = 20_000) => { for (const end = Date.now() + ms; Date.now() < end; await wait(25)) { const found = await look(); if (found) return found } assert.fail(what) }
let rig, me
const change = (command) => rig.mac.ask({ type: "core.change", key: randomUUID(), command })
const list = async (kind) => (await rig.mac.ask({ type: "core.get", query: { op: "list", kind, limit: 100 } })).changes.map(({ object }) => object)

before(async () => {
  rig = await startRig({ next: true, connected: ["gmail", "googlecalendar"] })
  me = await person(rig)
  await until("the Mac never came online", () => rig.mac.features)
})
after(async () => { await me?.close(); await rig?.stop() })

test("in a minute other work has used up, a reply he approves on Home goes at once, and so does what he asks next", { timeout: 200_000 }, async () => {
  const { respond } = rig.model
  let calls = 0, jobs = 0
  const usedUp = Promise.withResolvers(), held = Promise.withResolvers()
  rig.model.respond = async (body) => {
    const input = JSON.stringify(body.input)
    calls++
    if (input.includes("Job number")) jobs++
    // The reply is ready to approve only once the other work has had all it may of this minute.
    else if (input.includes("ZEBRA") && input.includes("function_call_output")) { held.resolve(); await usedUp.promise }
    return respond(body)
  }
  rig.model.thinks = 200
  rig.model.override = (body) => JSON.stringify(body.input).includes("Job number") ? "Finished" : undefined
  if (second() > 5) await wait((60 - second()) * 1_000 + 500)
  const minute = Math.floor(Date.now() / 60_000)

  const { made: thread } = await change({ op: "thread.create", text: "Reply to Jordan saying ZEBRA we are in" })
  await held.promise
  await Promise.all(Array.from({ length: 24 }, (_, i) => change({ op: "thread.create", title: `Job ${i}`, text: `Job number ${i}` })))
  let seen = -1
  await until("the other work never stopped for the minute", async () => { const before = seen; seen = calls; await wait(1_500); return jobs && before === calls }, 30_000)
  usedUp.resolve()
  const asked = await until("he was never asked", async () => (await list("request")).find(({ state }) => state === "open"))
  const card = me.page.getByRole("main").getByRole("article").filter({ hasText: asked.title }).getByRole("button", { name: asked.yes ?? "Approve", exact: true })
  await card.waitFor()
  await wait(1_000)
  const usedBy = { second: Math.round(second()), calls, jobs }

  const pressed = Date.now()
  await card.click()
  await until("the reply he approved never went", () => rig.services.outbox.length, 60_000)
  const sent = Date.now() - pressed
  await until("the work never ended", async () => (await list("run")).find((run) => run.thread === thread)?.state === "done", 60_000)
  const ended = Date.now() - pressed
  await me.go("Chat")
  const answer = await me.ask("Plan tomorrow", { wait: 60_000 })
  const left = (await list("run")).filter(({ title, state }) => /^Job/.test(title) && state !== "done").length
  console.log(JSON.stringify({ used_up_by: usedBy, sent_after_ms: sent, ended_after_ms: ended, answered_after_ms: answer.ms, second: Math.round(second()), calls, jobs_waiting: left }))
  assert.ok(sent < 3_000, `his reply went ${sent} ms after he approved it`)
  assert.ok(ended < 6_000, `the rest of that work took ${ended} ms`)
  assert.ok(answer.ms < 10_000, `his question took ${answer.ms} ms`)
  assert.ok(Math.floor(Date.now() / 60_000) === minute && second() < 45, "it was all in the minute that was used up")
  assert.ok(left > 0, "other work was still waiting")
  await wait(2_000)
  assert.equal(rig.services.outbox.length, 1)
  const [mail] = rig.services.outbox
  assert.match(JSON.stringify(mail), /jordan\.lee@gmail\.com/)
  assert.match(JSON.stringify(mail), /ZEBRA we are in/)
})

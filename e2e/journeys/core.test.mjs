import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { after, before, test } from "node:test"
import { startRig } from "../rig.mjs"

let rig
before(async () => { rig = await startRig({ core: true }); await online() })
after(async () => { await rig?.stop() })
const online = async () => { for (let tries = 0; !rig.mac.features && tries < 200; tries++) await new Promise((done) => setTimeout(done, 50)); assert.ok(rig.mac.features, "the Mac never came online") }
const get = (query) => rig.mac.ask({ type: "core.get", query })
const change = (command, key = randomUUID()) => rig.mac.ask({ type: "core.change", key, command })

test("a Mac that asks for the shared record is offered it", () => assert.ok(rig.mac.features.includes("core.v1")))

test("an issue and a thread made here are in the first copy a window gets", async () => {
  const { made: issue } = await change({ op: "issue.create", issue: { title: "Webhook retry fires twice" } })
  const { made: thread } = await change({ op: "thread.create", title: "Fix the retry", issue, text: "Find out why it fires twice" })
  const open = JSON.stringify(await get({ op: "open" }))
  for (const id of [issue, thread]) assert.ok(open.includes(id), id + " is missing")
})

test("pressing once makes one issue, even when the press is sent again", async () => {
  const key = randomUUID()
  const command = { op: "issue.create", issue: { title: "Only once" } }
  const first = await change(command, key)
  assert.equal((await change(command, key)).made, first.made)
  const { changes } = await get({ op: "list", kind: "issue", text: "Only once" })
  assert.equal(changes.length, 1)
})

test("after losing the connection, a window catches up from where it was", async () => {
  const { revision } = await get({ op: "open" })
  await change({ op: "issue.create", issue: { title: "Made while away" } })
  rig.mac.setOnline(false)
  await new Promise((done) => setTimeout(done, 500))
  rig.mac.setOnline(true)
  await online()
  const caught = await get({ op: "sync", revision })
  assert.ok(!caught.reset)
  assert.match(JSON.stringify(caught.changes), /Made while away/)
})

test("everything is still there after quitting and opening Remy again", async () => {
  await rig.restart()
  await online()
  assert.match(JSON.stringify(await get({ op: "open" })), /Webhook retry fires twice/)
})

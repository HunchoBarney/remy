import assert from "node:assert/strict"
import { closeSync, fstatSync, openSync, readdirSync, statSync } from "node:fs"
import { join } from "node:path"
import { after, before, test } from "node:test"
import { cache } from "../lib/cloud.mjs"
import { makeWorld } from "../lib/life.mjs"
import { person } from "../lib/person.mjs"
import { startRig } from "../rig.mjs"

let rig, me
before(async () => { rig = await startRig({ connected: ["gmail", "googlecalendar"] }); me = await person(rig) })
after(async () => { await me?.close(); await rig?.stop() })

test("a signed-in person opens Remy, asks, and the answer comes from their own calendar", async () => {
  await me.sees("Design review")
  const { text } = await me.ask("What's on my calendar tomorrow?")
  assert.match(text, /Lunch with Jordan/)
  await me.sees(/Lunch with Jordan/)
})

test("a calendar that can't be read is never called an empty one", async () => {
  const fixed = rig.fault("GOOGLECALENDAR_EVENTS_LIST", { status: 503 })
  try { assert.doesNotMatch((await me.ask("What's on my calendar tomorrow?")).text, /Nothing on your calendar/) } finally { fixed() }
})

test("an email goes out only after a yes", async () => {
  await me.go("Chat")
  const { text } = await me.ask("Reply to Dana saying Both changes are fine, please send it")
  assert.match(text, /Should I go ahead\?/)
  assert.equal(rig.services.outbox.length, 0)
  await me.ask("yes")
  assert.deepEqual(rig.services.outbox.map(({ to, body }) => [to, body]), [["dana@acme.co", "Both changes are fine, please send it"]])
})

test("quitting and opening again keeps the conversation and the sign-in", async () => {
  await rig.restart()
  assert.ok(me.page.isClosed(), "a window left open while Remy is away fills up with refused loads")
  await me.reopen()
  await me.go("Chat")
  await me.sees(/Reply to Dana/)
})

test("a second rig on this checkout leaves alone the file the first may still be reading", async () => {
  const file = join(cache, "world.mjs"), reading = openSync(file)
  try {
    await makeWorld()
    assert.notEqual(statSync(file).ino, fstatSync(reading).ino)
    assert.deepEqual(readdirSync(cache).filter((name) => name.startsWith(`world-${process.pid}-`)), [])
  } finally { closeSync(reading) }
})

test("nothing in the page broke", () => assert.deepEqual(me.errors, []))

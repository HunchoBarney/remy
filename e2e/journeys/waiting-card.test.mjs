import assert from "node:assert/strict"
import { after, before, test } from "node:test"
import { person } from "../lib/person.mjs"
import { startRig } from "../rig.mjs"

// A file of its own because it waits 80 s, and the others can run meanwhile.
let rig, me
before(async () => {
  rig = await startRig({ connected: ["gmail"], talk: true })
  me = await person(rig)
  await me.go("Chat")
})
after(async () => { await me?.close(); await rig?.stop() })

test("a card left alone past a minute, when an idle Brain would have slept, still sends once he presses it", async () => {
  await me.ask("Reply to Dana saying Both changes are fine, please send it")
  await new Promise((done) => setTimeout(done, 80_000))
  assert.equal(rig.services.outbox.length, 0)
  await me.page.locator("[data-live]").filter({ hasText: "Needs your yes" }).getByRole("button", { name: "Send" }).click()
  await me.sees("Done.")
  assert.deepEqual(rig.services.outbox.map(({ to }) => to), ["dana@acme.co"])
})

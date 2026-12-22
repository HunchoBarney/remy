import assert from "node:assert/strict"
import { after, before, test } from "node:test"
import { person } from "../lib/person.mjs"
import { startRig } from "../rig.mjs"

let rig, me
before(async () => {
  rig = await startRig()
  me = await person(rig)
  me.page.setDefaultTimeout(8_000)
  await me.go("Chat")
})
after(async () => { await me?.close(); await rig?.stop() })

test("a to-do added in Chat can be read back and ticked off in Chat", async () => {
  await me.ask("Add water the plants to my to-do list")
  assert.match((await me.ask("What's on my to-do list?")).text, /Water the plants/i)
  assert.match((await me.ask("Mark water the plants as done")).text, /Checked off .Water the plants./i)
  assert.doesNotMatch((await me.ask("What's left on my to-do list?")).text, /Water the plants/i)
})

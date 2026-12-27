import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { test } from "node:test"
import { person } from "../lib/person.mjs"
import { startRig } from "../rig.mjs"

test("the owner's pause reaches a new Chat and survives reopening Settings", { timeout: 120_000 }, async (t) => {
  const rig = await startRig({ owner: true, core: true })
  let me
  t.after(async () => { await me?.close(); await rig.stop() })
  me = await person(rig, { width: 1263, height: 686, dark: true })
  const plan = async () => {
    await me.go("Settings")
    await me.page.getByRole("navigation", { name: "Settings sections" }).getByRole("button", { name: "Plan and usage" }).click()
    return me.page.getByRole("region", { name: "Hosted AI" })
  }
  const question = "Name a little blue kite."
  let asked = 0
  rig.model.override = (body) => {
    if (JSON.stringify(body.input).includes(question)) { asked++; return "Sky" }
  }
  const card = await plan()
  await card.getByRole("button", { name: "Pause" }).click()
  await card.getByRole("button", { name: "Resume" }).waitFor()
  assert.ok(await card.evaluate((node) => node.scrollWidth <= node.clientWidth))
  await me.shot("hosted-ai-paused")
  const { made } = await rig.mac.ask({ type: "core.change", key: randomUUID(), command: { op: "thread.create", title: "Kite", text: question } })
  let run
  for (let i = 0; i < 100; i++) {
    const reply = await rig.mac.ask({ type: "core.get", query: { op: "list", kind: "run", thread: made } })
    run = reply.changes[0]?.object
    if (run?.state === "failed") break
    await me.page.waitForTimeout(100)
  }
  assert.equal(run?.state, "failed")
  assert.match(run.reason, /Hosted AI is paused/)
  assert.equal(asked, 0)
  await me.reopen()
  const again = await plan()
  await again.getByRole("button", { name: "Resume" }).click()
  await again.getByRole("button", { name: "Pause" }).waitFor()
  await me.go("Chat")
  assert.equal((await me.ask(question)).text, "Sky")
  assert.ok(asked > 0)
})

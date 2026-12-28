import assert from "node:assert/strict"
import { test } from "node:test"
import { person } from "../lib/person.mjs"
import { startRig } from "../rig.mjs"

test("Plan and usage separates estimates, allowance and missing data", { timeout: 120_000 }, async (t) => {
  const rig = await startRig({ owner: true, core: true })
  let me
  t.after(async () => { await me?.close(); await rig.stop() })
  const show = rig.mac.send.bind(rig.mac)
  rig.mac.send = (frame) => { if (frame.type !== "usage") show(frame) }
  me = await person(rig, { width: 1263, height: 686, dark: true })
  await me.go("Settings")
  await me.page.getByRole("navigation", { name: "Settings sections" }).getByRole("button", { name: "Plan and usage" }).click()
  const hosted = me.page.getByRole("region", { name: "Hosted usage" })
  const activity = me.page.getByRole("region", { name: "This month" })
  const currency = (dollars) => dollars.toLocaleString(undefined, { style: "currency", currency: "USD" })
  const amounts = (dollars) => me.page.evaluate(currency, dollars)
  const exact = (section, text) => section.getByText(text, { exact: true })
  const fits = (section) => section.evaluate((node) => {
    const bounds = node.getBoundingClientRect()
    return node.scrollWidth <= node.clientWidth + 1 && bounds.left >= 0 && bounds.right <= innerWidth
  })

  show({ type: "usage", usage: null })
  await exact(hosted, "Unavailable").waitFor()
  assert.match(await hosted.innerText(), /Signing in to a coding plan doesn’t change Remy’s hosted allowance/)
  assert.equal(await exact(hosted, await amounts(0)).count(), 0)
  assert.ok(await fits(hosted))

  const usage = {
    plan: "standard", month: new Date().toISOString().slice(0, 7),
    budget: { cents: 0, limit: 1200 }, today: { cents: 0, guard: 240 },
    speed: { cents: 0, allowance: 10 }, tasks: 0, percent: 0,
  }
  show({ type: "usage", usage, live: { seconds: 0, limit: 12_000 } })
  await exact(hosted, await amounts(0)).waitFor()
  await exact(hosted, await amounts(12)).waitFor()
  await exact(activity, "0 of 200 min").waitFor()
  assert.equal(await exact(hosted, "Unavailable").count(), 0)
  assert.match(await hosted.innerText(), /Billed amounts aren’t shown/)

  show({ type: "usage", usage: { ...usage, budget: { ...usage.budget, cents: 215 }, percent: 18, tasks: 1 } })
  await exact(hosted, await amounts(2.15)).waitFor()
  await exact(activity, "Unavailable").waitFor()
  assert.equal(await exact(activity, "0 of 200 min").count(), 0)
  assert.ok(await fits(hosted))
  assert.ok(await fits(activity))

  show({ type: "usage", usage: { ...usage, budget: { ...usage.budget, cents: 0.2 } }, live: { seconds: 15, limit: 12_000 } })
  const belowCent = "<" + await amounts(0.01)
  await exact(hosted, belowCent).waitFor()
  await exact(activity, "<1 of 200 min").waitFor()
  await me.page.setViewportSize({ width: 392, height: 686 })
  await exact(activity, "<1 of 200 min").scrollIntoViewIfNeeded()
  assert.ok(await fits(hosted))
  assert.ok(await fits(activity))

  show({ type: "usage", usage: null })
  await exact(hosted, "Unavailable").waitFor()
  assert.equal(await exact(hosted, belowCent).count(), 0)
})

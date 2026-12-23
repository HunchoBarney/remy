import assert from "node:assert/strict"
import { after, before, test } from "node:test"
import { person } from "../lib/person.mjs"
import { startRig } from "../rig.mjs"

let rig, me
before(async () => { rig = await startRig({ core: true, talk: true, keysVars: { RESPONSES_PER_MINUTE: "600" } }); me = await person(rig, { width: 1280, height: 860 }) })
after(async () => { await me?.close().catch(() => {}); await rig?.stop() })

test("a half-heard \"stop everything\" stops nothing on any screen, and the finished words stop it all", async () => {
  const { page } = me
  const runs = async () => (await rig.mac.ask({ type: "core.get", query: { op: "list", kind: "run" } })).changes.map(({ object }) => object)
  rig.model.thinks = 120_000
  const asking = me.ask("Plan the lake trip", { wait: 60_000 }).catch(() => undefined)
  await page.getByRole("button", { name: "Talk to Remy" }).first().click()
  await page.getByRole("group", { name: "Microphone open" }).waitFor()
  for (let tries = 0; !(await runs()).some(({ state }) => state === "running") && tries < 100; tries++) await page.waitForTimeout(50)

  assert.equal((await rig.mac.speak("Stop everything", { final: false })).answer, "I may not have heard all of that, so I didn't stop anything. Say it again if you meant it.")
  assert.deepEqual((await runs()).map(({ state, stopping }) => [state, Boolean(stopping)]), [["running", false]])
  await me.shot("half-heard")
  await me.go("Bots")
  await me.shot("half-heard-bots")

  assert.match((await rig.mac.speak("Stop everything")).answer, /^Stopp(ing|ed) “Plan the lake trip”\.$/)
  for (let tries = 0; (await runs()).some(({ state }) => state !== "stopped") && tries < 100; tries++) await page.waitForTimeout(50)
  assert.deepEqual((await runs()).map(({ state }) => state), ["stopped"])
  await me.go("Home")
  await page.getByRole("button", { name: /Plan the lake trip/ }).first().click()
  await me.shot("stopped")
  assert.deepEqual(me.errors, [])
  await me.close()
  await asking
})

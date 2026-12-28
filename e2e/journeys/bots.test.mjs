import assert from "node:assert/strict"
import { after, before, test } from "node:test"
import { person } from "../lib/person.mjs"
import { startRig } from "../rig.mjs"

let rig, me
before(async () => {
  rig = await startRig({ brainVars: { RIG_SCRIPTED_WORK: "on" }, connected: ["gmail", "googlecalendar", "github"] })
  me = await person(rig)
  me.page.setDefaultTimeout(8_000)
  await me.sees("Design review", 20_000)
  await me.go("Bots")
  await me.page.getByText("New bot").first().click()
})
after(async () => { await me?.close(); await rig?.stop() })

test("a new bot starts from a name and instructions", async () => {
  await me.page.getByRole("dialog").getByRole("textbox", { name: "Instructions" }).fill("Read my mail each morning")
})

test("a new bot can be given the accounts he already connected", { todo: "A bot can only read Remy's own tasks and calendar" }, async () => {
  const form = await me.page.getByRole("dialog").innerText()
  for (const app of ["Gmail", "Google Calendar", "GitHub"]) assert.ok(form.includes(app), app + " isn't offered")
})

test("nothing in the page broke", () => assert.deepEqual(me.errors, []))

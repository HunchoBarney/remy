import assert from "node:assert/strict"
import { after, before, test } from "node:test"
import { person } from "../lib/person.mjs"
import { startRig } from "../rig.mjs"

let rig, me
before(async () => {
  rig = await startRig({ core: true, connected: ["gmail", "googlecalendar", "github"] })
  me = await person(rig)
  me.page.setDefaultTimeout(8_000)
  await me.go("Bots")
})
after(async () => { await me?.close(); await rig?.stop() })

test("a new bot can be given the accounts he already connected, and reads his mail", async () => {
  const { page } = me
  await page.getByText("New bot").first().click()
  await page.getByRole("textbox", { name: "What should it do?" }).fill("Tell me what is due")
  await page.getByRole("button", { name: "Account" }).click()
  await me.sees("Google Calendar")
  const offered = await page.locator("body").innerText()
  for (const app of ["Gmail", "Google Calendar", "GitHub"]) assert.ok(offered.includes(app), app + " isn't offered")
  await page.getByRole("menuitem", { name: /Gmail/ }).or(page.getByRole("option", { name: /Gmail/ })).or(page.getByRole("menuitemradio", { name: /Gmail/ })).first().click()
  await page.getByRole("button", { name: /^Create / }).click()
  const box = page.getByPlaceholder(/^Ask (?!Remy)/).first()
  await box.fill("Find my parking permit email")
  await page.keyboard.press("Enter")
  await me.sees(/permit S-20418 expires on \w+ \d+, 20\d\d/, 20_000)
  assert.deepEqual(me.errors, [])
})

import assert from "node:assert/strict"
import { after, before, test } from "node:test"
import { person } from "../lib/person.mjs"
import { startRig } from "../rig.mjs"

let rig, me
before(async () => {
  rig = await startRig({ core: true, connected: ["gmail", "googlecalendar", "github"], brainVars: { BOT_SCHEDULES: "on" } })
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

test("from a bot's page he asks it, runs it, gives it a time, renames it and deletes it, and its chat stays in Bots", async () => {
  const { page } = me
  const main = page.getByRole("main")
  const back = page.getByRole("button", { name: "Back", exact: true })
  const inBots = async () => assert.equal(await page.locator("[data-shell=next]").getAttribute("data-area"), "bots")
  await me.go("Bots")
  await page.getByText("New bot").first().click()
  await page.getByRole("textbox", { name: "What should it do?" }).fill("Plan my day")
  await page.getByRole("button", { name: /^Create / }).click()
  await main.getByRole("button", { name: "Run now" }).waitFor()
  const name = (await main.getByRole("heading", { level: 2 }).innerText()).trim()

  await main.getByRole("textbox", { name: "Ask " + name }).fill("What is on today?")
  await page.keyboard.press("Enter")
  await main.getByRole("log", { name: "Conversation" }).getByText("What is on today?", { exact: true }).waitFor()
  await inBots()
  await back.click()
  await main.getByRole("button", { name: /What is on today\?/ }).waitFor()

  await main.getByRole("button", { name: "Run now" }).click()
  // Its own thread, named for the bot, holds the run and what it said.
  await main.getByRole("region", { name: "Work" }).getByRole("button").filter({ hasText: new RegExp("^" + name + "\\s*just now$") }).click()
  await main.getByRole("log", { name: "Conversation" }).waitFor()
  await inBots()
  await back.click()

  await main.getByRole("button", { name: "Only when you ask" }).click()
  await page.getByRole("option", { name: "Every day" }).click()
  await main.getByLabel("Time").fill("06:15")
  await main.getByLabel("Time").press("Enter")
  await me.sees(/Next run (today|tomorrow) at 6:15/)

  await main.getByRole("button", { name: "Edit name" }).click()
  await main.getByRole("textbox", { name: "Name" }).fill("Dayplan")
  await page.keyboard.press("Enter")
  await main.getByRole("button", { name: "Edit name" }).filter({ hasText: "Dayplan" }).waitFor()

  await main.getByRole("button", { name: "Delete bot" }).click()
  await page.getByRole("alertdialog").getByRole("button", { name: "Delete" }).click()
  await main.getByRole("list", { name: "Everyone" }).waitFor()
  assert.equal(await main.getByRole("list", { name: "Everyone" }).getByText("Dayplan").count(), 0)

  await me.go("Chat")
  await page.getByRole("button", { name: /What is on today\?/ }).first().click()
  await me.sees("Dayplan was deleted. This chat takes no more messages.")
  assert.deepEqual(me.errors, [])
})

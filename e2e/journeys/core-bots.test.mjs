import assert from "node:assert/strict"
import { after, before, test } from "node:test"
import { randomUUID } from "node:crypto"
import { connectMac } from "../lib/runner.mjs"
import { person } from "../lib/person.mjs"
import { startRig } from "../rig.mjs"

let rig, me, runner
const change = (home, command) => home.mac.ask({ type: "core.change", key: randomUUID(), command })
const until = async (read) => {
  for (let i = 0; i < 400; i++) {
    const result = await read()
    if (result) return result
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  assert.fail("The bot never answered: " + read)
}
before(async () => {
  rig = await startRig({ core: true, connected: ["gmail", "googlecalendar", "github"], brainVars: { RUNNERS: "on", BOT_SCHEDULES: "on" } })
  runner = await connectMac(rig.mac)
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
  const create = page.getByRole("button", { name: /^Create / })
  assert.equal(await create.isDisabled(), true)
  await page.getByRole("textbox", { name: "What should it do?" }).press("Enter")
  await me.sees("Server bots aren’t supported.")
  const agent = { name: "Mail check", tools: ["mail"], instructions: "Tell me what is due", connections: [{ app: "gmail", access: "read" }] }
  assert.equal((await change(rig, { op: "agent.create", agent })).code, "refused")
  assert.equal(runner.started.length, 0)
  assert.equal(rig.model.requests.some((request) => JSON.stringify(request).includes(agent.instructions)), false)
  await page.getByRole("textbox", { name: "What should it do?" }).fill("")
  const card = page.getByRole("dialog")
  await card.getByRole("button", { name: "Close", exact: true }).click()
  await card.waitFor({ state: "detached" })

  const fixture = await startRig({ core: true, connected: ["gmail"], brainVars: { RIG_SCRIPTED_WORK: "on" } })
  try {
    await until(() => fixture.mac.features?.includes("core.v1"))
    const bot = await change(fixture, { op: "agent.create", agent })
    assert.ok(bot.made, bot.error)
    const thread = await change(fixture, { op: "thread.create", agent: bot.made, text: "Find my parking permit email" })
    assert.ok(thread.made, thread.error)
    const answer = await until(async () => {
      const { events } = await fixture.mac.ask({ type: "core.get", query: { op: "read", kind: "thread", id: thread.made } })
      return events.find(({ body }) => body.type === "message" && body.from === "agent" && body.text.includes("permit"))?.body.text
    })
    assert.match(answer, /permit S-20418 expires on \w+ \d+, 20\d\d/)
  } finally { await fixture.stop() }
  assert.deepEqual(me.errors, [])
})

test("from a bot's page he asks it, runs it, gives it a time, renames it and deletes it, and its chat stays in Bots", async () => {
  const { page } = me
  const main = page.getByRole("main")
  const back = page.getByRole("button", { name: "Back", exact: true })
  const inBots = async () => assert.equal(await page.locator("[data-shell=next]").getAttribute("data-area"), "bots")
  await me.go("Bots")
  await page.getByText("New bot").first().click()
  await page.getByRole("textbox", { name: "What should it do?" }).fill("Check the notes-api build")
  await page.getByRole("button", { name: /^Create / }).click()
  await main.getByRole("button", { name: "Run now" }).waitFor()
  const name = (await main.getByRole("heading", { level: 2 }).innerText()).trim()

  await main.getByRole("textbox", { name: "Ask " + name }).fill("What is on today?")
  await page.keyboard.press("Enter")
  await main.getByRole("log", { name: "Conversation" }).getByText("What is on today?", { exact: true }).waitFor()
  await inBots()
  const first = await until(() => runner.started[0])
  assert.equal(first.text, "What is on today?")
  assert.equal(first.agent.name, name)
  runner.report(first.run, { type: "state", state: "done" })
  await back.click()
  await main.getByRole("button", { name: /What is on today\?/ }).waitFor()

  await main.getByRole("button", { name: "Run now" }).click()
  const second = await until(() => runner.started[1])
  assert.equal(second.agent.id, first.agent.id)
  assert.notEqual(second.thread, first.thread)
  runner.report(second.run, { type: "state", state: "done" })
  assert.equal(rig.model.requests.some((request) => /What is on today|Check the notes-api build/.test(JSON.stringify(request))), false)
  // Its own thread, named for the bot, holds the run and what it said.
  await main.getByRole("region", { name: "Work" }).getByRole("button").filter({ hasText: new RegExp("^" + name + "\\s*just now$") }).click()
  await main.getByRole("log", { name: "Conversation" }).waitFor()
  await inBots()
  await back.click()

  await main.getByRole("button", { name: "Only when you ask" }).click()
  await page.getByRole("option", { name: "Every day" }).click()
  await main.getByLabel("Time").fill("06:15")
  await main.getByLabel("Time").press("Enter")
  await main.getByRole("region", { name: "Runs" }).getByText(/^Next on the schedule: (today|tomorrow) at 6:15\b/).waitFor({ state: "visible" })

  const manual = main.getByRole("button", { name: "Run now" })
  runner.codex = "limited"
  runner.hello()
  await until(() => manual.isDisabled())
  assert.equal((await change(rig, { op: "agent.run", agent: first.agent.id })).code, "refused")
  runner.codex = "managed"
  runner.hello()
  await until(() => manual.isEnabled())
  assert.equal(runner.started.length, 2)

  await main.getByRole("button", { name: "Edit name" }).click()
  await main.getByRole("textbox", { name: "Name" }).fill("Dayplan")
  await page.keyboard.press("Enter")
  await main.getByRole("button", { name: "Edit name" }).filter({ hasText: "Dayplan" }).waitFor()

  await main.getByRole("button", { name: "Delete bot" }).click()
  await page.getByRole("alertdialog").getByRole("button", { name: "Delete" }).click()
  await main.getByRole("list", { name: "Everyone" }).waitFor()
  assert.equal(await main.getByRole("list", { name: "Everyone" }).getByText("Dayplan").count(), 0)

  await me.go("Create")
  await page.getByRole("button", { name: /What is on today\?/ }).first().click()
  await me.sees("Dayplan was deleted. This chat takes no more messages.")
  assert.deepEqual(me.errors, [])
})

test("reviews excluded days and does not turn one-off instructions into a repeating bot", async () => {
  const { page } = me
  await page.setViewportSize({ width: 1263, height: 686 })
  await page.emulateMedia({ colorScheme: "dark" })
  await me.go("Bots")
  await page.getByText("New bot").first().click()
  const draft = page.getByRole("dialog", { name: "New bot" })
  const instructions = draft.getByRole("textbox", { name: "What should it do?" })
  const create = draft.getByRole("button", { name: /^Create / })
  const wording = "Run notes-api repo tests every day except Sunday at 9 AM"
  const days = "Mon, Tue, Wed, Thu, Fri and Sat"
  await instructions.fill(wording)
  await draft.getByRole("button", { name: "Review: " + days + " at 9 AM", exact: true }).waitFor()
  assert.equal(await create.isDisabled(), true)
  await instructions.fill("Starting in 2 days, run notes-api repo tests every day at 9 AM")
  await draft.getByRole("button", { name: "Choose when it runs" }).waitFor()
  assert.equal(await create.isDisabled(), true)
  await instructions.fill("Summarize last week’s notes-api test failures every Monday at 9 AM")
  await draft.getByRole("button", { name: "Review: Mondays at 9 AM", exact: true }).waitFor()
  assert.equal(await create.isDisabled(), true)
  await instructions.fill("Sundays off: run notes-api repo tests every day at 9 AM")
  await draft.getByRole("button", { name: "Choose when it runs" }).waitFor()
  assert.equal(await create.isDisabled(), true)
  await instructions.fill("Run notes-api repo tests on Monday at 9 AM")
  await draft.getByText("No repeating schedule was set.", { exact: false }).waitFor()
  assert.equal(await create.isDisabled(), true)
  await instructions.press("Enter")
  assert.equal(await draft.isVisible(), true)
  await draft.getByRole("button", { name: "Choose when it runs" }).click()
  await page.getByRole("option", { name: "When you ask", exact: true }).click()
  assert.equal(await create.isEnabled(), true)
  await instructions.fill(wording + ".")
  const whenAsked = draft.getByRole("button", { name: "When you ask", exact: true })
  await whenAsked.waitFor()
  await instructions.fill(wording)
  await whenAsked.waitFor()
  await whenAsked.click()
  await page.getByRole("option", { name: new RegExp("^" + days + " at 9 AM") }).click()
  await draft.getByRole("button", { name: days + " at 9 AM", exact: true }).waitFor()
  await create.click()
  const runs = page.getByRole("main").getByRole("region", { name: "Runs" })
  await runs.getByRole("button", { name: days, exact: true }).waitFor()
  assert.equal(await runs.getByLabel("Time").inputValue(), "09:00")
  await runs.getByText("Skipped times don’t appear as runs here.", { exact: false }).waitFor()
  await runs.getByRole("button", { name: days, exact: true }).click()
  await page.getByRole("option", { name: "Only when you ask", exact: true }).click()
  await runs.getByRole("button", { name: "Only when you ask", exact: true }).waitFor()
  assert.equal(await runs.getByText(/^Next on the schedule:/).count(), 0)
  assert.deepEqual(me.errors, [])
})

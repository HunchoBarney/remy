import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { after, before, test } from "node:test"
import { person } from "../lib/person.mjs"
import { startRig } from "../rig.mjs"

/** His Mac loses the connection while he's working, and gets it back. */
let rig, me, page
const settle = (ms) => new Promise((done) => setTimeout(done, ms))
const change = (command) => rig.mac.ask({ type: "core.change", key: randomUUID(), command })
const get = async (query) => { const said = await rig.mac.ask({ type: "core.get", query }); assert.notEqual(said.type, "error", said.error); return said }
/** Every issue and to-do, and what has been said on the one he comments on. */
const shared = async () => {
  const listed = await get({ op: "list", kind: "issue" })
  const tap = listed.changes.find(({ object }) => object.title === "Fix the leaky tap").object.id
  return JSON.stringify([listed, await get({ op: "read", kind: "issue", id: tap })])
}
const area = (name) => page.getByRole("navigation", { name: "Areas" }).getByRole("button", { name, exact: true }).click()
const shown = (text) => page.getByText(text).filter({ visible: true }).first().waitFor()
const box = (name) => page.getByRole("textbox", { name }).first()
const holds = async (name, words) => { await settle(500); assert.equal(await box(name).inputValue(), words) }
const offline = async () => { rig.mac.setOnline(false); await page.getByText("Can't reach Remy's servers").waitFor() }
const online = async () => { rig.mac.setOnline(true); await page.getByText("Can't reach Remy's servers").waitFor({ state: "hidden", timeout: 60_000 }); await settle(2000) }
const openIssue = async () => {
  await area("Code")
  await page.getByRole("button", { name: /^Issues/ }).filter({ visible: true }).first().click()
  await page.getByText("Fix the leaky tap").filter({ visible: true }).first().click()
}

before(async () => {
  rig = await startRig({ next: true, connected: ["gmail", "googlecalendar"] })
  me = await person(rig)
  page = me.page
  page.setDefaultTimeout(15_000)
  const { made } = await change({ op: "project.create", project: { name: "Home repairs", prefix: "HOME", repos: [{ repo: "acme/home" }] } })
  await change({ op: "issue.create", issue: { title: "Fix the leaky tap", project: made } })
  await change({ op: "agent.create", agent: { name: "Week planner", instructions: "Plan the day" } })
})
after(async () => { await me?.close(); await rig?.stop() })

test("what he had open stays readable offline", async () => {
  await area("Calendar")
  await shown("Lunch with Jordan")
  await area("Mail")
  await shown("Re: Q4 deck")
  await area("Home")
  await offline()

  await area("Calendar")
  await shown("Offline. These events are from before the connection dropped.")
  await shown("Lunch with Jordan")

  await area("Mail")
  await page.getByText("Re: Q4 deck").filter({ visible: true }).first().click()
  await shown("Offline. The rest of this conversation needs a connection.")
})

test("what he writes offline stays where he wrote it", async () => {
  await area("Home")
  await page.getByRole("button", { name: "To-dos", exact: true }).click()
  await page.getByRole("button", { name: "New to-do" }).click()
  await box("New to-do").fill("Water the ferns")
  await box("New to-do").press("Enter")
  await holds("New to-do", "Water the ferns")

  await openIssue()
  await box("Comment").fill("The washer is worn")
  await box("Comment").press("Enter")
  await holds("Comment", "The washer is worn")
  await page.keyboard.press("Escape")

  await area("Bots")
  await page.getByText("Week planner").filter({ visible: true }).first().click()
  await box("Instructions").fill("Plan the whole week")
  await box("Instructions").press("Meta+Enter")
  await holds("Instructions", "Plan the whole week")

  await page.keyboard.press("Meta+k")
  await page.getByRole("combobox").fill("Plan the offsite")
  await page.getByRole("option", { name: /Ask Remy/ }).click()
  await settle(500)
  assert.equal(await page.getByRole("combobox").inputValue(), "Plan the offsite")
  await page.keyboard.press("Escape")
  await page.getByRole("combobox").waitFor({ state: "hidden" })

  // An event typed onto an empty hour of the week
  await area("Calendar")
  await shown("Lunch with Jordan")
  const grid = await page.getByRole("region", { name: "Calendar grid" }).boundingBox()
  const x = grid.x + grid.width * 0.55, y = grid.y + grid.height * 0.48
  await page.mouse.move(x, y)
  await page.mouse.down()
  await page.mouse.move(x, y + 30, { steps: 6 })
  await page.mouse.up()
  await box("Title").waitFor()
  await page.keyboard.type("Plumber visit")
  await page.keyboard.press("Enter")
  await shown("Offline. This isn’t saved yet.")
  await holds("Title", "Plumber visit")
})

test("nothing is sent by itself, and pressing again sends it", async () => {
  // Leaving the calendar and coming back, the event is still waiting
  await area("Mail")
  await online()
  assert.doesNotMatch(await shared(), /The washer is worn|Water the ferns/)
  assert.ok(!rig.mac.pageFrames.some((frame) => JSON.stringify(frame).includes("Plumber visit")), "the event was sent by itself")

  await area("Calendar")
  await page.getByText("Lunch with Jordan").filter({ visible: true }).first().click()
  await page.keyboard.press("Escape")
  await settle(500)
  assert.ok(!rig.mac.pageFrames.some((frame) => JSON.stringify(frame).includes("Plumber visit")), "another event's press sent it")
  await page.getByText("Plumber visit").filter({ visible: true }).first().click()
  await holds("Title", "Plumber visit")
  await box("Title").press("Enter")
  await settle(1000)
  assert.ok(rig.mac.pageFrames.some((frame) => JSON.stringify(frame).includes("Plumber visit")), "the event wasn't sent")

  await openIssue()
  await box("Comment").fill("The washer is worn")
  await box("Comment").press("Enter")
  await holds("Comment", "")
  assert.match(await shared(), /The washer is worn/)
})

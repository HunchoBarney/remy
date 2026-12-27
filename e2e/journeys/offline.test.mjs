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
const todayInGrid = () => page.locator("[data-remy-calendar] > :not(aside)").getByRole("button", { name: /^Design review,/ }).waitFor()
/** What he had open is there whole, not only what Home already knew of it. */
const read = (waiting) => waiting.waitFor({ state: "hidden" })
const box = (name) => page.getByRole("textbox", { name }).first()
const holds = async (name, words) => { await settle(500); assert.equal(await box(name).inputValue(), words) }
const offline = async () => { rig.mac.setOnline(false); await page.getByText("Can't reach Remy's servers").waitFor() }
const online = async () => { rig.mac.setOnline(true); await page.getByText("Can't reach Remy's servers").waitFor({ state: "hidden", timeout: 60_000 }); await settle(2000) }
const addEvent = () => page.getByRole("dialog", { name: "New event" }).getByRole("button", { name: "Add event" })
const sent = (words) => rig.mac.pageFrames.some((frame) => JSON.stringify(frame).includes(words))
const openIssue = async () => {
  await area("Create")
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
})
after(async () => { await me?.close(); await rig?.stop() })

test("what he had open stays readable offline", async (t) => {
  const contract = rig.services.world.gmail.inbox.find((mail) => mail.subject === "Contract redlines, need your OK")
  assert.ok(contract)
  const send = rig.mac.send.bind(rig.mac)
  t.mock.method(rig.mac, "send", (message) => {
    if (message.type === "mail.thread" && message.thread.id === contract.threadId) return
    send(message)
  })
  const deck = page.getByRole("region", { name: "Re: Q4 deck", exact: true })
  const notice = "Offline. The rest of this conversation needs a connection."

  await area("Calendar")
  await todayInGrid()
  await read(page.getByText("Loading events…"))
  await area("Mail")
  await shown("Re: Q4 deck")
  await read(page.getByLabel("Reading your inbox"))
  await page.getByRole("listitem").getByText("Re: Q4 deck", { exact: true }).click()
  await deck.getByText("I present at 9 the morning after.").waitFor()
  await area("Home")
  await offline()

  await area("Calendar")
  await shown("Offline. These events are from before the connection dropped.")
  await todayInGrid()

  await area("Mail")
  await deck.getByText("I present at 9 the morning after.").waitFor()
  assert.equal(await deck.getByText(notice).count(), 0)

  await page.getByRole("listitem").getByText(contract.subject, { exact: true }).click()
  const listed = page.getByRole("region", { name: contract.subject, exact: true })
  await listed.getByText(notice, { exact: true }).waitFor()
  await listed.getByText(contract.body.slice(0, 90).trim(), { exact: true }).waitFor()
  assert.doesNotMatch(await listed.innerText(), /send it for signature today/)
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

  await page.keyboard.press("Meta+k")
  await page.getByRole("combobox").fill("Plan the offsite")
  await page.getByRole("option", { name: /Ask Remy/ }).click()
  await settle(500)
  assert.equal(await page.getByRole("combobox").inputValue(), "Plan the offsite")
  await page.keyboard.press("Escape")
  await page.getByRole("combobox").waitFor({ state: "hidden" })

  // Drawing on an empty hour of the week opens the New event dialog
  await area("Calendar")
  await todayInGrid()
  const grid = await page.getByRole("region", { name: "Calendar grid" }).boundingBox()
  const x = grid.x + grid.width * 0.55, y = grid.y + grid.height * 0.48
  await page.mouse.move(x, y)
  await page.mouse.down()
  await page.mouse.move(x, y + 30, { steps: 6 })
  await page.mouse.up()
  await box("Event title and time").fill("Plumber visit")
  await shown("Offline. Reconnect to add an event.")
  assert.ok(await addEvent().isDisabled())
})

test("nothing is sent by itself, and pressing again sends it", async () => {
  await online()
  assert.doesNotMatch(await shared(), /The washer is worn|Water the ferns/)
  assert.ok(!sent("Plumber visit"), "the event was sent by itself")
  await holds("Event title and time", "Plumber visit")
  await addEvent().click()
  await shown("Added Plumber visit")
  assert.ok(sent("Plumber visit"), "the event wasn't sent")
  await shown("Plumber visit")

  await openIssue()
  await box("Comment").fill("The washer is worn")
  await box("Comment").press("Enter")
  await holds("Comment", "")
  assert.match(await shared(), /The washer is worn/)
})

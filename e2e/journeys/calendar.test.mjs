import assert from "node:assert/strict"
import { after, before, beforeEach, test } from "node:test"
import { setClock } from "../lib/clock.mjs"
import { person } from "../lib/person.mjs"
import { startRig } from "../rig.mjs"

/** His calendar shows whole days as they are, catches up with what others add, and deletes where he pressed. */
const HOUR = 3_600_000, zone = "America/Los_Angeles"
let rig, me, google
const today = () => new Date().toLocaleDateString("en-CA", { timeZone: zone })
const day = (n) => { const d = new Date(today() + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10) }
const time = (ms) => ({ dateTime: new Date(ms).toISOString(), timeZone: zone })
const add = (id, summary, start) => google.add({ id, summary, start: time(start), end: time(start + HOUR / 2) })
/** The Tuesday of the week on screen. */
const tuesday = () => 2 - new Date(today() + "T12:00:00Z").getUTCDay()
const long = (n) => new Date(day(n) + "T12:00:00Z").toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric", timeZone: "UTC" })

before(async () => {
  // Always late morning: the left column names only some of what is ahead, and which depends on the hour
  setClock()
  rig = await startRig({ next: true, connected: ["gmail", "googlecalendar"], keysVars: { RESPONSES_IN_FLIGHT_PER_INSTALL: "64", RESPONSES_PER_MINUTE: "600" } })
  rig.services.calendarRole = "owner"
  google = rig.services.google
  google.add({ id: "off", summary: "Day off", start: { date: day(tuesday()) }, end: { date: day(tuesday() + 1) } })
  add("gym", "Morning swim", Date.now() + 2 * HOUR)
  me = await person(rig, { width: 1263, height: 686, dark: true })
  me.page.setDefaultTimeout(15_000)
  await me.sees("Design review", 30_000)
  await me.go("Calendar")
})
beforeEach(() => rig.cloud.rested(rig.account))
after(async () => { await me?.close(); await rig?.stop() })

const inGrid = (title) => me.page.locator("[data-remy-calendar]").getByRole("button", { name: new RegExp(title) }).last()
const writes = () => google.writes.splice(0).map(({ method, event_id }) => method + " " + event_id)
const until = async (what, check) => {
  for (let tries = 0; tries < 300; tries++) { if (await check()) return; await me.page.waitForTimeout(50) }
  assert.fail("never happened: " + what)
}

test("a whole-day event covers its own days, and Google gets the days he drags it to", async () => {
  const { page } = me, bar = inGrid("Day off")
  const label = () => bar.getAttribute("aria-label")
  const stored = () => [google.rows.get("off").start.date, google.rows.get("off").end.date]
  await bar.waitFor()
  assert.equal(await label(), "Day off, all day, " + long(tuesday()))
  await page.waitForTimeout(1_000)
  const box = await bar.boundingBox(), y = box.y + box.height / 2, edge = box.x + box.width - 2, column = 124
  await page.mouse.move(edge, y)
  await page.mouse.down()
  for (let i = 1; i <= 10; i++) await page.mouse.move(edge + column * i / 10, y, { steps: 2 })
  await page.waitForTimeout(100)
  await page.mouse.up()
  await until("Google hears of the stretch", () => stored()[1] === day(tuesday() + 2))
  assert.equal(stored()[0], day(tuesday()))
  await until("the same two days on screen", async () => await label() === `Day off, all day, ${long(tuesday())} to ${long(tuesday() + 1)}`)
  writes()
})

test("a meeting someone else added shows in the week as soon as the left column names it", async () => {
  add("budget", "Budget call", Date.now() + HOUR)
  await me.reopen()
  await me.go("Calendar")
  await me.page.getByRole("complementary", { name: "Today" }).getByText("Budget call").first().waitFor()
  await me.page.locator("[data-remy-calendar] > :not(aside)").getByRole("button", { name: /Budget call/ }).first().waitFor()
})

test("a meeting someone adds to next week shows when he comes back to it, in the time one read takes", async () => {
  const next = () => me.page.getByRole("button", { name: /^Next week$/i }).first().click()
  const closed = () => me.page.locator("[data-remy-calendar]").getByRole("button", { name: /School closed/ })
  add("offsite", "Offsite planning", Date.parse(day(tuesday() + 7) + "T18:00:00Z"))
  await rig.cloud.aged(rig.account, 2 * HOUR)
  await me.reopen()
  await me.go("Calendar")
  await next()
  await inGrid("Offsite planning").waitFor()
  add("school", "School closed", Date.parse(day(tuesday() + 7) + "T20:00:00Z"))
  await me.reopen()
  await me.go("Calendar")
  await next()
  await inGrid("Offsite planning").waitFor()
  await me.page.waitForTimeout(2_000)
  assert.equal(await closed().count(), 0, "a week read a moment ago isn't read again")
  await rig.cloud.rested(rig.account)
  await rig.cloud.aged(rig.account, 16 * 60_000)
  await me.reopen()
  await me.go("Calendar")
  await next()
  await inGrid("Offsite planning").waitFor()
  await closed().first().waitFor()
  assert.equal(await inGrid("Offsite planning").count(), 1)
  await me.reopen()
  await me.go("Calendar")
})

test("deleting his own event takes it away at once, and Google hears of it only once Undo is over", async () => {
  const { page } = me
  const press = async () => { await inGrid("Morning swim").click({ button: "right" }); await page.getByText("Delete", { exact: true }).click(); await inGrid("Morning swim").waitFor({ state: "detached" }) }
  await press()
  await page.getByRole("button", { name: "Undo" }).click()
  await inGrid("Morning swim").waitFor()
  await page.waitForTimeout(7_000)
  assert.deepEqual(writes(), [])
  await press()
  assert.deepEqual(writes(), [])
  await until("Google hears of the delete", () => google.writes.length)
  assert.deepEqual(writes(), ["DELETE gym"])
  assert.deepEqual(google.emails, [])
  await page.waitForTimeout(1_000)
  assert.equal(await inGrid("Morning swim").count(), 0)
  assert.deepEqual(me.errors, [])
})

test("an event he deletes just before quitting Remy stays", async () => {
  add("walk", "Evening walk", Date.now() + 3 * HOUR)
  await me.reopen()
  await me.go("Calendar")
  await inGrid("Evening walk").click({ button: "right" })
  await me.page.getByText("Delete", { exact: true }).click()
  await inGrid("Evening walk").waitFor({ state: "detached" })
  await me.reopen()
  await me.go("Calendar")
  await inGrid("Evening walk").waitFor()
  assert.deepEqual(writes(), [])
})

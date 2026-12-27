import assert from "node:assert/strict"
import { after, before, beforeEach, test } from "node:test"
import { setClock, shiftDate } from "../lib/clock.mjs"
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

test("Year marks every day with events in the year he looks at, and coming back to it reads Google no more", async () => {
  const { page } = me, year = today().slice(0, 4)
  add("dentist", "Dentist", Date.parse(year + "-01-05T18:00:00Z"))
  google.add({ id: "camp", summary: "Camp", start: { date: year + "-07-10" }, end: { date: year + "-07-13" } })
  const on = (date) => page.locator(`[data-remy-calendar] table button[data-date="${date}"]`).getAttribute("aria-label")
  // Reads of the week, today and what is ahead, up to 14 days each, may still be landing
  const reads = () => rig.services.calls.filter(({ tool, args }) => tool === "GOOGLECALENDAR_EVENTS_LIST" && Date.parse(args.timeMax) - Date.parse(args.timeMin) > 20 * 24 * HOUR).length
  const view = async (key, heading) => { await page.getByRole("region", { name: "Calendar grid" }).focus(); await page.keyboard.press(key); await heading.waitFor() }
  const months = page.getByRole("grid", { name: "July " + year }), week = page.getByRole("button", { name: /^Next week$/i }).first()
  const before = reads()
  await view("y", months)
  await until("January has its dot", async () => /1 event$/.test(await on(year + "-01-05")))
  for (const date of ["-07-10", "-07-11", "-07-12"]) assert.match(await on(year + date), /1 event$/)
  for (const date of ["-07-09", "-07-13"]) assert.doesNotMatch(await on(year + date), /event/)
  assert.match(await on(day(tuesday())), /event/)
  assert.equal(await page.getByText("Loading events…").count(), 0)
  await me.shot("calendar-year")
  const once = reads()
  assert.ok(once - before <= 4, "a year is read in two parts of each calendar, not " + (once - before) + " reads")
  await view("w", week)
  await page.waitForTimeout(1_500)
  const since = reads()
  await view("y", months)
  await until("January has its dot again", async () => /1 event$/.test(await on(year + "-01-05")))
  await page.waitForTimeout(1_500)
  assert.equal(reads(), since)
  await view("w", week)
  google.rows.delete("dentist")
  google.rows.delete("camp")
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

test("a strict week read still fails, but the saved event reflects Google’s independently confirmed permissions", async () => {
  const MIN = 60_000
  rig.services.calendarRole = "reader"
  add("planning-access", "Planning access", Date.parse(day(tuesday() + 7) + "T20:00:00Z"))
  await rig.cloud.aged(rig.account, 2 * HOUR)
  await me.reopen()
  await me.go("Calendar")
  await me.page.getByRole("button", { name: /^Next week$/i }).first().click()

  const bar = inGrid("Planning access"), { page } = me
  const grid = ({ id }) => id?.startsWith("grid-")
  const initial = () => rig.mac.frames.findLast(({ to, message }) =>
    to === "mac" && message.type === "calendar" && grid(message) && message.events?.some(e => e.title === "Planning access"))?.message
  await until("the Brain supplied the week", initial)
  await bar.waitFor()
  const drawn = await bar.getAttribute("aria-label")
  const calendar = initial().calendars.find(c => initial().events.some(e => e.title === "Planning access" && e.calendar === c.id))
  assert.equal(calendar.writable, false)
  const before = initial().calendar_evidence[calendar.id].list_at
  const shown = async (writable) => {
    await bar.click()
    const edit = page.getByRole("button", { name: "Edit", exact: true })
    if (writable) {
      await edit.waitFor()
      assert.ok(await edit.isEnabled())
    } else await edit.waitFor({ state: "hidden" })
    await page.keyboard.press("Escape")
  }
  const wake = () => page.evaluate(() => {
    for (const visible of [false, true]) {
      window.dispatchEvent(new CustomEvent("remy:window", { detail: { visible, key: visible } }))
    }
  })

  const clear = rig.fault("GOOGLECALENDAR_EVENTS_LIST", { status: 400 })
  try {
    await page.evaluate(shiftDate, 6 * MIN)
    let previous = before
    for (const writable of [true, false]) {
      rig.services.calendarRole = writable ? "owner" : "reader"
      await rig.cloud.aged(rig.account, MIN)
      const from = rig.mac.frames.length, pageFrom = rig.mac.pageFrames.length
      await wake()
      const frames = () => rig.mac.frames.slice(from)
      const request = () => frames().find(({ to, message }) => to === "brain" && message.type === "calendar.get" &&
        grid(message) && message.check_today && message.from === initial().from)?.message
      const reply = () => frames().find(({ to, message }) => to === "mac" && request() && message.id === request().id)?.message
      await until("the same week’s strict read reaches the Brain and fails", reply)
      const answer = reply()
      assert.equal(answer.type, "error")
      assert.match(answer.error, /Couldn't load your calendar/)
      assert.ok(answer.checks.some(c => c.key === calendar.connection_key && c.status === "failed"))
      const permission = answer.calendar_permissions.find(c => c.id === calendar.id)
      assert.deepEqual(permission, { id: calendar.id, source: "googlecalendar", connection_key: calendar.connection_key, writable, list_at: permission.list_at })
      assert.ok(permission.list_at > previous)
      previous = permission.list_at
      for (const key of ["events", "calendars", "calendar_evidence", "age", "oldest_at"]) assert.ok(!(key in answer), key)
      assert.deepEqual(rig.mac.pageFrames.slice(pageFrom).find(({ to, message }) => to === "page" && message.type === "error" && message.id === answer.id)?.message, answer)
      assert.equal(await bar.getAttribute("aria-label"), drawn)
      await shown(writable)
    }
    assert.deepEqual(writes(), [])
  } finally {
    clear()
    rig.services.calendarRole = "owner"
  }
})

import assert from "node:assert/strict"
import { after, before, beforeEach, test } from "node:test"
import { person } from "../lib/person.mjs"
import { startRig } from "../rig.mjs"

/** He answers an invite in one place, and every other place and window says so with nothing reloaded. */
const DAY = 86_400_000
const DANA = "dana@acme.co"
let rig, me, other
before(async () => {
  rig = await startRig({ connected: ["gmail", "googlecalendar"], next: true })
  const { world, calendars } = rig.services
  const noon = new Date(new Date().toLocaleDateString("en-US", { timeZone: "America/Los_Angeles" }) + " 11:00:00 GMT-0800").getTime()
  const him = world.events.flatMap(({ attendees }) => attendees).find(({ self }) => self).email
  const invite = (id, summary, day, more = {}) => world.events.push({ id, summary, start: noon + day * DAY, end: noon + day * DAY + 3_600_000, tz: "America/Los_Angeles", organizerSelf: false, organizer: DANA, status: "confirmed",
    attendees: [{ email: him, self: true, responseStatus: "needsAction" }, { email: "maya@acme.co", responseStatus: "accepted" }], ...more })
  invite("kick1", "Kickoff with Northwind", 1)
  invite("budg1", "Budget check", 1, { start: noon + DAY + 2 * 3_600_000, end: noon + DAY + 3 * 3_600_000 })
  for (const week of [0, 1, 2]) invite("crit1_" + week, "Design critique", 1 + week * 7, { recurring: "RRULE:FREQ=WEEKLY", start: noon + (1 + week * 7) * DAY - 3 * 3_600_000, end: noon + (1 + week * 7) * DAY - 2 * 3_600_000 })
  const iso = (at) => new Date(at).toISOString()
  calendars.push({ id: "team@group.calendar.example", summary: "Team", accessRole: "reader", selected: true, events: [{ id: "team1", status: "confirmed", summary: "Team offsite", organizer: { email: DANA }, start: { dateTime: iso(noon + DAY + 5 * 3_600_000) }, end: { dateTime: iso(noon + DAY + 6 * 3_600_000) },
    attendees: [{ email: "team@group.calendar.example", self: true, responseStatus: "needsAction" }] }] })
  me = await person(rig, { width: 1263, height: 686, dark: true })
  me.page.setDefaultTimeout(15_000)
  await me.sees("Design review", 30_000)
})
// The tests send more in a row than a person does, and the Brain takes 60 messages at once from a home, then one a second.
beforeEach(() => rig.cloud.rested(rig.account))
after(async () => { await me?.close(); await rig?.stop() })

const settle = (ms) => new Promise((done) => setTimeout(done, ms))
const patches = () => rig.services.calls.filter(({ tool }) => tool === "GOOGLECALENDAR_PATCH_EVENT").map(({ args }) => args)
const going = (within) => within.getByRole("radiogroup", { name: "Going?" })
/** The card marks his choice before Google has it, so this waits for the answer to be in. */
const says = async (within, answer) => { await within.locator("[aria-label='Going?']:not([aria-busy])").getByRole("radio", { name: answer, exact: true, checked: true }).waitFor() }
const row = (title) => me.page.locator("[data-item]").filter({ hasText: title }).first()
const needsYou = async () => {
  await me.go("Home")
  await me.page.getByRole("button", { name: /^Needs you/ }).first().click()
  await me.page.locator("[data-item]").first().waitFor()
}
/** Opens the event from ⌘K and returns its card. */
const search = async (title, page = me.page, nth = 0) => {
  await page.keyboard.press("Meta+k")
  await page.getByPlaceholder(/^Search/).fill(title)
  await page.getByRole("option", { name: new RegExp(title) }).nth(nth).click()
  const card = page.getByRole("dialog").filter({ hasText: title })
  await card.waitFor()
  return card
}
const grid = async (title) => {
  await me.go("Calendar")
  const calendar = me.page.getByRole("region", { name: "Calendar grid" })
  if (new Date().toLocaleDateString("en-US", { timeZone: "America/Los_Angeles", weekday: "short" }) === "Sat") {
    await calendar.getByRole("button", { name: "Today", exact: true }).click()
    await calendar.getByRole("button", { name: "Next week", exact: true }).click()
  }
  await calendar.getByRole("button", { name: new RegExp(title) }).first().click()
  const card = me.page.locator("[data-calendar-popover]").filter({ visible: true }).first()
  await card.waitFor()
  return card
}
const close = async (page = me.page) => { for (let n = 0; n < 2; n++) await page.keyboard.press("Escape"); await settle(300) }

test("an answer on Home shows in Calendar, in search and in another window", async () => {
  other = await me.context.newPage()
  await other.goto(rig.url)
  await other.getByText("Design review").first().waitFor()
  const there = await search("Kickoff with Northwind", other)
  assert.equal(await going(there).getByRole("radio", { checked: true }).count(), 0)
  await needsYou()
  await me.shot("invites-home")
  assert.deepEqual(patches(), [])
  await going(row("Kickoff with Northwind")).getByRole("radio", { name: "Maybe" }).click()
  await me.sees("Said maybe to “Kickoff with Northwind”")
  await row("Kickoff with Northwind").waitFor({ state: "detached" })
  assert.deepEqual(patches(), [{ calendar_id: "primary", event_id: "kick1", rsvp_response: "tentative" }])
  await says(there, "Maybe")
  await other.close()
  await says(await grid("Kickoff with Northwind"), "Maybe")
  await me.shot("invites-grid")
  await close()
  await says(await search("Kickoff with Northwind"), "Maybe")
  await me.shot("invites-search")
})

test("he changes his answer from search, and Calendar follows", async () => {
  await going(me.page.getByRole("dialog").filter({ hasText: "Kickoff with Northwind" })).getByRole("radio", { name: "No", exact: true }).click()
  await says(me.page.getByRole("dialog").filter({ hasText: "Kickoff with Northwind" }), "No")
  await close()
  await says(await grid("Kickoff with Northwind"), "No")
  await close()
  assert.deepEqual(patches().map(({ rsvp_response }) => rsvp_response), ["tentative", "declined"])
})

test("a repeating event asks which dates, and sends only what he chose", async () => {
  const sent = patches().length
  const card = await grid("Design critique")
  await going(card).getByRole("radio", { name: "Yes" }).click()
  await card.getByRole("button", { name: "All events" }).waitFor()
  await me.shot("invites-which-dates")
  assert.equal(patches().length, sent)
  await card.getByRole("button", { name: "This event" }).click()
  await says(card, "Yes")
  assert.deepEqual(patches().slice(sent).map(({ event_id }) => event_id), ["crit1_0"])
  await going(card).getByRole("radio", { name: "Maybe" }).click()
  await card.getByRole("button", { name: "All events" }).click()
  await says(card, "Maybe")
  assert.equal(patches()[sent + 1].event_id, "crit1r")
  assert.deepEqual(rig.services.world.events.filter(({ summary }) => summary === "Design critique").map(({ attendees }) => attendees[0].responseStatus), ["tentative", "tentative", "tentative"])
  await close()
})

test("a held Enter doesn't choose the dates for him, and Escape only takes the question away", async () => {
  const sent = patches().length
  const card = await search("Design critique")
  await going(card).getByRole("radio", { name: "No", exact: true }).focus()
  for (let n = 0; n < 4; n++) { await me.page.keyboard.down("Enter"); await settle(60) }
  await me.page.keyboard.up("Enter")
  await card.getByRole("button", { name: "This event" }).waitFor()
  await settle(700)
  assert.equal(patches().length, sent)
  await me.page.keyboard.press("Escape")
  await going(card).waitFor()
  assert.equal(await me.page.evaluate(() => document.activeElement.textContent), "No")
  await close()
})

test("an answer Google refuses leaves the old one and says so, and one it never confirms is never called sent", async () => {
  const card = await search("Budget check")
  const { faults } = rig.services
  faults.push({ match: "#GOOGLECALENDAR_PATCH_EVENT", status: 400, message: "Forbidden", times: 1 })
  await going(card).getByRole("radio", { name: "Yes" }).click()
  await card.getByRole("alert").waitFor()
  assert.equal(await going(card).getByRole("radio", { checked: true }).count(), 0)
  await me.shot("invites-refused")
  await settle(700)
  const sent = patches().length
  faults.push({ match: "#GOOGLECALENDAR_PATCH_EVENT", status: 504, message: "Timed out", times: 1 })
  await going(card).getByRole("radio", { name: "Yes" }).click()
  await card.getByText(/^Google hasn’t confirmed your yes/).waitFor({ timeout: 60_000 })
  assert.equal(await going(card).getByRole("radio", { checked: true }).count(), 0)
  assert.ok(patches().length <= sent + 1)
  await me.shot("invites-unconfirmed")
  await close()
})

test("an answer for every date that lands while he searches leaves his search working", async () => {
  const { faults } = rig.services
  const status = me.page.getByRole("dialog").getByRole("status")
  await me.page.keyboard.press("Meta+k")
  await me.page.getByPlaceholder(/^Search/).fill("Design critique")
  await status.filter({ hasText: "Searching Calendar" }).waitFor()
  await status.filter({ hasText: "Searching Calendar" }).waitFor({ state: "detached" })
  await me.page.getByRole("option", { name: /Design critique/ }).first().click()
  const card = me.page.getByRole("dialog").filter({ hasText: "Design critique" })
  faults.push({ match: "#GOOGLECALENDAR_PATCH_EVENT", delay: 4_000, times: 1 })
  await going(card).getByRole("radio", { name: "Yes" }).click()
  await card.getByRole("button", { name: "All events" }).click()
  await settle(700)
  await close()
  const slow = { match: "#GOOGLECALENDAR_EVENTS_LIST", delay: 3_500 }
  faults.push(slow)
  const asked = rig.mac.pageFrames.length
  await me.page.keyboard.press("Meta+k")
  await me.page.getByPlaceholder(/^Search/).fill("Budget check")
  await status.filter({ hasText: "Searching Calendar" }).waitFor()
  await status.filter({ hasText: "Searching Calendar" }).waitFor({ state: "detached" })
  faults.splice(faults.indexOf(slow), 1)
  assert.equal(await status.filter({ hasText: "Couldn’t search" }).count(), 0)
  assert.deepEqual(rig.mac.pageFrames.slice(asked).filter(({ to, message }) => to === "mac" && message.type === "calendar.find").map(({ message }) => message.query), ["Budget check", "Budget check", "Design critique"])
  await close()
  await says(await search("Design critique"), "Yes")
  await close()
})

test("an answer Google takes while the link is down is his answer, not a failure", async () => {
  const card = await search("Kickoff with Northwind")
  const sent = patches().length
  rig.services.faults.push({ match: "#GOOGLECALENDAR_PATCH_EVENT", delay: 6_000, times: 1 })
  await going(card).getByRole("radio", { name: "Yes" }).click()
  await settle(1_500)
  rig.mac.setOnline(false)
  await settle(500)
  rig.mac.setOnline(true)
  await says(card, "Yes")
  await settle(700)
  await going(card).getByRole("radio", { name: "Maybe" }).click()
  await says(card, "Maybe")
  assert.equal(await card.getByRole("alert").count(), 0)
  assert.deepEqual(patches().slice(sent).map(({ rsvp_response }) => rsvp_response), ["accepted", "tentative"])
  await close()
})

test("an event on a calendar he only sees has no answer to give", async () => {
  const card = await grid("Team offsite")
  await card.getByText("Team offsite").or(card.locator("input")).first().waitFor()
  assert.equal(await going(card).count(), 0)
  await me.shot("invites-shared")
  assert.deepEqual(me.errors.filter((line) => !/Failed to load resource/.test(line)), [])
})

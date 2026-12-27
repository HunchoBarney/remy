import assert from "node:assert/strict"
import { after, before, test } from "node:test"
import { person } from "../lib/person.mjs"
import { startRig } from "../rig.mjs"

/** He gives events guests and repeats, in Calendar and by asking Remy, and nobody is emailed before he says so. */
const HOUR = 3_600_000
let rig, me, google, noon, releaseToday
before(async () => {
  rig = await startRig({ next: true, connected: ["gmail", "googlecalendar"], keysVars: { RESPONSES_IN_FLIGHT_PER_INSTALL: "64", RESPONSES_PER_MINUTE: "600" } })
  rig.services.calendarRole = "owner"
  google = rig.services.google
  const at = new Date(new Date().toLocaleDateString("en-US", { timeZone: "America/Los_Angeles" }) + " 14:00:00 GMT-0800").getTime()
  noon = at - 2 * HOUR
  const time = (ms) => ({ dateTime: new Date(ms).toISOString(), timeZone: "America/Los_Angeles" })
  const event = (id, summary, start, more) => google.add({ id, summary, start: time(start), end: time(start + HOUR / 2), ...more })
  const guests = [{ email: "sam@riverastudio.dev", responseStatus: "accepted" }, { email: "priya.shah@acme.co", displayName: "Priya Shah", responseStatus: "accepted" }, { email: "theo@acme.co" }]
  event("standup", "Standup", at, { recurrence: ["RRULE:FREQ=WEEKLY"], attendees: guests })
  event("review", "Site review", at + 2 * HOUR, { recurrence: ["RRULE:FREQ=WEEKLY"], attendees: guests })
  event("planning", "Planning", at + 4 * HOUR, { recurrence: ["RRULE:FREQ=WEEKLY"], attendees: guests })
  event("call", "Short call", noon)
  me = await person(rig, { width: 1263, height: 686, dark: true })
  me.page.setDefaultTimeout(15_000)
  await me.sees("Design review", 30_000)
})
after(async () => { releaseToday?.(); await me?.close(); await rig?.stop() })

const box = (title) => me.page.getByRole("dialog").filter({ hasText: title })
/** The left column names an event "Standup at 2:00 PM", the days "Standup, 2:00 PM to 2:30 PM". */
const inGrid = (title) => me.page.locator("[data-remy-calendar]").getByRole("button", { name: new RegExp(title + ",") }).last()
/** Every change Google was sent since the last look, and who it emailed. */
const sent = () => ({ writes: google.writes.splice(0), emails: google.emails.splice(0).map(({ to, kind }) => kind + " " + to).sort() })
const until = async (what, check) => {
  for (let tries = 0; tries < 200; tries++) { if (check()) return; await me.page.waitForTimeout(50) }
  assert.fail("never happened: " + what)
}

test("a new event repeats and invites two people with one press", async () => {
  await me.go("Calendar")
  await me.page.getByRole("button", { name: "New event" }).click()
  const add = box("New event")
  await add.getByLabel("Event title and time").fill("Dinner tomorrow at 7pm")
  await add.getByRole("button", { name: "Edit", exact: true }).click()
  await add.getByLabel("Add guests").fill("maya@acme.co, theo@acme.co, ")
  await add.getByLabel("Repeat", { exact: true }).selectOption("2")
  assert.deepEqual(sent(), { writes: [], emails: [] })
  const send = rig.mac.send, held = []
  rig.mac.send = (message) => {
    if (message.type === "calendar" && message.id?.startsWith("calendar-load-")) held.push(message)
    else send.call(rig.mac, message)
  }
  releaseToday = () => {
    rig.mac.send = send
    releaseToday = undefined
    for (const message of held) send.call(rig.mac, message)
  }
  await add.getByRole("button", { name: "Add event" }).click()
  await add.waitFor({ state: "detached" })
  const { writes, emails } = sent()
  assert.equal(writes.length, 1)
  assert.match(JSON.stringify(writes[0]), /"summary":"Dinner"[\s\S]*RRULE:FREQ=/)
  assert.deepEqual(emails, ["invite maya@acme.co", "invite theo@acme.co"])
})

test("a line with a range and a place, and one with several days, are added as written", async () => {
  const add = box("New event"), line = async (words, shown) => {
    await me.page.getByRole("button", { name: "New event" }).click()
    await add.getByLabel("Event title and time").fill(words)
    await add.getByText(shown).waitFor()
    const confirm = add.getByRole("button", { name: "Add event", exact: true })
    if (releaseToday) {
      await add.getByText("Waiting for current calendars", { exact: true }).waitFor()
      assert.equal(await confirm.isEnabled(), false)
      console.log("Calendar repro: Supper preview is visible while Add event is disabled")
      try { await add.getByLabel("Event title and time").press("Enter") } finally { releaseToday?.() }
      await confirm.and(me.page.locator(":enabled")).waitFor()
      console.log("Calendar repro: the refresh arrived and enabled Add event, but the dialog is still open")
    } else await add.getByLabel("Event title and time").press("Enter")
    await add.waitFor({ state: "detached" })
  }
  const made = (title) => [...google.rows.values()].find(({ summary }) => summary === title)
  const day = (from, how) => new Date(Date.now() + from * 24 * HOUR).toLocaleDateString(how ? "en-US" : "en-CA", { timeZone: "America/Los_Angeles", ...how })
  const said = (from) => day(from, { month: "short", day: "numeric" })

  await line("Supper with Priya tomorrow 7pm to 9pm at Nopa", /Supper with Priya · .* · 7:00 PM – 9:00 PM/)
  const supper = made("Supper with Priya")
  assert.equal(supper.location, "Nopa")
  assert.equal(new Date(supper.end.dateTime) - new Date(supper.start.dateTime), 2 * HOUR)

  await line(`Vacation ${said(4)} to ${said(9)}`, new RegExp(`Vacation · .*${said(4)} – .*${said(9)}`))
  const { start, end } = made("Vacation")
  assert.deepEqual([start.date, end.date], [day(4), day(10)])
  sent()
})

test("a half-hour event dragged by its top edge moves, keeps its length, and ⌘Z puts it back", async () => {
  const times = () => { const { start, end } = google.rows.get("call"); return [start, end].map(({ dateTime }) => (new Date(dateTime) - noon) / HOUR) }
  await me.page.getByRole("button", { name: "Today", exact: true }).click()
  const call = inGrid("Short call")
  await call.scrollIntoViewIfNeeded()
  const { x, y, height } = await call.boundingBox()
  assert.ok(height < 30, `${height} px tall`)
  await me.page.mouse.move(x + 20, y + 5)
  await me.page.mouse.down()
  await me.page.mouse.move(x + 20, y + 5 - height * 2, { steps: 10 })
  await me.page.mouse.up()
  await until("the move", () => times()[0] === -1)
  assert.deepEqual(times(), [-1, -0.5])
  await me.page.getByText(/“Short call” is now/).first().waitFor()
  await me.page.keyboard.press("Control+z")
  await until("the undo", () => times()[0] === 0)
  assert.deepEqual(times(), [0, 0.5])
  // Its card is still open, over the events below it
  await me.page.getByRole("dialog", { name: "Event details" }).getByRole("button", { name: "Close" }).click()
  sent()
})

test("one date of a repeating event gets a guest and a new title, and the others stay as they were", async () => {
  await inGrid("Standup").click()
  await me.page.getByRole("button", { name: "Edit", exact: true }).first().click()
  const edit = box("Edit event")
  await edit.getByLabel("Title").fill("Team standup")
  await edit.getByLabel("Add guests").fill("jordan.lee@gmail.com, ")
  await edit.getByText("This event", { exact: true }).waitFor()
  await edit.getByRole("button", { name: "Save" }).click()
  await edit.waitFor({ state: "detached" })
  const { writes, emails } = sent()
  assert.deepEqual([writes.length, writes[0].method, /^standup_/.test(writes[0].event_id)], [1, "PATCH", true])
  assert.deepEqual(emails, ["invite jordan.lee@gmail.com", "update priya.shah@acme.co", "update theo@acme.co"])
  assert.equal(google.rows.get("standup").summary, "Standup")
  await inGrid("Team standup").waitFor()
})

test("deleting every date asks first, and tells the guests", async () => {
  await inGrid("Site review").click({ button: "right" })
  await me.page.getByText("Delete", { exact: true }).click()
  const ask = box("Delete “Site review”")
  await ask.getByText("All events").click()
  await ask.getByRole("button", { name: "Delete" }).click()
  await ask.waitFor({ state: "detached" })
  const { writes, emails } = sent()
  assert.deepEqual(writes.map(({ method, event_id }) => [method, event_id]), [["DELETE", "review"]])
  assert.deepEqual(emails, ["cancel priya.shah@acme.co", "cancel theo@acme.co"])
  await inGrid("Site review").waitFor({ state: "detached" })
})

test("Remy invites someone only after his yes, and sends nothing on a no or once the event has changed", async () => {
  const { page } = me, main = page.getByRole("main")
  const text = (n) => "Invite Maya to all planning, take " + n
  const today = new Date().toLocaleDateString("en-CA", { timeZone: "America/Los_Angeles" })
  rig.model.override = (body) => {
    const input = JSON.stringify(body.input)
    if (!input.includes("Invite Maya to all planning") || body.text?.format) return
    if (/it's done/.test(input)) return "Maya is on all planning."
    if (/He said no|nothing changed/.test(input)) return "Nothing was sent."
    if (input.includes("He has been asked")) return "Say yes when you're ready."
    const id = /googlecalendar:[^"\\]*planning[^"\\]*/.exec(input)?.[0]
    return id ? { tool: "agenda", args: { action: "change", id, dates: "all", add_guests: [{ email: "maya@acme.co", name: "Maya" }] } } : { tool: "agenda", args: { action: "list", from: today, to: today } }
  }
  const card = main.getByRole("article", { name: /^Invite Maya to "/ })
  const ask = async (n) => { await me.go("Home"); await me.ask(text(n)); await card.waitFor(); assert.deepEqual(sent(), { writes: [], emails: [] }) }

  await ask("one")
  await card.getByText(/Google Calendar emails .*theo@acme\.co.*Maya \(maya@acme\.co\)/).waitFor()
  await card.getByText("Every date").waitFor()
  await card.getByRole("button", { name: "Not now" }).click()
  await main.getByText("Nothing was sent.").waitFor()

  await ask("two")
  google.rows.get("planning").summary = "Sprint planning"
  await card.getByRole("button", { name: "Invite" }).click()
  await main.getByText("Nothing was sent.").waitFor()
  assert.deepEqual(sent(), { writes: [], emails: [] })
  google.rows.get("planning").summary = "Planning"

  await ask("three")
  await card.getByRole("button", { name: "Invite" }).click()
  await until("the invite", () => google.writes.length)
  await main.getByText("Maya is on all planning.").waitFor()
  const { writes, emails } = sent()
  assert.deepEqual(writes.map(({ method, event_id }) => [method, event_id]), [["PATCH", "planning"]])
  assert.ok(emails.includes("invite maya@acme.co"))
  assert.deepEqual(me.errors, [])
})

import assert from "node:assert/strict"
import { after, before, beforeEach, test } from "node:test"
import { setClock } from "../lib/clock.mjs"
import { person } from "../lib/person.mjs"
import { startRig } from "../rig.mjs"

/** An event he drops stays where he dropped it however long Google takes, and what Remy says about it is true. */
const HOUR = 3_600_000, zone = "America/Los_Angeles", SAVE = "GOOGLECALENDAR_PATCH_EVENT", READ = "GOOGLECALENDAR_EVENTS_LIST"
let rig, me, google, base
const hour = (n) => base + n * HOUR
const time = (ms) => ({ dateTime: new Date(ms).toISOString(), timeZone: zone })
const says = (ms) => new Date(ms).toLocaleTimeString("en-US", { timeZone: zone, hour: "numeric", minute: "2-digit" })

before(async () => {
  setClock()
  const now = new Date()
  base = now.getTime() - now.getTime() % HOUR
  rig = await startRig({ next: true, connected: ["gmail", "googlecalendar"], keysVars: { RESPONSES_IN_FLIGHT_PER_INSTALL: "64", RESPONSES_PER_MINUTE: "600" } })
  rig.services.calendarRole = "owner"
  google = rig.services.google
  google.add({ id: "gym", summary: "Morning swim", start: time(hour(2)), end: time(hour(3)) })
  me = await person(rig, { width: 1263, height: 686, dark: true })
  me.page.setDefaultTimeout(15_000)
  await me.sees("Design review", 30_000)
  await me.go("Calendar")
  await swim().waitFor()
})
beforeEach(async () => {
  rig.services.faults.length = 0
  await rig.cloud.rested(rig.account)
  if (stored() === hour(2)) return
  Object.assign(google.rows.get("gym"), { start: time(hour(2)), end: time(hour(3)) })
  await rig.cloud.aged(rig.account, 2 * HOUR)
  await me.reopen()
  await me.go("Calendar")
  await swim().waitFor()
  await until("the old place again", async () => (await swim().getAttribute("aria-label")).includes(says(hour(2)) + " to"))
})
after(async () => { await me?.close(); await rig?.stop() })

const swim = () => me.page.locator("[data-remy-calendar] > :not(aside)").getByRole("button", { name: /^Morning swim,/ }).last()
const stored = () => Date.parse(google.rows.get("gym").start.dateTime)
const until = async (what, check) => {
  for (let tries = 0; tries < 400; tries++) { if (await check()) return; await me.page.waitForTimeout(50) }
  assert.fail("never happened: " + what)
}
/** The messages that say it is now here, or anywhere. One that is fading out has been taken down already. */
const message = (ms) => me.page.locator("[data-sonner-toast]:not([data-removed=true])").filter({ hasText: "“Morning swim” is now " + (ms ? says(ms) : "") })
const said = () => message().count()
/** Notes every place the event is drawn in from now on, frame by frame, and every message that says it is somewhere else. */
const watch = () => me.page.evaluate(() => {
  const seen = window.seen = [], lies = window.lies = []
  let wrong = 0, since = performance.now()
  const look = () => {
    if (window.seen !== seen) return
    const now = [...document.querySelectorAll("[data-remy-calendar] > :not(aside) [aria-label^='Morning swim,']")].map((one) => one.getAttribute("aria-label")).join(" + ") || "nowhere"
    if (seen.at(-1) !== now) seen.push(now)
    const [, from, to] = /is now (.+) – (.+ .M)/.exec([...document.querySelectorAll("[data-sonner-toast]:not([data-removed=true])")].map((one) => one.textContent).join()) ?? []
    // Closing a message takes a few frames, however long the page takes to draw one: six are 100 ms on a quick page
    if (!from || now.includes(`${from} to ${to}`)) [wrong, since] = [0, performance.now()]
    else if (++wrong > 6 || performance.now() - since > 1_000) lies.push(`${from} – ${to} while at ${now}`)
    requestAnimationFrame(look)
  }
  look()
})
const seen = () => me.page.evaluate(() => window.seen)
const lies = () => me.page.evaluate(() => [...new Set(window.lies)])
/** Drags it from wherever it is drawn to start at this time, and lets go. */
const drag = async (to) => {
  const { page } = me
  await page.keyboard.press("Escape")
  await swim().scrollIntoViewIfNeeded()
  await page.waitForTimeout(300)
  const drawn = await swim().getAttribute("aria-label")
  const hours = [-3, -2, -1, 1, 2, 3].find((n) => drawn.includes(`, ${says(to - n * HOUR)} to`))
  assert.ok(hours, `${drawn} is not within reach of ${says(to)}`)
  const box = await swim().boundingBox(), x = box.x + box.width / 2, y = box.y + box.height / 2
  await page.mouse.move(x, y)
  await page.mouse.down()
  await page.mouse.move(x, y + (box.height + 1) * hours, { steps: 12 })
  await page.waitForTimeout(100)
  await page.mouse.up()
  await watch()
}

for (const [save, read] of [[0, 0], [1_500, 0], [5_000, 1_500]]) test(`a dropped event stays when Google takes ${save} ms to save and ${read} to read`, async () => {
  const was = stored()
  rig.fault(SAVE, { delay: save }); rig.fault(READ, { delay: read })
  await drag(was + HOUR)
  await until("Google has the new time", () => stored() === was + HOUR)
  await me.page.waitForTimeout(read * 2 + 1_500)
  const places = await seen()
  assert.equal(places.length, 1, "it was drawn in one place only")
  assert.ok(places[0].includes(says(was + HOUR)))
})

test("a read already on its way when he drops it never puts it back", async () => {
  const was = stored(), { list } = google
  await rig.cloud.aged(rig.account, 10 * 60_000)
  await me.reopen()
  // Home's day is busy until it is read again, and nothing saved can be moved until then
  await me.sees("Design review")
  await me.page.locator("[aria-busy=true]").filter({ hasText: "Design review" }).waitFor({ state: "detached" })
  await rig.cloud.aged(rig.account, 10 * 60_000)

  const { page } = me, since = rig.mac.frames.length
  const { promise: hold, resolve: release } = Promise.withResolvers()
  let reading, receipt, behind = 0
  google.list = (args) => {
    const snapshot = list.call(google, args)
    if (reading || !args.singleEvents || args.query) return snapshot
    const grid = rig.mac.frames.slice(since).findLast(({ to, message }) => to === "brain" &&
      message.type === "calendar.get" && message.id.startsWith("grid-") &&
      message.from === Date.parse(args.timeMin) && message.to === Date.parse(args.timeMax))
    if (!grid || !snapshot.items.some(({ id, start, end }) =>
      id === "gym" && Date.parse(start.dateTime) === was && Date.parse(end.dateTime) === was + HOUR)) return snapshot
    reading = grid.message.id
    return hold.then(() => {
      if (stored() === was + HOUR) behind++
      return snapshot
    })
  }
  try {
    await me.go("Calendar")
    await swim().waitFor()
    await until("Google is holding Calendar's read of the old swim", () => reading)
    assert.equal(stored(), was)
    receipt = await page.evaluateHandle((id) => {
      const receive = window.remy.receive
      let painted = false
      const restore = () => { window.remy.receive = receive }
      window.remy.receive = (message) => {
        receive(message)
        if (message.id === id && message.type === "calendar" && message.part === "brain") {
          restore()
          requestAnimationFrame(() => requestAnimationFrame(() => { painted = true }))
        }
      }
      return { restore, painted: () => painted }
    }, reading)
    await drag(was + HOUR)
    await until("Google has the new time", () => stored() === was + HOUR)
    release()
    await until("Calendar has painted after the held read", () => receipt.evaluate((read) => read.painted()))
  } finally {
    release()
    google.list = list
    if (receipt) {
      await receipt.evaluate((read) => read.restore())
      await receipt.dispose()
    }
  }
  assert.ok(behind, "no read was on its way")
  const places = await seen()
  assert.equal(places.length, 1, places.join(" | "))
  assert.ok(places[0].startsWith(`Morning swim, ${says(was + HOUR)} to ${says(was + 2 * HOUR)}, `), places[0])
})

for (const pause of [0, 500, 1_000, 1_500]) test(`two moves ${pause} ms apart leave one true message, and its Undo works`, async () => {
  const { page } = me, was = stored()
  rig.fault(SAVE, { delay: 1_500 })
  await drag(was + HOUR)
  await page.waitForTimeout(pause)
  await drag(was + 2 * HOUR)
  await until("both saves", () => stored() === was + 2 * HOUR)
  await page.getByText(`“Morning swim” is now ${says(was + 2 * HOUR)}`).waitFor()
  await page.waitForTimeout(700)
  assert.deepEqual([await said(), (await seen()).length, await lies()], [1, 1, []])
  await page.getByRole("button", { name: "Undo" }).click()
  await until("Google hears of the Undo", () => stored() === was + HOUR)
  await page.waitForTimeout(1_500)
  assert.deepEqual([(await seen()).length, await lies()], [2, []])
})

test("a stretch shows at once and stays, and what he saves in Edit event stays from when it is saved", async () => {
  const { page } = me, was = stored(), row = () => google.rows.get("gym")
  await page.keyboard.press("Escape")
  await swim().scrollIntoViewIfNeeded()
  await page.waitForTimeout(300)
  rig.fault(SAVE, { delay: 2_000 }); rig.fault(READ, { delay: 1_000 })
  const box = await swim().boundingBox(), x = box.x + box.width / 2, y = box.y + box.height - 2
  await page.mouse.move(x, y)
  await page.mouse.down()
  await page.mouse.move(x, y + box.height + 1, { steps: 12 })
  await page.waitForTimeout(100)
  await page.mouse.up()
  await watch()
  await until("Google has the stretch", () => Date.parse(row().end.dateTime) === was + 2 * HOUR)
  await page.waitForTimeout(3_000)
  const places = await seen()
  assert.deepEqual([places.length, await lies()], [1, []])
  assert.ok(places[0].includes(`${says(was)} to ${says(was + 2 * HOUR)}`), places[0])
  await page.keyboard.press("Escape")
  for (const [change, drawn] of [
    [async () => { await page.getByLabel("Title", { exact: true }).fill("Morning swim, long"); await page.getByLabel("Start time", { exact: true }).fill("16:00") }, "Morning swim, long, 4:00 PM to 6:00 PM"],
    [() => page.getByRole("switch", { name: "All day" }).click(), "ll day"],
  ]) {
    await swim().click()
    await page.getByRole("button", { name: "Edit", exact: true }).click()
    await page.getByText("Changes are saved together.").waitFor({ state: "attached" })
    await change()
    await page.keyboard.press("Tab")
    await watch()
    await page.getByRole("button", { name: "Save", exact: true }).click()
    await page.getByRole("dialog", { name: "Edit event" }).waitFor({ state: "detached" })
    await page.waitForTimeout(4_000)
    const after = await seen()
    assert.equal(after.length, 2, after.join(" | "))
    assert.ok(after[1].includes(drawn), after[1])
  }
  Object.assign(row(), { summary: "Morning swim" })
})

test("⌘Z twice takes back both moves", async () => {
  const { page } = me, was = stored()
  await drag(was + HOUR)
  await drag(was + 2 * HOUR)
  for (const back of [1, 0]) {
    await message(was + (back + 1) * HOUR).waitFor()
    await page.waitForTimeout(500)
    await page.keyboard.press("Meta+z")
    await until(`Google has it ${back} hours later`, () => stored() === was + back * HOUR)
  }
  await until("it is drawn where it was", async () => (await swim().getAttribute("aria-label")).includes(`, ${says(was)} to`))
})

test("⌘Z takes back each move at once while Google is still saving", async () => {
  const { page } = me, was = stored()
  const drawn = async (hours) => (await swim().getAttribute("aria-label")).includes(`, ${says(was + hours * HOUR)} to`)
  rig.fault(SAVE, { delay: 1_500 })
  await drag(was + HOUR)
  await drag(was + 2 * HOUR)
  await message(was + 2 * HOUR).waitFor()
  for (const back of [1, 0]) {
    await page.keyboard.press("Meta+z")
    await until(`it is drawn ${back} hours later`, () => drawn(back))
  }
  assert.equal(stored(), was + 2 * HOUR, "Google hasn't answered yet")
  await until("Google has it where it was", () => stored() === was)
  assert.equal(Date.parse(google.rows.get("gym").end.dateTime), was + HOUR)
  assert.deepEqual(await lies(), [])
  await drag(was + HOUR)
  await page.keyboard.press("Meta+z")
  await until("it is back before its save is answered", () => drawn(0))
  assert.equal(stored(), was, "Google hasn't answered yet")
  await until("Google has the move", () => stored() === was + HOUR)
  await until("Google has it back", () => stored() === was)
  await page.waitForTimeout(1_500)
  assert.deepEqual([await drawn(0), await said(), await lies()], [true, 0, []])
})

test("a move Google refuses goes back, and Remy says so", async () => {
  const was = stored()
  rig.fault(SAVE, { delay: 1_000, status: 403, message: "Not allowed" })
  await drag(was + HOUR)
  await until("it is back", async () => (await swim().getAttribute("aria-label")).includes(`, ${says(was)} to`))
  await me.page.waitForTimeout(1_000)
  assert.equal((await seen()).length, 2)
  assert.equal(await said(), 0)
  await me.page.getByRole("alert").filter({ hasText: "Couldn't change your calendar" }).waitFor()
  assert.deepEqual([stored(), Date.parse(google.rows.get("gym").end.dateTime)], [was, was + HOUR])
})

test("a move Google takes too long to answer goes back, and shows once it lands", async () => {
  const was = stored()
  rig.fault(SAVE, { delay: 22_000, times: 1 })
  await drag(was + HOUR)
  await until("it is back", async () => (await swim().getAttribute("aria-label")).includes(`, ${says(was)} to`))
  await me.page.getByRole("alert").filter({ hasText: "didn't answer in time" }).waitFor()
  await until("Google has it", () => stored() === was + HOUR)
  await until("it is drawn where Google has it", async () => (await swim().getAttribute("aria-label")).includes(`, ${says(was + HOUR)} to`))
})

test("every view, the left column and Home draw it where he dropped it before Google answers", async () => {
  const { page } = me, was = stored()
  rig.fault(SAVE, { delay: 12_000 })
  await drag(was + HOUR)
  await page.keyboard.press("Escape")
  const reads = async (where) => (await page.locator(where).first().innerText()).replace(/\s+/g, " ")
  for (const [key, drawn] of [["d", "Morning swim 2–3 PM"], ["m", "2 PM Morning swim"], ["a", "Morning swim 2–3 PM"], ["w", "Morning swim 2–3 PM"]]) {
    await page.getByRole("region", { name: "Calendar grid" }).focus()
    await page.keyboard.press(key)
    await until(`${key} draws it at 2 PM`, async () => (await reads("[data-remy-calendar] > :not(aside)")).includes(drawn))
    assert.match(await reads("aside[aria-label=Today]"), /Next Morning swim In .{3,12} · 2:00 PM/)
  }
  await me.go("Home")
  await until("Home draws it at 2 PM", async () => (await reads("body")).includes("Morning swim 2:00 PM"))
  assert.equal(stored(), was, "Google hasn't answered yet")
  await until("Google has it", () => stored() === was + HOUR)
  await me.go("Calendar")
  await swim().waitFor()
})

test("the message keeps clear of the event he opens and of his day on Home, with its Undo in reach", async () => {
  const { page } = me, was = stored(), undo = page.getByRole("button", { name: "Undo" })
  // Undo stays for 6 seconds, which is too short to look at every size
  await page.evaluate(() => { const real = window.setTimeout; window.setTimeout = (run, ms, ...rest) => real(run, ms === 6000 ? 600_000 : ms, ...rest) })
  await drag(was + HOUR)
  await undo.waitFor()
  const looks = async (where) => {
    for (const [width, height] of [[1000, 686], [1600, 900], [1263, 686]]) {
      await page.setViewportSize({ width, height })
      await page.waitForTimeout(700)
      const { under, kept, reach } = await page.evaluate(() => {
        const notice = document.querySelector("[data-sonner-toast]"), at = notice.getBoundingClientRect()
        const clear = [...document.querySelectorAll("[data-clear]")].map((one) => one.getBoundingClientRect()).filter((box) => box.width && box.height)
        const button = notice.querySelector("button[data-action]"), box = button.getBoundingClientRect()
        return { kept: clear.length, reach: button.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)),
          under: clear.filter((box) => at.left < box.right && box.left < at.right && at.top < box.bottom && box.top < at.bottom).length }
      })
      assert.deepEqual([under, reach, await said()], [0, true, 1], where + " at " + width)
      if (width === 1263) assert.ok(kept, "nothing to keep clear of " + where)
    }
  }
  await page.keyboard.press("Escape")
  await swim().click()
  await page.getByRole("dialog", { name: "Event details" }).waitFor()
  await looks("beside the event")
  await page.keyboard.press("Escape")
  await me.go("Home")
  await looks("on Home")
  await undo.click()
  await until("Google hears of the Undo", () => stored() === was)
})

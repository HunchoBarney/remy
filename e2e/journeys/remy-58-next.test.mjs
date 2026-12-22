import assert from "node:assert/strict"
import { test } from "node:test"
import { setClockAt } from "../lib/clock.mjs"
import { person } from "../lib/person.mjs"
import { startRig } from "../rig.mjs"

/** At 11:55 PM Home still shows a next event at 12:07 AM tomorrow, without putting it on today's timeline. */
test("Home shows a next event just after midnight, worded as tomorrow", async () => {
  setClockAt(Date.parse("2026-12-23T07:55:00Z"))
  const rig = await startRig({ connected: ["googlecalendar"], next: true })
  let me
  try {
    const start = Date.parse("2026-12-23T08:07:00Z"), end = Date.parse("2026-12-23T08:37:00Z")
    rig.services.world.events.push({ id: "ev-late", summary: "Late call", start, end, tz: rig.mac.timeZone, location: "", attendees: [], organizerSelf: true, organizer: "karan@example.com", status: "confirmed" })
    me = await person(rig)
    await me.sees("Late call", 30_000)
    const next = me.page.locator(".day-next")
    const text = await next.innerText()
    assert.match(text, /Late call/)
    const minutes = await next.evaluate((el) => {
      const flow = el.querySelector("number-flow-react")
      return flow?._internals?.ariaLabel ?? flow?._data?.valueAsString ?? /in\s+(\d+)\s+min/.exec(el.textContent ?? "")?.[1] ?? null
    })
    assert.equal(minutes, "12")
    assert.match(text, /Tomorrow 12:07 AM – 12:37 AM/)
    assert.match(await next.locator("[data-press-row]").first().getAttribute("aria-label") ?? "", /Late call tomorrow at 12:07 AM/)
    assert.doesNotMatch(text, /Gym with Theo/)
    assert.equal(await me.page.locator(".day-gap").count(), 0)
    assert.doesNotMatch(await me.page.getByRole("region", { name: "Today" }).innerText(), /Late call/)
    assert.deepEqual(me.errors, [])
  } finally { await me?.close(); await rig.stop() }
})

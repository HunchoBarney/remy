import { describe, expect, it } from "vitest"
import type { RemyState } from "@/bridge/client"
import type { AgendaItem, CalEvent, CalendarSource } from "@/bridge/types"
import type { DetailedCalendarEvent } from "@/components/calendar-types"
import { calendarEventKey, canEditEventDescription, draftEvent, editEvent, eventDeletion, focusGaps, timelineEvents, todaySchedule } from "./calendar-adapt"

const before: CalEvent = {
  id: "mac:event",
  calendar: "mac:work",
  title: "Review",
  start: 1000,
  end: 2000,
  place: "Room 2",
  notes: "  Agenda: https://zoom.us/j/123  ",
  link: "https://zoom.us/j/123",
}

const editor: DetailedCalendarEvent = {
  id: before.id,
  calendarId: before.calendar,
  title: "Design review",
  start: new Date(before.start),
  end: new Date(before.end),
  location: before.place,
  description: before.notes,
  conference: { provider: "zoom", url: before.link! },
}

describe("Calendar writes", () => {
  it("keeps the Mac EventKit deletion route an ID", () => {
    expect(eventDeletion(before)).toBe(before.id)
  })

  it("targets the selected calendar when two events have the same provider ID", () => {
    const first = { ...before, id: "googlecalendar:event", calendar: "googlecalendar:work", title: "Planning" }
    const second = { ...first, calendar: "googlecalendar:personal", title: "Dinner" }
    const events = new Map([first, second].map((event) => [calendarEventKey(event), event]))
    expect(events.size).toBe(2)
    expect(eventDeletion(events.get(calendarEventKey(first))!)).toMatchObject({
      id: first.id, calendar: first.calendar, title: first.title,
    })
    expect(eventDeletion(events.get(calendarEventKey(second))!)).toMatchObject({
      id: second.id, calendar: second.calendar, title: second.title,
    })
  })

  it.each([
    { id: "googlecalendar:event", calendar: "googlecalendar:work" },
    { id: "outlook:event", calendar: "outlook:work" },
    { id: "remy:event", calendar: "remy" },
  ])("sends enough data for the brain to confirm deleting $id", ({ id, calendar }) => {
    expect(eventDeletion({ ...before, id, calendar, all_day: true })).toEqual({
      id, calendar, title: before.title, start: before.start, end: before.end, all_day: true,
    })
  })

  it("renames a Mac event without writing back a link discovered in its notes", () => {
    const wire = JSON.parse(JSON.stringify(editEvent(editor, before)))
    expect(wire).toEqual({ id: before.id, calendar: before.calendar, title: "Design review", start: before.start, end: before.end })
  })

  it("writes Mac description changes and distinguishes explicit clear from omission", () => {
    expect(editEvent({ ...editor, description: "Read the agenda first." }, before).notes).toBe("Read the agenda first.")
    expect(editEvent({ ...editor, description: undefined }, before).notes).toBe("")
    expect(editEvent({ ...editor, location: undefined }, before).place).toBe("")
  })

  it("keeps the other fields a Remy event needs for a full write", () => {
    const remy = { ...before, id: "remy:event", calendar: "remy" }
    const changed = editEvent({ ...editor, id: remy.id, calendarId: remy.calendar, description: "Updated agenda" }, remy)
    expect(changed).toMatchObject({ calendar: "remy", link: before.link, place: before.place, notes: "Updated agenda" })
    expect(editEvent({ ...editor, id: remy.id, calendarId: remy.calendar, description: undefined }, remy).notes).toBeUndefined()
  })

  it("keeps existing Outlook previews read-only but lets a new Outlook event have a description", () => {
    const outlook = { ...before, id: "outlook:event", calendar: "outlook:work", notes: "Preview of the original body" }
    const changed = { ...editor, id: outlook.id, calendarId: outlook.calendar, description: "Replacement" }
    expect(canEditEventDescription(outlook.id)).toBe(false)
    expect(editEvent(changed, outlook).notes).toBe(outlook.notes)
    expect(editEvent({ ...changed, description: undefined }, outlook).notes).toBe(outlook.notes)
    const draft = { ...changed, id: "draft" }
    expect(canEditEventDescription(draft.id)).toBe(true)
    expect(draftEvent(draft, outlook.calendar).notes).toBe("Replacement")
  })
})

describe("Home timeline snapshots", () => {
  const shown: CalendarSource = { id: before.calendar, name: "Work", source: "mac", color: "#ffffff", writable: true, shown: true }
  const hidden = { ...shown, id: "mac:hidden", shown: false }
  const snapshot = { from: 0, to: 4000, loading: true, calendars: [shown, hidden], events: [] as CalEvent[] }
  const agenda: AgendaItem[] = [
    { id: "agenda", kind: "event", calendar: shown.id, title: "Visible", at: 1000, end: 2000 },
    { id: "hidden", kind: "event", calendar: hidden.id, title: "Hidden", at: 1000, end: 2000 },
  ]

  it("uses native all-day events while the brain calendar is still loading", () => {
    const allDay = { ...before, all_day: true }
    expect(timelineEvents({ ...snapshot, events: [allDay] }, agenda, 0, 4000)).toEqual([allDay])
  })

  it("uses only visible agenda events when the snapshot is incomplete, and trusts a complete empty day", () => {
    expect(timelineEvents(snapshot, agenda, 0, 4000).map((event) => event.id)).toEqual(["agenda"])
    expect(timelineEvents({ ...snapshot, loading: false, to: 3000 }, agenda, 0, 4000).map((event) => event.id)).toEqual(["agenda"])
    expect(timelineEvents({ ...snapshot, loading: false }, agenda, 0, 4000)).toEqual([])
  })

  it("finds a next event just after midnight while today's timeline and gaps stay on today", () => {
    const now = new Date(2026, 11, 15, 23, 55).getTime()
    const start = new Date(now).setHours(0, 0, 0, 0)
    const tomorrow = new Date(2026, 11, 16, 0, 7).getTime()
    const late = { ...before, id: "late", calendar: shown.id, title: "Late call", start: tomorrow, end: tomorrow + 30 * 60_000 }
    const state = {
      calendar: { from: start, to: start + 72 * 60 * 60_000, loading: false, checkedAt: now, calendars: [shown], events: [late] },
      connection: "online", errors: {}, stale: {},
    } as unknown as RemyState
    const schedule = todaySchedule(state, now)
    expect(schedule.ready).toBe(true)
    expect(schedule.left).toEqual([])
    expect(schedule.event?.title).toBe("Late call")
    expect(focusGaps(schedule)).toEqual([])
    expect(timelineEvents(state.calendar, [], start, start + 86_400_000)).toEqual([])
  })

  it("prefers a just-after-midnight start over a long-running event", () => {
    const now = new Date(2026, 11, 15, 23, 55).getTime()
    const start = new Date(now).setHours(0, 0, 0, 0)
    const long = { ...before, id: "long", calendar: shown.id, title: "Late call", start: new Date(2026, 11, 15, 23, 0).getTime(), end: new Date(2026, 11, 15, 23, 59).getTime() }
    const tomorrow = new Date(2026, 11, 16, 0, 7).getTime()
    const late = { ...before, id: "late", calendar: shown.id, title: "After midnight", start: tomorrow, end: tomorrow + 30 * 60_000 }
    const state = {
      calendar: { from: start, to: start + 72 * 60 * 60_000, loading: false, checkedAt: now, calendars: [shown], events: [long, late] },
      connection: "online", errors: {}, stale: {},
    } as unknown as RemyState
    const schedule = todaySchedule(state, now)
    expect(schedule.event?.id).toBe("late")
  })

  it("keeps a later same-day event as the next event", () => {
    const now = new Date(2026, 11, 15, 9, 0).getTime()
    const start = new Date(now).setHours(0, 0, 0, 0)
    const later = { ...before, id: "later", calendar: shown.id, title: "Afternoon review", start: new Date(2026, 11, 15, 13, 0).getTime(), end: new Date(2026, 11, 15, 14, 0).getTime() }
    const state = {
      calendar: { from: start, to: start + 72 * 60 * 60_000, loading: false, checkedAt: now, calendars: [shown], events: [later] },
      connection: "online", errors: {}, stale: {},
    } as unknown as RemyState
    const schedule = todaySchedule(state, now)
    expect(schedule.left.map((event) => event.id)).toEqual(["later"])
    expect(schedule.event?.id).toBe("later")
  })
})

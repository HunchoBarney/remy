import { describe, expect, it } from "vitest"
import type { CalEvent } from "@/bridge/types"
import type { DetailedCalendarEvent } from "@/components/calendar-types"
import { canEditEventDescription, draftEvent, editEvent } from "./calendar-adapt"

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

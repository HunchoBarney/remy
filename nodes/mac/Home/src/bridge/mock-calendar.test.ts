import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { eventDeletion } from "@/lib/calendar-adapt"
import { MockBrain } from "./mock"
import type { Inbound, Outbound } from "./types"

const now = Date.UTC(2026, 10, 24, 12)

beforeEach(() => vi.useFakeTimers().setSystemTime(now))
afterEach(() => vi.useRealTimers())

function fixture() {
  const brain = new MockBrain()
  const received: Inbound[] = []
  brain.subscribe((message) => received.push(message))
  const send = async (...messages: Outbound[]) => {
    for (const message of messages) await brain.send(message)
    vi.advanceTimersByTime(500)
  }
  const calendar = () => received.filter((message) => message.type === "calendar").at(-1)!
  const confirm = () => received.filter((message) => message.type === "confirm").filter((message) => message.kind === "delete").at(-1)
  return { send, calendar, events: () => calendar().events, confirm }
}

it("keeps two events with the same ID until approval and only deletes the selected calendar's event", async () => {
  const { send, calendar, events, confirm } = fixture()
  await send({ type: "calendar.get", id: "range", from: now, to: now + 3_600_000 })
  const google = calendar().calendars.find((item) => item.source === "googlecalendar")!.id
  const event = { title: "Work fixture", calendar: google, start: now, end: now + 1_800_000 }
  await send(
    { type: "calendar.create", id: "work", event },
    { type: "calendar.create", id: "personal", event: { ...event, title: "Personal fixture", calendar: "remy" } },
  )
  const work = events().find((event) => event.title === "Work fixture")!
  const personal = events().find((event) => event.title === "Personal fixture")!
  expect(personal.id).toBe(work.id)

  await send({ type: "calendar.delete", id: "ask-work", event: eventDeletion(work) })
  expect(confirm()?.prompt).toContain("Work fixture")
  expect(events()).toEqual(expect.arrayContaining([work, personal]))
  const declined = confirm()!.id
  await send(
    { type: "confirm.answer", id: declined, yes: false },
    { type: "confirm.answer", id: declined, yes: true },
    { type: "calendar.get", id: "after-decline", from: now, to: now + 3_600_000 },
  )
  expect(events()).toEqual(expect.arrayContaining([work, personal]))

  await send({ type: "calendar.delete", id: "ask-personal", event: eventDeletion(personal) })
  expect(confirm()?.prompt).toContain("Personal fixture")
  expect(events()).toEqual(expect.arrayContaining([work, personal]))
  await send({ type: "confirm.answer", id: confirm()!.id, yes: true })
  expect(events()).toContainEqual(work)
  expect(events()).not.toContainEqual(personal)
})

it("deletes a Mac event by ID without adding a brain confirmation", async () => {
  const { send, events, confirm } = fixture()
  await send({ type: "calendar.get", id: "range", from: now, to: now + 3_600_000 })
  await send({ type: "calendar.create", id: "local", event: { title: "Local fixture", calendar: "mac:home", start: now, end: now + 1_800_000 } })
  const local = events().find((event) => event.title === "Local fixture")!
  await send({ type: "calendar.delete", id: "delete-local", event: eventDeletion(local) })
  expect(confirm()).toBeUndefined()
  expect(events()).not.toContainEqual(local)
})

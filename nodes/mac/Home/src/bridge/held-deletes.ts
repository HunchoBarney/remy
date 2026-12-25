import { toast } from "sonner"
import { calendarEventKey, eventDeletion } from "@/lib/calendar-adapt"
import { SAVE_WAIT_MS } from "@/lib/event-edit"
import type { RemyClient, RemyState } from "./client"
import type { CalEvent } from "./types"

export const deleteTarget = (event: Pick<CalEvent, "id">) => `event-delete-${event.id}`

/** Everyone his window shows on an event, for the brain to check before it deletes it. */
const seenOn = (event: CalEvent) => (event.guest_list ?? event.attendees ?? []).flatMap(({ email }) => email ?? [])

/** His deletes of events: each is off every screen from his press, and its calendar hears of it only once his Undo is over. */
export class HeldDeletes {
  private going = new Map<string, string>()
  private last?: { from: RemyState; shown: RemyState }

  constructor(private client: RemyClient, private set: (patch: Partial<RemyState>) => void, private keep: (left: <E extends CalEvent>(events: E[]) => E[]) => void) {}

  /** What the screens show: everything but the events he is deleting. A field without one stays the same object. */
  shown(state: RemyState): RemyState {
    if (!this.going.size) return state
    if (this.last?.from === state) return this.last.shown
    const was = this.last
    const ids = new Set(this.going.values())
    const without = <K extends "calendar" | "calendarGrid" | "agenda" | "foundEvents" | "eventSearch">(key: K, take: (value: NonNullable<RemyState[K]>) => RemyState[K]): RemyState[K] =>
      was && was.from[key] === state[key] ? was.shown[key] : state[key] ? take(state[key]) : state[key]
    const left = <T extends CalEvent>(events: T[]) => events.some((e) => this.has(e)) ? events.filter((e) => !this.has(e)) : events
    const shown = {
      ...state,
      calendar: without("calendar", (value) => ({ ...value, events: left(value.events) })),
      calendarGrid: without("calendarGrid", (value) => ({ ...value, events: left(value.events) })),
      agenda: without("agenda", (items) => items.filter((item) => item.kind !== "event" || !(item.calendar ? this.has({ id: item.id, calendar: item.calendar }) : ids.has(item.id)))),
      foundEvents: without("foundEvents", left),
      eventSearch: without("eventSearch", (value) => ({ ...value, rows: value.rows && left(value.rows) })),
    }
    this.last = { from: state, shown }
    return shown
  }

  /** Whether he is deleting it. */
  has(event: Pick<CalEvent, "calendar" | "id">) { return this.going.has(calendarEventKey(event)) }

  private hold(event: CalEvent, held: boolean) {
    if (held) this.going.set(calendarEventKey(event), event.id)
    else this.going.delete(calendarEventKey(event))
    this.last = undefined
    this.set({})
  }

  /** Takes a plain event of his own away now, and deletes it once `undone` says he didn't take that back. */
  async remove(event: CalEvent, onGoogle: boolean, undone: Promise<boolean>) {
    if (this.has(event)) return
    const generation = this.client.state.homeGeneration
    this.hold(event, true)
    try {
      if (await undone || generation !== this.client.state.homeGeneration) return
      const wrong = await this.send(event, onGoogle)
      if (wrong) toast.error(`“${event.title}”: ${wrong}`)
    } finally {
      this.hold(event, false)
    }
  }

  /** Deletes an event now. Resolves with what went wrong, if that wasn't said already. */
  async send(event: CalEvent, onGoogle: boolean): Promise<string | undefined> {
    const { client } = this, target = deleteTarget(event), mac = event.id.startsWith("mac:")
    if (!mac && client.state.connection !== "online") return "Remy isn’t connected, so it wasn’t deleted."
    const { title, start, end, all_day } = event, seen = seenOn(event)
    const gone = onGoogle
      ? Boolean(await client.write({ type: "event.delete", calendar: event.calendar, event: event.id, press: crypto.randomUUID(), scope: "one", tell: false, was: { title, start, end, ...(all_day && { all_day }), guests: seen } }, target, "event.saved", SAVE_WAIT_MS))
      : mac ? Boolean(await client.write({ type: "calendar.delete", event: eventDeletion(event) }, target, "ok"))
      : (await client.write({ type: "calendar.delete", event: eventDeletion(event), seen }, target, "calendar"))?.deleted
    const wrong = client.state.errors[target]
    client.clearError(target)
    if (gone) {
      client.edits.gone(event)
      const left = <E extends CalEvent>(events: E[]) => events.filter((one) => one.calendar !== event.calendar || one.id !== event.id)
      const { calendar, calendarGrid, foundEvents } = client.state
      this.keep(left)
      this.set({
        foundEvents: left(foundEvents), ...(calendar && { calendar: { ...calendar, events: left(calendar.events) } }),
        ...(calendarGrid && { calendarGrid: { ...calendarGrid, events: left(calendarGrid.events) } }),
      })
    }
    // Once these are gone, Remy or the Mac sends the days again by itself
    if (!gone || !(onGoogle || mac)) client.refreshCalendar()
    return gone ? undefined : wrong
  }
}

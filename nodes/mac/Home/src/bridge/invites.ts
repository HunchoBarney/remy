import { inviteKey, type Invite } from "@/lib/invite"
import type { RemyState } from "./client"
import type { Answer, CalEvent, FoundEvent, Inbound, Outbound } from "./types"

type Answered = Extract<Inbound, { type: "event.answered" }>
export interface AnswerState { answer: Answer; scope: "one" | "all"; state: "sending" | "unconfirmed" }

/** Longer than Remy takes to read an invite, answer it and check, so it isn't offered again while Google may still take the first. */
export const RSVP_WAIT_MS = 60_000

/** What answering needs of Home. */
interface InviteHome {
  state: () => RemyState
  set: (patch: Partial<RemyState>) => void
  /** What every read on its way is for. */
  reading: () => string[]
  stopReading: () => void
  find: (title: string) => void
  write: (message: Omit<Extract<Outbound, { type: "event.rsvp" }>, "id">) => Promise<Answered | undefined>
  settle: (write: string, message: Answered) => void
  refreshCalendar: () => void
  searchEvents: (query: string) => void
  /** Changes the events Home keeps outside its state. */
  keep: (said: <E extends CalEvent>(events: E[]) => E[], again: boolean) => void
}

/** His answers to invites: sending one, and showing it on every copy of the event. */
export class InviteAnswers {
  /** The write each invite's last answer went out as, by `inviteKey`. */
  private writes = new Map<string, string>()
  /** The title of a found event to read again. */
  private again?: string

  constructor(private home: InviteHome) {}

  sentAs(event: string, write: string) { this.writes.set(inviteKey(event), write) }
  /** Lets go of an event that was to be read again. */
  clear() { this.again = undefined }

  foundAgain(events: FoundEvent[]) {
    this.again = undefined
    const { foundEvents, eventSearch } = this.home.state()
    const again = (rows: FoundEvent[]) => rows.map((row) => events.find(({ id }) => inviteKey(id) === inviteKey(row.id)) ?? row)
    this.home.set({ foundEvents: again(foundEvents), ...(eventSearch?.rows && { eventSearch: { ...eventSearch, rows: again(eventSearch.rows) } }) })
  }

  /** His answer to an invite, sent with the event as he saw it. Every place that shows the event follows `answers` and `event.answered`. */
  async answer(invite: Invite, answer: Answer, scope: "one" | "all") {
    const key = inviteKey(invite.id)
    if (this.home.state().answers[key]?.state === "sending") return
    const generation = this.home.state().homeGeneration
    const { [key]: before, ...others } = this.home.state().answers
    this.home.set({ answers: { ...others, [key]: { answer, scope, state: "sending" } } })
    const { id: event, ...shown } = invite
    const result = await this.home.write({ type: "event.rsvp", event, answer, scope, shown })
    if (!result && generation === this.home.state().homeGeneration) {
      const { [key]: _sending, ...rest } = this.home.state().answers
      this.home.set({ answers: before ? { ...rest, [key]: before } : rest })
      // It may have been refused for having changed, so the calendar shows it as it is now
      if (this.home.state().connection === "online") this.home.refreshCalendar()
      this.findAgain((id) => inviteKey(id) === key)
    }
    return result
  }

  /** He has read that an answer wasn't confirmed. */
  forget(id: string) {
    const { [inviteKey(id)]: mine, ...answers } = this.home.state().answers
    if (mine?.state === "unconfirmed") this.home.set({ answers })
  }

  /** Reads an event he found again, by its title, so its row and its open card show it as Google has it now. */
  private findAgain(same: (id: string, series?: string) => boolean) {
    const { foundEvents, eventSearch } = this.home.state()
    const held = [...foundEvents, ...eventSearch?.rows ?? []].find((e) => same(e.id, e.answer?.series))
    if (!held) return
    this.again = held.title
    this.home.stopReading()
    this.readAgain()
  }

  /** The brain drops a window's older search for a newer one, so this waits for his own to end. */
  readAgain() {
    const { connection, features } = this.home.state()
    const reading = this.home.reading()
    if (!this.again || connection !== "online" || !features.includes("calendar.find") || reading.includes("event-search") || reading.includes("event-again")) return
    this.home.find(this.again)
  }

  answered(message: Extract<Inbound, { type: "event.answered" }>) {
    const { id, event, answer, scope, series, unconfirmed } = message
    const s = this.home.state()
    const key = inviteKey(event)
    const sent = s.answers[key]
    if (!id && sent?.state === "sending" && sent.answer === answer && sent.scope === scope) {
      // His own press, answered after this window's connection was replaced, so it came as another window's would
      const write = this.writes.get(key)
      if (write) this.home.settle(write, { ...message, id: write })
    }
    const account = key.split(":")[1]
    const same = (id: string, of?: string) => inviteKey(id) === key || (scope === "all" && series !== undefined && of === series && inviteKey(id).split(":")[1] === account)
    const { [key]: _sent, ...answers } = s.answers
    const feed = s.feed.filter((item) => item.kind !== "invite" || !same(item.id, item.series))
    if (unconfirmed) return this.home.set({ feed, answers: { ...answers, [key]: { answer, scope, state: "unconfirmed" } } })
    const said = <E extends CalEvent>(events: E[]) => events.map((e) => {
      if (!e.answer || !same(e.id, e.answer.series)) return e
      const people = (list: CalEvent["attendees"]) => list?.map((p) => p.you ? { ...p, status: answer } : p)
      return { ...e, answer: { ...e.answer, status: answer }, ...(e.attendees && { attendees: people(e.attendees) }), ...(e.guest_list && { guest_list: people(e.guest_list) }) }
    })
    this.home.keep(said, scope === "all")
    this.home.set({
      feed, answers, foundEvents: said(s.foundEvents),
      ...(s.calendar && { calendar: { ...s.calendar, events: said(s.calendar.events) } }),
      ...(s.calendarGrid && { calendarGrid: { ...s.calendarGrid, events: said(s.calendarGrid.events) } }),
      ...(s.eventSearch?.rows && { eventSearch: { ...s.eventSearch, rows: said(s.eventSearch.rows) } }),
    })
    // A read that began before the answer landed would bring the old one back, and Google may keep another answer on some dates of a series
    const reading = this.home.reading()
    if (scope === "all" || reading.includes("load-calendar") || reading.includes("load-grid")) this.home.refreshCalendar()
    if (s.eventSearch && reading.includes("event-search")) this.home.searchEvents(s.eventSearch.query)
    if (scope === "all" || reading.includes("event-again")) this.findAgain(same)
  }
}

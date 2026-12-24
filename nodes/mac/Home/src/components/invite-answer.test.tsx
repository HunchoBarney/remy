// @vitest-environment happy-dom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { MotionConfig, MotionGlobalConfig } from "motion/react"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { RemyClient } from "@/bridge/client"
import { sourcesOf } from "@/bridge/contact-sources"
import type { CalEvent, FeedItem, FoundEvent, Inbound, Outbound } from "@/bridge/types"
import { eventInvite } from "@/lib/invite"
import { RemyProvider, useRemyState } from "@/state"
import { InviteAnswer } from "./invite-answer"
import { NeedsYou } from "./needs-you"

vi.mock("sonner", () => ({ toast: vi.fn() }))
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
MotionGlobalConfig.skipAnimations = true

const start = new Date(2026, 11, 24, 15).getTime()
const HOUR = 3_600_000
const on = (id: string, answer?: CalEvent["answer"], at = start): CalEvent => ({ id, calendar: "work", title: "Board prep", start: at, end: at + HOUR, answer, attendees: [{ name: "Sam", you: true, status: answer?.status }] })
const board = "googlecalendar:a1:p:board"
const invite: FeedItem = { id: board, app: "googlecalendar", kind: "invite", title: "Board prep", from: { name: "Dana Wu" }, at: start - 86_400_000, due_at: start, end_at: start + HOUR }

let dispose = () => {}
let now = 0
beforeEach(() => { now += 10_000; vi.spyOn(performance, "now").mockImplementation(() => now) })
afterEach(() => { dispose(); dispose = () => {}; vi.restoreAllMocks() })

function Card() {
  const { calendar, features } = useRemyState()
  const event = calendar?.events[0]
  const shown = event && eventInvite(event, features)
  return shown ? <InviteAnswer invite={shown} status={event.answer?.status} /> : <p>No answer to give</p>
}

function home(events: CalEvent[], { feed = [], features = ["event.rsvp", "event.answer"], view = <Card /> }: { feed?: FeedItem[]; features?: string[]; view?: React.ReactNode } = {}) {
  const sent: Outbound[] = []
  let push!: (message: Inbound) => void
  const client = new RemyClient({ send: message => sent.push(message), subscribe: listen => { push = listen; return () => {} } })
  client.start()
  push({ type: "connection", state: "online" })
  push({ type: "features", types: features })
  push({ type: "feed", items: feed })
  push({ ...sent.filter(message => message.type === "calendar.get").at(-1)!, type: "calendar", calendars: [], events } as Inbound)
  const el = document.createElement("div")
  document.body.append(el)
  const root = createRoot(el)
  dispose = () => { act(() => root.unmount()); el.remove(); client.dispose() }
  act(() => root.render(<MotionConfig reducedMotion="always"><RemyProvider client={client}>{view}</RemyProvider></MotionConfig>))
  const button = (name: string) => [...el.querySelectorAll("button")].find(one => one.textContent === name)
  return {
    el, client, button, sent: () => sent.filter(message => message.type === "event.rsvp"),
    all: sent,
    press: (name: string) => act(async () => button(name)!.click()),
    chosen: () => el.querySelector("[aria-checked=true]")?.textContent,
    statuses: () => client.state.calendar!.events.map(({ answer }) => answer?.status),
    receive: (message: Inbound) => act(async () => push(message)),
  }
}

it("sends each answer with the event as he saw it, and shows it once Google has it", async () => {
  const { press, chosen, sent, receive } = home([on(board, { status: "pending" })])
  expect(chosen()).toBeUndefined()
  for (const [name, answer] of [["Maybe", "maybe"], ["No", "no"], ["Yes", "yes"]] as const) {
    now += 1000
    await press(name)
    expect(sent().at(-1)).toEqual({ type: "event.rsvp", id: expect.any(String), event: board, answer, scope: "one", shown: { title: "Board prep", start, end: start + HOUR, all_day: undefined, series: undefined } })
    await receive({ type: "event.answered", id: sent().at(-1)!.id, event: board, answer, scope: "one" })
    expect(chosen()).toBe(name)
  }
  now += 1000
  await press("Yes")
  expect(sent()).toHaveLength(3)
})

it("asks which dates a repeating event's answer is for, and marks only those", async () => {
  const series = { status: "pending", series: "weekly" } as const
  const { button, press, sent, statuses, receive } = home([on("googlecalendar:a1:p:w1", series), on("googlecalendar:a1:p:w2", series, start + 7 * 24 * HOUR), on("googlecalendar:b2:p:w3", series)])
  await press("Yes")
  expect(sent()).toHaveLength(0)
  await press("Cancel")
  expect(button("Maybe")).toBeDefined()
  await press("Yes")
  await press("This event")
  expect(sent()).toMatchObject([{ event: "googlecalendar:a1:p:w1", scope: "one", shown: { series: "weekly" } }])
  await receive({ type: "event.answered", id: sent()[0].id, event: "googlecalendar:a1:p:w1", answer: "yes", scope: "one" })
  expect(statuses()).toEqual(["yes", "pending", "pending"])
  now += 1000
  await press("No")
  await press("All events")
  await receive({ type: "event.answered", id: sent()[1].id, event: "googlecalendar:a1:p:w1", answer: "no", scope: "all", series: "weekly" })
  expect(statuses()).toEqual(["no", "no", "pending"])
})

it("takes a new answer straight after the last one, but not the second half of a double press as an invite leaves", async () => {
  const { press, sent, receive } = home([on(board, { status: "pending" })])
  await press("Yes")
  await receive({ type: "event.answered", id: sent()[0].id, event: board, answer: "yes", scope: "one" })
  now += 200
  await press("Maybe")
  expect(sent().map(({ answer }) => answer)).toEqual(["yes", "maybe"])
  dispose()
  now += 1000
  const next = { ...invite, id: "googlecalendar:a1:p:demo", title: "Vendor demo" }
  const list = home([], { feed: [invite, next], view: <NeedsYou full /> })
  await list.press("Yes")
  now += 200
  await act(async () => [...list.el.querySelectorAll("button")].filter(({ textContent }) => textContent === "Yes").at(-1)!.click())
  expect(list.sent()).toHaveLength(1)
})

it("keeps his old answer when a new one fails, and says when Google never confirmed one", async () => {
  const { el, press, chosen, sent, receive } = home([on(board, { status: "maybe" })])
  await press("Yes")
  expect(chosen()).toBe("Yes")
  await receive({ type: "error", id: sent()[0].id, error: "That invite has changed. Check it, then answer again." })
  expect(chosen()).toBe("Maybe")
  expect(el.textContent).toContain("That invite has changed.")
  now += 1000
  await press("Yes")
  await receive({ type: "event.answered", id: sent()[1].id, event: board, answer: "yes", scope: "one", unconfirmed: true })
  expect(chosen()).toBe("Maybe")
  expect(el.textContent).toContain("Google hasn’t confirmed your yes.")
})

it("follows an answer from another window, whichever prefix its id has, and takes the invite off Home", async () => {
  const { client, statuses, receive } = home([on(board, { status: "pending" })], { feed: [invite] })
  await receive({ type: "event.answered", event: board.replace("googlecalendar:", "googlecalendar-view:"), answer: "no", scope: "one" })
  expect(statuses()).toEqual(["no"])
  expect(client.state.feed).toEqual([])
})

it("has nothing to press on an event he can't answer", () => {
  expect(home([on("googlecalendar:a1:c:team:e1")]).el.textContent).toBe("No answer to give")
})

it("offers yes, maybe and no on Home only where Remy can send them", () => {
  const view = <NeedsYou full />
  const now = home([], { feed: [invite], view })
  expect(["Yes", "Maybe", "No", "Accept"].map(name => Boolean(now.button(name)))).toEqual([true, true, true, false])
  dispose()
  const old = home([], { feed: [invite], features: ["event.rsvp"], view })
  expect(["Yes", "Maybe", "No", "Accept"].map(name => Boolean(old.button(name)))).toEqual([false, false, false, true])
})

it("doesn't choose the dates with the Enter that gave the answer, and gives the focus back", async () => {
  const { button, press } = home([on("googlecalendar:a1:p:w1", { status: "pending", series: "weekly" })])
  await press("Maybe")
  const enter = (repeat: boolean) => { const key = new KeyboardEvent("keydown", { key: "Enter", repeat, bubbles: true, cancelable: true }); button("This event")!.dispatchEvent(key); return key.defaultPrevented }
  expect([enter(true), enter(false)]).toEqual([true, false])
  await press("Cancel")
  expect(document.activeElement).toBe(button("Maybe"))
})

it("counts his press as answered when the answer comes to a new connection", async () => {
  const { client, button, press, chosen, sent, receive } = home([on(board, { status: "pending" })])
  await press("Yes")
  await receive({ type: "event.answered", event: board, answer: "yes", scope: "one" })
  expect(chosen()).toBe("Yes")
  expect(client.state.writing).toMatchObject({ ["rsvp-" + board]: false })
  now += 1000
  await press("No")
  expect(sent()).toHaveLength(2)
  expect(button("No")).toBeDefined()
})

it("always says when an answer to every date wasn't confirmed", async () => {
  const { el, press, sent, receive } = home([on("googlecalendar:a1:p:w1", { status: "no", series: "weekly" })])
  await press("No")
  await press("All events")
  await receive({ type: "event.answered", id: sent()[0].id, event: "googlecalendar:a1:p:w1", answer: "no", scope: "all", series: "weekly", unconfirmed: true })
  expect(el.textContent).toContain("Google hasn’t confirmed your no.")
})

it("reads search again when an answer lands during it, covers every date, or is refused", async () => {
  const week = { status: "no", series: "weekly" } as const
  const { client, all, press, sent, receive } = home([on("googlecalendar:a1:p:w1", week)], { features: ["event.rsvp", "event.answer", "calendar.find"] })
  const found = (id: string, answer: CalEvent["answer"], title = "Board prep") => ({ ...on(id, answer), title, calendar_name: "Work", color: "#888" }) as FoundEvent
  const finds = () => all.filter(message => message.type === "calendar.find")
  act(() => client.searchEvents("board"))
  await receive({ type: "event.answered", event: "googlecalendar:a1:p:w1", answer: "yes", scope: "one" })
  expect(finds()).toMatchObject([{ query: "board" }, { query: "board" }])
  await receive({ type: "calendar.found", id: finds()[0].id!, events: [found("googlecalendar:a1:p:w1", week)] } as Inbound)
  expect(client.state.eventSearch?.rows).toBeNull()
  await receive({ type: "calendar.found", id: finds()[1].id!, events: [found("googlecalendar:a1:p:w2", week)] } as Inbound)
  act(() => client.keepEvent(client.state.eventSearch!.rows![0]))
  await receive({ type: "event.answered", event: "googlecalendar:a1:p:w1", answer: "yes", scope: "all", series: "weekly" })
  await receive({ type: "calendar.found", id: finds()[2].id!, events: [found("googlecalendar:a1:p:w2", week)] } as Inbound)
  expect([client.state.foundEvents[0], client.state.eventSearch!.rows![0]].map(({ answer }) => answer?.status)).toEqual(["no", "no"])
  await press("Maybe")
  await press("This event")
  act(() => client.keepEvent(found("googlecalendar:a1:p:w1", week)))
  await receive({ type: "error", id: sent()[0].id, error: "That invite has changed. Check it, then answer again." })
  expect(finds()).toHaveLength(4)
})

it("never has his search and its own out together, and reads again once his is done", async () => {
  const week = { status: "no", series: "weekly" } as const
  const { client, all, receive } = home([on("googlecalendar:a1:p:w1", week)], { features: ["event.rsvp", "event.answer", "calendar.find"] })
  const row = (id: string, answer: CalEvent["answer"]) => ({ ...on(id, answer), title: "Board prep", calendar_name: "Work", color: "#888" }) as FoundEvent
  const finds = () => all.filter(message => message.type === "calendar.find")
  const queries = () => finds().map(message => message.query)
  const found = (n: number, events: FoundEvent[]) => receive({ type: "calendar.found", id: finds()[n].id!, events } as Inbound)
  act(() => client.keepEvent(row("googlecalendar:a1:p:w2", week)))
  act(() => client.searchEvents("lunch"))
  await receive({ type: "event.answered", event: "googlecalendar:a1:p:w1", answer: "yes", scope: "all", series: "weekly" })
  expect(queries()).toEqual(["lunch", "lunch"])
  await found(1, [])
  expect(client.state.eventSearch).toMatchObject({ rows: [] })
  expect(queries().slice(2)).toEqual(["Board prep"])
  act(() => client.searchEvents("dinner"))
  await receive({ type: "error", id: finds()[2].id!, error: "Stopped" })
  await receive({ type: "error", id: finds()[3].id!, error: "Couldn't search" })
  expect(queries().slice(3)).toEqual(["dinner", "Board prep"])
  await found(4, [row("googlecalendar:a1:p:w2", week)])
  expect(client.state.foundEvents[0].answer?.status).toBe("no")
  act(() => client.searchEvents(""))
  expect(queries()).toHaveLength(5)
})

it("reads a person's meetings again after an answer for every date, or one that lands while they load", async () => {
  const week = { status: "no", series: "weekly" } as const
  const rows = [on("googlecalendar:a1:p:w1", week), on("googlecalendar:a1:p:w2", week)]
  const { client, all, receive } = home(rows)
  const asks = () => all.filter(message => message.id?.startsWith("contacts-meetings-"))
  const load = async (n: number) => { for (const ask of asks().slice(n)) await receive({ ...ask, type: "calendar", calendars: [], events: rows } as Inbound) }
  const status = () => client.contacts.meeting("googlecalendar:a1:p:w2")?.answer?.status
  const answered = (scope: "one" | "all") => receive({ type: "event.answered", event: "googlecalendar:a1:p:w1", answer: "yes", scope, series: "weekly" })
  act(() => sourcesOf(client.contacts).loadMeetings())
  await answered("one")
  expect(asks()).toHaveLength(4)
  await load(2)
  await answered("one")
  expect(asks()).toHaveLength(4)
  await answered("all")
  expect([status(), asks().length]).toEqual(["yes", 6])
  await load(4)
  expect(status()).toBe("no")
  act(() => client.contacts.clear())
})

// @vitest-environment happy-dom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { MotionConfig, MotionGlobalConfig } from "motion/react"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { RemyClient } from "@/bridge/client"
import type { CalEvent, FeedItem, Inbound, Outbound } from "@/bridge/types"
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

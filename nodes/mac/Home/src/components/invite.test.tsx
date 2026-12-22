// @vitest-environment happy-dom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { MotionConfig } from "motion/react"
import { toast } from "sonner"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { RemyClient } from "@/bridge/client"
import type { FeedItem, Inbound, Outbound } from "@/bridge/types"
import { acceptInvite, inviteWhen } from "@/lib/invite"
import { RemyProvider } from "@/state"
import { NeedsYou } from "./needs-you"

vi.mock("sonner", () => ({ toast: vi.fn() }))
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const start = new Date(2026, 11, 24, 15).getTime()
const invite: FeedItem = { id: "googlecalendar:board", app: "googlecalendar", kind: "invite", title: "Board prep", from: { name: "Dana Wu", id: "dana@example.test" }, at: start - 86_400_000, due_at: start, end_at: start + 3_600_000, clash: "Design review" }

let dispose = () => {}
let now = 0
beforeEach(() => { now += 10_000; vi.spyOn(performance, "now").mockImplementation(() => now) })
afterEach(() => { dispose(); dispose = () => {}; vi.restoreAllMocks() })

function inbox() {
  const sent: Outbound[] = []
  let push!: (message: Inbound) => void
  const client = new RemyClient({ send: message => sent.push(message), subscribe: listen => { push = listen; return () => {} } })
  client.start()
  push({ type: "feed", items: [invite] })
  const el = document.createElement("div")
  document.body.append(el)
  const root = createRoot(el)
  dispose = () => { act(() => root.unmount()); el.remove(); client.dispose() }
  act(() => root.render(<MotionConfig reducedMotion="always"><RemyProvider client={client}><NeedsYou full /></RemyProvider></MotionConfig>))
  const accept = () => [...el.querySelectorAll("button")].find(button => button.textContent === "Accept")
  return { el, client, accept, sent: () => sent.filter(message => message.type === "feed.act"), receive: (message: Inbound) => act(async () => push(message)) }
}

it("says the whole invite, then sends it and drops the row on one press", async () => {
  const { el, accept, sent, receive } = inbox()
  expect(el.textContent).toMatch(/Dana Wu.*Board prep.*Thu, Dec 24, 3:00.*4:00.PM.*Overlaps Design review/)
  await act(async () => accept()!.click())
  expect(sent()).toEqual([{ type: "feed.act", id: expect.any(String), item: invite.id, action: "rsvp", answer: "yes", shown: { title: "Board prep", start, end: start + 3_600_000, all_day: undefined, from: "dana@example.test" } }])
  expect(accept()).toBeUndefined()
  await receive({ type: "feed", id: sent()[0].id, accepted: invite.id })
  expect(el.textContent).not.toContain("Board prep")
})

it("brings the invite back with the reason when the answer didn't go", async () => {
  const { el, accept, sent, receive } = inbox()
  await act(async () => accept()!.click())
  await receive({ type: "error", id: sent()[0].id, error: "That invite has changed. Check it, then accept it again." })
  expect(accept()).toBeDefined()
  expect(el.textContent).toContain("That invite has changed.")
})

it("keeps the invite away while Google may still take the answer, then says it wasn't confirmed", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
  try {
    const { el, accept, sent, receive } = inbox()
    await act(async () => accept()!.click())
    await act(async () => { await vi.advanceTimersByTimeAsync(50_000) })
    expect(accept()).toBeUndefined()
    await receive({ type: "feed", id: sent()[0].id, accepted: invite.id, unconfirmed: true })
    expect(el.textContent).not.toContain("Board prep")
    expect(toast).toHaveBeenCalledWith("Sent your yes to “Board prep”. Google Calendar hasn’t confirmed it.")
  } finally { vi.useRealTimers() }
})

it("leaves when another window accepted it, and keeps his mail updates", async () => {
  const { client, accept, receive } = inbox()
  await receive({ type: "connection", state: "online" })
  client.state = { ...client.state, updates: ["gmail:1"] }
  await receive({ type: "feed", accepted: invite.id })
  expect(accept()).toBeUndefined()
  expect(client.state.updates).toEqual(["gmail:1"])
})

it("doesn't accept the next invite with the second half of a double press", async () => {
  const { client, sent } = inbox()
  const next = { ...invite, id: "googlecalendar:demo", title: "Vendor demo" }
  void acceptInvite(client, invite)
  now += 300
  void acceptInvite(client, next)
  expect(sent()).toHaveLength(1)
  now += 700
  void acceptInvite(client, next)
  expect(sent()).toMatchObject([{ item: invite.id }, { item: next.id }])
})

it("says the days of an all-day invite as its calendar has them", () => {
  const day = Date.UTC(2026, 11, 24)
  expect(inviteWhen({ ...invite, all_day: true, due_at: day, end_at: day + 86_400_000 })).toBe("Thu, Dec 24, all day")
  expect(inviteWhen({ ...invite, all_day: true, due_at: day, end_at: day + 2 * 86_400_000 })).toMatch(/^Thu, Dec 24.*Fri, Dec 25, all day$/)
  expect(inviteWhen({ ...invite, due_at: undefined })).toBeUndefined()
})

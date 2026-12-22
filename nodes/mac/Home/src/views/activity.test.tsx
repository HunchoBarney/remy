// @vitest-environment happy-dom
import { act, type ReactNode } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { RemyClient } from "@/bridge/client"
import type { ActivityItem, Did, Inbound, Outbound } from "@/bridge/types"
import { SinceYouLooked } from "@/components/since-you-looked"
import { TooltipProvider } from "@/components/ui/tooltip"
import { watchAway } from "@/lib/away"
import { RemyProvider } from "@/state"
import { Activity } from "./activity"

const toast = vi.hoisted(() => Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }))
vi.mock("sonner", () => ({ toast }))
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
delete (Element.prototype as Partial<Element>).animate

const unmounts: (() => void)[] = []
beforeEach(() => localStorage.clear())
afterEach(() => { unmounts.splice(0).forEach((u) => u()); toast.mockClear(); vi.useRealTimers() })

function mount(node: ReactNode, features = ["did.get"]) {
  let push: (m: Inbound) => void = () => {}
  const outbound: Outbound[] = []
  const client = new RemyClient({ send: (m) => outbound.push(m), subscribe: (l) => { push = l; return () => {} } })
  client.start()
  const el = document.createElement("div")
  document.body.append(el)
  const root = createRoot(el)
  act(() => root.render(<TooltipProvider><RemyProvider client={client}>{node}</RemyProvider></TooltipProvider>))
  unmounts.push(() => { act(() => root.unmount()); client.dispose(); el.remove() })
  const say = (m: object) => act(() => push(m as Inbound))
  say({ type: "connection", state: "online" })
  say({ type: "features", types: features })
  const asked = () => outbound.filter((m) => m.type === "did.get")
  const answer = (items: Did[], more = false) => say({ type: "did", id: asked().at(-1)!.id, items, more })
  const press = (name: string) => act(() => [...el.querySelectorAll("button")].find((b) => b.textContent?.includes(name))!.click())
  const lines = () => [...el.querySelectorAll("[title]")].filter((n) => n.classList.contains("text-[13px]")).map((n) => n.textContent)
  return { el, client, outbound, say, asked, answer, press, lines }
}

const NOW = Date.now()
const did = (id: string, ago: number, extra: Partial<Did> = {}): Did => ({ id, at: NOW - ago, agent: "remy", app: "gmail", text: `Row ${id}`, state: "done", ...extra })
const item = (id: string, ago: number, extra: Partial<ActivityItem> = {}): ActivityItem => ({ id, at: NOW - ago, app: "Calendar", text: `Receipt ${id}`, undoable: false, ...extra })

/** Its rows load with the first record shown; after that they draw at once. */
beforeAll(async () => {
  const { answer, lines } = mount(<Activity />)
  await act(async () => answer([did("first", 1)]))
  await vi.waitFor(async () => { await act(async () => {}); expect(lines()).toEqual(["Row first"]) })
  unmounts.splice(0).forEach((unmount) => unmount())
})

describe("Activity from the brain's record", () => {
  it("shows the record with what only the Mac did, and nothing twice", () => {
    const { say, asked, answer, lines } = mount(<Activity />)
    expect(asked()).toHaveLength(1)
    say({ type: "activity", items: [item("a", 1), item("mac-1", 2), item("there", 3, { existing: true })] })
    answer([did("a", 1), did("b", 5)])
    expect(lines()).toEqual(["Row a", "Receipt mac-1", "Row b"])
  })

  it("never brings back a receipt the record stands for: not when its row goes, on a reconnect, before the first page, or offline", () => {
    const { el, say, asked, answer, press, lines } = mount(<Activity />, [])
    const receipts = [item("send:gmail:1", 1, { app: "gmail", text: "Replied to Dana Wu: “The door code is marzipan”", afterYes: true }), item("5c1f", 2, { app: "slack", text: "Sent marzipan" }), item("mac-1", 3), item("joined:1", 4)]
    const replay = () => say({ type: "activity", items: receipts })
    const left = () => { expect(el.textContent).not.toMatch(/marzipan|Dana/); return lines() }
    say({ type: "connection", state: "offline" })
    replay()
    expect(left()).toEqual(["Receipt mac-1", "Receipt joined:1"])
    say({ type: "connection", state: "online" })
    expect(left()).toEqual(["Receipt mac-1", "Receipt joined:1"])
    say({ type: "features", types: ["did.get"] })
    expect(asked()).toHaveLength(1)
    expect(left()).toEqual(["Receipt mac-1", "Receipt joined:1"])
    answer([did("send:gmail:1", 1, { text: "Sent a reply" }), did("b", 5)])
    expect(left()).toEqual(["Sent a reply", "Receipt mac-1", "Receipt joined:1", "Row b"])
    say({ type: "did", items: [], gone: ["send:gmail:1"] })
    expect(left()).toEqual(["Receipt mac-1", "Receipt joined:1", "Row b"])
    say({ type: "connection", state: "offline" })
    replay()
    say({ type: "connection", state: "online" })
    expect(left()).toEqual(["Receipt mac-1", "Receipt joined:1", "Row b"])
    answer([did("new", 0)], true)
    expect(left()).toEqual(["Row new"])
    press("Show earlier")
    answer([did("b", 5)])
    expect(left()).toEqual(["Row new", "Receipt mac-1", "Receipt joined:1", "Row b"])
  })

  it("says it's offline, not that nothing was done, while only the brain could tell", () => {
    const { el, say } = mount(<Activity />, [])
    say({ type: "activity", items: [item("send:gmail:1", 1)] })
    say({ type: "connection", state: "offline" })
    expect(el.textContent).toBe("Offline")
  })

  it("keeps today's list with a brain that has no record", () => {
    const { say, asked, lines } = mount(<Activity />, ["feed.detail"])
    say({ type: "activity", items: [item("a", 1)] })
    expect(asked()).toHaveLength(0)
    expect(lines()).toEqual(["Receipt a"])
  })

  it("adds a pushed row, drops one a later try replaced, and pages back without losing or repeating any", () => {
    const { say, asked, answer, press, lines } = mount(<Activity />)
    answer([did("c", 3), did("b", 5)], true)
    say({ type: "did", items: [did("d", 1)], gone: ["c"] })
    expect(lines()).toEqual(["Row d", "Row b"])
    press("Show earlier")
    press("Show earlier")
    expect(asked()).toHaveLength(2)
    expect(asked().at(-1)).toMatchObject({ before: NOW - 5 })
    answer([did("a", 9)])
    expect(lines()).toEqual(["Row d", "Row b", "Row a"])
  })

  it("reads the record again after a reconnect and drops what the brain dropped", () => {
    const { say, asked, answer, lines } = mount(<Activity />)
    answer([did("b", 2), did("a", 5)])
    say({ type: "connection", state: "offline" })
    expect(lines()).toEqual(["Row b", "Row a"])
    say({ type: "connection", state: "online" })
    expect(asked()).toHaveLength(2)
    answer([did("c", 1), did("a", 5)])
    expect(lines()).toEqual(["Row c", "Row a"])
  })

  it("reads older rows again after a reconnect, since what they said may have gone meanwhile", () => {
    const { el, say, asked, answer, press, lines } = mount(<Activity />)
    answer([did("c", 3), did("b", 5)], true)
    press("Show earlier")
    answer([did("a", 9, { text: "Sent your reply to Dana Wu", about: "Kitchen quote" })])
    say({ type: "connection", state: "offline" })
    say({ type: "connection", state: "online" })
    answer([did("c", 3), did("b", 5)], true)
    expect(el.textContent).not.toMatch(/Dana|Kitchen/)
    expect(lines()).toEqual(["Row c", "Row b"])
    press("Show earlier")
    expect(asked().at(-1)).toMatchObject({ before: NOW - 5 })
    answer([did("a", 9, { text: "Sent a reply" })])
    expect(lines()).toEqual(["Row c", "Row b", "Sent a reply"])
  })

  it("skips no row when one he hasn't reached yet changes", () => {
    const { say, asked, answer, press, lines } = mount(<Activity />)
    answer([did("d", 3), did("c", 5)], true)
    say({ type: "did", items: [did("a", 20), did("c", 5, { text: "Row c changed" })] })
    expect(lines()).toEqual(["Row d", "Row c changed"])
    press("Show earlier")
    expect(asked().at(-1)).toMatchObject({ before: NOW - 5 })
    answer([did("b", 9), did("a", 20)])
    expect(lines()).toEqual(["Row d", "Row c changed", "Row b", "Row a"])
  })

  it("keeps the reason until he opens the row", () => {
    const { el, answer, press } = mount(<Activity />)
    answer([did("a", 1, { why: "You pressed Send.", about: "Kitchen quote" })])
    expect(el.textContent).toContain("Kitchen quote")
    expect(el.textContent).not.toContain("You pressed Send.")
    press("Row a")
    expect(el.textContent).toContain("You pressed Send.")
  })

  it("undoes a row the way that made it, and says so only once it's confirmed", async () => {
    const { el, outbound, say, answer, press } = mount(<Activity />, ["did.get", "run.review"])
    answer([did("card", 1, { undo: true })])
    press("Undo")
    const card = outbound.find((m) => m.type === "activity.undo")!
    expect(card).toMatchObject({ activities: ["card"] })
    say({ type: "undone", id: card.id, undone: [], failed: ["card"] })
    await act(async () => {})
    expect(toast).not.toHaveBeenCalled()
    expect(el.textContent).toContain("It changed since, so Remy left it.")
    say({ type: "did", items: [did("run", 0, { undo: true, run: "r1" })] })
    press("Undo")
    const review = outbound.find((m) => m.type === "run.review")!
    expect(review).toMatchObject({ run: "r1", keep: false, activity: "run" })
    say({ type: "ok", id: review.id })
    await act(async () => {})
    expect(toast).toHaveBeenCalledTimes(1)
  })
})

describe("Since you last looked", () => {
  const look = (visible: boolean) => act(() => { window.dispatchEvent(new CustomEvent("remy:window", { detail: { key: visible, visible } })) })

  it("shows what was done while the window was away, and holds it through a glance elsewhere", () => {
    vi.useFakeTimers({ toFake: ["Date"], now: NOW - 3_600_000 })
    look(true)
    const stop = watchAway()
    unmounts.push(() => stop())
    look(false)
    vi.setSystemTime(NOW)
    look(true)
    const all = vi.fn()
    const { el, answer, say, press, lines } = mount(<SinceYouLooked onAll={all} limit={2} />)
    expect(el.textContent).toBe("")
    answer([did("e", 1_000), did("d", 2_000), did("c", 3_000), did("a", 2 * 3_600_000)])
    expect(lines()).toEqual(["Row e", "Row d"])
    press("1 more")
    expect(all).toHaveBeenCalled()
    vi.setSystemTime(NOW + 10_000)
    say({ type: "did", items: [did("now", -5_000)] })
    look(false)
    look(true)
    expect(lines()).toEqual(["Row e", "Row d"])
    look(false)
    vi.setSystemTime(NOW + 3_600_000)
    look(true)
    expect(el.textContent).toBe("")
  })
})

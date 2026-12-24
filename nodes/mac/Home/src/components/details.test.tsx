// @vitest-environment happy-dom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { MotionConfig } from "motion/react"
import { afterEach, describe, expect, it } from "vitest"
import { RemyClient } from "@/bridge/client"
import type { FeedItem, Inbound, Outbound, Suggestion } from "@/bridge/types"
import { openDetail, useDetail } from "@/lib/detail"
import { RemyProvider } from "@/state"
import { TooltipProvider } from "./ui/tooltip"
import { DetailHost } from "./details"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
// happy-dom cancels Web Animations by rejecting their promise, which Motion leaves unhandled; let Motion animate in JS instead.
delete (Element.prototype as Partial<Element>).animate

function Probe() {
  const detail = useDetail()
  return <i data-testid="probe" data-open={detail?.id ?? ""} />
}

const unmounts: (() => void)[] = []
afterEach(() => { act(() => openDetail(null)); unmounts.splice(0).forEach((u) => u()) })

describe("an open card whose item leaves the list (KAR-502)", () => {
  it("closes the card instead of leaving Home pointing at an item that's gone", () => {
    let push: (m: Inbound) => void = () => {}
    const client = new RemyClient({ send: () => {}, subscribe: (l) => { push = l; return () => {} } })
    client.start()
    const el = document.createElement("div")
    document.body.append(el)
    const root = createRoot(el)
    act(() => root.render(<MotionConfig reducedMotion="always"><RemyProvider client={client}><Probe /><DetailHost container={document.body} go={() => {}} /></RemyProvider></MotionConfig>))
    unmounts.push(() => { act(() => root.unmount()); el.remove() })
    const offer: Suggestion = { id: "s-deck", kind: "follow_up", title: "Send Sam the Q4 deck", at: 1, source: [{ from: { name: "Sam Lee" }, at: 1, app: "slack", text: "Can you send the deck?" }] }
    act(() => push({ type: "suggestions", suggestions: [offer] }))
    act(() => openDetail({ kind: "suggestion", id: "s-deck" }))
    expect(document.body.textContent).toContain("Send Sam the Q4 deck")
    expect(el.querySelector("[data-testid=probe]")!.getAttribute("data-open")).toBe("s-deck")
    act(() => push({ type: "suggestions", suggestions: [] }))
    expect(el.querySelector("[data-testid=probe]")!.getAttribute("data-open")).toBe("")
  })
})

it("keeps an opened email in full when the list behind it is refreshed, and reads it again", () => {
  let push: (m: Inbound) => void = () => {}
  const sent: Outbound[] = []
  const client = new RemyClient({ send: (m) => sent.push(m), subscribe: (l) => { push = l; return () => {} } })
  client.start()
  const say = (m: Inbound) => act(() => push(m))
  const reads = () => sent.filter((m) => m.type === "feed.detail")
  const answer = (text: string) => say({ type: "feed.detail", id: reads().at(-1)!.id, item: { ...email, thread: [{ app: "gmail", from: { name: "Dana Wu" }, at: 1, text }] } })
  const email: FeedItem = { id: "gmail:work:1", app: "gmail", kind: "reply", at: 1, title: "Contract", snippet: "Two changes", from: { name: "Dana Wu", handle: "dana@acme.co" } }
  const el = document.body.appendChild(document.createElement("div"))
  const root = createRoot(el)
  act(() => root.render(<TooltipProvider><MotionConfig reducedMotion="always"><RemyProvider client={client}><DetailHost container={document.body} go={() => {}} /></RemyProvider></MotionConfig></TooltipProvider>))
  unmounts.push(() => { act(() => root.unmount()); el.remove(); client.dispose() })
  say({ type: "connection", state: "online" })
  say({ type: "features", types: ["feed.detail"] })
  say({ type: "feed", items: [email] })
  act(() => openDetail({ kind: "feed", id: email.id }))
  answer("Two changes, and a 60 day exit.")
  expect(document.body.textContent).toContain("a 60 day exit")
  say({ type: "feed", items: [{ ...email }] })
  expect(document.body.textContent).toContain("a 60 day exit")
  expect(reads()).toHaveLength(2)
  answer("Two changes, and a 90 day exit.")
  expect(document.body.textContent).toContain("a 90 day exit")
  expect(reads()).toHaveLength(2)
})

it("gives the cursor back when a card closes, takes it when opened again mid-fade, and leaves it on the page when where it was has gone", async () => {
  let push: (m: Inbound) => void = () => {}
  const client = new RemyClient({ send: () => {}, subscribe: (l) => { push = l; return () => {} } })
  client.start()
  const el = document.body.appendChild(document.createElement("div")), root = createRoot(el)
  const show = (box: boolean) => act(() => root.render(<MotionConfig reducedMotion="always"><RemyProvider client={client}><main data-page>{box && <textarea />}</main><DetailHost container={document.body} go={() => {}} /></RemyProvider></MotionConfig>))
  show(true)
  unmounts.push(() => { act(() => root.unmount()); el.remove(); client.dispose() })
  act(() => push({ type: "suggestions", suggestions: [{ id: "s-deck", kind: "follow_up", title: "Send Sam the Q4 deck", at: 1, source: [] }] }))
  const settle = () => act(async () => { await new Promise((done) => setTimeout(done, 50)) })
  const open = async () => {
    act(() => openDetail({ kind: "suggestion", id: "s-deck" }))
    await settle()
    expect(document.querySelector("[role=dialog]")!.contains(document.activeElement)).toBe(true)
  }
  const box = el.querySelector("textarea")!
  box.focus()
  await open()
  act(() => openDetail(null))
  expect(document.activeElement).toBe(box)
  await settle()
  expect(document.activeElement).toBe(box)
  expect(document.querySelector("[role=dialog]")).not.toBeNull()
  await open()
  show(false)
  act(() => openDetail(null))
  await settle()
  expect(document.activeElement).toBe(el.querySelector("main"))
})

it.each([true, false])("lists what to look at before an event when it is asked to (%s)", (prep) => {
  let push: (m: Inbound) => void = () => {}
  const client = new RemyClient({ send: () => {}, subscribe: (l) => { push = l; return () => {} } })
  client.start()
  const el = document.body.appendChild(document.createElement("div")), root = createRoot(el)
  act(() => root.render(<TooltipProvider><MotionConfig reducedMotion="always"><RemyProvider client={client}><DetailHost container={document.body} go={() => {}} prep={prep} /></RemyProvider></MotionConfig></TooltipProvider>))
  unmounts.push(() => { act(() => root.unmount()); el.remove(); client.dispose() })
  const from = new Date().setHours(0, 0, 0, 0), start = Date.now()
  act(() => push({ type: "connection", state: "online" }))
  client.state = { ...client.state, calendar: { ...client.state.calendar!, from, to: from + 2 * 86_400_000, calendars: [], events: [{ id: "board", calendar: "work", title: "Board prep", start, end: start + 3_600_000, prep: [{ kind: "thread", app: "slack", title: "Q4 deck" }] }] } }
  act(() => openDetail({ kind: "event", id: "board" }))
  expect(document.body.textContent).toContain("Board prep")
  expect(document.body.textContent!.includes("Q4 deck")).toBe(prep)
})

// @vitest-environment happy-dom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { MotionConfig } from "motion/react"
import { afterEach, describe, expect, it } from "vitest"
import { RemyClient } from "@/bridge/client"
import type { FeedItem, Inbound, Suggestion } from "@/bridge/types"
import { openDetail, useDetail } from "@/lib/detail"
import { RemyProvider } from "@/state"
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

describe("a card's main button is what its yes does (KAR-521)", () => {
  function open(item: FeedItem) {
    let push: (m: Inbound) => void = () => {}
    const sent: unknown[] = []
    const client = new RemyClient({ send: (m) => { sent.push(m) }, subscribe: (l) => { push = l; return () => {} } })
    client.start()
    const el = document.createElement("div")
    document.body.append(el)
    const root = createRoot(el)
    act(() => root.render(<MotionConfig reducedMotion="always"><RemyProvider client={client}><DetailHost container={document.body} go={() => {}} /></RemyProvider></MotionConfig>))
    unmounts.push(() => { act(() => root.unmount()); el.remove() })
    act(() => push({ type: "feed", items: [item] }))
    act(() => openDetail({ kind: "feed", id: item.id }))
    const buttons = [...document.body.querySelectorAll("button")]
    const named = (re: RegExp) => buttons.filter((b) => re.test(b.textContent?.trim() ?? ""))
    return { sent, named, box: document.body.querySelector("textarea") }
  }

  it("keeps the way to open a reply Remy can't send from Home, and offers no Send the brain would refuse", () => {
    const { sent, named, box } = open({ id: "outlook:m1", app: "outlook", kind: "reply", from: { name: "Lin Park", handle: "lin@contoso.example" }, title: "Budget", snippet: "Can you check the budget?", at: 1, why: "Asks “Can you check the budget?”", yes: { kind: "open", label: "Reply in Outlook" } })
    const reply = named(/^Reply in Outlook/)
    expect(reply).toHaveLength(1)
    expect(named(/^Send$/)).toHaveLength(0)
    expect(box).toBeNull()
    act(() => reply[0].click())
    expect(sent).toContainEqual(expect.objectContaining({ type: "open" }))
  })

  it("marks an FYI read instead of opening a reply box", () => {
    const { named, box } = open({ id: "gmail:m2", app: "gmail", kind: "reply", reply_expected: false, from: { name: "Priya Raman", handle: "priya@acme.example" }, title: "Q4 numbers", snippet: "FYI, Q4 numbers are in the board deck now.", at: 1, why: "“FYI, Q4 numbers are in the board deck now.”", yes: { kind: "done", label: "Mark read" } })
    expect(named(/^Mark read$/)).toHaveLength(1)
    expect(named(/^Open in /)).toHaveLength(1)
    expect(named(/^Send$/)).toHaveLength(0)
    expect(box).toBeNull()
  })

  it("still opens the reply box with Send for a reply Remy can send", () => {
    const { named, box } = open({ id: "gmail:m3", app: "gmail", kind: "reply", from: { name: "Dana Whitfield", handle: "dana@lease.example" }, title: "Lease renewal", snippet: "Please sign by Monday.", at: 1, why: "Asks “Please sign by Monday.”", yes: { kind: "reply", label: "Reply to Dana" } })
    expect(named(/^Send$/)).toHaveLength(1)
    expect(box).not.toBeNull()
  })
})

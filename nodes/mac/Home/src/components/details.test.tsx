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

describe("a reply Remy can't send from Home (KAR-521)", () => {
  it("keeps the way to open it in its app when its yes is to reply there", () => {
    let push: (m: Inbound) => void = () => {}
    const client = new RemyClient({ send: () => {}, subscribe: (l) => { push = l; return () => {} } })
    client.start()
    const el = document.createElement("div")
    document.body.append(el)
    const root = createRoot(el)
    act(() => root.render(<MotionConfig reducedMotion="always"><RemyProvider client={client}><DetailHost container={document.body} go={() => {}} /></RemyProvider></MotionConfig>))
    unmounts.push(() => { act(() => root.unmount()); el.remove() })
    const mail: FeedItem = { id: "outlook:m1", app: "outlook", kind: "reply", from: { name: "Lin Park", handle: "lin@contoso.example" }, title: "Budget", snippet: "Can you check the budget?", at: 1, why: "Asks “Can you check the budget?”", yes: { kind: "open", label: "Reply in Outlook" } }
    act(() => push({ type: "feed", items: [mail] }))
    act(() => openDetail({ kind: "feed", id: "outlook:m1" }))
    expect([...document.body.querySelectorAll("button")].some((b) => /^Open in /.test(b.textContent?.trim() ?? ""))).toBe(true)
  })
})

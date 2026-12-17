// @vitest-environment happy-dom
import { act, type ReactNode } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, describe, expect, it } from "vitest"
import { RemyClient } from "@/bridge/client"
import type { Bridge, FeedItem, Outbound } from "@/bridge/types"
import scene from "@/bridge/mock-needs.json"
import { setNow } from "@/lib/clock"
import { whenOf, yesOf } from "@/lib/needs-line"
import { RemyProvider } from "@/state"
import { FeedCard, FeedRow, Line } from "./needs-row"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: (() => void)[] = []
afterEach(() => roots.splice(0).forEach((unmount) => unmount()))

function mount(node: ReactNode) {
  const outbound: Outbound[] = []
  const client = new RemyClient({ send: (message) => outbound.push(message), subscribe: () => () => {} } satisfies Bridge)
  const el = document.createElement("div")
  document.body.append(el)
  const root = createRoot(el)
  act(() => root.render(<RemyProvider client={client}>{node}</RemyProvider>))
  roots.push(() => { act(() => root.unmount()); el.remove() })
  return { el, outbound }
}

setNow(scene.now)
type Shown = Omit<FeedItem, "at" | "due_at" | "sent_at"> & { at: number; due_at?: number; sent_at?: number }
const items: FeedItem[] = (scene.items as Shown[]).map((i) => ({ ...i, at: scene.now + i.at, ...(i.due_at !== undefined ? { due_at: scene.now + i.due_at } : {}), ...(i.sent_at !== undefined ? { sent_at: scene.now + i.sent_at } : {}) }))
const item = (id: string) => items.find((i) => i.id === id)!
const press = (el: HTMLElement, name: string) => act(() => [...el.querySelectorAll("button")].find((b) => b.textContent?.trim() === name)!.click())

describe("Needs you rows say enough to act (KAR-521)", () => {
  for (const one of items) {
    it(`${one.kind} ${one.id}: who, what, why, what a yes does and by when, in the row and the card`, () => {
      for (const Row of [Line, FeedRow, FeedCard]) {
        const { el } = mount(<Row item={one} />)
        const text = el.textContent ?? ""
        expect(text).toContain(one.from?.name ?? "")
        expect(text).toContain(one.title)
        expect(text).toContain(one.why!)
        expect(text).toContain(one.chip!)
        if (Row !== FeedCard || !["reply", "mention", "waiting", "promised"].includes(one.kind) || one.reply_expected === false || !["gmail", "slack"].includes(one.app)) expect(text).toContain(one.yes!.label)
        expect(text).not.toMatch(/&[#a-z0-9]+;|\b(?:Re|Fwd?|FW):/)
        roots.splice(0).forEach((unmount) => unmount())
      }
    })
  }

  it("the yes does what it says: accept the invite, open the review in GitHub, mark the FYI read, open a reply's draft", () => {
    const invite = mount(<Line item={item("googlecalendar:qp")} />)
    press(invite.el, "Accept invite")
    expect(invite.outbound.at(-1)).toMatchObject({ type: "feed.act", item: "googlecalendar:qp", action: "rsvp", answer: "yes" })
    const review = mount(<Line item={item("github:41")} />)
    press(review.el, "Review in GitHub")
    expect(review.outbound.at(-1)).toMatchObject({ type: "open", target: "https://github.com/hunchobarney/remy/pull/41" })
    const fyi = mount(<FeedRow item={item("gmail:priya")} />)
    press(fyi.el, "Mark read")
    expect(fyi.outbound.at(-1)).toMatchObject({ type: "feed.act", item: "gmail:priya", action: "done" })
    const reply = mount(<Line item={item("gmail:alex")} />)
    press(reply.el, "Reply to Alex")
    expect(reply.outbound.filter((m) => m.type === "feed.act")).toEqual([])
  })

  it("an older brain without the new fields keeps its buttons and a dated deadline", () => {
    const old: FeedItem = { id: "linear:1", app: "linear", kind: "due", title: "REM-1 Ship", at: scene.now - 3_600_000, due_at: scene.now + 9 * 86_400_000 }
    expect(yesOf(old)).toEqual({ kind: "open", label: "Open" })
    expect(whenOf(old, scene.now, () => "")).toMatch(/^due \w{3}, \w{3} \d{1,2}$/)
    expect(whenOf({ ...old, due_at: scene.now + 2 * 86_400_000 }, scene.now, () => "")).toMatch(/^due \w{3}$/)
  })
})

// @vitest-environment happy-dom
import { act, type ReactNode } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, describe, expect, it, vi } from "vitest"
import { RemyClient } from "@/bridge/client"
import type { ActivityItem, Inbound, Outbound, Run } from "@/bridge/types"
import { TooltipProvider } from "@/components/ui/tooltip"
import { Composer } from "@/components/composer"
import { RemyProvider } from "@/state"
import { RunLine } from "./devices"
import { Activity } from "./activity"

const toast = vi.hoisted(() => Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }))
vi.mock("sonner", () => ({ toast }))
// Settings reads release notes from outside the package, which Vitest may not import; RunLine only needs its layout pieces.
vi.mock("@/views/settings", () => ({ Group: ({ children }: { children: ReactNode }) => <div>{children}</div>, Row: ({ children }: { children: ReactNode }) => <div>{children}</div> }))

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
delete (Element.prototype as Partial<Element>).animate

const unmounts: (() => void)[] = []
afterEach(() => { unmounts.splice(0).forEach((u) => u()); toast.mockClear() })

function mount(node: ReactNode) {
  let push: (m: Inbound) => void = () => {}
  const outbound: Outbound[] = []
  const client = new RemyClient({ send: (m) => outbound.push(m), subscribe: (l) => { push = l; return () => {} } })
  client.start()
  const el = document.createElement("div")
  document.body.append(el)
  const root = createRoot(el)
  act(() => root.render(<TooltipProvider><RemyProvider client={client}>{node}</RemyProvider></TooltipProvider>))
  unmounts.push(() => { act(() => root.unmount()); el.remove() })
  return { el, outbound, push: (m: object) => act(() => push(m as Inbound)) }
}

describe("Chat's Ask Remy (KAR-502 round 2)", () => {
  it("doesn't cover the transcript with suggestions just because Chat focused the field", () => {
    const { el } = mount(<Composer autoFocus />)
    expect(document.activeElement).toBe(el.querySelector("textarea"))
    expect(document.body.textContent).not.toContain("Tidy my windows")
    act(() => el.querySelector("textarea")!.click())
    expect(document.body.textContent).toContain("Tidy my windows")
  })
})

describe("Devices' Working on (KAR-502 round 2)", () => {
  it("shows a stuck run's whole reason", () => {
    const reason = "Stuck on the OpenTable sign-in page for 2 min: it wants a code sent to the phone number ending in 0142"
    const run: Run = { id: "r", title: "Book a table", app: "Safari", device: "Mac", state: "running", stuck: reason }
    const { el } = mount(<RunLine run={run} />)
    const holder = [...el.querySelectorAll<HTMLElement>("*")].find((n) => n.childNodes.length === 1 && n.textContent === reason)!
    expect(holder.className).not.toContain("truncate")
  })
})

describe("Activity's Undo (KAR-502 round 2)", () => {
  it("says Undid only after the undo is confirmed, never when Remy refuses it", async () => {
    const item: ActivityItem = { id: "a1", at: Date.now(), app: "Calendar", text: "Moved 1:1 with Priya", undoable: true }
    const { el, outbound, push } = mount(<Activity />)
    push({ type: "activity", items: [item] })
    const undo = [...el.querySelectorAll("button")].find((b) => b.textContent?.includes("Undo"))!
    act(() => { undo.click(); undo.click() })
    const sent = outbound.filter((m) => m.type === "undo")
    expect(sent).toHaveLength(1)
    push({ type: "error", id: sent[0].id, error: "Remy can't undo that yet." })
    await act(async () => {})
    expect(toast).not.toHaveBeenCalled()
    expect(el.textContent).toContain("Remy can't undo that yet.")
  })
})

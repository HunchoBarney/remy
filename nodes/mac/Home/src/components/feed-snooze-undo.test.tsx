// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { MotionConfig } from "motion/react"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { RemyClient } from "@/bridge/client"
import type { FeedItem, Inbound, Outbound } from "@/bridge/types"
import { TooltipProvider } from "@/components/ui/tooltip"
import { inboxItems } from "@/lib/inbox"
import { RemyProvider } from "@/state"
import { NeedsYou } from "./needs-you"

type Notice = { id: number; title: string; options?: { duration?: number; action?: { label: string; onClick: () => void }; onDismiss?: () => void } }
const heard = vi.hoisted(() => ({ toasts: [] as Notice[], next: 1 }))
vi.mock("sonner", () => {
  const toast = Object.assign((title: string, options?: Notice["options"]) => {
    const id = heard.next++
    heard.toasts.push({ id, title, options })
    return id
  }, { dismiss: vi.fn(), error: vi.fn(), success: vi.fn(), warning: vi.fn() })
  return { toast }
})
vi.mock("@number-flow/react", () => ({ default: ({ value }: { value: number }) => value }))

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
delete (Element.prototype as Partial<Element>).animate

const AT = new Date(2026, 11, 21, 14, 0).getTime()
const tomorrow9 = new Date(2026, 11, 22, 9, 0).getTime()
let root: Root | undefined
let client: RemyClient
beforeEach(() => { heard.toasts = []; heard.next = 1; vi.clearAllMocks(); vi.useFakeTimers({ now: AT, toFake: ["Date", "setTimeout", "clearTimeout"] }) })
afterEach(() => { act(() => root?.unmount()); client?.dispose(); document.body.innerHTML = ""; localStorage.clear(); vi.useRealTimers() })

const item = (id: string, more: Partial<FeedItem> = {}): FeedItem => ({ id, app: "gmail", kind: "reply", from: { name: "Dana Wu" }, title: "Contract redlines", at: AT, draft: "Both changes are fine.", ...more })

function mount(feed: FeedItem[]) {
  const sent: Outbound[] = []
  let receive: (message: Inbound) => void = () => {}
  client = new RemyClient({ send: (message) => sent.push(message), subscribe: (listener) => { receive = listener; return () => {} } })
  client.state = {
    ...client.state,
    feed,
    connection: "online",
    apps: [{ slug: "gmail", name: "Gmail", status: "connected" }],
    loaded: { ...client.state.loaded, feed: true, apps: true },
  }
  client.start()
  const el = document.body.appendChild(document.createElement("div"))
  root = createRoot(el)
  act(() => root!.render(<MotionConfig reducedMotion="always"><TooltipProvider><RemyProvider client={client}><NeedsYou cards onSeeAll={() => {}} /></RemyProvider></TooltipProvider></MotionConfig>))
  const shown = () => inboxItems(client.state).feed.map((row) => row.id)
  const push = (message: Inbound) => act(async () => { receive(message); await Promise.resolve() })
  const pass = (ms: number) => act(() => { vi.advanceTimersByTime(ms) })
  return { el, sent, shown, push, pass, row: (id: string) => el.querySelector<HTMLElement>(`[data-item="${id}"]`)! }
}

it("snoozes from a row at once, and Undo brings it back without telling the brain", () => {
  const app = mount([item("f1"), item("f2")])
  const row = app.row("f1")
  act(() => [...row.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Not now")!.click())
  expect(app.shown()).toEqual(["f2"])
  expect(app.sent.filter((m) => m.type === "feed.act")).toEqual([])
  const notice = heard.toasts.at(-1)!
  expect(notice.title).toBe("Snoozed until tomorrow 9 AM")
  expect(notice.options?.action?.label).toBe("Undo")
  act(() => notice.options!.action!.onClick())
  expect(app.shown()).toEqual(["f1", "f2"])
  expect(notice.options?.onDismiss).toBeTypeOf("function")
  act(() => notice.options!.onDismiss!())
  app.pass(6_000)
  expect(app.sent.filter((m) => m.type === "feed.act")).toEqual([])
})

it("the H key uses the same snooze: hidden at once, sent after six seconds, and its failure brings it back", async () => {
  const app = mount([item("f1")])
  const row = app.row("f1")
  act(() => row.querySelector<HTMLElement>("[role=button]")!.focus())
  act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "h", bubbles: true, cancelable: true })) })
  expect(app.shown()).toEqual([])
  expect(app.sent.filter((m) => m.type === "feed.act")).toEqual([])
  expect(heard.toasts.at(-1)?.title).toBe("Snoozed until tomorrow 9 AM")
  app.pass(6_000)
  const write = app.sent.find((m) => m.type === "feed.act") as Extract<Outbound, { type: "feed.act" }>
  expect(write).toMatchObject({ item: "f1", action: "snooze", until: tomorrow9 })
  await app.push({ type: "error", id: write.id!, error: "Remy couldn't snooze that." })
  expect(app.shown()).toEqual(["f1"])
  expect(client.state.snoozed).toEqual({})
})

it("the H key can be taken back before the window ends", () => {
  const app = mount([item("f1")])
  const row = app.row("f1")
  act(() => row.querySelector<HTMLElement>("[role=button]")!.focus())
  act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "h", bubbles: true, cancelable: true })) })
  act(() => heard.toasts.at(-1)!.options!.action!.onClick())
  expect(app.shown()).toEqual(["f1"])
  app.pass(6_000)
  expect(app.sent.filter((m) => m.type === "feed.act")).toEqual([])
})

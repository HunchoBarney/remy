// @vitest-environment happy-dom
import { act, useState } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, expect, it, vi } from "vitest"
import { MotionGlobalConfig } from "motion/react"
import { RemyClient } from "@/bridge/client"
import type { CalEvent, FeedItem, Inbound, Outbound, Suggestion } from "@/bridge/types"
import { CalendarRail } from "@/components/calendar-rail"
import { TooltipProvider } from "@/components/ui/tooltip"
import { openDetail, useDetail } from "@/lib/detail"
import { RemyProvider } from "@/state"
import { Home } from "./home"
import { Inbox } from "./inbox"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
delete (Element.prototype as Partial<Element>).animate
vi.mock("@number-flow/react", () => ({ default: ({ value }: { value: number }) => value }))
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }) }))
MotionGlobalConfig.skipAnimations = true

// A double-click is two presses in place. The second one (detail 2, then dblclick) goes to whatever the first press
// left under the pointer, so these tests hand it to the row that appeared there.
const press = (target: Element, detail: number) => act(() => {
  for (const type of ["mousedown", "mouseup", "click"]) target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, detail, button: 0 }))
  if (detail === 2) target.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true, detail, button: 0 }))
})

function Opened() {
  return <output data-opened>{useDetail()?.id ?? ""}</output>
}

const cleanup: (() => void)[] = []
afterEach(() => {
  cleanup.splice(0).forEach((fn) => fn())
  openDetail(null)
  vi.useRealTimers()
})

function mount(render: () => React.ReactNode, setup: (push: (m: Inbound) => void, sent: Outbound[]) => void) {
  const sent: Outbound[] = []
  let receive: (m: Inbound) => void = () => {}
  const client = new RemyClient({ send: (m) => sent.push(m), subscribe: (l) => { receive = l; return () => {} } })
  client.start()
  const push = (m: Inbound) => act(() => receive(m))
  push({ type: "connection", state: "online" })
  setup(push, sent)
  const el = document.createElement("div")
  document.body.append(el)
  const root = createRoot(el)
  act(() => root.render(<TooltipProvider><RemyProvider client={client}>{render()}<Opened /></RemyProvider></TooltipProvider>))
  cleanup.push(() => { act(() => root.unmount()); el.remove(); client.dispose() })
  const opened = () => el.querySelector("[data-opened]")!.textContent
  const label = (b: Element) => b.getAttribute("aria-label") ?? b.textContent?.trim() ?? ""
  const control = (name: string | RegExp) => [...el.querySelectorAll<HTMLElement>("button, [role=button]")]
    .find((b) => typeof name === "string" ? label(b) === name : name.test(label(b)))
  return { el, sent, opened, control, client, push }
}

const mail = (i: number): FeedItem => ({ id: `gmail:${i}`, kind: "reply", app: "gmail", title: `Thread ${i}`, from: { name: `Sender ${i}` }, at: Date.now() - i * 60_000, reply_expected: true, draft: "Sounds good" })

const offers: Suggestion[] = Array.from({ length: 10 }, (_, i) => ({
  id: `gmail.next:${i}`, title: `Offer ${i}`, kind: "offer", at: Date.now() - i * 60_000, mail_actions: [],
  source: [{ app: "gmail", at: Date.now(), from: { name: "Demo" }, text: "Ticket confirmation" }],
}))

function Views() {
  const [view, setView] = useState<"home" | "inbox">("home")
  return view === "home" ? <Home go={(to) => { if (to === "inbox") setView("inbox") }} /> : <Inbox onChat={() => {}} />
}

function mountViews(count: number) {
  return mount(() => <Views />, (push) => {
    push({ type: "apps", apps: [{ slug: "gmail", name: "Gmail", status: "connected" }] })
    push({ type: "feed", items: Array.from({ length: count }, (_, i) => mail(i + 1)) })
    push({ type: "suggestions", suggestions: offers, used: offers.length })
  })
}

const rowOf = (control: ReturnType<typeof mount>["control"], title: string) => control(new RegExp(`${title}$`))

it("Low M: double-clicking Open Inbox on Home never opens the Inbox row that lands under the pointer", () => {
  const { opened, control } = mountViews(4)
  press(control("Open Inbox")!, 1)
  const row = rowOf(control, "Thread 1")!
  expect(row).toBeDefined()
  press(row, 2)
  expect(opened()).toBe("")
  press(row, 1)
  expect(opened()).toBe("gmail:1")
})

it.each(["home", "inbox"] as const)("Low M: double-clicking Show N more on %s never opens the row it reveals", (where) => {
  const { opened, control } = mountViews(8)
  if (where === "inbox") press(control("Open Inbox")!, 1)
  const more = control(/^Show \d+ more$/)!
  expect(more).toBeDefined()
  const before = new Set([...document.querySelectorAll("[data-morph]")])
  press(more, 1)
  const revealed = [...document.querySelectorAll<HTMLElement>("[data-morph]")].find((b) => !before.has(b))!
  expect(revealed).toBeDefined()
  press(revealed, 2)
  expect(opened()).toBe("")
  act(() => revealed.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 0 })))
  expect(opened()).not.toBe("")
})

const at = (hour: number, minute = 0) => new Date(2026, 11, 15, hour, minute).getTime()
const work = { id: "work", name: "Studio", source: "googlecalendar", writable: true, shown: true, color: "#507EEC" }
const review: CalEvent = { id: "review", calendar: work.id, title: "Review", start: at(14, 23), end: at(15) }

it("Low C: double-clicking Refresh on the views-disagree notice never opens the task row beneath it", () => {
  vi.useFakeTimers()
  vi.setSystemTime(at(13, 34))
  const { opened, control, sent, client, push } = mount(() => <CalendarRail />, (push) => {
    push({ type: "tasks", lists: [{ id: "l", name: "Inbox", source: "todoist", writable: true }], tasks: [{ id: "car", title: "Renew car registration", list: "l", due: at(17) }] })
  })
  const answer = (rows: CalEvent[]) => push({ ...sent.filter((m) => m.type === "calendar.get").at(-1)!, type: "calendar", calendars: [work], events: rows, incomplete: [] })
  answer([])
  act(() => client.browseCalendar(at(-24), at(144)))
  answer([review])
  answer([])
  const refresh = control("Refresh")!
  expect(refresh.parentElement!.textContent).toContain("Calendar views disagree")
  const row = control("Renew car registration")!
  press(refresh, 1)
  expect(control("Refresh")).toBeUndefined()
  press(row, 2)
  expect(opened()).toBe("")
  press(row, 1)
  expect(opened()).toBe("car")
})

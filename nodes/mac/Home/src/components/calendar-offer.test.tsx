// @vitest-environment happy-dom
import { act, type ReactNode } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, beforeEach, expect, it } from "vitest"
import { RemyClient } from "@/bridge/client"
import type { Inbound, Outbound } from "@/bridge/types"
import { TooltipProvider } from "@/components/ui/tooltip"
import { RemyProvider } from "@/state"
import { CalendarView } from "@/views/calendar"
import { SettingsView } from "@/views/settings"
import { CalendarOffer } from "./calendar-offer"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
delete (Element.prototype as Partial<Element>).animate

const gmail = { slug: "gmail", name: "Gmail", status: "connected" }
const roots: (() => void)[] = []

function open(node: ReactNode, apps: object[], types = ["core.v1"]) {
  const sent: Outbound[] = []
  let receive: (m: Inbound) => void = () => {}
  const client = new RemyClient({ subscribe(l) { receive = l; return () => {} }, send: m => sent.push(m) })
  const push = (m: object) => act(() => receive(m as Inbound))
  const root = createRoot(document.body.appendChild(document.createElement("div")))
  client.start()
  push({ type: "connection", state: "online" })
  push({ type: "settings", settings: { account_key: "home-one" } })
  push({ type: "features", types })
  act(() => root.render(<RemyProvider client={client}><TooltipProvider>{node}</TooltipProvider></RemyProvider>))
  push({ type: "apps", id: sent.filter(m => m.type === "apps.list").at(-1)!.id, apps })
  const close = () => { act(() => root.unmount()); client.dispose(); document.body.replaceChildren() }
  roots.push(close)
  const button = (name: string) => [...document.querySelectorAll("button")].find(b => (b.getAttribute("aria-label") ?? b.textContent) === name)
  return { client, sent, push, button, close }
}

beforeEach(() => localStorage.clear())
afterEach(() => { roots.splice(0).forEach(remove => { try { remove() } catch {} }) })

it("offers the calendar on Home after Gmail alone, until he dismisses it, and not again", () => {
  expect(open(<CalendarOffer home />, []).button("Connect Google Calendar")).toBeUndefined()
  roots.pop()!()
  const home = open(<CalendarOffer home />, [gmail])
  act(() => home.button("Connect Google Calendar")!.click())
  expect(home.sent.at(-1)).toMatchObject({ type: "apps.connect", slug: "googlecalendar" })
  act(() => home.button("Dismiss calendar offer")!.click())
  expect(home.button("Connect Google Calendar")).toBeUndefined()
  roots.pop()!()
  expect(open(<CalendarOffer home />, [gmail]).button("Connect Google Calendar")).toBeUndefined()
})

it("offers nothing in today's app", () => {
  expect(open(<CalendarOffer home />, [gmail], []).button("Connect Google Calendar")).toBeUndefined()
})

it("offers it on Calendar only while there's no calendar at all", () => {
  const view = open(<CalendarView />, [gmail])
  expect(view.button("Connect Google Calendar")).toBeUndefined()
  const { id, from, to } = view.sent.filter(m => m.type === "calendar.get").at(-1) as Extract<Outbound, { type: "calendar.get" }>
  const calendar = (calendars: object[], part?: string) => view.push({ type: "calendar", id, ...(part && { part }), from, to, calendars, events: [] })
  calendar([{ id: "remy", name: "Remy", source: "remy", color: "", writable: true, shown: true }], "brain")
  expect(view.button("Connect Google Calendar")).toBeTruthy()
  calendar([{ id: "home", name: "Home", source: "mac", color: "", writable: true, shown: true }], "mac")
  expect(view.button("Connect Google Calendar")).toBeUndefined()
})

it("has one button for adding an app, whether or not bots can be given accounts", () => {
  const add = () => [...document.querySelectorAll("button")].filter(b => /^(Add|Connect) an app/.test(b.textContent!.trim())).length
  open(<SettingsView section="apps" uses={() => <p>Who may use it</p>} />, [gmail])
  expect(add()).toBe(1)
  roots.pop()!()
  open(<SettingsView section="apps" />, [gmail])
  expect(add()).toBe(1)
})

// @vitest-environment happy-dom
import { act, type ReactNode } from "react"
import { createRoot } from "react-dom/client"
import { MotionConfig } from "motion/react"
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest"
import { RemyClient } from "@/bridge/client"
import { whoopReading } from "@/bridge/mock-whoop"
import type { Inbound, Outbound } from "@/bridge/types"
import { WHOOP_GUIDE, type WhoopOut, type WhoopReading, type WhoopStatus } from "@/bridge/whoop"
import { TooltipProvider } from "@/components/ui/tooltip"
import { openDetail, useDetail } from "@/lib/detail"
import { RemyProvider } from "@/state"
import { SettingsView } from "@/views/settings"
import { WhoopCard, WhoopDay } from "./whoop"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
delete (Element.prototype as Partial<Element>).animate

const AT = new Date(2026, 11, 23, 9, 0).getTime()
const MINUTE = 60_000
const cleanups: (() => void)[] = []
beforeAll(() => import("@/views/settings").then(() => {}), 60_000)
beforeEach(() => { vi.useFakeTimers({ now: AT }) })
afterEach(() => {
  cleanups.splice(0).forEach((clean) => clean())
  act(() => openDetail(null))
  localStorage.clear()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

function Day() {
  const detail = useDetail()
  return <><WhoopDay /><WhoopCard container={document.body} open={detail?.kind === "whoop"} /></>
}

function mount(node: ReactNode, status?: WhoopStatus, features = ["whoop"]) {
  const sent: Outbound[] = []
  let receive: (message: Inbound) => void = () => {}
  const client = new RemyClient({ send: (m) => sent.push(m), subscribe: (l) => { receive = l; return () => {} } })
  const push = (m: object) => act(async () => receive(m as Inbound))
  const of = <T extends Outbound["type"]>(type: T) => sent.filter((m): m is Extract<Outbound, { type: T }> => m.type === type)
  const last = (type: WhoopOut["type"]) => of(type).at(-1) as WhoopOut
  const reply = (type: WhoopOut["type"], message: object) => push({ ...message, id: last(type).id })
  client.start()
  receive({ type: "settings", settings: { epoch: "first", hotkey: "", apps: [] } })
  receive({ type: "features", types: features })
  receive({ type: "connection", state: "online" })
  if (status) receive({ type: "whoop", id: last("whoop.status").id, ...status })
  const el = document.body.appendChild(document.createElement("div"))
  const root = createRoot(el)
  act(() => root.render(<MotionConfig reducedMotion="always"><TooltipProvider><RemyProvider client={client}>{node}</RemyProvider></TooltipProvider></MotionConfig>))
  const unmount = () => act(() => root.unmount())
  cleanups.push(() => { unmount(); el.remove(); client.dispose() })
  const find = (name: string) => [...document.querySelectorAll<HTMLElement>("button")].filter((b) => b.textContent?.trim() === name || b.getAttribute("aria-label") === name).at(-1)
  const click = (name: string) => act(async () => {
    expect(find(name), `Missing ${name}: ${document.body.textContent}`).toBeDefined()
    find(name)!.click()
  })
  return { client, sent, of, last, push, reply, unmount, find, click, line: () => document.querySelector(".day-whoop")?.textContent ?? undefined, text: () => document.body.textContent! }
}
const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
const day = (reading: WhoopReading) => ({ type: "whoop.day", ...reading })
const night = whoopReading("connected", AT)

it("asks nothing and shows nothing while the server doesn't offer WHOOP", async () => {
  const home = mount(<><Day /><SettingsView section="apps" /></>, undefined, [])
  await wait(MINUTE)
  expect(home.sent.filter((m) => m.type.startsWith("whoop"))).toEqual([])
  expect(home.text()).not.toMatch(/whoop/i)
})

it("shows last night in one line and the rest in its card", async () => {
  const home = mount(<Day />, { state: "connected" })
  expect(document.querySelector('.day-whoop[role="status"]')).not.toBeNull()
  await home.reply("whoop.day", day(night))
  expect(home.line()).toBe("7h 18m asleep · 71% recoveryWHOOP")
  await home.click("WHOOP: 7h 18m asleep, 71% recovery")
  for (const part of ["WHOOP · 11:01 PM – 6:52 AM", "3h 51m", "1h 28m", "1h 59m", "33m", "86%", "58 ms", "54 bpm"]) expect(home.text()).toContain(part)
})

it("keeps the line's space from the last opening until the status is known, and says when it can't be read", async () => {
  const first = mount(<Day />)
  expect(first.line()).toBeUndefined()
  await first.reply("whoop.status", { type: "whoop", state: "connected" })
  await first.reply("whoop.day", day(night))
  expect(JSON.stringify({ ...localStorage })).not.toMatch(/asleep|438|recovery/)
  first.unmount()

  const again = mount(<Day />)
  const space = document.querySelector(".day-whoop")
  expect(space?.getAttribute("aria-label")).toBe("Loading WHOOP")
  await again.push({ type: "connection", state: "offline" })
  expect(again.line()).toBe("WHOOP can't load while offline")
  await again.push({ type: "connection", state: "online" })
  await again.push({ type: "paused", paused: true })
  expect(again.line()).toBe("WHOOP can't load while Remy is paused")
  await again.push({ type: "paused", paused: false })
  expect(again.line()).toBe("")
  await wait(15_000)
  expect(again.line()).toBe("Couldn't load WHOOP")
  await wait(MINUTE)
  await again.reply("whoop.status", { type: "whoop", state: "connected" })
  expect(document.querySelector('.day-whoop[aria-label="Loading WHOOP"]')).not.toBeNull()
  await again.reply("whoop.day", day(night))
  expect(again.line()).toBe("7h 18m asleep · 71% recoveryWHOOP")
  again.unmount()

  const ended = mount(<Day />)
  expect(ended.line()).toBe("")
  await ended.reply("whoop.status", { type: "whoop", state: "signed_out" })
  expect(ended.line()).toBeUndefined()
  ended.unmount()
  expect(mount(<Day />).line()).toBeUndefined()
})

it("keeps no space for the line after sign-out, or when the server no longer offers WHOOP", async () => {
  const first = mount(<Day />, { state: "connected" })
  first.unmount()
  const without = mount(<Day />, undefined, ["billing.test"])
  expect(without.line()).toBeUndefined()
  without.unmount()
  const home = mount(<Day />)
  expect(home.line()).toBe("")
  await home.push({ type: "snapshot.clear" })
  expect(home.line()).toBeUndefined()
  expect(mount(<Day />).line()).toBeUndefined()
})

it("tells the time on the clock where he slept, not the Mac's", async () => {
  const home = mount(<Day />, { state: "connected" })
  const end = Date.UTC(2026, 11, 23, 5, 30)
  const sleep = { state: "scored" as const, start: end - 420 * MINUTE, end, offset: 540, asleep: 400 }
  await home.reply("whoop.day", day({ state: "ok", sleep, recovery: { state: "none" } }))
  await home.click("WHOOP: 6h 40m asleep")
  expect(home.text()).toContain("7:30 AM – 2:30 PM")
  expect(home.text()).toContain("None yet")
})

it.each<[string, string]>([
  ["unscored", "Sleep not scored yetWHOOP"], ["unscorable", "Sleep not scoredWHOOP"], ["norecovery", "7h 18m asleepWHOOP"],
  ["none", "No sleep from last nightWHOOP"], ["unavailable", "Couldn't load WHOOP"],
])("says so when WHOOP's answer is %s, with no made-up number", async (scene, line) => {
  const home = mount(<Day />, { state: "connected" })
  await home.reply("whoop.day", day(whoopReading(scene, AT)))
  expect(home.line()).toBe(line)
  expect(home.text()).not.toMatch(/undefined|NaN|0%/)
})

it("keeps no reading once nothing shows it, and none in the rest of Home or on the Mac", async () => {
  const home = mount(<Day />, { state: "connected" })
  const sent = home.sent.length
  await home.reply("whoop.day", day(night))
  await wait(2 * MINUTE)
  expect(home.client.whoop.snapshot().reading).toEqual(night)
  for (const elsewhere of [home.client.state, home.sent.slice(sent), { ...localStorage }]) expect(JSON.stringify(elsewhere)).not.toMatch(/asleep|438|recovery/)
  home.unmount()
  expect(home.client.whoop.snapshot().reading).toBeNull()
  await wait(60 * MINUTE)
  expect(home.of("whoop.day")).toHaveLength(1)
})

it("drops the reading while the window is hidden and asks again when it's back", async () => {
  const home = mount(<Day />, { state: "connected" })
  await home.reply("whoop.day", day(night))
  const show = (visible: boolean) => act(async () => { window.dispatchEvent(new CustomEvent("remy:window", { detail: { key: visible, visible } })) })
  await show(false)
  expect(home.client.whoop.snapshot().reading).toBeNull()
  await show(true)
  expect(home.of("whoop.day")).toHaveLength(2)
  await home.reply("whoop.day", day(night))
  expect(home.line()).toContain("7h 18m asleep")
})

it("asks again after half an hour, sooner while WHOOP is still scoring, and no sooner than WHOOP allows", async () => {
  const home = mount(<Day />, { state: "connected" })
  await home.reply("whoop.day", day(whoopReading("unscored", AT)))
  await wait(5 * MINUTE)
  expect(home.of("whoop.day")).toHaveLength(2)
  await home.reply("whoop.day", day({ state: "unavailable", retry_after: 1200 }))
  await wait(19 * MINUTE)
  expect(home.of("whoop.day")).toHaveLength(2)
  await wait(MINUTE)
  expect(home.of("whoop.day")).toHaveLength(3)
  await home.reply("whoop.day", day(night))
  await wait(29 * MINUTE)
  expect(home.of("whoop.day")).toHaveLength(3)
  await wait(MINUTE)
  expect(home.of("whoop.day")).toHaveLength(4)
})

it("ignores a reading that comes after a drop or for another account", async () => {
  const home = mount(<Day />, { state: "connected" })
  const { id } = home.last("whoop.day")
  await home.push({ type: "connection", state: "offline" })
  await home.push({ ...day(night), id })
  expect(home.line()).toBe("WHOOP can't load while offline")
  await home.push({ type: "connection", state: "online" })
  const next = home.last("whoop.day").id
  expect(next).not.toBe(id)
  await home.push({ type: "settings", settings: { epoch: "second", hotkey: "", apps: [] } })
  await home.push({ ...day(night), id: next })
  expect(home.client.whoop.snapshot().reading).toBeNull()
  expect(home.text()).not.toContain("7h 18m")
})

it("connects from Settings: opens WHOOP in his browser, and the server says when it's done", async () => {
  const home = mount(<SettingsView section="apps" />, { state: "signed_out" })
  await home.click("Connect")
  await home.reply("whoop.connect", { type: "whoop.connect", url: "https://brain.example/v1/whoop/start?ticket=t" })
  expect(home.of("open").at(-1)!.target).toBe("https://brain.example/v1/whoop/start?ticket=t")
  expect(home.text()).toContain("Continue in your browser")
  await home.push({ type: "whoop", state: "connected" })
  expect(home.text()).toContain("WHOOPConnectedDisconnect")
})

it("goes back to Connect when the sign-in page can't be opened or its link runs out", async () => {
  const home = mount(<SettingsView section="apps" />, { state: "signed_out" })
  await home.click("Connect")
  await wait(15_000)
  expect(home.text()).toContain("Couldn't open WHOOP's sign-in. Try again.")
  await home.click("Connect")
  await home.reply("whoop.connect", { type: "whoop.connect", url: "https://brain.example/v1/whoop/start?ticket=t" })
  await wait(10 * MINUTE)
  expect(home.text()).toContain("Not connected")
  expect(home.find("Connect")).toBeDefined()
})

it("says what the server is missing and opens the setup page", async () => {
  const home = mount(<SettingsView section="apps" />, { state: "needs_setup", missing: ["WHOOP_CLIENT_SECRET"] })
  expect(home.text()).toContain("Remy's server needs your WHOOP Client Secret")
  expect(document.querySelector("input")).toBeNull()
  await home.click("How to set up")
  expect(home.of("open").at(-1)!.target).toBe(WHOOP_GUIDE)
})

const disconnect = async (home: ReturnType<typeof mount>) => {
  await home.click("Disconnect")
  await home.click("Disconnect")
}

it("says WHOOP confirmed a disconnect only when it did", async () => {
  const home = mount(<SettingsView section="apps" />, { state: "connected" })
  await disconnect(home)
  await home.push({ type: "whoop", state: "unconfirmed" })
  await home.reply("whoop.disconnect", { type: "whoop", state: "unconfirmed" })
  expect(home.text()).toContain("Disconnected here · WHOOP hasn't confirmed it yet")
  await home.push({ type: "whoop", state: "signed_out" })
  expect(home.text()).toContain("Disconnected · WHOOP confirmed it")
})

it("claims no confirmation for a sign-in that had already ended or that he removed himself", async () => {
  const ended = mount(<SettingsView section="apps" />, { state: "expired" })
  await disconnect(ended)
  await ended.push({ type: "whoop", state: "signed_out" })
  await ended.reply("whoop.disconnect", { type: "whoop", state: "signed_out" })
  expect(ended.text()).toContain("Not connected")
  cleanups.splice(0).forEach((clean) => clean())
  const lost = mount(<SettingsView section="apps" />, { state: "unconfirmed", lost: true })
  expect(lost.text()).toContain("Remove Remy in WHOOP's app to finish")
  await lost.click("I removed it")
  expect(lost.last("whoop.disconnect")).toMatchObject({ removed: true })
  await lost.reply("whoop.disconnect", { type: "whoop", state: "signed_out" })
  expect(lost.text()).toContain("Not connected")
})

it("doesn't call a disconnect done when the connection dropped first", async () => {
  const home = mount(<SettingsView section="apps" />, { state: "connected" })
  await disconnect(home)
  await home.push({ type: "connection", state: "offline" })
  expect(home.text()).toContain("The connection dropped before Remy confirmed that.")
  expect(home.text()).not.toMatch(/Disconnected/)
})

it("offers the way back in when WHOOP signed him out, and shows no old numbers", async () => {
  const home = mount(<Day />, { state: "connected" })
  await home.reply("whoop.day", day(night))
  await home.push({ type: "whoop", state: "expired" })
  expect(home.line()).toBe("WHOOP signed out")
  expect(home.text()).not.toContain("71%")
  await home.click("WHOOP: WHOOP signed out")
  await home.click("Reconnect")
  expect(home.of("whoop.connect")).toHaveLength(1)
})

it("asks again when the server turns the question down, or says signed out while it's still connected", async () => {
  const home = mount(<Day />)
  await home.reply("whoop.status", { type: "error", error: "too_fast" })
  const asked = home.of("whoop.status").length
  await wait(MINUTE)
  expect(home.of("whoop.status")).toHaveLength(asked + 1)
  await home.reply("whoop.status", { type: "whoop", state: "connected" })
  await home.reply("whoop.day", day({ state: "signed_out" }))
  await home.reply("whoop.status", { type: "whoop", state: "connected" })
  await wait(MINUTE)
  await home.reply("whoop.day", day(night))
  expect(home.line()).toContain("asleep")
})

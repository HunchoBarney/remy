// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { RemyClient } from "@/bridge/client"
import { writeSnapshot } from "@/bridge/snapshot"
import type { Inbound } from "@/bridge/types"
import { RemyProvider } from "@/state"
import { Fresh, STALE_LINE_DELAY_MS, StaleNote } from "./stale"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
let root: Root | undefined, client: RemyClient | undefined
beforeEach(() => { vi.useFakeTimers(); window.remyHomeKey = "home-a"; window.webkit = { messageHandlers: { remy: { postMessage: () => {} } } } })
afterEach(() => { act(() => root?.unmount()); client?.dispose(); document.body.innerHTML = ""; localStorage.clear(); delete window.remyHomeKey; delete window.webkit; vi.useRealTimers() })

function open() {
  writeSnapshot({ v: 2, key: "home-a", feed: { at: Date.now() - 5 * 60_000, items: [], partial: [] }, apps: { at: Date.now() - 60_000, items: [] } })
  let receive: (m: Inbound) => void = () => {}
  const send = vi.fn()
  client = new RemyClient({ send, subscribe: (l) => { receive = l; return () => {} } })
  client.start()
  const el = document.body.appendChild(document.createElement("div"))
  root = createRoot(el)
  act(() => root!.render(<RemyProvider client={client!}><StaleNote /><Fresh parts={["feed"]}><button>Reply</button></Fresh></RemyProvider>))
  const push = (m: object) => act(() => receive(m as Inbound))
  const pass = (ms: number) => act(() => { vi.advanceTimersByTime(ms) })
  return { el, send, push, pass, says: () => el.querySelector("[data-stale-note]")?.textContent ?? "" }
}

it("says once how old the oldest saved part of Home is, only after a moment, until all of it is fresh", () => {
  const { push, pass, says } = open()
  push({ type: "connection", state: "online" })
  expect(says()).toBe("")
  pass(STALE_LINE_DELAY_MS)
  expect(says()).toMatch(/^Refreshing · Updated 5 ?m/)
  push({ type: "suggestions", suggestions: [] })
  expect(says()).toMatch(/^Refreshing · Updated 5 ?m/)
  push({ type: "feed", items: [] })
  expect(says()).toBe("")
})

it("names the apps still being read once nothing saved is left to refresh", () => {
  const { el, push } = open()
  push({ type: "connection", state: "online" })
  push({ type: "apps", apps: [{ slug: "gmail", name: "Gmail", status: "connected" }] })
  push({ type: "feed", items: [], reading: ["gmail"] })
  expect(el.textContent).toContain("Reading Gmail")
  push({ type: "feed", items: [], reading: [] })
  expect(el.textContent).not.toContain("Reading")
})

it("says at once when he is offline, and why a press did nothing", () => {
  const { el, push, says } = open()
  push({ type: "connection", state: "online" })
  act(() => el.querySelector<HTMLElement>("button")!.click())
  expect(says()).toMatch(/^Read-only until refreshed · Updated 5 ?m/)
  push({ type: "connection", state: "offline" })
  expect(says()).toMatch(/^Read-only while offline · Updated 5 ?m/)
})

it("says he paused Remy, not that anything is being refreshed", () => {
  const { push, says } = open()
  push({ type: "paused", paused: true })
  expect(says()).toMatch(/^Read-only while Remy is paused · Updated 5 ?m/)
  push({ type: "paused", paused: false })
  expect(says()).not.toContain("paused")
})

it("says what couldn't be refreshed first, with Retry, and still why a press did nothing", () => {
  const { el, send, push, says } = open()
  push({ type: "connection", state: "online" })
  const fail = (type: string) => push({ type: "error", id: send.mock.calls.map(([m]) => m).filter((m) => m.type === type).at(-1)!.id, message: "Unavailable" })
  fail("feed.get")
  expect(says()).toMatch(/^Couldn’t refresh Inbox · Updated 5 ?m.*Retry$/)
  const press = (name: string) => act(() => [...el.querySelectorAll<HTMLElement>("button")].find((b) => b.textContent!.trim() === name)!.click())
  press("Reply")
  expect(says()).toMatch(/^Read-only until refreshed · Couldn’t refresh Inbox · Updated 5 ?m/)
  const asked = () => send.mock.calls.filter(([m]) => m.type === "feed.get").length
  const before = asked()
  press("Retry")
  expect(asked()).toBe(before + 1)
  push({ type: "feed", items: [] })
  expect(says()).toBe("")
})

it("gives no age for what was refreshed a moment ago when only the list of apps is old", () => {
  const { push, says } = open()
  push({ type: "connection", state: "online" })
  push({ type: "feed", items: [] })
  push({ type: "connection", state: "offline" })
  expect(says()).toBe("")
})

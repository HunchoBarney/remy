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
  expect(says()).toMatch(/^Updated 5 ?m.* · Refreshing$/)
  push({ type: "feed", items: [] })
  expect(says()).toMatch(/^Updated 1 ?m.* · Refreshing$/)
  push({ type: "apps", apps: [{ slug: "gmail", name: "Gmail", status: "connected" }] })
  expect(says()).toBe("")
})

it("says at once when he is offline, and why a press did nothing", () => {
  const { el, push, says } = open()
  push({ type: "connection", state: "online" })
  act(() => el.querySelector<HTMLElement>("button")!.click())
  expect(says()).toContain("Read-only until it’s refreshed")
  push({ type: "connection", state: "offline" })
  expect(says()).toContain("Read-only while offline")
})

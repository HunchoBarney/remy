// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { SNAPSHOT_MAX_AGE_MS } from "@/bridge/snapshot"
import { HeldAsks, HeldWorking, LATE_MS, useHeld } from "./held"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
let root: Root | undefined
const host = window as { webkit?: unknown; remyHomeKey?: string | null }
const close = () => { act(() => root?.unmount()); root = undefined; document.body.innerHTML = "" }

beforeEach(() => {
  vi.useFakeTimers()
  localStorage.clear()
  host.webkit = { messageHandlers: { remy: { postMessage() {} } } }
  host.remyHomeKey = "home-a"
})
afterEach(() => { close(); vi.useRealTimers(); delete host.webkit; delete host.remyHomeKey })

function Rows({ loading, offline, paused, working }: { loading?: boolean; offline?: boolean; paused?: boolean; working: number }) {
  const held = useHeld({ loading, offline, paused }, { asks: [], working, todos: [] })
  return held ? <><HeldAsks held={held} /><HeldWorking held={held} /></> : <p>read</p>
}
function open(props: Parameters<typeof Rows>[0]) {
  const el = document.body.appendChild(document.createElement("div"))
  root = createRoot(el)
  act(() => root!.render(<Rows {...props} />))
  return el
}
const spaces = (el: Element) => el.querySelectorAll("[aria-hidden] > div").length
function lastOpen(working: number) {
  open({ working })
  act(() => { vi.advanceTimersByTime(1000) })
  close()
}

it("keeps the space of every conversation that was working, a busy day's too, until they are read", () => {
  lastOpen(24)
  const el = open({ loading: true, working: 0 })
  expect(spaces(el)).toBe(24)
  act(() => root!.render(<Rows working={24} />))
  expect(el.textContent).toBe("read")
})

it.each([["with work to keep space for", 2], ["with nothing to keep space for", 0], ["the first time", null]] as const)("says loading, slow, offline and paused apart, once, %s", (_, working) => {
  if (working !== null) lastOpen(working)
  const el = open({ loading: true, working: 0 })
  const said = () => el.textContent!.replace(/\u00a0/g, "")
  expect(said()).toBe("Loading")
  act(() => { vi.advanceTimersByTime(LATE_MS) })
  expect(said()).toBe("Your bots’ work is taking longer than usual to load")
  act(() => root!.render(<Rows loading offline working={0} />))
  expect(said()).toBe("Your bots’ work can’t load while offline")
  act(() => root!.render(<Rows loading paused working={0} />))
  act(() => { vi.advanceTimersByTime(LATE_MS) })
  expect(said()).toBe("Your bots’ work can’t load while Remy is paused")
  expect(spaces(el)).toBe(working ?? 0)
})

it("keeps nothing for another home, or from days ago", () => {
  lastOpen(3)
  host.remyHomeKey = "home-b"
  expect(spaces(open({ loading: true, working: 0 }))).toBe(0)
  close()
  host.remyHomeKey = "home-a"
  vi.setSystemTime(Date.now() + SNAPSHOT_MAX_AGE_MS + 1000)
  expect(spaces(open({ loading: true, working: 0 }))).toBe(0)
})

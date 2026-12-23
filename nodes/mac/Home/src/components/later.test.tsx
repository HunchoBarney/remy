// @vitest-environment happy-dom
import { act, Suspense } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, expect, it, vi } from "vitest"
import { afterHome, later, loadAfterHome } from "./later"
import { retryableLazy } from "./view-boundary"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let unmount = () => {}
let stop = () => {}
afterEach(() => { unmount(); stop(); stop = () => {}; vi.unstubAllGlobals(); vi.useRealTimers() })

function open() {
  const el = document.createElement("div")
  const root = createRoot(el)
  unmount = () => act(() => root.unmount())
  return { el, root }
}

it("loads everything after Home, one part per idle moment, and goes on past one that fails", async () => {
  const idle: (() => void)[] = []
  vi.stubGlobal("requestIdleCallback", (run: () => void) => idle.push(run))
  vi.stubGlobal("cancelIdleCallback", () => {})
  const asked: string[] = []
  const View = retryableLazy(async () => { asked.push("view"); return { default: () => <p>Inbox</p> } })
  const Part = later<{ n: number }>(async () => { asked.push("part"); if (asked.length < 3) throw new Error("no chunk"); return ({ n }) => <b>{n}</b> }, ({ n }) => n)
  stop = loadAfterHome()
  expect(asked).toEqual([])
  for (let i = 0; i < 2; i++) { expect(idle).toHaveLength(1); idle.shift()!(); await new Promise((done) => setTimeout(done)) }
  expect(asked).toEqual(["view", "part"])

  const { el, root } = open()
  act(() => root.render(<><Suspense fallback="empty"><View /></Suspense><Part n={7} /></>))
  expect(el.innerHTML).toBe("<p>Inbox</p>7")
  await act(async () => {})
  expect(el.innerHTML).toBe("<p>Inbox</p><b>7</b>")
  expect(asked).toEqual(["view", "part", "part"])
})

it("keeps asking for a part that failed to load while it is on the page, and stops once it leaves", async () => {
  vi.useFakeTimers()
  let asked = 0
  let broken = true
  const make = () => later(async () => { asked++; if (broken) throw new Error("no chunk"); return () => <b>card</b> })
  const Part = make()
  const first = open()
  await act(async () => first.root.render(<Part />))
  await act(() => vi.advanceTimersByTimeAsync(2000))
  expect([asked, first.el.innerHTML]).toEqual([2, ""])
  broken = false
  await act(() => vi.advanceTimersByTimeAsync(2000))
  expect(first.el.innerHTML).toBe("<b>card</b>")
  await act(() => vi.advanceTimersByTimeAsync(10_000))
  expect(asked).toBe(3)
  unmount()

  broken = true
  const Other = make()
  const second = open()
  await act(async () => second.root.render(<Other />))
  unmount()
  await vi.advanceTimersByTimeAsync(10_000)
  expect(asked).toBe(4)
})

it("also loads what a part brings with it, after the queue has caught up", async () => {
  vi.useFakeTimers()
  const asked: string[] = []
  stop = loadAfterHome()
  await vi.advanceTimersByTimeAsync(5000)
  afterHome(async () => { asked.push("mail"); afterHome(async () => { asked.push("reader") }) })
  await vi.advanceTimersByTimeAsync(1000)
  expect(asked).toEqual(["mail", "reader"])
  stop()
  afterHome(async () => { asked.push("late") })
  await vi.advanceTimersByTimeAsync(1000)
  expect(asked).toEqual(["mail", "reader"])
})

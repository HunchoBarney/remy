// @vitest-environment happy-dom
import { act, Suspense } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, expect, it, vi } from "vitest"
import { later, loadAfterHome } from "./later"
import { retryableLazy } from "./view-boundary"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let unmount = () => {}
afterEach(() => { unmount(); vi.unstubAllGlobals() })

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
  loadAfterHome()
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

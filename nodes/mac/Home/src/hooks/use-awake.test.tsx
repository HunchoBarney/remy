// @vitest-environment happy-dom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { MotionConfig } from "motion/react"
import { afterEach, expect, it, vi } from "vitest"
import { RemyCharacter } from "@/components/remy-character"
import { RemyMark } from "@/components/remy-mark"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const cleanup: (() => void)[] = []
afterEach(() => {
  cleanup.splice(0).forEach((fn) => fn())
  vi.useRealTimers()
  vi.restoreAllMocks()
})

function mount(node: React.ReactNode) {
  const host = document.body.appendChild(document.createElement("div"))
  const root = createRoot(host)
  act(() => root.render(node))
  cleanup.push(() => { act(() => root.unmount()); host.remove() })
}

function focus(on: boolean) {
  vi.spyOn(document, "hasFocus").mockReturnValue(on)
  act(() => { window.dispatchEvent(new FocusEvent(on ? "focus" : "blur")) })
}

it("stops the working press, the glances and the blinks while the window is in the background, and starts them again", () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "clearTimeout", "clearInterval"] })
  focus(true)
  mount(<><RemyCharacter state="acting" /><RemyCharacter state="idle" /><RemyMark /></>)
  act(() => { vi.advanceTimersByTime(100) })
  expect(vi.getTimerCount()).toBeGreaterThan(0)
  expect(document.documentElement.hasAttribute("data-asleep")).toBe(false)

  focus(false)
  expect(document.documentElement.hasAttribute("data-asleep")).toBe(true)
  expect(vi.getTimerCount()).toBe(0)
  act(() => { vi.advanceTimersByTime(60_000) })
  expect(vi.getTimerCount()).toBe(0)

  focus(true)
  expect(document.documentElement.hasAttribute("data-asleep")).toBe(false)
  expect(vi.getTimerCount()).toBeGreaterThan(0)
})

it("runs no blink, glance or press loop under Reduce Motion", () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "clearTimeout", "clearInterval"] })
  focus(true)
  mount(<MotionConfig reducedMotion="always"><RemyCharacter state="acting" /><RemyCharacter state="idle" /><RemyMark /></MotionConfig>)
  act(() => { vi.advanceTimersByTime(60_000) })
  expect(vi.getTimerCount()).toBe(0)
})

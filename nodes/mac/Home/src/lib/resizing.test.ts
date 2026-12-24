// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { stillWhileResizing } from "./resizing"

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })

const list = (sizes: Partial<Record<"scrollHeight" | "clientHeight" | "offsetWidth" | "clientWidth", number>>) => {
  const el = document.createElement("div")
  for (const [name, value] of Object.entries({ scrollHeight: 1800, clientHeight: 600, offsetWidth: 700, clientWidth: 700, ...sizes })) Object.defineProperty(el, name, { value })
  return el
}
const resize = () => window.dispatchEvent(new Event("resize"))

it("keeps a list from scrolling while the window's size changes, and lets it scroll again after", () => {
  const el = list({}), off = stillWhileResizing(el)!
  resize()
  expect(el.style.overflowY).toBe("hidden")
  vi.advanceTimersByTime(150)
  resize()
  vi.advanceTimersByTime(150)
  expect(el.style.overflowY).toBe("hidden")
  vi.advanceTimersByTime(50)
  expect(el.style.overflowY).toBe("")
  resize()
  off()
  expect(el.style.overflowY).toBe("")
  resize()
  expect(el.style.overflowY).toBe("")
})

it("leaves a list alone that all shows, or whose scroll bar takes up room", () => {
  for (const el of [list({ scrollHeight: 600 }), list({ clientWidth: 685 })]) {
    stillWhileResizing(el)
    resize()
    expect(el.style.overflowY).toBe("")
  }
})

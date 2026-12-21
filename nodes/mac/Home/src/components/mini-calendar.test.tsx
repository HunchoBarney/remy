// @vitest-environment happy-dom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, expect, it, vi } from "vitest"
import { MiniCalendar } from "@/components/mini-calendar"
import { TooltipProvider } from "@/components/ui/tooltip"
import { guardClickThrough } from "@/lib/click-through"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const cleanup: (() => void)[] = []
afterEach(() => {
  cleanup.splice(0).forEach((fn) => fn())
  vi.useRealTimers()
})

it("keeps its month buttons in place, so fast clicks on next month each count", () => {
  vi.useFakeTimers({ toFake: ["Date"] })
  vi.setSystemTime(new Date(2026, 11, 21, 9))
  cleanup.push(guardClickThrough(document))
  const el = document.createElement("div")
  document.body.append(el)
  const root = createRoot(el)
  act(() => root.render(<TooltipProvider><MiniCalendar currentDate={new Date(2026, 11, 21)} /></TooltipProvider>))
  cleanup.push(() => { act(() => root.unmount()); el.remove() })
  const next = el.querySelector<HTMLButtonElement>('[aria-label="Go to next month"]')!
  for (const detail of [1, 2, 3]) act(() => {
    for (const type of ["mousedown", "mouseup", "click"]) next.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, detail, button: 0 }))
  })
  expect(next.isConnected).toBe(true)
  expect(el.textContent).toContain("March 2027")
})

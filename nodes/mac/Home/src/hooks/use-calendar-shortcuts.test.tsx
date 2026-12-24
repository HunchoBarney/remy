// @vitest-environment happy-dom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { expect, it, vi } from "vitest"
import { useCalendarShortcuts } from "./use-calendar-shortcuts"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const switchView = vi.hoisted(() => vi.fn())
vi.mock("@/components/calendar-provider", async (load) => ({
  ...await load<typeof import("@/components/calendar-provider")>(),
  useCalendar: () => ({ switchView, selectedEventIds: [] }),
  useCalendarEventActions: () => null,
}))

function Keys() {
  useCalendarShortcuts({ viewOnly: true })
  return <main data-page tabIndex={-1}><button>New event</button><input /><div data-remy-calendar tabIndex={0} /></main>
}

it("takes the view keys on the page and in the calendar, and leaves them to the page's own controls", () => {
  const el = document.body.appendChild(document.createElement("div"))
  const root = createRoot(el)
  act(() => root.render(<Keys />))
  const press = (on: string) => {
    switchView.mockClear()
    const at = on === "body" ? document.body : el.querySelector(on)!
    at.dispatchEvent(new KeyboardEvent("keydown", { key: "d", bubbles: true, cancelable: true }))
    return switchView.mock.calls.flat()
  }
  expect(["body", "main", "[data-remy-calendar]", "button", "input"].map(press)).toEqual([["day"], ["day"], ["day"], [], []])
  act(() => root.unmount())
  el.remove()
})

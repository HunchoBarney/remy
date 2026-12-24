// @vitest-environment happy-dom
import { act, createElement } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, expect, it, vi } from "vitest"
import { clearLeft, useNoticePlace, type Box } from "./notice-place"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
afterEach(() => { document.body.innerHTML = ""; vi.useRealTimers(); vi.restoreAllMocks() })

// Create on his window: the page beside its sidebar, and three notices.
const page: Box = { left: 330, top: 0, right: 1263, bottom: 686 }, size = { width: 356, height: 188 }
const place = (...keep: Box[]) => clearLeft(size, page, 1263 / 2, keep)

it("leaves notices in the middle when they cover nothing there", () => {
  expect(place()).toBe(1263 / 2 - 178)
  expect(place({ left: 340, top: 100, right: 1200, bottom: 460 })).toBe(1263 / 2 - 178)
})

it("puts them beside a request they would cover", () => {
  expect(place({ left: 348, top: 507, right: 762, bottom: 598 })).toBe(774)
  expect(place({ left: 900, top: 60, right: 1240, bottom: 670 })).toBe(1263 / 2 - 178)
  expect(place({ left: 780, top: 60, right: 1240, bottom: 670 })).toBe(412)
})

it("finds no place where a request leaves too little room, or only the sidebar would do", () => {
  expect(place({ left: 348, top: 507, right: 1000, bottom: 598 })).toBeUndefined()
  expect(place({ left: 600, top: 507, right: 1000, bottom: 598 })).toBeUndefined()
})

it("ends the page above the whole pile while the pointer holds it open", () => {
  vi.useFakeTimers()
  let hovered = false
  const matches = HTMLElement.prototype.matches
  vi.spyOn(HTMLElement.prototype, "matches").mockImplementation(function (this: HTMLElement, selector) { return selector === ":hover" ? hovered : matches.call(this, selector) })
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(54)
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(356)
  // One request as wide as the page leaves no room beside it.
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) { return this.hasAttribute("data-clear") ? new DOMRect(0, innerHeight - 200, innerWidth, 190) : new DOMRect(0, 0, innerWidth, innerHeight) })
  document.body.innerHTML = '<div data-shell="next"><main data-page><article data-clear></article></main></div><div id="notices"></div>'
  let folded: boolean | undefined
  const ref = { current: document.getElementById("notices") }
  const Notices = () => {
    folded = useNoticePlace(ref)
    return null
  }
  const root = createRoot(document.body.appendChild(document.createElement("div")))
  act(() => root.render(createElement(Notices)))
  const room = () => parseFloat(document.documentElement.style.getPropertyValue("--notice-room"))
  const look = () => act(() => { dispatchEvent(new Event("resize")) })
  document.getElementById("notices")!.innerHTML = "<ol>" + "<li data-sonner-toast></li>".repeat(3) + "</ol>"
  look()
  expect(folded).toBe(true)
  expect(room()).toBe(24 + 54 + 28 + 12)
  hovered = true
  look()
  expect(folded).toBe(true)
  expect(room()).toBe(24 + 3 * 54 + 2 * 14 + 12)
  // Sonner keeps those past the third in the page but hides them, so they take no room.
  document.querySelector("#notices ol")!.insertAdjacentHTML("beforeend", '<li data-sonner-toast data-visible="false"></li>'.repeat(6))
  look()
  expect(room()).toBe(24 + 3 * 54 + 2 * 14 + 12)
  hovered = false
  look()
  expect(room()).toBe(24 + 54 + 28 + 12)
  document.getElementById("notices")!.innerHTML = ""
  look()
  expect(room()).toBeNaN()
  act(() => root.unmount())
})

import { expect, it } from "vitest"
import { clearLeft, type Box } from "./notice-place"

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

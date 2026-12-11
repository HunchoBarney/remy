import { describe, expect, it } from "vitest"
import type { CalEvent } from "@/bridge/types"
import { dayColumns } from "./day-columns"

const at = (h: number, m = 0) => h * 3_600_000 + m * 60_000
const ev = (id: string, start: number, end: number): CalEvent => ({ id, calendar: "cal", title: id, start, end })

describe("dayColumns (KAR-502, Columns)", () => {
  it("keeps three overlapping meetings as three columns", () => {
    const blocks = dayColumns([ev("crit", at(15), at(16)), ev("hiring", at(15, 15), at(16)), ev("lena", at(15, 30), at(16, 15))])
    expect(blocks.map((b) => b.kind === "event" && [b.e.id, b.column, b.columns])).toEqual([["crit", 0, 3], ["hiring", 1, 3], ["lena", 2, 3]])
  })

  it("shows two of five meetings at once and folds the other three into +3", () => {
    const five = ["a", "b", "c", "d", "e"].map((id) => ev(id, at(10), at(11, 30)))
    const blocks = dayColumns(five)
    expect(blocks.filter((b) => b.kind === "event").map((b) => b.kind === "event" && [b.e.id, b.column, b.columns])).toEqual([["a", 0, 3], ["b", 1, 3]])
    const more = blocks.find((b) => b.kind === "more")
    expect(more).toMatchObject({ column: 2, columns: 3, start: at(10), end: at(11, 30) })
    expect(more?.kind === "more" && more.events.map((e) => e.id)).toEqual(["c", "d", "e"])
  })

  it("folds only the meetings that crowd each moment, not the whole span of a long block", () => {
    const day = [ev("conf", at(9), at(17)), ...["a", "b", "c"].map((id) => ev(id, at(9), at(10))), ev("x", at(15), at(16)), ev("y", at(15), at(16))]
    const blocks = dayColumns(day)
    const more = blocks.filter((b) => b.kind === "more")
    expect(more).toHaveLength(1)
    expect(more[0]).toMatchObject({ start: at(9), end: at(10) })
    expect(more[0].kind === "more" && more[0].events.map((e) => e.id)).toEqual(["b", "c"])
    expect(blocks.filter((b) => b.kind === "event").map((b) => b.kind === "event" && [b.e.id, b.column])).toEqual([["conf", 0], ["a", 1], ["x", 1], ["y", 2]])
  })

  it("leaves meetings that don't overlap full width", () => {
    expect(dayColumns([ev("a", at(9), at(10)), ev("b", at(10), at(11))]).map((b) => b.kind === "event" && b.columns)).toEqual([1, 1])
  })
})

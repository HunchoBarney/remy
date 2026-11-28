import { describe, expect, it } from "vitest"
import type { PlanUsage } from "@/bridge/types"
import { daysLeft, planName, planPercent, renewsOn, resetsAt } from "./plans"

const usage = (percent: number, live?: { seconds: number; limit: number }, cents = percent * 60): PlanUsage => ({
  plan: "pro", month: "2026-11", budget: { cents, limit: 6000 }, today: { cents: 0, guard: 400 }, speed: { cents: 0, allowance: 100 }, tasks: 3, percent, live,
})

describe("planPercent", () => {
  it("shows whichever limit is closer", () => {
    expect(planPercent(usage(45, { seconds: 0.31 * 42_000, limit: 42_000 }))).toBe(45)
    expect(planPercent(usage(20, { seconds: 0.62 * 42_000, limit: 42_000 }))).toBe(62)
    expect(planPercent(usage(45))).toBe(45)
  })

  it("never reads 100 until a limit is actually reached", () => {
    expect(planPercent(usage(99.7))).toBe(99)
    expect(planPercent(usage(100))).toBe(100)
    expect(planPercent(usage(12, { seconds: 42_000, limit: 42_000 }))).toBe(100)
    expect(planPercent(usage(130, undefined, 7800))).toBe(100)
  })

  it("ignores a Live limit of zero", () => {
    expect(planPercent(usage(10, { seconds: 50, limit: 0 }))).toBe(10)
  })
})

describe("plan names", () => {
  it("names every plan Remy, and counts a trial's days", () => {
    expect(["trial", "standard", "pro", "max"].map(planName)).toEqual(["Remy trial", "Remy", "Remy Pro", "Remy Max"])
    expect(daysLeft(10 * 86_400_000, 9.5 * 86_400_000)).toBe("1 day left")
    expect(daysLeft(10 * 86_400_000, 4.2 * 86_400_000)).toBe("6 days left")
  })
})

describe("resetsAt", () => {
  it("renews at the next UTC month, across the year", () => {
    expect(renewsOn(resetsAt("2026-11"))).toBe("Dec 1")
    expect(renewsOn(resetsAt("2026-12"))).toBe("Jan 1")
  })
})

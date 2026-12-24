// @vitest-environment happy-dom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, describe, expect, it, vi } from "vitest"
import { RemyClient } from "@/bridge/client"
import type { CalEvent, Inbound } from "@/bridge/types"
import { RemyProvider } from "@/state"
import { DayTimeline, timelineHours } from "./home"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const day = new Date(); day.setHours(0, 0, 0, 0)
const at = (h: number, m = 0) => day.getTime() + h * 3_600_000 + m * 60_000
const unmounts: (() => void)[] = []
afterEach(() => unmounts.splice(0).forEach((u) => u()))

function mountDay(events: CalEvent[], from = day.getTime()) {
  let push: (m: Inbound) => void = () => {}
  const client = new RemyClient({ send: () => {}, subscribe: (l) => { push = l; return () => {} } })
  client.start()
  const el = document.createElement("div")
  document.body.append(el)
  const root = createRoot(el)
  act(() => root.render(<RemyProvider client={client}><DayTimeline /></RemyProvider>))
  act(() => push({ type: "calendar", from, to: from + 3 * 86_400_000, calendars: [{ id: "cal", name: "Work", source: "remy", color: "#507EEC", writable: true, shown: true }], events }))
  unmounts.push(() => { act(() => root.unmount()); el.remove() })
  return el
}

describe("Home's day timeline (KAR-502)", () => {
  it("keeps 7 AM to 11 PM on a normal day", () => {
    expect(timelineHours([{ start: at(9), end: at(10) }], day.getTime())).toEqual({ first: 7, last: 23 })
  })

  it("widens to show a 5 AM flight and a call that runs to 11:55 PM", () => {
    expect(timelineHours([{ start: at(5, 10), end: at(6, 40) }, { start: at(23, 15), end: at(23, 55) }], day.getTime())).toEqual({ first: 5, last: 24 })
    const el = mountDay([
      { id: "flight", calendar: "cal", title: "Flight to JFK", start: at(5, 10), end: at(6, 40) },
      { id: "late", calendar: "cal", title: "Sydney call", start: at(23, 15), end: at(23, 55) },
    ])
    const hours = [...el.querySelectorAll("span")].map((s) => s.textContent)
    expect(hours).toContain("6 AM")
    expect(hours).toContain("11 PM")
    const flight = el.querySelector<HTMLElement>('[aria-label^="Flight to JFK"]')!
    expect(parseFloat(flight.style.top)).toBeGreaterThan(0)
  })

  it("tells a meeting he said no to from one he is going to", () => {
    const el = mountDay([
      { id: "no", calendar: "cal", title: "Vendor pitch", start: at(9), end: at(10), answer: { status: "no" } },
      { id: "yes", calendar: "cal", title: "Kickoff", start: at(11), end: at(12), answer: { status: "yes" } },
    ])
    const struck = [...el.querySelectorAll(".line-through")].map((s) => s.textContent)
    expect(struck).toEqual(["Vendor pitch"])
    expect(el.querySelector('[aria-label^="Vendor pitch"]')!.getAttribute("aria-label")).toMatch(/, declined$/)
    expect(el.querySelector('[aria-label^="Kickoff"]')!.getAttribute("aria-label")).not.toMatch(/declined/)
  })

  it("keeps the line at now inside the hours it draws, at every hour, also on the days the clocks change", () => {
    const zone = process.env.TZ
    process.env.TZ = "America/Los_Angeles"
    vi.useFakeTimers({ toFake: ["Date"] })
    try {
      for (const [month, date, length] of [[11, 23, 24], [2, 8, 23], [10, 1, 25]]) {
        const from = new Date(2026, month, date).getTime()
        for (let minutes = 0; minutes < length * 60; minutes += 53) {
          vi.setSystemTime(from + minutes * 60_000)
          const now = mountDay([]).querySelector(".bg-coral")!.parentElement!, hours = now.parentElement!
          const top = parseFloat(now.style.top), when = new Date().toString()
          expect(top, when).toBeGreaterThanOrEqual(0)
          expect(top + 8, when).toBeLessThanOrEqual(parseFloat(hours.style.height))
          unmounts.splice(0).forEach((u) => u())
        }
      }
      expect(timelineHours([], new Date(2026, 11, 23).getTime(), new Date(2026, 11, 23, 3, 10).getTime())).toEqual({ first: 3, last: 23 })
      expect(timelineHours([], new Date(2026, 10, 1).getTime(), new Date(2026, 10, 1, 23, 30).getTime())).toEqual({ first: 7, last: 25 })
    } finally {
      vi.useRealTimers()
      if (zone === undefined) delete process.env.TZ
      else process.env.TZ = zone
    }
  })

  it("cuts an event that crosses midnight square there, also on the days the clocks change", () => {
    const zone = process.env.TZ
    process.env.TZ = "America/Los_Angeles"
    vi.useFakeTimers({ toFake: ["Date"] })
    try {
      for (const [month, date] of [[11, 23], [2, 8], [10, 1]]) {
        const time = (days: number, h: number, m = 0) => new Date(2026, month, date + days, h, m).getTime()
        const night = { id: "night", calendar: "cal", title: "Night release", start: time(0, 22), end: time(1, 6) }
        const block = (now: number, event: CalEvent) => {
          vi.setSystemTime(now)
          const el = mountDay([event], time(0, 0)).querySelector<HTMLElement>(`[aria-label^="${event.title}"]`)!
          const { top, height } = el.style, whole = parseFloat(el.parentElement!.style.height)
          return { top: parseFloat(top), bottom: parseFloat(top) + parseFloat(height), whole, corners: [el.style.borderTopLeftRadius, el.style.borderBottomLeftRadius] }
        }
        const eve = block(time(0, 21), night)
        expect(eve.bottom).toBe(eve.whole)
        expect(eve.whole - eve.top).toBe(88)
        expect(eve.corners).toEqual(["6px", "0px"])
        const morning = block(time(1, 5), night)
        expect(morning.top).toBe(0)
        expect(morning.bottom).toBe((night.end - time(1, 0)) / 3_600_000 * 44 - 2)
        expect(morning.corners).toEqual(["0px", "6px"])
        const through = block(time(1, 5), { ...night, end: time(2, 6) })
        expect([through.top, through.bottom, ...through.corners]).toEqual([0, through.whole, "0px", "0px"])
        const last = block(time(0, 21), { ...night, title: "Backup", start: time(0, 23, 50), end: time(1, 0) })
        expect(last.bottom).toBe(last.whole)
        expect(last.corners).toEqual(["6px", "6px"])
      }
    } finally {
      vi.useRealTimers()
      if (zone === undefined) delete process.env.TZ
      else process.env.TZ = zone
    }
  })

  it("puts short events at the end of the hours side by side when one would cover the other", () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    try {
      vi.setSystemTime(at(12))
      for (const hour of [22, 23]) {
        const el = mountDay([
          { id: "one", calendar: "cal", title: "Standup", start: at(hour, 30), end: at(hour, 45) },
          { id: "two", calendar: "cal", title: "Handover", start: at(hour, 45), end: at(hour + 1) },
        ])
        const [one, two] = ["Standup", "Handover"].map((title) => el.querySelector<HTMLElement>(`[aria-label^="${title}"]`)!.style)
        expect(one.left).not.toBe(two.left)
        expect(parseFloat(two.top) + parseFloat(two.height)).toBeLessThanOrEqual((hour - 6) * 44)
      }
    } finally { vi.useRealTimers() }
  })

  it("says both times of an event that crosses midnight, on either side of it", () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    try {
      const time = (date: number, h: number) => new Date(2026, 11, date, h).getTime()
      const night = { id: "night", calendar: "cal", title: "Night release", start: time(23, 22), end: time(24, 6) }
      vi.setSystemTime(time(23, 21))
      expect(mountDay([night], time(23, 0)).querySelector('[aria-label="Night release, 10:00 PM – Tomorrow 6:00 AM"]')!.textContent).toBe("Night release10:00 PM – Tomorrow 6:00 AM")
      vi.setSystemTime(time(24, 5))
      expect(mountDay([night], time(24, 0)).querySelector('[aria-label="Night release, Yesterday 10:00 PM – 6:00 AM"]')!.textContent).toBe("Night releaseYesterday 10:00 PM – 6:00 AM")
    } finally { vi.useRealTimers() }
  })

  it("keeps a stack of all-day events to one line each in a bounded, scrolling strip", () => {
    const long = "Re: Fwd: INV-2026-000184736-northwind-industries-holdings-quarterly-reconciliation-final-v12-SIGNED.pdf"
    const el = mountDay(Array.from({ length: 6 }, (_, i) => ({ id: `all-${i}`, calendar: "cal", title: i ? `Out of office ${i}` : long, start: at(0), end: at(24), all_day: true })))
    const strip = el.querySelector<HTMLElement>('[aria-label="All day"]')!
    expect(strip.className).toMatch(/max-h-/)
    expect(strip.className).toContain("overflow-y-auto")
    const title = [...strip.querySelectorAll<HTMLElement>("span")].find((s) => s.textContent === long)!
    expect(title.className).toContain("truncate")
    expect(title.title).toBe(long)
  })
})

describe("Columns for overlapping meetings (KAR-502)", () => {
  const long = "Re: Fwd: INV-2026-000184736-northwind-industries-holdings-quarterly-reconciliation-final-v12-SIGNED.pdf"
  const crowd = () => [
    { id: "allday", calendar: "cal", title: "Out of office: Jo", start: at(0), end: at(24), all_day: true },
    ...["a", "b", "c", "d", "e"].map((id, i) => ({ id, calendar: "cal", title: i === 0 ? long : `Meeting ${id}`, start: at(10), end: at(11, 30) })),
  ]

  it("draws five at once as two columns and a +3 beside the all-day strip, with long titles cut to one line", () => {
    const el = mountDay(crowd())
    expect(el.querySelector('[aria-label="All day"]')!.textContent).toContain("Out of office: Jo")
    expect(el.querySelectorAll('[aria-label$=" at 10:00 AM"]')).toHaveLength(2)
    const more = el.querySelector<HTMLButtonElement>('[aria-label="3 more meetings"]')!
    expect(more.textContent).toBe("+3")
    const title = [...el.querySelectorAll<HTMLElement>("span")].find((s) => s.textContent === long)!
    expect(title.className).toContain("truncate")
    expect(title.title).toBe(long)
  })

  it("says the day a folded meeting began when it wasn't today", () => {
    const el = mountDay(["a", "b", "c", "d"].map((id) => ({ id, calendar: "cal", title: `Shift ${id}`, start: new Date(day).setDate(day.getDate() - 1) + 22 * 3_600_000, end: at(6) })))
    act(() => el.querySelector<HTMLButtonElement>('[aria-label="2 more meetings"]')!.click())
    expect([...document.querySelectorAll('[aria-label="More meetings"] [role=button]')].map((r) => r.getAttribute("aria-label"))).toEqual(["Shift c at Yesterday 10:00 PM", "Shift d at Yesterday 10:00 PM"])
  })

  it("lists the folded meetings from +3, and keeps that list still under Reduce Motion", () => {
    const el = mountDay(crowd())
    act(() => el.querySelector<HTMLButtonElement>('[aria-label="3 more meetings"]')!.click())
    const list = document.querySelector<HTMLElement>('[aria-label="More meetings"]')!
    expect([...list.querySelectorAll("[role=button]")].map((r) => r.getAttribute("aria-label"))).toEqual(["Meeting c at 10:00 AM", "Meeting d at 10:00 AM", "Meeting e at 10:00 AM"])
    expect(list.className).toContain("motion-reduce:animate-none")
    expect(list.className).toContain("max-h-(--radix-popover-content-available-height)")
    expect(list.className).toContain("overflow-y-auto")
  })
})

// @vitest-environment happy-dom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { MotionConfig } from "motion/react"
import { afterEach, expect, it, vi } from "vitest"
import { RemyClient } from "@/bridge/client"
import type { Inbound, Outbound } from "@/bridge/types"
import { openDetail } from "@/lib/detail"
import { RemyProvider } from "@/state"
import { DetailHost } from "./details"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
delete (Element.prototype as Partial<Element>).animate

const local = (day: number, hour: number) => new Date(2026, 2, day, hour).getTime()
const option = (label: string) => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(item => item.textContent === label)
const evening = () => option("Snooze until 6 PM")
const tomorrow = () => option("Snooze until tomorrow")!

let dispose: () => void
afterEach(() => {
  dispose()
  vi.useRealTimers()
})

function openMenu(now: number) {
  vi.useFakeTimers({ now, toFake: ["Date", "setTimeout", "clearTimeout"] })
  const sent: Outbound[] = []
  let push!: (message: Inbound) => void
  const client = new RemyClient({ send: message => sent.push(message), subscribe: listen => { push = listen; return () => {} } })
  client.start()
  push({ type: "feed", items: [{ id: "slack:1", app: "slack", kind: "mention", title: "Check the schedule", at: now, draft: "Looks good." }] })
  const el = document.createElement("div")
  document.body.append(el)
  const root = createRoot(el)
  dispose = () => {
    act(() => root.unmount())
    openDetail(null)
    el.remove()
    client.dispose()
  }
  act(() => root.render(<MotionConfig reducedMotion="always"><RemyProvider client={client}><DetailHost container={document.body} go={() => {}} /></RemyProvider></MotionConfig>))
  act(() => openDetail({ kind: "feed", id: "slack:1" }))
  act(() => { document.querySelector('button[aria-label="More"]')!.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0 })) })
  expect(tomorrow()).toBeDefined()
  return () => sent.filter(message => message.type === "feed.act")
}
const commit = () => act(() => { vi.advanceTimersByTime(6000) })

it("does not offer 6 PM at 8 PM and snoozes until 9 AM local time across daylight saving", () => {
  const writes = openMenu(local(7, 20))
  expect(evening()).toBeUndefined()
  act(() => tomorrow().click())
  expect(writes()).toEqual([])
  commit()
  expect(writes()).toMatchObject([{ action: "snooze", until: local(8, 9) }])
})

it("retires 6 PM at the boundary while the menu stays open", () => {
  openMenu(local(7, 18) - 1000)
  expect(evening()).toBeDefined()
  act(() => { vi.advanceTimersByTime(1000) })
  expect(evening()).toBeUndefined()
  expect(tomorrow()).toBeDefined()
})

it("offers 6 PM again after midnight and sends today's 6 PM", () => {
  const writes = openMenu(local(8, 0) - 1000)
  expect(evening()).toBeUndefined()
  act(() => { vi.advanceTimersByTime(1000) })
  act(() => evening()!.click())
  commit()
  expect(writes()).toMatchObject([{ action: "snooze", until: local(8, 18) }])
})

it("does not send a stale 6 PM selection if the clock jumps before timers run", () => {
  const writes = openMenu(local(7, 17))
  vi.setSystemTime(local(7, 18))
  act(() => evening()!.click())
  commit()
  expect(writes()).toEqual([])
  expect(evening()).toBeUndefined()
  expect(tomorrow()).toBeDefined()
})

it("refreshes the open menu on wake and keeps tomorrow available by keyboard", () => {
  const writes = openMenu(local(7, 17))
  vi.setSystemTime(local(7, 20))
  act(() => { window.dispatchEvent(new Event("focus")) })
  expect(evening()).toBeUndefined()
  act(() => { tomorrow().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })) })
  commit()
  expect(writes()).toMatchObject([{ action: "snooze", until: local(8, 9) }])
})

it("calculates tomorrow from the day of the click even after sleeping overnight", () => {
  const writes = openMenu(local(7, 20))
  vi.setSystemTime(local(8, 10))
  act(() => tomorrow().click())
  commit()
  expect(writes()).toMatchObject([{ action: "snooze", until: local(9, 9) }])
})

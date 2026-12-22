// @vitest-environment happy-dom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { MotionConfig } from "motion/react"
import { afterEach, expect, it } from "vitest"
import { RemyClient } from "@/bridge/client"
import type { CalEvent, Inbound, Outbound } from "@/bridge/types"
import { clock } from "@/lib/clock"
import { openDetail } from "@/lib/detail"
import { RemyProvider } from "@/state"
import { DetailHost } from "./details"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
// happy-dom cancels Web Animations by rejecting their promise, which Motion leaves unhandled; let Motion animate in JS instead.
delete (Element.prototype as Partial<Element>).animate

const HOUR = 3_600_000
const tower: CalEvent = { id: "mac:tower", calendar: "mac:home", title: "Sunset with Ada", start: clock() + HOUR, end: clock() + 2 * HOUR, place: "Coit Tower", pin: { lat: 37.802374, lon: -122.405818 } }

let clean = () => {}
afterEach(() => { act(() => openDetail(null)); clean(); clean = () => {} })

function show(event: CalEvent, uber = true) {
  let push: (m: Inbound) => void = () => {}
  const sent: Outbound[] = []
  const client = new RemyClient({ send: (m) => sent.push(m), subscribe: (l) => { push = l; return () => {} } })
  client.start()
  const el = document.body.appendChild(document.createElement("div"))
  const root = createRoot(el)
  clean = () => { act(() => root.unmount()); el.remove(); client.dispose() }
  act(() => root.render(<MotionConfig reducedMotion="always"><RemyProvider client={client}><DetailHost container={document.body} go={() => {}} uber={uber} /></RemyProvider></MotionConfig>))
  act(() => push({ type: "connection", state: "online" }))
  const read = sent.filter((m) => m.type === "calendar.get").at(-1)
  const range = read?.type === "calendar.get" ? read : { id: undefined, from: clock() - HOUR, to: clock() + 24 * HOUR }
  act(() => push({ type: "calendar", id: range.id, from: range.from, to: range.to, calendars: [{ id: "mac:home", name: "Home", source: "mac", color: "#507EEC", writable: true, shown: true }], events: [event] }))
  act(() => openDetail({ kind: "event", id: event.id }))
  const card = () => document.querySelector<HTMLElement>("[role=dialog]")!
  const button = (name: string) => [...card().querySelectorAll("button")].find((b) => (b.getAttribute("aria-label") ?? b.textContent!.trim()) === name)
  const press = (name: string) => act(() => button(name)!.click())
  const map = () => card().querySelector<HTMLElement>("[aria-label='Drop-off map']")
  const opened = () => sent.flatMap((m) => m.type === "open" ? [m.target] : [])
  const dropOff = () => { const url = new URL(opened().at(-1)!); return { at: url.origin + url.pathname, keys: [...url.searchParams.keys()], drop: JSON.parse(url.searchParams.get("drop[0]")!) } }
  return { card, button, press, map, opened, dropOff }
}

it("opens Uber at the event's place only once he presses Open Uber", () => {
  const { card, press, map, opened, dropOff } = show(tower)
  press("Uber")
  expect(card().textContent).toContain("Coit Tower")
  expect(map()).toBeNull()
  expect(card().querySelector("img")).toBeNull()
  expect(opened()).toEqual([])
  press("Open Uber")
  expect(opened()).toEqual(["https://m.uber.com/looking?drop%5B0%5D=%7B%22latitude%22%3A37.802374%2C%22longitude%22%3A-122.405818%7D"])
  expect(dropOff()).toEqual({ at: "https://m.uber.com/looking", keys: ["drop[0]"], drop: { latitude: 37.802374, longitude: -122.405818 } })
})

it("sends the point he moved the pin to, without the old place's name, and Reset puts it back", () => {
  const { card, press, map, opened, dropOff } = show(tower)
  press("Uber")
  press("Move")
  const key = (key: string) => act(() => { map()!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true })) })
  key("ArrowRight")
  key("ArrowUp")
  expect(card().textContent).toContain("Dropped pin")
  expect(card().textContent).not.toContain("Coit Tower")
  press("Reset")
  expect(card().textContent).toContain("Coit Tower")
  key("ArrowRight")
  key("ArrowUp")
  expect(opened()).toEqual([])
  press("Open Uber")
  const { drop } = dropOff()
  expect(Object.keys(drop)).toEqual(["latitude", "longitude"])
  expect(drop.latitude).toBeCloseTo(37.80251, 5)
  expect(drop.longitude).toBeCloseTo(-122.405646, 5)
})

it("goes back to the event without opening anything", () => {
  const { card, press, opened } = show(tower)
  press("Uber")
  press("Back")
  expect(card().textContent).toContain("Sunset with Ada")
  expect(opened()).toEqual([])
})

it.each<[string, Partial<CalEvent>, boolean?]>([
  ["in today's app", {}, false],
  ["without the calendar's own point", { pin: undefined }],
  ["for a video call", { link: "https://zoom.us/j/1" }],
  ["once the event is over", { start: clock() - 2 * HOUR, end: clock() - HOUR }],
])("isn't offered %s", (_, change, uber) => {
  const { card, button } = show({ ...tower, ...change }, uber)
  expect(card().textContent).toContain("Sunset with Ada")
  expect(button("Uber")).toBeUndefined()
})

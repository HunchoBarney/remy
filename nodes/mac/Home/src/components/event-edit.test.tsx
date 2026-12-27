// @vitest-environment happy-dom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, expect, it, vi } from "vitest"
import { toast } from "sonner"
import { RemyClient } from "@/bridge/client"
import type { CalEvent, Inbound, Outbound } from "@/bridge/types"
import type { EventAsk } from "../../../../../brain/src/event-contract"
import { Dialog } from "@/components/ui/dialog"
import { type EventDetails, wordsPlace } from "@/lib/event-edit"
import { RemyProvider } from "@/state"
import { EventDeleter, EventEditor } from "./event-edit"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
delete (Element.prototype as Partial<Element>).animate
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }) }))

const at = (day: number, hour: number) => new Date(2027, 0, day, hour).getTime()
const event: CalEvent = { id: "googlecalendar:k:p:abc", calendar: "googlecalendar:k:primary", title: "Review", start: at(5, 9), end: at(5, 10) }
const details: EventDetails = { title: "Review", start: at(5, 9), end: at(5, 10), can: "change", guests: [{ name: "Me", email: "me@example.com", you: true, organizer: true, status: "yes" }, { name: "Ana Ruiz", email: "ana@example.com", status: "yes" }] }
const weekly: EventDetails = { ...details, rule: ["RRULE:FREQ=WEEKLY"], repeat: { every: "week" }, says: "every week on Tue", scopes: { change: ["one", "following", "all"], delete: ["one", "following", "all"] } }
const cleanup: (() => void)[] = []
afterEach(() => { cleanup.splice(0).forEach((fn) => fn()); localStorage.clear(); vi.clearAllMocks() })

const bo = { name: "Bo Lind", email: "bo@example.com" }

async function open(given: EventDetails | undefined = details, deleting = false) {
  const sent: Outbound[] = []
  let receive: (m: Inbound) => void
  const client = new RemyClient({ send: (m) => sent.push(m), subscribe: (fn) => { receive = fn; return () => {} } })
  client.start()
  const push = (message: Inbound) => act(async () => receive(message))
  await push({ type: "connection", state: "online" })
  const root = createRoot(document.body.appendChild(document.createElement("div")))
  const close = vi.fn()
  const Window = deleting ? EventDeleter : EventEditor
  const show = (on: boolean) => act(() => root.render(<RemyProvider client={client}><Dialog open={on}>{on && <Window event={event} close={close} />}</Dialog></RemyProvider>))
  show(true)
  cleanup.push(() => { act(() => root.unmount()); client.dispose(); document.body.innerHTML = "" })
  const last = (type: EventAsk["type"]) => sent.filter((m) => m.type === type).at(-1) as Extract<EventAsk, { press: string }>
  const count = (type: Outbound["type"]) => sent.filter((m) => m.type === type).length
  const opened = (now: EventDetails) => push({ type: "event.opened", id: last("event.open").id, event: event.id, details: now })
  if (given) await opened(given)
  const field = <T extends HTMLElement = HTMLInputElement>(label: string) => document.querySelector<T>(`[aria-label="${label}"]`) ?? [...document.querySelectorAll("label")].filter((one) => one.textContent === label).map((one) => document.getElementById(one.htmlFor) as unknown as T)[0]
  const type = (label: string, value: string) => act(async () => {
    const el = field<HTMLInputElement | HTMLSelectElement>(label)
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")!.set!.call(el, value)
    el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }))
  })
  const button = (text: string) => [...document.querySelectorAll("button")].find((one) => one.textContent === text || one.getAttribute("aria-label") === text)!
  const press = (text: string) => act(async () => button(text).click())
  return { client, sent, push, close, show, last, count, opened, field, type, button, press, text: () => document.body.textContent! }
}

it("adds and removes guests with one Save that names who Google emails", async () => {
  const { type, press, last, text, push, close, button, client } = await open()
  expect(button("Save").disabled).toBe(true)
  await type("Add guests", "bo@example.com,")
  await press("Remove Ana Ruiz")
  expect(text()).toContain("Google Calendar emails bo@example.com and Ana Ruiz.")
  await press("Save")
  expect(last("event.save")).toMatchObject({ event: event.id, calendar: event.calendar, scope: "one", tell: true, was: { title: "Review", guests: ["me@example.com", "ana@example.com"] }, change: { add: [{ email: "bo@example.com" }], remove: ["ana@example.com"] } })
  expect(button("Saving…").disabled).toBe(true)
  await push({ type: "event.saved", id: last("event.save").id, event: event.id, said: "Changed “Review”" })
  expect(close).toHaveBeenCalledOnce()
  expect(toast.success).toHaveBeenCalledWith("Changed “Review”")
  expect(client.words.get(wordsPlace(event.id))).toBeUndefined()
})

it("takes in an address still being typed, and won't save with half of one", async () => {
  const { type, press, last, count } = await open()
  await type("Add guests", "bo@")
  await press("Save")
  expect(count("event.save")).toBe(0)
  await type("Add guests", "bo@example.com")
  await press("Save")
  expect(last("event.save").change).toEqual({ add: [{ email: "bo@example.com" }] })
})

it("leaves a move still waiting to be saved alone when he saves only a new title", async () => {
  const { type, press, last, push, client, sent } = await open()
  const updates = () => sent.filter((m) => m.type === "calendar.update")
  for (const hour of [11, 13]) act(() => client.edits.save({ ...event, start: at(5, hour), end: at(5, hour + 1) }))
  await type("Title", "Budget")
  await press("Save")
  await push({ type: "event.saved", id: last("event.save").id, event: event.id, said: "Changed “Review”" })
  await push({ type: "ok", id: updates()[0].id } as Inbound)
  expect(updates().map(({ event }) => [event.title, event.start])).toEqual([["Review", at(5, 11)], ["Budget", at(5, 13)]])
})

it("makes an event repeat, without emailing anyone when he turns that off", async () => {
  const { type, press, last } = await open()
  await type("Repeat", "2")
  await type("Ends", "count")
  await press("Email the guests")
  await press("Save")
  expect(last("event.save")).toMatchObject({ tell: false, change: { repeat: { every: "week", count: 10 } } })
})

it("says which dates a change is for, and sends the one he picked", async () => {
  const { type, press, last, text } = await open(weekly)
  expect(text()).not.toContain("Applies to")
  await type("Title", "Budget")
  await press("All events")
  await press("Save")
  expect(last("event.save")).toMatchObject({ scope: "all", change: { title: "Budget" } })
})

it("won’t save a skipped or repeated local time, then sends just the corrected occurrence", async () => {
  vi.stubEnv("TZ", "America/Los_Angeles")
  try {
    const { type, press, last, count, field, button, text } = await open(weekly)
    await type("Start date", "2027-03-14")
    await type("Start time", "02:30")
    expect(text()).toContain("clock skips that start time")
    expect(button("Save").disabled).toBe(true)
    await press("Save")
    await type("Start date", "2027-11-07")
    await type("Start time", "01:30")
    expect(text()).toContain("start time happens twice")
    expect(button("Save").disabled).toBe(true)
    await press("Save")
    await type("Start time", "00:30")
    expect(text()).toContain("end time happens twice")
    expect(button("Save").disabled).toBe(true)
    expect(count("event.save")).toBe(0)

    await type("Start time", "02:30")
    expect(field("End time").value).toBe("03:30")
    await press("Save")
    expect(count("event.save")).toBe(1)
    expect(last("event.save")).toMatchObject({
      scope: "one", change: { start: Date.parse("2027-11-07T10:30Z"), end: Date.parse("2027-11-07T11:30Z"), all_day: false },
    })
  } finally {
    vi.unstubAllEnvs()
  }
})

it.each([
  { name: "blank after a skipped time", original: "2027-03-07T10:30Z", extend: "", day: "2027-03-14", blank: true, fix: "04:30", start: "11:30", end: "12:30" },
  { name: "longer draft through a skipped time", original: "2027-03-07T10:30Z", extend: "04:30", day: "2027-03-14", blank: false, fix: "03:30", start: "10:30", end: "12:30" },
  { name: "longer draft through a repeated time", original: "2027-10-31T08:30Z", extend: "03:30", day: "2027-11-07", blank: true, fix: "02:30", start: "10:30", end: "12:30" },
])("keeps the last valid duration: $name", async ({ original, extend, day, blank, fix, start, end }) => {
  vi.stubEnv("TZ", "America/Los_Angeles")
  try {
    const { type, button, press, count, last } = await open({ ...weekly, start: Date.parse(original), end: Date.parse(original) + 3_600_000 })
    if (extend) await type("End time", extend)
    await type("Start date", day)
    expect(button("Save").disabled).toBe(true)
    if (blank) {
      await type("Start time", "")
      expect(button("Save").disabled).toBe(true)
    }
    await type("Start time", fix)
    await press("Save")
    expect(count("event.save")).toBe(1)
    expect(last("event.save")).toMatchObject({
      scope: "one", change: { start: Date.parse(`${day}T${start}Z`), end: Date.parse(`${day}T${end}Z`), all_day: false },
    })
  } finally {
    vi.unstubAllEnvs()
  }
})

it.each([
  { extend: false, shown: "10:00", expected: "2027-01-06T18:00Z" },
  { extend: true, shown: "10:30", expected: "2027-01-06T18:30Z" },
])("keeps the displayed end at $shown when moving a start with seconds", async ({ extend, shown, expected }) => {
  vi.stubEnv("TZ", "America/Los_Angeles")
  try {
    const { type, press, field, last } = await open({ ...weekly, start: Date.parse("2027-01-05T17:00:01Z"), end: Date.parse("2027-01-05T18:00Z") })
    if (extend) await type("End time", shown)
    expect(field("Start time").value).toBe("09:00")
    expect(field("End time").value).toBe(shown)
    await type("Start date", "2027-01-06")
    expect(field("End time").value).toBe(shown)
    await press("Save")
    expect(last("event.save")).toMatchObject({ scope: "one", change: { start: Date.parse("2027-01-06T17:00Z"), end: Date.parse(expected), all_day: false } })
  } finally {
    vi.unstubAllEnvs()
  }
})

it("keeps the exact second 01:30 when editing only the end", async () => {
  vi.stubEnv("TZ", "America/Los_Angeles")
  try {
    const start = Date.parse("2027-11-07T09:30Z")
    const { type, press, last } = await open({ ...weekly, start, end: Date.parse("2027-11-07T10:30Z") })
    await type("End time", "03:00")
    await press("Save")
    expect(last("event.save")).toMatchObject({ scope: "one", change: { start, end: Date.parse("2027-11-07T11:00Z"), all_day: false } })
  } finally {
    vi.unstubAllEnvs()
  }
})

it("moves two whole days across spring forward without adding an hour or a day", async () => {
  vi.stubEnv("TZ", "America/Los_Angeles")
  try {
    const { type, press, last, field } = await open({ ...weekly, all_day: true, start: Date.parse("2027-03-07T08:00Z"), end: Date.parse("2027-03-09T08:00Z") })
    await type("Start date", "2027-03-14")
    expect(field("End date").value).toBe("2027-03-15")
    await press("Save")
    expect(last("event.save")).toMatchObject({ scope: "one", change: { start: Date.parse("2027-03-14T08:00Z"), end: Date.parse("2027-03-16T07:00Z"), all_day: true } })
  } finally {
    vi.unstubAllEnvs()
  }
})

it("reads the event again after a save it couldn't confirm, keeps what Google lacks, and tries again as the same change", async () => {
  const { type, press, last, push, opened, text, count, button, client } = await open()
  await type("Title", "Budget")
  await type("Place", "Room 4")
  await press("Save")
  const first = last("event.save")
  await push({ type: "error", id: first.id, error: "Couldn't confirm that with Google Calendar." })
  expect(text()).toContain("Couldn't confirm that")
  expect(count("event.save")).toBe(1)
  await opened({ ...details, title: "Budget" })
  await press("Save")
  expect(last("event.save")).toMatchObject({ press: first.press, was: { title: "Budget" }, change: { place: "Room 4" } })
  await push({ type: "error", id: last("event.save").id, error: "Couldn't confirm that with Google Calendar." })
  await opened({ ...details, title: "Budget", place: "Room 4" })
  expect(button("Save").disabled).toBe(true)
  expect(client.words.get(wordsPlace(event.id))).toBeDefined()
})

it("only offers to finish a change that stopped halfway", async () => {
  const { type, press, last, push, field, text, close } = await open(weekly)
  await type("Title", "Budget")
  await press("This and following")
  await press("Save")
  const first = last("event.save")
  await push({ type: "event.saved", id: first.id, event: event.id, said: "Save again to finish.", half: true })
  expect(close).not.toHaveBeenCalled()
  expect(text()).toContain("Save again to finish.")
  expect(field("Title").disabled).toBe(true)
  await press("Save again")
  expect(last("event.save")).toMatchObject({ press: first.press, scope: "following", change: { title: "Budget" } })
})

it("lets a guest who may invite add people and nothing else, and leaves a rule it can't write alone", async () => {
  const { field, button, text } = await open({ ...weekly, repeat: undefined, says: "every month on days 1 and 15", can: "invite" })
  expect(field("Title").disabled).toBe(true)
  expect(field("Add guests").disabled).toBe(false)
  expect(button("Remove Ana Ruiz")).toBeUndefined()
  expect(field("Repeat")).toBeUndefined()
  expect(text()).toContain("Every month on days 1 and 15.")
})

it("deletes the dates he picks and says who is told", async () => {
  const { press, last, text, push, close } = await open(weekly, true)
  expect(text()).toContain("Google Calendar emails Ana Ruiz.")
  await press("All events")
  await press("Delete")
  expect(last("event.delete")).toMatchObject({ event: event.id, scope: "all", tell: true, was: { title: "Review" } })
  await push({ type: "event.saved", id: last("event.delete").id, said: "Deleted “Review”" })
  expect(close).toHaveBeenCalledOnce()
})

it("takes someone else's event off his calendar only, telling nobody", async () => {
  const { press, last, text } = await open({ ...details, can: "nothing", theirs: true }, true)
  expect(text()).toContain("This only takes it off your calendar. Nobody is told.")
  await press("Delete")
  expect(last("event.delete").tell).toBe(false)
})

it("counts everyone on any of the dates a change or delete is for, not only who is on this one", async () => {
  const alone: EventDetails = { ...weekly, guests: details.guests.slice(0, 1), everyone: [details.guests[1], bo] }
  const edit = await open(alone)
  await edit.type("Title", "Budget")
  expect(edit.text()).not.toContain("Google Calendar emails")
  await edit.press("All events")
  expect(edit.text()).toContain("Google Calendar emails Ana Ruiz and Bo Lind.")
  await edit.press("Save")
  expect(edit.last("event.save")).toMatchObject({ scope: "all", tell: true, was: { guests: ["me@example.com"], everyone: ["ana@example.com", "bo@example.com"] } })
  cleanup.splice(0).forEach((fn) => fn())
  const gone = await open(alone, true)
  expect(gone.text()).not.toContain("Google Calendar emails")
  await gone.press("All events")
  expect(gone.text()).toContain("Google Calendar emails Ana Ruiz and Bo Lind.")
  await gone.press("Delete")
  expect(gone.last("event.delete")).toMatchObject({ scope: "all", tell: true, was: { everyone: ["ana@example.com", "bo@example.com"] } })
})

it("says his own event emails guests Google left off its list when he deletes it", async () => {
  const { press, last, text } = await open({ ...details, can: "nothing", unlisted: true }, true)
  expect(text()).toContain("Remy can’t undo this.")
  expect(text()).toContain("Google Calendar emails Ana Ruiz and guests it didn’t list.")
  await press("Delete")
  expect(last("event.delete").tell).toBe(true)
})

it("warns before a change to every date puts separately changed ones back", async () => {
  const { type, press, text } = await open({ ...weekly, apart: 2 })
  await type("Start time", "11:00")
  expect(text()).not.toContain("may go back")
  await press("All events")
  expect(text()).toContain("2 dates that were changed or deleted separately may go back to how the rest are.")
})

it("moves the event in sight to the first day its new repeat falls on", async () => {
  const { type, press, last, field } = await open({ ...details, start: at(9, 9), end: at(9, 10) })
  await type("Repeat", "1")
  expect(field("Start date").value).toBe("2027-01-11")
  await press("Save")
  expect(last("event.save").change).toEqual({ start: at(11, 9), end: at(11, 10), all_day: false, repeat: { every: "week", days: ["MO", "TU", "WE", "TH", "FR"] } })
})

it.each([["save", false], ["delete", true]] as const)("says so when a %s fails after he closed its window", async (_name, deleting) => {
  const { type, press, last, push, show } = await open(details, deleting)
  if (!deleting) await type("Title", "Budget")
  await press(deleting ? "Delete" : "Save")
  show(false)
  await push({ type: "error", id: last(deleting ? "event.delete" : "event.save").id, error: "Google Calendar doesn't let you change that event." })
  expect(toast.error).toHaveBeenCalledWith("Google Calendar doesn't let you change that event.")
})

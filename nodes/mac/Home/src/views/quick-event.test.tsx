// @vitest-environment happy-dom
import { act, type ComponentProps } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, expect, it, vi } from "vitest"
import { toast } from "sonner"
import { RemyClient } from "@/bridge/client"
import type { Inbound, Outbound } from "@/bridge/types"
import type { EventAsk } from "../../../../../brain/src/event-contract"
import { EventDraft } from "@/components/quick-event"
import { Dialog } from "@/components/ui/dialog"
import { TooltipProvider } from "@/components/ui/tooltip"
import { RemyProvider } from "@/state"
import { CalendarView } from "./calendar"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
delete (Element.prototype as Partial<Element>).animate
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn(), dismiss: vi.fn() }) }))

const cleanup: (() => void)[] = []
afterEach(() => {
  cleanup.splice(0).forEach(fn => fn())
  localStorage.clear()
  vi.clearAllMocks()
  vi.useRealTimers()
})

const newEvent = () => [...document.querySelectorAll("button")].find(b => (b.getAttribute("aria-label") ?? b.textContent) === "New event")!

async function open(id = "mac:work", manual = true, given?: Pick<ComponentProps<typeof EventDraft>, "draft" | "drawn">) {
  vi.useFakeTimers().setSystemTime(new Date(2026, 5, 17, 12))
  const sent: Outbound[] = []
  let receive!: (m: Inbound) => void
  const client = new RemyClient({ send: m => sent.push(m), subscribe: fn => { receive = fn; return () => {} } })
  client.start()
  receive({ type: "settings", settings: { epoch: "initial", hotkey: "", apps: [] } })
  receive({ type: "connection", state: "online" })
  const source = { id, name: "Studio", source: id.split(":")[0], writable: true, shown: true, color: "#507EEC", manual }
  const read = sent.find(m => m.type === "calendar.get")!
  receive({ ...read, type: "calendar", events: [], calendars: [source] })
  const el = document.createElement("div")
  document.body.append(el)
  const root = createRoot(el)
  cleanup.push(() => { act(() => root.unmount()); client.dispose(); el.remove() })
  await act(async () => root.render(<RemyProvider client={client}><TooltipProvider>
    {given ? <Dialog open><EventDraft place="event:given" close={() => {}} {...given} /></Dialog> : <CalendarView />}
  </TooltipProvider></RemyProvider>))
  const draft = async () => {
    if (!given) await act(async () => newEvent().click())
    const input = document.querySelector<HTMLInputElement>('[aria-label="Event title and time"]')!
    const enter = (text: string) => act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text)
      input.dispatchEvent(new Event("input", { bubbles: true }))
    })
    const confirm = [...document.querySelectorAll("button")].find(b => b.textContent === "Add event")!
    return { enter, confirm }
  }
  const creates = () => sent.filter(m => m.type === "calendar.create")
  const reply = (message: Inbound) => act(async () => receive(message))
  const refresh = () => {
    const read = sent.filter(m => m.type === "calendar.get" && m.check_today).at(-1)!
    return reply({ ...read, type: "calendar", events: [], calendars: [source] } as Inbound)
  }
  return { ...await draft(), draft, creates, reply, refresh, sent }
}

it("previews the title, local time and calendar without writing until he adds it", async () => {
  const { enter, confirm, creates } = await open()
  expect(confirm.disabled).toBe(true)
  enter("Friday at 3")
  expect(confirm.disabled).toBe(true)
  enter("Guitar lesson Friday at 3")
  expect(document.querySelector('[role="dialog"]')!.textContent).toMatch(/Guitar lesson/)
  expect(document.querySelector('[role="dialog"]')!.textContent).toMatch(/Studio/)
  expect(creates()).toHaveLength(0)
  act(() => { confirm.click(); confirm.click() })
  expect(creates()).toHaveLength(1)
  expect(creates()[0]).toMatchObject({ dedupe: true, event: { title: "Guitar lesson", start: +new Date(2026, 5, 19, 15), end: +new Date(2026, 5, 19, 15, 30), calendar: "mac:work" } })
  expect(toast.success).not.toHaveBeenCalled()
})

it.each(["mac:work", "remy"])("offers only the verified create's Undo for %s", async id => {
  const { enter, confirm, creates, reply, sent } = await open(id)
  enter("Guitar lesson Friday at 3")
  act(() => confirm.click())
  const made = { activity: "created", undo: true, verified: true }
  await reply({ type: "ok", id: "unrelated", made })
  expect(toast.success).not.toHaveBeenCalled()
  await reply({ type: "ok", id: creates()[0].id, made: { ...made, request: creates()[0].id } })
  if (id !== "remy") {
    expect(toast.success).toHaveBeenCalledWith("Added Guitar lesson", expect.objectContaining({
      action: undefined, description: expect.stringContaining("Undo unavailable"),
    }))
    expect(sent.some(m => m.type === "undo" || m.type === "activity.undo")).toBe(false)
    return
  }
  expect(toast.success).toHaveBeenCalledWith("Added Guitar lesson", expect.objectContaining({
    action: expect.objectContaining({ label: "Undo" }), description: expect.stringContaining("Studio"),
  }))
  const action = vi.mocked(toast.success).mock.calls[0][1]!.action
  if (!action || typeof action !== "object" || !("onClick" in action)) throw new Error("Missing Undo action")
  act(() => { Reflect.apply(action.onClick, action, []) })
  const undo = sent.at(-1)!
  expect(undo).toMatchObject({ type: "activity.undo", activities: ["created"] })
  expect(toast.success).toHaveBeenCalledTimes(1)
  await reply({ type: "undone", id: undo.id, undone: ["created"], failed: [] })
  expect(toast.success).toHaveBeenLastCalledWith("Event removed")
})

it("does not show an old account's event or Undo when its create reply arrives late", async () => {
  const { enter, confirm, creates, reply } = await open()
  enter("Guitar lesson Friday at 3")
  act(() => confirm.click())
  expect(creates()[0].epoch).toBe("initial")
  await reply({ type: "settings", settings: { epoch: "another", hotkey: "", apps: [] } })
  await reply({ type: "ok", id: creates()[0].id, made: { verified: true, undo: true, activity: "old", request: creates()[0].id } })
  expect(toast.success).not.toHaveBeenCalled()
  expect(document.querySelector('[aria-label="Event title and time"]')).toBeNull()
})

it("refuses an old Undo after switching accounts", async () => {
  const { enter, confirm, creates, reply, sent } = await open("remy")
  enter("Guitar lesson Friday at 3")
  act(() => confirm.click())
  await reply({ type: "ok", id: creates()[0].id, made: { verified: true, undo: true, activity: "old", request: creates()[0].id } })
  const action = vi.mocked(toast.success).mock.calls[0][1]!.action
  if (!action || typeof action !== "object" || !("onClick" in action)) throw new Error("Missing Undo action")
  await reply({ type: "settings", settings: { epoch: "another", hotkey: "", apps: [] } })
  act(() => { Reflect.apply(action.onClick, action, []) })
  expect(sent.some(m => m.type === "activity.undo" || m.type === "undo")).toBe(false)
  expect(toast.error).toHaveBeenCalledWith(expect.stringContaining("Calendar changed"))
})

it.each(["refused", "unverified", "existing", "timeout"])("never claims creation or offers Undo when %s", async outcome => {
  const { enter, confirm, creates, reply } = await open()
  enter("Guitar lesson Friday at 3")
  act(() => confirm.click())
  const id = creates()[0].id
  if (outcome === "timeout") {
    await act(async () => vi.advanceTimersByTimeAsync(15_000))
    expect(document.body.textContent).toContain("Not confirmed")
    await reply({ type: "ok", id, made: { verified: true, undo: true, activity: "late" } })
  } else if (outcome === "refused") {
    await reply({ type: "error", id, error: "Access denied" })
    expect(document.body.textContent).toContain("Access denied")
  } else {
    await reply({ type: "ok", id, made: { activity: "a", undo: true, verified: outcome === "existing", existing: outcome === "existing" } })
  }
  expect(creates()).toHaveLength(1)
  expect(toast.success).not.toHaveBeenCalled()
})

it("disables confirmation when the calendar goes offline", async () => {
  const { enter, confirm, creates, reply } = await open()
  enter("Guitar lesson Friday at 3")
  await reply({ type: "connection", state: "offline" })
  expect(confirm.disabled).toBe(true)
  act(() => confirm.click())
  expect(creates()).toHaveLength(0)
})

it("retries a lost remote reply under the same manual claim and never offers an unsupported Undo", async () => {
  const { enter, confirm, creates, reply, refresh } = await open("googlecalendar:work")
  enter("Guitar lesson Friday at 3")
  act(() => confirm.click())
  await act(async () => vi.advanceTimersByTimeAsync(15_000))
  await refresh()
  act(() => confirm.click())
  expect(creates()[0]).toMatchObject({ recheck: true, manual_key: expect.stringMatching(/^manual:/) })
  expect(creates()[1]).toMatchObject({ recheck: true, manual_key: creates()[0].manual_key })
  await reply({ type: "ok", id: creates()[1].id, made: { verified: true, undo: false, activity: "cloud", request: creates()[1].id } })
  expect(vi.mocked(toast.success).mock.calls[0][1]?.action).toBeUndefined()
})

it.each(["googlecalendar:work", "outlook:work"])("does not replay a confirmed %s receipt when recreating a deleted event", async id => {
  const { enter, confirm, creates, reply, refresh, draft } = await open(id)
  enter("Guitar lesson Friday at 3")
  act(() => confirm.click())
  await reply({ type: "calendar", id: creates()[0].id, from: 0, to: 1, calendars: [], events: [], made: { verified: true, undo: false, activity: "first", request: creates()[0].id } })
  await refresh()
  const next = await draft()
  next.enter("Guitar lesson Friday at 3")
  act(() => next.confirm.click())
  expect(creates()[1].event).toEqual(creates()[0].event)
  expect(creates()[1].recheck).toBe(true)
  expect(creates()[1].manual_key).toBeTruthy()
  expect(creates()[1].manual_key).toBe(creates()[0].manual_key)
  await reply({ type: "ok", id: creates()[1].id, made: { verified: true, undo: true, activity: "first", request: creates()[0].id } })
  expect(toast.success).toHaveBeenCalledTimes(1)
})

it("revokes a visible Undo on a same-epoch clear even after calendars return", async () => {
  const { enter, confirm, creates, reply, sent, refresh } = await open("remy")
  enter("Guitar lesson Friday at 3")
  act(() => confirm.click())
  const id = creates()[0].id
  await reply({ type: "ok", id, made: { verified: true, undo: true, activity: "mine", request: id } })
  const action = vi.mocked(toast.success).mock.calls[0][1]!.action
  if (!action || typeof action !== "object" || !("onClick" in action)) throw new Error("Missing Undo action")
  await reply({ type: "snapshot.clear" })
  await reply({ type: "connection", state: "offline" })
  await reply({ type: "connection", state: "online" })
  await refresh()
  expect(toast.dismiss).toHaveBeenCalled()
  act(() => { Reflect.apply(action.onClick, action, []) })
  expect(sent.some(m => m.type === "activity.undo" || m.type === "undo")).toBe(false)
})

it("clears the draft and suppresses a late receipt on same-epoch snapshot reset", async () => {
  const { enter, confirm, creates, reply } = await open("remy")
  enter("Guitar lesson Friday at 3")
  act(() => confirm.click())
  const id = creates()[0].id
  await reply({ type: "snapshot.clear" })
  expect(document.body.textContent).not.toContain("Guitar lesson ·")
  await reply({ type: "ok", id, made: { verified: true, undo: true, activity: "old", request: id } })
  expect(toast.success).not.toHaveBeenCalled()
})

it("does not send manual events to a legacy Remy writer that skips Delete confirmation", async () => {
  const { enter, confirm, creates } = await open("remy", false)
  enter("Guitar lesson Friday at 3")
  act(() => confirm.click())
  expect(confirm.disabled).toBe(true)
  expect(creates()).toHaveLength(0)
})

it("does not send a preview with a title the writer would clip", async () => {
  const { enter, confirm, creates } = await open("googlecalendar:work")
  enter(`${"a".repeat(201)} Friday at 3`)
  act(() => confirm.click())
  expect(confirm.disabled).toBe(true)
  expect(creates()).toHaveLength(0)
  expect(document.body.textContent).toContain("200")
})

it("does not send an event that starts in or spans the repeated fall-back hour", async () => {
  vi.stubEnv("TZ", "America/Los_Angeles")
  try {
    const { enter, confirm, creates } = await open()
    enter("Guitar lesson Friday at 3 for 3 hours")
    press("Edit")
    const set = (name: string, value: string) => act(() => {
      const field = document.querySelector<HTMLInputElement | HTMLSelectElement>(`[aria-label="${name}"]`)!
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!.call(field, value)
      field.dispatchEvent(new Event("change", { bubbles: true }))
    })
    set("Date", "2026-11-01")
    for (const [time, duration] of [["01:30", "30"], ["00:45", "30"], ["00:30", "180"]]) {
      set("Time", time)
      set("Duration", duration)
      act(() => confirm.click())
      expect(confirm.disabled).toBe(true)
      expect(document.body.textContent).toContain("repeated hour")
    }
    expect(creates()).toHaveLength(0)
    set("Time", "02:30")
    set("Duration", "30")
    act(() => confirm.click())
    expect(creates()[0].event).toMatchObject({ start: Date.parse("2026-11-01T02:30:00-08:00"), end: Date.parse("2026-11-01T03:00:00-08:00") })
  } finally {
    vi.unstubAllEnvs()
  }
})

it("preserves the chosen date, time and duration when correcting a title", async () => {
  const { enter, confirm, creates } = await open()
  enter("Gitar lesson Friday at 3")
  press("Edit")
  const set = (name: string, value: string) => act(() => {
    const field = document.querySelector<HTMLInputElement | HTMLSelectElement>(`[aria-label="${name}"]`)!
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!.call(field, value)
    field.dispatchEvent(new Event("change", { bubbles: true }))
  })
  set("Date", "2026-06-20")
  set("Time", "16:15")
  set("Duration", "90")
  enter("Guitar lesson Friday at 3")
  act(() => confirm.click())
  expect(creates()[0].event).toMatchObject({ title: "Guitar lesson", start: +new Date(2026, 5, 20, 16, 15), end: +new Date(2026, 5, 20, 17, 45) })
})

it("keeps the manual claim after closing a pending draft and sends the new account's epoch", async () => {
  const { enter, confirm, creates, reply, refresh, draft } = await open("googlecalendar:work")
  const text = "Guitar lesson Friday at 3"
  enter(text)
  act(() => confirm.click())
  act(() => [...document.querySelectorAll("button")].find(b => b.textContent === "Close")!.click())
  await act(async () => vi.advanceTimersByTimeAsync(15_000))
  await refresh()
  const retry = await draft()
  retry.enter(text)
  act(() => retry.confirm.click())
  expect(creates()[1]).toMatchObject({ recheck: true, manual_key: creates()[0].manual_key })
  await reply({ type: "settings", settings: { epoch: "another", hotkey: "", apps: [] } })
  await reply({ type: "ok", id: creates()[1].id, made: { verified: false, undo: false, activity: "old" } })
  expect(document.querySelector('[aria-label="Event title and time"]')).toBeNull()
  await reply({ type: "connection", state: "offline" })
  await reply({ type: "connection", state: "online" })
  await refresh()
  const next = await draft()
  next.enter(text)
  act(() => next.confirm.click())
  expect(creates()[2].epoch).toBe("another")
})

it("does not carry a refusal or a pending write into the draft after a same-epoch clear", async () => {
  const { enter, confirm, creates, reply, refresh, draft } = await open("remy")
  enter("Guitar lesson Friday at 3")
  act(() => confirm.click())
  await reply({ type: "error", id: creates()[0].id, error: "Access denied" })
  expect(document.body.textContent).toContain("Access denied")
  await refresh()
  act(() => confirm.click())
  expect(creates()).toHaveLength(2)
  expect(document.body.textContent).toContain("Adding…")
  await reply({ type: "snapshot.clear" })
  await reply({ type: "connection", state: "offline" })
  await reply({ type: "connection", state: "online" })
  await refresh()
  expect(document.querySelector('[aria-label="Event title and time"]')).toBeNull()
  expect(newEvent().disabled).toBe(false)
  const next = await draft()
  expect(document.querySelector<HTMLInputElement>('[aria-label="Event title and time"]')!.disabled).toBe(false)
  expect(document.body.textContent).not.toContain("Access denied")
  next.enter("Guitar lesson Friday at 3")
  expect(next.confirm.disabled).toBe(false)
})

it.each([["googlecalendar", false], ["outlook", true]] as const)("names the destination unambiguously when two calendars share a label (%s)", async (other, distinct) => {
  const { reply, sent, draft, creates } = await open("googlecalendar:work")
  act(() => [...document.querySelectorAll("button")].find(b => b.textContent === "Cancel")!.click())
  await reply({ type: "connection", state: "offline" })
  await reply({ type: "connection", state: "online" })
  const read = sent.filter(m => m.type === "calendar.get" && m.check_today).at(-1)!
  const studio = { name: "Studio", writable: true, shown: true, color: "#507EEC", manual: true }
  await reply({ ...read, type: "calendar", events: [], calendars: [
    { ...studio, id: "googlecalendar:work", source: "googlecalendar" }, { ...studio, id: `${other}:copy`, source: other }] } as Inbound)
  const { enter, confirm } = await draft()
  enter("Guitar lesson Friday at 3")
  const text = document.querySelector('[role="dialog"]')!.textContent!
  if (distinct) {
    expect(text).toContain("Add to Studio · Google Calendar")
    act(() => confirm.click())
    expect(creates()).toHaveLength(1)
  } else {
    expect(text).toContain("Two calendars share this name")
    expect(confirm.disabled).toBe(true)
    act(() => confirm.click())
    expect(creates()).toHaveLength(0)
  }
})

it("shows the day a repeating event starts, and never tries another event as the one before", async () => {
  const { enter, confirm, draft, reply, refresh, sent, creates } = await open("googlecalendar:work")
  await reply({ type: "features", types: ["core.v1", "event.edit"] })
  const saves = () => sent.filter(m => m.type === "event.save") as Extract<EventAsk, { press: string }>[]
  const named = <T extends HTMLElement>(label: string) => (document.querySelector(`[aria-label="${label}"]`) ?? document.getElementById([...document.querySelectorAll("label")].find(one => one.textContent === label)!.htmlFor)) as unknown as T
  const invite = () => act(() => {
    const field = named<HTMLInputElement>("Add guests")
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, "ana@example.com,")
    field.dispatchEvent(new Event("input", { bubbles: true }))
  })
  enter("Party Saturday at 7pm")
  press("Edit")
  await invite()
  act(() => {
    const repeat = named<HTMLSelectElement>("Repeat")
    repeat.value = "1"
    repeat.dispatchEvent(new Event("change", { bubbles: true }))
  })
  expect(document.querySelector('[role="dialog"] [aria-live]')!.textContent).toContain("Party · Mon, Jun 22 · 7:00 PM")
  act(() => confirm.click())
  const [first] = saves()
  expect(first).toMatchObject({ change: { title: "Party", start: +new Date(2026, 5, 22, 19), add: [{ email: "ana@example.com" }], repeat: { every: "week", days: ["MO", "TU", "WE", "TH", "FR"] } } })
  await reply({ type: "error", id: first.id, error: "Couldn't confirm that with Google Calendar." })
  await refresh()
  act(() => { document.querySelector('[role="dialog"]')!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })) })
  const again = await draft()
  again.enter("")
  again.enter("Dentist Monday at 9am")
  expect(document.body.textContent).not.toContain("ana@example.com")
  await invite()
  act(() => again.confirm.click())
  expect(creates()).toHaveLength(0)
  expect(saves()).toHaveLength(2)
  expect(saves()[1]).toMatchObject({ change: { title: "Dentist" } })
  expect(saves()[1].press).not.toBe(first.press)
})

const dialog = () => document.querySelector('[role="dialog"]')!.textContent!
const field = (name: string) => document.querySelector<HTMLInputElement | HTMLSelectElement>(`[role="dialog"] [aria-label="${name}"]`)
const choose = (name: string, value: string) => act(() => {
  const input = field(name)!
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value")!.set!.call(input, value)
  input.dispatchEvent(new Event(input instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }))
})
const press = (label: string) => act(() => [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(b => b.textContent === label || b.getAttribute("aria-label") === label)!.click())

const key = (init: KeyboardEventInit = {}, on = "Event title and time") => act(() => { field(on)!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...init })) })

it("adds the event on Enter once a day and a time are understood, and only once", async () => {
  const { enter, creates } = await open()
  key()
  enter("Friday at 3")
  key()
  expect(creates(), "it has no title").toHaveLength(0)
  enter("Lunch with Alex tomorrow at 1")
  expect(field("Date"), "the line is enough").toBeNull()
  key({ repeat: true })
  key({ isComposing: true })
  key({ keyCode: 229 })
  expect(creates(), "the key is held, or picks a word").toHaveLength(0)
  key()
  key()
  expect(creates()).toHaveLength(1)
  expect(creates()[0].event).toEqual({ title: "Lunch with Alex", start: +new Date(2026, 5, 18, 13), end: +new Date(2026, 5, 18, 13, 30), calendar: "mac:work" })
})

it.each([
  ["Lunch with Alex at 1pm", "Date"],
  ["Lunch with Alex tomorrow", "Time"],
  ["Practice Friday 3pm or 5pm", "Time"],
  ["Offsite from Friday 10pm to Saturday 6", "Duration"],
  ["Standup every Monday at 9", "Calendar"],
])("goes to what is missing on Enter, and adds nothing: %s", async (line, missing) => {
  const { enter, creates } = await open()
  enter(line)
  expect(field(missing)).toBeNull()
  key()
  expect(document.activeElement?.getAttribute("aria-label")).toBe(missing)
  key()
  expect(creates()).toHaveLength(0)
})

it("adds the event on Enter in the field it went to, once that is filled", async () => {
  const { enter, creates } = await open()
  enter("Lunch with Alex tomorrow")
  key()
  key({}, "Time")
  expect(creates()).toHaveLength(0)
  choose("Time", "13:00")
  key({}, "Time")
  expect(creates()).toHaveLength(1)
  expect(creates()[0].event).toMatchObject({ title: "Lunch with Alex", start: +new Date(2026, 5, 18, 13) })
})

it("leaves the understood line to the title and the time, with what is left to choose under it", async () => {
  const { enter } = await open()
  const button = (label: string) => [...document.querySelectorAll('[role="dialog"] button')].find(b => b.textContent === label)
  const line = () => [...document.querySelectorAll('[role="dialog"] [aria-live]')].find(p => p.textContent!.includes(" · "))!.parentElement!
  enter("Call mom Friday at 7")
  expect(line().textContent).toBe("Call mom · Fri, Jun 19 · 7:00 PM – 7:30 PMEdit")
  expect(button("Make it 7:00 AM")).toBeDefined()
  enter("Standup every Monday at 7")
  expect([button("Just once"), button("Make it 7:00 AM")].map(Boolean), "one question at a time").toEqual([true, false])
  press("Just once")
  expect(line().textContent).toMatch(/^Standup · Mon, Jun 22 · 7:00 [AP]M – 7:30 [AP]MEdit$/)
})

it("adds nothing on Enter while offline", async () => {
  const { enter, creates, reply } = await open()
  await reply({ type: "connection", state: "offline" })
  enter("Guitar lesson Friday at 3")
  key()
  expect(creates()).toHaveLength(0)
  expect(dialog()).toContain("Offline. Reconnect to add an event.")
})

it("adds the range and the place his line names", async () => {
  const { enter, confirm, creates } = await open("googlecalendar:work")
  enter("Dinner with Priya Saturday 7pm to 9pm at Nopa")
  expect(dialog()).toContain("Dinner with Priya · Sat, Jun 20 · 7:00 PM – 9:00 PM · Nopa")
  press("Edit")
  expect(field("Place")!.value).toBe("Nopa")
  act(() => confirm.click())
  expect(creates()[0].event).toEqual({ title: "Dinner with Priya", start: +new Date(2026, 5, 20, 19), end: +new Date(2026, 5, 20, 21), place: "Nopa", calendar: "googlecalendar:work" })
})

it.each(["googlecalendar:work", "mac:work"])("adds several whole days, through the last one he names (%s)", async (id) => {
  const { enter, confirm, creates } = await open(id)
  enter("Vacation Jun 28 to Jul 2")
  expect(dialog()).toContain("Vacation · Sun, Jun 28 – Thu, Jul 2 · All day")
  press("Edit")
  expect([field("Date")!.value, field("Last day")!.value, field("Time")]).toEqual(["2026-06-28", "2026-07-02", null])
  act(() => confirm.click())
  expect(creates()[0].event).toMatchObject({ title: "Vacation", start: +new Date(2026, 5, 28), end: +new Date(2026, 6, 3), all_day: true })
})

it("keeps the part of an unclear line it understood and asks only for the rest", async () => {
  const { enter, confirm, creates } = await open()
  enter("Practice Friday 3pm or 5pm")
  expect(dialog()).toContain("Practice · Fri, Jun 19")
  press("Edit")
  expect(dialog()).toContain("Choose a start time.")
  expect([field("Date")!.value, field("Time")!.value, confirm.disabled]).toEqual(["2026-06-19", "", true])
  choose("Time", "17:00")
  expect(dialog()).not.toContain("Choose a start time")
  act(() => confirm.click())
  expect(creates()[0].event).toMatchObject({ title: "Practice", start: +new Date(2026, 5, 19, 17), end: +new Date(2026, 5, 19, 17, 30) })
})

it("offers the other half of the day when an hour could be either", async () => {
  const { enter, confirm, creates } = await open()
  enter("Gym Friday at 6")
  expect(dialog()).toContain("Fri, Jun 19 · 6:00 PM")
  press("Make it 6:00 AM")
  expect(dialog()).toContain("Fri, Jun 19 · 6:00 AM")
  act(() => confirm.click())
  expect(creates()[0].event).toMatchObject({ start: +new Date(2026, 5, 19, 6), end: +new Date(2026, 5, 19, 6, 30) })
})

it("turns a timed line into whole days, and back with its time", async () => {
  const { enter, confirm, creates } = await open("googlecalendar:work")
  enter("Offsite Friday 9am to 5pm")
  press("Edit")
  expect(field("Duration")!.value).toBe("480")
  press("All day")
  choose("Last day", "2026-06-21")
  expect(dialog()).toContain("Offsite · Fri, Jun 19 – Sun, Jun 21 · All day")
  press("All day")
  expect(dialog()).toContain("Offsite · Fri, Jun 19 · 9:00 AM – 5:00 PM")
  press("All day")
  act(() => confirm.click())
  expect(creates()[0].event).toMatchObject({ title: "Offsite", start: +new Date(2026, 5, 19), end: +new Date(2026, 5, 22), all_day: true })
})

it("says which guest isn't an email address, and adds nothing", async () => {
  const { enter, confirm, creates, sent, reply } = await open("googlecalendar:work")
  await reply({ type: "features", types: ["core.v1", "event.edit"] })
  enter("Party Saturday at 7pm")
  press("Edit")
  const guest = [...document.querySelectorAll("label")].find(one => one.textContent === "Add guests")!.htmlFor
  act(() => {
    const input = document.getElementById(guest)!
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "priya")
    input.dispatchEvent(new Event("input", { bubbles: true }))
  })
  act(() => confirm.click())
  expect(dialog()).toContain("“priya” isn’t an email address.")
  expect(creates()).toHaveLength(0)
  expect(sent.some(m => m.type === "event.save")).toBe(false)
})

it.each([
  ["Dentist at 4 PM", "Dentist", [26, 16], [26, 18]],
  ["Dentist June 29", "Dentist", [29, 15], [29, 17]],
  ["Dentist Monday at 9am for 30 minutes", "Dentist", [22, 9], [22, 9, 30]],
  ["Dentist with Mia June 26 at 3:00 PM", "Dentist with Mia", [26, 15], [26, 17]],
])("changes only what he types over in an event read from a message: %s", async (line, title, from, to) => {
  const draft = { title: "Dentist", start: +new Date(2026, 5, 26, 15), end: +new Date(2026, 5, 26, 17) }
  const { enter, confirm, creates } = await open("googlecalendar:work", true, { draft })
  expect(field("Event title and time")!.value).toBe("Dentist June 26 at 3:00 PM")
  enter(line)
  act(() => confirm.click())
  expect(creates()[0].event).toMatchObject({ title, start: +new Date(2026, 5, ...from as [number]), end: +new Date(2026, 5, ...to as [number]) })
})

it("asks for the time when he types one it can't read over a message's", async () => {
  const draft = { title: "Dentist", start: +new Date(2026, 5, 26, 15), end: +new Date(2026, 5, 26, 17) }
  const { enter, confirm } = await open("googlecalendar:work", true, { draft })
  enter("Dentist June 26 at 3:00 PM EST")
  expect(dialog()).toContain("Dentist · Fri, Jun 26")
  expect(dialog()).toContain("Choose a start time.")
  expect([field("Time")!.value, confirm.disabled]).toEqual(["", true])
})

it("keeps the year of an event read from a message when he corrects its title", async () => {
  const draft = { title: "Reunion", start: +new Date(2028, 0, 5, 15), end: +new Date(2028, 0, 5, 17) }
  const { enter, confirm, creates } = await open("googlecalendar:work", true, { draft })
  const input = field("Event title and time")!
  enter(input.value.replace("Reunion", "Class reunion"))
  act(() => confirm.click())
  expect(creates()[0].event).toMatchObject({ title: "Class reunion", start: draft.start, end: draft.end })
})

it.each([
  ["Dentist", "Dentist", 15],
  ["Dentist at 4pm", "Dentist", 16],
  ["Dentist 4pm or 5pm", "Dentist 4pm or 5pm", 15],
])("keeps the slot he drew unless his words name another: %s", async (line, title, hour) => {
  const drawn = { title: "", start: +new Date(2026, 5, 19, 15), end: +new Date(2026, 5, 19, 16), calendar: "googlecalendar:work" }
  const { enter, confirm, creates } = await open("googlecalendar:work", true, { drawn })
  enter(line)
  act(() => confirm.click())
  expect(creates()[0].event).toMatchObject({ title, start: +new Date(2026, 5, 19, hour), end: +new Date(2026, 5, 19, hour + 1) })
})

it.each([
  ["Meeting 2pm to 4pm", "Date", "2026-06-19", 14],
  ["Review Friday 12 or 1 for 2 hours", "Time", "13:00", 13],
])("keeps how long it is while he picks what is missing: %s", async (line, name, value, hour) => {
  const { enter, confirm, creates } = await open()
  enter(line)
  expect(confirm.disabled).toBe(true)
  press("Edit")
  choose(name, value)
  act(() => confirm.click())
  expect(creates()[0].event).toMatchObject({ start: +new Date(2026, 5, 19, hour), end: +new Date(2026, 5, 19, hour + 2) })
})

it("forgets the other half of the day once he types another hour", async () => {
  const { enter } = await open()
  enter("Gym Friday at 6")
  press("Make it 6:00 AM")
  enter("Gym Friday at 8")
  expect(dialog()).toContain("Fri, Jun 19 · 8:00 AM")
})

it("adds a repeating line just once on a calendar that can't repeat", async () => {
  const { enter, confirm, creates } = await open("mac:work")
  enter("Standup every Monday at 9")
  expect(dialog()).toContain("Repeats need Remy’s Google account.")
  expect([field("Repeat"), confirm.disabled]).toEqual([null, true])
  press("Just once")
  act(() => confirm.click())
  expect(creates()[0].event).toMatchObject({ title: "Standup", start: +new Date(2026, 5, 22, 9), end: +new Date(2026, 5, 22, 9, 30) })
})

it("asks again about repeating once he types another repeating line", async () => {
  const { enter, confirm } = await open("mac:work")
  enter("Standup every Monday at 9")
  press("Just once")
  expect(confirm.disabled).toBe(false)
  enter("Yoga every Tuesday at 6pm")
  expect(dialog()).toContain("Repeats need Remy’s Google account.")
  expect(confirm.disabled).toBe(true)
})

it.each([["Reunion January 5 at 3pm", 5], ["Reunion January 6 at 3pm", 6]])("keeps the year Remy read in a message when he types %j", async (line, day) => {
  const { enter, confirm, creates } = await open("mac:work", true, { draft: { title: "Reunion", start: +new Date(2028, 0, 5, 15), end: +new Date(2028, 0, 5, 17) } })
  enter(line)
  act(() => confirm.click())
  expect(creates()[0].event).toMatchObject({ title: "Reunion", start: +new Date(2028, 0, day, 15), end: +new Date(2028, 0, day, 17) })
})

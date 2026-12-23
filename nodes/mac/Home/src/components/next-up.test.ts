import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { RemyClient } from "@/bridge/client"
import { MockBrain } from "@/bridge/mock"
import type { Bridge, CalEvent, FeedItem, Inbound, Outbound, Task, TaskList } from "@/bridge/types"
import { alreadyToDo, asksForAToDo, toDoFor, toDoList } from "@/components/add-todo"
import { drivable, leaveFor, withWhom } from "@/components/next-up"
import { dueText, nextToDos } from "@/lib/todos"

const at = (day: number, h: number, m = 0) => new Date(2026, 11, 11 + day, h, m).getTime()
const NOW = at(0, 8, 12)

beforeEach(() => vi.useFakeTimers().setSystemTime(NOW))
afterEach(() => vi.useRealTimers())

describe("To do", () => {
  const task = (id: string, due?: number, extra: Partial<Task> = {}): Task => ({ id, list: "mac:r", title: id, due, ...extra })

  it("shows the next three dated to-dos even when nothing is due today, overdue first", () => {
    const tasks = [task("fri", at(3, 0), { due_all_day: true }), task("undated"), task("tomorrow", at(1, 9)), task("late", at(-2, 0), { due_all_day: true }), task("next week", at(9, 0), { due_all_day: true }), task("done", at(0, 7), { done: true })]
    const next = nextToDos(tasks, [])
    expect(next.rows.map((t) => t.id)).toEqual(["late", "tomorrow", "fri"])
    expect(next).toMatchObject({ shown: 3, open: 4 })
  })

  it("keeps a to-do checked off here, struck through, without losing a slot for the next ones", () => {
    const tasks = [task("a", at(0, 9), { done: true }), task("b", at(0, 10)), task("c", at(1, 9)), task("d", at(2, 9)), task("e", at(3, 9))]
    expect(nextToDos(tasks, ["a"]).rows.map((t) => t.id)).toEqual(["a", "b", "c", "d"])
    expect(nextToDos(tasks, []).rows.map((t) => t.id)).toEqual(["b", "c", "d"])
  })

  it("given today, leaves none due that day out behind three overdue ones", () => {
    const tasks = [task("a", at(-3, 9)), task("b", at(-2, 9)), task("c", at(-1, 9)), task("today", at(0, 23)), task("also today", at(0, 0), { due_all_day: true }), task("tomorrow", at(1, 9))]
    expect(nextToDos(tasks, []).rows.map((t) => t.id)).toEqual(["a", "b", "c"])
    expect(nextToDos(tasks, [], NOW)).toMatchObject({ shown: 5, open: 6 })
    expect(nextToDos(tasks, [], NOW).rows.map((t) => t.id)).toEqual(["a", "b", "c", "also today", "today"])
  })

  it("has no rows when nothing has a due date, so Home shows the empty line instead of hiding", () => {
    expect(nextToDos([task("undated")], []).rows).toEqual([])
  })

  it("says when each one is due", () => {
    expect(dueText({ due: at(-1, 0), due_all_day: true }, NOW)).toEqual({ text: "Overdue", overdue: true })
    expect(dueText({ due: at(0, 7) }, NOW)).toEqual({ text: "Overdue", overdue: true })
    expect(dueText({ due: at(0, 7), done: true }, NOW).overdue).toBe(false)
    expect(dueText({ due: at(0, 0), due_all_day: true }, NOW)).toEqual({ text: "Today", overdue: false })
    expect(dueText({ due: at(0, 16) }, NOW).text).toBe("4:00 PM")
    expect(dueText({ due: at(1, 9) }, NOW).text).toBe("Tomorrow")
    expect(dueText({ due: at(3, 0), due_all_day: true }, NOW).text).toBe("Mon")
    expect(dueText({ due: at(10, 0), due_all_day: true }, NOW).text).toBe("Dec 21")
  })
})

describe("Add to to-dos", () => {
  const ask = (kind: FeedItem["kind"], extra: Partial<FeedItem> = {}): FeedItem => ({ id: kind, app: "gmail", kind, title: "Send the Q4 deck", at: NOW, ...extra })

  it("is offered on deadlines, assignments, reviews and promises, not on plain replies or invites", () => {
    expect(["due", "assigned", "review", "promised"].map((k) => asksForAToDo(ask(k as FeedItem["kind"])))).toEqual([true, true, true, true])
    expect(asksForAToDo(ask("reply"))).toBe(false)
    expect(asksForAToDo(ask("invite"))).toBe(false)
    expect(asksForAToDo(ask("reply", { due_at: at(1, 17) }))).toBe(true)
  })

  it("carries the item's due date and a link back to the email", () => {
    const todo = toDoFor(ask("promised", { due_at: at(1, 17), url: "https://mail.google.com/mail/u/0/#all/abc", from: { name: "Sam Lee" } }), NOW)
    expect(todo).toEqual({ title: "Send the Q4 deck", due: at(1, 17), due_all_day: false, notes: "From Gmail · Sam Lee: https://mail.google.com/mail/u/0/#all/abc" })
  })

  it("is due today when the item has no deadline, and a review says what to do", () => {
    const todo = toDoFor(ask("review", { app: "github", title: "Fix wake word" }), NOW)
    expect(todo).toMatchObject({ title: "Review “Fix wake word”", due: at(0, 0), due_all_day: true })
  })

  it("goes to the Mac's default Reminders list first and never to a read-only one", () => {
    const lists: TaskList[] = [
      { id: "linear:me", name: "Linear", source: "linear", writable: false, default: true },
      { id: "remy", name: "Remy", source: "remy", writable: true, default: true },
      { id: "mac:work", name: "Work", source: "mac", writable: true },
      { id: "mac:reminders", name: "Reminders", source: "mac", writable: true, default: true },
    ]
    expect(toDoList(lists)?.id).toBe("mac:reminders")
    expect(toDoList(lists.slice(0, 3))?.id).toBe("remy")
    expect(toDoList([lists[0]])).toBeUndefined()
  })

  it("isn't offered twice for the same email", () => {
    const item = ask("due", { url: "https://mail.google.com/x" })
    expect(alreadyToDo(item, [{ id: "1", list: "mac:r", title: "Something else", notes: "From Gmail: https://mail.google.com/x" }])).toBe(true)
    expect(alreadyToDo(item, [{ id: "1", list: "mac:r", title: "Send the Q4 deck", done: true }])).toBe(false)
  })
})

describe("Next up", () => {
  it("only asks for a drive to a real place", () => {
    expect(drivable("Bright Smile Dental, 450 Sutter St")).toBe(true)
    expect(drivable("Meeting room 4B")).toBe(true)
    for (const place of ["Zoom", "Google Meet", "https://meet.google.com/abc", "Microsoft Teams Meeting", "Phone call", "TBD", "N/A", "n/a", undefined, " "]) expect(drivable(place)).toBe(false)
  })

  it("names who the meeting is with", () => {
    expect(withWhom([{ name: "Priya Raman" }])).toBe("Priya")
    expect(withWhom([{ name: "Priya Raman" }, { name: "Sam Lee" }])).toBe("Priya and Sam")
    expect(withWhom([{ name: "Priya Raman" }, { name: "Sam Lee" }, { name: "Alex" }, { name: "Lena Park" }])).toBe("Priya, Sam and 2 others")
    expect(withWhom([{ name: "maya@studio.test" }, { name: "priya.shah@studio.test" }, { name: "j2@studio.test" }])).toBe("Maya, Priya and 1 other")
    expect(withWhom([{ name: "j2@studio.test" }])).toBe("j2@studio.test")
  })

  it("drops a leave-by once the event moves or becomes a call", () => {
    const dentist: CalEvent = { id: "d", calendar: "mac:home", title: "Dentist", start: at(0, 8, 45), end: at(0, 9, 30), place: "450 Sutter St" }
    const asked = { minutes: 22, leave_by: at(0, 8, 20), at: NOW, place: "450 Sutter St", start: dentist.start }
    expect(leaveFor(dentist, asked, NOW)).toEqual({ at: at(0, 8, 20), minutes: 22, travel: "22 min drive" })
    expect(leaveFor({ ...dentist, place: "Zoom" }, asked, NOW)).toBeUndefined()
    expect(leaveFor({ ...dentist, start: at(0, 16), end: at(0, 17) }, asked, NOW)).toBeUndefined()
    expect(leaveFor({ ...dentist, place: "1 Market St" }, asked, NOW)).toBeUndefined()
    expect(leaveFor(dentist, asked, at(0, 8, 50))).toBeUndefined()
  })

  it("asks the Mac for the drive and keeps its leave-by by event", () => {
    let push: (message: Inbound) => void = () => {}
    const outbound: Outbound[] = []
    const bridge: Bridge = { send: (message) => outbound.push(message), subscribe: (listener) => { push = listener; return () => {} } }
    const client = new RemyClient(bridge)
    client.start()
    const dentist: CalEvent = { id: "mac:dentist", calendar: "mac:home", title: "Dentist", start: at(0, 8, 45), end: at(0, 9, 30), place: "450 Sutter St" }
    client.loadTravel({ ...dentist, place: undefined })
    expect(outbound.some((m) => m.type === "travel.get")).toBe(false)
    client.loadTravel(dentist)
    expect(outbound.at(-1)).toMatchObject({ type: "travel.get", event: "mac:dentist", place: "450 Sutter St", start: dentist.start })
    push({ type: "travel", id: outbound.at(-1)!.id, event: "mac:dentist", minutes: 22, leave_by: at(0, 8, 20), mode: "drive" })
    expect(client.state.travel["mac:dentist"]).toMatchObject({ minutes: 22, leave_by: at(0, 8, 20), place: "450 Sutter St", start: dentist.start })
    push({ type: "travel", event: "mac:dentist", unavailable: "location" })
    expect(client.state.travel["mac:dentist"].leave_by).toBeUndefined()
  })

  it("the preview's dentist leaves at 8:20 for a 22 minute drive", async () => {
    const brain = new MockBrain()
    const got: Inbound[] = []
    brain.subscribe((m) => got.push(m))
    await brain.send({ type: "travel.get", id: "t", event: "mac:dentist", place: "Bright Smile Dental, 450 Sutter St", start: at(0, 8, 45) })
    await brain.send({ type: "travel.get", id: "z", event: "std", place: "Somewhere unknown", start: at(0, 9, 30) })
    vi.advanceTimersByTime(500)
    expect(got.find((m) => m.type === "travel" && m.id === "t")).toMatchObject({ minutes: 22, leave_by: at(0, 8, 20) })
    expect(got.find((m) => m.type === "travel" && m.id === "z")).toMatchObject({ unavailable: "place" })
  })
})

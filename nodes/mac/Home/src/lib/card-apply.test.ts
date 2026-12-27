import { describe, expect, it, vi } from "vitest"
import { RemyClient } from "@/bridge/client"
import type { CalendarSource, Inbound, Outbound, TaskList, TypedCard } from "@/bridge/types"
import { afterUndo, applyCard, cardRef, destinations, loadExact, pickCalendar, pickList, sameTask, saveExact, undoCard, UNDO_MS } from "./card-apply"

const cal = (id: string, source: string, extra: Partial<CalendarSource> = {}): CalendarSource => ({ id, name: id, source, color: "#000", writable: true, shown: true, ...extra })
const list = (id: string, source: string, extra: Partial<TaskList> = {}): TaskList => ({ id, name: id, source, writable: true, ...extra })
const card: TypedCard = {
  version: 1, type: "trip", title: "Flight to SFO, Fri 7:05 am", facts: [], sources: ["gmail:a"], ends_at: 0,
  steps: [
    { id: "flights", kind: "event", label: "Add 2 flights", checked: true, events: [{ title: "Flight AC 563", start: 1, end: 2 }, { title: "Flight AC 568", start: 3, end: 4 }] },
    { id: "checkin", kind: "task", label: "Check-in reminder", checked: true, task: { title: "Check in for AC 563", due: 10 } },
    { id: "pack", kind: "task", label: "Packing list", checked: true, task: { title: "Pack for San Francisco", due: 20, notes: "• Passport" } },
    { id: "docs", kind: "task", label: "Documents", checked: false, task: { title: "Check travel documents", due: 30 } },
  ],
}

function fake(answer: (message: Record<string, any>) => Inbound | undefined) {
  const sent: Record<string, any>[] = []
  return { sent, cardWrite: async (message: Record<string, any>) => { sent.push(message); return answer(message) } }
}

describe("where a card's items go (KAR-319)", () => {
  it("uses the Mac's default calendar first, and Remy's own only when nothing of his is writable", () => {
    expect(pickCalendar([cal("remy", "remy"), cal("google:me", "googlecalendar"), cal("mac:work", "mac"), cal("mac:home", "mac", { default: true })])?.id).toBe("mac:home")
    expect(pickCalendar([cal("remy", "remy"), cal("google:me", "googlecalendar"), cal("mac:family", "mac", { writable: false, default: true })])?.id).toBe("google:me")
    expect(pickCalendar([cal("remy", "remy"), cal("mac:family", "mac", { writable: false })])?.id).toBe("remy")
    expect(pickCalendar([])).toBeUndefined()
  })
  it("uses the Mac's default Reminders list, never a work tracker", () => {
    expect(pickList([list("linear:me", "linear"), list("todoist:inbox", "todoist"), list("mac:groceries", "mac"), list("mac:reminders", "mac", { default: true })])?.id).toBe("mac:reminders")
    expect(pickList([list("linear:me", "linear"), list("remy", "remy")])?.id).toBe("remy")
  })
})

describe("one yes", () => {
  it("adds only the checked steps, each verified by its answer, and skips a to-do that's already there", async () => {
    let n = 0
    const client = fake((m) => ({ type: "ok", id: "x", made: { id: "mac:" + m.type + (++n), activity: "mac-" + n, verified: true, undo: true } }))
    const done = await applyCard(client as never, "s1", card, new Set(["flights", "checkin", "pack"]), {
      calendars: [cal("remy", "remy"), cal("mac:home", "mac", { default: true })], lists: [list("mac:reminders", "mac", { default: true })],
      tasks: [{ id: "mac:t9", list: "mac:reminders", title: "check in for AC 563 ", due: 10 }],
    }, 1000)
    expect(client.sent.map((m) => [m.type, m.event?.calendar ?? m.task?.list, m.dedupe])).toEqual([
      ["calendar.create", "mac:home", true], ["calendar.create", "mac:home", true], ["tasks.create", "mac:reminders", true],
    ])
    expect(client.sent[2].task).toMatchObject({ title: "Pack for San Francisco", due: 20, notes: "• Passport", alert: true })
    expect(done.steps.map((s) => s.made.map((m) => [m.existing ?? false, m.undo]))).toEqual([[[false, true], [false, true]], [[true, false]], [[false, true]]])
  })

  it("records a refused step and carries on with the rest", async () => {
    const client = fake((m) => m.type === "calendar.create" ? { type: "error", id: "x", error: "Calendar didn't save it." } : { type: "tasks", id: "x", lists: [], tasks: [], made: { activity: "act-1", verified: true, undo: true } })
    const done = await applyCard(client as never, "s1", card, new Set(["flights", "pack"]), { calendars: [cal("remy", "remy")], lists: [list("remy", "remy")], tasks: [] })
    expect(done.steps[0]).toMatchObject({ error: "Calendar didn't save it.", made: [] })
    expect(done.steps[1].made).toEqual([{ part: "brain", kind: "task", id: "act-1", title: "Pack for San Francisco", verified: true, undo: true }])
    expect(client.sent).toHaveLength(2)
  })

  it.each(["calendar", "list"])("holds both checked steps without a writable %s", async (missing) => {
    const client = fake(() => undefined)
    const done = await applyCard(client as never, "s1", card, new Set(["flights", "pack"]), {
      calendars: [cal("home", "remy", { writable: missing !== "calendar" })],
      lists: [list("reminders", "remy", { writable: missing !== "list" })], tasks: [],
    })
    expect(client.sent).toEqual([])
    expect(done.steps).toHaveLength(2)
    expect(done.steps.every((step) => step.error && !step.made.length)).toBe(true)
  })

  it.each([
    { connection: "offline", stale: {} },
    { connection: "connecting", stale: {} },
    { connection: "online", stale: { tasks: 0 } },
    { connection: "online", stale: { calendar: 0 } },
  ])("preflights both steps even on direct apply with %o", async (state) => {
    const client = fake(() => undefined)
    const progress = vi.fn()
    const done = await applyCard({ ...client, state } as never, "s1", card, new Set(["flights", "pack"]), {
      calendars: [cal("mac:home", "mac")], lists: [list("remote", "remy")], tasks: [],
    }, 1000, { progress })
    expect(client.sent).toEqual([])
    expect(progress).not.toHaveBeenCalled()
    expect(done.steps.map((step) => step.error)).toEqual([expect.any(String), expect.any(String)])
  })

  it("never writes when there is nowhere to put it", async () => {
    const client = fake(() => undefined)
    const done = await applyCard(client as never, "s1", card, new Set(["flights", "pack"]), { calendars: [cal("mac:family", "mac", { writable: false })], lists: [], tasks: [] })
    expect(client.sent).toEqual([])
    expect(done.steps.map((s) => s.error)).toEqual(["No calendar Remy can add to.", "No reminders list Remy can add to."])
  })
})

describe("Undo", () => {
  const applied = { suggestion: "s1", at: 1000, steps: [
    { step: "flights", label: "", made: [{ part: "mac" as const, kind: "event" as const, id: "mac-e1", title: "", undo: true }, { part: "mac" as const, kind: "event" as const, id: "mac-e0", title: "", existing: true, undo: false }] },
    { step: "checkin", label: "", made: [{ part: "mac" as const, kind: "task" as const, id: "mac-t1", title: "", undo: true }] },
    { step: "pack", label: "", made: [{ part: "brain" as const, kind: "task" as const, id: "act-1", title: "", undo: true }] },
  ] }

  it("removes exactly what the yes added, not what was already there", async () => {
    const client = fake((m) => ({ type: "undone", id: "x", undone: m.activities, failed: [] }))
    expect(await undoCard(client as never, applied, 2000)).toEqual({ undone: 3, failed: 0, removed: ["mac-e1", "mac-t1", "act-1"] })
    expect(client.sent).toEqual([{ type: "undo", activities: ["mac-e1", "mac-t1"] }, { type: "activity.undo", activities: ["act-1"] }])
  })

  it("does nothing after a day", async () => {
    const client = fake(() => ({ type: "ok", id: "x" }))
    expect(await undoCard(client as never, applied, 1000 + UNDO_MS)).toEqual({ undone: 0, failed: 0, removed: [] })
    expect(client.sent).toEqual([])
  })

  it("counts what didn't come back as failed", async () => {
    const client = fake((m) => m.type === "activity.undo" ? { type: "undone", id: "x", undone: [], failed: m.activities } : undefined)
    expect(await undoCard(client as never, applied, 2000)).toEqual({ undone: 0, failed: 3, removed: [] })
  })

  it("keeps Undo for what a partial Undo couldn't remove, and only retries that", async () => {
    const first = fake((m) => m.type === "undo" ? { type: "undone", id: "x", undone: ["mac-e1"], failed: ["mac-t1"] } : { type: "undone", id: "x", undone: m.activities, failed: [] })
    const result = await undoCard(first as never, applied, 2000)
    expect(result).toEqual({ undone: 2, failed: 1, removed: ["mac-e1", "act-1"] })
    const next = afterUndo(applied, result.removed)
    expect(next.steps.flatMap((s) => s.made).filter((m) => m.undo).map((m) => m.id)).toEqual(["mac-t1"])
    const retry = fake((m) => ({ type: "undone", id: "x", undone: m.activities, failed: [] }))
    expect(await undoCard(retry as never, next, 3000)).toEqual({ undone: 1, failed: 0, removed: ["mac-t1"] })
    expect(retry.sent).toEqual([{ type: "undo", activities: ["mac-t1"] }])
  })
})

describe("what a yes is bound to", () => {
  const where = { calendars: [cal("mac:home", "mac", { default: true, name: "Home" })], lists: [list("mac:reminders", "mac", { default: true, name: "Reminders" })], tasks: [] }
  const ok = (m: Record<string, any>): Inbound => ({ type: "ok", id: "x", made: { id: m.type, activity: "mac-" + (m.event?.title ?? m.task?.title), verified: true, undo: true } })

  it.each([
    { tasks: null },
    { tasks: { lists: [] } },
    { tasks: { lists: [{ ...where.lists[0], writable: false }] } },
    { tasks: { lists: [{ ...where.lists[0], id: "mac:work" }] } },
    { calendar: { calendars: [{ ...where.calendars[0], id: "mac:work" }] } },
    { calendar: { calendars: [{ ...where.calendars[0], connection_key: "other" }] } },
  ])("holds direct apply before progress when a selected destination changes: %o", async (change) => {
    const client = fake(ok)
    const progress = vi.fn()
    const state = { connection: "online", stale: {}, calendar: { calendars: where.calendars }, tasks: { lists: where.lists }, ...change }
    const done = await applyCard({ ...client, state } as never, "s1", card, new Set(["flights", "pack"]), where, 1000, { progress })
    expect(progress).not.toHaveBeenCalled()
    expect(client.sent).toEqual([])
    expect(done.steps.map((step) => step.error)).toEqual([expect.any(String), expect.any(String)])
  })

  it("accepts an equivalent live list and ignores a replacement calendar when only the task is checked", async () => {
    const client = fake(ok)
    const state = { connection: "offline", stale: {}, calendar: { calendars: [cal("mac:work", "mac")] }, tasks: { lists: [{ ...where.lists[0] }] } }
    await applyCard({ ...client, state } as never, "s1", card, new Set(["pack"]), where, 1000)
    expect(client.sent.map((m) => m.task.list)).toEqual(["mac:reminders"])
  })

  function pendingCard() {
    const sent: Outbound[] = []
    let push!: (message: Inbound) => void
    const client = new RemyClient({
      subscribe(listener) { push = listener; return () => {} },
      send(message) {
        if (message.type === "hello") return
        sent.push(message)
        if (sent.length > 1) push({ type: "error", id: message.id, error: "Unexpected write" })
      },
    })
    client.start()
    push({ type: "settings", settings: { epoch: "one", account_key: "a", apps: [], hotkey: "" } })
    push({ type: "tasks", part: "mac", lists: where.lists, tasks: [] })
    const from = new Date().setHours(0, 0, 0, 0)
    push({ type: "calendar", part: "mac", from, to: from + 3 * 86_400_000, calendars: where.calendars, events: [] })
    return { client, sent, push, reset: () => push({ type: "snapshot.clear" }) }
  }

  it("doesn't add the next checked step after a reset while the old epoch is still displayed", async () => {
    const { client, sent, reset } = pendingCard()
    const adding = applyCard(client, "s1", card, new Set(["checkin", "pack"]), where, 1000,
      { account: "one", alive: () => client.state.settings?.epoch === "one" })
    expect(sent.map((m) => m.type)).toEqual(["tasks.create"])
    reset()
    const done = await adding
    client.dispose()
    expect(sent).toHaveLength(1)
    expect(done.steps[0].error).toBeTruthy()
  })

  it("keeps the first receipt but stops a multi-event step if reset beats the next write", async () => {
    const { client, sent, push, reset } = pendingCard()
    const progress = vi.fn()
    const adding = applyCard(client, "s1", card, new Set(["flights"]), where, 1000, { account: "one", progress })
    expect(progress).toHaveBeenCalledOnce()
    push({ type: "ok", id: sent[0].id, made: { activity: "first", verified: true, undo: true } })
    reset()
    const done = await adding
    client.dispose()
    expect(sent.map((m) => m.type)).toEqual(["calendar.create"])
    expect(done.steps[0].made.map((m) => m.id)).toEqual(["first"])
    expect(progress).toHaveBeenCalledOnce()
  })

  it("doesn't send the Brain half of Undo if Home resets during the Mac half", async () => {
    const { client, sent, reset } = pendingCard()
    const made = (["mac", "brain"] as const).map((part) => ({ part, kind: "task" as const, id: part, title: "", undo: true }))
    const undoing = undoCard(client, { account: "one", suggestion: "s1", at: 1000, steps: [{ step: "pack", label: "", made }] }, 2000, "one")
    expect(sent.map((m) => m.type)).toEqual(["undo"])
    reset()
    const result = await undoing
    client.dispose()
    expect(sent).toHaveLength(1)
    expect(result).toEqual({ undone: 0, failed: 2, removed: [] })
  })

  it("names the calendar and list before the tap, only for what is checked", () => {
    expect(destinations(card, new Set(["flights", "pack"]), where)).toEqual(["Home calendar", "Reminders list"])
    expect(destinations(card, new Set(["pack"]), where)).toEqual(["Reminders list"])
  })

  it("writes nothing more once the Home account changes, and keeps what already landed", async () => {
    let account = "home-a"
    const client = fake((m) => { account = "home-b"; return ok(m) })
    const kept: number[] = []
    const done = await applyCard(client as never, "s1", card, new Set(["flights", "checkin", "pack"]), where, 1000,
      { account: "home-a", alive: () => account === "home-a", progress: (a) => kept.push(a.steps.flatMap((s) => s.made).length) })
    expect(client.sent).toHaveLength(1)
    expect(done.account).toBe("home-a")
    expect(done.steps.map((s) => [s.step, s.made.length, s.error])).toEqual([["flights", 1, "Stopped: your Remy account changed."]])
    expect(kept.at(-1)).toBe(1)
  })

  it("Undo refuses a yes given in another account", async () => {
    const client = fake((m) => ({ type: "undone", id: "x", undone: m.activities, failed: [] }))
    const applied = { suggestion: "s1", at: 1000, account: "home-a", steps: [{ step: "flights", label: "", made: [{ part: "mac" as const, kind: "event" as const, id: "mac-e1", title: "", undo: true }] }] }
    expect(await undoCard(client as never, applied, 2000, "home-b")).toMatchObject({ undone: 0, failed: 0 })
    expect(client.sent).toEqual([])
    expect(await undoCard(client as never, applied, 2000, "home-a")).toMatchObject({ undone: 1, failed: 0 })
  })
})

describe("a lost reply", () => {
  it("is never re-sent: the step says to check first, and the key and epoch let the writer answer a later repeat from its receipt", async () => {
    const client = fake(() => undefined)
    const done = await applyCard(client as never, "s1", card, new Set(["flights"]), { calendars: [cal("mac:home", "mac", { default: true })], lists: [], tasks: [] }, 1000, { account: "epoch-a", alive: () => true })
    expect(client.sent.map((m) => [m.key, m.epoch, m.dedupe])).toEqual([["s1:1000:flights:0", "epoch-a", true]])
    expect(done.steps[0].error).toBe("No answer yet. Check before adding it again.")
  })
})

describe("what a yes writes into a calendar or list that may be shared", () => {
  const shared: TypedCard = { ...card, steps: [
    { id: "visit", kind: "event", label: "Add", checked: true, events: [{ title: "Appointment", start: 1, end: 2, notes: "Added by Remy.", exact: { title: "Appointment with Dr. Rivera Dental", place: "12 Main St" } }] },
    { id: "bill", kind: "task", label: "Add", checked: true, task: { title: "Pay Xfinity bill", due: 5, notes: "Due Thu", exact: { title: "Pay Xfinity bill, $48.00", notes: "Due Thu\nhttps://mail.google.com/x" } } },
  ] }
  const where = { calendars: [cal("mac:home", "mac", { default: true })], lists: [list("mac:reminders", "mac", { default: true })], tasks: [] }
  const ok = (): Inbound => ({ type: "ok", id: "x", made: { activity: "mac-1", verified: true, undo: true } })

  it("leaves out places, amounts, email links and provider names unless the person includes them", async () => {
    const plain = fake(ok)
    await applyCard(plain as never, "s1", shared, new Set(["visit", "bill"]), where, 1000)
    expect(plain.sent.map((m) => m.event ?? m.task)).toEqual([
      { title: "Appointment", start: 1, end: 2, notes: expect.stringMatching(/^Added by Remy\.\nRemy ref [0-9a-f]{6}$/), calendar: "mac:home" },
      { list: "mac:reminders", title: "Pay Xfinity bill", due: 5, notes: expect.stringMatching(/^Due Thu\nRemy ref [0-9a-f]{6}$/), alert: true },
    ])
    const exact = fake(ok)
    await applyCard(exact as never, "s1", shared, new Set(["visit", "bill"]), where, 1000, { exact: true })
    expect(exact.sent.map((m) => (m.event ?? m.task).title)).toEqual(["Appointment with Dr. Rivera Dental", "Pay Xfinity bill, $48.00"])
    expect(exact.sent[0].event.place).toBe("12 Main St")
    expect(exact.sent[1].task.notes).toContain("mail.google.com")
    expect(exact.sent[1].task.notes).not.toContain("Remy ref")
  })

  it("keeps two cards' generic to-dos for the same minute apart, while the same card's repeat still counts as there", () => {
    const one = cardRef("s1:bill"), other = cardRef("s2:bill")
    expect(one).not.toBe(other)
    const tasks = [{ id: "mac:t1", list: "mac:reminders", title: "Pay a bill", due: 5, notes: "Due Thu\n" + one }]
    expect(sameTask(tasks, "Pay a bill", 5, other)).toBeUndefined()
    expect(sameTask(tasks, "Pay a bill", 5, one)?.id).toBe("mac:t1")
  })

  it("marks an item by its step, not the suggestion, so a trip card regrouped under a new email still finds what it added", async () => {
    const refs = async (suggestion: string, steps = shared.steps) => {
      const client = fake(ok)
      await applyCard(client as never, suggestion, { ...shared, steps }, new Set(steps.map((s) => s.id)), where, 1000)
      return client.sent.map((m) => /Remy ref [0-9a-f]{6}/.exec((m.event ?? m.task).notes)?.[0])
    }
    const first = await refs("gmail.next:hotel-mail")
    expect(first.every(Boolean)).toBe(true)
    expect(await refs("gmail.next:flight-mail")).toEqual(first)
    const otherBill = shared.steps.map((s) => s.id === "bill" ? { ...s, id: "todo:gmail:other:5" } : s)
    expect((await refs("gmail.next:hotel-mail", otherBill))[1]).not.toBe(first[1])
  })
})

describe("the include-details choice", () => {
  it("is remembered for this account only, and off when the account isn't known", () => {
    const kept = new Map<string, string>()
    vi.stubGlobal("localStorage", { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v) })
    saveExact("acct-a", true)
    expect(loadExact("acct-a")).toBe(true)
    expect(loadExact("acct-b")).toBe(false)
    expect(loadExact(undefined)).toBe(false)
    saveExact(undefined, true)
    expect(loadExact(undefined)).toBe(false)
    vi.unstubAllGlobals()
  })
})

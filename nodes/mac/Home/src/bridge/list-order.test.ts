import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { RemyClient } from "./client"
import type { Inbound, Outbound } from "./types"

function open() {
  let receive!: (message: Inbound) => void
  const sent: Outbound[] = []
  const client = new RemyClient({ send: (m) => sent.push(m), subscribe: (f) => { receive = f; return () => {} } })
  const read = (type: Outbound["type"]) => sent.filter((m) => m.type === type).at(-1)!.id
  const reconnect = () => {
    receive({ type: "connection", state: "offline" })
    receive({ type: "connection", state: "online" })
  }
  client.start()
  receive({ type: "connection", state: "online" })
  return { client, read, reconnect, receive, sent }
}

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

const gmail = { name: "Gmail", status: "connected", slug: "gmail" } as const
const question = { app: "gmail", title: "Meeting?", id: "m", at: 1, kind: "reply" } as const

it("keeps both the Gmail connection and the question pushed while older reads are pending", () => {
  const { client, read, receive } = open()
  const apps = read("apps.list")
  const feed = read("feed.get")
  receive({ type: "apps", apps: [gmail] })
  receive({ type: "feed", items: [question] })
  receive({ type: "feed", id: feed, items: [] })
  receive({ type: "apps", id: apps, apps: [] })
  expect(client.state).toMatchObject({ apps: [gmail], feed: [question] })
  client.refreshFeed()
  client.loadApps()
  receive({ type: "feed", id: read("feed.get"), items: [] })
  receive({ type: "apps", id: read("apps.list"), apps: [] })
  expect(client.state).toMatchObject({ apps: [], feed: [] })
})

it("ignores superseded app reads and errors on reconnect, not the current empty response", () => {
  const { client, read, reconnect, receive } = open()
  const old = read("apps.list")
  reconnect()
  const current = read("apps.list")
  receive({ type: "apps", id: current, apps: [gmail] })
  receive({ type: "apps", id: old, apps: [] })
  receive({ type: "error", id: old, error: "Expired" })
  expect(client.state.apps).toEqual([gmail])
  expect(client.state.errors).toEqual({})
  client.loadApps()
  receive({ type: "apps", id: read("apps.list"), apps: [] })
  expect(client.state.apps).toEqual([])
})

it.each(["tasks", "calendar"] as const)("keeps both %s halves in either order across reconnect", (type) => {
  const { client, read, receive, reconnect } = open()
  const request = () => read(type === "tasks" ? "tasks.get" : "calendar.get")
  const { from, to } = client.state.calendar!
  const push = (part: "mac" | "brain", id?: string, empty = false) => {
    if (type === "tasks") receive({ type, id, part, lists: [], tasks: empty ? [] : [{ id: part, title: part, done: false, list: part }] })
    else receive({ type, id, part, from, to, calendars: [], events: empty ? [] : [{ id: part, title: part, start: from, end: to, calendar: part }] })
  }
  const ids = () => (type === "tasks" ? client.state.tasks!.tasks : client.state.calendar!.events).map((v) => v.id)
  const old = request()
  reconnect()
  const current = request()
  push("brain", current)
  push("mac", current)
  push("brain", old, true)
  push("mac", old, true)
  expect(ids()).toEqual(["mac", "brain"])
  reconnect()
  const pending = request()
  push("mac")
  push("mac", pending, true)
  push("brain", pending, true)
  expect(ids()).toEqual(["mac"])
  reconnect()
  push("brain")
  push("mac", request(), true)
  push("brain", request(), true)
  expect(ids()).toEqual(["brain"])
})

it("doesn't let a read preceding a confirmed completion undo it", () => {
  const { client, read, receive } = open()
  const before = read("tasks.get")
  const task = { id: "t", title: "Check in", done: true, list: "work" }
  client.completeTask(task.id, true)
  receive({ type: "tasks", id: read("tasks.complete"), tasks: [task], lists: [] })
  receive({ type: "tasks", id: before, tasks: [{ ...task, done: false }], lists: [] })
  expect(client.state.tasks?.tasks).toEqual([task])
})

it("discards an old Home's load errors, not the current Retry error", () => {
  const { client, read, receive } = open()
  const old = read("feed.get")
  receive({ type: "snapshot.clear" })
  receive({ type: "settings", settings: { epoch: "next", account_key: "b", apps: [], hotkey: "" } })
  receive({ type: "feed", id: read("feed.get"), items: [question] })
  receive({ type: "error", id: old, error: "Previous account" })
  expect(client.state.errors).toEqual({})
  client.refreshFeed()
  receive({ type: "error", id: read("feed.get"), error: "Current error" })
  expect(client.state.errors).toEqual({ "load-feed": "Current error" })
})

it("doesn't mix a saved Mac half or an obsolete list reply into the next Home", () => {
  const { client, read, receive } = open()
  const oldTasks = read("tasks.get")
  const oldApps = read("apps.list")
  const oldSuggestions = read("suggestions.get")
  receive({ type: "snapshot.clear" })
  receive({ type: "settings", settings: { epoch: "next", account_key: "b", apps: [], hotkey: "" } })
  receive({ type: "apps", id: read("apps.list"), apps: [gmail] })
  receive({ type: "apps", id: oldApps, apps: [] })
  receive({ type: "tasks", part: "mac", id: oldTasks, lists: [], tasks: [] })
  receive({ type: "suggestions", id: oldSuggestions, suggestions: [] })
  expect(client.state.apps).toEqual([gmail])
  expect(client.state.tasks).toBeNull()
  expect(client.state.macFresh.tasks).toBeUndefined()
  expect(read("suggestions.get")).not.toBe(oldSuggestions)
})

it("reloads devices at sign-in without carrying over link permission, code or reads", () => {
  const { client, read, receive, sent } = open()
  receive({ type: "features", types: ["devices.link"] })
  client.linkDevice()
  const previous = read("devices.list")
  const link = read("devices.link")
  receive({ type: "snapshot.clear" })
  receive({ type: "settings", settings: { epoch: "next", account_key: "b", apps: [], hotkey: "" } })
  receive({ type: "devices", id: previous, devices: [] })
  receive({ type: "devices.link", id: link, code: "ABC123", url: "https://example.invalid/mock" })
  expect(client.state.devices).toBeNull()
  expect(client.state.deviceCode).toBeNull()
  client.linkDevice()
  expect(sent.filter((m) => m.type === "devices.link")).toHaveLength(1)
  expect(read("devices.list")).not.toBe(previous)
  receive({ type: "devices", id: read("devices.list"), devices: [] })
  expect(client.state.devices).toEqual([])
  receive({ type: "features", types: ["devices.link"] })
  client.linkDevice()
  expect(read("devices.link")).not.toBe(link)
})

it("doesn't retire a full read on a receipt or a partial push", () => {
  const { client, read, receive } = open()
  const feed = read("feed.get")
  const tasks = read("tasks.get")
  receive({ type: "feed", sent: [] })
  receive({ type: "tasks", tasks: [] } as unknown as Inbound)
  receive({ type: "feed", id: feed, items: [question] })
  receive({ type: "tasks", id: tasks, tasks: [], lists: [{ id: "list", name: "List", source: "remy", writable: true }] })
  expect(client.state.feed).toEqual([question])
  expect(client.state.tasks?.lists).toHaveLength(1)
})

it("settles a send after a newer push without reverting the rest of the queue", async () => {
  const { client, read, receive } = open()
  receive({ type: "feed", items: [question] })
  receive({ type: "features", types: ["gmail.review.v1"] })
  const checking = client.reviewReply({ item: question.id, text: "Yes", seen: [] })
  receive({ type: "feed.review", id: read("feed.review"), review: { ticket: crypto.randomUUID(), from: "me@example.test", to: ["dana@example.test"], messages: [{ id: "q1", from: "dana@example.test", at: 1, sent: false, text: "Lunch?" }] } })
  const sending = client.sendReplies([{ item: question.id, text: "Yes" }], "send", [await checking])
  const next = { ...question, id: "next" }
  receive({ type: "feed", items: [question, next] })
  receive({ type: "feed", id: read("feed.submit"), sent: [question.id], items: [] })
  expect((await sending)?.sent).toEqual([question.id])
  expect(client.state.feed).toEqual([next])
})

it("keeps a newer task result when an earlier change replies last", () => {
  const { client, read, receive } = open()
  const task = { id: "t", title: "Check in", done: true, list: "work" }
  client.completeTask(task.id, true)
  const old = read("tasks.complete")
  client.completeTask("another", true)
  const current = read("tasks.complete")
  receive({ type: "tasks", id: current, tasks: [task, { ...task, id: "another" }], lists: [] })
  receive({ type: "tasks", id: old, tasks: [task], lists: [] })
  expect(client.state.tasks?.tasks.map((t) => t.id)).toEqual(["t", "another"])
  vi.advanceTimersByTime(16_000)
  expect(client.state.errors).not.toHaveProperty("task-complete-t")
})

it("rechecks after a slow completion without replaying either change", () => {
  const { client, read, receive, sent } = open()
  const a = { id: "a", title: "Mail", done: true, list: "work" }
  const b = { ...a, id: "b", title: "File" }
  const previous = read("tasks.get")
  client.completeTask("a", true)
  const slow = read("tasks.complete")
  client.completeTask("b", true)
  receive({ type: "tasks", id: read("tasks.complete"), tasks: [{ ...a, done: false }, b], lists: [] })
  receive({ type: "tasks", id: slow, tasks: [a, b], lists: [] })
  expect(read("tasks.get")).not.toBe(previous)
  receive({ type: "tasks", id: read("tasks.get"), tasks: [a, b], lists: [] })
  expect(client.state.tasks?.tasks).toEqual([a, b])
  expect(sent.filter((m) => m.type === "tasks.complete")).toHaveLength(2)
})

it("rechecks a draft that completed after a focus refresh without drafting again", async () => {
  const { client, read, receive, sent } = open()
  receive({ type: "feed", items: [question] })
  const draft = client.write({ type: "feed.draft", items: [question.id], explicit: true }, "draft", "feed")
  client.refreshFeed()
  const refresh = read("feed.get")
  receive({ type: "feed", id: refresh, items: [question] })
  const items = [{ ...question, draft: "Yes" }]
  receive({ type: "feed", id: read("feed.draft"), items })
  await draft
  expect(read("feed.get")).not.toBe(refresh)
  receive({ type: "feed", id: read("feed.get"), items })
  expect(client.state.feed).toEqual(items)
  expect(sent.filter((m) => m.type === "feed.draft")).toHaveLength(1)
})

it("does not retire a newer inventory read when a disconnect answers before it", () => {
  const { client, read, receive } = open()
  const disconnect = client.send({ type: "apps.disconnect", slug: "slack" }, "settings")
  client.loadApps()
  const newer = read("apps.list")
  receive({ type: "apps", id: disconnect, apps: [] })
  receive({ type: "apps", id: newer, apps: [gmail] })
  expect(client.state.apps).toEqual([gmail])
})

it("keeps the Mac reads through another offline retry notice", () => {
  const { client, read, receive } = open()
  const { from, to } = client.state.calendar!
  receive({ type: "connection", state: "offline" })
  client.refreshTasks()
  client.refreshCalendar()
  receive({ type: "connection", state: "offline", retry_at: Date.now() + 1_000 })
  const task = { id: "mac:call", title: "Call", done: false, list: "mac:work" }
  const event = { id: "mac:review", title: "Review", start: from, end: to, calendar: "mac:work" }
  receive({ type: "tasks", part: "mac", id: read("tasks.get"), lists: [], tasks: [task] })
  receive({ type: "calendar", part: "mac", id: read("calendar.get"), from, to, calendars: [], events: [event] })
  expect(client.state.tasks?.tasks).toEqual([task])
  expect(client.state.calendar?.events).toEqual([event])
})

it("clears searchable facts and turns and retires their reads in an open page", () => {
  const { client, read, receive } = open()
  const facts = [{ id: "old", text: "Previous account", kind: "note" as const, at: 1, source: "saved" as const }]
  const turns = [{ id: "old", conversation: "mac", at: 1, who: "you", via: "typed", text: "Previous account" }] as const
  receive({ type: "memory", id: read("memory.list"), facts, learning: true })
  receive({ type: "history", id: read("history.get"), turns: [...turns], more: true })
  expect(client.state).toMatchObject({ facts, turns })
  client.loadMemory()
  client.loadHistory()
  const memory = read("memory.list")
  const history = read("history.get")
  const edit = client.send({ type: "memory.update", fact: "old", text: "Correction" }, "fact-old")
  client.searchMemory("previous")
  receive({ type: "memory", id: read("memory.list"), facts, learning: true })
  expect(client.state.memorySearch?.facts).toEqual(facts)
  receive({ type: "snapshot.clear" })
  receive({ type: "settings", settings: { epoch: "next", account_key: "b", apps: [], hotkey: "" } })
  receive({ type: "memory", id: memory, facts, learning: true })
  receive({ type: "history", id: history, turns: [...turns], more: true })
  receive({ type: "error", id: edit, error: "Couldn't save" })
  expect(client.state.errors).toEqual({})
  expect(client.state.memorySearch).toBeNull()
  expect(client.state).toMatchObject({ facts: [], turns: [], moreHistory: false, loaded: { memory: false, history: false } })
  expect(read("memory.list")).not.toBe(memory)
  expect(read("history.get")).not.toBe(history)
})

it("keeps a newer Mac read when the calendar visibility change answers first", () => {
  const { client, read, receive } = open()
  const { from, to } = client.state.calendar!
  const show = client.send({ type: "calendar.show", calendar: "mac:work", shown: true }, "calendar")
  client.refreshCalendar()
  const id = read("calendar.get")
  const event = { id: "mac:review", title: "Review", start: from, end: to, calendar: "mac:work" }
  receive({ type: "calendar", part: "mac", id: show, from, to, calendars: [], events: [] })
  receive({ type: "calendar", part: "mac", id, from, to, calendars: [], events: [event] })
  receive({ type: "calendar", part: "brain", id, from, to, calendars: [], events: [] })
  expect(client.state.calendar).toMatchObject({ events: [event], loading: false })
})

it("retires direct feed errors and muted senders with their Home, not current answers", () => {
  const { client, receive } = open()
  const accept = () => client.send({ type: "feed.act", action: "rsvp", item: "old", answer: "yes" }, "feed-old")
  const unmute = () => client.send({ type: "feed.unmute", sender: "sender", app: "gmail" }, "settings")
  const old = [accept(), unmute()]
  const muted = [client.send({ type: "feed.mutes" }), unmute()]
  const senders = [{ app: "gmail", id: "sender", name: "Sender" }]
  receive({ type: "snapshot.clear" })
  receive({ type: "settings", settings: { epoch: "next", account_key: "b", apps: [], hotkey: "" } })
  for (const id of old) receive({ type: "error", id, error: "Old error" })
  for (const id of muted) receive({ type: "feed.mutes", id, senders })
  expect(client.state).toMatchObject({ errors: {}, mutes: [] })
  expect(client.state.errors.global).toBeUndefined()
  receive({ type: "error", id: accept(), error: "Check the invite" })
  receive({ type: "error", id: unmute(), error: "Still muted" })
  receive({ type: "feed.mutes", id: client.send({ type: "feed.mutes" }), senders })
  expect(client.state.errors).toEqual({ "feed-old": "Check the invite", settings: "Still muted" })
  expect(client.state.mutes).toEqual(senders)
})

it("keeps Unmute pending for its feed or error after the mute list", () => {
  const { client, receive } = open()
  const unmute = () => {
    const id = client.send({ type: "feed.unmute", app: "gmail", sender: "sender" }, "settings")
    receive({ type: "feed.mutes", id, senders: [] })
    return id
  }
  receive({ type: "feed", id: unmute(), items: [question] })
  receive({ type: "error", id: unmute(), error: "Could not reload" })
  expect.soft(client.state.feed).toEqual([question])
  expect(client.state.errors).toEqual({ settings: "Could not reload" })
})

it.each(["write", "send"] as const)("shows or rechecks a feed action that succeeds after its timeout (%s)", async (via) => {
  const { client, read, receive, sent } = open()
  const next = { ...question, id: "next" }
  receive({ type: "feed", items: [question, next] })
  const done = (item: string) => via === "write"
    ? void client.write({ type: "feed.act", item, action: "done" }, `feed-${item}`, "feed")
    : void client.send({ type: "feed.act", item, action: "rsvp", answer: "yes" }, `feed-${item}`)
  done(question.id)
  const slow = read("feed.act")
  vi.advanceTimersByTime(16_000)
  receive({ type: "feed", id: slow, items: [next] })
  expect(client.state.feed).toEqual([next])
  done(next.id)
  const later = read("feed.act")
  vi.advanceTimersByTime(16_000)
  const third = { ...question, id: "third" }
  receive({ type: "feed", items: [next, third] })
  const reads = sent.filter((m) => m.type === "feed.get").length
  receive({ type: "feed", id: later, items: [] })
  expect(client.state.feed).toEqual([next, third])
  expect(sent.filter((m) => m.type === "feed.get")).toHaveLength(reads + 1)
  expect(sent.filter((m) => m.type === "feed.act")).toHaveLength(2)
})

it("keeps a timed-out Unmute ordered through its mute list so its feed still lands", () => {
  const { client, receive } = open()
  const id = client.send({ type: "feed.unmute", app: "gmail", sender: "sender" }, "settings")
  vi.advanceTimersByTime(16_000)
  receive({ type: "feed.mutes", id, senders: [] })
  receive({ type: "feed", id, items: [question] })
  expect(client.state.feed).toEqual([question])
})

it("shows or rechecks a task creation that succeeds after its 15-second timeout", () => {
  const { client, read, receive, sent } = open()
  const task = { id: "new", title: "Call", done: false, list: "todoist" }
  const add = () => client.send({ type: "tasks.create", task: { title: "Call", list: "todoist" } }, "tasks-add")
  const slow = add()
  vi.advanceTimersByTime(16_000)
  receive({ type: "tasks", id: slow, tasks: [task], lists: [] })
  expect(client.state.tasks?.tasks).toEqual([task])
  const later = add()
  vi.advanceTimersByTime(16_000)
  client.refreshTasks()
  const refresh = read("tasks.get")
  receive({ type: "tasks", id: refresh, tasks: [task], lists: [] })
  receive({ type: "tasks", id: later, tasks: [task, { ...task, id: "second" }], lists: [] })
  expect(read("tasks.get")).not.toBe(refresh)
  expect(sent.filter((m) => m.type === "tasks.create")).toHaveLength(2)
})

it("retires suggestion and task changes before a new Home reuses their targets", async () => {
  const { client, read, receive } = open()
  const accept = () => client.write({ type: "suggestion.act", suggestion: "offer", action: "accept" }, "suggestion-offer", "suggestions")
  const add = () => client.send({ type: "tasks.create", task: { title: "Call", list: "work" } }, "tasks-add")
  const previous = accept()
  const oldSuggestion = read("suggestion.act")
  const oldTask = add()
  receive({ type: "snapshot.clear" })
  receive({ type: "settings", settings: { epoch: "next", account_key: "b", apps: [], hotkey: "" } })
  const current = accept()
  const suggestion = read("suggestion.act")
  const task = add()
  receive({ type: "error", id: oldSuggestion, error: "Private old Home error" })
  receive({ type: "error", id: oldTask, error: "Private old task" })
  expect(await previous).toBeUndefined()
  expect(client.state.errors).toEqual({})
  expect(client.state.writing["suggestion-offer"]).toBe(true)
  receive({ type: "error", id: suggestion, error: "Current suggestion" })
  receive({ type: "error", id: task, error: "Current task" })
  await current
  expect(client.state.errors).toEqual({ "suggestion-offer": "Current suggestion", "tasks-add": "Current task" })
})

it("drops a prior Home’s composer and confirmation without replaying its search", async () => {
  const { client, read, receive } = open()
  client.setComposerDraft("Private prompt")
  const sent = client.submitDraft()
  const request = read("request")
  const lookup = client.send({ type: "catchup.get", suggestion: "offer" }, "catchup-offer")
  receive({ type: "confirm", id: "delete", prompt: "Remove?", kind: "delete", expires_at: Date.now() + 60_000 })
  expect(client.state.confirms).toHaveLength(1)
  receive({ type: "snapshot.clear" })
  expect.soft(client.state.composerDraft).toBe("")
  client.setComposerDraft("New prompt")
  receive({ type: "catchup", id: lookup, suggestion: "offer", summary: "Private notes", rows: [] })
  receive({ type: "error", id: request, error: "Private old request" })
  await sent
  expect(client.state.confirms).toEqual([])
  expect(client.state.errors).toEqual({})
  expect(client.state.catchups).toEqual({})
  expect(client.state.composerDraft).toBe("New prompt")
})

it("never routes an old confirmation error to Chat after reset", () => {
  const { client, receive } = open()
  const decline = (id: string) => {
    receive({ type: "confirm", id, kind: "send", prompt: "Send?", expires_at: Date.now() + 60_000 })
    client.answerConfirm(id, false)
  }
  decline("abc")
  vi.advanceTimersByTime(16_000)
  decline("pending")
  receive({ type: "snapshot.clear" })
  receive({ type: "settings", settings: { epoch: "next", account_key: "b", apps: [], hotkey: "" } })
  receive({ type: "error", id: "abc", error: "confirmation_changed" })
  receive({ type: "error", id: "pending", error: "confirmation_changed" })
  expect(client.state.errors).toEqual({})
  decline("current")
  receive({ type: "error", id: "current", error: "Check again" })
  expect(client.state.errors).toEqual({ "confirm-current": "Check again" })
})

const run = { type: "run", title: "Review changes", app: "Mail", device: "Mac", state: "running" } as const

it("accepts a current Home's run replay on a new page even when the old page switched Homes", async () => {
  const first = open()
  first.receive({ type: "snapshot.clear" })
  first.receive({ type: "settings", settings: { epoch: "next", account_key: "b", apps: [], hotkey: "" } })
  const submitting = first.client.submitDraft("Review changes")
  const id = first.read("request")
  first.receive({ type: "ok", id })
  await submitting
  first.client.dispose()
  const next = open()
  next.receive({ ...run, id })
  expect(next.client.state.runs).toMatchObject([{ id, state: "running" }])
  next.receive({ ...run, id, state: "done" })
  expect(next.client.state.runs).toMatchObject([{ id, state: "done" }])
})

it("doesn't treat a native UUID as a generation or retain a prior run or frame", () => {
  const { client, receive } = open()
  const id = "home-12345678-ABCD-4111-8333-001122334455"
  receive({ ...run, id, frame: "old-frame" })
  expect(client.state.runs).toMatchObject([{ id }])
  receive({ type: "snapshot.clear" })
  expect(client.state.runs).toEqual([])
  receive({ ...run, id, state: "done" })
  expect(client.state.runs).toEqual([])
})

it("drops a retired page-local request's run even if the first update comes after reset", () => {
  const { client, receive, read } = open()
  client.ask("Review changes")
  const id = read("request")
  receive({ ...run, id })
  client.ask("Another run")
  const late = read("request")
  receive({ type: "snapshot.clear" })
  receive({ ...run, id, state: "stopped" })
  receive({ ...run, id: late })
  expect(client.state.runs).toEqual([])
})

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
  return { client, read, reconnect, receive }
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
  const sending = client.sendReplies([{ item: question.id, text: "Yes" }], "send")
  const next = { ...question, id: "next" }
  receive({ type: "feed", items: [question, next] })
  receive({ type: "feed", id: read("feed.send"), sent: [question.id], items: [] })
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

it("does not retire a newer inventory read when a disconnect answers before it", () => {
  const { client, read, receive } = open()
  const disconnect = client.send({ type: "apps.disconnect", slug: "slack" }, "settings")
  client.loadApps()
  const newer = read("apps.list")
  receive({ type: "apps", id: disconnect, apps: [] })
  receive({ type: "apps", id: newer, apps: [gmail] })
  expect(client.state.apps).toEqual([gmail])
})

// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { RemyClient } from "./client"
import type { FeedItem, Inbound, Outbound } from "./types"

const review: FeedItem = { id: "github:current", title: "Current review", app: "github", kind: "review", at: 1 }
const reply: FeedItem = { id: "mail", title: "Lunch?", app: "gmail", kind: "reply", at: 1 }
const settings = (epoch: string, account_key: string): Inbound => ({ type: "settings", settings: { epoch, account_key, hotkey: "", apps: [] } })

function open() {
  let push!: (message: Inbound) => void
  const sent: Outbound[] = []
  const client = new RemyClient({ send: (m) => sent.push(m), subscribe: (listener) => { push = listener; return () => {} } })
  const read = () => sent.filter((m) => m.type === "feed.get").at(-1)!.id
  client.start()
  push({ type: "connection", state: "online" })
  return { client, push, read, sent }
}

beforeEach(() => {
  vi.useFakeTimers()
  localStorage.clear()
})
afterEach(() => vi.useRealTimers())

it("keeps the new account's queue and partial sources when an older Home replies late", () => {
  const { client, push, read } = open()
  push(settings("first", "a"))
  const old = read()
  push({ type: "snapshot.clear" })
  push(settings("second", "b"))
  push({ type: "connection", state: "offline" })
  push({ type: "connection", state: "online" })
  expect(read()).not.toBe(old)
  push({ type: "feed", id: read(), items: [review], partial: ["slack"] })
  push({ type: "feed", id: old, items: [] })
  expect(client.state.feed).toEqual([review])
  expect(client.state.partial).toEqual(["slack"])
  push({ type: "feed", items: [] })
  expect(client.state.feed).toEqual([])
})

it.each([
  ["snapshot reset", { type: "snapshot.clear" } as const],
  ["new epoch", settings("second", "a")],
  ["new account key", settings("first", "b")],
])("retires the old read before reconnect: %s", (_, boundary) => {
  const { client, push, read } = open()
  push(settings("first", "a"))
  const old = read()
  push(boundary)
  push({ type: "feed", id: old, items: [review] })
  expect(client.state.feed).toEqual([])
  expect(client.state.loaded.feed).toBe(false)
  if (boundary.type === "snapshot.clear") {
    expect(read()).toBe(old)
    push(settings("first", "a"))
  }
  expect(read()).not.toBe(old)
  push({ type: "feed", id: read(), items: [review] })
  expect(client.state.feed).toEqual([review])
})

it("waits through sign-out and refreshes exactly once on a signed-in Home without reconnecting", () => {
  const { client, push, read, sent } = open()
  push(settings("first", ""))
  const old = read()
  push({ type: "snapshot.clear" })
  push(settings("second", ""))
  expect(read()).toBe(old)
  push(settings("second", "b"))
  const current = read()
  expect(current).not.toBe(old)
  push({ type: "feed", id: current, items: [review] })
  push({ type: "feed", id: old, items: [] })
  push(settings("second", "b"))
  expect(sent.filter((m) => m.type === "feed.get")).toHaveLength(2)
  expect(client.state.feed).toEqual([review])
})

it("doesn't release saved actions or queued drafts on a canceled read or a receipt", () => {
  const first = open()
  first.push({ type: "feed", items: [reply] })
  vi.advanceTimersByTime(1_000)
  first.client.dispose()
  const { client, push, read, sent } = open()
  const saved = client.state.stale.feed
  expect(saved).toBeDefined()
  const old = read()
  push({ type: "connection", state: "offline" })
  push({ type: "connection", state: "online" })
  void client.write({ type: "feed.draft", items: [reply.id] }, "auto-drafts", "feed")
  push({ type: "feed", id: old, items: [reply] })
  push({ type: "feed", sent: [] })
  expect(client.state.stale.feed).toBe(saved)
  expect(sent.some((m) => m.type === "feed.draft")).toBe(false)
  push(settings("first", ""))
  push(settings("first", "a"))
  push({ type: "feed", id: read(), items: [reply] })
  expect(client.state.stale.feed).toBeUndefined()
  expect(sent.filter((m) => m.type === "feed.draft")).toHaveLength(1)
})

it("accepts the current draft result but not a replacement from a previous account's write", async () => {
  const { client, push, sent } = open()
  push({ type: "feed", items: [reply] })
  const draft = () => client.write({ type: "feed.draft", items: [reply.id] }, "draft", "feed")
  const previous = draft()
  const old = sent.at(-1)!.id
  push({ type: "snapshot.clear" })
  push({ type: "feed", items: [review, reply] })
  push({ type: "feed", id: old, items: [] })
  await previous
  expect(client.state.feed).toEqual([review, reply])
  const current = draft()
  push({ type: "feed", id: sent.at(-1)!.id, items: [] })
  expect(await current).toBeDefined()
  expect(client.state.feed).toEqual([])
})

it("reconciles a late send receipt without rolling back a newer queue", async () => {
  const { client, push, sent } = open()
  push({ type: "feed", items: [reply] })
  const sending = client.sendReplies([{ item: reply.id, text: "Yes" }], "send")
  const id = sent.at(-1)!.id
  vi.advanceTimersByTime(75_000)
  expect(await sending).toBeUndefined()
  push({ type: "feed", items: [review, reply] })
  push({ type: "feed", id, items: [], sent: [reply.id] })
  expect(client.state.feed).toEqual([review])
})

it.each(["pending", "timed out", "confirmed"])("isolates a %s send when both Homes have the same mention", async (status) => {
  const { client, push, sent } = open()
  const mention = { ...reply, app: "slack", id: "slack:channel:123" }
  push({ type: "feed", items: [mention] })
  client.setReplyDraft(mention.id, "First draft")
  const sending = client.sendReplies([{ item: mention.id, text: "First draft" }], "send")
  const id = sent.at(-1)!.id
  if (status === "timed out") vi.advanceTimersByTime(75_000)
  if (status === "confirmed") push({ type: "feed", id, sent: [mention.id] })
  push({ type: "snapshot.clear" })
  push({ type: "feed", items: [mention] })
  expect(client.state.feed).toEqual([mention])
  expect(client.state.replyEdits).toEqual({})
  client.setReplyDraft(mention.id, "Second draft")
  push({ type: "feed", id, sent: [mention.id] })
  await sending
  expect(client.state.feed).toEqual([mention])
  expect(client.state.replyEdits[mention.id]).toBe("Second draft")
  push({ type: "feed", items: [mention] })
  expect(client.state.feed).toEqual([mention])
})

it("keeps the current read when only the Home display label changes", () => {
  const { client, push, read } = open()
  const rename = (name: string) => push({ type: "settings", settings: {
    epoch: "first", account_key: "a", hotkey: "", apps: [], account: { name, home: `${name}'s home`, mac: "Mac" },
  } })
  rename("First")
  const id = read()
  rename("Renamed")
  push({ type: "feed", id, items: [review] })
  expect(client.state.feed).toEqual([review])
})

it("retires outstanding detail reads even when both Homes show the same item", () => {
  const { client, push, sent } = open()
  push({ type: "feed", items: [reply] })
  client.loadFeedDetail(reply.id)
  const old = sent.at(-1)!.id
  push({ type: "snapshot.clear" })
  push({ type: "feed", items: [reply] })
  client.loadFeedDetail(reply.id)
  const current = sent.at(-1)!.id
  expect(current).not.toBe(old)
  push({ type: "feed.detail", id: old, item: { ...reply, snippet: "Previous" } })
  expect(client.state.feed).toEqual([reply])
  push({ type: "feed.detail", id: current, item: { ...reply, snippet: "Current" } })
  expect(client.state.feed[0]?.snippet).toBe("Current")
})

it("settles queued drafts on account change without requesting them for a matching new row", async () => {
  const first = open()
  first.push({ type: "feed", items: [reply] })
  vi.advanceTimersByTime(1_000)
  first.client.dispose()
  const { client, push, sent } = open()
  push(settings("first", "a"))
  const queued = client.write({ type: "feed.draft", items: [reply.id] }, "auto-drafts", "feed")
  push(settings("second", "b"))
  push({ type: "feed", items: [reply] })
  expect(sent.some((m) => m.type === "feed.draft")).toBe(false)
  expect(await queued).toBeUndefined()
})

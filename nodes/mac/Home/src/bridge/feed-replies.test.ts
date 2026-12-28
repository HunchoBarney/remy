// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { RemyClient } from "./client"
import { reviewed } from "./reply-bridge.fixture"
import type { FeedItem, Inbound, Outbound } from "./types"

const review: FeedItem = { id: "github:current", title: "Current review", app: "github", kind: "review", at: 1 }
const reply: FeedItem = { id: "mail", connection_key: "work", conversation: "t", from: { name: "Dana", handle: "dana@example.com" }, title: "Lunch?", app: "gmail", kind: "reply", at: 1 }
const settings = (epoch: string, account_key: string): Inbound => ({ type: "settings", settings: { epoch, account_key, hotkey: "", apps: [] } })

function open(auto = true) {
  let push!: (message: Inbound) => void
  const accept = reviewed((frame) => push(frame))
  const sent: Outbound[] = []
  const client = new RemyClient({ send: (m) => { sent.push(m); if (auto) accept(m) }, subscribe: (listener) => { push = listener; return () => {} } })
  const read = () => sent.filter((m) => m.type === "feed.get").at(-1)!.id
  client.start()
  push({ type: "connection", state: "online" })
  push({ type: "features", types: ["gmail.reply.once"] })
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
  await vi.dynamicImportSettled()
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

const BOX = "gmail:" + "a".repeat(64) + ":"
const card = (id: string, at: number, who = "Dana", change: Partial<FeedItem> = {}): FeedItem =>
  ({ id: BOX + id, connection_key: "work", title: "Contract", app: "gmail", kind: "reply", at, conversation: "c1", from: { name: who, handle: who.toLowerCase() + "@example.com" }, snippet: who + " " + id, ...change })
const words = (client: RemyClient, id: string) => client.state.newerMail[id]?.messages.map(({ from, text }) => [from.name, text])

it("keeps his words when someone wrote since, shows what they said, and sends on the next press", async () => {
  const { client, push, sent } = open()
  const first = card("1", 1, "Dana", { draft: "Yes" })
  push({ type: "feed", items: [first] })
  const sends = () => sent.filter((m) => m.type === "feed.commit")
  const press = () => client.sendReplies([{ item: first.id, text: client.state.replyEdits[first.id] ?? "Yes" }], "send")
  const held = press()
  await vi.dynamicImportSettled()
  expect(sends()[0].replies).toEqual([{ item: first.id, text: "Yes", route: { account: "work", thread: "c1", to: "dana@example.com", version: null }, seen: [] }])
  const newer = { seen: ["1", "2"], messages: [{ from: { name: "Priya" }, at: 2, text: "Wait", app: "gmail" }] }
  const error = "Priya wrote after you opened this, so nothing was sent"
  push({ type: "feed", id: sends()[0].id, items: [card("2", 2, "Priya")], sent: [], failed: [{ item: first.id, error, newer }] })
  await held
  expect(client.state.errors.send).toBe(error)
  expect(client.state.replyEdits[first.id]).toBe("Yes")
  expect(words(client, first.id)).toEqual([["Priya", "Wait"]])
  expect(client.state.feed.map(({ id }) => id)).toEqual([first.id, BOX + "2"])
  const again = press()
  void press()
  await vi.dynamicImportSettled()
  expect(sends()).toHaveLength(2)
  expect(sends()[1].replies).toEqual([{ item: first.id, text: "Yes", route: { account: "work", thread: "c1", to: "dana@example.com", version: null }, seen: ["1", "2"] }])
  push({ type: "feed", id: sends()[1].id, items: [], sent: [first.id] })
  await again
  expect(client.state.feed).toEqual([])
  expect(client.state.newerMail).toEqual({})
  expect(client.state.replyEdits).toEqual({})
})

it("puts on the card what its conversation says came after it, before counting that as seen", () => {
  const { client, push, sent } = open()
  const first = card("1", 1)
  push({ type: "settings", settings: { epoch: "e", account_key: "a", hotkey: "", apps: [] }, features: ["feed.detail"] } as unknown as Inbound)
  push({ type: "feed", items: [first] })
  client.setReplyDraft(first.id, "Mine")
  client.loadFeedDetail(first.id)
  const thread = [{ from: { name: "Dana" }, at: 1, text: "Lunch?", app: "gmail" }, { from: { name: "Priya" }, at: 2, text: "Wait", app: "gmail" }, { from: { name: "Kay", you: true }, at: 3, text: "One moment", app: "gmail" }]
  push({ type: "feed.detail", id: sent.filter((m) => m.type === "feed.detail").at(-1)!.id, item: { ...first, thread, seen: ["1", "2", "3"] } })
  expect(client.state.newerMail[first.id].seen).toEqual(["1", "2", "3"])
  expect(words(client, first.id)).toEqual([["Priya", "Wait"]])
})

it("keeps his words when the conversation couldn't be read, and says nothing new came", async () => {
  const { client, push, sent } = open()
  const first = card("1", 1)
  push({ type: "feed", items: [first] })
  client.setReplyDraft(first.id, "Mine")
  const held = client.sendReplies([{ item: first.id, text: "Mine" }], "send")
  await vi.dynamicImportSettled()
  const error = "That conversation couldn't be read, so nothing was sent"
  push({ type: "feed", id: sent.at(-1)!.id, items: [first], sent: [], failed: [{ item: first.id, error }] })
  await held
  expect(client.state.errors.send).toBe(error)
  expect(client.state.replyEdits[first.id]).toBe("Mine")
  expect(client.state.newerMail).toEqual({})
})

it.each([["the same person", "Dana", ["1"]], ["someone else", "Priya", ["1", "2"]]])("keeps the card he is answering when %s writes again", (_, who, left) => {
  const { client, push } = open()
  const first = card("1", 1)
  push({ type: "feed", items: [first] })
  client.setReplyDraft(first.id, "Mine")
  for (let i = 0; i < 2; i++) push({ type: "feed", items: [card("2", 2, who)] })
  expect(client.state.feed.map(({ id }) => id)).toEqual(left.map((id) => BOX + id))
  expect(words(client, first.id)).toEqual([[who, who + " 2"]])
  expect(client.state.replyEdits[first.id]).toBe("Mine")
})

it("lets a card he isn't answering go, and one whose conversation has nothing newer", () => {
  const { client, push } = open()
  push({ type: "feed", items: [card("1", 1)] })
  push({ type: "feed", items: [card("2", 2)] })
  expect(client.state.feed.map(({ id }) => id)).toEqual([BOX + "2"])
  client.setReplyDraft(BOX + "2", "Mine")
  push({ type: "feed", items: [] })
  expect(client.state.feed).toEqual([])
})

it("lets the card he was answering go once he marks it done", () => {
  const { client, push, sent } = open()
  const first = card("1", 1)
  push({ type: "feed", items: [first] })
  client.setReplyDraft(first.id, "Mine")
  push({ type: "feed", items: [card("2", 2)] })
  client.send({ type: "feed.act", id: "done", item: first.id, action: "done" }, "act")
  push({ type: "feed", id: sent.at(-1)!.id, items: [card("2", 2)] })
  expect(client.state.feed.map(({ id }) => id)).toEqual([BOX + "2"])
})

it.each(["old Brain", "bare ok", "edit", "new session", "other account", "new incoming"])("never converts a delayed press into a send: %s", async (change) => {
  const { client, push, sent } = open(false)
  const first = card("1", 1, "Dana", { draft: "Yes" })
  push({ type: "feed", items: [first] })
  if (change === "old Brain") push({ type: "features", types: [] })
  const sending = client.sendReplies([{ item: first.id, text: "Yes" }], "send")
  await vi.dynamicImportSettled()
  const request = sent.find((one) => one.type === "feed.prepare")
  if (change === "old Brain") {
    expect(request).toBeUndefined()
    expect(client.state.errors.send).toMatch(/update Remy/)
  } else {
    expect(request).toBeDefined()
    if (change === "edit") push({ type: "feed", items: [{ ...first, draft: "No", saved_reply: { thread: "c1", version: 2 } }] })
    if (change === "new session") push({ type: "features", types: ["gmail.reply.once"] })
    if (change === "other account") push({ type: "feed", items: [{ ...first, connection_key: "home" }] })
    if (change === "new incoming") push({ type: "feed", items: [card("2", 2)] })
    push({ type: "ok", id: request!.id, ...(change !== "bare ok" && { permit: "one" }) })
  }
  await sending
  expect(sent.filter((one) => one.type === "feed.send" || one.type === "feed.commit")).toEqual([])
})

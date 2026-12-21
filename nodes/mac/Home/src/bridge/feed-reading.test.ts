import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { RemyClient } from "./client"
import type { ConnectedApp, FeedItem, Inbound, Outbound } from "./types"

const key = "a".repeat(64)
const gmail: ConnectedApp = { slug: "gmail", name: "Gmail", status: "connected", accounts: [{ key, status: "connected" }] }
const question: FeedItem = { app: "gmail", title: "Meeting?", id: "m", at: 1, kind: "reply", connection_key: key }

function open() {
  let receive!: (message: Inbound) => void
  const sent: Outbound[] = []
  const client = new RemyClient({ send: (m) => sent.push(m), subscribe: (f) => { receive = f; return () => {} } })
  const asked = () => sent.filter((m) => m.type === "feed.get")
  const answer = (message: Omit<Extract<Inbound, { type: "feed" }>, "type">) => receive({ type: "feed", id: asked().at(-1)!.id, ...message })
  client.start()
  receive({ type: "connection", state: "online" })
  receive({ type: "apps", id: sent.filter((m) => m.type === "apps.list").at(-1)!.id, apps: [gmail] })
  return { client, receive, asked, answer }
}

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

it("says Gmail is being read, not that it failed, and fills in when the late mail lands", () => {
  const { client, receive, answer } = open()
  answer({ items: [], partial: ["gmail"], reading: ["gmail"], checks: [{ slug: "gmail", key, status: "partial", checked_at: 1 }] })
  expect(client.state).toMatchObject({ reading: ["gmail"], partial: [], checks: [], feed: [] })
  receive({ type: "feed", items: [question], checks: [{ slug: "gmail", key, status: "ok", checked_at: 2, last_success: 2 }] })
  expect(client.state).toMatchObject({ reading: [], partial: [], feed: [question] })
  expect(client.state.checks).toMatchObject([{ slug: "gmail", status: "ok" }])
})

it("asks again when the late answer never comes", () => {
  const { client, asked, answer } = open()
  answer({ items: [], partial: ["gmail"], reading: ["gmail"] })
  const before = asked().length
  vi.advanceTimersByTime(45_000)
  expect(asked()).toHaveLength(before + 1)
  answer({ items: [question] })
  vi.advanceTimersByTime(3_600_000)
  expect(asked()).toHaveLength(before + 1)
  expect(client.state.feed).toEqual([question])
})

it("tries a failed app three more times and then leaves it alone", () => {
  const { asked, answer } = open()
  const failed = { items: [question], partial: ["gmail"], checks: [{ slug: "gmail", key, status: "failed" as const, checked_at: 1 }] }
  answer(failed)
  const before = asked().length
  for (const wait of [35_000, 120_000, 600_000]) {
    vi.advanceTimersByTime(wait)
    answer(failed)
  }
  expect(asked()).toHaveLength(before + 3)
  vi.advanceTimersByTime(24 * 3_600_000)
  expect(asked()).toHaveLength(before + 3)
})

it("tries again when nothing could be read at all, and stops after the same three tries", () => {
  const { client, receive, asked, answer } = open()
  const refused = () => receive({ type: "error", id: asked().at(-1)!.id, error: "Couldn't check Gmail. Try again.", checks: [{ slug: "gmail", key, status: "failed", checked_at: 1 }] })
  refused()
  const before = asked().length
  vi.advanceTimersByTime(35_000)
  expect(asked()).toHaveLength(before + 1)
  answer({ items: [question] })
  expect(client.state).toMatchObject({ feed: [question], errors: {} })
  const settled = asked().length
  client.refreshFeed()
  for (const wait of [0, 35_000, 120_000, 600_000]) {
    vi.advanceTimersByTime(wait)
    refused()
  }
  expect(asked()).toHaveLength(settled + 4)
  vi.advanceTimersByTime(24 * 3_600_000)
  expect(asked()).toHaveLength(settled + 4)
})

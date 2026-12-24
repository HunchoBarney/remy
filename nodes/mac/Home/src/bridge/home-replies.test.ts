// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { MAIL_CAPABILITY, ONE_DRAFT, OVER_ERROR } from "@/lib/mail"
import { RemyClient } from "./client"
import { MailDesk } from "./mail"
import type { FeedItem, Inbound, Outbound } from "./types"

vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn(), dismiss: vi.fn() }) }))

const ana: FeedItem = { id: "gmail:work:t1", app: "gmail", kind: "reply", at: 1, title: "Lunch?", connection_key: "work", conversation: "t1", from: { name: "Ana Lim", handle: "ana@example.com" }, draft: "Remy's words" }
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve() }

function open({ features = [MAIL_CAPABILITY, ONE_DRAFT, "feed.send"], mail = true, items = [ana] } = {}) {
  let push!: (message: Inbound) => void
  const sent: (Outbound & Record<string, any>)[] = []
  const client = new RemyClient({ send: (m) => sent.push(m as never), subscribe: (listener) => { push = listener; return () => {} } })
  client.start()
  push({ type: "connection", state: "online" })
  push({ type: "settings", settings: { epoch: "e", account_key: "a", hotkey: "", apps: [] } } as Inbound)
  push({ type: "features", types: features } as Inbound)
  push({ type: "apps", apps: [{ slug: "gmail", name: "Gmail", status: "connected", accounts: [{ key: "work", account: "me@example.com", status: "connected" }] }] } as Inbound)
  push({ type: "feed", items })
  if (mail) client.mail.start(MailDesk)
  const last = (type: string) => sent.filter((m) => m.type === type).at(-1)!
  const composers = () => Object.values(client.mail.desk!.snapshot().composers)
  const saved = async (answer: Record<string, unknown>) => {
    await vi.advanceTimersByTimeAsync(2_000)
    push({ type: "mail.draft", id: last("mail.draft.save").id, ...answer } as never)
    await flush()
  }
  return { client, push, sent, last, composers, saved, count: (type: string) => sent.filter((m) => m.type === type).length }
}

beforeEach(() => { vi.useFakeTimers(); localStorage.clear() })
afterEach(() => vi.useRealTimers())

it("writes one message, whether he types on the card or in Mail", async () => {
  const t = open()
  await flush()
  t.client.setReplyDraft(ana.id, "Noon works")
  expect(t.composers()).toMatchObject([{ kind: "reply", account: "work", thread: "t1", to: ["ana@example.com"], text: "Noon works" }])
  await t.saved({ draft: "d1", version: 1 })
  expect(t.last("mail.draft.save").compose).toMatchObject({ thread: "t1", text: "Noon works" })
  t.client.mail.desk!.composer(t.composers()[0].key, { text: "One works", touched: true })
  expect(t.client.state.replyEdits[ana.id]).toBe("One works")
  expect(t.composers()).toHaveLength(1)
})

it("sends the message Mail has, by its key, and takes it out of Mail once it went", async () => {
  const t = open()
  await flush()
  t.client.setReplyDraft(ana.id, "Noon works")
  await t.saved({ draft: "d1", version: 1 })
  const { key } = t.composers()[0]
  const sending = t.client.sendReplies([{ item: ana.id, text: "Noon works" }], "send")
  await flush()
  expect(t.last("feed.send").replies).toMatchObject([{ item: ana.id, text: "Noon works", key, over: 1 }])
  await vi.advanceTimersByTimeAsync(5_000)
  expect(t.count("mail.draft.save")).toBe(1)
  t.push({ type: "feed", id: t.last("feed.send").id, sent: [ana.id] })
  await sending
  expect(t.composers()).toEqual([])
})

it("doesn't send words that changed in Mail after he read them on the card", async () => {
  const t = open()
  await flush()
  t.client.setReplyDraft(ana.id, "Noon works")
  t.client.mail.desk!.composer(t.composers()[0].key, { text: "No", touched: true })
  await t.client.sendReplies([{ item: ana.id, text: "Noon works" }], "send")
  expect(t.count("feed.send")).toBe(0)
  expect(t.client.state.errors.send).toBe("Your reply changed in Mail. Check it, then send.")
  expect(t.client.state.replyEdits[ana.id]).toBe("No")
  expect(t.composers()[0].pressed).toBeUndefined()
})

it("lets him go on with a reply that didn't go, and not with one that may have", async () => {
  for (const unsure of [false, true]) {
    localStorage.clear()
    const t = open()
    await flush()
    t.client.setReplyDraft(ana.id, "Noon works")
    await t.saved({ draft: "d1", version: 1 })
    const sending = t.client.sendReplies([{ item: ana.id, text: "Noon works" }], "send")
    await flush()
    t.push({ type: "feed", id: t.last("feed.send").id, sent: [], failed: [{ item: ana.id, error: "No", ...(unsure && { maybe_sent: true }) }] } as never)
    await sending
    expect(t.composers()).toMatchObject([{ text: "Noon works" }])
    expect(t.composers()[0].pressed).toBe(unsure ? "same" : undefined)
  }
})

it("keeps what he typed before Mail was here, and asks when Mail has other words", async () => {
  const t = open({ mail: false })
  t.client.setReplyDraft(ana.id, "From the card")
  expect(t.client.state.replyEdits[ana.id]).toBe("From the card")
  const desk = t.client.mail.start(MailDesk)
  desk.composer("mail-key-1", { key: "mail-key-1", kind: "reply", account: "work", thread: "t1", to: ["ana@example.com"], cc: [], bcc: [], subject: "Re: Lunch?", text: "From Mail", touched: true })
  await flush()
  expect(t.composers()).toMatchObject([{ key: "mail-key-1", text: "From Mail", other: { text: "From the card" } }])
  t.client.settleReply(ana, false)
  expect(t.composers()).toMatchObject([{ text: "From the card" }])
  expect(t.composers()[0].other).toBeUndefined()
  expect(t.client.state.replyEdits[ana.id]).toBe("From the card")
})

it("drops a refused reply from the card and Mail, and keeps words he wrote since as a new one", async () => {
  const t = open()
  await flush()
  t.client.setReplyDraft(ana.id, "Noon works")
  await t.saved({ draft: "d1", version: 1 })
  t.push({ type: "mail.replied", account: "work", thread: "t1", draft: "d1" } as never)
  expect(t.composers()).toEqual([])
  expect(t.client.state.replyEdits).toEqual({})
  t.client.setReplyDraft(ana.id, "Later then")
  await vi.advanceTimersByTimeAsync(2_000)
  t.push({ type: "error", id: t.last("mail.draft.save").id, error: OVER_ERROR.refused } as never)
  await flush()
  expect(t.composers()).toEqual([])
})

it("leaves Home as it was with a brain that keeps no one draft", async () => {
  const t = open({ features: [MAIL_CAPABILITY, "feed.send"] })
  await flush()
  t.client.setReplyDraft(ana.id, "Noon works")
  expect(t.composers()).toEqual([])
  expect(t.client.state.replyEdits[ana.id]).toBe("Noon works")
  void t.client.sendReplies([{ item: ana.id, text: "Noon works" }], "send")
  await flush()
  expect(t.last("feed.send").replies[0].key).toBeUndefined()
})

const mailReply = { key: "mail-key-1", kind: "reply" as const, account: "work", thread: "t1", to: ["ana@example.com"], cc: [], bcc: [], subject: "Re: Lunch?", text: "From Mail" }
const draftIn = (draft: string, text: string) => ({ id: "m-" + draft, thread: "t1", draft, from: { name: "", email: "me@example.com" }, to: [{ name: "", email: "ana@example.com" }], cc: [], at: 2, labels: ["DRAFT"], text, files: [] })
const thread = (...drafts: object[]) => ({ id: "t1", account: "work", subject: "Lunch?", labels: ["INBOX"], seen: ["m1"], messages: [{ id: "m1", thread: "t1", from: { name: "Ana", email: "ana@example.com" }, to: [{ name: "", email: "me@example.com" }], cc: [], at: 1, labels: ["INBOX"], text: "Lunch?", files: [] }, ...drafts] }) as never

it("asks before what he types on a card takes the place of a reply it couldn't show him", async () => {
  const t = open({ items: [{ ...ana, draft: undefined, saved_reply: { version: 7, thread: "t1" } }] })
  await flush()
  t.client.setReplyDraft(ana.id, "O")
  t.client.setReplyDraft(ana.id, "On my way")
  await vi.advanceTimersByTimeAsync(5_000)
  expect(t.count("mail.draft.save")).toBe(0)
  expect(t.composers()).toMatchObject([{ text: "On my way", other: { version: 7 } }])
  t.client.settleReply(t.client.state.feed[0], true)
  await vi.advanceTimersByTimeAsync(2_000)
  expect(t.last("mail.draft.save")).toMatchObject({ base: 7, compose: { text: "On my way" } })
})

it("carries a pick he made before Mail was here into Mail, also when he sends at once", async () => {
  for (const send of [false, true]) {
    localStorage.clear()
    const item: FeedItem = { ...ana, draft: undefined, saved_reply: { version: 7, thread: "t1" } }
    const t = open({ mail: false, items: [item] })
    t.client.setReplyDraft(ana.id, "On my way")
    t.client.settleReply(item, true)
    if (send) {
      void t.client.sendReplies([{ item: ana.id, text: "On my way", over: 7 }], "send")
      await vi.dynamicImportSettled()
      await flush()
      expect(t.last("feed.send").replies).toMatchObject([{ text: "On my way", key: t.composers()[0].key, over: 7 }])
    } else {
      t.client.mail.start(MailDesk)
      await vi.advanceTimersByTimeAsync(2_000)
      expect(t.last("mail.draft.save")).toMatchObject({ base: 7, compose: { text: "On my way" } })
    }
    expect(t.composers()[0].other).toBeUndefined()
  }
})

it("keeps the words from the card when he closes Mail before he picks", async () => {
  for (const touched of [true, false]) {
    localStorage.clear()
    const t = open({ mail: false })
    t.client.setReplyDraft(ana.id, "From the card")
    const desk = t.client.mail.start(MailDesk)
    desk.composer("mail-key-1", { ...mailReply, touched, ...(!touched && { draft: "d1", saved: "saved" as const, base: 1 }) })
    await flush()
    desk.close("mail-key-1")
    await vi.advanceTimersByTimeAsync(5_000)
    expect(t.composers()).toMatchObject([{ text: "From Mail", other: { text: "From the card" } }])
    expect(desk.answer(thread(), "reply")).toBe("mail-key-1")
    expect(t.composers()[0].shut).toBeUndefined()
  }
})

it("keeps what he adds in Mail while Home's Send is on its way, as a new message", async () => {
  for (const heard of [false, true]) {
    localStorage.clear()
    const t = open()
    await flush()
    t.client.setReplyDraft(ana.id, "Noon works")
    await t.saved({ draft: "d1", version: 1 })
    const { key } = t.composers()[0]
    const sending = t.client.sendReplies([{ item: ana.id, text: "Noon works" }], "send")
    await flush()
    t.client.mail.desk!.composer(key, { text: "Noon works. Bring the contract!", touched: true })
    if (heard) t.push({ type: "mail.replied", account: "work", thread: "t1", draft: "d1", key } as never)
    t.push({ type: "feed", id: t.last("feed.send").id, sent: [ana.id] })
    await sending
    await vi.advanceTimersByTimeAsync(2_000)
    expect(t.last("mail.draft.save")).toMatchObject({ base: 0, compose: { text: "Noon works. Bring the contract!" } })
    expect(t.last("mail.draft.save").compose.draft).toBeUndefined()
  }
})

it("opens a reply that didn't send again when he presses Reply, and starts another while one is on its way", async () => {
  for (const failed of [true, false]) {
    localStorage.clear()
    const t = open()
    await flush()
    const desk = t.client.mail.desk!
    desk.composer("mail-key-1", { ...mailReply, draft: "d1", saved: "saved", base: 1 })
    desk.submit("mail-key-1")
    await flush()
    if (failed) t.push({ type: "error", id: t.last("mail.send").id, error: "No" } as never)
    await flush()
    const key = desk.answer(thread(draftIn("d1", "From Mail")), "reply")
    expect(t.composers()).toMatchObject([{ key, text: failed ? "From Mail" : "" }])
  }
})

it("saves what he closed soon after the connection is back, also with a save cut off by it", async () => {
  const t = open()
  await flush()
  const desk = t.client.mail.desk!
  desk.composer("mail-key-1", { ...mailReply, touched: true })
  await vi.advanceTimersByTimeAsync(1_600)
  t.push({ type: "connection", state: "offline" } as never)
  desk.composer("mail-key-1", { text: "From Mail, all of it", touched: true })
  desk.close("mail-key-1")
  t.push({ type: "connection", state: "online" } as never)
  await vi.advanceTimersByTimeAsync(3_000)
  expect(t.count("mail.draft.save")).toBe(2)
  expect(t.last("mail.draft.save").compose.text).toBe("From Mail, all of it")
})

it("saves the address he was still typing when he closed", async () => {
  const t = open()
  await flush()
  const desk = t.client.mail.desk!
  desk.composer("new-key-1", { key: "new-key-1", kind: "new", account: "work", to: ["bob@example.com"], cc: [], bcc: [], subject: "Lunch on Friday", text: "Noon?", card: true, touched: true, typing: { to: "ana@example.com", cc: "not an addr" } })
  desk.close("new-key-1")
  await flush()
  expect(t.last("mail.draft.save").compose).toMatchObject({ to: ["bob@example.com", "ana@example.com"] })
  expect(t.last("mail.draft.save").compose.cc ?? []).toEqual([])
})

it("doesn't put a reply to one person in place of one that goes to more", async () => {
  for (const touched of [false, true]) {
    localStorage.clear()
    const t = open()
    await flush()
    t.client.mail.desk!.composer("mail-key-1", { ...mailReply, kind: "all", cc: ["bob@example.com"], draft: "d1", saved: "saved", base: 1, touched })
    t.push({ type: "feed", items: [{ ...ana, draft: "Just for Ana", saved_reply: { version: 9, thread: "t1", key: "other-key" } }] } as never)
    await flush()
    if (!touched) expect(t.composers()).toEqual([])
    else expect(t.composers()).toMatchObject([{ text: "From Mail", other: { version: 9 } }])
    expect(t.composers()[0]?.other?.text).toBeUndefined()
  }
})

it("opens one of several drafts in a conversation without taking the others' place", async () => {
  const t = open()
  await flush()
  const desk = t.client.mail.desk!, several = { ...(thread(draftIn("d1", "To Ana"), draftIn("d2", "To the lawyer")) as object), saved: 4 } as never
  const key = desk.answer(several, "reply")!
  expect(t.composers()).toMatchObject([{ key, draft: "d2", text: "To the lawyer" }])
  desk.composer(key, { text: "To the lawyer, again", touched: true })
  await vi.advanceTimersByTimeAsync(2_000)
  expect(t.last("mail.draft.save").compose.draft).toBe("d2")
  expect(t.last("mail.draft.save").base).toBeUndefined()
})

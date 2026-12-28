// @vitest-environment happy-dom
import { act, createElement } from "react"
import { createRoot } from "react-dom/client"
import { toast } from "sonner"
import { useDesk, useMail } from "@/components/mail/use-mail"
import { Writer } from "@/components/mail/writer"
import { TooltipProvider } from "@/components/ui/tooltip"
import { RemyProvider } from "@/state"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { DRAFT_INCOMING, MAIL_CAPABILITY, ONE_DRAFT, OVER_ERROR } from "@/lib/mail"
import { RemyClient } from "./client"
import { MailDesk } from "./mail"
import type { FeedItem, Inbound, Outbound } from "./types"

vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn(), dismiss: vi.fn() }) }))

const ana: FeedItem = { id: "gmail:work:t1", app: "gmail", kind: "reply", at: 1, title: "Lunch?", connection_key: "work", conversation: "t1", from: { name: "Ana Lim", handle: "ana@example.com" }, draft: "Remy's words" }
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve() }

function open({ features = [MAIL_CAPABILITY, ONE_DRAFT, "feed.send", "gmail.review.v1"], mail = true, items = [ana] } = {}) {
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
  const approve = async (reply: { item: string; text: string; over?: number }) => {
    const base = client.state.replyBases[reply.item]
    const shown = { ...reply, ...(base?.key && { key: base.key, over: base.over }), seen: client.state.newerMail[reply.item]?.seen ?? [] }
    const reading = client.reviewReply(shown)
    const request = last("feed.review")
    expect(request.reply).toEqual(shown)
    push({ type: "feed.review", id: request.id, review: { ticket: crypto.randomUUID(), from: "me@example.com", to: ["ana@example.com"], messages: [{ id: "q", from: "ana@example.com", text: "Lunch?", at: 1, sent: false }] } })
    return [await reading]
  }
  const sendMail = async (key: string) => {
    const desk = client.mail.desk!
    const compose = desk.forReview(desk.snapshot().composers[key], key)
    const pending = desk.reviewReply(compose)
    push({ type: "mail.review", id: last("mail.review").id, review: { ticket: crypto.randomUUID(), from: "me@example.com", to: compose.to, messages: [{ id: "q", from: "ana@example.com", text: "Lunch?", at: 1, sent: false }] } })
    desk.submit(key, { compose, ticket: (await pending).ticket })
  }
  return { sendMail, approve, client, push, sent, last, composers, saved, count: (type: string) => sent.filter((m) => m.type === type).length }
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

it.each(["late", "expanded", "visible", "unchanged"])("pins the question at Send while a save is pending: %s", async (when) => {
  const t = open({ features: [MAIL_CAPABILITY, ONE_DRAFT, "feed.send", "feed.detail", "gmail.review.v1"] })
  await flush()
  const messages = [{ from: ana.from!, at: 1, text: "Lunch?", app: "gmail" }, { from: ana.from!, at: 2, text: "Wait", app: "gmail" }]
  const detail = (count: number) => {
    t.client.loadFeedDetail(ana.id, true)
    const seen = ["m1", "m2"].slice(0, count)
    t.push({ type: "feed.detail", id: t.last("feed.detail").id, item: { ...ana, thread: messages.slice(0, count), seen } })
    expect(t.client.state.newerMail[ana.id].seen).toEqual(seen)
  }
  t.client.setReplyDraft(ana.id, "Noon works")
  await vi.advanceTimersByTimeAsync(2_000)
  expect(t.count("mail.draft.save")).toBe(1)
  if (when !== "late") detail(when === "visible" ? 2 : 1)
  const { key } = t.composers()[0]
  const press = async () => t.client.sendReplies([{ item: ana.id, text: "Noon works" }], "send", await t.approve({ item: ana.id, text: "Noon works" }))
  let sending = press()
  await flush()
  const later = when === "late" || when === "expanded"
  if (later) detail(2)
  expect(t.count("feed.submit")).toBe(0)
  t.push({ type: "mail.draft", id: t.last("mail.draft.save").id, draft: "d1", version: 1 } as never)
  await flush()
  const seen = when === "late" ? [] : when === "visible" ? ["m1", "m2"] : ["m1"]
  expect(t.count("feed.submit")).toBe(1)
  expect(t.last("feed.submit").replies).toEqual([{ item: ana.id, text: "Noon works", key, over: 1, ticket: expect.any(String), seen }])
  if (later) {
    const newer = { seen: ["m1", "m2"], messages: messages.slice(1) }
    t.push({ type: "feed", id: t.last("feed.submit").id, sent: [], failed: [{ item: ana.id, error: "Nothing was sent", newer }] })
    await sending
    expect(t.client.state.replyEdits[ana.id]).toBe("Noon works")
    expect(t.client.state.newerMail[ana.id].messages.map(({ text }) => text)).toContain("Wait")
    expect(t.composers()[0].pressed).toBeUndefined()
    sending = press()
    await flush()
    expect(t.count("feed.submit")).toBe(2)
    expect(t.last("feed.submit").replies[0]).toEqual({ item: ana.id, text: "Noon works", key, over: 1, ticket: expect.any(String), seen: ["m1", "m2"] })
  }
  t.push({ type: "feed", id: t.last("feed.submit").id, sent: [ana.id] })
  await sending
  expect(t.composers()).toEqual([])
  expect(t.count("mail.draft.save")).toBe(1)
})

it("sends the message Mail has, by its key, and takes it out of Mail once it went", async () => {
  const t = open()
  await flush()
  t.client.setReplyDraft(ana.id, "Noon works")
  await t.saved({ draft: "d1", version: 1 })
  const { key } = t.composers()[0]
  const sending = t.client.sendReplies([{ item: ana.id, text: "Noon works" }], "send", await t.approve({ item: ana.id, text: "Noon works" }))
  await flush()
  expect(t.last("feed.submit").replies).toMatchObject([{ item: ana.id, text: "Noon works", key, over: 1 }])
  await vi.advanceTimersByTimeAsync(5_000)
  expect(t.count("mail.draft.save")).toBe(1)
  t.push({ type: "feed", id: t.last("feed.submit").id, sent: [ana.id] })
  await sending
  expect(t.composers()).toEqual([])
})

it.each(["clean", "bcc", "slow", "to", "words", "refused"])("keeps Mail edits made while Home waits for a save: %s", async (mode) => {
  const t = open()
  await flush()
  t.client.setReplyDraft(ana.id, "Noon works")
  await vi.advanceTimersByTimeAsync(2_000)
  const { key } = t.composers()[0]
  const save = t.last("mail.draft.save")
  const sending = t.client.sendReplies([{ item: ana.id, text: "Noon works" }], "send", await t.approve({ item: ana.id, text: "Noon works" }))
  await flush()
  const edit = mode === "words" ? { text: "After lunch" } : mode === "to" ? { to: ["bob@example.com"] } : { bcc: ["bob@example.com"] }
  if (mode !== "clean") t.client.mail.desk!.composer(key, { ...edit, touched: true })
  if (mode === "slow") await vi.advanceTimersByTimeAsync(2_000)
  expect(t.count("feed.submit")).toBe(0)
  t.push({ type: "mail.draft", id: save.id, draft: "d1", version: 1, opened: "m1" } as never)
  await flush()
  expect(t.count("mail.draft.save")).toBe(1)
  if (mode === "words") {
    await sending
    expect(t.count("feed.submit")).toBe(0)
    expect(t.composers()).toMatchObject([{ key, ...edit, draft: "d1", touched: true }])
    expect(t.composers()[0].pressed).toBeUndefined()
    return
  }
  const sent = t.last("feed.submit")
  expect(sent.replies).toEqual([{ item: ana.id, text: "Noon works", key, over: 1, ticket: expect.any(String), seen: [] }])
  const replied = { type: "mail.replied", account: "work", thread: "t1", draft: "d1", key } as never
  if (mode === "slow") {
    await vi.advanceTimersByTimeAsync(2_000)
    expect(t.count("mail.draft.save")).toBe(1)
    t.push(replied)
  }
  if (mode === "refused") {
    t.push({ type: "feed", id: sent.id, sent: [], failed: [{ item: ana.id, error: "No" }] } as never)
    await sending
    expect(t.composers()).toMatchObject([{ key, draft: "d1", base: 1, ...edit, touched: true }])
    expect(t.composers()[0].pressed).toBeUndefined()
    return
  }
  t.push({ type: "feed", id: sent.id, sent: [ana.id], items: [] } as never)
  await sending
  if (mode === "clean") return expect(t.composers()).toEqual([])
  if (mode === "bcc") t.push(replied)
  expect(t.composers()).toMatchObject([{ text: "Noon works", ...edit, base: 0, touched: true }])
  const left = t.composers()[0]
  expect(left.key).not.toBe(key)
  expect([left.draft, left.pressed, left.opened, left.discardRevision, left.sourceRecipients]).toEqual(Array(5).fill(undefined))
  await vi.advanceTimersByTimeAsync(2_000)
  expect(t.last("mail.draft.save")).toMatchObject({ base: 0, compose: { key: left.key, text: "Noon works", ...edit } })
  expect(t.last("mail.draft.save").compose.draft).toBeUndefined()
})

it("doesn't send words that changed in Mail after he read them on the card", async () => {
  const t = open()
  await flush()
  t.client.setReplyDraft(ana.id, "Noon works")
  t.client.mail.desk!.composer(t.composers()[0].key, { text: "No", touched: true })
  await t.client.sendReplies([{ item: ana.id, text: "Noon works" }], "send", await t.approve({ item: ana.id, text: "Noon works" }))
  expect(t.count("feed.submit")).toBe(0)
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
    const sending = t.client.sendReplies([{ item: ana.id, text: "Noon works" }], "send", await t.approve({ item: ana.id, text: "Noon works" }))
    await flush()
    t.push({ type: "feed", id: t.last("feed.submit").id, sent: [], failed: [{ item: ana.id, error: "No", ...(unsure && { maybe_sent: true }) }] } as never)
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
  const t = open({ features: [MAIL_CAPABILITY, "feed.send", "gmail.review.v1"] })
  await flush()
  t.client.setReplyDraft(ana.id, "Noon works")
  expect(t.composers()).toEqual([])
  expect(t.client.state.replyEdits[ana.id]).toBe("Noon works")
  void t.client.sendReplies([{ item: ana.id, text: "Noon works" }], "send", await t.approve({ item: ana.id, text: "Noon works" }))
  await flush()
  expect(t.last("feed.submit").replies[0].key).toBeUndefined()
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

it.each(["m1", ""])("keeps only what was shown when picking before Mail loads (%s)", async (id) => {
  const seen = id ? [id] : []
  const item = { ...ana, draft: undefined, saved_reply: { thread: "t1", version: 7, gmail: "Noon" }, seen }
  const t = open({ mail: false })
  t.client.setReplyDraft(ana.id, "One")
  t.push({ type: "feed", items: [item] })
  t.client.settleReply(item, true)
  expect(t.client.state.replyBases[item.id]).toEqual({ kept: true, over: 7 })
  t.push({ type: "feed", items: [{ ...item, seen: ["m1", "m2"] }] })
  t.client.setReplyDraft(ana.id, "One works")
  t.client.mail.start(MailDesk)
  await vi.advanceTimersByTimeAsync(2_000)
  expect(t.last("mail.draft.save")).toMatchObject({ base: 7, compose: { text: "One works", shown: seen } })
})

it("a stale feed or click cannot replace the newer choice after a version-only refusal", async () => {
  const item = (version: number) => ({ ...ana, draft: undefined, seen: ["m1"], saved_reply: { thread: "t1", version, gmail: "At " + version } })
  const t = open({ items: [item(7)] })
  await flush()
  t.client.setReplyDraft(ana.id, "One works")
  t.client.settleReply(item(7), true)
  await t.saved({ draft: "", changed: { version: 9 } })
  for (const version of [8, 9]) {
    t.push({ type: "feed", items: [item(version)] })
    await flush()
    expect(t.client.state.replyBases[ana.id].other).toMatchObject({ version: 9 })
    t.client.settleReply(item(8), true)
    await vi.advanceTimersByTimeAsync(2_000)
    expect(t.count("mail.draft.save")).toBe(1)
  }
  t.client.settleReply(item(9), true)
  await vi.advanceTimersByTimeAsync(2_000)
  expect(t.last("mail.draft.save")).toMatchObject({ base: 9, compose: { text: "One works", shown: ["m1"] } })
})

it("carries a pick he made before Mail was here into Mail, also when he sends at once", async () => {
  for (const send of [false, true]) {
    localStorage.clear()
    const item: FeedItem = { ...ana, draft: undefined, saved_reply: { version: 7, thread: "t1" } }
    const t = open({ mail: false, items: [item] })
    t.client.setReplyDraft(ana.id, "On my way")
    t.client.settleReply(item, true)
    if (send) {
      void t.client.sendReplies([{ item: ana.id, text: "On my way", over: 7 }], "send", await t.approve({ item: ana.id, text: "On my way", over: 7 }))
      await vi.dynamicImportSettled()
      await flush()
      expect(t.last("feed.submit").replies).toMatchObject([{ text: "On my way", key: t.composers()[0].key, over: 7 }])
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
    const sending = t.client.sendReplies([{ item: ana.id, text: "Noon works" }], "send", await t.approve({ item: ana.id, text: "Noon works" }))
    await flush()
    t.client.mail.desk!.composer(key, { text: "Noon works. Bring the contract!", touched: true })
    if (heard) t.push({ type: "mail.replied", account: "work", thread: "t1", draft: "d1", key } as never)
    t.push({ type: "feed", id: t.last("feed.submit").id, sent: [ana.id] })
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
    await t.sendMail("mail-key-1")
    await flush()
    if (failed) t.push({ type: "error", id: t.last("mail.submit").id, error: "No" } as never)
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

const next: FeedItem = { ...ana, id: "gmail:work:m2", at: 50, draft: undefined }
const elsewhere = (version: number, item = ana) => ({ type: "feed", items: [{ ...item, draft: "Rewritten elsewhere", saved_reply: { version, thread: "t1", key: "other-key" } }] }) as never

/** He sends from Home, and adds words in Mail while it goes. */
async function addsWhileSending() {
  localStorage.clear()
  const t = open()
  await flush()
  t.client.setReplyDraft(ana.id, "Noon works")
  await t.saved({ draft: "d1", version: 1 })
  const used = t.composers()[0].key
  const sending = t.client.sendReplies([{ item: ana.id, text: "Noon works" }], "send", await t.approve({ item: ana.id, text: "Noon works" }))
  await flush()
  t.client.mail.desk!.composer(used, { text: "Bring the contract too", touched: true })
  const goes = async () => {
    t.push({ type: "mail.replied", account: "work", thread: "t1", draft: "d1", key: used } as never)
    t.push({ type: "feed", id: t.last("feed.submit").id, sent: [ana.id], items: [] } as never)
    await sending
  }
  return { ...t, used, goes }
}

function Reply() {
  const desk = useDesk()
  const composer = useMail((_, desk) => desk.replyIn({ account: "work", id: "t1" }))
  return composer ? createElement(Writer, { key: composer.key, thread: thread(), composer, onClose: () => desk.close(composer.key) }) : null
}

function mountWriter(t: ReturnType<typeof open>) {
  const el = document.body.appendChild(document.createElement("div"))
  const root = createRoot(el)
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  const children = createElement(TooltipProvider, { children: createElement(Reply) })
  act(() => root.render(createElement(RemyProvider, { client: t.client, children })))
  return { el, unmount() {
    act(() => root.unmount())
    el.remove()
    vi.unstubAllGlobals()
  } }
}

function inWriter(t: ReturnType<typeof open>, field: string, close: string) {
  const { el, unmount } = mountWriter(t)
  try {
    if (field !== "clean") {
      const button = field === "bcc" ? Array.from(el.querySelectorAll("button")).find((one) => one.textContent === "Cc Bcc")
        : el.querySelector<HTMLButtonElement>('[aria-label="Remove ana@example.com"]')
      act(() => button!.click())
      const box = el.querySelectorAll("input[role=combobox]")[field === "bcc" ? 2 : 0]
      const paste = Object.assign(new Event("paste", { bubbles: true, cancelable: true }), { clipboardData: { files: [], getData: () => "bob@example.com" } })
      act(() => { box.dispatchEvent(paste) })
    }
    if (close === "click") act(() => el.querySelector<HTMLButtonElement>('[aria-label="Close reply"]')!.click())
    if (close === "escape") act(() => { el.querySelector("textarea")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })) })
  } finally {
    unmount()
  }
}

it.each([
  ["bcc", "click", "before", "sent"],
  ["bcc", "escape", "before", "refused"],
  ["to", "open", "before", "sent"],
  ["to", "open", "before", "refused"],
  ["to", "click", "after", "sent"],
  ["to", "open", "after", "sent"],
  ["bcc", "escape", "after", "sent"],
  ["clean", "click", "before", "sent"],
  ["clean", "escape", "before", "refused"],
])("keeps %s on %s %s the save while Home waits: %s", async (field, close, when, outcome) => {
  const t = open()
  await flush()
  const desk = t.client.mail.desk!
  desk.answer(thread(), "reply")
  const { key } = t.composers()[0]
  desk.composer(key, { text: "Noon works", touched: true })
  await vi.advanceTimersByTimeAsync(2_000)
  const first = t.last("mail.draft.save")
  expect(first.compose).toMatchObject({ key, to: ["ana@example.com"], text: "Noon works" })
  const sending = t.client.sendReplies([{ item: ana.id, text: "Noon works" }], "send", await t.approve({ item: ana.id, text: "Noon works" }))
  await flush()
  if (when === "before") inWriter(t, field, close)
  expect(t.count("feed.submit")).toBe(0)
  t.push({ type: "mail.draft", id: first.id, draft: "d1", version: 1, opened: "r1" } as never)
  await flush()
  const sent = t.last("feed.submit")
  expect(sent.replies).toEqual([{ item: ana.id, text: "Noon works", key, over: 1, ticket: expect.any(String), seen: [] }])
  if (when === "after") inWriter(t, field, close)
  const edit = field === "clean" ? {} : { [field]: ["bob@example.com"] }
  const changed = field !== "clean"
  await vi.advanceTimersByTimeAsync(4_000)
  expect(t.count("mail.draft.save")).toBe(1)
  expect(t.composers()).toMatchObject([{ key, ...edit, draft: "d1", shown: ["m1"], touched: changed }])
  expect(!!t.composers()[0].shut).toBe(close !== "open")
  const kept = t.client.words.get("mail:" + key)
  expect(kept).toMatchObject({ ...edit, pressed: changed ? "changed" : "same" })
  expect(kept).not.toHaveProperty("pressedTo")
  const replied = { type: "mail.replied", account: "work", thread: "t1", draft: "d1", key } as never
  const refused = outcome === "refused"
  if (!refused && close === "escape") t.push(replied)
  t.push({ type: "feed", id: sent.id, ...(refused ? { sent: [], failed: [{ item: ana.id, error: "No" }] } : { sent: [ana.id], items: [] }) } as never)
  await sending
  if (!refused && close === "open") t.push(replied)
  expect(t.count("feed.submit")).toBe(1)
  expect(t.count("mail.draft.discard")).toBe(0)
  if (!refused && !changed) return expect(t.composers()).toEqual([])
  const left = t.composers()[0]
  expect(left).toMatchObject({ ...edit, text: "Noon works", touched: true, base: refused ? 1 : 0 })
  expect(left.pressed).toBeUndefined()
  if (refused) expect(left).toMatchObject({ key, draft: "d1", discardRevision: "r1" })
  else {
    expect(left.key).not.toBe(key)
    expect(t.client.words.get("mail:" + key)).toBeUndefined()
    for (const value of [left.draft, left.opened, left.reviewed, left.sourceRecipients, left.sourceFiles, left.keptProof, left.discardRevision]) expect(value).toBeUndefined()
  }
  await vi.advanceTimersByTimeAsync(2_000)
  expect(t.count("mail.draft.save")).toBe(2)
  const save = t.last("mail.draft.save")
  expect(save).toMatchObject({ base: refused ? 1 : 0, compose: { key: left.key, ...edit, text: "Noon works" } })
  if (refused) expect(save.compose).toMatchObject({ draft: "d1", shown: ["m1"], opened: "r1" })
  else for (const name of ["draft", "opened", "opened_people", "opened_cc", "opened_files", "opened_kept"]) expect(save.compose[name]).toBeUndefined()
  t.push({ type: "mail.draft", id: save.id, draft: refused ? "d1" : "d2", opened: "r2", version: 2 } as never)
  await flush()
  if (close !== "open") expect(t.composers()).toEqual([])
  else expect(t.composers()).toMatchObject([{ key: left.key, ...edit, draft: refused ? "d1" : "d2", base: 2 }])
})

it.each(["spent", "saved"])("keeps a queued To after refusal and a late %s save", async (result) => {
  const t = open()
  await flush()
  const desk = t.client.mail.desk!
  const key = desk.answer(thread(), "reply")!
  desk.composer(key, { text: "Noon works", touched: true })
  await t.saved({ draft: "d1", version: 1, opened: "r1" })
  const sending = t.client.sendReplies([{ item: ana.id, text: "Noon works" }], "send", await t.approve({ item: ana.id, text: "Noon works" }))
  await flush()
  desk.composer(key, { text: "Noon works ", touched: true })
  await vi.advanceTimersByTimeAsync(1_600)
  const pending = t.last("mail.draft.save")
  inWriter(t, "to", "open")
  t.push({ type: "feed", id: t.last("feed.submit").id, sent: [], failed: [{ item: ana.id, error: "No" }] })
  await sending
  desk.close(key)
  if (result === "spent") t.push({ type: "error", id: pending.id, error: OVER_ERROR.sent } as never)
  else t.push({ type: "mail.draft", id: pending.id, draft: "d1", version: 2, opened: "r2" } as never)
  await flush()
  await vi.advanceTimersByTimeAsync(2_000)
  const save = t.last("mail.draft.save")
  expect(t.count("mail.draft.save")).toBe(3)
  expect(save.compose.to).toEqual(["bob@example.com"])
  if (result === "spent") {
    expect(save.compose.key).not.toBe(key)
    expect(save.compose.draft).toBeUndefined()
    expect(save.base).toBe(0)
  } else expect(save).toMatchObject({ base: 2, compose: { key, draft: "d1", opened: "r2", opened_people: { to: ["ana@example.com"], bcc: [] } } })
})

it.each([
  ["spent", "close"], ["spent", "pause"], ["old", "pause"], ["changed", "close"], ["error", "close"], ["new", "pause"],
])("keeps the latest To after a late %s save on the previous key (%s)", async (result, when) => {
  const t = open()
  await flush()
  const desk = t.client.mail.desk!
  const key = desk.answer(thread(), "reply")!
  desk.composer(key, { text: "Noon works", touched: true })
  await t.saved({ draft: "d1", version: 1, opened: "r1" })
  const sending = t.client.sendReplies([{ item: ana.id, text: "Noon works" }], "send", await t.approve({ item: ana.id, text: "Noon works" }))
  await flush()
  desk.composer(key, { text: result === "new" ? "Later" : "Noon works ", touched: true })
  await vi.advanceTimersByTimeAsync(1_600)
  const pending = t.last("mail.draft.save")
  expect(pending.compose).toMatchObject({ key, draft: "d1", opened: "r1" })
  inWriter(t, "to", "open")
  t.push({ type: "feed", id: t.last("feed.submit").id, sent: [ana.id], items: [] } as never)
  await sending
  const fresh = t.composers()[0].key
  expect(fresh).not.toBe(key)
  if (when === "close") desk.close(fresh)
  else await vi.advanceTimersByTimeAsync(1_600)
  expect(t.count("mail.draft.save")).toBe(2)
  expect(t.composers()[0].touched).toBe(false)
  const id = pending.id
  if (result === "spent" || result === "error") t.push({ type: "error", id, error: result === "spent" ? OVER_ERROR.sent : "No" } as never)
  else t.push({ type: "mail.draft", id, draft: result === "old" ? "d1" : "d2", version: 2, opened: "r2", ...(result === "changed" && { changed: { version: 2, text: "Other" } }) } as never)
  await flush()
  const edit = { key: fresh, to: ["bob@example.com"], text: pending.compose.text }
  expect(t.composers()).toMatchObject([edit])
  expect(t.composers()[0].other).toBeUndefined()
  expect(t.client.words.get("mail:" + fresh)).toMatchObject(edit)
  await vi.advanceTimersByTimeAsync(1_600)
  expect(t.count("mail.draft.save")).toBe(3)
  const save = t.last("mail.draft.save")
  expect(save).toMatchObject({ base: result === "new" ? 2 : 0, compose: edit })
  if (result === "new") expect(save.compose).toMatchObject({ draft: "d2", opened: "r2", shown: ["m1"], opened_people: { to: ["ana@example.com"], bcc: [] } })
  else for (const name of ["draft", "opened", "opened_people"]) expect(save.compose[name]).toBeUndefined()
  t.push({ type: "mail.draft", id: save.id, draft: "d2", version: 3, opened: "r3" } as never)
  await flush()
  if (when === "close") expect(t.composers()).toEqual([])
  else expect(t.composers()).toMatchObject([{ ...edit, draft: "d2", base: 3 }])
  expect(t.count("mail.draft.discard")).toBe(0)
})

it.each(["body", "cc", "pdf"])("reviews a refused %s edit even after retries stop", async (field) => {
  const t = open()
  await flush()
  const desk = t.client.mail.desk!
  const key = desk.answer(thread(), "reply")!
  const file = { key: "a", name: "A.pdf", mime: "application/pdf", size: 10 }
  desk.composer(key, { shown: ["previous"], touched: true, text: "Noon", ...(field === "pdf" && { files: [{ ...file, id: "a" }] }) })
  await t.saved({ draft: "d1", version: 1, opened: "r1" })
  const clean = mountWriter(t)
  expect(clean.el.textContent).not.toContain("Save changes")
  clean.unmount()
  const proposal = field === "cc" ? { cc: ["pat@example.com"] } : { text: "Later" }
  desk.composer(key, { ...proposal, touched: true })
  for (const wait of [1_500, 5_000, 30_000]) {
    await vi.advanceTimersByTimeAsync(wait)
    const save = t.last("mail.draft.save")
    expect(save.compose).toMatchObject({ draft: "d1", shown: ["previous"], ...proposal })
    t.push({ type: "error", id: save.id, error: DRAFT_INCOMING } as never)
    await flush()
  }
  expect(t.count("mail.draft.save")).toBe(4)
  const draft = { ...draftIn("d1", "Noon"), id: "r1", files: field === "pdf" ? [{ ...file, id: "a" }] : [] }
  const fresh = desk.thread("work", "t1", true)
  t.push({ type: "mail.thread", id: t.last("mail.thread").id, thread: thread(draft) } as never)
  await fresh
  expect(desk.writing.needsReview(t.composers()[0])).toBe(true)
  desk.close(key)
  desk.resume(thread(draft), draft as never)
  await vi.advanceTimersByTimeAsync(2_000)
  expect(t.count("mail.draft.save")).toBe(4)
  const { el, unmount } = mountWriter(t)
  try {
    expect(t.composers()[0]).toMatchObject({ shown: ["previous"], saved: "failed", ...proposal })
    act(() => Array.from(el.querySelectorAll("button")).find((one) => one.textContent === "Save changes")!.click())
  } finally {
    unmount()
  }
  await t.saved({ draft: "d1", version: 2, opened: "r2" })
  expect(t.last("mail.draft.save")).toMatchObject({ base: 1, compose: { ...proposal, draft: "d1", shown: ["m1"], ...(field === "cc" && { opened_cc: [] }), ...(field === "pdf" && { files: [file] }) } })
  desk.composer(key, { touched: true, text: "Tomorrow" })
  await t.saved({ draft: "d1", version: 3, opened: "r3" })
  expect(t.last("mail.draft.save")).toMatchObject({ base: 2, compose: { draft: "d1", shown: ["m1"], text: "Tomorrow" } })
  expect(t.count("mail.send") + t.count("mail.draft.discard")).toBe(0)
})

for (const stale of [false, true]) it.each(["to", "cc", "bcc"])("reviews %s without changing the PDF (older review: " + stale + ")", async (field) => {
  const t = open()
  await flush()
  const desk = t.client.mail.desk!
  t.client.setReplyDraft(ana.id, "Noon")
  await t.saved({ draft: "d1", version: 1, opened: "r1" })
  const { key, to } = t.composers()[0]
  const file = { key: "a", name: "A.pdf", mime: "application/pdf", size: 10 }
  desk.composer(key, { touched: true, files: [{ ...file, id: "a" }] })
  await t.saved({ draft: "d1", version: 2, opened: "r2" })
  const proposal = { [field]: [...(field === "to" ? to : []), "pat@example.com"] }
  desk.composer(key, { ...proposal, touched: true, ...(stale && { shown: ["previous"] }) })
  await vi.advanceTimersByTimeAsync(2_000)
  if (stale) {
    const first = t.last("mail.draft.save")
    expect(first.compose).toMatchObject({ shown: ["previous"], ...proposal })
    t.push({ type: "error", id: first.id, error: "Check the conversation" } as never)
    await flush()
  }
  expect(t.count("mail.draft.save")).toBe(stale ? 3 : 2)
  const { el, unmount } = mountWriter(t)
  try {
    expect(t.composers()[0].shown).toEqual(stale ? ["previous"] : undefined)
    act(() => Array.from(el.querySelectorAll("button")).find((one) => one.textContent === "Save changes")!.click())
  } finally {
    unmount()
  }
  await t.saved({ draft: "d1", version: 3, opened: "r3" })
  const proof = field === "cc" ? { opened_cc: [] } : { opened_people: { to, bcc: [] } }
  expect(t.last("mail.draft.save")).toMatchObject({ base: 2, compose: { ...proposal, ...proof, draft: "d1", opened: "r2", shown: ["m1"], files: [file] } })
  desk.composer(key, { text: "Later", touched: true })
  await t.saved({ draft: "d1", version: 4, opened: "r4" })
  const last = t.last("mail.draft.save")
  expect(last).toMatchObject({ base: 3, compose: { ...proposal, text: "Later", shown: ["m1"], files: [file] } })
  expect(last.compose.opened_people ?? last.compose.opened_cc ?? last.compose.opened_uploads).toBeUndefined()
  expect(t.count("mail.send") + t.count("mail.draft.discard")).toBe(0)
})

it.each(["to", "add", "swap", "remove", "id only", "refused"])("reviews the latest Home draft after another save: %s", async (change) => {
  const t = open()
  await flush()
  const desk = t.client.mail.desk!
  t.client.setReplyDraft(ana.id, "Noon")
  await t.saved({ draft: "d1", version: 1, opened: "r1" })
  const { key } = t.composers()[0]
  const file = (name: string) => ({ name, key: name, mime: "application/pdf", size: 10 })
  const a = file("A.pdf"), b = file("B.pdf")
  const files = (list: typeof a[]) => list.map((one) => ({ ...one, id: one.key }))
  const typing = change === "to"
  const to = ["ana@example.com"], extra = "bob@example.com"
  const proposal = change === "add" ? [a, b] : change === "swap" ? [b] : []
  desk.composer(key, { text: "Two", touched: true, ...(!typing && { files: files([a]) }) })
  await vi.advanceTimersByTimeAsync(1_500)
  const saving = t.last("mail.draft.save")
  expect(saving).toMatchObject({ base: 1, compose: { draft: "d1", text: "Two", ...(!typing && { files: [a] }) } })
  const queued = typing || change === "swap" || change === "remove"
  const edit = () => desk.composer(key, { text: "Three", touched: true, ...(!typing && { files: files(proposal) }) })
  if (queued) {
    edit()
    await vi.advanceTimersByTimeAsync(1_500)
    expect(desk.writing.saving(key)?.next?.text).toBe("Three")
  }
  const { el, unmount } = mountWriter(t)
  const button = () => Array.from(el.querySelectorAll("button")).find((one) => one.textContent === "Save changes")
  try {
    const box = el.querySelector<HTMLInputElement>("input[role=combobox]")!
    if (typing) act(() => {
      box.focus()
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(box, extra)
      box.dispatchEvent(new Event("input", { bubbles: true }))
    })
    await act(async () => {
      t.push({ type: "mail.draft", id: saving.id, draft: "d1", version: 2, opened: "r2" } as never)
      await flush()
      if (!queued) edit()
      await vi.advanceTimersByTimeAsync(2_000)
    })
    if (typing) {
      expect(document.activeElement).toBe(box)
      expect(t.composers()).toMatchObject([{ to, typing: { to: extra } }])
      expect(button()).toBeUndefined()
      act(() => { box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })) })
    }
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000) })
    expect(t.count("mail.draft.save")).toBe(2)
    expect(t.composers()[0].shown).toBeUndefined()
    act(() => button()!.click())
  } finally {
    unmount()
  }
  await vi.advanceTimersByTimeAsync(1_500)
  const save = t.last("mail.draft.save")
  const recipients = typing ? [...to, extra] : to
  const compare = typing ? { opened_people: { to, bcc: [] } } : { opened_files: 1, opened_uploads: [a], files: proposal }
  expect(t.count("mail.draft.save")).toBe(3)
  expect(save).toMatchObject({ base: 2, compose: { key, draft: "d1", text: "Three", shown: ["m1"], opened: "r2", to: recipients, ...compare } })
  const draft = !typing && !proposal.length ? "d2" : "d1"
  if (change === "refused") t.push({ type: "error", id: save.id, error: "Busy" } as never)
  else t.push({ type: "mail.draft", id: save.id, draft, ...(change !== "id only" && { version: 3, opened: "r3" }) } as never)
  await flush()
  if (change === "id only" || change === "refused") {
    expect(t.composers()).toMatchObject([{ draft: "d1", base: 2, discardRevision: "r2", sourceFiles: { id: "r2", original: [a] }, text: "Three", files: [], saved: "failed" }])
  } else {
    expect(t.composers()).toMatchObject([{ draft, base: 3, discardRevision: "r3", saved: "saved" }])
    desk.composer(key, { text: "Four", touched: true })
    await t.saved({ draft, version: 4, opened: "r4" })
    expect(t.count("mail.draft.save")).toBe(4)
    const last = t.last("mail.draft.save")
    expect(last).toMatchObject({ base: 3, compose: { key, draft, text: "Four", to: recipients, shown: ["m1"] } })
    expect(last.compose.files ?? []).toEqual(proposal)
    expect(last.compose.opened_uploads ?? last.compose.opened_people ?? last.compose.opened_files).toBeUndefined()
    expect(t.composers()).toMatchObject([{ draft, base: 4, saved: "saved" }])
  }
  expect(t.count("mail.send") + t.count("mail.draft.discard")).toBe(0)
})

it.each(["send", "save", "close", "pending", "home"])("removes only a redundant Bcc after a reply save: %s", async (action) => {
  const t = open()
  await flush()
  const desk = t.client.mail.desk!
  const key = desk.answer(thread(), "reply")!
  const email = "ana@example.com"
  desk.composer(key, { text: "Noon", touched: true })
  const waiting = action === "pending" || action === "home"
  if (waiting) await vi.advanceTimersByTimeAsync(1_500)
  const sending = action === "home" && t.client.sendReplies([{ item: ana.id, text: "Noon" }], "send", await t.approve({ item: ana.id, text: "Noon" }))
  await flush()
  const { el, unmount } = mountWriter(t)
  const button = (label: string) => Array.from(el.querySelectorAll("button")).find((one) => one.textContent?.startsWith(label))!
  const ack = () => act(async () => { await t.saved({ draft: "d1", version: 1, opened: "r1" }) })
  try {
    act(() => button("Cc Bcc").click())
    act(() => {
      const box = el.querySelectorAll<HTMLInputElement>("input[role=combobox]")[2]
      box.focus()
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(box, email + ",")
      box.dispatchEvent(new Event("input", { bubbles: true }))
    })
    expect(t.composers()[0].bcc).toEqual([email])
    if (action !== "pending") await ack()
    expect(t.last("mail.draft.save").compose.bcc).toBeUndefined()
    expect(t.composers()[0].sourceRecipients?.people).toEqual(action === "pending" ? undefined : { to: [email], bcc: [] })
    act(() => el.querySelectorAll<HTMLButtonElement>('[aria-label="Remove ana@example.com"]')[1].click())
    expect(t.composers()[0].bcc).toEqual([])
    if (action === "send") {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(350)
        const request = t.last("mail.review")
        t.push({ type: "mail.review", id: request.id, review: { ticket: crypto.randomUUID(), from: "me@example.com", to: request.compose.to, messages: [{ id: "m1", from: email, text: "Lunch?", at: 1, sent: false }] } })
        await flush()
      })
      act(() => button("Send").click())
      const press = t.last("mail.submit").compose
      expect(press).toMatchObject({ draft: "d1", base: 1, shown: ["m1"], to: [email] })
      expect([press.bcc, press.opened_people]).toEqual([undefined, undefined])
    } else if (action === "save") {
      act(() => desk.composer(key, { text: "Later", touched: true }))
      await act(async () => { await vi.advanceTimersByTimeAsync(1_500) })
      const next = t.last("mail.draft.save").compose
      expect(next).toMatchObject({ text: "Later", opened: "r1", shown: ["m1"], to: [email] })
      expect([next.bcc, next.opened_people]).toEqual([undefined, undefined])
    } else if (action === "home") {
      expect(t.composers()[0].pressed).toBe("same")
      await act(async () => {
        t.push({ type: "feed", id: t.last("feed.submit").id, sent: [ana.id], items: [] } as never)
        await sending
      })
    } else {
      act(() => el.querySelector<HTMLButtonElement>('[aria-label="Close reply"]')!.click())
      if (waiting) await ack()
    }
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000) })
    expect(t.count("mail.draft.save")).toBe(action === "save" ? 2 : 1)
    if (action !== "save") expect(t.composers()).toEqual([])
    if (action === "home") expect(t.client.words.get("mail:" + key)).toBeUndefined()
  } finally {
    unmount()
  }
})

it.each(["close", "sent", "early", "across", "after", "body", "file"])("cancels only an erased Bcc fragment: %s", async (when) => {
  const t = open()
  await flush()
  const desk = t.client.mail.desk!
  const key = desk.answer(thread(), "reply")!
  desk.composer(key, { text: "Noon works", touched: true })
  const waiting = when === "early" || when === "across"
  const ack = () => t.saved({ draft: "d1", version: 1, opened: "r1" })
  if (waiting) await vi.advanceTimersByTimeAsync(1_500)
  else await ack()
  const sending = when !== "close" && t.client.sendReplies([{ item: ana.id, text: "Noon works" }], "send", await t.approve({ item: ana.id, text: "Noon works" }))
  await flush()
  const { el, unmount } = mountWriter(t)
  const type = (value: string) => act(() => {
    const box = el.querySelectorAll<HTMLInputElement>("input[role=combobox]")[2]
    box.focus()
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(box, value)
    box.dispatchEvent(new Event("input", { bubbles: true }))
  })
  const settle = () => act(async () => {
    const sent = t.last("feed.submit")
    expect(sent.replies).toEqual([{ item: ana.id, text: "Noon works", key, over: 1, ticket: expect.any(String), seen: [] }])
    t.push({ type: "feed", id: sent.id, sent: [ana.id], items: [] } as never)
    await sending
  })
  const file = { key: "a", name: "A.pdf", mime: "application/pdf", size: 10 }
  const edit = when === "body" || when === "file"
  try {
    act(() => Array.from(el.querySelectorAll("button")).find((one) => one.textContent === "Cc Bcc")!.click())
    type("b")
    expect(t.composers()[0].typing).toMatchObject({ bcc: "b" })
    expect(t.client.words.get("mail:" + key)).not.toHaveProperty("fragment")
    if (when === "across") await act(ack)
    if (when === "after") await settle()
    if (edit) act(() => desk.composer(key, { touched: true, ...(when === "body" ? { text: "Later" } : { files: [{ ...file, id: "a" }] }) }))
    type("")
    if (when === "early") await act(ack)
    if (when === "close") {
      expect(el.textContent).toContain("Draft saved")
      act(() => el.querySelector<HTMLButtonElement>('[aria-label="Close reply"]')!.click())
    } else if (when !== "after") {
      expect(t.composers()[0].pressed).toBe(edit ? "changed" : "same")
      await settle()
    }
  } finally {
    unmount()
  }
  await vi.advanceTimersByTimeAsync(2_000)
  expect(t.count("mail.draft.save")).toBe(edit ? 2 : 1)
  expect(t.count("mail.send") + t.count("mail.draft.discard")).toBe(0)
  expect(t.client.words.get("mail:" + key)).toBeUndefined()
  if (!edit) return expect(t.composers()).toEqual([])
  expect(t.last("mail.draft.save")).toMatchObject({ base: 0, compose: when === "body" ? { text: "Later" } : { files: [file] } })
})

it.each(["same", "erased", "failed", "body", "bcc", "file", "rebound"])("closes during autosave without repeating the confirmed proposal: %s", async (when) => {
  const t = open()
  await flush()
  const desk = t.client.mail.desk!
  const key = desk.answer(thread(), "reply")!
  desk.composer(key, { text: "Noon", shown: ["previous"], touched: true })
  await t.saved({ draft: "d1", version: 1, opened: "r1" })
  desk.composer(key, { text: "One", touched: true })
  await vi.advanceTimersByTimeAsync(1_500)
  const last = () => t.last("mail.draft.save")
  expect(last()).toMatchObject({ base: 1, compose: { text: "One", shown: ["previous"] } })
  const ack = async (version: number) => {
    t.push({ type: "mail.draft", id: last().id, draft: "d1", version, opened: "r" + version } as never)
    await flush()
  }
  const file = { key: "a", name: "A.pdf", mime: "application/pdf", size: 10 }
  const edit = when === "body" || when === "rebound" ? { text: "Two" } : when === "bcc" ? { bcc: ["bob@example.com"] } : when === "file" ? { files: [{ ...file, id: "a" }] } : undefined
  if (edit) desk.composer(key, { ...edit, touched: true })
  if (when === "erased") {
    desk.composer(key, { typing: { bcc: "b" } })
    desk.composer(key, { typing: {} })
  }
  if (when === "rebound") {
    await vi.advanceTimersByTimeAsync(1_500)
    await ack(2)
    expect(last()).toMatchObject({ base: 2, compose: { text: "Two", shown: ["previous"] } })
  }
  vi.mocked(toast.error).mockClear()
  inWriter(t, "clean", "click")
  expect(t.composers()[0]).toMatchObject({ shut: true, saved: "saving" })
  if (when !== "failed") await ack(when === "rebound" ? 3 : 2)
  expect(t.count("mail.draft.save")).toBe(edit ? 3 : 2)
  if (edit && when !== "rebound") expect(last()).toMatchObject({ base: 2, compose: { shown: ["previous"], ...(when === "file" ? { files: [file] } : edit) } })
  if (when === "failed" || (edit && when !== "rebound")) {
    t.push({ type: "error", id: last().id, error: DRAFT_INCOMING } as never)
    await flush()
    expect(toast.error).toHaveBeenCalledWith("Draft not saved", expect.anything())
    expect(t.composers()[0]).toMatchObject({ text: "One", ...edit, saved: "failed", touched: true })
    desk.composer(key, { shut: undefined })
    const { el, unmount } = mountWriter(t)
    try {
      expect(el.textContent).toContain("Not saved")
      expect(el.textContent).toContain("Save changes")
    } finally {
      unmount()
    }
  } else {
    await vi.advanceTimersByTimeAsync(2_000)
    expect(t.composers()).toEqual([])
    expect(toast.error).not.toHaveBeenCalled()
    expect(t.count("mail.draft.save")).toBe(edit ? 3 : 2)
  }
  expect(t.count("mail.send") + t.count("mail.draft.discard")).toBe(0)
})

it.each([
  ["broadcast", "cancel"], ["broadcast", "commit"], ["broadcast", "body"],
  ["restart", "cancel"], ["restart", "commit"], ["restart", "body"],
  ["broadcast", "separator"], ["restart", "separator"], ["broadcast", "existing"],
  ["broadcast", "duplicate"], ["broadcast", "mixed"], ["restart", "add"],
  ["both", "cancel"], ["both", "earlier"], ["before", "cancel"],
])("keeps unfinished Bcc separate from an edit through %s: %s", async (order, action) => {
  const signedIn = (items: FeedItem[]) => {
    const t = open({ items, mail: false })
    t.push({ type: "home.key", key: "a" })
    t.client.mail.start(MailDesk)
    return t
  }
  const broadcast = (t: ReturnType<typeof open>) => t.push({ type: "mail.replied", account: "work", thread: "t1", draft: "d1", key: "elsewhere" } as never)
  const first = signedIn([ana])
  await flush()
  const desk = first.client.mail.desk!
  const key = desk.answer(thread(), "reply")!
  const initial = ["existing", "duplicate", "mixed"].includes(action) ? ["bob@example.com"] : []
  desk.composer(key, { text: "Noon works", bcc: initial, touched: true })
  await first.saved({ draft: "d1", version: 1, opened: "r1" })
  const sending = order === "restart" && first.client.sendReplies([{ item: ana.id, text: "Noon works" }], "send", await first.approve({ item: ana.id, text: "Noon works" }))
  await flush()
  const email = "bob@example.com"
  const value = action === "commit" ? email : "b"
  const type = (el: HTMLElement, text: string) => act(() => {
    const box = el.querySelectorAll<HTMLInputElement>("input[role=combobox]")[2]
    box.focus()
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(box, text)
    box.dispatchEvent(new Event("input", { bubbles: true }))
  })
  const start = mountWriter(first)
  try {
    if (!initial.length) act(() => Array.from(start.el.querySelectorAll("button")).find((one) => one.textContent === "Cc Bcc")!.click())
    type(start.el, value)
    if (action === "earlier") act(() => desk.composer(key, { text: "Later", touched: true }))
    if (order !== "before") await act(async () => {
      if (sending) {
        first.push({ type: "feed", id: first.last("feed.submit").id, sent: [ana.id], items: [] } as never)
        await sending
      } else broadcast(first)
    })
  } finally {
    start.unmount()
  }
  await vi.advanceTimersByTimeAsync(2_000)
  const place = "mail:" + first.composers()[0].key
  const stamp = () => JSON.parse(localStorage.getItem("remy.words")!).places[place].at
  const at = stamp()
  expect(at).toBeTypeOf("number")
  let t = first
  if (order !== "broadcast") {
    desk.dispose()
    t = signedIn([])
    await flush()
    expect(stamp()).toBe(at)
    if (order === "before") broadcast(t)
  }
  const left = t.composers()[0]
  expect(t.client.words.get("mail:" + key)).toBeUndefined()
  expect(left.key).not.toBe(key)
  expect(left.draft).toBeUndefined()
  expect(left).toMatchObject({ typing: { bcc: value }, bcc: initial, text: action === "earlier" ? "Later" : "Noon works" })
  await vi.advanceTimersByTimeAsync(2_000)
  const count = (type: string) => first.count(type) + (t === first ? 0 : t.count(type))
  expect(count("mail.draft.save")).toBe(1)
  const add = action === "add" || action === "mixed"
  const cancel = ["cancel", "separator", "existing", "duplicate"].includes(action)
  const expected = add ? [...initial, "new@example.com"] : initial
  const { el, unmount } = mountWriter(t)
  try {
    const box = el.querySelectorAll<HTMLInputElement>("input[role=combobox]")[2]
    expect(box.value).toBe(value)
    if (action === "commit") act(() => { box.focus(); box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })) })
    else {
      if (add || action === "separator" || action === "existing" || action === "duplicate") {
        const duplicate = action === "duplicate" || action === "mixed" ? "BOB@example.com," : ""
        type(el, duplicate + (add ? "new@example.com,b" : "b,"))
        expect(box.value).toBe("b")
        expect(t.composers()[0]).toMatchObject({ typing: { bcc: "b" }, bcc: expected })
        await act(async () => { await vi.advanceTimersByTimeAsync(2_000) })
        expect(count("mail.draft.save")).toBe(1)
      }
      if (action === "body") act(() => t.client.mail.desk!.composer(left.key, { text: "Later", touched: true }))
      type(el, "")
    }
  } finally {
    unmount()
  }
  await vi.advanceTimersByTimeAsync(2_000)
  expect(count("feed.submit")).toBe(sending ? 1 : 0)
  expect(count("mail.send") + count("mail.draft.discard")).toBe(0)
  expect(count("mail.draft.save")).toBe(cancel ? 1 : 2)
  if (cancel) {
    expect(t.composers()).toEqual([])
    expect(t.client.words.get("mail:" + left.key)).toBeUndefined()
  } else if (add) {
    expect(t.last("mail.draft.save")).toMatchObject({ base: 0, compose: { bcc: expected, text: "Noon works" } })
  } else {
    expect(t.last("mail.draft.save")).toMatchObject({ base: 0, compose: action === "commit" ? { bcc: [email] } : { text: "Later" } })
  }
})

it.each([
  ["broadcast", "note"], ["restart", "note"], ["broadcast", "prior"], ["broadcast", "pending"],
  ["broadcast", "body"], ["broadcast", "pick"], ["restart", "pick"], ["broadcast", "escape"],
  ["restart", "reopen"],
])("keeps new work separate from cancelled recipient input after %s: %s", async (order, action) => {
  const signedIn = (items: FeedItem[]) => {
    const t = open({ items, mail: false })
    t.push({ type: "home.key", key: "a" })
    t.client.mail.start(MailDesk)
    const email = "bob@example.com"
    vi.spyOn(t.client.mail.desk!, "recipientRows", "get").mockReturnValue([{ people: [{ name: "Bob", email }] }] as never)
    return t
  }
  const first = signedIn([ana])
  await flush()
  const desk = first.client.mail.desk!
  const key = desk.answer(thread(), "reply")!
  desk.composer(key, { text: "Noon works", touched: true })
  await first.saved({ draft: "d1", version: 1, opened: "r1" })
  const sending = order === "restart" && first.client.sendReplies([{ item: ana.id, text: "Noon works" }], "send", await first.approve({ item: ana.id, text: "Noon works" }))
  await flush()
  const note = "Ask about parking"
  const input = (box: HTMLInputElement, text: string) => act(() => {
    box.focus()
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(box, text)
    box.dispatchEvent(new Event("input", { bubbles: true }))
  })
  const bcc = (el: HTMLElement) => el.querySelectorAll<HTMLInputElement>("input[role=combobox]")[2]
  const line = (el: HTMLElement) => el.querySelector<HTMLInputElement>('input[placeholder="Draft with Remy"]')!
  const start = mountWriter(first)
  try {
    act(() => Array.from(start.el.querySelectorAll("button")).find((one) => one.textContent === "Cc Bcc")!.click())
    input(bcc(start.el), "b,")
    expect(bcc(start.el).value).toBe("b")
    if (action === "prior" || action === "pending") input(line(start.el), note)
    if (action === "pending") input(bcc(start.el), "")
    if (action === "body") act(() => desk.composer(key, { text: "Later", touched: true }))
    await act(async () => {
      if (sending) {
        first.push({ type: "feed", id: first.last("feed.submit").id, sent: [ana.id], items: [] } as never)
        await sending
      } else first.push({ type: "mail.replied", account: "work", thread: "t1", draft: "d1", key: "elsewhere" } as never)
    })
  } finally {
    start.unmount()
  }
  const pages = [first]
  let t = first
  const count = (type: string) => pages.reduce((all, page) => all + page.count(type), 0)
  const left = first.composers()[0].key
  const place = "mail:" + left
  const stamp = () => JSON.parse(localStorage.getItem("remy.words")!).places[place].at
  const restart = async () => {
    const at = stamp()
    t.client.mail.desk!.dispose()
    await vi.advanceTimersByTimeAsync(2_000)
    t = signedIn([])
    pages.push(t)
    await flush()
    expect(stamp()).toBe(at)
  }
  expect(left).not.toBe(key)
  expect(first.client.words.get("mail:" + key)).toBeUndefined()
  if (sending) await restart()
  const pick = action === "pick" || action === "reopen"
  const query = "bob@example.co"
  const press = (box: HTMLInputElement, key: string) => {
    act(() => box.focus())
    act(() => { box.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })) })
  }
  const { el, unmount } = mountWriter(t)
  try {
    const box = bcc(el)
    if (pick || action === "escape") {
      input(box, query)
      const at = stamp()
      await act(async () => { await vi.advanceTimersByTimeAsync(2_000) })
      press(box, "ArrowDown")
      expect(bcc(el)).toBe(box)
      expect(box.value).toBe(query)
      expect(el.querySelector('[role="option"][aria-selected="true"]')?.textContent).toContain("bob@example.com")
      act(() => box.blur())
      await act(async () => { await vi.advanceTimersByTimeAsync(2_000) })
      expect(t.composers()[0]).toMatchObject({ key: left, bcc: [], typing: { bcc: query } })
      expect(stamp()).toBe(at)
      expect(count("mail.draft.save")).toBe(1)
      if (action !== "reopen") press(box, pick ? "Enter" : "Escape")
    } else {
      if (action === "note" || action === "body") input(line(el), note)
      if (action !== "pending") input(box, "")
      expect(line(el).value).toBe(note)
      expect(t.composers()[0]).toMatchObject({ key: left, text: action === "body" ? "Later" : "", note })
      if (action !== "body") act(() => el.querySelector<HTMLButtonElement>('[aria-label="Close reply"]')!.click())
    }
  } finally {
    unmount()
  }
  if (action === "reopen" || (!pick && action !== "body" && action !== "escape")) {
    await restart()
    const again = mountWriter(t)
    try {
      if (pick) {
        const box = bcc(again.el)
        act(() => box.focus())
        act(() => box.blur())
        expect(t.composers()[0]).toMatchObject({ bcc: [], typing: { bcc: query } })
        press(box, "ArrowDown")
        press(box, "Enter")
      } else {
        expect(line(again.el).value).toBe(note)
        expect(t.client.words.get(place)).toMatchObject({ note, text: "" })
      }
    } finally {
      again.unmount()
    }
  }
  await vi.advanceTimersByTimeAsync(2_000)
  expect(count("mail.send") + count("mail.draft.discard")).toBe(0)
  expect(count("feed.submit")).toBe(sending ? 1 : 0)
  expect(count("mail.draft.save")).toBe(pick || action === "body" ? 2 : 1)
  if (pick || action === "body") expect(t.last("mail.draft.save")).toMatchObject({ base: 0, compose: pick ? { bcc: ["bob@example.com"], text: "Noon works" } : { text: "Later" } })
  if (action === "escape") {
    expect(t.composers()).toEqual([])
    expect(t.client.words.get(place)).toBeUndefined()
  }
})

it.each(["sent", "early", "refused"])("keeps focused Bcc text uncommitted through Home settlement: %s", async (outcome) => {
  const t = open()
  await flush()
  const desk = t.client.mail.desk!
  const key = desk.answer(thread(), "reply")!
  desk.composer(key, { text: "Noon works", touched: true })
  await t.saved({ draft: "d1", version: 1, opened: "r1" })
  const sending = t.client.sendReplies([{ item: ana.id, text: "Noon works" }], "send", await t.approve({ item: ana.id, text: "Noon works" }))
  await flush()
  const sent = t.last("feed.submit")
  const { el, unmount } = mountWriter(t)
  const refused = outcome === "refused"
  const email = "bob@example.com"
  const box = () => el.querySelectorAll<HTMLInputElement>("input[role=combobox]")[2]
  try {
    act(() => Array.from(el.querySelectorAll("button")).find((one) => one.textContent === "Cc Bcc")!.click())
    act(() => {
      box().focus()
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(box(), email)
      box().dispatchEvent(new Event("input", { bubbles: true }))
    })
    expect(document.activeElement).toBe(box())
    expect(t.composers()).toMatchObject([{ key, pressed: "changed", typing: { bcc: email }, bcc: [] }])
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000)
      if (outcome === "early") t.push({ type: "mail.replied", account: "work", thread: "t1", key, draft: "d1" } as never)
      t.push({ type: "feed", id: sent.id, ...(refused ? { sent: [], failed: [{ item: ana.id, error: "No" }] } : { sent: [ana.id], items: [] }) } as never)
      await sending
      await vi.advanceTimersByTimeAsync(2_000)
    })
    const left = t.composers()[0]
    expect(left.key === key).toBe(refused)
    expect(t.client.words.get("mail:" + left.key)).toMatchObject({ typing: { bcc: email }, bcc: [] })
    expect(box().value).toBe(email)
    expect(t.count("mail.draft.save")).toBe(1)
    expect(sent.replies).toEqual([{ item: ana.id, text: "Noon works", key, over: 1, ticket: expect.any(String), seen: [] }])
    expect(t.count("mail.send")).toBe(0)
    act(() => { box().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })) })
    expect(t.composers()[0].bcc).toEqual([email])
  } finally {
    unmount()
  }
  await vi.advanceTimersByTimeAsync(2_000)
  expect(t.count("mail.draft.save")).toBe(2)
  expect(t.last("mail.draft.save")).toMatchObject({ base: refused ? 1 : 0, compose: { bcc: [email] } })
})

it.each([
  ["press", "to"], ["press", "bcc"], ["typing", "to"], ["late", "to"], ["missing", "bcc"], ["queued", "to"],
])("requires review of the conversation for a Home draft (%s, %s)", async (when, field) => {
  const t = open({ features: [MAIL_CAPABILITY, ONE_DRAFT, "feed.send", "feed.detail", "gmail.review.v1"] })
  await flush()
  const desk = t.client.mail.desk!
  t.client.setReplyDraft(ana.id, "Noon")
  const { key } = t.composers()[0]
  const detail = () => t.push({ type: "feed.detail", id: t.last("feed.detail").id, item: { ...ana, seen: ["reviewed"], thread: [{ from: ana.from!, at: 1, text: "Lunch?", app: "gmail" }] } })
  if (when === "typing" || when === "press") detail()
  expect(t.composers()[0].shown).toBeUndefined()
  if (when === "typing") t.client.setReplyDraft(ana.id, "Noon works")
  await vi.advanceTimersByTimeAsync(1_600)
  const first = t.last("mail.draft.save")
  const press = when === "press" || when === "late" || when === "missing"
  const sending = press && t.client.sendReplies([{ item: ana.id, text: "Noon" }], "send", await t.approve({ item: ana.id, text: "Noon" }))
  if (when === "late") detail()
  if (when === "queued") inWriter(t, field, "click")
  t.push({ type: "mail.draft", id: first.id, draft: "d1", version: 1, opened: "r1" } as never)
  await flush()
  if (press) {
    const sent = t.last("feed.submit")
    expect(sent.replies).toEqual([{ item: ana.id, text: "Noon", key, over: 1, ticket: expect.any(String), seen: when === "press" ? ["reviewed"] : [] }])
    t.push({ type: "feed", id: sent.id, sent: [], failed: [{ item: ana.id, error: "No" }] })
    await sending
  }
  if (when !== "queued") inWriter(t, field, "open")
  const edit = { key, [field]: ["bob@example.com"] }
  const reviewed = when === "typing" || when === "press"
  if (!reviewed) {
    await vi.advanceTimersByTimeAsync(4_000)
    expect(t.count("mail.draft.save")).toBe(1)
    desk.close(key)
    expect(desk.answer(thread(), "reply")).toBe(key)
    expect(t.composers()).toMatchObject([{ ...edit, touched: true }])
    expect(t.composers()[0].shown).toBeUndefined()
    const { el, unmount } = mountWriter(t)
    try {
      expect(t.composers()[0].shown).toBeUndefined()
      act(() => Array.from(el.querySelectorAll("button")).find((one) => one.textContent === "Save changes")!.click())
    } finally {
      unmount()
    }
  }
  await vi.advanceTimersByTimeAsync(2_000)
  expect(t.count("mail.draft.save")).toBe(2)
  const save = t.last("mail.draft.save")
  expect(save).toMatchObject({ base: 1, compose: { ...edit, draft: "d1", shown: [reviewed ? "reviewed" : "m1"], opened: "r1", opened_people: { to: ["ana@example.com"], bcc: [] } } })
  t.push({ type: "mail.draft", id: save.id, draft: "d1", version: 2, opened: "r2" } as never)
  await flush()
  expect(t.composers()).toMatchObject([{ ...edit, draft: "d1", base: 2, saved: "saved" }])
  expect(t.count("mail.send")).toBe(0)
  expect(t.count("mail.draft.discard")).toBe(0)
})

it.each(["spent", "old"] as const)("keeps later edits when a words-only save returns %s", async (result) => {
  const t = await addsWhileSending()
  await vi.advanceTimersByTimeAsync(2_000)
  const save = t.last("mail.draft.save")
  expect(save.compose.text).toBe("Bring the contract too")
  if (result === "old") {
    t.client.mail.desk!.composer(t.used, { to: ["bob@example.com"], touched: true })
    await t.goes()
    t.push({ type: "mail.draft", id: save.id, draft: "d1", version: 2, opened: "stale" } as never)
  } else {
    t.push({ type: "error", id: save.id, error: OVER_ERROR.sent } as never)
    await flush()
    await t.goes()
  }
  await flush()
  const left = t.composers()[0]
  expect(left).toMatchObject({ text: "Bring the contract too", base: 0, touched: true })
  if (result === "old") expect(left.to).toEqual(["bob@example.com"])
  expect(left.key).not.toBe(t.used)
  for (const value of [left.draft, left.opened, left.discardRevision, left.sourceRecipients]) expect(value).toBeUndefined()
  await vi.advanceTimersByTimeAsync(2_000)
  expect(t.last("mail.draft.save")).toMatchObject({ base: 0, compose: { key: left.key, to: left.to } })
  expect(t.last("mail.draft.save").compose.draft).toBeUndefined()
})

it("sends what he adds while Home's Send is on its way under a key of its own", async () => {
  const t = await addsWhileSending()
  await t.goes()
  await t.saved({ draft: "d2", version: 2 })
  expect(t.composers()).toMatchObject([{ text: "Bring the contract too", draft: "d2", base: 2 }])
  const { key } = t.composers()[0]
  expect(key).not.toBe(t.used)
  t.push({ type: "feed", items: [{ ...next, draft: "Bring the contract too", saved_reply: { version: 2, thread: "t1", key } }] } as never)
  await flush()
  const sending = t.client.sendReplies([{ item: next.id, text: "Bring the contract too" }], "send2", await t.approve({ item: next.id, text: "Bring the contract too" }))
  await flush()
  expect(t.last("feed.submit").replies).toMatchObject([{ key, over: 2 }])
  t.push({ type: "feed", id: t.last("feed.submit").id, sent: [], failed: [{ item: next.id, error: "Someone wrote since" }] } as never)
  await sending
  await t.sendMail(key)
  await flush()
  expect(t.last("mail.submit").compose).toMatchObject({ key, text: "Bring the contract too" })
})

it("keeps what he added when the connection drops during its own Send from Home", async () => {
  const t = await addsWhileSending()
  await t.goes()
  await t.saved({ draft: "d2", version: 2 })
  t.push({ type: "feed", items: [{ ...next, saved_reply: { version: 2, thread: "t1", key: t.composers()[0].key } }] } as never)
  await flush()
  t.client.setReplyDraft(next.id, "Bring the contract and the annex")
  void t.client.sendReplies([{ item: next.id, text: "Bring the contract and the annex" }], "send2", await t.approve({ item: next.id, text: "Bring the contract and the annex" }))
  await flush()
  t.push({ type: "connection", state: "offline" } as never)
  t.push({ type: "connection", state: "online" } as never)
  await flush()
  const { id, keys = [] } = t.last("mail.outbox")
  t.push({ type: "mail.outbox", id, items: [], spent: keys.filter((one: string) => one === t.used), over: [] } as never)
  await flush()
  expect(t.composers()).toMatchObject([{ text: "Bring the contract and the annex" }])
})

for (const edit of [false, true]) it(`matches the Home writer, not the previous draft, when another window sends (edited: ${edit})`, async () => {
  const t = open()
  await flush()
  const desk = t.client.mail.desk!
  desk.composer(mailReply.key, { ...mailReply, draft: "old", base: 2, saved: "saved" })
  t.push(elsewhere(3))
  await flush()
  const replied = (thread: string, key: string, draft: string) => t.push({ type: "mail.replied", account: "work", thread, key, draft } as never)
  replied("t1", "older", "old")
  replied("t2", "other-key", "target")
  expect(t.composers()).toMatchObject([{ base: 3, text: "Rewritten elsewhere" }])
  if (edit) desk.composer(mailReply.key, { text: "One more thing", touched: true })
  replied("t1", "other-key", "target")
  await flush()
  if (edit) {
    expect(t.composers()).toMatchObject([{ base: 0, text: "One more thing", touched: true }])
    expect(t.composers()[0].key).not.toBe(mailReply.key)
  } else expect(t.composers()).toEqual([])
  expect(t.count("mail.send") + t.count("mail.draft.discard")).toBe(0)
})

it("lets what he added go once he has rewritten and sent it in another window", async () => {
  const t = await addsWhileSending()
  await t.goes()
  await t.saved({ draft: "d2", version: 2 })
  t.push(elsewhere(3, next))
  await flush()
  expect(t.composers()).toMatchObject([{ text: "Rewritten elsewhere", base: 3 }])
  t.push({ type: "mail.replied", account: "work", thread: "t1", draft: "d2", key: "other-key" } as never)
  const saves = t.count("mail.draft.save")
  await vi.advanceTimersByTimeAsync(5_000)
  expect(t.composers()).toEqual([])
  expect(t.count("mail.draft.save")).toBe(saves)
})

it.each([undefined, 1])("keeps later Home edits without adopting a non-advancing draft: %s", async (version) => {
  const t = await addsWhileSending()
  await vi.advanceTimersByTimeAsync(1_600)
  const save = t.last("mail.draft.save")
  await t.goes()
  t.push({ type: "mail.draft", id: save.id, draft: "d2", version } as never)
  await flush()
  expect(t.composers()).toMatchObject([{ text: "Bring the contract too", base: 0, touched: true }])
  expect(t.composers()[0].draft).toBeUndefined()
  await vi.advanceTimersByTimeAsync(1_600)
  expect(t.last("mail.draft.save")).toMatchObject({ base: 0, compose: { key: t.composers()[0].key } })
  expect(t.last("mail.draft.save").compose.draft).toBeUndefined()
  expect(t.count("mail.draft.discard")).toBe(0)
})

it("goes on in the draft a save made of what he added, when Home's Send ends before that save", async () => {
  const t = await addsWhileSending()
  await vi.advanceTimersByTimeAsync(1_600)
  const save = t.last("mail.draft.save")
  expect(save.compose.text).toBe("Bring the contract too")
  await t.goes()
  t.push({ type: "mail.draft", id: save.id, draft: "d2", version: 2 } as never)
  await flush()
  t.push({ type: "feed", items: [{ ...next, draft: "Bring the contract too", saved_reply: { version: 2, thread: "t1", key: t.used } }] } as never)
  await flush()
  expect(t.composers()).toMatchObject([{ text: "Bring the contract too", draft: "d2", base: 2 }])
  expect(t.composers()[0].other).toBeUndefined()
  await vi.advanceTimersByTimeAsync(2_000)
  expect(t.last("mail.draft.save")).toMatchObject({ base: 2, compose: { key: t.composers()[0].key, draft: "d2" } })
  expect(t.count("mail.draft.discard")).toBe(0)
})

for (const pick of ["Home", "Mail", "stale", "hidden", "send"]) it(`keeps a bound edit over the Gmail words shown only on Home: ${pick}`, async () => {
  const t = open()
  await flush()
  const desk = t.client.mail.desk!, msg = draftIn("d1", "Noon")
  const before = { ...(thread(msg) as object), saved: 6, saved_draft: "d1", saved_opened: msg.id }
  desk.resume(before as never, msg as never)
  const { key } = t.composers()[0]
  desk.composer(key, { text: "Make it two", touched: true })
  const item = { ...ana, draft: undefined, saved_reply: { thread: "t1", version: 7, ...(pick !== "hidden" && { gmail: "Later" }) } }
  t.push({ type: "feed", items: [item] } as never)
  await flush()
  expect(t.composers()[0]).toMatchObject({ draft: "d1", base: 6, other: { version: 7 } })
  if (pick === "Mail") desk.writing.separate(key)
  else t.client.settleReply(pick === "stale" ? { ...item, saved_reply: { ...item.saved_reply, version: 6 } } : item, true)
  const kept = t.composers()[0]
  expect(kept.text).toBe("Make it two")
  if (pick === "stale" || pick === "hidden") expect(kept.other?.version).toBe(7)
  else if (pick === "Mail") expect([kept.other, kept.base, kept.draft, kept.touched]).toEqual([undefined, undefined, undefined, false])
  else {
    expect(kept).toMatchObject({ key, base: 7, touched: true })
    expect([kept.other, kept.draft, kept.opened, kept.sourceRecipients]).toEqual([undefined, undefined, undefined, undefined])
  }
  if (pick === "send") {
    const edits = { to: ["lee@example.com"], cc: ["cc@example.com"], bcc: ["blind@example.com"] }
    desk.composer(key, { ...edits, touched: true })
    const loading = desk.thread("work", "t1", true)
    const next = draftIn("d2", "Later")
    t.push({ type: "mail.thread", id: t.last("mail.thread").id, thread: { ...(thread(next) as object), saved: 7, saved_draft: "d2", saved_opened: next.id } } as never)
    await loading
    await t.sendMail(key)
    expect(t.count("mail.submit")).toBe(1)
    const undo = desk.takeBack(key)
    await flush()
    t.push({ type: "mail.outbox", id: t.last("mail.unsend").id, items: [] } as never)
    await undo
    const restored = t.composers()[0]
    const people = { to: mailReply.to, bcc: [] }
    expect(restored).toMatchObject({ ...edits, sourceRecipients: { id: next.id, cc: [], people } })
    await t.sendMail(restored.key)
    expect(t.last("mail.submit").compose).toMatchObject({ ...edits, base: 7, draft: "d2", opened: next.id, opened_cc: [], opened_people: people, shown: ["m1"] })
  }
  await vi.advanceTimersByTimeAsync(2_000)
  expect(t.count("mail.draft.save")).toBe(pick === "Home" ? 1 : 0)
  if (pick === "Home") expect(t.last("mail.draft.save")).toMatchObject({ base: 7, compose: { text: kept.text } })
  expect(t.count("mail.draft.discard")).toBe(0)
})

it("reviews a held Home choice after retries stop, without adopting a question on refresh or close", async () => {
  const t = open()
  await flush()
  const desk = t.client.mail.desk!, { key, text } = mailReply
  desk.composer(key, { ...mailReply, base: 1, draft: "old", discardRevision: "m-old", shown: ["earlier"], touched: true })
  const item = { ...ana, draft: undefined, saved_reply: { version: 7, thread: "t1", gmail: "Noon" } }
  t.push({ type: "feed", items: [item] } as never)
  await flush()
  t.client.settleReply(t.client.state.feed[0], true)
  for (const wait of [1_500, 5_000, 30_000]) {
    await vi.advanceTimersByTimeAsync(wait)
    const save = t.last("mail.draft.save")
    expect(save).toMatchObject({ base: 7, compose: { shown: ["earlier"], text } })
    expect(save.compose.draft).toBeUndefined()
    t.push({ type: "error", id: save.id, error: DRAFT_INCOMING } as never)
    await flush()
  }
  expect(t.count("mail.draft.save")).toBe(3)
  const read = desk.thread("work", "t1", true)
  t.push({ type: "mail.thread", id: t.last("mail.thread").id, thread: { ...(thread(draftIn("d1", "Noon")) as object), saved: 7, saved_draft: "d1", saved_opened: "m-d1" } } as never)
  await read
  desk.close(key)
  await vi.advanceTimersByTimeAsync(60_000)
  expect(t.count("mail.draft.save")).toBe(3)
  expect(t.composers()[0]).toMatchObject({ text, base: 7, shown: ["earlier"], saved: "failed", shut: true })
  desk.composer(key, { shut: undefined })
  const { el, unmount } = mountWriter(t)
  try {
    act(() => Array.from(el.querySelectorAll("button")).find((one) => one.textContent === "Save changes")!.click())
  } finally {
    unmount()
  }
  await t.saved({ draft: "d2", version: 8, opened: "r2" })
  expect(t.count("mail.draft.save")).toBe(4)
  expect(t.last("mail.draft.save")).toMatchObject({ base: 7, compose: { text, shown: ["m1"] } })
  expect(t.composers()[0]).toMatchObject({ text, base: 8, draft: "d2", saved: "saved" })
  expect(t.count("mail.send") + t.count("mail.draft.discard")).toBe(0)
})

for (const native of [true, false]) for (const home of [true, false]) for (const when of ["before", "during", "after", "undo", "undo during", "undo after"]) {
  it(`Mail Send ${when} autosave: ${native ? "Gmail" : "Mail"} draft chosen in ${home ? "Home" : "Mail"}`, async () => {
    const item = { ...ana, draft: undefined, saved_reply: { version: 7, thread: "t1", gmail: "Noon" } }
    const t = open({ items: [home && native ? item : ana] })
    await flush()
    const desk = t.client.mail.desk!, text = "Make it two"
    const read = { ...(thread(draftIn("d1", "Noon")) as object), saved: 7, saved_draft: "d1", ...(native && { saved_opened: "m-d1" }) }
    if (home) {
      t.client.setReplyDraft(ana.id, text)
      if (!native) t.push({ type: "feed", items: [{ ...ana, draft: "Noon", saved_reply: { version: 7, thread: "t1", key: "other" } }] } as never)
      await flush()
      expect(t.composers()[0].other?.version).toBe(7)
      t.client.settleReply(t.client.state.feed[0], true)
    }
    desk.go({ account: "work", id: "t1" })
    t.push({ type: "mail.thread", id: t.last("mail.thread").id, thread: read } as never)
    await flush()
    if (!home) {
      const key = desk.answer(read as never, "reply")!
      desk.composer(key, { text, touched: true })
    }
    const { key } = t.composers()[0]
    expect(t.composers()[0]).toMatchObject({ text, base: 7 })
    const during = when.endsWith("during"), after = when.endsWith("after"), saving = during || after
    if (saving) await vi.advanceTimersByTimeAsync(1_500)
    const saved = async () => {
      const request = t.last("mail.draft.save")
      expect(request).toMatchObject({ base: 7, compose: { text } })
      t.push({ type: "mail.draft", id: request.id, version: 8, draft: home && native ? "d2" : "d1", opened: "m8" } as never)
      await flush()
    }
    if (after) await saved()
    if (during) {
      await t.sendMail(key)
      expect(t.count("mail.submit")).toBe(0)
      await saved()
      expect(t.count("mail.submit")).toBe(0)
    }
    await t.sendMail(key)
    const back = when.startsWith("undo") && desk.takeBack(key)
    const expected = { text, shown: ["m1"], base: saving ? 8 : 7, draft: home && native && saving ? "d2" : "d1" }
    if (back) {
      await flush()
      t.push({ type: "mail.outbox", id: t.last("mail.unsend").id, items: [] } as never)
      await back
      const restored = t.composers()[0]
      expect(restored).toMatchObject(expected)
      if (!saving && native) expect(restored.opened).toBe("m-d1")
      await t.sendMail(restored.key)
    }
    expect(t.last("mail.submit").compose).toMatchObject(expected)
    expect(t.last("mail.submit").compose.opened).toBe(saving || (home && !native) ? undefined : "m-d1")
    expect(t.count("mail.draft.discard")).toBe(0)
  })
}

for (const change of ["version", "revision", "duplicate", "unrelated"]) it(`doesn't rebind a native choice: ${change}`, async () => {
  const t = open({ items: [{ ...ana, draft: undefined, seen: ["m1"], saved_reply: { thread: "t1", version: 7, gmail: "Noon" } }] })
  await flush()
  t.client.setReplyDraft(ana.id, "Make it two")
  t.client.settleReply(t.client.state.feed[0], true)
  const desk = t.client.mail.desk!
  const loading = desk.thread("work", "t1", true)
  const msg = draftIn("d1", "Noon")
  const messages = change === "duplicate" ? [msg, msg] : change === "unrelated" ? [draftIn("d2", "Noon")] : [msg]
  t.push({ type: "mail.thread", id: t.last("mail.thread").id, thread: { ...(thread(...messages) as object),
    saved: change === "version" ? 8 : 7, saved_draft: "d1", saved_opened: change === "revision" ? "other" : msg.id } } as never)
  await loading
  await t.sendMail(t.composers()[0].key)
  expect(t.count("mail.submit")).toBe(0)
  expect(t.composers()[0].draft).toBeUndefined()
})

for (const action of ["keep", "use", "undo", "newer", "unnamed", "pending", "begun"]) it(`binds a Home version without reusing another draft or a later review (${action})`, async () => {
  const t = open()
  await flush()
  const desk = t.client.mail.desk!
  if (action !== "begun") desk.composer(mailReply.key, { ...mailReply, base: 1, draft: "old", discardRevision: "m-old", shown: ["m1"], touched: true })
  t.push(elsewhere(9))
  await flush()
  const key = action === "begun" ? desk.answer({ ...(thread(draftIn("old", "Old")) as object), saved: 1, saved_draft: "old" } as never, "reply")! : mailReply.key
  if (action !== "begun") desk.writing.settle(key, action !== "use")
  const text = action === "use" || action === "begun" ? "Rewritten elsewhere" : mailReply.text
  expect(t.composers()[0]).toMatchObject({ base: 9, text })
  expect(t.composers()[0].draft).toBeUndefined()
  expect(t.count("mail.send")).toBe(0)
  if (action === "pending") await vi.advanceTimersByTimeAsync(1_500)
  await t.sendMail(key)
  expect(t.count("mail.submit")).toBe(0)
  if (action === "pending") {
    const save = t.last("mail.draft.save")
    expect(save).toMatchObject({ base: 9, compose: { shown: ["m1"], text } })
    t.push({ type: "mail.draft", id: save.id, draft: "target", opened: "m10", version: 10 } as never)
    await flush()
    expect(t.count("mail.submit")).toBe(0)
    await t.sendMail(key)
    expect(t.last("mail.submit").compose).toMatchObject({ text, draft: "target", base: 10 })
    return
  }
  const loading = desk.thread("work", "t1", true)
  const read = { ...(thread(draftIn("target", "Rewritten elsewhere"), draftIn("other", "Other")) as object),
    saved: action === "newer" ? 10 : 9, saved_draft: action === "unnamed" ? undefined : "target", seen: ["m1", "m2"] }
  t.push({ type: "mail.thread", id: t.last("mail.thread").id, thread: read } as never)
  await loading
  await t.sendMail(key)
  const back = action === "undo" && desk.takeBack(key)
  const chosen = { text, base: 9, draft: "target", shown: ["m1"] }
  if (back) {
    await flush()
    t.push({ type: "mail.outbox", id: t.last("mail.unsend").id, items: [] } as never)
    await back
    expect(t.count("mail.submit")).toBe(1)
    expect(t.composers()[0]).toMatchObject(chosen)
    await t.sendMail(t.composers()[0].key)
  }
  if (action === "newer" || action === "unnamed") {
    expect(t.count("mail.submit")).toBe(0)
    expect(t.composers()[0].draft).toBeUndefined()
  } else {
    expect(t.count("mail.submit")).toBe(back ? 2 : 1)
    expect(t.last("mail.submit").compose).toMatchObject(chosen)
    expect(t.last("mail.submit").compose.opened).toBeUndefined()
  }
  expect(t.count("mail.draft.discard")).toBe(0)
  expect(t.count("mail.draft.save")).toBe(0)
})

it("opens the draft Home shows among several, and asks when another window has changed it", async () => {
  const t = open()
  await flush()
  const desk = t.client.mail.desk!, several = { ...(thread(draftIn("d1", "To Ana"), draftIn("d2", "To the lawyer")) as object), saved: 4, saved_draft: "d1" } as never
  const key = desk.answer(several, "reply")!
  expect(t.composers()).toMatchObject([{ key, draft: "d1", text: "To Ana", base: 4 }])
  desk.composer(key, { text: "To Ana. Best", touched: true })
  t.push(elsewhere(9))
  await flush()
  expect(t.composers()).toMatchObject([{ text: "To Ana. Best", other: { version: 9, text: "Rewritten elsewhere" } }])
})

it("keeps the card's words for his pick whatever becomes of the reply in Mail", async () => {
  for (const what of ["newer", "newer to more", "newer while he types", "sent", "sent while he types"]) {
    localStorage.clear()
    const t = open({ mail: false })
    t.client.setReplyDraft(ana.id, "From the card")
    const desk = t.client.mail.start(MailDesk)
    desk.composer("mail-key-1", { ...mailReply, draft: "d1", saved: "saved", base: 1 })
    await flush()
    expect(t.composers()[0].other).toEqual({ text: "From the card" })
    if (what.endsWith("types")) desk.composer("mail-key-1", { text: "From Mail, and more", touched: true })
    if (what === "newer to more") t.push({ type: "feed", items: [{ ...ana, draft: undefined, saved_reply: { version: 9, thread: "t1", key: "other-key" } }] } as never)
    else if (what.startsWith("newer")) t.push(elsewhere(9))
    else t.push({ type: "mail.replied", account: "work", thread: "t1", draft: "d1", key: "mail-key-1" } as never)
    await flush()
    const [one, ...rest] = t.composers()
    expect.soft(rest, what).toEqual([])
    expect.soft([one.text, one.other], what).toEqual({
      newer: ["Rewritten elsewhere", { text: "From the card" }], "newer to more": ["From the card", { version: 9 }], "newer while he types": ["From Mail, and more", { text: "From the card" }],
      sent: ["From the card", undefined], "sent while he types": ["From Mail, and more", { text: "From the card" }],
    }[what])
    expect.soft(one.key === "mail-key-1", what).toBe(what.startsWith("newer"))
  }
})

it("never deletes a draft another window has put newer words in, unless he turned them down", async () => {
  for (const how of ["close", "discard", "from", "kept"] as const) for (const picked of [false, true]) {
    localStorage.clear()
    const t = open()
    await flush()
    const desk = t.client.mail.desk!
    const key = desk.answer({ ...(thread(draftIn("d1", mailReply.text)) as object), saved: 1 } as never, "reply")!
    desk.composer(key, { ...(how === "close" && { text: "" }), touched: true })
    t.push(elsewhere(9))
    await flush()
    expect(t.composers()[0].other).toMatchObject({ version: 9 })
    if (how === "from") {
      desk.from(key, "home")
      expect(t.composers()[0]).toMatchObject({ account: "work", draft: "d1", other: { version: 9 } })
      expect(t.count("mail.draft.discard")).toBe(0)
      t.push({ type: "apps", apps: [{ slug: "gmail", name: "Gmail", status: "connected", accounts: [
        { key: "work", account: "me@example.com", status: "connected" },
        { key: "home", account: "home@example.com", status: "connected" },
      ] }] } as Inbound)
      await flush()
    }
    if (how === "kept") desk.composer(key, { kept: [{ id: "f", name: "a.pdf", mime: "application/pdf", size: 1 }] as never })
    if (picked) desk.writing.settle(key, true)
    if (how === "from") desk.from(key, "home")
    else desk[how === "close" ? "close" : "discard"](key)
    await vi.advanceTimersByTimeAsync(8_000)
    expect.soft(t.sent.filter((m) => m.type === "mail.draft.discard").map((m) => m.draft), how).toEqual(picked ? ["d1"] : [])
    if (how === "from") expect(t.composers()[0].account).toBe("home")
    if (picked) expect.soft(t.last("mail.draft.discard"), how).toMatchObject({ opened: "m-d1" })
    if (how === "from") expect.soft(t.composers()[0].other).toBeUndefined()
  }
})

it("deletes his own draft when he discards it with the card's words still unpicked", async () => {
  const t = open({ mail: false })
  t.client.setReplyDraft(ana.id, "From the card")
  const desk = t.client.mail.start(MailDesk)
  const key = desk.answer({ ...(thread(draftIn("d1", mailReply.text)) as object), saved: 1 } as never, "reply")!
  await flush()
  expect(t.composers()[0].other).toEqual({ text: "From the card" })
  desk.discard(key)
  await flush()
  expect(t.last("mail.draft.discard")).toMatchObject({ draft: "d1", opened: "m-d1" })
})

it("doesn't turn a Home choice or a send snapshot into permission to discard", async () => {
  for (const how of ["close", "discard", "from", "kept"] as const) {
    localStorage.clear()
    const t = open()
    await flush()
    const desk = t.client.mail.desk!
    desk.composer("mail-key-1", { ...mailReply, ...(how === "close" && { text: "" }), draft: "d1", base: 1, opened: "send-only", touched: true })
    t.push(elsewhere(9))
    await flush()
    expect(t.composers()[0].other).toMatchObject({ version: 9 })
    desk.writing.settle("mail-key-1", true)
    if (how === "kept") desk.composer("mail-key-1", { kept: [{ id: "f", name: "a.pdf", mime: "application/pdf", size: 1 }] as never })
    if (how === "from") desk.from("mail-key-1", "home")
    else desk[how === "close" ? "close" : "discard"]("mail-key-1")
    await vi.advanceTimersByTimeAsync(8_000)
    expect.soft(t.count("mail.draft.discard"), how).toBe(0)
  }
})

it("opens a reply he closed before picking when he clicks its draft", async () => {
  const t = open()
  await flush()
  const desk = t.client.mail.desk!
  desk.composer("mail-key-1", { ...mailReply, draft: "d1", base: 1, touched: true })
  t.push(elsewhere(9))
  await flush()
  desk.close("mail-key-1")
  expect(t.composers()).toMatchObject([{ shut: true }])
  desk.resume({ ...(thread(draftIn("d1", "Rewritten elsewhere")) as object), saved: 9 } as never, draftIn("d1", "Rewritten elsewhere") as never)
  expect(t.composers()).toMatchObject([{ key: "mail-key-1", text: "From Mail", other: { text: "Rewritten elsewhere" } }])
  expect(t.composers()[0].shut).toBeUndefined()
})

it("goes on from the save that was still running when he takes a Send back", async () => {
  const t = open()
  await flush()
  const desk = t.client.mail.desk!
  desk.composer("mail-key-1", { ...mailReply, text: "One", draft: "d1", saved: "saved", base: 1 })
  desk.composer("mail-key-1", { text: "One two", touched: true })
  await vi.advanceTimersByTimeAsync(1_600)
  desk.submit("mail-key-1")
  await flush()
  t.push({ type: "mail.draft", id: t.last("mail.draft.save").id, draft: "d1", version: 2 } as never)
  await flush()
  expect(t.count("mail.submit")).toBe(0)
  await t.sendMail("mail-key-1")
  const { id, compose } = t.last("mail.submit")
  t.push({ type: "mail.outbox", id, items: [{ key: "mail-key-1", account: "work", state: "held", to: ["ana@example.com"], subject: "Re: Lunch?", at: Date.now(), due: Date.now() + 9_000, thread: "t1", compose }], spent: [] } as never)
  await flush()
  void desk.takeBack("mail-key-1")
  await flush()
  t.push({ type: "mail.outbox", id: t.last("mail.unsend").id, items: [] } as never)
  await flush()
  expect(t.composers()).toMatchObject([{ text: "One two", draft: "d1", base: 2 }])
})

it("saves his next reply at once when the connection cut off a discard", async () => {
  const t = open()
  await flush()
  const desk = t.client.mail.desk!
  desk.composer("mail-key-1", { ...mailReply, draft: "d1", saved: "saved", base: 1 })
  desk.discard("mail-key-1")
  t.push({ type: "connection", state: "offline" } as never)
  desk.composer("mail-key-2", { ...mailReply, key: "mail-key-2", text: "Another", touched: true })
  t.push({ type: "connection", state: "online" } as never)
  await vi.advanceTimersByTimeAsync(3_000)
  expect(t.last("mail.draft.save")?.compose.text).toBe("Another")
})

it("won’t submit a Gmail reply on a summary press or an older connection", async () => {
  for (const features of [[], ["gmail.review.v1"]]) {
    const t = open({ features })
    await t.client.sendReplies([{ item: ana.id, text: "Yes" }], "send")
    expect(t.count("feed.send") + t.count("feed.submit") + t.count("feed.review")).toBe(0)
    expect(t.client.state.errors.send).toMatch(features.length ? /Review/ : /Update/)
  }
})

it("does not negotiate Gmail replies from cached or different feature lists", async () => {
  const t = open()
  await flush()
  const reply = { item: ana.id, text: "Yes" }
  const approval = await t.approve(reply)
  const desk = t.client.mail.desk!
  const compose = { account: "work", key: "compose-1", subject: "Lunch", thread: "t1", to: ["ana@example.com"], text: "Yes" }
  t.push({ type: "connection", state: "offline" } as never)
  t.push({ type: "connection", state: "online" } as never)
  for (const types of [undefined, [MAIL_CAPABILITY, "gmail.reply.once"]]) {
    if (types) t.push({ type: "features", types } as Inbound)
    await expect(t.client.reviewReply(reply)).rejects.toThrow(/update Remy/i)
    await expect(desk.reviewReply(compose)).rejects.toThrow(/update Remy/i)
    await t.client.sendReplies([reply], "answer", approval)
    expect(t.client.state.errors.answer).toMatch(/update Remy/i)
    expect(t.count("feed.review")).toBe(1)
    for (const verb of ["mail.review", "feed.submit", "mail.submit", "feed.send", "mail.send"]) expect(t.count(verb)).toBe(0)
  }
})

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { toast } from "sonner"
import { reviewed } from "./reply-bridge.fixture"
import contract from "../../../../../brain/src/mail-contract.ts?raw"
import homeLink from "../../../Sources/Remy/HomeLink.swift?raw"
import type { MailAnswer, MailChange, MailCompose, MailOut, MailRequest, MailRow, MailThread } from "@/lib/mail"
import { composeOf, ready } from "@/lib/mail-compose"
import { MAIL_FALLBACK_MS, resetMailFallback } from "@/lib/mail-fallback"
import { unanswered } from "@/lib/mail-needs"
import { mailKey } from "@/lib/mail-rows"
import { openMail } from "@/lib/mail"
import { MailDesk } from "./mail"
import type { ConnectedApp, Inbound, MailRow as HomeRow } from "./types"

vi.mock("@/lib/mail", async (load) => ({ ...await load<typeof import("@/lib/mail")>(), openMail: vi.fn() }))
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { error: vi.fn(), dismiss: vi.fn() }) }))

const HOUR = 3_600_000
const NOW = Date.UTC(2026, 11, 21, 18)
type Sent = MailRequest & Record<string, any>

const row = (id: string, hoursAgo: number, change: Partial<MailRow> = {}): MailRow => ({
  id, account: "work", subject: "Subject " + id, people: [{ name: "Ana Lim", email: "ana@example.com" }], snippet: "Snippet " + id,
  at: NOW - hoursAgo * HOUR, unread: true, starred: false, labels: ["INBOX", "UNREAD"], messages: [id + "-1"], ...change,
})
const thread = (id: string, account = "work"): MailThread => ({
  id, account, subject: "Subject " + id, labels: ["INBOX", "UNREAD"],
  messages: [{ id: id + "-1", from: { name: "Ana Lim", email: "ana@example.com" }, to: [], cc: [], at: NOW, labels: ["INBOX", "UNREAD"], snippet: "", text: "Hello", files: [] }],
})
const gmail = (...keys: string[]): ConnectedApp => ({ slug: "gmail", name: "Gmail", status: "connected", accounts: keys.map((key) => ({ key, account: key + "@example.com", status: "connected" })) })

function setup(keys = ["work", "home"], auto = true) {
  const sent: Sent[] = []
  const accept = reviewed((frame) => desk.receive(frame))
  const desk: MailDesk = new MailDesk((message) => { sent.push(message as Sent); if (auto) accept(message) })
  const home = { connection: "online" as "online" | "offline", features: ["gmail.reply.once", "mail.v1"], apps: [gmail(...keys)], loaded: { apps: true } as never, settings: null as never, mail: null as HomeRow[] | null, reading: [] as string[] }
  const sync = (change: Partial<typeof home> = {}) => desk.sync(Object.assign(home, change))
  sync()
  const last = <T extends MailRequest["type"]>(type: T) => sent.filter((message): message is Extract<Sent, { type: T }> => message.type === type || (type === "mail.send" && message.type === "mail.commit")).at(-1)!
  const say = (message: MailAnswer | Inbound) => desk.receive(message as Inbound)
  const page = (id: string, account: string, rows: MailRow[], left: number, next?: string) =>
    say({ type: "mail.page", id, page: { account, rows: rows.map((entry) => ({ ...entry, account })), ...(next && { next }) }, left })
  const ids = () => desk.snapshot().list.rows.map((entry) => entry.id)
  const open = async (rows: MailRow[], next?: string) => {
    desk.open({ label: "INBOX" }, "work")
    page(last("mail.list").id, "work", rows, 0, next)
    await flush()
  }
  return { desk, sent, sync, last, say, page, ids, open, count: (type: string) => sent.filter((message) => message.type === type || (type === "mail.send" && message.type === "mail.commit")).length }
}
const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve() }

beforeEach(() => {
  vi.useFakeTimers().setSystemTime(NOW)
  resetMailFallback()
  vi.clearAllMocks()
  vi.stubGlobal("window", new EventTarget())
})
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })

describe("lists", () => {
  it("asks for nothing until the brain offers Mail", () => {
    const { desk, sent, sync } = setup()
    sent.length = 0
    sync({ features: [] })
    desk.open({ label: "INBOX" })
    desk.refresh()
    desk.go({ account: "work", id: "a" })
    vi.advanceTimersByTime(5_000)
    expect(sent).toEqual([])
    expect(desk.snapshot().on).toBe(false)
  })

  it("merges mailboxes by time and holds back mail older than what another mailbox hasn't sent yet", async () => {
    const t = setup()
    t.desk.open({ label: "INBOX" })
    const first = t.last("mail.list")
    t.page(first.id, "work", [row("w1", 1), row("w2", 3)], 1, "work-2")
    t.page(first.id, "home", [row("h1", 2), row("h2", 50)], 0)
    await flush()
    expect(t.ids()).toEqual(["w1", "h1", "w2"])
    expect(t.desk.snapshot().list.more).toBe(true)

    t.desk.more()
    const next = t.last("mail.list")
    expect(next.accounts).toEqual(["work"])
    expect(next.cursors).toEqual({ work: "work-2" })
    t.page(next.id, "work", [row("w3", 20), row("w4", 60)], 0)
    await flush()
    expect(t.ids()).toEqual(["w1", "h1", "w2", "w3", "h2", "w4"])
    expect(t.desk.snapshot().list.more).toBe(false)
  })

  it("joins one conversation that two pages both carry", async () => {
    const t = setup(["work"])
    await t.open([row("a", 1, { messages: ["a-3"], unread: false, labels: ["INBOX"] }), row("b", 2)], "p2")
    t.desk.more()
    t.page(t.last("mail.list").id, "work", [row("a", 5, { messages: ["a-1", "a-2"], people: [{ name: "Bo Reyes", email: "bo@example.com" }] }), row("c", 6)], 0)
    await flush()
    expect(t.ids()).toEqual(["a", "b", "c"])
    const [joined] = t.desk.snapshot().list.rows
    expect(joined.messages).toEqual(["a-1", "a-2", "a-3"])
    expect(joined.people.map((person) => person.name)).toEqual(["Bo Reyes", "Ana Lim"])
    expect(joined.at).toBe(NOW - HOUR)
    expect(joined.unread).toBe(true)
  })

  it("shows a mailbox that works while another fails or never answers, then reads only that one again", async () => {
    const t = setup()
    t.desk.open({ label: "INBOX" })
    const first = t.last("mail.list")
    t.page(first.id, "work", [row("w1", 1)], 1)
    expect(t.ids()).toEqual(["w1"])
    expect(t.desk.snapshot().list.waiting).toEqual(["home"])
    await vi.advanceTimersByTimeAsync(45_000)
    expect(t.desk.snapshot().list).toMatchObject({ waiting: [], errors: [{ account: "home", error: "Gmail didn't answer" }] })
    t.desk.retry("home")
    expect(t.last("mail.list").accounts).toEqual(["home"])
    t.page(t.last("mail.list").id, "home", [row("h1", 0.5)], 0)
    await flush()
    expect(t.ids()).toEqual(["h1", "w1"])
    expect(t.desk.snapshot().list.errors).toEqual([])
  })

  it("adds new mail on a refresh, drops what left the inbox and keeps the older pages", async () => {
    const t = setup(["work"])
    await t.open([row("a", 1), row("b", 2)], "p2")
    t.desk.more()
    t.page(t.last("mail.list").id, "work", [row("c", 30)], 0, "p3")
    await flush()
    t.desk.refresh()
    t.page(t.last("mail.list").id, "work", [row("new", 0), row("b", 2)], 0, "p2-again")
    await flush()
    expect(t.ids()).toEqual(["new", "b", "c"])
    t.desk.more()
    expect(t.last("mail.list").cursors).toEqual({ work: "p3" })
  })

  it("starts the list over when a refresh no longer meets what was there", async () => {
    const t = setup(["work"])
    await t.open([row("a", 40), row("b", 41)], "old")
    t.desk.refresh()
    t.page(t.last("mail.list").id, "work", [row("x", 1), row("y", 2)], 0, "fresh")
    await flush()
    expect(t.ids()).toEqual(["x", "y"])
    t.desk.more()
    expect(t.last("mail.list").cursors).toEqual({ work: "fresh" })
  })

  it("keeps an answer for a list he has left out of the one he's looking at", async () => {
    const t = setup(["work"])
    await t.open([row("a", 1)])
    t.desk.open({ label: "SENT" }, "work")
    const slow = t.last("mail.list")
    t.desk.open({ label: "INBOX" }, "work")
    t.page(slow.id, "work", [row("s", 1)], 0)
    await flush()
    expect(t.ids()).toEqual(["a"])
    t.desk.open({ label: "SENT" }, "work")
    expect(t.ids()).toEqual(["s"])
  })
})

describe("what Home has heard since a list was read", () => {
  const told = (id: string, change: Partial<HomeRow> = {}): HomeRow => ({ id: "gmail:box:" + id + "-1", connection_key: "work", app: "gmail", kind: "reply", title: "Subject " + id, at: NOW - HOUR, mail_kind: "person", matters: true, reply_expected: true, ...change })
  const asks = { kind: "person", matters: true, reply: "yes" } as const
  const listed = async (rows: MailRow[]) => {
    const t = setup(["work"])
    t.desk.open({ label: "INBOX" })
    t.page(t.last("mail.list").id, "work", rows, 0)
    await flush()
    return t
  }

  it("stops counting what he answered or put off there, and counts it again if Home does", async () => {
    const t = await listed(["a", "b", "c"].map((id, i) => row(id, i + 1, { sort: asks })))
    const waiting = () => t.desk.waiting().filter(unanswered).map((entry) => entry.id)
    expect(waiting()).toEqual(["a", "b", "c"])
    t.sync({ mail: [told("a", { answered: true }), told("b", { dealt: true, matters: false }), told("c")] })
    expect(waiting()).toEqual(["c"])
    expect(t.desk.sorting().find((part) => part.id === "reply")?.count).toBe(1)
    t.sync({ mail: [told("a"), told("b"), told("c")] })
    expect(waiting()).toEqual(["a", "b", "c"])
  })

  it("adds nothing to the number after older mail loads, once Home has listed that mail", async () => {
    const unread = { kind: "person", matters: true } as const
    const t = setup(["work"])
    t.sync({ mail: ["a", "b"].map((id) => told(id, { reply_expected: null })) })
    const count = () => t.desk.sorting().find((part) => part.id === "reply")?.count ?? 0
    t.desk.open({ label: "INBOX" })
    t.page(t.last("mail.list").id, "work", [row("a", 1, { sort: unread })], 0, "older")
    await flush()
    await vi.advanceTimersByTimeAsync(MAIL_FALLBACK_MS)
    expect(count()).toBe(1)
    const least = () => [t.desk.sorting().find((part) => part.id === "reply")?.more, t.desk.snapshot().list.needs?.more]
    expect(least()).toEqual([true, true])
    t.desk.more()
    t.page(t.last("mail.list").id, "work", [row("b", 100, { sort: unread }), row("c", 300, { sort: unread })], 0)
    await flush()
    expect(count()).toBe(2)
    expect(least()).toEqual([undefined, undefined])
    await vi.advanceTimersByTimeAsync(MAIL_FALLBACK_MS)
    expect(count()).toBe(2)
  })

  it("still knows an email is answered once a newer one takes its place in Home's rows", async () => {
    const t = await listed([row("a", 1, { sort: asks })])
    t.sync({ mail: [told("a", { answered: true })] })
    t.sync({ mail: [told("a", { id: "gmail:box:a-2", reply_expected: false })] })
    expect(t.desk.waiting().filter(unanswered)).toEqual([])
  })

  it("lists an email again when his reply to it doesn't send", async () => {
    const t = setup(["work"])
    t.desk.open({ label: "INBOX" }, "work", "reply")
    t.page(t.last("mail.list").id, "work", [row("a", 1, { sort: asks })], 0)
    await flush()
    void t.desk.sendMail({ key: "reply-1", account: "work", to: ["ana@example.com"], subject: "Re: Subject a", text: "Yes", thread: "a" })
    await flush()
    const out = (state: MailOut["state"]): MailOut => ({ key: "reply-1", account: "work", state, to: ["ana@example.com"], subject: "Re: Subject a", at: NOW, thread: "a" })
    t.say({ type: "mail.outbox", id: t.last("mail.send").id, items: [out("sending")] })
    await flush()
    t.sync({ mail: [told("a")] })
    expect(t.ids()).toEqual([])
    t.say({ type: "mail.outbox", items: [out("failed")] })
    expect(t.ids()).toEqual(["a"])
  })

  const reply: MailCompose = { key: "reply-1", account: "work", to: ["ana@example.com"], subject: "Re: Subject a", text: "Yes", thread: "a" }
  const sent = (state: MailOut["state"], at: number): MailOut => ({ key: "reply-1", account: "work", state, to: ["ana@example.com"], subject: "Re: Subject a", at, thread: "a" })

  it("keeps an email that arrived after he pressed Send, however late the send is confirmed", async () => {
    const t = setup(["work"])
    t.desk.open({ label: "INBOX" }, "work", "reply")
    t.page(t.last("mail.list").id, "work", [row("a", 1, { sort: asks })], 0)
    await flush()
    void t.desk.sendMail(reply)
    await flush()
    t.say({ type: "mail.outbox", id: t.last("mail.send").id, items: [sent("sending", NOW + 2_000)] })
    await flush()
    t.say({ type: "mail.outbox", items: [sent("sent", NOW + 90_000)] })
    expect(t.ids()).toEqual([])
    t.desk.refresh()
    t.page(t.last("mail.list").id, "work", [row("a", 1, { sort: asks, at: NOW + 1_000, messages: ["a-1", "a-2"] })], 0)
    await flush()
    expect(t.ids()).toEqual(["a"])
  })

  it("leaves it to Gmail's list when it never saw when he pressed Send", async () => {
    const t = setup(["work"])
    t.desk.open({ label: "INBOX" }, "work", "reply")
    t.page(t.last("mail.list").id, "work", [row("a", 1, { sort: asks })], 0)
    await flush()
    void t.desk.loadOutbox()
    t.say({ type: "mail.outbox", id: t.last("mail.outbox").id, items: [sent("sent", NOW)] })
    await flush()
    expect(t.desk.snapshot().outbox).toMatchObject([{ key: "reply-1", state: "sent" }])
    expect(t.ids()).toEqual(["a"])
  })

  it("doesn't count mail Home has judged to want nothing, or speak for a newer message", async () => {
    const t = await listed([row("a", 1, { sort: asks }), row("b", 2, { sort: asks, messages: ["b-1", "b-2"] })])
    t.sync({ mail: [told("a", { reply_expected: false }), told("b", { answered: true })] })
    expect(t.desk.waiting().filter(unanswered).map((entry) => entry.id)).toEqual(["b"])
  })

  it("waits for Home's feed before showing unjudged mail, then keeps waiting for the grace", async () => {
    const t = setup(["work"])
    t.desk.open({ label: "INBOX" }, "work", "reply")
    t.page(t.last("mail.list").id, "work", [row("a", 1, { sort: { kind: "person", matters: true } })], 0)
    await flush()
    expect(t.ids()).toEqual([])
    t.sync({ loaded: { apps: true, feed: true } as never, mail: [told("a", { reply_expected: null })] })
    expect(t.ids()).toEqual([])
    await vi.advanceTimersByTimeAsync(MAIL_FALLBACK_MS)
    expect(t.ids()).toEqual(["a"])
  })

  it("waits while Gmail is still being read, even after the feed starts", async () => {
    const t = setup(["work"])
    t.desk.open({ label: "INBOX" }, "work", "reply")
    t.page(t.last("mail.list").id, "work", [row("a", 1, { sort: { kind: "person", matters: true } })], 0)
    await flush()
    t.sync({ loaded: { apps: true, feed: true } as never, reading: ["gmail"], mail: [] })
    expect(t.ids()).toEqual([])
    t.sync({ reading: [], mail: [] })
    expect(t.ids()).toEqual(["a"])
  })

  it("does not count a maybe verdict after the grace", async () => {
    const t = await listed([row("a", 1, { sort: { kind: "person", matters: true } })])
    t.sync({ loaded: { apps: true, feed: true } as never, mail: [told("a", { reply_expected: null, ask: "Maybe later" })] })
    await vi.advanceTimersByTimeAsync(MAIL_FALLBACK_MS)
    expect(t.desk.waiting().filter(unanswered).map((entry) => entry.id)).toEqual([])
    expect(t.desk.sorting().find((part) => part.id === "reply")?.count).toBeUndefined()
  })
})

describe("search", () => {
  it("filters what's here as he types and asks Gmail once, after he pauses", async () => {
    const t = setup(["work"])
    await t.open([row("a", 1, { subject: "Lease renewal" }), row("b", 2, { subject: "Lunch" })])
    const asked = () => t.sent.filter((message) => message.type === "mail.list" && message.view.query).length
    t.desk.search("l")
    t.desk.search("le")
    t.desk.search("leas")
    expect(t.ids()).toEqual(["a"])
    expect(asked()).toBe(0)
    await vi.advanceTimersByTimeAsync(360)
    expect(asked()).toBe(1)
    expect(t.last("mail.list").view).toEqual({ query: "leas" })
    t.page(t.last("mail.list").id, "work", [row("old", 900, { subject: "Your lease" })], 0)
    await flush()
    expect(t.ids()).toEqual(["a", "old"])
    t.desk.search("")
    expect(t.ids()).toEqual(["a", "b"])
  })

  it("ignores the answer to a search he has typed past", async () => {
    const t = setup(["work"])
    await t.open([row("a", 1)])
    t.desk.search("from:bo", true)
    const first = t.last("mail.list")
    t.desk.search("from:cy", true)
    t.page(first.id, "work", [row("bo", 1, { people: [{ name: "Bo", email: "bo@example.com" }] })], 0)
    await flush()
    expect(t.ids()).toEqual([])
    expect(t.desk.snapshot().list.loading).toBe(true)
  })

  it("finds mail for another page without touching the list on screen", async () => {
    const t = setup()
    await t.open([row("a", 1)])
    const found = t.desk.find("from:ana@example.com", 5)
    const { id } = t.last("mail.list")
    t.say({ type: "mail.page", id, page: { account: "home", rows: [], error: "Signed out" }, left: 1 })
    t.page(id, "work", [row("z", 9), row("y", 8)], 0)
    await expect(found).resolves.toMatchObject({ rows: [{ id: "y" }, { id: "z" }], errors: ["Signed out"] })
    expect(t.ids()).toEqual(["a"])
  })
})

describe("changes", () => {
  it("archives at once, moves to the next conversation, and puts it back when Gmail refuses", async () => {
    const t = setup(["work"])
    await t.open([row("a", 1), row("b", 2), row("c", 3)])
    t.desk.go(t.desk.snapshot().list.rows[1])
    const done = t.desk.change([t.desk.snapshot().list.rows[1]], "archive")
    expect(t.ids()).toEqual(["a", "c"])
    expect(t.desk.snapshot().open).toEqual({ account: "work", id: "c" })
    await flush()
    const change = t.last("mail.change")
    expect(change).toMatchObject({ threads: ["b"], change: "archive" })
    t.say({ type: "mail.changed", id: change.id, done: [], failed: [{ thread: "b", error: "Gmail said no" }] })
    await expect(done).resolves.toEqual({ done: [], failed: ["work:b"] })
    expect(t.ids()).toEqual(["a", "b", "c"])
    expect(toast.error).toHaveBeenCalledWith("Couldn’t archive", expect.objectContaining({ description: "Gmail said no" }))
    expect(t.desk.undo()).toBeUndefined()
  })

  it("keeps the ones Gmail changed when only some fail", async () => {
    const t = setup(["work"])
    await t.open([row("a", 1), row("b", 2), row("c", 3)])
    const done = t.desk.change(t.desk.snapshot().list.rows, "trash")
    expect(t.ids()).toEqual([])
    await flush()
    t.say({ type: "mail.changed", id: t.last("mail.change").id, done: ["a", "c"], failed: [{ thread: "b", error: "Busy" }] })
    await done
    expect(t.ids()).toEqual(["b"])
  })

  it("changes more conversations than the brain takes at once, and loses only the part Gmail refused", async () => {
    const t = setup(["work"])
    await t.open(Array.from({ length: 230 }, (_, i) => row("r" + i, i)))
    const done = t.desk.change(t.desk.snapshot().list.rows, "archive")
    expect(t.ids()).toEqual([])
    const sizes: number[] = []
    for (let i = 0; i < 3; i++) {
      await flush()
      const { id, threads } = t.last("mail.change")
      sizes.push(threads.length)
      t.say(i === 1 ? { type: "error", id, error: "Busy" } : { type: "mail.changed", id, done: threads, failed: [] })
    }
    expect((await done).failed).toHaveLength(100)
    expect(sizes).toEqual([100, 100, 30])
    expect([t.ids().length, t.ids()[0], t.ids().at(-1)]).toEqual([100, "r100", "r199"])
  })

  it("undoes in order, waiting for the change it undoes, and brings the conversation back where it was", async () => {
    const t = setup(["work"])
    await t.open([row("a", 1), row("b", 2), row("c", 3)])
    const done = t.desk.change([t.desk.snapshot().list.rows[1]], "archive")
    await flush()
    expect(t.desk.undo()?.map((entry) => entry.id)).toEqual(["b"])
    expect(t.ids()).toEqual(["a", "b", "c"])
    await flush()
    expect(t.count("mail.change")).toBe(1)
    t.say({ type: "mail.changed", id: t.last("mail.change").id, done: ["b"], failed: [] })
    await done
    await flush()
    expect(t.last("mail.change")).toMatchObject({ threads: ["b"], change: "inbox" })
    t.say({ type: "mail.changed", id: t.last("mail.change").id, done: ["b"], failed: [] })
    await flush()
    expect(t.ids()).toEqual(["a", "b", "c"])
  })

  it("puts a trashed conversation that was archived back in the archive, not the inbox", async () => {
    const t = setup(["work"])
    t.desk.open({}, "work")
    t.page(t.last("mail.list").id, "work", [row("a", 1, { labels: [], unread: false })], 0)
    await flush()
    const answer = async () => { await flush(); t.say({ type: "mail.changed", id: t.last("mail.change").id, done: ["a"], failed: [] }); await flush() }
    void t.desk.change(t.desk.snapshot().list.rows, "trash")
    await answer()
    t.desk.undo()
    await answer()
    await answer()
    expect(t.sent.filter((message) => message.type === "mail.change").map((message) => message.change)).toEqual(["trash", "untrash", "archive"])
    expect(t.ids()).toEqual(["a"])
  })

  it("doesn't let a list that was already on its way undo what he just did", async () => {
    const t = setup(["work"])
    await t.open([row("a", 1), row("b", 2)])
    t.desk.refresh()
    const old = t.last("mail.list")
    const done = t.desk.change([t.desk.snapshot().list.rows[0]], "archive")
    await flush()
    t.say({ type: "mail.changed", id: t.last("mail.change").id, done: ["a"], failed: [] })
    await done
    t.page(old.id, "work", [row("a", 1), row("b", 2)], 0)
    await flush()
    expect(t.ids()).toEqual(["b"])
  })

  it("labels and archives as one step, and one undo takes back both", async () => {
    const t = setup(["work"])
    await t.open([row("a", 1)])
    void t.desk.change(t.desk.snapshot().list.rows, [{ label: "Label_1", on: true }, "archive"])
    expect(t.ids()).toEqual([])
    const changes: MailChange[] = []
    for (let i = 0; i < 4; i++) {
      await flush()
      const message = t.last("mail.change")
      changes.push(message.change)
      t.say({ type: "mail.changed", id: message.id, done: ["a"], failed: [] })
      await flush()
      if (i === 1) t.desk.undo()
    }
    expect(changes).toEqual([{ label: "Label_1", on: true }, "archive", "inbox", { label: "Label_1", on: false }])
    expect(t.ids()).toEqual(["a"])
    expect(t.desk.snapshot().list.rows[0].labels).not.toContain("Label_1")
  })

  it("counts what he has just read, until Gmail's own count says so", async () => {
    const t = setup(["work"])
    const labels = (unread: number) => [{ key: "work", labels: [{ id: "INBOX", name: "Inbox", kind: "system" as const, unread }] }]
    void t.desk.accounts()
    t.say({ type: "mail.accounts", id: t.last("mail.accounts").id, accounts: labels(7) })
    await t.open([row("a", 1), row("b", 2)])
    const done = t.desk.change([t.desk.snapshot().list.rows[0]], "read", { undo: false })
    expect(t.desk.unread("INBOX")).toBe(6)
    await flush()
    t.say({ type: "mail.changed", id: t.last("mail.change").id, done: ["a"], failed: [] })
    await done
    expect(t.desk.unread("INBOX")).toBe(6)
    void t.desk.accounts(true)
    t.say({ type: "mail.accounts", id: t.last("mail.accounts").id, accounts: labels(6) })
    await flush()
    expect(t.desk.unread("INBOX")).toBe(6)
  })
})

describe("conversations", () => {
  it("answers from memory until the list knows of a message it hasn't got", async () => {
    const t = setup(["work"])
    await t.open([row("a", 1)])
    t.desk.prefetch(t.desk.snapshot().list.rows[0])
    t.say({ type: "mail.thread", id: t.last("mail.thread").id, thread: thread("a") })
    await flush()
    t.desk.go({ account: "work", id: "a" })
    expect(t.count("mail.thread")).toBe(1)
    expect(t.desk.threadOf({ account: "work", id: "a" })).toMatchObject({ loading: false, thread: { id: "a" } })
    t.desk.refresh()
    t.page(t.last("mail.list").id, "work", [row("a", 0, { messages: ["a-1", "a-2"] })], 0)
    await flush()
    t.desk.go({ account: "work", id: "a" })
    expect(t.count("mail.thread")).toBe(2)
    expect(t.desk.threadOf({ account: "work", id: "a" })).toMatchObject({ loading: true, thread: { id: "a" } })
  })
})

const compose = (change: Partial<MailCompose> = {}): MailCompose => ({ key: "k1", account: "work", to: ["ana@example.com"], subject: "Hi", text: "Words he wrote", ...change })

describe("sending", () => {
  it("sends one message however often he presses, and shows what the brain says of it", async () => {
    const t = setup(["work"])
    void t.desk.sendMail(compose())
    void t.desk.sendMail(compose())
    expect(t.count("mail.send")).toBe(1)
    expect(t.desk.snapshot().outbox).toMatchObject([{ key: "k1", state: "held" }])
    const out = (state: MailOut["state"], thread?: string): MailOut => ({ key: "k1", account: "work", state, to: ["ana@example.com"], subject: "Hi", at: NOW, thread })
    t.say({ type: "mail.outbox", id: t.last("mail.send").id, items: [out("held")] })
    await flush()
    t.say({ type: "mail.outbox", items: [out("sent", "new")] })
    expect(t.desk.snapshot().outbox).toMatchObject([{ key: "k1", state: "sent" }])
    void t.desk.sendMail(compose())
    expect(t.count("mail.send")).toBe(1)
  })

  it("never sends again by itself: with no answer it asks what the brain has, and keeps his words", async () => {
    const t = setup(["work"])
    void t.desk.sendMail(compose())
    await vi.advanceTimersByTimeAsync(20_000)
    expect(t.count("mail.send")).toBe(1)
    t.say({ type: "mail.outbox", id: t.last("mail.outbox").id, items: [] })
    await flush()
    expect(t.desk.snapshot().outbox).toMatchObject([{ key: "k1", state: "failed", compose: { text: "Words he wrote" } }])
    expect(t.count("mail.send")).toBe(1)
  })

  it("gives his words back on undo, and says when it was too late", async () => {
    const t = setup(["work"])
    void t.desk.sendMail(compose())
    const back = t.desk.unsend("k1")
    t.say({ type: "mail.outbox", id: t.last("mail.unsend").id, items: [] })
    await expect(back).resolves.toMatchObject({ text: "Words he wrote" })
    expect(t.desk.snapshot().outbox).toEqual([])
    void t.desk.sendMail(compose({ key: "k2" }))
    const late = t.desk.unsend("k2")
    t.say({ type: "mail.outbox", id: t.last("mail.unsend").id, items: [{ key: "k2", account: "work", state: "sending", to: [], subject: "Hi", at: NOW }] })
    await expect(late).resolves.toBeUndefined()
  })

  it("serializes saves without discarding a revision that lands after Send", async () => {
    const t = setup(["work"])
    t.desk.composer("k1", { key: "k1", kind: "new", account: "work", to: [], cc: [], bcc: [], subject: "", text: "" })
    void t.desk.saveDraft(compose({ text: "One" }))
    void t.desk.saveDraft(compose({ text: "Two" }))
    void t.desk.saveDraft(compose({ text: "Three" }))
    expect(t.count("mail.draft.save")).toBe(1)
    t.say({ type: "mail.draft", id: t.last("mail.draft.save").id, draft: "d1" })
    await flush()
    expect(t.last("mail.draft.save").compose).toMatchObject({ text: "Three", draft: "d1" })
    void t.desk.sendMail(compose({ text: "Three" }))
    t.say({ type: "mail.draft", id: t.last("mail.draft.save").id, draft: "d1" })
    await flush()
    expect(t.count("mail.draft.save")).toBe(2)
    expect(t.count("mail.draft.discard")).toBe(0)
  })
})

for (const alone of [true, false]) for (const field of ["cc", "bcc", "empty"]) it(`closing never discards a saved draft just because the body is empty: ${alone}, ${field}`, () => {
  const t = setup(), original = thread("a")
  const draft = { ...original.messages[0], id: "v1", draft: "d1", labels: ["DRAFT"], text: "", ...(field !== "empty" && { [field]: [{ name: "", email: "ana@example.com" }] }) }
  t.desk.resume({ ...original, subject: "", messages: alone ? [draft] : [...original.messages, draft] }, draft)
  const [writer] = Object.values(t.desk.snapshot().composers)
  expect(writer.opened).toBe("v1")
  if (field === "bcc") t.desk.composer(writer.key, { touched: true, bcc: ["other@example.com"] })
  t.desk.close(writer.key)
  expect(t.count("mail.draft.discard")).toBe(0)
})

for (const clear of [true, false]) it(`only deletes a reply on close when he clears its words: ${clear}`, () => {
  const t = setup(), original = thread("a")
  const draft = { ...original.messages[0], id: "v1", draft: "d1", labels: ["DRAFT"], text: clear ? "First" : "" }
  t.desk.resume({ ...original, messages: [...original.messages, draft] }, draft)
  const [writer] = Object.values(t.desk.snapshot().composers)
  t.desk.composer(writer.key, clear ? { touched: true, text: "" } : { touched: true, to: ["other@example.com"] })
  t.desk.close(writer.key)
  expect(t.count("mail.draft.discard")).toBe(Number(clear))
  if (clear) expect(t.last("mail.draft.discard")).toMatchObject({ account: "work", draft: "d1", opened: "v1" })
})

for (const missing of [{ text: undefined }, { more: true as const }, { clipped: true as const }, { hidden: 1 }]) it(`doesn't open an incomplete draft: ${Object.keys(missing)}`, () => {
  const t = setup()
  const draft = { ...thread("a").messages[0], id: "v1", draft: "d1", labels: ["DRAFT"], ...missing }
  t.desk.resume({ ...thread("a"), messages: [draft] }, draft)
  expect(t.desk.snapshot().composers).toEqual({})
})

for (const [account, id, revision] of [["work", "v1", "v1"], ["work", "v2", "v1"], ["home", "v1", "v1"], ["work", "v1", undefined]] as const) it(`only reuses uploads from this exact Gmail copy: ${account}, ${id}, ${revision}`, async () => {
  const t = setup()
  const file = { name: "lease.pdf", mime: "application/pdf", size: 5 }
  t.desk.composer("k1", { key: "k1", kind: "new", account: "work", to: ["ana@example.com"], cc: [], bcc: [], subject: "Lease", text: "Attached", files: [{ ...file, id: "f", key: "A" }], touched: true })
  t.desk.close("k1")
  t.say({ type: "mail.draft", id: t.last("mail.draft.save").id, draft: "d1", revision })
  await flush()
  expect(t.desk.snapshot().composers.k1).toBeUndefined()
  const same = account === "work" && id === revision
  const draft = { ...thread("a").messages[0], id, draft: "d1", labels: ["DRAFT"], to: [{ name: "", email: "ana@example.com" }], files: [{ ...file, id: same ? "A" : "B" }] }
  t.desk.resume({ ...thread("a", account), messages: [draft] }, draft)
  const [writer] = Object.values(t.desk.snapshot().composers)
  expect(writer.files?.[0].key).toBe(same ? "A" : undefined)
  expect(writer.kept?.[0].id).toBe(same ? undefined : "B")
  t.desk.submit(writer.key)
  await flush()
  const mail = t.last("mail.send").compose
  expect([mail.account, mail.opened, mail.files?.[0].key, mail.draft_files]).toEqual([account, id, same ? "A" : undefined, same ? undefined : true])
})

for (const refused of [true, false]) it(`pins the old mailbox discard while saving a standalone draft, refused: ${refused}`, async () => {
  const t = setup()
  const draft = { ...thread("a").messages[0], id: "v1", draft: "d1", labels: ["DRAFT"], text: "First" }
  t.desk.resume({ ...thread("a"), messages: [draft] }, draft)
  const [writer] = Object.values(t.desk.snapshot().composers)
  t.desk.composer(writer.key, { text: "Local edit" })
  void t.desk.saveDraft(composeOf(t.desk.snapshot().composers[writer.key]))
  const save = t.last("mail.draft.save")
  expect(save.compose).toMatchObject({ account: "work", draft: "d1", opened: "v1" })
  expect(save.compose.thread).toBeUndefined()
  t.desk.from(writer.key, "home")
  t.say(refused ? { type: "error", id: save.id, error: "Changed" } : { type: "mail.draft", id: save.id, draft: "d1", revision: "written" })
  await flush()
  expect(t.last("mail.draft.discard")).toMatchObject({ account: "work", draft: "d1", opened: refused ? "v1" : "written" })
  expect(t.desk.snapshot().composers[writer.key].opened).toBeUndefined()
})

it("moves a draft still being saved to the mailbox he picks, and leaves none behind", async () => {
  const t = setup()
  t.desk.composer("k1", { key: "k1", kind: "new", account: "work", to: [], cc: [], bcc: [], subject: "", text: "One", touched: true })
  void t.desk.saveDraft(composeOf(t.desk.snapshot().composers.k1))
  const first = t.last("mail.draft.save").id
  t.desk.from("k1", "home")
  void t.desk.saveDraft(composeOf(t.desk.snapshot().composers.k1))
  t.say({ type: "mail.draft", id: first, draft: "d1", revision: "v1" })
  await flush()
  expect(t.last("mail.draft.discard")).toMatchObject({ account: "work", draft: "d1", opened: "v1" })
  expect(t.last("mail.draft.save").compose).toMatchObject({ account: "home" })
  expect(t.last("mail.draft.save").compose.draft).toBeUndefined()
  t.say({ type: "mail.draft", id: t.last("mail.draft.save").id, draft: "d2" })
  await flush()
  expect(t.desk.snapshot().composers.k1).toMatchObject({ account: "home", draft: "d2", saved: "saved" })
})

describe("writing", () => {
  const reply = async (keys = ["work"]) => {
    const t = setup(keys)
    await t.open([row("a", 1)])
    t.desk.go({ account: "work", id: "a" })
    t.say({ type: "mail.thread", id: t.last("mail.thread").id, thread: thread("a") })
    await flush()
    const key = t.desk.answer(t.desk.threadOf({ account: "work", id: "a" }).thread!, "reply")!
    return { ...t, key, writer: () => t.desk.replyIn({ account: "work", id: "a" }) }
  }
  const out = (key: string, state: MailOut["state"], change: Partial<MailOut> = {}): MailOut => ({ key, account: "work", state, to: ["ana@example.com"], subject: "Re: Subject a", at: NOW, ...change })

  it("keeps what he typed when Remy's draft arrives, and what he types while it's coming", async () => {
    const t = await reply()
    expect(t.writer()).toMatchObject({ to: ["ana@example.com"], subject: "Re: Subject a", text: "" })
    void t.desk.draftReply(t.key, "  say yes ")
    void t.desk.draftReply(t.key)
    expect(t.count("mail.help")).toBe(1)
    expect(t.last("mail.help")).toMatchObject({ thread: "a", kind: "reply", note: "say yes" })
    t.desk.composer(t.key, { text: "Mine" })
    t.say({ type: "mail.help", id: t.last("mail.help").id, kind: "reply", text: "Remy's" })
    await flush()
    expect(t.writer()).toMatchObject({ text: "Remy's", before: "Mine", drafting: false })
    t.desk.fill(t.key, "Remy's second")
    expect(t.writer()).toMatchObject({ before: "Mine" })
  })

  it("reads a conversation again once he has answered it from Home, though he never left it", async () => {
    const t = await reply()
    const before = t.count("mail.thread")
    t.say({ type: "mail.replied", account: "work", thread: "elsewhere" })
    expect(t.count("mail.thread")).toBe(before)
    t.say({ type: "mail.replied", account: "work", thread: "a" })
    t.say({ type: "mail.replied", account: "work", thread: "a" })
    expect(t.count("mail.thread")).toBe(before + 1)
    t.say({ type: "mail.thread", id: t.last("mail.thread").id, thread: thread("a") })
    await flush()
    expect(t.count("mail.thread")).toBe(before + 2)
    const read = thread("a")
    t.say({ type: "mail.thread", id: t.last("mail.thread").id, thread: { ...read, messages: [...read.messages, { ...read.messages[0], id: "a-2", text: "We are in" }] } })
    await flush()
    expect(t.desk.threadOf({ account: "work", id: "a" }).thread!.messages.map((one) => one.text)).toEqual(["Hello", "We are in"])
  })

  it("says which messages he had on screen, and after a held reply reads the conversation again so the next press sends", async () => {
    const t = await reply()
    const read = (seen: string[]) => t.say({ type: "mail.thread", id: t.last("mail.thread").id, thread: { ...thread("a"), seen } })
    void t.desk.thread("work", "a", true)
    read(["a-1"])
    await flush()
    t.desk.composer(t.key, { text: "Mine" })
    t.desk.submit(t.key)
    await flush()
    expect(t.last("mail.send").compose).toMatchObject({ text: "Mine", shown: ["a-1"] })
    t.say({ type: "mail.outbox", id: t.last("mail.send").id, items: [out(t.key, "held", { thread: "a" })] })
    await flush()
    const reads = t.count("mail.thread")
    const failed = out(t.key, "failed", { thread: "a", error: "Priya wrote after you opened this", compose: t.last("mail.send").compose })
    for (let i = 0; i < 2; i++) t.say({ type: "mail.outbox", items: [failed] })
    expect(t.count("mail.thread")).toBe(reads + 1)
    read(["a-1", "a-2"])
    await flush()
    expect(t.desk.snapshot().outbox).toMatchObject([{ state: "failed", compose: { text: "Mine" } }])
    t.desk.sendAgain(t.key)
    await flush()
    expect(t.count("mail.send")).toBe(2)
    expect(t.last("mail.send").compose).toMatchObject({ key: t.key, text: "Mine", shown: ["a-1", "a-2"] })
  })

  it("opens the conversation of a held reply he sends again from elsewhere, when it has a message he hasn't seen", async () => {
    for (const written of ["there", "deleted", false] as const) {
      vi.mocked(openMail).mockClear()
      const t = await reply()
      t.desk.composer(t.key, { text: "Mine", shown: ["a-1"] })
      t.desk.submit(t.key)
      await flush()
      const { compose } = t.last("mail.send")
      t.say({ type: "mail.outbox", id: t.last("mail.send").id, items: [out(t.key, "failed", { thread: "a", compose })] })
      await flush()
      t.desk.go(undefined)
      const read = thread("a")
      t.say({ type: "mail.thread", id: t.last("mail.thread").id, thread: written ? { ...read, messages: written === "deleted" ? read.messages : [...read.messages, { ...read.messages[0], id: "a-2", text: "Wait" }], seen: ["a-1", "a-2"] } : { ...read, seen: ["a-1"] } })
      await flush()
      t.desk.sendAgain(t.key)
      t.desk.sendAgain(t.key)
      await flush()
      await flush()
      expect(t.count("mail.send")).toBe(written ? 1 : 2)
      if (!written) continue
      expect(openMail).toHaveBeenCalledWith({ account: "work", thread: "a" })
      t.desk.go({ account: "work", id: "a" })
      t.desk.sendAgain(t.key)
      await flush()
      expect(t.last("mail.send").compose).toMatchObject({ key: t.key, text: "Mine", shown: ["a-1", "a-2"] })
      expect(t.count("mail.send")).toBe(2)
    }
  })

  for (const newer of [true, false, "opened later"] as const) it(`uses the original press when a failed reply is abbreviated in this window, newer: ${newer}`, async () => {
    vi.mocked(openMail).mockClear()
    const t = await reply()
    t.desk.composer(t.key, { text: "Mine", shown: ["a-1"] })
    t.desk.submit(t.key)
    await flush()
    const { compose, id } = t.last("mail.send")
    expect(compose.shown).toEqual(["a-1"])
    const failed = out(t.key, "failed", { thread: "a", more: true })
    t.say({ type: "mail.outbox", id, items: [failed] })
    await flush()
    t.desk.go(undefined)
    t.say({ type: "mail.thread", id: t.last("mail.thread").id, thread: { ...thread("a"), seen: newer ? ["a-1", "a-2"] : ["a-1"] } })
    await flush()
    t.desk.sendAgain(t.key)
    await flush()
    expect(t.count("mail.send")).toBe(1)
    if (newer === "opened later") t.desk.go({ account: "work", id: "a" })
    t.say({ type: "mail.outbox.item", id: t.last("mail.outbox.item").id, item: { ...failed, more: undefined, compose } })
    await flush()
    expect(t.count("mail.send")).toBe(newer ? 1 : 2)
    if (newer) expect(openMail).toHaveBeenCalledWith({ account: "work", thread: "a" })
    else expect(t.last("mail.send").compose.shown).toEqual(["a-1"])
  })

  it("takes the IDs on screen before retrieving an abbreviated reply", async () => {
    const t = await reply()
    t.desk.composer(t.key, { text: "Mine", shown: ["a-1"] })
    t.desk.submit(t.key)
    await flush()
    const { compose, id } = t.last("mail.send")
    const failed = out(t.key, "failed", { thread: "a", more: true })
    t.say({ type: "mail.outbox", id, items: [failed] })
    await flush()
    const read = (seen: string[]) => t.say({ type: "mail.thread", id: t.last("mail.thread").id, thread: { ...thread("a"), seen } })
    read(["a-1", "a-2"])
    await flush()
    t.desk.sendAgain(t.key)
    await flush()
    expect(t.count("mail.send")).toBe(1)
    void t.desk.thread("work", "a", true)
    read(["a-1", "a-2", "a-3"])
    await flush()
    t.say({ type: "mail.outbox.item", id: t.last("mail.outbox.item").id, item: { ...failed, more: undefined, compose } })
    await flush()
    expect(t.count("mail.send")).toBe(2)
    expect(t.last("mail.send").compose.shown).toEqual(["a-1", "a-2"])
  })

  it("doesn't take a conversation that opened by itself for one he has read, sending again or for the first time", async () => {
    vi.mocked(openMail).mockClear()
    const t = await reply()
    t.desk.composer(t.key, { text: "Mine", shown: ["a-1"] })
    t.desk.submit(t.key)
    await flush()
    const { compose } = t.last("mail.send")
    t.say({ type: "mail.outbox", id: t.last("mail.send").id, items: [out(t.key, "failed", { thread: "a", compose })] })
    await flush()
    const read = thread("a")
    t.desk.go({ account: "work", id: "a" }, undefined, true)
    t.say({ type: "mail.thread", id: t.last("mail.thread").id, thread: { ...read, messages: [...read.messages, { ...read.messages[0], id: "a-2", text: "Wait" }], seen: ["a-1", "a-2"] } })
    await flush()
    t.desk.sendAgain(t.key)
    await flush()
    await flush()
    expect(t.count("mail.send")).toBe(1)
    expect(openMail).toHaveBeenCalledWith({ account: "work", thread: "a" })
    const key = t.desk.answer(t.desk.threadOf({ account: "work", id: "a" }).thread!, "reply")!
    t.desk.composer(key, { text: "Another", shown: ["a-1"] })
    t.desk.submit(key)
    await flush()
    expect(t.last("mail.send").compose).toMatchObject({ shown: ["a-1"] })
  })

  it("says nothing of what was on screen for a forward, a new message or an older brain", async () => {
    const t = await reply()
    t.desk.composer(t.key, { text: "Mine" })
    t.desk.submit(t.key)
    await flush()
    expect(t.last("mail.send").compose).not.toHaveProperty("shown")
    void t.desk.sendMail(compose({ key: "k9" }))
    expect(t.last("mail.send").compose).not.toHaveProperty("shown")
  })

  it("closes the draft that went from Home, but keeps words he has added since as a new one", async () => {
    for (const added of [false, true]) {
      const t = await reply()
      t.desk.composer(t.key, { text: "Yes", draft: "d1", saved: "saved", touched: added })
      t.say({ type: "mail.replied", account: "work", thread: "a", draft: "other" })
      expect(t.writer()).toMatchObject({ draft: "d1" })
      t.say({ type: "mail.replied", account: "work", thread: "a", draft: "d1" })
      if (added) expect(t.writer()).toMatchObject({ text: "Yes", draft: undefined, touched: true })
      else expect(t.writer()).toBeUndefined()
      expect(t.count("mail.draft.discard")).toBe(0)
    }
  })

  it("says so when a draft Remy was asked for doesn't come, so the note can be put back", async () => {
    const t = await reply()
    const asked = t.desk.draftReply(t.key, "say yes")
    t.say({ type: "error", id: t.last("mail.help").id, error: "Remy is offline." })
    expect(await asked).toBe(false)
    expect(t.writer()).toMatchObject({ text: "", drafting: false })
  })

  it("sends once, and Undo opens it again as a new message", async () => {
    const t = await reply()
    t.desk.composer(t.key, { text: "Yes" })
    t.desk.submit(t.key)
    t.desk.submit(t.key)
    await flush()
    expect(t.count("mail.send")).toBe(1)
    expect(t.writer()).toBeUndefined()
    t.say({ type: "mail.outbox", id: t.last("mail.send").id, items: [out(t.key, "held", { thread: "a" })] })
    await flush()
    const back = t.desk.takeBack(t.key)
    t.say({ type: "mail.outbox", id: t.last("mail.unsend").id, items: [] })
    await back
    expect(t.writer()).toMatchObject({ text: "Yes", kind: "reply" })
    expect(t.writer()!.key).not.toBe(t.key)
    t.desk.submit(t.writer()!.key)
    await flush()
    expect(t.count("mail.send")).toBe(2)
  })

  it("opens a message that didn't go as a new one, since the brain never sends one again that he has dealt with", async () => {
    for (const state of ["failed", "unsure"] as const) {
      const t = await reply()
      t.desk.composer(t.key, { text: "Yes" })
      t.desk.submit(t.key)
      await flush()
      const words = t.last("mail.send").compose
      t.say({ type: "mail.outbox", id: t.last("mail.send").id, items: [out(t.key, "held", { compose: words })] })
      await flush()
      t.say({ type: "mail.outbox", items: [out(t.key, state, { compose: words })] })
      await flush()
      expect(t.count("mail.send")).toBe(1)
      t.desk.reopen(t.key)
      expect(t.desk.snapshot().outbox).toEqual([])
      expect(t.writer()?.text).toBe("Yes")
      expect(t.last("mail.outbox.clear").key).toBe(t.key)
      expect(t.writer()!.key).not.toBe(t.key)
      t.desk.submit(t.writer()!.key)
      await flush()
      expect(t.count("mail.send")).toBe(2)
    }
  })

  it("closes only once Gmail has the draft, and keeps the words when it hasn't", async () => {
    const t = await reply()
    t.desk.composer(t.key, { text: "Half a thought", touched: true })
    t.desk.close(t.key)
    expect(t.writer()).toBeUndefined()
    t.say({ type: "error", id: t.last("mail.draft.save").id, error: "Gmail didn't answer" })
    await flush()
    expect(t.desk.snapshot().composers[t.key]).toMatchObject({ text: "Half a thought", shut: true })
    t.desk.composer(t.key, { shut: undefined })
    t.desk.close(t.key)
    t.say({ type: "mail.draft", id: t.last("mail.draft.save").id, draft: "d1" })
    await flush()
    expect(t.desk.snapshot().composers).toEqual({})
  })

  it("saves an email he closed offline once the connection is back, and lists it in Drafts", async () => {
    const t = setup(["work"])
    await vi.advanceTimersByTimeAsync(500)
    t.say({ type: "mail.accounts", id: t.last("mail.accounts").id, accounts: [{ key: "work", address: "me@example.com", labels: [] }] })
    t.page(t.last("mail.list").id, "work", [], 0)
    await flush()
    const key = t.desk.write({ to: "ana@example.com", subject: "Lunch", text: "Are you free on Friday?" })!
    t.sync({ connection: "offline" })
    t.desk.close(key)
    await flush()
    expect(t.count("mail.draft.save")).toBe(0)
    t.sync({ connection: "online" })
    await vi.advanceTimersByTimeAsync(5_000)
    expect(t.count("mail.draft.save")).toBe(1)
    expect(t.last("mail.draft.save").compose).toMatchObject({ to: ["ana@example.com"], text: "Are you free on Friday?" })
    t.say({ type: "mail.draft", id: t.last("mail.draft.save").id, draft: "d1" })
    await flush()
    expect(t.desk.snapshot().composers).toEqual({})
    expect(t.last("mail.list").view).toEqual({ label: "DRAFT" })
  })

  it("throws an empty reply away without saving it", async () => {
    const t = await reply()
    t.desk.close(t.key)
    expect(t.desk.snapshot().composers).toEqual({})
    expect(t.count("mail.draft.save")).toBe(0)
  })

  it("checks a temporary stop again when the armed autosave fires", async () => {
    const t = setup()
    await vi.advanceTimersByTimeAsync(5_000)
    t.say({ type: "mail.accounts", id: t.last("mail.accounts").id, accounts: ["work", "home"].map((key) => ({ key, address: key + "@example.com", labels: [] })) })
    await flush()
    const key = t.desk.write({ to: "ana@example.com", account: "work", text: "First" })!
    t.desk.composer(key, { text: "Pending edit", touched: true })
    expect(t.desk.snapshot().composers[key]).toMatchObject({ account: "work", touched: true })
    const stopped = gmail("work", "home")
    stopped.accounts![0].status = "needs_auth"
    stopped.accounts![0].stopped_at = NOW
    t.sync({ apps: [stopped] })
    await vi.advanceTimersByTimeAsync(2_000)
    expect(t.count("mail.draft.save")).toBe(0)
    expect(t.desk.snapshot().composers[key]).toMatchObject({ account: "work", touched: true, text: "Pending edit" })
    t.sync({ apps: [gmail("work", "home")] })
    await vi.advanceTimersByTimeAsync(2_000)
    expect(t.sent.filter((one) => one.type === "mail.draft.save").map((one) => one.compose.account)).toEqual(["work"])
  })

  for (const reason of ["removed", "reconnected", "chosen"]) for (const attachment of ["none", "upload", "gmail"]) it(`never picks another From on its own: ${reason}, ${attachment}`, async () => {
    const t = setup()
    const home = { key: "home", address: "home@example.com", labels: [] }
    const work = { key: "work", address: "work@example.com", labels: [] }
    const boxes = async (accounts: typeof work[]) => {
      void t.desk.accounts(true)
      t.say({ type: "mail.accounts", id: t.last("mail.accounts").id, accounts })
      await flush()
    }
    await boxes([work, home])
    const key = t.desk.write({ to: "ana@example.com", account: "work", text: "First" })!
    const file = { id: "f", name: "lease.pdf", mime: "application/pdf", size: 5 }
    t.desk.composer(key, { draft: "draft-a", opened: "v1", saved: "saved", ...(attachment === "gmail" && { kept: [file] }), ...(attachment === "upload" && { files: [{ ...file, key: "upload-a" }] }) })
    const stopped = gmail("work", "home")
    stopped.accounts![0].status = "needs_auth"
    stopped.accounts![0].stopped_at = NOW
    t.sync({ apps: [stopped] })
    await boxes([home])
    t.desk.composer(key, { text: "Pending edit", touched: true })
    const after = gmail("home", "again")
    after.accounts![1].account = work.address
    t.sync({ apps: [reason === "removed" ? gmail("home") : after] })
    await vi.advanceTimersByTimeAsync(2_000)
    expect(t.sent.filter((one) => one.type === "mail.draft.save").map((one) => one.compose.account)).toEqual([])
    expect(t.count("mail.draft.discard")).toBe(0)
    expect(t.count("mail.send")).toBe(0)
    const current = () => t.desk.snapshot().composers[key]
    if (reason === "removed") return expect(current()).toBeUndefined()
    const again = { ...work, key: "again" }
    await boxes([home, again])
    t.sync({ apps: [after] })
    await vi.advanceTimersByTimeAsync(2_000)
    expect(t.count("mail.draft.save")).toBe(0)
    expect(current()).toMatchObject({ account: "work", draft: "draft-a", opened: "v1", text: "Pending edit" })
    if (attachment === "upload") expect(current().files?.[0].key).toBe("upload-a")
    if (attachment === "gmail") expect(current().kept).toEqual([file])
    if (reason === "chosen") {
      t.desk.from(key, "home")
      await vi.advanceTimersByTimeAsync(2_000)
      if (attachment === "gmail") expect(current().account).toBe("work")
      else {
        expect(t.last("mail.draft.save").compose).toMatchObject({ account: "home", text: "Pending edit" })
        expect(t.last("mail.draft.save").compose.draft).toBeUndefined()
        if (attachment === "upload") expect(t.last("mail.draft.save").compose.files?.[0].key).toBe("upload-a")
      }
    } else {
      t.desk.removed("gmail", "work")
      expect(current()).toBeUndefined()
    }
    expect(t.count("mail.draft.save")).toBe(Number(reason === "chosen" && attachment !== "gmail"))
    expect(t.count("mail.draft.discard")).toBe(0)
  })

  it("loses the reply with its mailbox, and moves a new message to one that's left", async () => {
    const t = await reply(["work", "home"])
    void t.desk.accounts().catch(() => {})
    t.say({ type: "mail.accounts", id: t.last("mail.accounts").id, accounts: [{ key: "work", address: "k@work.example", labels: [] }, { key: "home", address: "k@home.example", labels: [] }] })
    await flush()
    t.desk.composer(t.key, { text: "Yes" })
    const fresh = t.desk.write({ to: "bo@example.com", account: "work" })!
    t.sync({ apps: [gmail("home")] })
    expect(t.writer()).toBeUndefined()
    expect(t.desk.snapshot().composers[fresh]).toBeUndefined()
  })
})

describe("files", () => {
  class Reader {
    result = ""
    error = null
    onload?: () => void
    readAsDataURL(file: File) { this.result = "data:" + file.type + ";base64,AAAA" + file.name; queueMicrotask(() => this.onload?.()) }
  }
  beforeEach(() => { vi.stubGlobal("FileReader", Reader) })
  const file = (name: string, size = 10, type = "application/pdf") => ({ name, size, type }) as File
  const reply = async () => {
    const t = setup(["work"])
    await t.open([row("a", 1)])
    t.desk.go({ account: "work", id: "a" })
    t.say({ type: "mail.thread", id: t.last("mail.thread").id, thread: thread("a") })
    await flush()
    const key = t.desk.answer(t.desk.threadOf({ account: "work", id: "a" }).thread!, "reply")!
    const attaches = () => t.sent.filter((message) => (message.type as string) === "mail.attach")
    return { ...t, key, attaches, writer: () => t.desk.snapshot().composers[key], names: () => t.desk.snapshot().composers[key]?.files?.map((one) => one.name) }
  }

  it("sends only once every file is there, and with what the Mac was given for each", async () => {
    const t = await reply()
    t.desk.attach(t.key, [file("Deck.pdf"), file("notes", 5, "text/plain; charset=utf-8")])
    await flush()
    expect(t.attaches()).toMatchObject([{ account: "work", name: "Deck.pdf", mime: "application/pdf", data: "AAAADeck.pdf" }, { mime: "text/plain" }])
    const [first, second] = t.attaches()
    t.say({ type: "mail.attach.sent", id: first.id, sent: 4 })
    expect(t.writer().files![0].sent).toBe(4)
    t.say({ type: "mail.attached", id: first.id, key: "k1" })
    await flush()
    expect(ready(t.writer())).toBe(false)
    t.say({ type: "error", id: second.id, error: "The file didn't go through" })
    await flush()
    expect(ready(t.writer())).toBe(false)
    expect(t.writer().files![1]).toMatchObject({ error: "The file didn't go through" })
    void t.desk.upload(t.writer().files![1].id)
    await flush()
    t.say({ type: "mail.attached", id: t.attaches()[2].id, key: "k2" })
    await flush()
    expect(ready(t.writer())).toBe(true)
    t.desk.submit(t.key)
    await flush()
    expect(t.last("mail.send").compose.files).toEqual([{ key: "k1", name: "Deck.pdf", mime: "application/pdf", size: 10 }, { key: "k2", name: "notes", mime: "text/plain", size: 5 }])
  })

  it("takes 20 MB in all, and stops one he removes", async () => {
    const t = await reply()
    t.desk.attach(t.key, [file("big", 15 * 1024 * 1024), file("also big", 6 * 1024 * 1024), file("small", 1024)])
    await flush()
    expect(t.names()).toEqual(["big", "small"])
    expect(t.writer().trouble).toBe("Gmail takes up to 20 MB of files")
    t.desk.unattach(t.key, t.writer().files![0].id)
    await flush()
    expect(t.names()).toEqual(["small"])
    expect(t.sent.at(-1)).toMatchObject({ type: "mail.attach.stop", id: t.attaches()[0].id })
    t.say({ type: "mail.attached", id: t.attaches()[0].id, key: "late" })
    expect(t.names()).toEqual(["small"])
  })

  it("gives up on a file nobody takes, and leaves one on its way to the Mac", async () => {
    const t = await reply()
    t.desk.attach(t.key, [file("waiting"), file("slow")])
    await flush()
    t.say({ type: "mail.attach.sent", id: t.attaches()[1].id, sent: 0 })
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    expect(t.writer().files!.map((one) => one.error)).toEqual(["Gmail didn't answer", undefined])
    expect(t.sent.at(-1)).toMatchObject({ type: "mail.attach.stop", id: t.attaches()[0].id })
    t.say({ type: "mail.attached", id: t.attaches()[1].id, key: "k" })
    await flush()
    expect(t.writer().files![1].key).toBe("k")
  })

  it("saves a reply closed while its file is still going only once the file is in it", async () => {
    const t = await reply()
    t.desk.attach(t.key, [file("Deck.pdf")])
    await flush()
    t.desk.close(t.key)
    expect(t.count("mail.draft.save")).toBe(0)
    t.say({ type: "mail.attached", id: t.attaches()[0].id, key: "k1" })
    await flush()
    expect(t.last("mail.draft.save").compose.files).toMatchObject([{ key: "k1" }])
    t.say({ type: "mail.draft", id: t.last("mail.draft.save").id, draft: "d1" })
    await flush()
    expect(t.writer()).toBeUndefined()
  })

  it.each([true, false])("sends without the last removed upload before autosave, save acknowledged %s", async (ack) => {
    const t = await reply()
    t.desk.composer(t.key, { text: "Without it" })
    t.desk.attach(t.key, [file("Wrong.pdf")])
    await flush()
    t.say({ type: "mail.attached", id: t.attaches()[0].id, key: "k1" })
    await flush()
    void t.desk.saveDraft(composeOf(t.writer()))
    const finish = () => t.say({ type: "mail.draft", id: t.last("mail.draft.save").id, draft: "d1", revision: "v1" })
    if (ack) finish()
    await flush()
    t.desk.unattach(t.key, t.writer().files![0].id)
    t.desk.submit(t.key)
    if (!ack) {
      expect(t.count("mail.send")).toBe(0)
      finish()
    }
    await flush()
    expect(t.last("mail.send").compose).toMatchObject({ text: "Without it", draft: "d1", opened: "v1", files: [] })
    expect(t.count("mail.draft.save")).toBe(1)
    expect(t.count("mail.draft.discard")).toBe(0)
  })

  it("submits the queued removal while the first upload save is being acknowledged", async () => {
    const t = await reply()
    t.sync({ features: ["gmail.reply.once", "mail.v1", "mail.one_draft"] })
    t.desk.composer(t.key, { text: "Attached", touched: true })
    t.desk.attach(t.key, [file("A.pdf")])
    await flush()
    t.say({ type: "mail.attached", id: t.attaches()[0].id, key: "A" })
    await vi.advanceTimersByTimeAsync(1_500)
    const first = t.last("mail.draft.save")
    t.desk.unattach(t.key, t.writer().files![0].id)
    t.desk.composer(t.key, { text: "Without it", touched: true })
    await vi.advanceTimersByTimeAsync(1_500)
    expect(t.count("mail.draft.save")).toBe(1)
    t.say({ type: "mail.draft", id: first.id, draft: "d1", revision: "v1", version: 1 })
    await flush()
    const replacement = t.last("mail.draft.save")
    expect(replacement).toMatchObject({ opened: "v1", compose: { text: "Without it" } })
    expect(replacement.compose.draft).toBeUndefined()
    t.desk.submit(t.key)
    expect(t.count("mail.send")).toBe(0)
    t.say({ type: "mail.draft", id: replacement.id, draft: "d2", revision: "v2", version: 2 })
    await flush()
    expect(t.last("mail.draft.discard")).toMatchObject({ draft: "d1", opened: "v1" })
    expect(t.last("mail.send").compose).toMatchObject({ text: "Without it", draft: "d2", opened: "v2", base: 2, files: [] })
    expect(t.count("mail.send")).toBe(1)
  })

  for (const bcc of [true, false]) it(`queues an edit to one of two native replies during replacement: bcc ${bcc}`, async () => {
    const t = setup(["work"])
    t.sync({ features: ["gmail.reply.once", "mail.v1", "mail.one_draft"] })
    const whole = thread("a")
    const draft = { ...whole.messages[0], id: "v0", draft: "d1", labels: ["DRAFT"], text: "Attached", to: [{ name: "", email: "ana@example.com" }] }
    const primary = { ...draft, id: "main", draft: "other", text: "Separate" }
    t.desk.resume({ ...whole, saved: 10, messages: [...whole.messages, primary, draft] }, draft)
    const [key] = Object.keys(t.desk.snapshot().composers)
    const writer = () => t.desk.snapshot().composers[key]
    expect(writer().base).toBeUndefined()
    t.desk.composer(key, { text: "With this file", touched: true })
    t.desk.attach(key, [file("A.pdf")])
    await flush()
    const attach = t.sent.find((message) => (message.type as string) === "mail.attach")!
    t.say({ type: "mail.attached", id: attach.id, key: "A" })
    const save = async (draft: string, revision: string) => {
      await vi.advanceTimersByTimeAsync(1_500)
      const request = t.last("mail.draft.save")
      expect(request.base).toBeUndefined()
      t.say({ type: "mail.draft", id: request.id, draft, revision })
      await flush()
      return request
    }
    expect((await save("d1", "v1")).compose).toMatchObject({ draft: "d1", opened: "v0" })
    t.desk.unattach(key, writer().files![0].id)
    t.desk.composer(key, { text: "Without it", touched: true })
    await vi.advanceTimersByTimeAsync(1_500)
    const replacement = t.last("mail.draft.save")
    expect(replacement.opened).toBe("v1")
    const edit = bcc ? { bcc: ["lee@example.com"] } : { text: "Another edit" }
    t.desk.composer(key, { ...edit, touched: true })
    await vi.advanceTimersByTimeAsync(1_500)
    expect(t.count("mail.draft.save")).toBe(2)
    t.say({ type: "mail.draft", id: replacement.id, draft: "d2", revision: "v2" })
    await flush()
    expect(t.last("mail.draft.discard")).toMatchObject({ draft: "d1", opened: "v1" })
    t.say({ type: "ok", id: t.last("mail.draft.discard").id })
    await flush()
    const next = t.last("mail.draft.save")
    expect(next.compose).toMatchObject({ draft: "d2", opened: "v2", ...edit })
    expect(next.base).toBeUndefined()
    t.say({ type: "mail.draft", id: next.id, draft: "d2", revision: "v3" })
    await flush()
    t.desk.submit(key)
    await flush()
    expect(t.last("mail.send").compose).toMatchObject({ draft: "d2", opened: "v3", files: [], ...edit })
    expect(t.count("mail.draft.discard")).toBe(1)
  })

  for (const stop of ["remove", "switch"]) it(`abandons an upload while awaiting the first save: ${stop}`, async () => {
    const t = await reply()
    t.sync({ features: ["gmail.reply.once", "mail.v1", "mail.one_draft"] })
    t.desk.composer(t.key, { text: "Attached", touched: true })
    t.desk.attach(t.key, [file("A.pdf")])
    await flush()
    t.say({ type: "mail.attached", id: t.attaches()[0].id, key: "A" })
    await vi.advanceTimersByTimeAsync(1_500)
    t.desk.attach(t.key, [file("B.pdf")])
    await flush()
    if (stop === "remove") t.desk.unattach(t.key, t.writer().files![1].id)
    else t.desk.from(t.key, "home")
    t.say({ type: "mail.draft", id: t.last("mail.draft.save").id, draft: "d1", revision: "v1", version: 1 })
    await flush()
    expect(t.attaches()).toHaveLength(1)
    if (stop === "switch") expect(t.writer().files![1].error).toBeTruthy()
  })

  for (const queued of [true, false, "before B"]) for (const pause of [true, false]) it(`waits for B's key after removing A across CREATE: queued ${queued}, pause ${pause}`, async () => {
    const t = await reply()
    t.sync({ features: ["gmail.reply.once", "mail.v1", "mail.one_draft"] })
    t.desk.composer(t.key, { text: "Attached", touched: true })
    t.desk.attach(t.key, [file("A.pdf")])
    await flush()
    t.say({ type: "mail.attached", id: t.attaches()[0].id, key: "A" })
    await vi.advanceTimersByTimeAsync(1_500)
    const create = t.last("mail.draft.save")
    expect(create.compose.files).toMatchObject([{ key: "A" }])
    if (queued !== "before B") t.desk.attach(t.key, [file("B.pdf")])
    t.desk.unattach(t.key, t.writer().files![0].id)
    if (queued) await vi.advanceTimersByTimeAsync(1_500)
    if (queued === "before B") t.desk.attach(t.key, [file("B.pdf")])
    t.say({ type: "mail.draft", id: create.id, draft: "d1", revision: "v1", version: 1 })
    await vi.advanceTimersByTimeAsync(3_000)
    expect(t.count("mail.draft.save")).toBe(1)
    expect(t.count("mail.draft.discard")).toBe(0)
    expect(ready(t.writer())).toBe(false)
    const next = t.attaches()[1]
    expect(next).toMatchObject({ source: { thread: "a", draft: "d1", opened: "v1" } })
    t.say({ type: "mail.attached", id: next.id, key: "B" })
    await flush()
    if (pause) {
      await vi.advanceTimersByTimeAsync(1_500)
      const save = t.last("mail.draft.save")
      expect(save.compose).toMatchObject({ draft: "d1", opened: "v1", files: [{ key: "B" }] })
      t.say({ type: "mail.draft", id: save.id, draft: "d1", revision: "v2", version: 2 })
      await flush()
    }
    t.desk.submit(t.key)
    await flush()
    expect(t.last("mail.send").compose).toMatchObject({ draft: "d1", opened: pause ? "v2" : "v1", files: [{ key: "B" }] })
    expect(t.count("mail.draft.discard")).toBe(0)
  })

  for (const early of [true, false]) for (const pause of [false, true]) it(`replaces an upload before the next autosave: pause ${pause}, early ${early}`, async () => {
    const t = await reply()
    t.sync({ features: ["gmail.reply.once", "mail.v1", "mail.one_draft"] })
    t.desk.composer(t.key, { text: "Attached", touched: true })
    t.desk.attach(t.key, [file("A.pdf")])
    await flush()
    t.say({ type: "mail.attached", id: t.attaches()[0].id, key: "A" })
    await vi.advanceTimersByTimeAsync(1_500)
    if (early) {
      t.desk.attach(t.key, [file("B.pdf")])
      await flush()
      expect(t.attaches()).toHaveLength(1)
    }
    t.say({ type: "mail.draft", id: t.last("mail.draft.save").id, draft: "d1", revision: "v1", version: 1 })
    await flush()
    if (!early) t.desk.attach(t.key, [file("B.pdf")])
    await flush()
    const next = t.attaches()[1]
    expect(next).toMatchObject({ source: { thread: "a", draft: "d1", opened: "v1" } })
    t.say({ type: "mail.attached", id: next.id, key: "B" })
    await flush()
    t.desk.unattach(t.key, t.writer().files![0].id)
    if (pause) {
      await vi.advanceTimersByTimeAsync(1_500)
      const save = t.last("mail.draft.save")
      expect(save.compose).toMatchObject({ draft: "d1", opened: "v1", files: [{ key: "B" }] })
      t.say({ type: "mail.draft", id: save.id, draft: "d1", revision: "v2", version: 2 })
      await flush()
    }
    t.desk.submit(t.key)
    await flush()
    expect(t.last("mail.send").compose).toMatchObject({ draft: "d1", opened: pause ? "v2" : "v1", files: [{ key: "B" }] })
    expect(t.count("mail.draft.discard")).toBe(0)
  })

  it("carries the reviewed files and incoming IDs on a direct reply", async () => {
    const t = setup(["work"])
    const whole = thread("a")
    const files = [{ id: "one", name: "terms.pdf", mime: "application/pdf", size: 10 }]
    const draft = { ...whole.messages[0], id: "v1", draft: "d1", labels: ["DRAFT"], text: "Attached", to: [{ name: "", email: "ana@example.com" }], files }
    t.desk.resume({ ...whole, seen: ["a1", "a2"], saved: 1, messages: [...whole.messages, draft] }, draft)
    t.desk.submit(Object.keys(t.desk.snapshot().composers)[0])
    await flush()
    expect(t.last("mail.send").compose).toMatchObject({ draft: "d1", draft_files: true, draft_evidence: files, shown: ["a1", "a2"], opened: "v1" })
  })

  for (const action of ["pause", "close", "send"]) it(`keeps the native PDF through a reply save: ${action}`, async () => {
    const t = setup(["work"])
    t.sync({ features: ["gmail.reply.once", "mail.v1", "mail.one_draft"] })
    const whole = thread("a")
    const files = [{ id: "one", name: "terms.pdf", mime: "application/pdf", size: 10 }]
    const draft = { ...whole.messages[0], id: "v1", draft: "d1", labels: ["DRAFT"], text: "Attached", to: [{ name: "", email: "ana@example.com" }], files }
    t.desk.resume({ ...whole, saved: 1, messages: [...whole.messages, draft] }, draft)
    const [key] = Object.keys(t.desk.snapshot().composers)
    t.desk.composer(key, { text: "Updated", touched: true })
    if (action === "close") t.desk.close(key)
    else await vi.advanceTimersByTimeAsync(1_500)
    const save = t.last("mail.draft.save")
    expect(save).toMatchObject({ base: 1, compose: { draft: "d1", opened: "v1", draft_files: true, text: "Updated" } })
    expect(save.compose).toMatchObject({ draft_evidence: files })
    if (action === "send") t.desk.submit(key)
    expect(t.count("mail.send")).toBe(0)
    t.say({ type: "mail.draft", id: save.id, draft: "d1", revision: "v2", version: 2 })
    await flush()
    if (action === "send") expect(t.last("mail.send").compose).toMatchObject({ draft: "d1", opened: "v2", base: 2, text: "Updated", draft_files: true })
    else if (action === "pause") expect(t.desk.snapshot().composers[key]).toMatchObject({ draft: "d1", opened: "v2", base: 2, kept: files })
    else expect(t.desk.snapshot().composers[key]).toBeUndefined()
    expect(t.count("mail.draft.discard")).toBe(0)
  })

  for (const base of [1, undefined]) for (const action of ["during", "retry", "to", "bcc"]) it(`follows a file-free reply replacement: ${action}, base ${base}`, async () => {
    const t = await reply()
    t.sync({ features: ["gmail.reply.once", "mail.v1", "mail.one_draft"] })
    t.desk.composer(t.key, { text: "Attached", touched: true })
    t.desk.attach(t.key, [file("A.pdf")])
    await flush()
    t.say({ type: "mail.attached", id: t.attaches()[0].id, key: "A" })
    await vi.advanceTimersByTimeAsync(1_500)
    t.say({ type: "mail.draft", id: t.last("mail.draft.save").id, draft: "d1", revision: "v1", version: base })
    await flush()
    t.desk.unattach(t.key, t.writer().files![0].id)
    t.desk.composer(t.key, { text: "Without it", touched: true })
    await vi.advanceTimersByTimeAsync(1_500)
    const save = t.last("mail.draft.save")
    expect(save.opened).toBe("v1")
    expect(save.compose.draft).toBeUndefined()
    if (action === "during") t.desk.submit(t.key)
    if (action === "retry") {
      t.say({ type: "error", id: save.id, error: "Busy" })
      await vi.advanceTimersByTimeAsync(5_100)
      expect(t.last("mail.draft.save").id).not.toBe(save.id)
      expect(t.last("mail.draft.save").opened).toBe("v1")
    }
    expect([t.count("mail.send"), t.count("mail.draft.discard")]).toEqual([0, 0])
    t.say({ type: "mail.draft", id: t.last("mail.draft.save").id, draft: "d2", revision: "v2", version: base && 2 })
    await flush()
    expect(t.last("mail.draft.discard")).toMatchObject({ draft: "d1", opened: "v1" })
    t.say({ type: "ok", id: t.last("mail.draft.discard").id })
    await flush()
    const edit = action === "to" ? { to: [...t.writer().to, "lee@example.com"] } : action === "bcc" ? { bcc: ["lee@example.com"] } : {}
    if (action !== "during") {
      t.desk.composer(t.key, { ...edit, touched: true })
      t.desk.submit(t.key)
      await flush()
    }
    expect(t.count("mail.send")).toBe(1)
    const sent = t.last("mail.send").compose
    expect(sent).toMatchObject({ draft: "d2", opened: "v2", text: "Without it", files: [], ...edit })
    expect(sent.base).toBe(base && 2)
  })

  for (const field of ["to", "bcc"]) for (const pause of [true, false]) it(`edits the secondary recipient after replacing its last upload: ${field}, pause ${pause}`, async () => {
    const t = setup(["work"])
    t.sync({ features: ["gmail.reply.once", "mail.v1", "mail.one_draft"] })
    const whole = thread("a")
    const draft = { ...whole.messages[0], id: "v0", draft: "d1", labels: ["DRAFT"], text: "Attached", to: [{ name: "", email: "ana@example.com" }] }
    const primary = { ...draft, id: "main", draft: "other", text: "Separate" }
    t.desk.resume({ ...whole, saved: 10, saved_draft: "other", messages: [...whole.messages, primary, draft] }, draft)
    const [key] = Object.keys(t.desk.snapshot().composers)
    const writer = () => t.desk.snapshot().composers[key]
    expect(writer().base).toBeUndefined()
    t.desk.composer(key, { text: "With this file", touched: true })
    t.desk.attach(key, [file("A.pdf")])
    await flush()
    const attach = t.sent.find((message) => (message.type as string) === "mail.attach")!
    t.say({ type: "mail.attached", id: attach.id, key: "A" })
    const save = async (draft: string, revision: string) => {
      await vi.advanceTimersByTimeAsync(1_500)
      const request = t.last("mail.draft.save")
      expect(request.base).toBeUndefined()
      t.say({ type: "mail.draft", id: request.id, draft, revision })
      await flush()
      return request
    }
    expect((await save("d1", "v1")).compose).toMatchObject({ draft: "d1", opened: "v0" })
    t.desk.unattach(key, writer().files![0].id)
    t.desk.composer(key, { text: "Without it", touched: true })
    expect((await save("d2", "v2")).opened).toBe("v1")
    expect(t.last("mail.draft.discard")).toMatchObject({ draft: "d1", opened: "v1" })
    t.say({ type: "ok", id: t.last("mail.draft.discard").id })
    await flush()
    const people = field === "to" ? [...writer().to, "lee@example.com"] : ["lee@example.com"]
    t.desk.composer(key, { [field]: people, touched: true })
    if (pause) expect((await save("d2", "v3")).compose).toMatchObject({ draft: "d2", opened: "v2", [field]: people })
    t.desk.submit(key)
    await flush()
    const sent = t.last("mail.send").compose
    expect(sent).toMatchObject({ draft: "d2", opened: pause ? "v3" : "v2", [field]: people, files: [] })
    expect(sent.base).toBeUndefined()
    expect(t.count("mail.draft.discard")).toBe(1)
  })

  it("leaves no file behind in Gmail's draft once he has removed them all", async () => {
    const t = await reply()
    t.desk.attach(t.key, [file("Wrong.pdf")])
    await flush()
    t.say({ type: "mail.attached", id: t.attaches()[0].id, key: "k1" })
    await flush()
    void t.desk.saveDraft(composeOf(t.writer()))
    t.say({ type: "mail.draft", id: t.last("mail.draft.save").id, draft: "d1", revision: "v1" })
    await flush()
    t.desk.unattach(t.key, t.writer().files![0].id)
    t.desk.composer(t.key, { text: "Without it" })
    void t.desk.saveDraft(composeOf(t.writer()))
    expect(t.last("mail.draft.save").compose.draft).toBeUndefined()
    expect(t.count("mail.draft.discard")).toBe(0)
    t.say({ type: "mail.draft", id: t.last("mail.draft.save").id, draft: "d2" })
    await flush()
    expect(t.last("mail.draft.discard")).toMatchObject({ draft: "d1", opened: "v1" })
    expect(t.writer().draft).toBe("d2")
  })

  it("keeps a draft Gmail saved again under the same id once his files are gone from it", async () => {
    const t = await reply()
    t.desk.attach(t.key, [file("Wrong.pdf")])
    await flush()
    t.say({ type: "mail.attached", id: t.attaches()[0].id, key: "k1" })
    await flush()
    void t.desk.saveDraft(composeOf(t.writer()))
    t.say({ type: "mail.draft", id: t.last("mail.draft.save").id, draft: "d1" })
    await flush()
    t.desk.unattach(t.key, t.writer().files![0].id)
    void t.desk.saveDraft(composeOf(t.writer()))
    t.say({ type: "mail.draft", id: t.last("mail.draft.save").id, draft: "d1" })
    await flush()
    expect(t.count("mail.draft.discard")).toBe(0)
  })

  for (const changed of [false, true]) it(`defers Discard with the revision from before refresh, changed: ${changed}`, async () => {
    const t = setup(["work"])
    const draft = { ...thread("a").messages[0], labels: ["DRAFT"], id: "v1", draft: "d9", text: "See attached", files: [{ id: "f", name: "Lease.pdf", mime: "application/pdf" }] }
    t.desk.resume({ ...thread("a"), messages: [draft] }, draft)
    const [writer] = Object.values(t.desk.snapshot().composers)
    const fresh = t.desk.thread("work", "a", true)
    t.say({ type: "mail.thread", id: t.last("mail.thread").id, thread: { ...thread("a"), messages: [{ ...draft, id: changed ? "v2" : "v1" }] } })
    await fresh
    t.desk.discard(writer.key)
    await vi.advanceTimersByTimeAsync(6_999)
    expect(t.count("mail.draft.discard")).toBe(0)
    await vi.advanceTimersByTimeAsync(1)
    expect(t.last("mail.draft.discard")).toMatchObject({ account: "work", draft: "d9", opened: "v1" })
    const id = t.last("mail.draft.discard").id
    t.say(changed ? { type: "error", id, error: "Changed" } : { type: "ok", id })
    await flush()
    expect(t.desk.threadOf({ account: "work", id: "a" }).thread?.messages[0]?.id).toBe(changed ? "v2" : undefined)
  })

  for (const wait of [0, 2_000]) it(`undo before the Gmail-file save returns after ${wait} ms`, async () => {
    const t = setup(["work"])
    const key = "compose-1"
    const kept = [{ id: "f", name: "Lease.pdf", mime: "application/pdf" }]
    t.desk.composer(key, { key, kind: "new", account: "work", to: [], cc: [], bcc: [], subject: "Lease", text: "Attached", draft: "d1", opened: "v1", kept })
    void t.desk.saveDraft(composeOf(t.desk.snapshot().composers[key]))
    const first = t.last("mail.draft.save")
    t.desk.discard(key)
    const action = vi.mocked(toast).mock.lastCall![1]!.action as unknown as { onClick: () => void }
    action.onClick()
    await vi.advanceTimersByTimeAsync(wait)
    t.say({ type: "mail.draft", id: first.id, draft: "d1", revision: "v2" })
    await flush()
    await vi.advanceTimersByTimeAsync(8_000)
    expect(t.count("mail.draft.discard")).toBe(0)
    expect(Object.values(t.desk.snapshot().composers)[0]).toMatchObject({ draft: "d1", opened: "v2", kept, text: "Attached" })
    expect(t.sent.filter((one) => one.type === "mail.draft.save" && one.id !== first.id).every((one) => one.compose.opened === "v2")).toBe(true)
  })

  for (const undo of [true, false]) it(`waits to discard the revision still saving, undo: ${undo}`, async () => {
    const t = setup(["work"])
    const key = "compose-1"
    t.desk.composer(key, { key, kind: "new", account: "work", to: [], cc: [], bcc: [], subject: "Lease", text: "Attached", draft: "d1", opened: "v1", kept: [] })
    void t.desk.saveDraft(composeOf(t.desk.snapshot().composers[key]))
    t.desk.discard(key)
    const action = vi.mocked(toast).mock.lastCall![1]!.action as unknown as { onClick: () => void }
    t.say({ type: "mail.draft", id: t.last("mail.draft.save").id, draft: "d1", revision: "v2" })
    await flush()
    expect(t.count("mail.draft.discard")).toBe(0)
    if (undo) action.onClick()
    await vi.advanceTimersByTimeAsync(7_000)
    expect(t.count("mail.draft.discard")).toBe(undo ? 0 : 1)
    if (!undo) expect(t.last("mail.draft.discard")).toMatchObject({ draft: "d1", opened: "v2" })
    else expect(Object.values(t.desk.snapshot().composers)[0]).toMatchObject({ draft: "d1", opened: "v2" })
  })

  it("retires the approved upload draft, not the replacement's revision", async () => {
    const t = setup(["work"])
    const key = "compose-1"
    t.desk.composer(key, { key, kind: "new", account: "work", to: [], cc: [], bcc: [], subject: "Lease", text: "Attached", files: [{ id: "f", key: "A", name: "lease.pdf", mime: "application/pdf", size: 5 }] })
    const writer = () => t.desk.snapshot().composers[key]
    void t.desk.saveDraft(composeOf(writer()))
    t.say({ type: "mail.draft", id: t.last("mail.draft.save").id, draft: "d1", revision: "v1" })
    await flush()
    t.desk.unattach(key, "f")
    void t.desk.saveDraft(composeOf(writer()))
    expect(t.last("mail.draft.save").compose.draft).toBeUndefined()
    t.say({ type: "mail.draft", id: t.last("mail.draft.save").id, draft: "d2", revision: "v2" })
    await flush()
    expect(t.last("mail.draft.discard")).toMatchObject({ draft: "d1", opened: "v1" })
    expect(writer()).toMatchObject({ draft: "d2", opened: "v2" })
  })


  it("keeps the opened revision when sending a draft-only conversation without a thread", () => {
    const t = setup(["work"])
    const draft = { ...thread("a").messages[0], id: "a-2", draft: "d9", to: [{ name: "", email: "ana@example.com" }], text: "See attached", files: [{ id: "f", name: "Lease.pdf", mime: "application/pdf" }] }
    t.desk.resume({ ...thread("a"), messages: [draft] }, draft)
    const [writer] = Object.values(t.desk.snapshot().composers)
    t.desk.submit(writer.key)
    expect(t.last("mail.send").compose).toMatchObject({ draft: "d9", draft_files: true, opened: "a-2" })
    expect(t.last("mail.send").compose.thread).toBeUndefined()
  })


  it("sends a Gmail draft with the files it already has, adding none, and lets him take a discard back", async () => {
    const t = await reply()
    t.desk.close(t.key)
    const draft = { ...thread("a").messages[0], id: "a-2", draft: "d9", to: [{ name: "", email: "ana@example.com" }], text: "See attached", files: [{ id: "f", name: "Lease.pdf", mime: "application/pdf" }] }
    const whole = { ...thread("a"), messages: [...thread("a").messages, draft] }
    const writer = () => t.desk.replyIn({ account: "work", id: "a" })!
    t.desk.resume(whole, draft)
    t.desk.attach(writer().key, [file("more")])
    expect(writer()).toMatchObject({ kept: [{ name: "Lease.pdf" }] })
    expect(writer().files).toBeUndefined()
    const saves = t.count("mail.draft.save")
    t.desk.discard(writer().key)
    const { onClick } = vi.mocked(toast).mock.lastCall![1]!.action as unknown as { onClick: () => void }
    await vi.advanceTimersByTimeAsync(3_000)
    onClick()
    await vi.advanceTimersByTimeAsync(20_000)
    expect(t.count("mail.draft.discard")).toBe(0)
    expect(t.count("mail.draft.save")).toBe(saves)
    t.desk.submit(writer().key)
    await flush()
    expect(t.last("mail.send").compose).toMatchObject({ draft: "d9", draft_files: true, opened: "a-2" })
    expect(t.last("mail.send").compose.files).toBeUndefined()
  })
})

it("reads his words again when the brain left them out, before opening a message that didn't go", async () => {
  const t = setup(["work"])
  void t.desk.loadOutbox()
  const failed: MailOut = { key: "old-message", account: "work", state: "failed", to: ["ana@example.com"], subject: "Plans", at: NOW, more: true }
  t.say({ type: "mail.outbox", id: t.last("mail.outbox").id, items: [failed] })
  await flush()
  t.desk.reopen("old-message")
  expect(t.desk.snapshot().composers).toEqual({})
  t.say({ type: "mail.outbox.item", id: t.last("mail.outbox.item").id, item: { ...failed, more: undefined, compose: { key: "old-message", account: "work", to: ["ana@example.com"], subject: "Plans", text: "All of it" } } })
  await flush()
  expect(Object.values(t.desk.snapshot().composers)).toMatchObject([{ text: "All of it" }])
})

describe("sending again", () => {
  const stuck = async (state: MailOut["state"], change: Partial<MailOut> = {}) => {
    const t = setup(["work"])
    void t.desk.loadOutbox()
    const item: MailOut = { key: "k1", account: "work", state, to: ["ana@example.com"], subject: "Plans", at: NOW, compose: compose({ draft: "d1" }), ...change }
    t.say({ type: "mail.outbox", id: t.last("mail.outbox").id, items: [item] })
    await flush()
    return { ...t, item }
  }

  for (const compact of [true, false]) it(`checks an uncertain Q1 reply with its original key and incoming IDs, compact ${compact}`, async () => {
    const mail = compose({ thread: "a", draft: "d1", opened: "v1", base: 1, shown: ["a1"] })
    const t = await stuck("unsure", { thread: "a", ...(compact ? { more: true, compose: undefined } : { compose: mail }) })
    const sending = t.desk.sendAgain("k1")
    if (compact) t.say({ type: "mail.outbox.item", id: t.last("mail.outbox.item").id, item: { ...t.item, more: undefined, compose: mail } })
    await sending
    expect(t.last("mail.send")).toMatchObject({ compose: mail, hold: 0 })
    expect(t.count("mail.send")).toBe(1)
    expect(t.count("mail.draft.discard")).toBe(0)
  })

  for (const compact of [true, false]) for (const state of ["unsure", "failed"] as const) it(`opens a changed thread before Send again: ${state}, compact ${compact}`, async () => {
    const mail = compose({ thread: "a", draft: "d1", opened: "v1", base: 1, shown: ["a1"] })
    const t = await stuck(state, { thread: "a", ...(compact ? { more: true, compose: undefined } : { compose: mail }) })
    const read = thread("a")
    t.desk.go({ account: "work", id: "a" })
    t.say({ type: "mail.thread", id: t.last("mail.thread").id, thread: { ...read, messages: [{ ...read.messages[0], id: "a1" }, { ...read.messages[0], id: "a2", text: "Tomorrow?" }], seen: ["a1", "a2"] } })
    await flush()
    expect(t.desk.threadOf({ account: "work", id: "a" }).thread?.seen).toEqual(["a1", "a2"])
    const sending = t.desk.sendAgain("k1")
    if (compact) t.say({ type: "mail.outbox.item", id: t.last("mail.outbox.item").id, item: { ...t.item, more: undefined, compose: mail } })
    await sending
    expect(t.count("mail.send")).toBe(1)
    expect(t.last("mail.send")).toMatchObject({ compose: { ...mail, shown: state === "unsure" ? ["a1"] : ["a1", "a2"] }, hold: state === "unsure" ? 0 : 8_000 })
  })

  for (const compact of [true, false]) it(`uses the checked revision from a refused reply on Send again: compact ${compact}`, async () => {
    const mail = { ...compose({ thread: "a", draft: "d1", opened: "v3", draft_files: true, shown: ["a1"], base: 47 }), draft_evidence: "0".repeat(64) }
    const t = await stuck("failed", { thread: "a", ...(compact ? { more: true, compose: undefined } : { compose: mail }) })
    void t.desk.sendAgain("k1")
    if (compact) t.say({ type: "mail.outbox.item", id: t.last("mail.outbox.item").id, item: { ...t.item, more: undefined, compose: mail } })
    await flush()
    t.say({ type: "mail.thread", id: t.last("mail.thread").id, thread: { ...thread("a"), seen: ["a1"] } })
    await flush()
    expect(t.last("mail.send").compose).toEqual(mail)
  })

  for (const compact of [false, true]) it(`keeps the mailbox that holds the file after restart, compact: ${compact}`, async () => {
    const mail = compose({ draft: "d1", draft_files: true, opened: "v1" })
    const t = await stuck("failed", compact ? { more: true, compose: undefined } : { compose: mail })
    t.sync({ apps: [gmail("work", "home")] })
    t.desk.reopen("k1")
    if (compact) t.say({ type: "mail.outbox.item", id: t.last("mail.outbox.item").id, item: { ...t.item, more: undefined, compose: mail } })
    await flush()
    const [writer] = Object.values(t.desk.snapshot().composers)
    t.desk.from(writer.key, "home")
    expect(t.count("mail.draft.discard")).toBe(0)
    expect(composeOf(t.desk.snapshot().composers[writer.key])).toMatchObject({ account: "work", draft: "d1", opened: "v1", draft_files: true })
  })

  const restoreFailed = async (base: number | undefined, undo: boolean) => {
    const mail = compose({ thread: "a", draft: "d1", opened: "v1", base, files: [{ key: "A", name: "lease.pdf", mime: "application/pdf", size: 5 }] })
    const t = await stuck("failed", { thread: "a", compose: mail })
    if (undo) {
      await t.desk.sendAgain("k1")
      await flush()
      expect(t.last("mail.send").compose).toMatchObject(mail)
      t.say({ type: "mail.outbox", id: t.last("mail.send").id, items: [{ ...t.item, state: "held" }] })
      await flush()
      const back = t.desk.takeBack("k1")
      t.say({ type: "mail.outbox", id: t.last("mail.unsend").id, items: [] })
      await back
    } else t.desk.reopen("k1")
    const [writer] = Object.values(t.desk.snapshot().composers)
    expect(writer.key).not.toBe("k1")
    expect(writer.files?.[0].key).toBe("A")
    return { t, writer, mail }
  }

  for (const base of [1, undefined]) for (const undo of [true, false]) it(`removes the last file immediately after restoring a failed reply, base ${base}, Undo ${undo}`, async () => {
    const { t, writer, mail } = await restoreFailed(base, undo)
    t.desk.unattach(writer.key, writer.files![0].id)
    t.desk.submit(writer.key)
    await flush()
    const sent = t.last("mail.send").compose
    expect(sent).toMatchObject({ key: writer.key, draft: "d1", opened: "v1", thread: "a", text: mail.text, files: [] })
    expect(sent.base).toBe(base)
    expect(t.count("mail.draft.save")).toBe(0)
  })

  for (const base of [1, undefined]) for (const undo of [true, false]) for (const edit of ["to", "bcc", "cc", "autosave"]) it(`edits a restored upload reply: ${edit}, base ${base}, Undo ${undo}`, async () => {
    const { t, writer, mail } = await restoreFailed(base, undo)
    const added = ["lee@example.com"]
    if (edit === "cc" || edit === "autosave") t.desk.unattach(writer.key, writer.files![0].id)
    if (edit === "autosave") {
      t.desk.composer(writer.key, { text: "Without the file", touched: true })
      await vi.advanceTimersByTimeAsync(1_500)
      const save = t.last("mail.draft.save")
      expect(save.compose).toMatchObject({ key: writer.key, thread: "a", text: "Without the file" })
      expect(save.opened).toBe("v1")
      expect(save.compose.draft).toBeUndefined()
      expect(save.compose.files).toBeUndefined()
      expect(t.count("mail.draft.discard")).toBe(0)
      t.say({ type: "mail.draft", id: save.id, draft: "d2", revision: "v2", version: base && 2 })
      await flush()
      expect(t.last("mail.draft.discard")).toMatchObject({ draft: "d1", opened: "v1" })
      expect(t.desk.snapshot().composers[writer.key]).toMatchObject({ draft: "d2", opened: "v2", saved: "saved" })
      return
    }
    const people = edit === "to" ? [...writer.to, ...added] : added
    t.desk.composer(writer.key, { [edit]: people, touched: true })
    t.desk.submit(writer.key)
    await flush()
    expect(t.last("mail.send").compose).toMatchObject({ key: writer.key, draft: "d1", opened: "v1", thread: "a", [edit]: people, files: edit === "cc" ? [] : mail.files })
    expect(t.count("mail.draft.save")).toBe(0)
  })

  for (const compact of [false, true]) for (const opened of ["v1", undefined]) it(`removes the last upload before the first save after reopen, compact: ${compact}, opened: ${opened}`, async () => {
    const mail = compose({ draft: "d1", opened, files: [{ key: "A", name: "lease.pdf", mime: "application/pdf", size: 5 }] })
    const t = await stuck("failed", compact ? { more: true, compose: undefined } : { compose: mail })
    t.desk.reopen("k1")
    if (compact) t.say({ type: "mail.outbox.item", id: t.last("mail.outbox.item").id, item: { ...t.item, more: undefined, compose: mail } })
    await flush()
    const [writer] = Object.values(t.desk.snapshot().composers)
    expect(writer).toMatchObject({ draft: "d1", files: [{ key: "A" }] })
    t.desk.unattach(writer.key, writer.files![0].id)
    await vi.advanceTimersByTimeAsync(1_500)
    const save = t.last("mail.draft.save")
    expect(save.compose.text).toBe(mail.text)
    expect(save.compose.draft).toBeUndefined()
    expect(save.compose.files).toBeUndefined()
    expect(t.count("mail.draft.discard")).toBe(0)
    t.say({ type: "mail.draft", id: save.id, draft: "d2", revision: "v2" })
    await flush()
    expect(t.count("mail.draft.discard")).toBe(opened ? 1 : 0)
    if (opened) expect(t.last("mail.draft.discard")).toMatchObject({ draft: "d1", opened })
    expect(t.desk.snapshot().composers[writer.key]).toMatchObject({ draft: "d2", opened: "v2", saved: "saved" })
    t.desk.composer(writer.key, { text: "One more change", touched: true })
    await vi.advanceTimersByTimeAsync(1_500)
    expect(t.last("mail.draft.save").compose).toMatchObject({ draft: "d2", opened: "v2" })
  })

  for (const opened of ["v1", undefined]) it(`restores the original proof after a cold file send, opened: ${opened}`, async () => {
    const t = await stuck("failed", { compose: compose({ draft: "d1", draft_files: true, ...(opened && { opened }), base: 47 }) })
    const key = t.desk.reopen("k1")!
    const restored = t.desk.snapshot().composers[key]
    expect(restored.opened).toBe(opened)
    expect(restored.base).toBe(47)
    t.desk.submit(key)
    expect(t.last("mail.send").compose.opened).toBe(opened)
    expect(t.last("mail.send").compose.draft_files).toBe(true)
  })


  it("sends the same message with its own key, once however often he presses", async () => {
    for (const [state, hold] of [["failed", 8_000], ["unsure", 0]] as const) {
      const t = await stuck(state)
      t.desk.sendAgain("k1")
      t.desk.sendAgain("k1")
      expect(t.count("mail.send")).toBe(1)
      expect(t.last("mail.send")).toMatchObject({ compose: t.item.compose, hold })
      expect(t.count("mail.outbox.clear")).toBe(0)
      expect(t.desk.snapshot().outbox).toMatchObject([{ key: "k1", state: "held" }])
      t.say({ type: "mail.outbox", id: t.last("mail.send").id, items: [{ ...t.item, state: "sent", compose: undefined }] })
      await flush()
      t.desk.sendAgain("k1")
      expect(t.count("mail.send")).toBe(1)
    }
  })

  it("reads all of his words first when the brain left them out", async () => {
    const t = await stuck("failed", { compose: undefined, more: true })
    t.desk.sendAgain("k1")
    expect(t.count("mail.send")).toBe(0)
    t.say({ type: "mail.outbox.item", id: t.last("mail.outbox.item").id, item: { ...t.item, more: undefined, compose: compose({ text: "All of it" }) } })
    await flush()
    expect(t.last("mail.send").compose).toMatchObject({ key: "k1", text: "All of it" })
  })

  it("goes on saying it may have gone when trying again gets nowhere, and never says it's sending when the brain didn't take it", async () => {
    const t = await stuck("unsure")
    t.desk.sendAgain("k1")
    t.say({ type: "error", id: t.last("mail.send").id, error: "Gmail didn't answer" })
    await flush()
    expect(t.desk.snapshot().outbox).toMatchObject([{ key: "k1", state: "unsure" }])
    const other = await stuck("failed")
    other.desk.sendAgain("k1")
    other.say({ type: "mail.outbox", id: other.last("mail.send").id, items: [] })
    await flush()
    expect(other.desk.snapshot().outbox).toMatchObject([{ key: "k1", state: "failed" }])
  })
})

it("reads everyone on a long message before replying to all of them", async () => {
  const t = setup(["work"])
  const message = { ...thread("a").messages[0], more: true as const, hidden: 40, cc: [] }
  t.desk.answer({ ...thread("a"), messages: [message] }, "all")
  expect(t.desk.snapshot().composers).toEqual({})
  t.say({ type: "mail.body", id: t.last("mail.body").id, message: { ...message, more: undefined, hidden: undefined, cc: [{ name: "Bo", email: "bo@example.com" }] } })
  await flush()
  expect(Object.values(t.desk.snapshot().composers)).toMatchObject([{ kind: "all", to: ["ana@example.com"], cc: ["bo@example.com"] }])
})

describe("leaving", () => {
  it("drops a removed mailbox at once, with its open conversation, and ignores what it says later", async () => {
    const t = setup()
    t.desk.open({ label: "INBOX" })
    const first = t.last("mail.list")
    t.page(first.id, "work", [row("w", 1)], 1, "more")
    t.page(first.id, "home", [row("h", 2)], 0)
    await flush()
    t.desk.go({ account: "work", id: "w" })
    const asked = t.last("mail.thread")
    t.sync({ apps: [gmail("home")] })
    expect(t.ids()).toEqual(["h"])
    expect(t.desk.snapshot().open).toBeUndefined()
    t.say({ type: "mail.thread", id: asked.id, thread: thread("w") })
    await flush()
    expect(t.desk.threadOf({ account: "work", id: "w" })).toEqual({ loading: false })
    t.desk.refresh()
    t.page(t.last("mail.list").id, "work", [row("w", 1)], 0)
    expect(t.ids()).toEqual(["h"])
  })

  it("can't bring a discarded message back once he has signed out", async () => {
    const t = setup(["work"])
    await t.open([row("a", 1)])
    const key = "k1"
    t.desk.composer(key, { key, kind: "new", account: "work", to: ["ana@example.com"], cc: [], bcc: [], subject: "", text: "Private", card: true })
    t.desk.discard(key)
    const { onClick } = vi.mocked(toast).mock.lastCall![1]!.action as unknown as { onClick: () => void }
    t.desk.clear()
    expect(toast.dismiss).toHaveBeenCalledWith("mail-draft-" + key)
    onClick()
    expect(t.desk.snapshot().composers).toEqual({})
  })

  it("forgets everything at sign-out and ignores answers that were still coming", async () => {
    const t = setup(["work"])
    await t.open([row("a", 1)])
    t.desk.go({ account: "work", id: "a" })
    const asked = t.last("mail.thread")
    t.desk.refresh()
    const list = t.last("mail.list")
    t.desk.clear()
    expect(t.desk.snapshot()).toMatchObject({ on: false, accounts: null, outbox: [], list: { rows: [] } })
    expect(t.desk.snapshot().open).toBeUndefined()
    expect(t.say({ type: "mail.thread", id: asked.id, thread: thread("a") })).toBe(true)
    t.page(list.id, "work", [row("a", 1)], 0)
    t.say({ type: "mail.outbox", items: [{ key: "x", account: "work", state: "sent", to: [], subject: "Old", at: NOW }] })
    await flush()
    expect(t.ids()).toEqual([])
    expect(t.desk.snapshot().outbox).toEqual([])
    expect(t.desk.row(mailKey({ account: "work", id: "a" }))).toBeUndefined()
    const before = t.sent.length
    t.sync()
    await vi.advanceTimersByTimeAsync(3_000)
    expect(t.sent.length).toBe(before)
  })

  it("lets a dropped connection fail reads at once and reads again when it's back", async () => {
    const t = setup(["work"])
    t.desk.open({ label: "INBOX" }, "work")
    t.sync({ connection: "offline" })
    await flush()
    expect(t.desk.snapshot().list).toMatchObject({ loading: false, error: "Offline" })
    const before = t.count("mail.list")
    await vi.advanceTimersByTimeAsync(3_000)
    t.sync({ connection: "online" })
    await vi.advanceTimersByTimeAsync(3_000)
    expect(t.count("mail.list")).toBeGreaterThan(before)
  })
})

it("the Mac relays every message Mail sends, and stays quiet about the ones Home makes on its own", () => {
  const union = contract.slice(contract.indexOf("export type MailRequest"), contract.indexOf("export type MailAnswer"))
  const sent = [...union.matchAll(/type: "(mail\.[a-z.]+)"/g)].map((match) => match[1])
  const set = (name: string) => {
    const from = homeLink.indexOf(name + ": Set<String> = [")
    return new Set([...homeLink.slice(from, homeLink.indexOf("]", from)).matchAll(/"([a-z.]+)"/g)].map((match) => match[1]))
  }
  expect(sent).toHaveLength(17)
  expect(sent).toContain("mail.prepare")
  expect(sent).toContain("mail.commit")
  expect(sent.filter((type) => !set("toBrain").has(type))).toEqual([])
  expect([...set("loads")].filter((type) => type.startsWith("mail.")).sort()).toEqual(["mail.accounts", "mail.body", "mail.file", "mail.list", "mail.outbox", "mail.thread"])
})

it.each(["older Brain", "Undo", "new session", "bare response"])("does not queue a Gmail reply after %s while preparing", async (change) => {
  const t = setup(["work"], false)
  if (change === "older Brain") t.sync({ features: ["mail.v1"] })
  const mail = { key: "test-undo", account: "work", to: ["ana@example.com"], subject: "Re: Lunch", text: "Yes", thread: "a", shown: ["a-1"] }
  const pending = t.desk.sendMail(mail)
  if (change === "older Brain") expect(t.count("mail.prepare")).toBe(0)
  else {
    const { id } = t.last("mail.prepare")
    if (change === "Undo") expect((await t.desk.unsend(mail.key))?.text).toBe(mail.text)
    if (change === "new session") t.sync({ features: ["gmail.reply.once", "mail.v1"] })
    t.say({ type: "mail.ready", id, permit: change === "bare response" ? "" : "one" })
  }
  await pending
  expect(t.count("mail.send")).toBe(0)
  expect(t.count("mail.commit")).toBe(0)
})

it.each(["same", "changed", "held", "sent", "Undo", "spent"])("a Mail retry sees an outbox refresh during preparation: %s", async (change) => {
  const t = setup(["work"], false)
  const compose = { key: "old-failure", account: "work", thread: "a", shown: ["a-1"], text: "Yes", to: ["ana@example.com"], subject: "Re: A" }
  const old: MailOut = { ...compose, state: "failed", at: NOW - 20, compose, error: "No connection" }
  const another: MailOut = { ...old, key: "another", thread: "b", state: "sending", compose: undefined }
  void t.desk.loadOutbox()
  t.say({ type: "mail.outbox", id: t.last("mail.outbox").id, items: [old] })
  await flush()
  void t.desk.sendAgain(old.key)
  await flush()
  t.say({ type: "mail.thread", id: t.last("mail.thread").id, thread: thread("a") })
  await flush()
  const ready = t.last("mail.prepare")
  expect(ready.compose.key).toBe(old.key)
  if (change === "Undo") await t.desk.unsend(old.key)
  else if (change === "spent") {
    void t.desk.loadOutbox()
    t.say({ type: "mail.outbox", id: t.last("mail.outbox").id, items: [another], spent: [old.key] })
  } else {
    const current: MailOut = change === "changed" ? { ...old, compose: { ...compose, text: "No" } }
      : change === "same" ? structuredClone(old) : { ...old, state: change === "sent" ? "sent" : "held" }
    t.say({ type: "mail.outbox", items: [another, current] })
  }
  await flush()
  t.say({ type: "mail.ready", id: ready.id, permit: "checked" })
  await flush()
  expect(t.count("mail.commit")).toBe(change === "same" ? 1 : 0)
  if (change === "same") {
    expect(t.last("mail.commit").compose).toEqual(compose)
    expect(t.desk.snapshot().outbox.map((one) => one.state).sort()).toEqual(["held", "sending"])
  }
})

it("can review an unchanged restored reply again after leaving before the Undo key arrives", async () => {
  const t = setup(["work"], false)
  await t.open([row("a", 1)])
  const open = { account: "work", id: "a" }
  t.desk.go(open)
  t.say({ type: "mail.thread", id: t.last("mail.thread").id, thread: { ...thread("a"), seen: ["a-1"] } })
  await flush()
  const compose = { key: "cancelled", account: "work", thread: "a", shown: ["a-1"], text: "Seven?", to: ["ana@example.com"], subject: "Re: Dinner" }
  const pending = t.desk.sendMail(compose, 10_000, true)
  expect(t.last("mail.prepare")).toMatchObject({ resume: true })
  t.desk.go(undefined)
  t.say({ type: "mail.ready", id: t.last("mail.prepare").id, permit: "old", replacement: "after-undo" })
  await pending
  expect(t.count("mail.commit")).toBe(0)
  expect(t.desk.snapshot().outbox).toMatchObject([{ key: compose.key, state: "failed", error: expect.stringMatching(/Review/) }])
  t.desk.go(open)
  await t.desk.sendAgain(compose.key)
  await flush()
  expect(t.count("mail.prepare")).toBe(2)
  expect(t.last("mail.prepare")).toMatchObject({ resume: true, compose })
  t.say({ type: "mail.ready", id: t.last("mail.prepare").id, permit: "fresh", replacement: "after-undo" })
  await flush()
  expect(t.count("mail.commit")).toBe(1)
  expect(t.last("mail.commit")).toMatchObject({ permit: "fresh", compose: { ...compose, key: "after-undo" } })
  t.say({ type: "mail.outbox", id: t.last("mail.commit").id, items: [{ ...compose, key: "after-undo", at: NOW, state: "sent" }] })
  await flush()
  expect(t.desk.snapshot().outbox).toMatchObject([{ key: "after-undo", state: "sent" }])
})

it.each(["same", "again", "changed", "Undo", "sent", "missing"])("a retry checks its exact body again when the list abbreviates it: %s", async (change) => {
  const t = setup(["work"], false)
  const meta = { key: "old-failure", account: "work", thread: "a", to: ["ana@example.com"], subject: "Re: A" }
  const compose = { ...meta, text: "x".repeat(360_000), shown: ["a-1"] }
  const old: MailOut = { ...meta, state: "failed", at: NOW - 20, more: true, error: "No connection" }
  const newer: MailOut = { ...old, key: "second-failure", thread: "b", at: NOW - 10, more: undefined, compose: { ...compose, key: "second-failure", thread: "b", text: "y".repeat(360_000) } }
  const full: MailOut = { ...old, more: undefined, compose }
  void t.desk.loadOutbox()
  t.say({ type: "mail.outbox", id: t.last("mail.outbox").id, items: [newer, old] })
  await flush()
  void t.desk.sendAgain(old.key)
  t.say({ type: "mail.outbox.item", id: t.last("mail.outbox.item").id, item: full })
  await flush()
  t.say({ type: "mail.thread", id: t.last("mail.thread").id, thread: thread("a") })
  await flush()
  const ready = t.last("mail.prepare")
  expect(ready.compose.text.length).toBe(360_000)
  const moving: MailOut = { ...meta, key: "third-mail", state: "sending", at: NOW, thread: "c" }
  t.say({ type: "mail.outbox", items: [moving, newer, old] })
  t.say({ type: "mail.ready", id: ready.id, permit: "once" })
  await flush()
  expect(t.count("mail.commit")).toBe(0)
  expect(t.count("mail.outbox.item")).toBe(2)
  if (change === "again") {
    t.say({ type: "mail.outbox", items: [{ ...moving, state: "sent" }, newer, old] })
    t.say({ type: "mail.outbox.item", id: t.last("mail.outbox.item").id, item: full })
    await flush()
    expect(t.count("mail.commit")).toBe(0)
    expect(t.count("mail.outbox.item")).toBe(3)
  }
  const id = t.last("mail.outbox.item").id
  if (change === "Undo") await t.desk.unsend(old.key)
  if (change === "sent") t.say({ type: "mail.outbox", items: [moving, newer, { ...old, state: "sent", more: undefined }] })
  if (change === "missing") t.say({ type: "error", id, error: "Check this message again" })
  else t.say({ type: "mail.outbox.item", id, item: change === "changed" ? { ...full, compose: { ...compose, text: "z".repeat(360_000) } } : full })
  await flush()
  const unchanged = change === "same" || change === "again"
  expect(t.count("mail.commit")).toBe(unchanged ? 1 : 0)
  if (unchanged) expect(t.last("mail.commit").compose).toEqual(compose)
  const item = t.desk.snapshot().outbox.find((one) => one.key === old.key)
  expect(item?.state).toBe(unchanged ? "held" : change === "Undo" ? undefined : change === "sent" ? "sent" : "failed")
  if (change === "changed" || change === "missing") expect(item?.error).toMatch(/review|check/i)
  if (change === "changed" || change === "missing") {
    const next = change === "changed" ? { ...full, compose: { ...compose, text: "z".repeat(360_000) } } : full
    const answer = async () => {
      await flush()
      t.say({ type: "mail.thread", id: t.last("mail.thread").id, thread: thread("a") })
      await flush()
      t.say({ type: "mail.ready", id: t.last("mail.prepare").id, permit: "another" })
      await flush()
    }
    void t.desk.sendAgain(old.key)
    await answer()
    expect(t.count("mail.commit")).toBe(0)
    expect(t.count("mail.outbox.item")).toBe(3)
    if (change === "missing") {
      t.say({ type: "error", id: t.last("mail.outbox.item").id, error: "Still unavailable" })
      await flush()
      expect(t.desk.snapshot().outbox.find((one) => one.key === old.key)).toMatchObject({ state: "failed", more: true })
      void t.desk.sendAgain(old.key)
      await answer()
      expect(t.count("mail.commit")).toBe(0)
      expect(t.count("mail.outbox.item")).toBe(4)
    }
    t.say({ type: "mail.outbox.item", id: t.last("mail.outbox.item").id, item: next })
    await flush()
    if (change === "changed") {
      expect(t.count("mail.prepare")).toBe(1)
      expect(t.desk.snapshot().outbox.find((one) => one.key === old.key)).toEqual(next)
      void t.desk.sendAgain(old.key)
    }
    await answer()
    expect(t.count("mail.commit")).toBe(1)
    expect(t.last("mail.commit")).toMatchObject({ compose: next.compose, permit: "another" })
    expect(t.count("mail.unsend") + t.count("mail.outbox.clear")).toBe(0)
  }
})

it.each(["Undo", "back", "compact", "other body", "other receipt", "other hydration", "other state"])("keeps the failed server reply through another review: %s", async (change) => {
  const t = setup(["work"], false)
  const meta = { key: "retry-words", account: "work", thread: "a", to: ["ana@example.com"], subject: "Re: A" }
  const compose = { ...meta, draft: "d1", opened: "v1", base: 42, text: "Yes", shown: ["a-1"] }
  const full: MailOut = { ...meta, state: "failed", at: NOW - 20, compose, error: "Refused" }
  const compact: MailOut = { ...full, more: true, compose: undefined }
  const other: MailOut = { ...meta, key: "another", thread: "b", state: "sending", at: NOW }
  const push = (item: MailOut) => t.say({ type: "mail.outbox", items: [other, structuredClone(item)] })
  const list = async (item: MailOut) => {
    void t.desk.loadOutbox()
    t.say({ type: "mail.outbox", id: t.last("mail.outbox").id, items: [item] })
    await flush()
  }
  const ready = async (permit: string) => {
    t.say({ type: "mail.ready", id: t.last("mail.prepare").id, permit })
    await flush()
  }
  const click = () => { void t.desk.sendAgain(meta.key) }
  const read = async () => {
    t.say({ type: "mail.thread", id: t.last("mail.thread").id, thread: { ...thread("a"), seen: ["a-1"] } })
    await flush()
  }
  const hydrate = async (item = full) => {
    t.say({ type: "mail.outbox.item", id: t.last("mail.outbox.item").id, item })
    await flush()
  }
  if (change === "back") {
    await t.open([row("a", 1)])
    const view = { account: "work", id: "a" }
    t.desk.go(view)
    await read()
    await list(full)
    click()
    t.desk.go(undefined)
    await ready("abandoned")
    expect(t.count("mail.commit")).toBe(0)
    expect(t.desk.snapshot().outbox[0].error).toMatch(/Review/)
    t.desk.go(view)
    click()
    expect(t.count("mail.prepare")).toBe(2)
    push(full)
    await ready("fresh")
  } else if (change === "Undo") {
    await list(full)
    click()
    await read()
    const action = vi.mocked(toast).mock.lastCall![1]!.action as unknown as { label: string; onClick(): void }
    expect(action.label).toBe("Undo")
    action.onClick()
    await flush()
    await ready("cancelled")
    expect(t.count("mail.commit") + t.count("mail.unsend") + t.count("mail.outbox.clear")).toBe(0)
    expect(Object.values(t.desk.snapshot().composers)).toEqual([])
    expect(t.desk.snapshot().outbox).toEqual([full])
    await list(full)
    t.desk.go({ account: "work", id: "a" })
    await read()
    expect(Object.values(t.desk.snapshot().composers)).toEqual([])
    expect(t.desk.snapshot().outbox).toEqual([full])
    click()
    await ready("fresh")
  } else {
    await list(compact)
    click()
    push(compact)
    await hydrate(change === "other hydration" ? { ...full, at: NOW } : full)
    if (change === "other hydration") {
      expect(t.count("mail.thread") + t.count("mail.prepare")).toBe(0)
      return
    }
    push(change === "other receipt" ? { ...compact, at: NOW } : change === "other state" ? { ...compact, state: "unsure" } : compact)
    await read()
    if (change === "other receipt" || change === "other state") {
      expect(t.count("mail.prepare")).toBe(0)
      return
    }
    expect(t.count("mail.prepare")).toBe(1)
    push(compact)
    await ready("fresh")
    expect(t.count("mail.commit")).toBe(0)
    expect(t.count("mail.outbox.item")).toBe(2)
    await hydrate(change === "other body" ? { ...full, compose: { ...compose, text: "No" } } : full)
    if (change === "other body") {
      expect(t.count("mail.commit")).toBe(0)
      return
    }
  }
  expect(t.count("mail.commit")).toBe(1)
  expect(t.last("mail.commit")).toMatchObject({ compose, permit: "fresh" })
  expect(t.last("mail.commit").retry).toBeUndefined()
  const delivered: MailOut = { ...meta, at: NOW, state: "sent" }
  t.say({ type: "mail.outbox", id: t.last("mail.commit").id, items: [delivered] })
  await flush()
  await list(delivered)
  click()
  expect(t.count("mail.commit")).toBe(1)
  expect(t.desk.snapshot().outbox).toEqual([delivered])
  expect(Object.values(t.desk.snapshot().composers)).toEqual([])
})

it.each(["full", "compact", "changed", "removed", "lost", "failed"])("reviewing a reply from before Mail tracked incoming IDs: %s", async (mode) => {
  const t = setup(["work"], false)
  const meta = { key: "older-key", account: "work", thread: "a", to: ["ana@example.com"], subject: "Re: A" }
  const compose = { ...meta, text: "Friday", draft: "d1", opened: "v1", base: 43 }
  const row: MailOut = { ...meta, compose, at: NOW - 10, state: mode === "failed" ? "failed" : "unsure" }
  const compact: MailOut = { ...row, compose: undefined, draft: "d1", more: true }
  void t.desk.loadOutbox()
  t.say({ type: "mail.outbox", id: t.last("mail.outbox").id, items: [mode === "compact" ? compact : row] })
  await flush()
  t.desk.go({ account: "work", id: "a" })
  t.say({ type: "mail.thread", id: t.last("mail.thread").id, thread: { ...thread("a"), seen: ["a1", "a2"] } })
  await flush()
  if (mode !== "failed") {
    t.desk.reopen(row.key)
    if (mode === "compact") t.say({ type: "mail.outbox.item", id: t.last("mail.outbox.item").id, item: row })
    await flush()
    expect(t.desk.snapshot().outbox).toEqual([row])
    expect(t.desk.snapshot().composers).toEqual({})
    expect(t.count("mail.prepare")).toBe(0)
  }
  void t.desk.sendAgain(row.key)
  await flush()
  const ready = t.last("mail.prepare")
  const expected = mode === "failed" ? { ...compose, shown: ["a1", "a2"] } : compose
  expect(ready.compose).toEqual(expected)
  if (mode !== "failed") {
    expect(ready.retry).toBe(true)
    expect(t.desk.snapshot().outbox).toEqual([row])
  }
  if (mode === "changed") t.say({ type: "mail.outbox", items: [{ ...row, compose: { ...compose, text: "Tuesday" } }] })
  if (mode === "removed") t.say({ type: "mail.outbox", items: [] })
  if (mode === "lost") t.sync({ features: ["mail.v1"] })
  t.say({ type: "mail.ready", id: ready.id, permit: "once" })
  await flush()
  const commit = ["failed", "full", "compact"].includes(mode)
  expect(t.count("mail.commit")).toBe(commit ? 1 : 0)
  if (commit) {
    const request = t.last("mail.commit")
    expect(request.compose).toEqual(expected)
    expect(request.permit).toBe("once")
    expect(request.hold).toBe(mode === "failed" ? 8000 : 0)
    t.say({ type: "mail.outbox", id: request.id, items: [row] })
    await flush()
    expect(t.desk.snapshot().outbox).toEqual([row])
  }
  expect(t.sent.filter(({ type }) => ["mail.outbox.clear", "mail.send", "mail.draft.discard", "mail.unsend"].includes(type))).toEqual([])
})

it.each(["again", "late", "removal", "refresh", "Open", "prepare error", "commit error", "Undo", "timeout", "changed", "full during read"])("a failed check stays unverified until a live body is reviewed: %s", async (mode) => {
  const t = setup(["work"], false)
  const meta = { key: "retry-verify", account: "work", thread: "a", subject: "Re: Lunch", to: ["ana@example.com"] }
  const compose = { ...meta, text: "Friday", draft: "d1", opened: "v1", base: 41, shown: ["a1"] }
  const old: MailOut = { ...meta, compose, state: "failed", error: "Refused", at: NOW - 80 }
  const compact: MailOut = { ...old, more: true, draft: "d1", compose: undefined }
  const changed = { ...old, compose: { ...compose, text: "Monday" } }
  const push = (items: MailOut[]) => t.say({ type: "mail.outbox", items })
  const view = { account: "work", id: "a" }
  const click = () => { void t.desk.sendAgain(old.key) }
  const ready = async (permit: string) => {
    t.say({ type: "mail.ready", id: t.last("mail.prepare").id, permit })
    await flush()
  }
  void t.desk.loadOutbox()
  t.say({ type: "mail.outbox", id: t.last("mail.outbox").id, items: [old] })
  await flush()
  t.desk.go(view)
  t.say({ type: "mail.thread", id: t.last("mail.thread").id, thread: { ...thread("a"), seen: ["a1", "a2"] } })
  await flush()
  click()
  if (mode !== "commit error") push([compact])
  if (mode === "prepare error") {
    t.say({ type: "error", id: t.last("mail.prepare").id, error: "Review again" })
    await flush()
  } else {
    await ready("first")
    if (mode === "commit error") t.say({ type: "error", id: t.last("mail.commit").id, error: "Review again" })
    else {
      const id = t.last("mail.outbox.item").id
      if (mode === "full during read") push([old])
      if (mode === "timeout") await vi.advanceTimersByTimeAsync(16_000)
      else if (mode === "changed") t.say({ type: "mail.outbox.item", id, item: changed })
      else t.say({ type: "error", id, error: "Unavailable" })
      if (mode === "late" || mode === "timeout") t.say({ type: "mail.outbox.item", id, item: old })
    }
    await flush()
  }
  const unverified = () => {
    expect(t.desk.snapshot().outbox).toMatchObject([{ ...meta, at: old.at, state: "failed", compose, more: true }])
    expect(t.count("mail.commit")).toBe(Number(mode === "commit error"))
    expect(t.count("mail.outbox.clear") + t.count("mail.unsend")).toBe(0)
    expect(t.desk.snapshot().composers).toEqual({})
  }
  unverified()
  if (mode === "refresh") {
    t.desk.go(undefined)
    push([compact])
    t.desk.go(view)
    unverified()
  }
  const count = t.count("mail.outbox.item")
  if (mode === "Open") t.desk.reopen(old.key)
  else click()
  expect(t.count("mail.outbox.item")).toBe(count + 1)
  const read = t.last("mail.outbox.item")
  if (mode === "removal") push([])
  if (mode === "again") {
    t.say({ type: "error", id: read.id, error: "No answer" })
    await flush()
    unverified()
    click()
    expect(t.count("mail.outbox.item")).toBe(count + 2)
  }
  t.say({ type: "mail.outbox.item", id: t.last("mail.outbox.item").id, item: mode === "Undo" ? old : changed })
  await flush()
  if (mode === "removal") {
    expect(t.desk.snapshot().outbox).toEqual([])
    expect(t.count("mail.prepare")).toBe(1)
    return
  }
  if (mode === "Undo") {
    expect(t.count("mail.prepare")).toBe(2)
    push([compact])
    await t.desk.takeBack(old.key)
    await ready("late")
    unverified()
    click()
    t.say({ type: "mail.outbox.item", id: t.last("mail.outbox.item").id, item: changed })
    await flush()
  }
  expect(t.desk.snapshot().outbox).toEqual([changed])
  expect(t.count("mail.prepare")).toBe(mode === "Undo" ? 2 : 1)
  expect(t.count("mail.outbox.clear") + t.count("mail.unsend")).toBe(0)
  click()
  await ready("reviewed")
  expect(t.count("mail.commit")).toBe(1 + Number(mode === "commit error"))
  expect(t.last("mail.commit")).toMatchObject({ compose: { ...changed.compose, shown: ["a1", "a2"] }, permit: "reviewed" })
})

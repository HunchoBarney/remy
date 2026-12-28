import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { toast } from "sonner"
import contract from "../../../../../brain/src/mail-contract.ts?raw"
import homeLink from "../../../Sources/Remy/HomeLink.swift?raw"
import type { MailAnswer, MailChange, MailCompose, MailOut, MailRequest, MailRow, MailThread } from "@/lib/mail"
import { composeOf, ready } from "@/lib/mail-compose"
import { MAIL_FALLBACK_MS, resetMailFallback } from "@/lib/mail-fallback"
import { unanswered } from "@/lib/mail-needs"
import { mailKey } from "@/lib/mail-rows"
import { openMail } from "@/lib/mail"
import { ContactDirectory } from "./contacts"
import { ContactSources } from "./contact-sources"
import { MailDesk } from "./mail"
import { Words } from "./words"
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

function setup(keys = ["work", "home"], words?: Words) {
  const sent: Sent[] = []
  const desk = new MailDesk((message) => { sent.push(message as Sent) }, words && (() => words))
  const home = { connection: "online" as "online" | "offline", features: ["mail.v1", "gmail.review.v1"], apps: [gmail(...keys)], loaded: { apps: true } as never, settings: null as never, mail: null as HomeRow[] | null, reading: [] as string[] }
  const sync = (change: Partial<typeof home> = {}) => desk.sync(Object.assign(home, change))
  sync()
  const last = <T extends MailRequest["type"]>(type: T) => sent.filter((message): message is Extract<Sent, { type: T }> => message.type === type).at(-1)!
  const say = (message: MailAnswer | Inbound) => desk.receive(message as Inbound)
  const page = (id: string, account: string, rows: MailRow[], left: number, next?: string) =>
    say({ type: "mail.page", id, page: { account, rows: rows.map((entry) => ({ ...entry, account })), ...(next && { next }) }, left })
  const ids = () => desk.snapshot().list.rows.map((entry) => entry.id)
  const open = async (rows: MailRow[], next?: string) => {
    desk.open({ label: "INBOX" }, "work")
    page(last("mail.list").id, "work", rows, 0, next)
    await flush()
  }
  const review = async (key: string) => {
    const compose = desk.forReview(desk.snapshot().composers[key], key)
    const checking = desk.reviewReply(compose)
    const request = last("mail.review")
    expect(request.compose).toEqual(compose)
    say({ type: "mail.review", id: request.id, review: { ticket: crypto.randomUUID(), from: "me@example.com", to: compose.to, ...(compose.draft_files && { subject: "AW: Lunch", files: desk.snapshot().composers[key].kept }), messages: [{ id: "a-1", from: "ana@example.com", text: "Lunch?", at: NOW, sent: false }, ...(compose.shown?.includes("a-2") ? [{ id: "a-2", from: "ana@example.com", text: "New question", at: NOW + 1, sent: false }] : [])] } })
    return { compose, ticket: (await checking).ticket }
  }
  const submitReply = async (key: string) => desk.submit(key, await review(key))
  return { review, submitReply, desk, sent, sync, last, say, page, ids, open, count: (type: string) => sent.filter((message) => message.type === type).length }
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

  it.each(["same", "changed", "shared"])("doesn't reuse an interrupted search continuation (%s)", async (mode) => {
    const t = setup()
    t.desk.search("Dinner", true)
    const first = t.last("mail.list")
    t.page(first.id, "work", [row("old", 1)], 1, "x")
    t.page(first.id, "home", [row("home", 1)], 0, mode === "shared" ? "y" : undefined)
    await flush()
    t.desk.more()
    const prior = t.last("mail.list")
    expect(prior.cursors).toEqual(mode === "shared" ? { work: "x", home: "y" } : { work: "x" })
    const paused = gmail("work", "home")
    paused.accounts![0].status = "needs_auth"
    t.sync({ apps: [paused] })
    t.sync({ apps: [gmail("work", "home")] })
    const cursor = mode === "changed" ? "z" : "x"
    t.page(t.last("mail.list").id, "work", [row("new", 1)], 0, cursor)
    await flush()
    if (mode === "shared") {
      t.page(prior.id, "work", [row("late", 2)], 1, "wrong")
      t.page(prior.id, "home", [row("valid", 2)], 0)
      await flush()
      expect(t.desk.recipientRows.some((entry) => entry.id === "valid")).toBe(true)
    }
    expect(t.desk.snapshot().list.loadingMore).toBe(false)
    t.desk.more()
    const current = t.last("mail.list")
    expect(current.id).not.toBe(prior.id)
    expect(current.cursors).toEqual({ work: cursor })
    if (mode !== "shared") t.page(prior.id, "work", [row("late", 2)], 0, "wrong")
    t.page(current.id, "work", [row("fresh", 3)], 0)
    await flush()
    expect(t.ids()).toContain("fresh")
    expect(t.ids()).toContain("home")
    expect(t.desk.recipientRows.some((entry) => entry.id === "late")).toBe(false)
    expect(t.desk.snapshot().list.more).toBe(false)
  })

  it.each(["needs_auth", "error"] as const)("leaves a stopped mailbox (%s) for All and reads it again when it returns", async (status) => {
    const t = setup()
    const accounts = ["work", "home"].map((key) => ({ key, labels: [] }))
    const first = t.desk.accounts()
    t.say({ type: "mail.accounts", id: t.last("mail.accounts").id, accounts })
    await first
    t.desk.open({ label: "INBOX" })
    const all = t.last("mail.list")
    t.page(all.id, "work", [row("w", 1)], 1)
    t.page(all.id, "home", [row("h", 2)], 0)
    await flush()
    t.desk.pick("work")
    t.page(t.last("mail.list").id, "work", [row("w", 1)], 0)
    await flush()
    t.desk.go({ account: "work", id: "w" })
    const reply = t.last("mail.thread")
    t.desk.refresh()
    const late = t.last("mail.list")
    const app = gmail("work", "home")
    app.accounts![0].status = status
    t.sync({ apps: [app] })
    t.page(late.id, "work", [row("late", 0)], 0)
    expect(t.desk.snapshot().mailbox).toBeUndefined()
    expect(t.desk.snapshot().list.account).toBeUndefined()
    t.desk.go({ account: "work", id: "w" })
    expect(t.desk.snapshot().open).toBeUndefined()
    expect(t.desk.snapshot().accounts).toEqual([accounts[1]])
    expect(t.ids()).toEqual(["h"])

    const prior = t.desk.accounts(true)
    const old = t.last("mail.accounts")
    t.sync({ apps: [gmail("work", "home")] })
    expect(t.last("mail.accounts").id).not.toBe(old.id)
    t.say({ type: "mail.accounts", id: t.last("mail.accounts").id, accounts })
    t.say({ type: "mail.accounts", id: old.id, accounts: [accounts[1]] })
    t.say({ type: "mail.thread", id: reply.id, thread: thread("w") })
    t.page(t.last("mail.list").id, "work", [row("fresh", 1)], 0)
    await prior
    await flush()
    expect(t.desk.snapshot().accounts).toEqual(accounts)
    expect(t.ids()).toEqual(["fresh", "h"])
    expect(t.desk.all().map((r) => r.id).sort()).toEqual(["fresh", "h"])
  })

  it("keeps the other mailbox selected and never restores a stopped scope from search", async () => {
    const t = setup()
    const app = gmail("work", "home")
    app.accounts![0].status = "needs_auth"
    t.desk.pick("work")
    t.desk.search("receipts")
    t.sync({ apps: [app] })
    t.desk.search("")
    expect(t.desk.snapshot().list.account).toBeUndefined()
    expect(t.desk.snapshot().list.view).toEqual({ label: "INBOX" })
    t.desk.pick("home")
    t.page(t.last("mail.list").id, "home", [row("h", 1)], 0)
    t.sync({ apps: [gmail("work", "home")] })
    expect(t.desk.snapshot().mailbox).toBe("home")
    expect(t.ids()).toEqual(["h"])
  })

  it("returns to the mailbox picked during search even after the first one reconnects", async () => {
    const t = setup()
    t.desk.pick("work")
    t.desk.search("receipts")
    t.desk.pick("home")
    const app = gmail("work", "home")
    app.accounts![0].status = "error"
    t.sync({ apps: [app] })
    t.desk.search("")
    expect(t.last("mail.list").accounts).toEqual(["home"])
    t.page(t.last("mail.list").id, "home", [row("h", 1)], 0)
    t.sync({ apps: [gmail("work", "home")] })
    await flush()
    expect(t.desk.snapshot()).toMatchObject({ mailbox: "home", list: { account: "home", view: { label: "INBOX" } } })
    expect(t.ids()).toEqual(["h"])
  })

  it.each([0, 1])("retries a failed mailbox refresh with %i other accounts cached", async (others) => {
    const keys = others ? ["work", "home"] : ["work"]
    const t = setup(keys)
    const accounts = keys.map((key) => ({ key, labels: [] }))
    await vi.advanceTimersByTimeAsync(500)
    t.say({ type: "mail.accounts", id: t.last("mail.accounts").id, accounts })
    await flush()
    const old = gmail(...keys)
    old.accounts![0].status = "needs_auth"
    t.sync({ apps: [old] })
    expect(t.desk.snapshot().accounts).toHaveLength(others)
    t.sync({ apps: [gmail(...keys)] })
    t.page(t.last("mail.list").id, "work", [row("fresh", 1)], 0)
    if (others) t.say({ type: "error", id: t.last("mail.accounts").id, error: "Busy" })
    else await vi.advanceTimersByTimeAsync(45_001)
    await flush()
    expect(t.desk.snapshot().accountsError).toBe(others ? "Busy" : "Gmail didn't answer")
    expect(t.ids()).toEqual(["fresh"])
    const count = t.count("mail.accounts")
    t.desk.retry()
    expect(t.count("mail.accounts")).toBe(count + 1)
    t.say({ type: "mail.accounts", id: t.last("mail.accounts").id, accounts })
    await flush()
    expect(t.desk.snapshot().accountsError).toBeUndefined()
    expect(t.desk.snapshot().accounts).toEqual(accounts)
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
    const approved = { key: "reply-1", account: "work", to: ["ana@example.com"], subject: "Re: Subject a", text: "Yes", thread: "a" }
    const checking = t.desk.reviewReply(approved)
    t.say({ type: "mail.review", id: t.last("mail.review").id, review: { ticket: "ticket", from: "me@example.com", to: approved.to, messages: [{ id: "a-1", from: "ana@example.com", at: NOW, text: "Lunch?", sent: false }] } })
    void t.desk.sendMail(approved, undefined, false, approved.key, (await checking).ticket)
    const out = (state: MailOut["state"]): MailOut => ({ key: "reply-1", account: "work", state, to: ["ana@example.com"], subject: "Re: Subject a", at: NOW, thread: "a" })
    t.say({ type: "mail.outbox", id: t.last("mail.submit").id, items: [out("sending")] })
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
    const approved = reply
    const checking = t.desk.reviewReply(approved)
    t.say({ type: "mail.review", id: t.last("mail.review").id, review: { ticket: "ticket", from: "me@example.com", to: approved.to, messages: [{ id: "a-1", from: "ana@example.com", at: NOW, text: "Lunch?", sent: false }] } })
    void t.desk.sendMail(approved, undefined, false, approved.key, (await checking).ticket)
    t.say({ type: "mail.outbox", id: t.last("mail.submit").id, items: [sent("sending", NOW + 2_000)] })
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

  it.each(["replacement", "work"])("invalidates delayed recipient pages when work returns as %s", async (key) => {
    const t = setup()
    const first = t.desk.find("lunch")
    t.page(t.last("mail.list").id, "work", [row("initial", 1)], 0)
    await first
    const original = t.desk.recipientRows
    expect(original.map((row) => row.id)).toEqual(["initial"])
    const pending = t.desk.find("lunch")
    const { id } = t.last("mail.list")
    t.page(id, "work", [row("partial", 2)], 2, "next")
    const stopped = gmail("work", "home")
    stopped.accounts![0].status = "needs_auth"
    t.sync({ apps: [stopped] })
    expect(t.desk.recipientRows).not.toBe(original)
    expect(t.desk.recipientRows).toEqual([])
    const linked = gmail(key, "home")
    linked.accounts![0].account = "work@example.com"
    t.sync({ apps: [linked] })
    const empty = t.desk.recipientRows
    const changed = vi.fn()
    const off = t.desk.subscribe(changed)
    const requests = t.count("mail.list")
    t.page(id, "work", [row("late", 0)], 1)
    t.page(id, "home", [row("healthy", 3)], 0)
    await expect(pending).resolves.toMatchObject({ rows: [{ id: "healthy" }], errors: [] })
    expect(t.count("mail.list")).toBe(requests)
    expect(changed).toHaveBeenCalled()
    expect(t.desk.recipientRows).not.toBe(empty)
    expect(t.desk.recipientRows.map((row) => row.id)).toEqual(["healthy"])
    const fresh = t.desk.find("lunch")
    t.page(t.last("mail.list").id, key, [row("fresh", 0)], 0)
    await fresh
    expect(t.desk.recipientRows.map((row) => row.id)).toEqual(["healthy", "fresh"])
    off()
  })

  it.each(["needs_auth", "removed"])("keeps the first healthy contact page when work goes silent after %s", async (stop) => {
    const t = setup()
    const directory = new ContactDirectory(vi.fn())
    const sources = new ContactSources(directory)
    sources.loadMail("lunch", t.desk.find.bind(t.desk))
    await flush()
    const first = t.last("mail.list")
    expect(first.accounts).toBeUndefined()
    t.page(first.id, "home", [row("healthy", 1)], 1)
    await flush()
    expect(directory.snapshot().mail.lunch.state).toBe("loading")
    const stopped = gmail("work", "home")
    stopped.accounts![0].status = "needs_auth"
    if (stop === "removed") t.desk.removed("gmail", "work")
    else t.sync({ apps: [stopped] })
    await vi.advanceTimersByTimeAsync(19_999)
    expect(directory.snapshot().mail.lunch.state).toBe("loading")
    await vi.advanceTimersByTimeAsync(2)
    const read = directory.snapshot().mail.lunch
    expect(read).toMatchObject({ state: "ready", rows: [{ account: "home", id: "healthy" }] })
    t.sync({ apps: [gmail("home")] })
    t.sync({ apps: [gmail("work", "home")] })
    await flush()
    const recipients = t.desk.recipientRows
    expect(recipients.map(row => row.id)).toEqual(["healthy"])
    const requests = t.count("mail.list")
    t.page(first.id, "work", [row("late", 0)], 0, "old")
    await flush()
    expect(directory.snapshot().mail.lunch).toBe(read)
    expect(t.desk.recipientRows).toBe(recipients)
    expect(t.count("mail.list")).toBe(requests)
  })

  it.each(["silent", "cached", "unknown", "extra", "replacement"])("keeps a partial first contact page at the deadline: %s", async (kind) => {
    const t = setup()
    if (kind === "cached") t.desk.sync({ connection: "online", features: ["mail.v1"], apps: [gmail("work", "home")], loaded: { apps: true } as never, stale: { apps: NOW }, settings: null as never })
    if (kind === "unknown") t.sync({ apps: [{ ...gmail(), accounts: undefined }] })
    const directory = new ContactDirectory(vi.fn())
    const sources = new ContactSources(directory)
    sources.loadMail("lunch", t.desk.find.bind(t.desk))
    await flush()
    const first = t.last("mail.list")
    expect(first.accounts).toBeUndefined()
    t.page(first.id, "home", [row("healthy", 1)], kind === "extra" ? 2 : 1, "older")
    if (kind !== "silent") {
      const stopped = kind === "replacement" ? gmail("work", "home", "new") : gmail("work", "home")
      stopped.accounts![0].status = "needs_auth"
      t.sync({ apps: [stopped] })
    }
    await vi.advanceTimersByTimeAsync(19_999)
    expect(directory.snapshot().mail.lunch.state).toBe("loading")
    await vi.advanceTimersByTimeAsync(2)
    const read = directory.snapshot().mail.lunch
    expect(read).toMatchObject({ state: "failed", rows: [{ id: "healthy" }] })
    const requests = t.count("mail.list")
    t.page(first.id, "work", [row("late", 0)], 0, "old")
    await flush()
    expect(directory.snapshot().mail.lunch).toBe(read)
    expect(t.desk.recipientRows.map(row => row.id)).toEqual(["healthy"])
    expect(t.count("mail.list")).toBe(requests)
  })

  it.each(["success", "error", "timeout"])("waits for delayed inventory after a same-count mailbox replacement: %s", async (answer) => {
    const t = setup()
    const directory = new ContactDirectory(vi.fn())
    const sources = new ContactSources(directory)
    sources.loadMail("lunch", t.desk.find.bind(t.desk))
    await flush()
    const first = t.last("mail.list")
    expect(first.accounts).toBeUndefined()
    t.sync({ apps: [gmail("home")] })
    t.page(first.id, "home", [row("healthy", 1)], 1)
    await flush()
    expect(directory.snapshot().mail.lunch.state).toBe("loading")
    t.sync({ apps: [gmail("home", "new")] })
    await vi.advanceTimersByTimeAsync(19_999)
    expect(directory.snapshot().mail.lunch.state).toBe("loading")
    if (answer === "success") t.page(first.id, "new", [row("recent", 0)], 0)
    if (answer === "error") t.say({ type: "mail.page", id: first.id, page: { account: "new", rows: [], error: "Refused" }, left: 0 })
    await vi.advanceTimersByTimeAsync(2)
    const read = directory.snapshot().mail.lunch
    expect(read.state).toBe(answer === "success" ? "ready" : "failed")
    expect(read.rows.map(row => row.id)).toEqual(answer === "success" ? ["recent", "healthy"] : ["healthy"])
    const requests = t.count("mail.list")
    t.page(first.id, "new", [row("late", 0)], 0, "older")
    await flush()
    expect(directory.snapshot().mail.lunch).toBe(read)
    expect(t.desk.recipientRows.map(row => row.id)).toEqual(read.rows.map(row => row.id))
    expect(t.count("mail.list")).toBe(requests)
  })

  it("does not treat a request error as a stopped first-page mailbox", async () => {
    const t = setup()
    const directory = new ContactDirectory(vi.fn())
    new ContactSources(directory).loadMail("lunch", t.desk.find.bind(t.desk))
    await flush()
    const { id } = t.last("mail.list")
    t.page(id, "home", [row("healthy", 1)], 1)
    t.desk.removed("gmail", "work")
    t.say({ type: "error", id, error: "Busy" })
    await flush()
    expect(directory.snapshot().mail.lunch).toMatchObject({ state: "failed", rows: [{ id: "healthy" }] })
  })

  it.each([
    ["silent", "needs more"], ["terminal", "needs more"],
    ["silent", "no cursor"], ["terminal", "no cursor"],
    ["silent", "limit met"], ["terminal", "limit met"],
  ])("settles Sent at its original deadline with work %s and home %s", async (work, home) => {
    const t = setup()
    const searches = () => t.sent.filter(message => message.type === "mail.list" && message.view.query === "in:sent")
    const directory = new ContactDirectory(vi.fn())
    const sources = new ContactSources(directory)
    sources.loadSent(t.desk.find.bind(t.desk))
    await flush()
    const first = t.last("mail.list")
    const rows = Array.from({ length: home === "limit met" ? 50 : 1 }, (_, i) => row("healthy-" + i, i))
    t.page(first.id, "home", rows, 1, home === "no cursor" ? undefined : "older")
    const stopped = gmail("work", "home")
    stopped.accounts![0].status = "needs_auth"
    t.sync({ apps: [stopped] })
    await vi.advanceTimersByTimeAsync(19_999)
    expect(directory.snapshot().sent?.state).toBe("loading")
    if (work === "terminal") t.page(first.id, "work", [row("stale", 0)], 0, "stale")
    await flush()
    const continued = work === "terminal" && home === "needs more"
    if (continued) expect(t.last("mail.list")).toMatchObject({ accounts: ["home"], cursors: { home: "older" } })
    await vi.advanceTimersByTimeAsync(2)
    const read = directory.snapshot().sent!
    expect(read.state).toBe(home === "needs more" ? "failed" : "ready")
    expect(read.rows.map(row => row.id)).toEqual(rows.map(row => row.id))
    expect(searches().length).toBe(continued ? 2 : 1)
    t.page(searches().at(-1)!.id, "home", [row("late", 0)], 0, "more")
    await flush()
    expect(directory.snapshot().sent).toBe(read)
    expect(t.desk.recipientRows).toHaveLength(rows.length)
    expect(searches().length).toBe(continued ? 2 : 1)
  })

  it.each(["slow", "refused", "request error", "silent"])("settles Sent without renewing carried rows when work is %s", async (answer) => {
    const t = setup()
    const directory = new ContactDirectory(vi.fn())
    const sources = new ContactSources(directory)
    const old = row("old", 3)
    directory.set({ sent: { state: "ready", rows: [old], at: NOW - HOUR } })
    sources.readAt.set(old, NOW - HOUR)
    sources.loadSent(t.desk.find.bind(t.desk))
    await flush()
    const { id } = t.last("mail.list")
    t.page(id, "home", [row("healthy", 1)], 1)
    await vi.advanceTimersByTimeAsync(19_999)
    expect(directory.snapshot().sent?.state).toBe("loading")
    if (answer === "slow") t.page(id, "work", [row("new", 2)], 0)
    if (answer === "refused") t.say({ type: "mail.page", id, page: { account: "work", rows: [], error: "Refused" }, left: 0 })
    if (answer === "request error") t.say({ type: "error", id, error: "Busy" })
    await vi.advanceTimersByTimeAsync(2)
    const sent = directory.snapshot().sent!
    expect(sent.state).toBe(answer === "slow" ? "ready" : "failed")
    expect(sent.rows.map(row => row.id)).toEqual(["healthy", answer === "slow" ? "new" : "old"])
    expect(sources.readAt.get(sent.rows[0])).toBe(sent.at)
    expect(sources.readAt.get(sent.rows[1])).toBe(answer === "slow" ? sent.at : NOW - HOUR)
  })

  it("continues only the healthy first page when work stops before home's answer", async () => {
    const t = setup()
    const found = t.desk.find("lunch")
    const first = t.last("mail.list")
    t.sync({ apps: [gmail("home")] })
    t.page(first.id, "home", [row("healthy", 1)], 1, "older")
    await flush()
    expect(t.last("mail.list")).toBe(first)
    t.sync({ apps: [gmail("work", "home")] })
    t.say({ type: "mail.page", id: first.id, page: { account: "work", rows: [row("stale", 0)], error: "Refused", next: "old" }, left: 0 })
    await flush()
    const continued = t.last("mail.list")
    expect(continued).toMatchObject({ accounts: ["home"], cursors: { home: "older" } })
    t.sync({ apps: [gmail("work", "home")] })
    t.page(first.id, "work", [row("late", 0)], 0, "old")
    t.page(continued.id, "home", [row("another", 2)], 0)
    await expect(found).resolves.toMatchObject({ rows: [{ id: "healthy" }, { id: "another" }], errors: [] })
  })

  it.each(["silence", "error"])("keeps healthy contact mail when the only continued mailbox stops before %s", async (answer) => {
    const t = setup()
    const directory = new ContactDirectory(vi.fn())
    const sources = new ContactSources(directory)
    sources.loadMail("lunch", (query, limit) => t.desk.find(query, limit))
    await flush()
    const first = t.last("mail.list").id
    t.page(first, "home", [row("healthy", 1)], 1)
    t.page(first, "work", [row("old", 2)], 0, "next")
    await flush()
    const continued = t.last("mail.list")
    expect(continued).toMatchObject({ accounts: ["work"], cursors: { work: "next" } })
    const stopped = gmail("work", "home")
    stopped.accounts![0].status = "needs_auth"
    t.sync({ apps: [stopped] })
    t.sync({ apps: [gmail("work", "home")] })
    if (answer === "error") t.say({ type: "error", id: continued.id, error: "Busy" })
    await flush()
    const read = directory.snapshot().mail.lunch
    expect(read).toMatchObject({ state: "ready", rows: [{ account: "home", id: "healthy" }] })
    const recipients = t.desk.recipientRows
    expect(recipients.map((row) => row.id)).toEqual(["healthy"])
    await vi.advanceTimersByTimeAsync(20_001)
    t.page(continued.id, "work", [row("late", 0)], 0)
    await flush()
    expect(directory.snapshot().mail.lunch).toBe(read)
    expect(t.desk.recipientRows).toBe(recipients)
  })

  it.each(["before", "after", "refusal", "request error"])("finishes a mixed continuation with home's answer: %s", async (answer) => {
    const t = setup()
    const found = t.desk.find("lunch")
    const first = t.last("mail.list").id
    t.page(first, "work", [], 1, "one")
    t.page(first, "home", [row("first", 1)], 0, "two")
    await flush()
    const { id, cursors } = t.last("mail.list")
    expect(cursors).toEqual({ work: "one", home: "two" })
    if (answer === "before") t.page(id, "home", [row("second", 2)], 1)
    const stopped = gmail("work", "home")
    stopped.accounts![0].status = "needs_auth"
    t.sync({ apps: [stopped] })
    await flush()
    if (answer === "after") t.page(id, "home", [row("second", 2)], 1)
    if (answer === "refusal") t.say({ type: "mail.page", id, page: { account: "home", rows: [], error: "Refused" }, left: 1 })
    if (answer === "request error") t.say({ type: "error", id, error: "Busy" })
    const errors = answer === "refusal" ? ["Refused"] : answer === "request error" ? ["Busy"] : []
    await expect(found).resolves.toMatchObject({ rows: errors.length ? [{ id: "first" }] : [{ id: "first" }, { id: "second" }], errors })
  })

  it.each([0, 1])("forgets a search from the previous home with %i answers outstanding", async (left) => {
    const t = setup()
    const found = t.desk.find("from:ana@example.com")
    t.page(t.last("mail.list").id, "work", [row("old", 1)], left, "next")
    t.desk.clear()
    await expect(found).resolves.toEqual({ rows: [], errors: [] })
    expect(t.desk.all()).toEqual([])
    expect(t.count("mail.list")).toBe(1)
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
  it.each([true, false])("rechecks a search reply advertised during a stale read only once (included: %s)", async (included) => {
    const t = setup(["work"])
    t.desk.search("from:ana@example.com", true)
    const first = row("a", 1, { unread: false, labels: ["INBOX"] })
    t.page(t.last("mail.list").id, "work", [first], 0)
    await flush()
    const old = thread("a")
    old.messages[0].labels = ["INBOX"]
    t.desk.go(first)
    t.say({ type: "mail.thread", id: t.last("mail.thread").id, thread: old })
    await flush()

    t.desk.refresh()
    const outstanding = t.last("mail.thread")
    t.page(t.last("mail.list").id, "work", [row("a", 0, { messages: ["a-1", "a-2"] })], 0)
    await flush()
    void t.desk.thread("work", "a")
    expect(t.count("mail.thread")).toBe(2)
    expect(t.desk.peek("work:a")).toMatchObject({ messages: ["a-1", "a-2"], unread: true })
    expect(t.desk.readyToRead("work:a")).toBeUndefined()
    t.say({ type: "mail.thread", id: outstanding.id, thread: old })
    await flush()
    expect(t.count("mail.thread")).toBe(3)
    const reply = { ...old.messages[0], id: "a-2", labels: ["INBOX", "UNREAD"] }
    const latest = included ? { ...old, messages: [...old.messages, reply] } : old
    t.say({ type: "mail.thread", id: t.last("mail.thread").id, thread: latest })
    await flush()
    expect(t.count("mail.thread")).toBe(3)
    expect(t.desk.threadOf(first)).toMatchObject({ loading: false, thread: latest })
    expect(t.desk.peek("work:a")?.unread).toBe(true)
    expect(t.desk.readyToRead("work:a")).toEqual(included ? latest : undefined)
  })

  it("counting the cached inbox doesn't replace a newer search result", async () => {
    const t = setup(["work"])
    t.desk.open({ label: "INBOX" })
    t.page(t.last("mail.list").id, "work", [row("a", 1, { unread: false, labels: ["INBOX"] })], 0)
    await flush()
    t.desk.search("from:ana@example.com", true)
    t.page(t.last("mail.list").id, "work", [row("a", 0, { messages: ["a-1", "a-2"] })], 0)
    await flush()
    t.desk.sorting()
    expect(t.desk.peek("work:a")).toMatchObject({ messages: ["a-1", "a-2"], unread: true })
  })

  it("reconnect refreshes only the open search conversation and a late reply stays in its mailbox", async () => {
    const t = setup()
    t.desk.search("from:ana@example.com", true)
    const list = t.last("mail.list")
    t.page(list.id, "work", [row("a", 1)], 1)
    t.page(list.id, "home", [row("a", 1)], 0)
    await flush()
    t.desk.go({ account: "work", id: "a" })
    t.say({ type: "mail.thread", id: t.last("mail.thread").id, thread: thread("a") })
    await flush()
    t.desk.select(["home:a"])
    t.sync({ connection: "offline" })
    t.desk.refresh()
    expect(t.count("mail.thread")).toBe(1)
    t.sync({ connection: "online" })
    t.desk.refresh()
    expect(t.count("mail.thread")).toBe(2)
    const refresh = t.last("mail.thread")
    expect(refresh).toMatchObject({ account: "work", thread: "a" })
    expect(t.desk.snapshot().selected).toEqual(new Set(["home:a"]))
    t.desk.pick("home")
    t.desk.go({ account: "home", id: "a" })
    t.say({ type: "mail.thread", id: t.last("mail.thread").id, thread: thread("a", "home") })
    t.say({ type: "mail.thread", id: refresh.id, thread: { ...thread("a"), subject: "Work update" } })
    await flush()
    expect(t.desk.snapshot().open).toMatchObject({ account: "home", id: "a" })
    expect(t.desk.threadOf(t.desk.snapshot().open).thread?.subject).toBe("Subject a")
    expect(t.desk.threadOf({ account: "work", id: "a" }).thread?.subject).toBe("Work update")
  })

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

describe("original recipients during Undo", () => {
  const compose: MailCompose = {
    key: "held-reply", account: "work", thread: "a", subject: "Re: Lunch", text: "Monday", draft: "d1", base: 7,
    shown: ["a-1"], to: ["next@example.com"], cc: ["copy@example.com"], bcc: ["hidden@example.com"],
  }
  const held: MailOut = {
    key: compose.key, account: compose.account, thread: compose.thread, state: "held", subject: compose.subject,
    to: compose.to, at: NOW, due: NOW + 8000, compose: { ...compose, opened: "m1" },
  }
  const proof = { opened_people: { to: ["original@example.com"], bcc: [] }, opened_cc: [] }
  const ack = { ...held, compose: { ...held.compose!, ...proof } }
  const start = async (request = compose, first = true) => {
    const t = setup()
    const loaded = t.desk.loadOutbox()
    t.say({ type: "mail.outbox", id: t.last("mail.outbox").id, items: [] })
    await loaded
    const sending = t.desk.sendMail(request, 8000, false, request.key, "ticket")
    if (first) t.say({ type: "mail.outbox", items: [held] })
    t.say({ type: "mail.outbox", id: t.last("mail.submit").id, items: [structuredClone(ack)] })
    await sending
    return t
  }

  it.each(["matching", "batched", "repeat", "late", "missing", "unrelated", "untrusted", "mismatch", "attempt", "proposal", "expired", "changed", "removed", "replaced", "refused"])("cancels the push immediately with a %s submit receipt", async (mode) => {
    const t = setup()
    const loaded = t.desk.loadOutbox()
    t.say({ type: "mail.outbox", id: t.last("mail.outbox").id, items: [] })
    await loaded
    const request = mode === "unrelated" ? { ...compose, key: "unrelated" } : compose
    const sending = t.desk.sendMail(request, 8000, false, request.key, "ticket")
    const submit = t.last("mail.submit").id
    const push = (...items: MailOut[]) => t.say({ type: "mail.outbox", items: structuredClone(items) })
    push(held)
    const taking = t.desk.unsend(compose.key)
    expect(t.count("mail.unsend")).toBe(1)
    const cancel = t.last("mail.unsend")
    expect(cancel.key).toBe(compose.key)
    const response = structuredClone(ack)
    if (mode === "expired") vi.setSystemTime(held.due!)
    if (mode === "mismatch") response.compose.opened = "m2"
    if (mode === "attempt") response.at++
    if (mode === "proposal") response.compose.text = "Different"
    if (mode === "untrusted") push(ack)
    if (mode === "removed") push()
    if (mode === "changed") push({ ...held, state: "sending" })
    if (["removed", "changed", "repeat"].includes(mode)) push(held)
    const answer = () => t.say({ type: "mail.outbox", id: submit, items: [response] })
    if (!["missing", "late", "untrusted"].includes(mode)) {
      answer()
      if (mode !== "batched") await sending
    }
    if (mode === "replaced") push({ ...held, due: NOW + 4000 })
    if (mode === "refused") {
      t.say({ type: "mail.outbox", id: cancel.id, items: [{ ...held, state: "sending" }] })
      expect(await taking).toBeUndefined()
      return
    }
    push()
    t.say({ type: "mail.outbox", id: cancel.id, items: [] })
    const result = await taking
    expect(result).toEqual(["matching", "batched", "repeat"].includes(mode) ? ack.compose : held.compose)
    if (mode === "late") {
      answer()
      await sending
      expect(t.desk.snapshot().outbox).toEqual([])
      expect(result).toEqual(held.compose)
    }
    expect(held.compose).not.toHaveProperty("opened_people")
  })

  it.each(["push", "response"])("keeps only the submit acknowledgment across an identical %s", async (source) => {
    const t = await start(compose, source === "push")
    const next = { ...structuredClone(held), compose: { opened: "m1", ...compose } }
    if (source === "response") t.desk.clearOut("other")
    t.say({ type: "mail.outbox", id: source === "response" ? t.last("mail.outbox.clear").id : undefined, items: [next] })
    await flush()
    expect(t.desk.snapshot().outbox).toEqual([ack])
    t.say({ type: "mail.outbox", items: [structuredClone(held)] })
    const undo = t.desk.unsend(compose.key)
    t.say({ type: "mail.outbox", id: t.last("mail.unsend").id, items: [] })
    expect(await undo).toEqual(ack.compose)
    expect(next.compose).not.toHaveProperty("opened_people")
  })

  it("forgets the acknowledgment on removal, expiry, or any change of attempt, origin, revision or proposal", async () => {
    const changed: Partial<MailCompose>[] = [
      { key: "different" }, { account: "home" }, { thread: "b" }, { draft: "d2" }, { base: 8 }, { opened: "m2" },
      { shown: ["a-2"] }, { seen: ["a-1"] }, { text: "Friday" }, { subject: "Re: Other" }, { signed: true },
      { to: ["other@example.com"] }, { cc: [] }, { bcc: [] }, { files: [] }, { draft_files: true },
      { opened_cc: [] }, { opened_people: { to: ["other@example.com"], bcc: [] } },
    ]
    const changes: Partial<MailOut>[] = [
      { key: "different" }, { at: NOW + 1 }, { due: NOW + 7000 }, { state: "failed" }, { state: "sending" },
      { account: "home" }, { thread: "b" }, { subject: "Other" }, { to: [] }, { compose: undefined, more: true },
      ...changed.map((patch) => ({ compose: { ...held.compose!, ...patch } })),
    ]
    for (const patch of [...changes, undefined]) {
      const t = await start()
      const items = patch ? [{ ...held, ...patch }] : []
      t.say({ type: "mail.outbox", items })
      expect(t.desk.snapshot().outbox).toEqual(items)
      t.say({ type: "mail.outbox", items: [held] })
      expect(t.desk.snapshot().outbox).toEqual([held])
    }
    const t = await start()
    vi.setSystemTime(NOW + 8000)
    t.say({ type: "mail.outbox", items: [held] })
    expect(t.desk.snapshot().outbox).toEqual([held])
  })

  it("does not borrow proof from a push or another submission", async () => {
    for (const patch of [{ key: "other-key" }, { text: "Other" }, { opened: "m1" }]) {
      const t = await start({ ...compose, ...patch })
      t.say({ type: "mail.outbox", items: [held] })
      expect(t.desk.snapshot().outbox.find((item) => item.key === held.key)).toEqual(held)
      t.say({ type: "mail.outbox", items: [ack] })
      t.say({ type: "mail.outbox", items: [held] })
      expect(t.desk.snapshot().outbox.find((item) => item.key === held.key)).toEqual(held)
    }
  })
})

describe("sending", () => {
  it("keeps the confirmed result separate from the expiring Undo notice", async () => {
    const t = setup(["work"])
    const sending = t.desk.sendMail(compose())
    const held = t.desk.snapshot().outbox[0]
    const undo = vi.mocked(toast).mock.lastCall![1]!
    expect(undo.action).toMatchObject({ label: "Undo" })
    t.say({ type: "mail.outbox", id: t.last("mail.send").id, items: [held] })
    await sending
    vi.advanceTimersByTime(held.due! - NOW)
    t.say({ type: "mail.outbox", items: [{ ...held, state: "sending" }] })
    expect(toast.dismiss).toHaveBeenCalledWith(undo.id)
    const { onClick } = undo.action as unknown as { onClick: () => void }
    onClick()
    expect(t.count("mail.unsend")).toBe(0)
    expect(vi.mocked(toast).mock.calls.map(([title]) => title)).toEqual(["Sending"])
    vi.advanceTimersByTime(100)
    for (let i = 0; i < 2; i++) t.say({ type: "mail.outbox", items: [{ ...held, state: "sent" }] })
    expect(vi.mocked(toast).mock.calls.map(([title]) => title)).toEqual(["Sending", "Sent"])
    const result = vi.mocked(toast).mock.lastCall![1]!
    expect(result.id).not.toBe(undo.id)
    expect(result.action).toBeUndefined()
    expect(t.count("mail.send")).toBe(1)
    t.desk.clear()
    expect(toast.dismiss).toHaveBeenCalledWith(result.id)
  })

  it.each(["failed", "unsure"] as const)("replaces Undo with an error, never success, when delivery is %s", async (state) => {
    const t = setup(["work"])
    const sending = t.desk.sendMail(compose())
    const undo = vi.mocked(toast).mock.lastCall![1]!
    t.say({ type: "mail.outbox", id: t.last("mail.send").id, items: [{ ...t.desk.snapshot().outbox[0], state }] })
    await sending
    expect(toast.dismiss).toHaveBeenCalledWith(undo.id)
    expect(toast.error).toHaveBeenCalledTimes(1)
    expect(vi.mocked(toast.error).mock.lastCall![1]!.id).not.toBe(undo.id)
    expect(vi.mocked(toast).mock.calls.map(([title]) => title)).toEqual(["Sending"])
  })

  it("shows the new refusal even while the last failure and its Undo are leaving", async () => {
    const t = setup(["work"])
    const sending = t.desk.sendMail(compose())
    t.say({ type: "error", id: t.last("mail.send").id, error: "First refusal" })
    await sending
    const prior = vi.mocked(toast.error).mock.lastCall![1]!
    t.desk.sendAgain("k1")
    const undo = vi.mocked(toast).mock.lastCall![1]!
    expect(toast.dismiss).toHaveBeenCalledWith(prior.id)
    vi.advanceTimersByTime(100)
    t.say({ type: "error", id: t.last("mail.send").id, error: "New refusal" })
    await flush()
    expect(toast.dismiss).toHaveBeenCalledWith(undo.id)
    expect(toast.error).toHaveBeenCalledTimes(2)
    expect(toast.error).toHaveBeenLastCalledWith("Not sent", expect.objectContaining({ description: "New refusal", action: expect.objectContaining({ label: "Open" }) }))
    expect([prior.id, undo.id]).not.toContain(vi.mocked(toast.error).mock.lastCall![1]!.id)
    expect(t.last("mail.send").compose.key).toBe("k1")
    expect(t.count("mail.send")).toBe(2)
    expect(vi.mocked(toast).mock.calls.map(([title]) => title)).toEqual(["Sending", "Sending"])
  })

  it("only lets the current Undo act once when retrying with the same key", async () => {
    const t = setup(["work"])
    const sending = t.desk.sendMail(compose())
    const first = vi.mocked(toast).mock.lastCall![1]!.action as unknown as { onClick: () => void }
    t.say({ type: "error", id: t.last("mail.send").id, error: "Not accepted" })
    await sending
    t.desk.sendAgain("k1")
    const current = vi.mocked(toast).mock.lastCall![1]!.action as unknown as { onClick: () => void }
    const held = t.desk.snapshot().outbox[0]
    const accepted = { ...held, at: NOW - 2_000, due: held.due! - 2_000 }
    t.say({ type: "mail.outbox", id: t.last("mail.send").id, items: [accepted] })
    await flush()
    expect(t.desk.snapshot().outbox[0].due).toBe(accepted.due)
    vi.advanceTimersByTime(6_500)
    first.onClick()
    expect(t.count("mail.unsend")).toBe(0)
    current.onClick()
    current.onClick()
    expect(t.count("mail.unsend")).toBe(1)
    expect(t.last("mail.unsend").key).toBe("k1")
    t.say({ type: "mail.outbox", id: t.last("mail.unsend").id, items: [] })
    await flush()
    expect(t.desk.snapshot().outbox).toEqual([])
  })

  it("does not extend Undo when the brain's clock is ahead", async () => {
    const t = setup(["work"])
    const sending = t.desk.sendMail(compose())
    const undo = vi.mocked(toast).mock.lastCall![1]!.action as unknown as { onClick: () => void }
    const held = t.desk.snapshot().outbox[0]
    const accepted = { ...held, at: NOW + 2_000, due: held.due! + 2_000 }
    t.say({ type: "mail.outbox", id: t.last("mail.send").id, items: [accepted] })
    await sending
    vi.advanceTimersByTime(held.due! - NOW)
    undo.onClick()
    expect(t.count("mail.unsend")).toBe(0)
    expect(t.count("mail.send")).toBe(1)
    expect(vi.mocked(toast).mock.calls.map(([title]) => title)).toEqual(["Sending"])
  })

  it("shows a fresh result when the prior notice expires during a retry without Undo", async () => {
    const t = setup(["work"])
    const loading = t.desk.loadOutbox()
    const item = { key: "k1", account: "work", to: ["ana@example.com"], subject: "Hi", at: NOW }
    t.say({ type: "mail.outbox", id: t.last("mail.outbox").id, items: [{ ...item, state: "sending" }] })
    await loading
    t.say({ type: "mail.outbox", items: [{ ...item, state: "unsure" }] })
    const prior = vi.mocked(toast.error).mock.lastCall![1]!
    vi.advanceTimersByTime(11_950)
    const retry = t.desk.sendMail(compose(), 0)
    vi.advanceTimersByTime(100)
    expect(toast).not.toHaveBeenCalled()
    t.say({ type: "mail.outbox", id: t.last("mail.send").id, items: [{ ...item, state: "sent" }] })
    await retry
    expect(toast.dismiss).toHaveBeenCalledWith(prior.id)
    expect(toast).toHaveBeenCalledTimes(1)
    expect(toast).toHaveBeenCalledWith("Sent", expect.objectContaining({ id: expect.any(String), action: undefined }))
    expect(vi.mocked(toast).mock.lastCall![1]!.id).not.toBe(prior.id)
    expect(t.count("mail.send")).toBe(1)
  })

  it.each(["undo", "clear"])("retires Undo without a success notice on %s", async (end) => {
    const t = setup(["work"])
    void t.desk.sendMail(compose())
    const undo = vi.mocked(toast).mock.lastCall![1]!
    if (end === "clear") t.desk.clear()
    else {
      const back = t.desk.unsend("k1")
      t.say({ type: "mail.outbox", id: t.last("mail.unsend").id, items: [] })
      await back
    }
    expect(toast.dismiss).toHaveBeenCalledWith(undo.id)
    expect(vi.mocked(toast).mock.calls.map(([title]) => title)).toEqual(["Sending"])
  })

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

  it("saves one draft at a time and never discards one just because Send is held", async () => {
    const t = setup(["work"])
    t.desk.composer("k1", { key: "k1", kind: "new", account: "work", to: [], cc: [], bcc: [], subject: "", text: "" })
    void t.desk.saveDraft(compose({ text: "One" }))
    void t.desk.saveDraft(compose({ text: "Two" }))
    void t.desk.saveDraft(compose({ text: "Three" }))
    expect(t.count("mail.draft.save")).toBe(1)
    t.say({ type: "mail.draft", id: t.last("mail.draft.save").id, draft: "d1", opened: "m1" })
    await flush()
    expect(t.last("mail.draft.save").compose).toMatchObject({ text: "Three", draft: "d1", opened: "m1" })
    void t.desk.sendMail(compose({ text: "Three" }))
    t.say({ type: "mail.draft", id: t.last("mail.draft.save").id, draft: "d1", opened: "m2" })
    await flush()
    expect(t.count("mail.draft.save")).toBe(2)
    expect(t.count("mail.draft.discard")).toBe(0)
    expect(t.last("mail.send").compose.text).toBe("Three")
  })
})

it("closing after a deliberate clear only removes the complete revision", () => {
  const t = setup()
  const draft = { ...thread("a").messages[0], labels: ["DRAFT"], draft: "d1" }
  const whole = { ...thread("a"), subject: "", messages: [draft] }
  t.desk.resume(whole, { ...draft, more: true })
  t.desk.resume(whole, { ...draft, clipped: true })
  expect(t.desk.snapshot().composers).toEqual({})
  t.desk.resume(whole, draft)
  const [open] = Object.values(t.desk.snapshot().composers)
  t.desk.composer(open.key, { text: "", touched: true })
  t.desk.close(open.key)
  expect(t.last("mail.draft.discard")).toMatchObject({ account: "work", draft: { id: "d1", opened: draft.id } })
})

it.each(["cc", "bcc", "empty"])("closing an untouched standalone draft does not delete it: %s", (field) => {
  const t = setup()
  const draft = { ...thread("a").messages[0], text: "", labels: ["DRAFT"], draft: "d1", ...(field !== "empty" && { [field]: [{ name: "", email: "ana@example.com" }] }) }
  t.desk.resume({ ...thread("a"), subject: "", messages: [draft] }, draft)
  const [open] = Object.values(t.desk.snapshot().composers)
  t.desk.close(open.key)
  expect(t.desk.snapshot().composers).toEqual({})
  expect(t.count("mail.draft.discard") + t.count("mail.draft.save")).toBe(0)
})

it("cannot move Gmail files to another mailbox on a cold failed-send reopen", async () => {
  const t = setup()
  const saved = compose({ draft: "d1", opened: "m1", draft_files: true })
  void t.desk.loadOutbox()
  t.say({ type: "mail.outbox", id: t.last("mail.outbox").id, items: [{ key: saved.key, account: saved.account, state: "failed", to: saved.to, subject: saved.subject, at: NOW, compose: saved }] })
  await flush()
  const key = t.desk.reopen("k1")!
  t.desk.from(key, "home")
  t.desk.submit(key)
  expect(t.count("mail.draft.discard")).toBe(0)
  expect(t.last("mail.send").compose).toMatchObject({ account: "work", draft: "d1", opened: "m1", draft_files: true })
})

it.each(["same", "changed", "mailbox", "parked", "parked change"])("reuses an upload only on the same draft revision in its mailbox: %s", async (when) => {
  const words = new Words()
  const t = setup(["work", "home"], words)
  const file = { key: "upload", name: "menu.pdf", size: 10, mime: "application/pdf" }
  const saved = compose({ files: [file] })
  t.desk.composer("k1", { ...saved, kind: "new", thread: "a", cc: [], bcc: [], files: [{ ...file, id: "file" }] })
  void t.desk.saveDraft(saved)
  t.say({ type: "mail.draft", id: t.last("mail.draft.save").id, draft: "d1", opened: "m1" })
  await flush()
  const account = when === "mailbox" ? "home" : "work"
  const id = when === "changed" || when === "parked change" ? "m2" : "m1"
  const draft = { ...thread("a").messages[0], draft: "d1", id, labels: ["DRAFT"], files: [{ id: "gmail", name: file.name, size: file.size, mime: file.mime }] }
  const whole = { ...thread("a", account), messages: [draft] }
  const cold = when.startsWith("parked")
  const next = cold ? setup(["work", "home"], words) : t
  if (cold) {
    await vi.advanceTimersByTimeAsync(500)
    next.say({ type: "mail.thread", id: next.last("mail.thread").id, thread: whole })
    await flush()
  } else {
    t.desk.close("k1")
    t.desk.resume(whole, draft)
  }
  const [open] = Object.values(next.desk.snapshot().composers)
  const mail = composeOf(open)
  expect(mail).toMatchObject({ account, draft: "d1", opened: id })
  if (when === "same" || when === "parked") {
    expect(mail.files).toEqual([file])
    next.desk.unattach(open.key, open.files![0].id)
    await vi.advanceTimersByTimeAsync(1_500)
    expect(next.last("mail.draft.save").replaces).toEqual({ draft: "d1", opened: id })
  } else {
    expect(mail.files).toBeUndefined()
    expect(mail.draft_files).toBe(true)
  }
})

it.each(["refused", "saved", "unknown"])("switching From during an autosave never discards by draft ID alone: %s", async (result) => {
  const t = setup()
  t.desk.composer("k1", { key: "k1", kind: "new", account: "work", to: [], cc: [], bcc: [], subject: "", text: "One", draft: "d1", opened: "m1", touched: true })
  void t.desk.saveDraft(composeOf(t.desk.snapshot().composers.k1))
  const request = t.last("mail.draft.save")
  expect(request.compose.opened).toBe("m1")
  t.desk.from("k1", "home")
  if (result === "refused") t.say({ type: "error", id: request.id, error: "This draft changed" })
  else t.say({ type: "mail.draft", id: request.id, draft: "d1", ...(result === "saved" && { opened: "m2" }) })
  await flush()
  if (result === "saved") expect(t.last("mail.draft.discard")).toMatchObject({ account: "work", draft: { id: "d1", opened: "m2" } })
  else expect(t.count("mail.draft.discard")).toBe(0)
  expect(t.desk.snapshot().composers.k1.draft).toBeUndefined()
  expect(t.desk.snapshot().composers.k1.opened).toBeUndefined()
})

it("cancels a queued save when its mailbox leaves, even if the previous answer is already here", async () => {
  const t = setup()
  const first = compose({ text: "One", draft: "old" })
  t.desk.composer(first.key, { key: first.key, kind: "new", account: "work", to: first.to, cc: [], bcc: [], subject: "Hi", text: "One", draft: "old" })
  const saving = t.desk.saveDraft(first)
  void t.desk.saveDraft({ ...first, text: "Two" })
  t.say({ type: "mail.draft", id: t.last("mail.draft.save").id, draft: "old" })
  t.sync({ apps: [gmail("home")] })
  t.sync({ apps: [gmail("work", "home")] })
  await saving
  await vi.advanceTimersByTimeAsync(8_000)
  expect(t.desk.snapshot().composers).toEqual({})
  expect(t.count("mail.draft.save")).toBe(1)
  expect(t.count("mail.draft.discard")).toBe(0)
  expect(t.count("mail.send")).toBe(0)
})

it("moves a draft still being saved to the mailbox he picks, and leaves none behind", async () => {
  const t = setup()
  t.desk.composer("k1", { key: "k1", kind: "new", account: "work", to: [], cc: [], bcc: [], subject: "", text: "One", touched: true })
  void t.desk.saveDraft(composeOf(t.desk.snapshot().composers.k1))
  const first = t.last("mail.draft.save").id
  t.desk.from("k1", "home")
  void t.desk.saveDraft(composeOf(t.desk.snapshot().composers.k1))
  t.say({ type: "mail.draft", id: first, draft: "d1", opened: "m1" })
  await flush()
  expect(t.last("mail.draft.discard")).toMatchObject({ account: "work", draft: { id: "d1", opened: "m1" } })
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

  it("keeps the composer on an obsolete review, a missing ticket or an older connection", async () => {
    const t = await reply()
    t.desk.composer(t.key, { text: "Yes" })
    const approval = await t.review(t.key)
    t.desk.composer(t.key, { text: "Wait" })
    t.desk.submit(t.key, approval)
    t.desk.submit(t.key)
    t.sync({ features: ["mail.v1"] })
    t.desk.submit(t.key)
    expect(t.writer()?.text).toBe("Wait")
    expect(t.count("mail.send") + t.count("mail.submit")).toBe(0)
  })
  const out = (key: string, state: MailOut["state"], change: Partial<MailOut> = {}): MailOut => ({ key, account: "work", state, to: ["ana@example.com"], subject: "Re: Subject a", at: NOW, ...change })

  it("keeps the local reply if its mailbox pauses during Gmail review", async () => {
    const t = await reply()
    const copy = { text: "Local edit", draft: "d1", opened: "m1", base: 1, other: { version: 0 } }
    t.desk.composer(t.key, copy)
    const reload = t.desk.useGmailDraft(t.key)
    const conversation = thread("a")
    const changed = { ...conversation.messages[0], id: "m2", draft: "d1", to: [{ name: "", email: "ana@example.com" }], text: "Changed in Gmail" }
    t.say({ type: "mail.thread", id: t.last("mail.thread").id, thread: { ...conversation, saved: 2, saved_draft: "d1", messages: [...conversation.messages, changed] } })
    const paused = gmail("work")
    paused.accounts![0].status = "needs_auth"
    t.sync({ apps: [paused] })
    await reload
    const reads = t.count("mail.thread")
    await t.desk.useGmailDraft(t.key)
    expect(t.count("mail.thread")).toBe(reads)
    expect(t.desk.snapshot().composers[t.key]).toMatchObject(copy)
    expect(t.count("mail.draft.save") + t.count("mail.draft.discard") + t.count("mail.send")).toBe(0)
  })

  it.each([true, false])("requires a new choice after a version-only autosave refusal (separate: %s)", async (separate) => {
    const t = await reply()
    t.sync({ features: ["mail.v1", "mail.one_draft"] })
    t.desk.composer(t.key, { text: "Local edit", draft: "d1", opened: "m1", discardRevision: "m1", base: 1, touched: true })
    await vi.advanceTimersByTimeAsync(2_000)
    const save = t.last("mail.draft.save")
    expect(save.compose).toMatchObject({ draft: "d1", opened: "m1" })
    t.say({ type: "mail.draft", id: save.id, draft: "", changed: { version: 2 } })
    await flush()
    expect(t.writer()).toMatchObject({ text: "Local edit", other: { version: 0 }, base: 1 })
    t.desk.submit(t.key)
    await vi.advanceTimersByTimeAsync(3_000)
    expect(t.count("mail.send") + t.count("mail.draft.discard")).toBe(0)
    expect(t.count("mail.draft.save")).toBe(1)
    if (separate) t.desk.writing.settle(t.key, true)
    else {
      const load = t.desk.useGmailDraft(t.key)
      const conversation = thread("a")
      const phone = { ...conversation.messages[0], id: "m2", draft: "d1", to: [{ name: "", email: "ana@example.com" }], text: "Wait for me" }
      t.say({ type: "mail.thread", id: t.last("mail.thread").id, thread: { ...conversation, saved: 2, messages: [...conversation.messages, phone] } })
      await load
      expect(t.writer()).toMatchObject({ opened: "m2", text: phone.text })
    }
    await vi.advanceTimersByTimeAsync(2_000)
    expect(t.count("mail.draft.save")).toBe(1)
    const { key } = t.writer()!
    expect(key).not.toBe(t.key)
    t.desk.composer(key, { text: "Local edit again", touched: true })
    await vi.advanceTimersByTimeAsync(2_000)
    const next = t.last("mail.draft.save")
    expect(t.count("mail.draft.save")).toBe(2)
    expect([next.compose.key, next.compose.draft, next.compose.opened, next.base]).toEqual(separate ? [key, undefined, undefined, undefined] : [key, "d1", "m2", 2])
    expect(t.count("mail.draft.discard")).toBe(0)
  })

  it("offers a fresh review after a failed Send with Gmail files", async () => {
    const t = await reply()
    const kept = [{ id: "f", name: "first.pdf", size: 1, mime: "application/pdf" }]
    t.desk.composer(t.key, { text: "Local edit", draft: "d1", opened: "m1", base: 1, kept })
    await t.submitReply(t.key)
    const sent = t.last("mail.submit")
    const failed = out(t.key, "failed", { thread: "a", compose: sent.compose, error: "You changed this draft somewhere else. Open it again to check it, then send" })
    t.say({ type: "mail.outbox", id: sent.id, items: [failed] })
    await flush()
    expect(t.desk.reopen(t.key)).toBeUndefined()
    expect(t.writer()).toBeUndefined()
    const key = t.desk.reopen(t.key, sent.compose)!
    expect(t.writer()?.draft).toBeUndefined()
    await vi.advanceTimersByTimeAsync(2_000)
    expect(t.count("mail.submit")).toBe(1)
    expect(t.count("mail.draft.save")).toBe(0)
    await t.desk.discard(key)
    expect(t.count("mail.draft.discard") + t.count("mail.draft.save")).toBe(0)
    const conversation = thread("a")
    const files = [{ ...kept[0], id: "f2", name: "second.pdf" }]
    const phone = { ...conversation.messages[0], id: "m2", draft: "d1", to: [{ name: "", email: "ana@example.com" }], text: "Phone", files }
    t.desk.resume({ ...conversation, saved: 2, saved_draft: "d1", messages: [...conversation.messages, phone] }, phone)
    expect(t.writer()).toMatchObject({ text: "Phone", kept: files })
    await t.submitReply(t.writer()!.key)
    expect(t.last("mail.submit").compose).toMatchObject({ draft: "d1", opened: "m2", base: 2, draft_files: true, text: "Phone" })
  })

  it("holds the local reply when a newer save for this key arrived while the window was away", async () => {
    const t = await reply()
    t.desk.composer(t.key, { text: "Local edit", draft: "d1", discardRevision: "m1", base: 1, touched: true })
    t.sync({ features: ["mail.v1", "mail.one_draft", "gmail.review.v1"], mail: [{
      app: "gmail", connection_key: "work", id: "gmail:box:a-1", conversation: "a", at: NOW, title: "Subject a", kind: "reply", mail_kind: "person", matters: true,
      from: { name: "Ana", handle: "ana@example.com" }, draft: "Local edit", saved_reply: { version: 2, key: t.key, thread: "a" },
    }] })
    expect(t.writer()).toMatchObject({ text: "Local edit", base: 1, other: { version: 2 } })
    t.desk.submit(t.key)
    await vi.advanceTimersByTimeAsync(2_000)
    expect(t.count("mail.draft.save") + t.count("mail.submit")).toBe(0)
  })

  it.each([true, false])("keeps the failed words and proof on retry until he chooses (separate: %s)", async (separate) => {
    const t = await reply()
    const copy = { text: "Local edit", draft: "d1", opened: "m1", base: 1 }
    t.desk.composer(t.key, copy)
    await t.submitReply(t.key)
    const compose = t.last("mail.submit").compose
    expect(compose).toMatchObject(copy)
    const failed = out(t.key, "failed", { thread: "a", compose, error: "You changed this draft somewhere else. Open it again to check it, then send" })
    t.say({ type: "mail.outbox", id: t.last("mail.submit").id, items: [failed] })
    await flush()
    const conversation = thread("a")
    const other = { ...conversation.messages[0], id: "m2", draft: "d1", to: [{ name: "", email: "ana@example.com" }], text: "Changed in Gmail" }
    t.say({ type: "mail.thread", id: t.last("mail.thread").id, thread: { ...conversation, saved: 2, saved_draft: "d1", messages: [...conversation.messages, other] } })
    await flush()
    await t.desk.sendAgain(t.key)
    expect(t.count("mail.submit")).toBe(1)
    const { key } = t.writer()!
    expect(t.writer()).toMatchObject({ text: copy.text })
    expect(t.writer()?.draft).toBeUndefined()
    expect(t.writer()?.base).toBeUndefined()
    await vi.advanceTimersByTimeAsync(2_000)
    expect(t.count("mail.submit")).toBe(1)
    expect(t.count("mail.draft.save")).toBe(0)
    expect(t.count("mail.draft.discard")).toBe(0)
    expect(t.writer()?.opened).toBeUndefined()
    if (!separate) {
      await t.desk.discard(key)
      expect(t.count("mail.draft.discard") + t.count("mail.draft.save")).toBe(0)
      t.desk.resume({ ...conversation, saved: 2, saved_draft: "d1", messages: [...conversation.messages, other] }, other)
      expect(t.writer()).toMatchObject({ draft: "d1", opened: "m2", base: 2, text: other.text })
      expect(t.count("mail.submit")).toBe(1)
      await t.submitReply(t.writer()!.key)
      expect(t.last("mail.submit").compose).toMatchObject({ draft: "d1", opened: "m2", base: 2, text: other.text })
      return
    }
    expect(t.writer()?.draft).toBeUndefined()
    expect(t.writer()?.text).toBe(copy.text)
    expect(t.writer()?.other).toBeUndefined()
    await t.submitReply(key)
    expect(t.count("mail.submit")).toBe(2)
    expect(key).not.toBe(t.key)
    expect(t.last("mail.submit").compose).toMatchObject({ key, text: copy.text })
    expect(t.last("mail.submit").compose.base).toBeUndefined()
    expect(t.last("mail.submit").compose.draft).toBeUndefined()
  })

  for (const action of ["queued", "pending", "saved", "close"]) it(`keeps the actual copies and file across Reply all: ${action}`, async () => {
    const t = await reply()
    t.sync({ features: ["mail.v1", "mail.one_draft", "gmail.review.v1"] })
    t.desk.close(t.key)
    const conversation = thread("a")
    const to = ["ana@example.com"], bo = "bo@example.com", pat = "pat@example.com"
    const people = (emails: string[]) => emails.map((email) => ({ name: email, email }))
    const files = [{ id: "f", name: "Terms.pdf", mime: "application/pdf" }]
    const first = { ...conversation.messages[0], to: [], cc: people([bo]) }
    const draft = { ...first, id: "m1", draft: "d1", to: people(to), cc: people(to), bcc: people([...to, bo, pat]), files, text: "Original" }
    const opened = { ...conversation, seen: ["a-1"], saved: 7, saved_draft: "d1", messages: [first, draft] }
    t.desk.resume(opened, draft)
    const key = t.writer()!.key
    t.desk.answer(opened, "all", first)
    await vi.advanceTimersByTimeAsync(1_500)
    const save = () => t.last("mail.draft.save")
    const kept = { to, draft_files: true, opened_kept: files, shown: ["a-1"] }
    expect(save().compose).toMatchObject({ ...kept, cc: [bo], bcc: [pat], opened: "m1", opened_cc: to, opened_people: { to, bcc: [...to, bo, pat] } })
    const ack = async () => {
      t.say({ type: "mail.draft", id: save().id, draft: "d1", version: 8, opened: "m2" })
      await flush()
    }
    if (action === "close") {
      t.desk.composer(key, { bcc: [pat], touched: true })
      t.desk.close(key)
      await ack()
      await vi.advanceTimersByTimeAsync(2_000)
      expect(t.count("mail.draft.save")).toBe(1)
      expect(t.writer()).toBeUndefined()
      return
    }
    if (action === "saved") await ack()
    t.desk.composer(key, { cc: [], bcc: [bo], touched: true })
    if (action !== "pending") await vi.advanceTimersByTimeAsync(1_500)
    else await t.submitReply(key)
    if (action !== "saved") {
      expect(t.count("mail.submit")).toBe(0)
      await ack()
    }
    expect(t.count("mail.submit")).toBe(0)
    if (action === "pending") await vi.advanceTimersByTimeAsync(1_500)
    const next = save().compose
    expect(next).toMatchObject({ ...kept, opened: "m2", bcc: [bo], opened_people: { to, bcc: [pat] }, opened_cc: [bo] })
    expect(next.cc).toBeUndefined()
    await t.submitReply(key)
    expect(t.count("mail.submit")).toBe(0)
    t.say({ type: "mail.draft", id: save().id, draft: "d1", version: 9, opened: "m3" })
    await flush()
    expect(t.count("mail.submit")).toBe(0)
    await t.submitReply(key)
    expect(t.count("mail.submit")).toBe(1)
    expect(t.last("mail.submit").compose).toMatchObject({ ...kept, draft: "d1", base: 9, opened: "m3", bcc: [bo] })
  })

  for (const secondary of [false, true]) for (const field of ["to", "bcc"]) for (const when of ["send", "save", "queued", "pending"]) it(`keeps the reviewed ${field} apart from a ${when} edit (secondary: ${secondary})`, async () => {
    const t = await reply()
    t.sync({ features: ["mail.v1", "mail.one_draft", "gmail.review.v1"] })
    t.desk.close(t.key)
    const conversation = thread("a")
    const draft = { ...conversation.messages[0], id: "m1", draft: "d1", to: [{ name: "", email: "ana@example.com" }], text: "Original" }
    const beside = secondary ? [{ ...draft, id: "m0", draft: "primary" }] : []
    t.desk.resume({ ...conversation, seen: ["a-1"], saved: 7, saved_draft: secondary ? "primary" : "d1", messages: [...conversation.messages, ...beside, draft] }, draft)
    const writer = () => Object.values(t.desk.snapshot().composers)[0]
    const { key } = writer()
    const original = { to: ["ana@example.com"], bcc: [] }
    const extra = "pat@example.com"
    const edit = field === "to" ? { to: [...original.to, extra], bcc: [] } : { to: original.to, bcc: [extra] }
    const saved = async (n: number) => {
      t.say({ type: "mail.draft", id: t.last("mail.draft.save").id, draft: "d1", opened: "m" + n, ...(!secondary && { version: n + 6 }) })
      await flush()
    }
    t.desk.composer(key, { ...edit, touched: true })
    const first = { draft: "d1", shown: ["a-1"], opened: "m1", opened_people: original, [field]: edit[field as "to" | "bcc"] }
    if (when !== "send") {
      await vi.advanceTimersByTimeAsync(1_500)
      expect(t.last("mail.draft.save").compose).toMatchObject(first)
      if (when === "save") await saved(2)
      t.desk.composer(key, { ...original, text: "Final", touched: true })
      if (when === "queued") {
        await vi.advanceTimersByTimeAsync(1_500)
        await saved(2)
        expect(t.last("mail.draft.save").compose).toMatchObject({ opened: "m2", opened_people: edit, text: "Final" })
        await saved(3)
      }
    }
    await t.submitReply(key)
    if (when === "pending") {
      expect(t.count("mail.submit")).toBe(0)
      await saved(2)
      expect(t.count("mail.submit")).toBe(0)
      await t.submitReply(key)
    }
    const press = t.last("mail.submit").compose
    if (when === "send") expect(press).toMatchObject(first)
    else {
      expect(press).toMatchObject({ draft: "d1", shown: ["a-1"], text: "Final", to: original.to })
      expect(press.bcc).toBeUndefined()
      if (when === "queued") expect(press.opened_people).toBeUndefined()
      else expect(press).toMatchObject({ opened: "m2", opened_people: edit })
    }
  })

  for (const cc of [[], ["sam@example.com"]]) it(`changes a visible Cc separately from the one reviewed (${cc.length} original)`, async () => {
    const t = await reply()
    t.sync({ features: ["mail.v1", "mail.one_draft", "gmail.review.v1"] })
    t.desk.close(t.key)
    const conversation = thread("a")
    const draft = { ...conversation.messages[0], id: "m1", draft: "d1", to: [{ name: "", email: "ana@example.com" }], cc: cc.map((email) => ({ name: "", email })), text: "Original" }
    t.desk.resume({ ...conversation, saved: 7, messages: [...conversation.messages, draft] }, draft)
    const { key } = t.writer()!
    t.desk.composer(key, { cc: ["lee@example.com"], touched: true })
    await vi.advanceTimersByTimeAsync(1_500)
    const save = t.last("mail.draft.save")
    expect(save.compose).toMatchObject({ opened: "m1", opened_cc: cc, cc: ["lee@example.com"] })
    t.desk.composer(key, { cc: [], touched: true })
    await vi.advanceTimersByTimeAsync(1_500)
    t.say({ type: "mail.draft", id: save.id, draft: "d1", version: 8, opened: "m2" })
    await flush()
    const queued = t.last("mail.draft.save")
    expect(queued).toMatchObject({ base: 8, compose: { opened: "m2", opened_cc: ["lee@example.com"] } })
    expect(queued.compose.cc).toBeUndefined()
    t.say({ type: "mail.draft", id: queued.id, draft: "d1", version: 9, opened: "m3" })
    await flush()
    t.desk.composer(key, { cc: ["bo@example.com"], touched: true })
    await t.submitReply(key)
    expect(t.last("mail.submit").compose).toMatchObject({ opened: "m3", opened_cc: [], cc: ["bo@example.com"], base: 9 })
  })

  it("uses only the latest receipt to autosave another reply without changing what he opened for Send", async () => {
    const t = await reply()
    t.sync({ features: ["mail.v1", "mail.one_draft", "gmail.review.v1"] })
    t.desk.close(t.key)
    const conversation = thread("a")
    const other = { ...conversation.messages[0], id: "m1", draft: "d2", to: [{ name: "", email: "ana@example.com" }], text: "Another" }
    t.desk.resume({ ...conversation, saved: 7, saved_draft: "d1", messages: [...conversation.messages, { ...other, id: "m0", draft: "d1" }, other] }, other)
    const { key } = t.writer()!
    const edit = async (text: string) => {
      t.desk.composer(key, { text, touched: true })
      await vi.advanceTimersByTimeAsync(1_500)
    }
    await edit("First")
    const first = t.last("mail.draft.save")
    expect(first.base).toBeUndefined()
    expect(first.compose).toMatchObject({ draft: "d2", text: "First", opened: "m1" })
    await edit("Queued")
    expect(t.count("mail.draft.save")).toBe(1)
    t.say({ type: "mail.draft", id: first.id, draft: "d2", opened: "m2" })
    await flush()
    const next = t.last("mail.draft.save")
    expect(next.compose).toMatchObject({ draft: "d2", text: "Queued", opened: "m2" })
    expect(composeOf(t.writer()!).opened).toBe("m1")
    t.say({ type: "mail.draft", id: next.id, draft: "d2" })
    await flush()
    await edit("After a missing receipt")
    expect(t.count("mail.draft.save")).toBe(3)
    expect(t.last("mail.draft.save").compose.opened).toBeUndefined()
  })

  const undoDiscard = () => (vi.mocked(toast).mock.lastCall![1]!.action as unknown as { onClick: () => void }).onClick

  for (const upload of [false, true]) for (const action of ["send", "pending", "close", "closing", "saved", "replace", "missing"]) {
    it(`starts fresh only after confirmed discard: ${action}, upload: ${upload}`, async () => {
      const t = await reply()
      t.sync({ features: ["mail.v1", "mail.one_draft", "gmail.review.v1"] })
      const files = upload ? [{ id: "f", key: "up", name: "A.pdf", mime: "application/pdf", size: 10 }] : []
      const shown = ["a-1"]
      t.desk.composer(t.key, { shown, text: "Mine", files, touched: true })
      await vi.advanceTimersByTimeAsync(1_500)
      t.say({ type: "mail.draft", id: t.last("mail.draft.save").id, draft: "d1", version: 7, opened: "m1" })
      await flush()
      t.desk.discard(t.key)
      const discard = t.last("mail.draft.discard")
      expect(discard).toMatchObject({ draft: "d1", opened: "m1" })
      t.say({ type: "ok", id: discard.id })
      await flush()
      const undo = undoDiscard()
      if (action === "replace") {
        const next = t.desk.answer(thread("a"), "reply")!
        t.desk.composer(next, { text: "Another" })
        undo()
        expect(Object.keys(t.desk.snapshot().composers)).toEqual([next])
        expect(t.writer()!.text).toBe("Another")
        return
      }
      undo()
      undo()
      const restored = t.writer()!, { key } = restored
      expect(key).not.toBe(t.key)
      expect(Object.keys(t.desk.snapshot().composers)).toEqual([key])
      expect(restored).toMatchObject({ base: 0, text: "Mine", shown, files })
      expect([restored.draft, restored.opened, restored.reviewed, restored.discardRevision, restored.sourceRecipients, restored.sourceFiles].filter(Boolean)).toEqual([])
      if (action === "send") {
        await t.submitReply(key)
        const sent = t.last("mail.submit").compose
        expect(sent).toMatchObject({ key, base: 0, shown, text: "Mine" })
        expect(sent.files?.[0]?.key).toBe(upload ? "up" : undefined)
        expect(sent.draft ?? sent.opened ?? sent.opened_uploads).toBeUndefined()
        expect(t.count("mail.draft.save")).toBe(1)
        return
      }
      if (action === "close") t.desk.close(key)
      else await vi.advanceTimersByTimeAsync(1_500)
      const save = t.last("mail.draft.save")
      expect(save).toMatchObject({ base: 0, compose: { key, text: "Mine" } })
      expect(save.compose.draft ?? save.compose.opened).toBeUndefined()
      if (action === "closing") t.desk.close(key)
      if (action === "pending") await t.submitReply(key)
      expect(t.count("mail.submit")).toBe(0)
      t.say({ type: "mail.draft", id: save.id, draft: "d2", version: 9, opened: action === "missing" ? undefined : "m2" })
      await flush()
      if (action === "missing") {
        t.desk.close(key)
        t.desk.submit(key)
        await vi.advanceTimersByTimeAsync(8_000)
        expect(t.count("mail.submit")).toBe(0)
        expect(t.count("mail.draft.save")).toBe(2)
        expect(t.count("mail.draft.discard")).toBe(1)
        return
      }
      if (action !== "pending") {
        if (action === "saved") t.desk.close(key)
        expect(t.desk.snapshot().composers[key]).toBeUndefined()
        const a = thread("a")
        const draft = { ...a.messages[0], id: "m2", draft: "d2", to: [a.messages[0].from], text: "Mine", files }
        t.desk.resume({ ...a, seen: shown, saved: 9, saved_draft: "d2", messages: [...a.messages, draft] }, draft)
        if (upload) expect(t.writer()!.key).toBe(key)
        await t.submitReply(t.writer()!.key)
      } else {
        expect(t.count("mail.submit")).toBe(0)
        await t.submitReply(t.writer()!.key)
      }
      expect(t.count("mail.draft.save")).toBe(2)
      expect(t.count("mail.draft.discard")).toBe(1)
      expect(t.last("mail.submit").compose).toMatchObject({ draft: "d2", base: 9, ...(action !== "pending" && { opened: "m2" }), text: "Mine", shown })
      expect(t.last("mail.submit").compose.files?.[0]?.key).toBe(upload ? "up" : undefined)
    })
  }

  for (const action of ["clean", "pending", "saved", "close", "queued", "missing", "wrong", "expired"]) {
    it(`cancels only its own delayed Gmail-file discard: ${action}`, async () => {
      const t = await reply()
      t.sync({ features: ["mail.v1", "mail.one_draft", "gmail.review.v1"] })
      t.desk.close(t.key)
      const files = [{ id: "f", name: "A.pdf", mime: "application/pdf", size: 10 }]
      const a = thread("a"), seen = ["a-1"]
      const draft = { ...a.messages[0], id: "m1", draft: "d1", to: [a.messages[0].from], text: "Original", files }
      const resume = (id: string, text: string, saved: number) => {
        const message = { ...draft, id, text }
        t.desk.resume({ ...a, seen, saved, saved_draft: "d1", messages: [...a.messages, message] }, message)
      }
      resume("m1", "Original", 1)
      const { key } = t.writer()!
      const edit = async (text: string) => {
        t.desk.composer(key, { text, touched: true })
        await vi.advanceTimersByTimeAsync(1_500)
      }
      const clean = action === "clean" || action === "expired"
      if (!clean) await edit("Edited")
      if (action === "queued") await edit("Later")
      t.desk.discard(key)
      const undo = undoDiscard()
      if (action === "expired") {
        await vi.advanceTimersByTimeAsync(7_000)
        undo()
        expect(t.writer()).toBeUndefined()
        expect(t.last("mail.draft.discard")).toMatchObject({ draft: "d1", opened: "m1" })
        return
      }
      const ack = async (n: number) => {
        t.say({ type: "mail.draft", id: t.last("mail.draft.save").id, draft: action === "wrong" ? "d2" : "d1",
          version: n, opened: action === "missing" ? undefined : "m" + n })
        await flush()
      }
      if (action === "saved") await ack(2)
      undo()
      const next = t.writer()!.key
      if (action === "pending") await t.submitReply(next)
      if (action === "close" || action === "queued" || clean) t.desk.close(next)
      expect(t.count("mail.submit")).toBe(0)
      if (!clean && action !== "saved") await ack(2)
      if (action === "queued") {
        expect(t.last("mail.draft.save")).toMatchObject({ base: 2, compose: { key: next, draft: "d1", opened: "m2", text: "Later" } })
        await ack(3)
      }
      await vi.advanceTimersByTimeAsync(7_000)
      expect(t.count("mail.draft.discard")).toBe(0)
      const base = clean ? 1 : action === "queued" ? 3 : 2
      expect(t.count("mail.draft.save")).toBe(base - 1)
      if (action === "missing" || action === "wrong") {
        t.desk.submit(next)
        expect(t.count("mail.submit")).toBe(0)
        expect(t.writer()).toMatchObject({ other: { version: 0 }, text: "Edited" })
        return
      }
      const text = clean ? "Original" : action === "queued" ? "Later" : "Edited"
      if (action !== "pending") {
        if (action !== "saved") {
          expect(t.desk.snapshot().composers[next]).toBeUndefined()
          resume("m" + base, text, base)
        }
        await t.submitReply(t.writer()!.key)
      } else {
        expect(t.count("mail.submit")).toBe(0)
        await t.submitReply(t.writer()!.key)
      }
      expect(t.last("mail.submit").compose).toMatchObject({ draft: "d1", opened: "m" + base, base, opened_kept: files, text, shown: seen })
    })
  }

  for (const action of ["keep", "use", "pending", "saved"]) it(`takes the exact draft from the conflict into Send and Undo (${action})`, async () => {
    const t = await reply()
    t.sync({ features: ["mail.v1", "mail.one_draft", "gmail.review.v1"] })
    t.desk.composer(t.key, { shown: ["a-1"], text: "Mine", touched: true })
    await vi.advanceTimersByTimeAsync(1_500)
    t.say({ type: "mail.draft", id: t.last("mail.draft.save").id, changed: { version: 7, text: "Theirs" }, draft: "d1" })
    await flush()
    expect(t.writer()?.other).toEqual({ version: 7, text: "Theirs", draft: "d1" })
    t.desk.writing.settle(t.key, action !== "use")
    const choice = { base: 7, draft: "d1", text: action === "use" ? "Theirs" : "Mine" }
    expect(t.writer()).toMatchObject(choice)
    expect(t.count("mail.submit")).toBe(0)
    expect(t.count("mail.draft.save")).toBe(1)
    const saved = action === "pending" || action === "saved"
    if (saved) {
      await vi.advanceTimersByTimeAsync(1_500)
      expect(t.last("mail.draft.save")).toMatchObject({ base: 7, compose: { ...choice, shown: ["a-1"] } })
      if (action === "pending") await t.submitReply(t.key)
      expect(t.count("mail.submit")).toBe(0)
      t.say({ type: "mail.draft", id: t.last("mail.draft.save").id, draft: "d1", version: 8, opened: "m8" })
      await flush()
    }
    expect(t.count("mail.submit")).toBe(0)
    await t.submitReply(t.key)
    const press = t.last("mail.submit"), expected = { ...choice, base: saved ? 8 : 7, shown: ["a-1"] }
    expect(press.compose).toMatchObject(expected)
    t.say({ type: "mail.outbox", id: press.id, items: [{ key: t.key, account: "work", state: "held", at: NOW, subject: "Reply", to: press.compose.to, thread: "a", compose: press.compose }] })
    await flush()
    const back = t.desk.takeBack(t.key)
    t.say({ type: "mail.outbox", id: t.last("mail.unsend").id, items: [] })
    await back
    const next = t.writer()!
    expect(next.key).not.toBe(t.key)
    await t.submitReply(next.key)
    expect(t.last("mail.submit").compose).toMatchObject({ ...expected, key: next.key })
    expect(t.count("mail.submit")).toBe(2)
  })

  for (const result of ["saved", "refused"]) it(`cancels discard of a Gmail-file reply before its pending save finishes (${result})`, async () => {
    const t = await reply()
    t.sync({ features: ["mail.v1", "mail.one_draft"] })
    t.desk.close(t.key)
    const conversation = thread("a")
    const files = [{ id: "f", name: "Lease.pdf", mime: "application/pdf" }]
    const draft = { ...conversation.messages[0], id: "m1", draft: "d1", to: [{ name: "", email: "ana@example.com" }], text: "See attached", files }
    t.desk.resume({ ...conversation, saved: 1, saved_draft: "d1", messages: [...conversation.messages, draft] }, draft)
    const { key } = t.writer()!
    t.desk.composer(key, { text: "Edited", touched: true })
    await vi.advanceTimersByTimeAsync(1_500)
    const save = t.last("mail.draft.save")
    expect(save).toMatchObject({ base: 1, compose: { key, draft: "d1", opened: "m1", draft_files: true, text: "Edited" } })
    t.desk.discard(key)
    expect(t.writer()).toBeUndefined()
    const undo = vi.mocked(toast).mock.lastCall![1]!.action as unknown as { label: string; onClick: () => void }
    expect(undo.label).toBe("Undo")
    await vi.advanceTimersByTimeAsync(1_000)
    undo.onClick()
    expect(t.writer()?.key).not.toBe(key)
    t.say(result === "saved" ? { type: "mail.draft", id: save.id, draft: "d1", version: 2, opened: "m2" } : { type: "error", id: save.id, error: "Save refused" })
    await vi.advanceTimersByTimeAsync(8_000)
    expect(t.writer()).toMatchObject({ kind: "reply", text: "Edited", draft: "d1", kept: files })
    expect(t.count("mail.draft.discard")).toBe(0)
    expect(toast.error).not.toHaveBeenCalledWith("Couldn’t confirm discard", expect.anything())
  })

  for (const result of ["saved", "refused"]) it(`offers Undo only after confirming discard of a pending first reply save (${result})`, async () => {
    const t = await reply()
    t.desk.composer(t.key, { text: "My reply", touched: true })
    await vi.advanceTimersByTimeAsync(1_500)
    const save = t.last("mail.draft.save")
    t.desk.discard(t.key)
    expect(toast).not.toHaveBeenCalled()
    t.say(result === "saved" ? { type: "mail.draft", id: save.id, draft: "d1", version: 1, opened: "m1" } : { type: "error", id: save.id, error: "Save refused" })
    await flush()
    expect(toast).not.toHaveBeenCalled()
    if (result === "refused") {
      expect(t.count("mail.draft.discard")).toBe(0)
      expect(toast.error).toHaveBeenCalledWith("Couldn’t confirm discard", expect.anything())
      return
    }
    const discard = t.last("mail.draft.discard")
    expect(discard).toMatchObject({ draft: "d1", opened: "m1" })
    t.say({ type: "ok", id: discard.id })
    await flush()
    const undo = vi.mocked(toast).mock.lastCall![1]!.action as unknown as { label: string; onClick: () => void }
    expect(undo.label).toBe("Undo")
    undo.onClick()
    await vi.advanceTimersByTimeAsync(8_000)
    expect(t.writer()).toMatchObject({ kind: "reply", text: "My reply", draft: undefined })
    expect(t.count("mail.draft.discard")).toBe(1)
  })

  for (const pending of [false, true]) it(`discards only the reply revision acknowledged for this composer (pending: ${pending})`, async () => {
    const t = await reply()
    t.desk.composer(t.key, { text: "Mine" })
    void t.desk.saveDraft(composeOf(t.writer()!))
    if (pending) t.desk.discard(t.key)
    t.say({ type: "mail.draft", id: t.last("mail.draft.save").id, draft: "d1", version: 1, opened: "m1" })
    await flush()
    if (!pending) t.desk.discard(t.key)
    expect(t.last("mail.draft.discard")).toMatchObject({ draft: "d1", opened: "m1" })
  })

  for (const result of ["ok", "error", "missing"]) it(`uses the second autosave when a cleared reply closes (${result})`, async () => {
    const t = await reply()
    t.sync({ features: ["mail.v1", "mail.one_draft"] })
    for (const version of [1, 2]) {
      t.desk.composer(t.key, { text: "Revision " + version, touched: true })
      await vi.advanceTimersByTimeAsync(1_500)
      const save = t.last("mail.draft.save")
      expect(save).toMatchObject({ base: version - 1, compose: { key: t.key, text: "Revision " + version } })
      t.say({ type: "mail.draft", id: save.id, draft: "d1", version, opened: version === 2 && result === "missing" ? undefined : "m" + version })
      await flush()
    }
    t.desk.composer(t.key, { text: "", touched: true })
    const reads = t.count("mail.thread")
    t.desk.close(t.key)
    expect(t.writer()).toBeUndefined()
    expect(t.count("mail.draft.save")).toBe(2)
    expect(t.count("mail.draft.discard")).toBe(result === "missing" ? 0 : 1)
    if (result !== "missing") {
      const discard = t.last("mail.draft.discard")
      expect(discard).toMatchObject({ account: "work", draft: "d1", opened: "m2" })
      t.say(result === "ok" ? { type: "ok", id: discard.id } : { type: "error", id: discard.id, error: "Review it again" })
    }
    await flush()
    if (result === "ok") expect(toast.error).not.toHaveBeenCalled()
    else {
      expect(t.count("mail.thread")).toBe(reads + 1)
      expect(toast.error).toHaveBeenCalledWith("Couldn’t confirm discard", expect.objectContaining({ description: expect.stringContaining("Open the conversation") }))
    }
  })

  for (const copies of [true, false]) it(`retries against the confirmed save after Home reports two failures (copied: ${copies})`, async () => {
    const t = await reply()
    t.sync({ features: ["mail.v1", "mail.one_draft"] })
    const refresh = (version: number, unconfirmed?: true) => t.sync({ mail: [{
      app: "gmail", connection_key: "work", id: "gmail:box:a-1", conversation: "a", at: NOW, title: "Subject a", kind: "reply", mail_kind: "person", matters: true,
      saved_reply: { version, key: t.key, thread: "a", unconfirmed },
    }] })
    const text = copies ? "Hello" : "x".repeat(10_001)
    const extra = copies ? { cc: ["jo@example.com"], bcc: ["lee@example.com"] } : {}
    t.desk.composer(t.key, { text, ...extra, touched: true })
    await vi.advanceTimersByTimeAsync(1_500)
    const request = () => t.last("mail.draft.save")
    t.say({ type: "mail.draft", id: request().id, draft: "d1", version: 1 })
    await flush()
    t.desk.composer(t.key, { text: text + "!", touched: true })
    await vi.advanceTimersByTimeAsync(1_500)
    for (const [version, delay] of [[2, 5_000], [3, 30_000]]) {
      t.say({ type: "error", id: request().id, error: "Gmail refused this update" })
      await flush()
      expect(t.writer()).toMatchObject({ saved: "failed", base: 1 })
      refresh(version, true)
      expect(t.writer()).toMatchObject({ base: 1, touched: true })
      await vi.advanceTimersByTimeAsync(delay)
      expect(t.count("mail.draft.save")).toBe(version + 1)
      expect(request()).toMatchObject({ base: 1, compose: { key: t.key, draft: "d1", text: text + "!", ...extra } })
    }
    t.say({ type: "mail.draft", id: request().id, draft: "d1", version: 4 })
    await flush()
    expect(t.writer()).toMatchObject({ saved: "saved", base: 4 })
    refresh(5)
    expect(t.writer()!.base).toBe(5)
  })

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

  for (const after of ["new question", "changed item", "removed", "unchanged"]) it(`keeps the actual press through an omitted same-window reply, retry and Undo: ${after}`, async () => {
    vi.mocked(openMail).mockClear()
    const t = await reply()
    const read = (seen: string[]) => t.say({ type: "mail.thread", id: t.last("mail.thread").id, thread: { ...thread("a"), seen } })
    void t.desk.thread("work", "a", true)
    read(["a-1"])
    await flush()
    t.desk.composer(t.key, { text: "Mine", shown: undefined })
    await t.submitReply(t.key)
    const first = t.last("mail.submit").compose
    expect(first.shown).toEqual(["a-1"])
    const failed = out(t.key, "failed", { thread: "a", more: true })
    t.say({ type: "mail.outbox", id: t.last("mail.submit").id, items: [failed] })
    await flush()
    t.desk.go(undefined)
    const seen = after === "unchanged" ? ["a-1"] : ["a-1", "a-2"]
    read(seen)
    await flush()
    const retry = async () => {
      const again = t.desk.sendAgain(t.key)
      const id = t.last("mail.outbox.item").id
      if (after === "removed") t.desk.removed("gmail", "work")
      t.say({ type: "mail.outbox.item", id, item: { ...failed, at: after === "changed item" ? NOW + 1 : NOW, more: undefined, compose: first } })
      await again
    }
    await retry()
    expect(t.count("mail.submit")).toBe(1)
    if (after === "removed" || after === "changed item") return
    t.desk.go({ account: "work", id: "a" })
    const retried = t.writer()!.key
    await t.submitReply(retried)
    expect(t.count("mail.submit")).toBe(2)
    expect(t.last("mail.submit").compose.shown).toEqual(seen)
    t.say({ type: "mail.outbox", id: t.last("mail.submit").id, items: [out(retried, "held", { thread: "a", more: true })] })
    await flush()
    t.desk.go(undefined)
    const back = t.desk.takeBack(retried)
    t.say({ type: "mail.outbox", id: t.last("mail.unsend").id, items: [] })
    await back
    expect(t.writer()).toMatchObject({ text: "Mine", shown: seen })
    await t.submitReply(t.writer()!.key)
    expect(t.last("mail.submit").compose).toMatchObject({ text: "Mine", shown: seen })
    expect(t.count("mail.submit")).toBe(3)
  })

  it("says which messages he had on screen, and after a held reply reads the conversation again so the next press sends", async () => {
    const t = await reply()
    const read = (seen: string[]) => t.say({ type: "mail.thread", id: t.last("mail.thread").id, thread: { ...thread("a"), seen } })
    void t.desk.thread("work", "a", true)
    read(["a-1"])
    await flush()
    t.desk.composer(t.key, { text: "Mine" })
    await t.submitReply(t.key)
    expect(t.last("mail.submit").compose).toMatchObject({ text: "Mine", shown: ["a-1"] })
    t.say({ type: "mail.outbox", id: t.last("mail.submit").id, items: [out(t.key, "held", { thread: "a" })] })
    await flush()
    const reads = t.count("mail.thread")
    const failed = out(t.key, "failed", { thread: "a", error: "Priya wrote after you opened this", compose: t.last("mail.submit").compose })
    for (let i = 0; i < 2; i++) t.say({ type: "mail.outbox", items: [failed] })
    expect(t.count("mail.thread")).toBe(reads + 1)
    read(["a-1", "a-2"])
    await flush()
    expect(t.desk.snapshot().outbox).toMatchObject([{ state: "failed", compose: { text: "Mine" } }])
    t.desk.sendAgain(t.key)
    expect(t.count("mail.submit")).toBe(1)
    await t.submitReply(t.writer()!.key)
    expect(t.count("mail.submit")).toBe(2)
    expect(t.last("mail.submit").compose).toMatchObject({ text: "Mine", shown: ["a-1", "a-2"] })
  })

  it("opens the conversation of a held reply he sends again from elsewhere, when it has a message he hasn't seen", async () => {
    for (const written of ["there", "deleted", false] as const) {
      vi.mocked(openMail).mockClear()
      const t = await reply()
      t.desk.composer(t.key, { text: "Mine", shown: ["a-1"] })
      await t.submitReply(t.key)
      const { compose } = t.last("mail.submit")
      t.say({ type: "mail.outbox", id: t.last("mail.submit").id, items: [out(t.key, "failed", { thread: "a", compose })] })
      await flush()
      t.desk.go(undefined)
      const read = thread("a")
      t.say({ type: "mail.thread", id: t.last("mail.thread").id, thread: written ? { ...read, messages: written === "deleted" ? read.messages : [...read.messages, { ...read.messages[0], id: "a-2", text: "Wait" }], seen: ["a-1", "a-2"] } : { ...read, seen: ["a-1"] } })
      await flush()
      t.desk.sendAgain(t.key)
      t.desk.sendAgain(t.key)
      await flush()
      expect(t.count("mail.submit")).toBe(1)
      if (!written) {
        await t.submitReply(t.writer()!.key)
        expect(t.count("mail.submit")).toBe(2)
        continue
      }
      expect(openMail).toHaveBeenCalledWith({ account: "work", thread: "a" })
      t.desk.go({ account: "work", id: "a" })
      await t.submitReply(t.writer()!.key)
      expect(t.last("mail.submit").compose).toMatchObject({ text: "Mine", shown: ["a-1", "a-2"] })
      expect(t.count("mail.submit")).toBe(2)
    }
  })

  it("doesn't take a conversation that opened by itself for one he has read, sending again or for the first time", async () => {
    vi.mocked(openMail).mockClear()
    const t = await reply()
    t.desk.composer(t.key, { text: "Mine", shown: ["a-1"] })
    await t.submitReply(t.key)
    const { compose } = t.last("mail.submit")
    t.say({ type: "mail.outbox", id: t.last("mail.submit").id, items: [out(t.key, "failed", { thread: "a", compose })] })
    await flush()
    const read = thread("a")
    t.desk.go({ account: "work", id: "a" }, undefined, true)
    t.say({ type: "mail.thread", id: t.last("mail.thread").id, thread: { ...read, messages: [...read.messages, { ...read.messages[0], id: "a-2", text: "Wait" }], seen: ["a-1", "a-2"] } })
    await flush()
    t.desk.sendAgain(t.key)
    await flush()
    expect(t.count("mail.submit")).toBe(1)
    expect(openMail).toHaveBeenCalledWith({ account: "work", thread: "a" })
    const key = t.desk.answer(t.desk.threadOf({ account: "work", id: "a" }).thread!, "reply")!
    t.desk.composer(key, { text: "Another", shown: ["a-1"] })
    await t.submitReply(key)
    expect(t.last("mail.submit").compose).toMatchObject({ shown: ["a-1"] })
  })

  it("says nothing of what was on screen for a forward, a new message or an older brain", async () => {
    const t = await reply()
    t.desk.composer(t.key, { text: "Mine" })
    await t.submitReply(t.key)
    expect(t.last("mail.submit").compose).not.toHaveProperty("shown")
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

  for (const before of [true, false]) it(`keeps a first reply autosave with Undo after ${before ? "one" : "two"} blocked presses`, async () => {
    const t = await reply()
    t.desk.composer(t.key, { text: "Yes" })
    void t.desk.saveDraft(composeOf(t.writer()!))
    const saved = async () => {
      t.say({ type: "mail.draft", id: t.last("mail.draft.save").id, draft: "d1", version: 1, opened: "r1" })
      await flush()
      expect(t.count("mail.draft.discard")).toBe(0)
    }
    await t.submitReply(t.key)
    if (!before) await t.submitReply(t.key)
    expect(t.count("mail.submit")).toBe(0)
    await saved()
    expect(t.count("mail.submit")).toBe(0)
    await t.submitReply(t.key)
    expect(t.last("mail.submit").compose.draft).toBe("d1")
    t.say({ type: "mail.outbox", id: t.last("mail.submit").id, items: [out(t.key, "held", { thread: "a" })] })
    await flush()
    expect(t.count("mail.draft.discard")).toBe(0)
    const back = t.desk.takeBack(t.key)
    t.say({ type: "mail.outbox", id: t.last("mail.unsend").id, items: [] })
    await back
    expect(t.count("mail.submit")).toBe(1)
    expect(t.writer()).toMatchObject({ text: "Yes", kind: "reply" })
    expect(t.count("mail.draft.discard")).toBe(0)
  })

  it.each(["after", "before", "removed", "no undo"])("keeps the active save with a changed approval: %s", async (when) => {
    const words = new Words()
    const first = setup(["work"], words)
    const draft = { ...thread("a").messages[0], draft: "d1", to: [{ name: "", email: "ana@example.com" }], text: "Noon?", labels: ["DRAFT"] }
    first.desk.resume({ ...thread("a"), subject: "Lunch", messages: [draft] }, draft)
    const key = Object.keys(first.desk.snapshot().composers)[0]
    first.desk.submit(key)
    first.desk.dispose()
    const t = setup(["work"], words)
    void t.desk.loadOutbox()
    t.say({ type: "mail.outbox", id: t.last("mail.outbox").id, items: [], spent: [] })
    await flush()
    expect(t.desk.snapshot().composers[key]).toMatchObject({ pressed: "same", draft: "d1", opened: "a-1" })
    t.desk.composer(key, { text: "One?", touched: true })
    await vi.advanceTimersByTimeAsync(1_500)
    const saved = t.last("mail.draft.save")
    expect(saved.compose).toMatchObject({ key, draft: "d1", opened: "a-1" })
    t.desk.composer(key, { text: "Two?", touched: true })
    t.desk.submit(key)
    const next = t.desk.snapshot().outbox[0].key
    expect(next).not.toBe(key)
    if (when !== "no undo") {
      await t.desk.takeBack(next)
      expect(t.desk.snapshot().composers[next]).toMatchObject({ text: "Two?", draft: "d1" })
      if (when === "before") t.desk.submit(next)
      if (when === "removed") t.desk.removed("gmail", "work")
    }
    expect(t.count("mail.send")).toBe(0)
    t.say({ type: "mail.draft", id: saved.id, draft: "d1", opened: "a-2" })
    await flush()
    if (when === "after") {
      expect(t.desk.snapshot().composers[next]).toMatchObject({ opened: "a-2", text: "Two?" })
      t.desk.submit(next)
    }
    expect(t.count("mail.draft.discard") + t.count("mail.unsend")).toBe(0)
    expect(t.count("mail.send")).toBe(when === "removed" ? 0 : 1)
    if (when !== "removed") expect(t.last("mail.send").compose).toMatchObject({ key: next, text: "Two?", draft: "d1", opened: "a-2", account: "work" })
  })

  it.each(["send", "edited", "first", "retry", "undo", "stop", "refused", "unverified"])("submitting during a standalone autosave: %s", async (mode) => {
    const t = setup(["work"])
    const file = { key: "upload", name: "terms.pdf", size: 10, mime: "application/pdf" }
    const draft = { ...thread("a").messages[0], draft: "d1", to: [{ name: "", email: "ana@example.com" }], text: "Noon?", labels: ["DRAFT"] }
    if (mode === "first") t.desk.composer("k1", { key: "k1", account: "work", kind: "new", subject: "Lunch", text: "Noon?", to: ["ana@example.com"], cc: [], bcc: [] })
    else t.desk.resume({ ...thread("a"), subject: "Lunch", messages: [draft] }, draft)
    const { key } = Object.values(t.desk.snapshot().composers)[0]
    t.desk.composer(key, { text: "One?", touched: true })
    await vi.advanceTimersByTimeAsync(1_500)
    const saved = t.last("mail.draft.save")
    expect(saved.compose.opened).toBe(mode === "first" ? undefined : "a-1")
    if (mode === "edited") t.desk.composer(key, { text: "Two?", cc: ["cc@example.com"], files: [{ ...file, id: "one" }], touched: true })
    const reviewed = composeOf(t.desk.snapshot().composers[key])
    t.desk.submit(key)
    t.desk.submit(key)
    expect(t.count("mail.send")).toBe(0)
    if (mode === "undo") await t.desk.takeBack(key)
    if (mode === "stop") t.desk.removed("gmail", "work")
    if (mode === "refused") t.say({ type: "error", id: saved.id, error: "Open it again" })
    else t.say({ type: "mail.draft", id: saved.id, draft: "d1", ...(mode !== "unverified" && { opened: "a-2" }) })
    await flush()
    expect(t.count("mail.draft.discard")).toBe(0)
    if (["stop", "undo", "refused", "unverified"].includes(mode)) {
      expect(t.count("mail.send")).toBe(0)
      if (mode === "undo") {
        expect(t.count("mail.unsend")).toBe(0)
        const [back] = Object.values(t.desk.snapshot().composers)
        expect(back).toMatchObject({ text: "One?", draft: "d1", opened: "a-2" })
        t.desk.submit(back.key)
        expect(t.last("mail.send").compose.opened).toBe("a-2")
      }
      return
    }
    const sent = t.last("mail.send")
    expect(t.count("mail.send")).toBe(1)
    expect(sent.compose).toEqual({ ...reviewed, draft: "d1", opened: "a-2" })
    if (mode === "retry") {
      t.say({ type: "mail.outbox", id: sent.id, items: [out(key, "failed", { compose: sent.compose })] })
      await flush()
      t.desk.sendAgain(key)
      expect(t.count("mail.send")).toBe(2)
      expect(t.last("mail.send").compose).toEqual(sent.compose)
    }
  })

  it.each([false, true])("reopens a standalone draft and resends immediately after Undo (autosave: %s)", async (edit) => {
    const t = setup(["work"])
    await vi.advanceTimersByTimeAsync(500)
    t.say({ type: "mail.accounts", id: t.last("mail.accounts").id, accounts: [{ key: "work", address: "me@example.com", labels: [] }] })
    t.page(t.last("mail.list").id, "work", [], 0)
    await flush()
    const key = t.desk.write({ to: "ana@example.com", subject: "Lunch", text: "Noon?" })!
    t.desk.composer(key, { touched: true })
    await vi.advanceTimersByTimeAsync(1_500)
    expect(t.last("mail.draft.save").compose).toMatchObject({ key, subject: "Lunch", text: "Noon?" })
    t.say({ type: "mail.draft", id: t.last("mail.draft.save").id, draft: "d1", opened: "a-1" })
    await flush()
    t.desk.close(key)
    expect(t.desk.snapshot().composers).toEqual({})
    const draft = { ...thread("a").messages[0], draft: "d1", to: [{ name: "", email: "ana@example.com" }], text: "Noon?", labels: ["DRAFT"] }
    const whole = { ...thread("a"), subject: "Lunch", messages: [draft], labels: ["DRAFT"] }
    t.desk.resume(whole, draft)
    const reopened = Object.values(t.desk.snapshot().composers)[0]
    expect(reopened.key).not.toBe(key)
    expect(reopened).toMatchObject({ kind: "new", thread: "a", draft: "d1", opened: "a-1" })
    if (edit) {
      t.desk.composer(reopened.key, { text: "One?", touched: true })
      await vi.advanceTimersByTimeAsync(1_500)
      const saved = t.last("mail.draft.save")
      expect(saved.compose).toMatchObject({ key: reopened.key, draft: "d1", subject: "Lunch", text: "One?" })
      expect(saved.compose.thread).toBeUndefined()
      expect(saved.compose.opened).toBe("a-1")
      t.say({ type: "mail.draft", id: saved.id, draft: "d1", opened: "a-2" })
      await flush()
    }
    t.desk.submit(reopened.key)
    const sent = t.last("mail.send")
    expect(sent.compose).toEqual({ key: reopened.key, draft: "d1", opened: edit ? "a-2" : "a-1", account: "work", to: ["ana@example.com"], subject: "Lunch", text: edit ? "One?" : "Noon?" })
    t.say({ type: "mail.outbox", id: sent.id, items: [out(reopened.key, "held", { compose: sent.compose })] })
    await flush()
    const back = t.desk.takeBack(reopened.key)
    t.say({ type: "mail.outbox", id: t.last("mail.unsend").id, items: [] })
    await back
    const restored = Object.values(t.desk.snapshot().composers)[0]
    expect(restored.key).not.toBe(reopened.key)
    t.desk.submit(restored.key)
    expect(t.last("mail.send").compose).toEqual({ ...sent.compose, key: restored.key })
    expect(t.count("mail.send")).toBe(2)
    expect(t.count("mail.draft.save")).toBe(edit ? 2 : 1)
  })

  it("sends once, and Undo opens it again as a new message", async () => {
    const t = await reply()
    t.desk.composer(t.key, { text: "Yes" })
    const approval = await t.review(t.key)
    t.desk.submit(t.key, approval)
    t.desk.submit(t.key, approval)
    expect(t.count("mail.submit")).toBe(1)
    expect(t.writer()).toBeUndefined()
    t.say({ type: "mail.outbox", id: t.last("mail.submit").id, items: [out(t.key, "held", { thread: "a" })] })
    await flush()
    const back = t.desk.takeBack(t.key)
    t.say({ type: "mail.outbox", id: t.last("mail.unsend").id, items: [] })
    await back
    expect(t.writer()).toMatchObject({ text: "Yes", kind: "reply" })
    expect(t.writer()!.key).not.toBe(t.key)
    await t.submitReply(t.writer()!.key)
    expect(t.count("mail.submit")).toBe(2)
  })

  it.each([false, true])("does not restore the cached provider draft or file list into a new text draft (compact: %s)", async (compact) => {
    const t = await reply()
    const original = { id: "f", name: "Lease.pdf", mime: "application/pdf", size: 10 }
    t.desk.composer(t.key, { draft: "original", kept: [original], text: "My answer", base: 10 })
    await t.submitReply(t.key)
    const request = t.last("mail.submit")
    expect(request.compose.draft_files).toBe(true)
    const item = out(t.key, "unsure", { thread: "a", compose: request.compose })
    t.say({ type: "mail.outbox", id: request.id, items: [compact ? { ...item, more: true, compose: undefined } : item] })
    await flush()
    t.desk.reopen(t.key)
    if (compact) {
      t.say({ type: "mail.outbox.item", id: t.last("mail.outbox.item").id, item })
      await flush()
    }
    await vi.advanceTimersByTimeAsync(2_000)
    expect(t.count("mail.draft.save") + t.count("mail.outbox.clear")).toBe(0)
    t.desk.reopen(t.key, t.desk.snapshot().outbox[0].compose)
    await vi.advanceTimersByTimeAsync(1_500)
    const next = t.last("mail.draft.save")
    expect(next.compose.key).not.toBe(t.key)
    expect(next.compose.text).toBe("My answer")
    expect(next.compose.draft ?? next.compose.opened ?? next.compose.draft_files ?? next.base ?? next.replaces).toBeUndefined()
    expect(t.writer()!.kept).toBeUndefined()
    expect(t.count("mail.draft.discard")).toBe(0)
    expect(t.count("mail.submit")).toBe(1)
  })

  it("opens a message that didn't go as a new one, since the brain never sends one again that he has dealt with", async () => {
    for (const state of ["failed", "unsure"] as const) {
      const t = await reply()
      t.desk.composer(t.key, { text: "Yes" })
      await t.submitReply(t.key)
      const words = t.last("mail.submit").compose
      t.say({ type: "mail.outbox", id: t.last("mail.submit").id, items: [out(t.key, "held", { compose: words })] })
      await flush()
      t.say({ type: "mail.outbox", items: [out(t.key, state, { compose: words })] })
      await flush()
      expect(t.count("mail.submit")).toBe(1)
      t.desk.reopen(t.key)
      expect(t.desk.snapshot().outbox).toEqual([])
      expect(t.writer()?.text).toBe("Yes")
      expect(t.last("mail.outbox.clear").key).toBe(t.key)
      expect(t.writer()!.key).not.toBe(t.key)
      await t.submitReply(t.writer()!.key)
      expect(t.count("mail.submit")).toBe(2)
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

  it("cancels an armed autosave on the inventory stop alone, before any mailbox refresh", async () => {
    const t = setup()
    await vi.advanceTimersByTimeAsync(500)
    const accounts = ["work", "home"].map((key) => ({ key, labels: [] }))
    t.say({ type: "mail.accounts", id: t.last("mail.accounts").id, accounts })
    await flush()
    const key = t.desk.write({ account: "work", to: "bo@example.com" })!
    t.desk.composer(key, { text: "Hello", draft: "d1", opened: "m1", touched: true })
    await vi.advanceTimersByTimeAsync(100)
    const stopped = gmail("work", "home")
    stopped.accounts![0].status = "needs_auth"
    stopped.accounts![0].stopped_at = Date.now()
    t.sync({ apps: [stopped] })
    await vi.advanceTimersByTimeAsync(1_600)
    expect(t.count("mail.draft.save")).toBe(0)
    expect(t.desk.snapshot().composers[key]).toMatchObject({ account: "work", draft: "d1", text: "Hello", touched: true })
    t.sync({ apps: [gmail("work", "home")] })
    await vi.advanceTimersByTimeAsync(1_600)
    expect(t.count("mail.draft.save")).toBe(0)
    t.say({ type: "mail.accounts", id: t.last("mail.accounts").id, accounts })
    await vi.advanceTimersByTimeAsync(1_600)
    expect(t.count("mail.draft.save")).toBe(1)
    expect(t.last("mail.draft.save").compose).toMatchObject({ account: "work", draft: "d1", opened: "m1", text: "Hello" })
  })

  it.each(["removed", "replaced", "recovered"] as const)("keeps a paused draft with its original mailbox until %s", async (end) => {
    const t = setup()
    const accounts = ["work", "home"].map((key) => ({ key, labels: [] }))
    const first = t.desk.accounts()
    t.say({ type: "mail.accounts", id: t.last("mail.accounts").id, accounts })
    await first
    const key = t.desk.write({ account: "work", to: "bo@example.com", text: "Original" })!
    t.desk.composer(key, { draft: "original", opened: "m1", touched: true })
    const paused = gmail("work", "home")
    paused.accounts![0].status = "needs_auth"
    t.sync({ apps: [paused] })
    const writes = () => t.sent.filter((m) => ["mail.draft.save", "mail.draft.discard", "mail.send"].includes(m.type))
    expect(t.desk.write({ account: "work" })).toBeUndefined()
    t.desk.from(key, "home")
    t.desk.submit(key)
    t.desk.discard(key)
    t.desk.close(key)
    await vi.advanceTimersByTimeAsync(1_600)
    expect(t.desk.snapshot().composers[key]).toMatchObject({ account: "work", draft: "original", text: "Original", touched: true })
    expect(writes()).toEqual([])

    if (end !== "recovered") {
      const next = end === "removed" ? gmail("home") : gmail("replacement", "home")
      if (end === "replaced") next.accounts![0].account = "work@example.com"
      t.sync({ apps: [next] })
      if (end === "replaced") t.say({ type: "mail.accounts", id: t.last("mail.accounts").id, accounts: [{ key: "replacement", labels: [] }, accounts[1]] })
      await vi.advanceTimersByTimeAsync(8_000)
      t.desk.again()
      expect(t.desk.snapshot().composers).toEqual({})
      expect(writes()).toEqual([])
      return
    }

    t.sync({ apps: [gmail("work", "home")] })
    await vi.advanceTimersByTimeAsync(1_600)
    t.say({ type: "mail.accounts", id: t.last("mail.accounts").id, accounts: [{ ...accounts[0], error: "Busy" }, accounts[1]] })
    await vi.advanceTimersByTimeAsync(1_600)
    expect(writes()).toEqual([])
    t.desk.retry("work")
    t.say({ type: "mail.accounts", id: t.last("mail.accounts").id, accounts })
    await vi.advanceTimersByTimeAsync(1_600)
    expect(writes()).toMatchObject([{ type: "mail.draft.save", compose: { account: "work", draft: "original", opened: "m1", text: "Original" } }])
  })

  it("loses the reply with its mailbox, and moves a new message to one that's left", async () => {
    const t = await reply(["work", "home"])
    void t.desk.accounts().catch(() => {})
    t.say({ type: "mail.accounts", id: t.last("mail.accounts").id, accounts: [{ key: "work", address: "k@work.example", labels: [] }, { key: "home", address: "k@home.example", labels: [] }] })
    await flush()
    t.desk.composer(t.key, { text: "Yes" })
    const fresh = t.desk.write({ to: "bo@example.com", account: "work" })!
    t.desk.from(fresh, "home")
    expect(t.desk.snapshot().composers[fresh].account).toBe("home")
    t.sync({ apps: [gmail("home")] })
    expect(t.writer()).toBeUndefined()
    expect(t.desk.snapshot().composers[fresh]).toMatchObject({ account: "home", to: ["bo@example.com"] })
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

  for (const more of [true, false]) it(`keeps the last file removal through Send and Undo (shortened: ${more})`, async () => {
    const t = await reply()
    t.sync({ features: ["mail.v1", "mail.one_draft", "gmail.review.v1"] })
    const key = t.key
    const attach = async (key: string, name: string) => {
      t.desk.attach(key, [file(name)])
      await flush()
      t.say({ type: "mail.attached", id: t.attaches().at(-1)!.id, key: name })
      await flush()
    }
    t.desk.composer(key, { text: "Answer", touched: true })
    await attach(key, "A.pdf")
    await vi.advanceTimersByTimeAsync(1_500)
    t.say({ type: "mail.draft", id: t.last("mail.draft.save").id, draft: "d1", opened: "m2", version: 8 })
    await flush()
    t.desk.unattach(key, t.writer().files![0].id)
    await t.submitReply(key)
    expect(t.count("mail.submit")).toBe(0)
    t.desk.writing.review(key, { ...thread("a"), seen: ["a-1"] })
    await t.submitReply(key)
    const press = t.last("mail.submit")
    expect(press.compose.shown).toEqual(["a-1"])
    const plain = { draft: "d1", base: 8, opened: "m2", opened_files: 1, files: [] }
    expect(press.compose).toMatchObject(plain)
    expect(press.compose.draft_files).toBeUndefined()
    expect(t.count("mail.draft.save")).toBe(1)
    t.say({ type: "mail.outbox", id: press.id, items: [{ key, account: "work", state: "held", at: NOW, subject: "Reply", to: press.compose.to, thread: "a", ...(more ? { more } : { compose: press.compose }) }] })
    await flush()
    const back = t.desk.takeBack(key)
    t.say({ type: "mail.outbox", id: t.last("mail.unsend").id, items: [] })
    await back
    const next = Object.values(t.desk.snapshot().composers)[0].key
    expect(next).not.toBe(key)
    await t.submitReply(next)
    expect(t.last("mail.submit").compose).toMatchObject({ key: next, ...plain })
    expect(t.last("mail.submit").compose.draft_files).toBeUndefined()
    expect(t.count("mail.submit")).toBe(2)
  })

  it("sends the fully visible Gmail list even before a recipient changes", async () => {
    const t = await reply()
    t.sync({ features: ["mail.v1", "mail.one_draft", "gmail.review.v1"] })
    t.desk.close(t.key)
    const conversation = thread("a")
    const draft = { ...conversation.messages[0], id: "m1", draft: "d1", to: [{ name: "", email: "ana@example.com" }], text: "Original" }
    t.desk.resume({ ...conversation, seen: ["a-1"], saved: 7, saved_draft: "d1", messages: [...conversation.messages, draft] }, draft)
    const { key } = Object.values(t.desk.snapshot().composers)[0]
    const original = { to: ["ana@example.com"], bcc: [] }
    await t.submitReply(key)
    expect(t.last("mail.submit").compose).toMatchObject({ draft: "d1", base: 7, opened: "m1", shown: ["a-1"], opened_people: original, opened_cc: [] })
  })

  for (const undo of [false, true]) for (const field of ["to", "bcc"]) for (const pause of [false, true]) it(`changes ${field} after a fresh-window recovery (Undo: ${undo}, pause: ${pause})`, async () => {
    const t = await reply()
    t.sync({ features: ["mail.v1", "mail.one_draft", "gmail.review.v1"] })
    t.desk.close(t.key)
    const key = "expired1"
    const compose = { key, account: "work", thread: "a", to: ["ana@example.com"], subject: "Re: Hello", text: "Answer", shown: ["a-1"],
      draft: "d1", opened: "m1", base: 7, opened_people: "1".repeat(64), opened_cc: "2".repeat(64) }
    const failed: MailOut = { key, account: "work", thread: "a", to: compose.to, subject: compose.subject, at: NOW, state: "held", error: "It wasn't sent in time", compose }
    void t.desk.loadOutbox()
    t.say({ type: "mail.outbox", id: t.last("mail.outbox").id, items: [failed] })
    await flush()
    const back = t.desk.takeBack(key)
    t.say({ type: "mail.outbox", id: t.last("mail.unsend").id, items: [] })
    await back
    if (undo) {
      const again = Object.values(t.desk.snapshot().composers)[0].key
      await t.submitReply(again)
      const press = t.last("mail.submit")
      expect(press.compose).toMatchObject({ ...compose, key: again })
      t.say({ type: "mail.outbox", id: press.id, items: [{ ...failed, key: again, compose: press.compose }] })
      await flush()
      const take = t.desk.takeBack(again)
      t.say({ type: "mail.outbox", id: t.last("mail.unsend").id, items: [] })
      await take
    }
    const writer = Object.values(t.desk.snapshot().composers)[0]
    expect(writer.key).not.toBe(key)
    const extra = "pat@example.com"
    const edit = field === "to" ? { to: [...compose.to, extra] } : { bcc: [extra] }
    t.desk.composer(writer.key, { ...edit, touched: true })
    if (pause) await vi.advanceTimersByTimeAsync(1_500)
    else await t.submitReply(writer.key)
    const next = pause ? t.last("mail.draft.save").compose : t.last("mail.submit").compose
    expect(next).toMatchObject({ ...compose, ...edit, key: writer.key })
  })

  it("keeps the original question on Send again after a kept draft was updated", async () => {
    const t = await reply()
    t.desk.close(t.key)
    const key = "refused1"
    const compose = { key, account: "work", thread: "a", to: ["ana@example.com"], subject: "Re: Hello", text: "Answer", shown: ["a-1"],
      draft: "d1", opened: "m2", base: 8, updated_from: { opened: "m1", base: 7, tracked: true }, draft_files: true as const }
    const failed: MailOut = { key, account: "work", thread: "a", to: compose.to, subject: compose.subject, at: NOW, state: "failed", compose }
    void t.desk.loadOutbox()
    t.say({ type: "mail.outbox", id: t.last("mail.outbox").id, items: [failed] })
    await flush()
    void t.desk.thread("work", "a", true)
    t.say({ type: "mail.thread", id: t.last("mail.thread").id, thread: { ...thread("a"), seen: ["a-1", "a-2"] } })
    await flush()
    await t.desk.sendAgain(key)
    expect(t.count("mail.submit")).toBe(0)
    expect(t.desk.snapshot().outbox[0].compose).toMatchObject(compose)
  })

  for (const secondary of [false, true]) for (const undo of [false, true]) for (const pause of [false, true]) it(`edits a copy after restoring an upload (pause: ${pause}, secondary: ${secondary}, Undo: ${undo})`, async () => {
    const count = 1
    const t = await reply()
    t.sync({ features: ["mail.v1", "mail.one_draft", "gmail.review.v1"] })
    t.desk.close(t.key)
    const key = "expired"
    const compose = { key, account: "work", thread: "a", to: ["ana@example.com"], subject: "Re: Hello", text: "Answer", shown: ["a-1"],
      draft: "d1", opened: "m2", ...(!secondary && { base: 8 }), opened_files: count, files: [{ key: "a", name: "a.pdf", mime: "application/pdf", size: 10 }] }
    const failed: MailOut = { key, account: "work", thread: "a", to: compose.to, subject: compose.subject, at: NOW, state: "held", error: "It wasn't sent in time", compose }
    void t.desk.loadOutbox()
    t.say({ type: "mail.outbox", id: t.last("mail.outbox").id, items: [failed] })
    await flush()
    const back = t.desk.takeBack(key)
    t.say({ type: "mail.outbox", id: t.last("mail.unsend").id, items: [] })
    await back
    if (undo) {
      const again = Object.values(t.desk.snapshot().composers)[0].key
      await t.submitReply(again)
      const press = t.last("mail.submit")
      expect(press.compose).toMatchObject({ ...compose, key: again })
      t.say({ type: "mail.outbox", id: press.id, items: [{ ...failed, key: again, compose: press.compose }] })
      await flush()
      const take = t.desk.takeBack(again)
      t.say({ type: "mail.outbox", id: t.last("mail.unsend").id, items: [] })
      await take
    }
    const writer = Object.values(t.desk.snapshot().composers)[0]
    expect(writer.key).not.toBe(key)
    expect(writer.sourceFiles).toEqual({ id: "m2", count })
    expect(writer.discardRevision).toBeUndefined()
    t.desk.unattach(writer.key, writer.files![0].id)
    const cc = ["lee@example.com"]
    t.desk.composer(writer.key, { cc, text: "Edited", touched: true })
    if (pause) {
      await vi.advanceTimersByTimeAsync(1_500)
      const save = t.last("mail.draft.save")
      expect(save.compose).toMatchObject({ ...compose, key: writer.key, cc, text: "Edited", files: [] })
      expect(save.base).toBe(secondary ? undefined : 8)
      t.say({ type: "mail.draft", id: save.id, draft: "d2", opened: "m3", ...(!secondary && { version: 9 }) })
      await flush()
      expect(t.count("mail.draft.discard")).toBe(0)
    }
    await t.submitReply(writer.key)
    const next = t.last("mail.submit").compose
    expect(next).toMatchObject({ key: writer.key, cc, text: "Edited", draft: pause ? "d2" : "d1", shown: ["a-1"] })
    expect(next.opened_files).toBe(pause ? undefined : 1)
    expect(next.files).toEqual(pause ? undefined : [])
    expect(next.opened).toBe(pause ? secondary ? "m3" : undefined : "m2")
    expect(next.base).toBe(secondary ? undefined : pause ? 9 : 8)
  })

  for (const secondary of [false, true]) for (const undo of [false, true]) for (const count of [1, 2]) it(`removes the last saved upload after restoring in a new window (original files: ${count}, secondary: ${secondary}, Undo: ${undo})`, async () => {
    const t = await reply()
    t.sync({ features: ["mail.v1", "mail.one_draft", "gmail.review.v1"] })
    t.desk.close(t.key)
    const key = "expired"
    const compose = { key, account: "work", thread: "a", to: ["ana@example.com"], subject: "Re: Hello", text: "Answer", shown: ["a-1"],
      draft: "d1", opened: "m2", ...(!secondary && { base: 8 }), opened_files: count, files: [{ key: "a", name: "a.pdf", mime: "application/pdf", size: 10 }] }
    const failed: MailOut = { key, account: "work", thread: "a", to: compose.to, subject: compose.subject, at: NOW, state: "held", error: "It wasn't sent in time", compose }
    void t.desk.loadOutbox()
    t.say({ type: "mail.outbox", id: t.last("mail.outbox").id, items: [failed] })
    await flush()
    const back = t.desk.takeBack(key)
    t.say({ type: "mail.outbox", id: t.last("mail.unsend").id, items: [] })
    await back
    if (undo) {
      const again = Object.values(t.desk.snapshot().composers)[0].key
      await t.submitReply(again)
      const press = t.last("mail.submit")
      expect(press.compose).toMatchObject({ ...compose, key: again })
      t.say({ type: "mail.outbox", id: press.id, items: [{ ...failed, key: again, compose: press.compose }] })
      await flush()
      const take = t.desk.takeBack(again)
      t.say({ type: "mail.outbox", id: t.last("mail.unsend").id, items: [] })
      await take
    }
    const writer = Object.values(t.desk.snapshot().composers)[0]
    expect(writer.key).not.toBe(key)
    expect(writer.sourceFiles).toEqual({ id: "m2", count })
    expect(writer.discardRevision).toBeUndefined()
    t.desk.unattach(writer.key, writer.files![0].id)
    await t.submitReply(writer.key)
    const next = t.last("mail.submit").compose
    expect(next).toMatchObject({ ...compose, key: writer.key, files: [] })
    expect(next.base).toBe(secondary ? undefined : 8)
    expect(next.draft_files).toBeUndefined()
    expect(t.count("mail.draft.save")).toBe(0)
  })

  for (const more of [true, false]) it(`keeps an acknowledged draft through Undo before a file and Cc edit (shortened: ${more})`, async () => {
    const t = await reply()
    t.sync({ features: ["mail.v1", "mail.one_draft", "gmail.review.v1"] })
    const key = t.key
    const attach = async (key: string, name: string) => {
      t.desk.attach(key, [file(name)])
      await flush()
      t.say({ type: "mail.attached", id: t.attaches().at(-1)!.id, key: name })
      await flush()
    }
    t.desk.composer(key, { text: "Answer", touched: true })
    await attach(key, "A.pdf")
    await vi.advanceTimersByTimeAsync(1_500)
    t.say({ type: "mail.draft", id: t.last("mail.draft.save").id, draft: "d1", opened: "m2", version: 8 })
    await flush()
    await t.submitReply(key)
    const press = t.last("mail.submit")
    expect(press.compose).toMatchObject({ draft: "d1", base: 8, files: [{ key: "A.pdf" }] })
    expect(press.compose.opened).toBeUndefined()
    t.say({ type: "mail.outbox", id: press.id, items: [{ key, account: "work", state: "held", at: NOW, subject: "Reply", to: press.compose.to, thread: "a", ...(more ? { more } : { compose: press.compose }) }] })
    await flush()
    const back = t.desk.takeBack(key)
    t.say({ type: "mail.outbox", id: t.last("mail.unsend").id, items: [] })
    await back
    const next = Object.values(t.desk.snapshot().composers)[0].key
    expect(next).not.toBe(key)
    await attach(next, "B.pdf")
    t.desk.composer(next, { cc: ["bo@example.com"], touched: true })
    await t.submitReply(next)
    expect(t.count("mail.submit")).toBe(1)
    t.desk.writing.review(next, { ...thread("a"), seen: ["a-1"] })
    await t.submitReply(next)
    expect(t.last("mail.submit").compose.shown).toEqual(["a-1"])
    expect(t.last("mail.submit").compose).toMatchObject({ key: next, draft: "d1", base: 8, opened: "m2", opened_files: 1, opened_cc: [], cc: ["bo@example.com"], files: [{ key: "A.pdf" }, { key: "B.pdf" }] })
    expect(t.count("mail.submit")).toBe(2)
  })

  for (const pause of [false, true]) for (const slow of [false, true]) it(`keeps A's receipt while B replaces it during CREATE (slow: ${slow}, pause: ${pause})`, async () => {
    const t = await reply()
    t.sync({ features: ["mail.v1", "mail.one_draft", "gmail.review.v1"] })
    t.desk.composer(t.key, { text: "Answer", shown: ["a-1"], touched: true })
    const attach = async (name: string) => {
      t.desk.attach(t.key, [file(name)])
      await flush()
      return async () => {
        t.say({ type: "mail.attached", id: t.attaches().at(-1)!.id, key: name })
        await flush()
      }
    }
    await (await attach("A.pdf"))()
    await vi.advanceTimersByTimeAsync(1_500)
    const create = t.last("mail.draft.save")
    const finish = await attach("B.pdf")
    t.desk.unattach(t.key, t.writer().files![0].id)
    if (!slow) await finish()
    await vi.advanceTimersByTimeAsync(1_500)
    t.say({ type: "mail.draft", id: create.id, draft: "d1", opened: "m1", version: 1 })
    await flush()
    const edit = { draft: "d1", shown: ["a-1"], opened: "m1", opened_files: 1, opened_uploads: create.compose.files, files: [{ key: "B.pdf", name: "B.pdf", mime: "application/pdf", size: 10 }] }
    if (slow) {
      expect(t.count("mail.draft.save")).toBe(1)
      await finish()
    }
    if (pause || !slow) {
      await vi.advanceTimersByTimeAsync(1_500)
      expect(t.last("mail.draft.save").compose).toMatchObject(edit)
      t.say({ type: "error", id: t.last("mail.draft.save").id, error: "Busy" })
      await flush()
    }
    await t.submitReply(t.key)
    expect(t.last("mail.submit").compose).toMatchObject(edit)
    expect(t.count("mail.draft.discard")).toBe(0)
  })

  for (const undo of [false, true]) it(`hands off removal during the first CREATE (undo: ${undo})`, async () => {
    const t = await reply()
    t.sync({ features: ["mail.v1", "mail.one_draft", "gmail.review.v1"] })
    t.desk.composer(t.key, { text: "Answer", shown: ["a-1"], touched: true })
    const writer = () => Object.values(t.desk.snapshot().composers)[0]
    const { key } = writer()
    const add = async (name: string) => {
      t.desk.attach(key, [file(name)])
      await flush()
      t.say({ type: "mail.attached", id: t.attaches().at(-1)!.id, key: name })
      await vi.advanceTimersByTimeAsync(1_500)
    }
    const saved = async (n: number) => {
      t.say({ type: "mail.draft", id: t.last("mail.draft.save").id, draft: "d1", opened: "m" + n, version: n + 6 })
      await flush()
    }
    await add("A.pdf")
    expect(t.last("mail.draft.save").compose.draft).toBeUndefined()
    t.desk.unattach(key, writer().files![0].id)
    await vi.advanceTimersByTimeAsync(1_500)
    await saved(2)
    const request = t.last("mail.draft.save")
    expect(request.compose).toMatchObject({ draft: "d1", opened: "m2", files: [], opened_files: 1, shown: ["a-1"] })
    expect(request.base).toBe(8)
    await t.submitReply(key)
    const back = undo ? t.desk.takeBack(key) : undefined
    expect(t.count("mail.submit")).toBe(0)
    t.say({ type: "mail.draft", id: request.id, draft: "d2", opened: "m3", version: 9 })
    await flush()
    if (back) {
      await back
      expect(t.count("mail.unsend") + t.count("mail.submit")).toBe(0)
      expect(writer()).toMatchObject({ draft: "d2", files: [], discardRevision: "m3" })
      await t.submitReply(writer().key)
    } else {
      expect(t.count("mail.submit")).toBe(0)
      await t.submitReply(writer().key)
    }
    const sent = t.last("mail.submit").compose
    expect(sent).toMatchObject({ draft: "d2", base: 9, shown: ["a-1"] })
    expect(sent.files ?? []).toEqual([])
    expect(sent.opened_files).toBeUndefined()
    expect(sent.draft_files).toBeUndefined()
  })

  for (const secondary of [false, true]) for (const pause of [false, true]) it(`shows the original uploads when replacing A with B (secondary: ${secondary}, pause: ${pause})`, async () => {
    const t = await reply()
    t.sync({ features: ["mail.v1", "mail.one_draft", "gmail.review.v1"] })
    t.desk.close(t.key)
    const conversation = thread("a")
    const draft = { ...conversation.messages[0], id: "m1", draft: "d1", to: [{ name: "", email: "ana@example.com" }], text: "Original" }
    const beside = secondary ? [{ ...draft, id: "m0", draft: "primary" }] : []
    t.desk.resume({ ...conversation, seen: ["a-1"], saved: 7, saved_draft: secondary ? "primary" : "d1", messages: [...conversation.messages, ...beside, draft] }, draft)
    const writer = () => Object.values(t.desk.snapshot().composers)[0]
    const { key } = writer()
    const add = async (name: string) => {
      t.desk.attach(key, [file(name)])
      await flush()
      t.say({ type: "mail.attached", id: t.attaches().at(-1)!.id, key: name })
      await flush()
    }
    const saved = async (n: number) => {
      t.say({ type: "mail.draft", id: t.last("mail.draft.save").id, draft: "d1", opened: "m" + n, ...(!secondary && { version: n + 6 }) })
      await flush()
    }
    await add("A.pdf")
    await vi.advanceTimersByTimeAsync(1_500)
    await saved(2)
    await add("B.pdf")
    t.desk.unattach(key, writer().files![0].id)
    const files = [{ key: "B.pdf", name: "B.pdf", size: 10, mime: "application/pdf" }]
    const edit = { draft: "d1", shown: ["a-1"], opened: "m2", files, opened_files: 1, opened_uploads: [{ ...files[0], key: "A.pdf", name: "A.pdf" }] }
    if (pause) {
      await vi.advanceTimersByTimeAsync(1_500)
      expect(t.last("mail.draft.save").compose).toMatchObject(edit)
      await saved(3)
    }
    await t.submitReply(key)
    const sent = t.last("mail.submit").compose
    expect(sent).toMatchObject(pause ? { draft: "d1", files } : edit)
    if (pause) expect(sent.opened_uploads).toBeUndefined()
  })

  for (const secondary of [false, true]) for (const undo of [false, true]) it(`remembers removing A before its first receipt (secondary: ${secondary}, undo: ${undo})`, async () => {
    const t = await reply()
    t.sync({ features: ["mail.v1", "mail.one_draft", "gmail.review.v1"] })
    t.desk.close(t.key)
    const conversation = thread("a")
    const draft = { ...conversation.messages[0], id: "m1", draft: "d1", to: [{ name: "", email: "ana@example.com" }], text: "Original" }
    const beside = secondary ? [{ ...draft, id: "m0", draft: "primary" }] : []
    t.desk.resume({ ...conversation, seen: ["a-1"], saved: 7, saved_draft: secondary ? "primary" : "d1", messages: [...conversation.messages, ...beside, draft] }, draft)
    const writer = () => Object.values(t.desk.snapshot().composers)[0]
    const { key } = writer()
    const add = async (name: string) => {
      t.desk.attach(key, [file(name)])
      await flush()
      t.say({ type: "mail.attached", id: t.attaches().at(-1)!.id, key: name })
      await vi.advanceTimersByTimeAsync(1_500)
    }
    const saved = async (n: number) => {
      t.say({ type: "mail.draft", id: t.last("mail.draft.save").id, draft: "d1", opened: "m" + n, ...(!secondary && { version: n + 6 }) })
      await flush()
    }
    await add("A.pdf")
    t.desk.unattach(key, writer().files![0].id)
    await vi.advanceTimersByTimeAsync(1_500)
    await saved(2)
    const request = t.last("mail.draft.save")
    expect(request.compose).toMatchObject({ draft: "d1", opened: "m2", files: [], opened_files: 1, shown: ["a-1"] })
    expect(request.base).toBe(secondary ? undefined : 8)
    await t.submitReply(key)
    const back = undo ? t.desk.takeBack(key) : undefined
    expect(t.count("mail.submit")).toBe(0)
    t.say({ type: "mail.draft", id: request.id, draft: "d2", opened: "m3", ...(!secondary && { version: 9 }) })
    await flush()
    if (back) {
      await back
      expect(t.count("mail.unsend") + t.count("mail.submit")).toBe(0)
      expect(writer()).toMatchObject({ draft: "d2", files: [], discardRevision: "m3" })
      await t.submitReply(writer().key)
    } else {
      expect(t.count("mail.submit")).toBe(0)
      await t.submitReply(writer().key)
    }
    const sent = t.last("mail.submit").compose
    expect(sent).toMatchObject({ draft: "d2", ...(secondary ? { opened: "m3" } : { base: 9 }), shown: ["a-1"] })
    expect(sent.files ?? []).toEqual([])
    expect(sent.opened_files).toBeUndefined()
    expect(sent.draft_files).toBeUndefined()
  })

  for (const secondary of [false, true]) for (const action of ["send", "undo", "held", "retry", "queued", "later", "resave", "resave queued", "resave send", "resave undo", "missing", "stale", "removed", "expired", "changed"]) it(`hands off the saved replacement for ${action} (secondary: ${secondary})`, async () => {
    const t = await reply()
    t.sync({ features: ["mail.v1", "mail.one_draft", "gmail.review.v1"] })
    t.desk.close(t.key)
    const conversation = thread("a")
    const draft = { ...conversation.messages[0], id: "m1", draft: "d1", to: [{ name: "", email: "ana@example.com" }], text: "Original" }
    const beside = secondary ? [{ ...draft, id: "m0", draft: "primary" }] : []
    t.desk.resume({ ...conversation, seen: ["a-1"], saved: 7, saved_draft: secondary ? "primary" : "d1", messages: [...conversation.messages, ...beside, draft] }, draft)
    const writer = () => Object.values(t.desk.snapshot().composers)[0]
    const { key } = writer()
    const add = async (name: string) => {
      t.desk.attach(key, [file(name)])
      await flush()
      t.say({ type: "mail.attached", id: t.attaches().at(-1)!.id, key: name })
      await vi.advanceTimersByTimeAsync(1_500)
    }
    const saved = async (n: number) => {
      t.say({ type: "mail.draft", id: t.last("mail.draft.save").id, draft: "d1", opened: "m" + n, ...(!secondary && { version: n + 6 }) })
      await flush()
    }
    await add("A.pdf")
    await saved(2)
    t.desk.unattach(key, writer().files![0].id)
    t.desk.composer(key, { text: "No files", touched: true })
    await vi.advanceTimersByTimeAsync(1_500)
    const request = () => t.last("mail.draft.save")
    expect(request().compose).toMatchObject({ draft: "d1", opened: "m2", opened_files: 1, files: [], shown: ["a-1"] })
    if (action === "retry") {
      t.say({ type: "error", id: request().id, error: "Gmail is limiting requests" })
      await vi.advanceTimersByTimeAsync(5_000)
      expect(t.count("mail.draft.save")).toBe(3)
      expect(request().compose).toMatchObject({ draft: "d1", opened: "m2", opened_files: 1, files: [] })
    }
    const receipt = async () => {
      t.say({ type: "mail.draft", id: request().id, draft: action === "stale" ? "d1" : "d2", ...(action !== "missing" && { opened: "m3" }), ...(!secondary && { version: 9 }) })
      await flush()
    }
    const edit = { text: "Final", bcc: ["pat@example.com"], cc: ["bo@example.com"] }
    const expected = { ...edit, draft: "d2", opened: "m3", opened_cc: [], shown: ["a-1"] }
    if (action === "later" || action === "resave") await receipt()
    if (action.startsWith("resave")) {
      t.desk.composer(key, { text: edit.text, bcc: edit.bcc, touched: true })
      await vi.advanceTimersByTimeAsync(1_500)
      if (action !== "resave") await receipt()
      expect(request().compose).toMatchObject({ text: edit.text, bcc: edit.bcc, draft: "d2", opened: "m3", shown: ["a-1"] })
      expect(request().compose.opened_files).toBeUndefined()
      expect(request().base).toBe(secondary ? undefined : 9)
      const during = action === "resave send" || action === "resave undo"
      if (during) await t.submitReply(key)
      const undo = action === "resave undo" ? t.desk.takeBack(key) : undefined
      expect(t.count("mail.submit")).toBe(0)
      t.say({ type: "mail.draft", id: request().id, draft: "d2", opened: "m4", ...(!secondary && { version: 10 }) })
      await flush()
      if (undo) {
        await undo
        expect(t.count("mail.submit") + t.count("mail.unsend")).toBe(0)
        expect(writer()).toMatchObject({ draft: "d2", discardRevision: "m4", text: edit.text, bcc: edit.bcc })
        await t.submitReply(writer().key)
      } else {
        expect(t.count("mail.submit")).toBe(0)
        await t.submitReply(key)
      }
      expect(t.count("mail.submit")).toBe(1)
      expect(t.last("mail.submit").compose).toMatchObject({ text: edit.text, bcc: edit.bcc, draft: "d2", ...(secondary ? { opened: "m4" } : { base: 10 }) })
      return
    }
    t.desk.composer(key, { ...edit, touched: true })
    if (action === "queued") await vi.advanceTimersByTimeAsync(1_500)
    const shown = writer().shown!
    await t.submitReply(key)
    const item = { key, account: "work", at: NOW, subject: "Reply", to: ["ana@example.com"], thread: "a" }
    const back = action === "undo" ? t.desk.takeBack(key) : undefined
    if (action !== "later") {
      expect(t.count("mail.submit") + t.count("mail.unsend")).toBe(0)
      expect(shown).toEqual(["a-1"])
      const reading = t.desk.thread("work", "a", true)
      t.say({ type: "mail.thread", id: t.last("mail.thread").id, thread: { ...conversation, seen: ["a-1", "a-2"], messages: [...conversation.messages, { ...conversation.messages[0], id: "a-2", text: "New question" }] } })
      await reading
      expect(writer().shown).toEqual(["a-1"])
      if (action === "removed") t.desk.removed("gmail", "work")
      if (action === "changed") {
        const loading = t.desk.loadOutbox()
        t.say({ type: "mail.outbox", id: t.last("mail.outbox").id, items: [{ ...item, state: "sending" }] })
        await loading
      }
      await vi.advanceTimersByTimeAsync(action === "expired" ? 8_500 : 500)
      await receipt()
      if (action === "queued") {
        expect(request().compose).toMatchObject(expected)
        expect(t.count("mail.submit")).toBe(0)
        t.say({ type: "mail.draft", id: request().id, draft: "d2", opened: "m4", ...(!secondary && { version: 10 }) })
        await flush()
      }
    }
    if (["removed", "missing", "stale", "expired", "changed"].includes(action)) {
      expect(t.count("mail.submit")).toBe(0)
      if (action !== "removed" && action !== "changed") expect(writer()).toMatchObject(edit)
      return
    }
    if (back) {
      await back
      expect(t.count("mail.submit") + t.count("mail.unsend")).toBe(0)
    } else {
      if (action !== "later") {
        expect(t.count("mail.submit")).toBe(0)
        await t.submitReply(key)
      }
      const press = t.last("mail.submit")
      expect(press.hold).toBe(8_000)
      if (action === "held") {
        t.say({ type: "mail.outbox", id: press.id, items: [{ ...item, state: "held", compose: press.compose }] })
        await flush()
        const taking = t.desk.takeBack(key)
        t.say({ type: "mail.outbox", id: t.last("mail.unsend").id, items: [] })
        await taking
      }
    }
    if (back || action === "held") {
      expect(writer()).toMatchObject({ ...edit, draft: "d2", discardRevision: "m3" })
      if (!back) expect(writer().key).not.toBe(key)
      await t.submitReply(writer().key)
    }
    const final = t.last("mail.submit").compose
    const seen = action === "later" ? ["a-1"] : ["a-1", "a-2"]
    expect(t.last("mail.review").compose.shown).toEqual(seen)
    expect(final).toMatchObject({ ...(action === "queued" ? { ...edit, draft: "d2", ...(secondary && { opened: "m4" }) } : expected), shown: seen })
    expect(final.base).toBe(secondary ? undefined : action === "queued" ? 10 : 9)
    expect(final.files ?? []).toEqual([])
    expect(final.opened_files).toBeUndefined()
    expect(t.count("mail.submit")).toBe(action === "held" ? 2 : 1)
    expect(t.count("mail.draft.discard")).toBe(0)
  })

  for (const secondary of [false, true]) for (const pause of [false, true]) for (const field of ["to", "bcc"]) it(`keeps A on a final ${field} edit (secondary: ${secondary}, pause: ${pause})`, async () => {
    const t = await reply()
    t.sync({ features: ["mail.v1", "mail.one_draft", "gmail.review.v1"] })
    t.desk.close(t.key)
    const conversation = thread("a")
    const draft = { ...conversation.messages[0], id: "m1", draft: "d1", to: [{ name: "", email: "ana@example.com" }], text: "Original" }
    const beside = secondary ? [{ ...draft, id: "m0", draft: "primary" }] : []
    t.desk.resume({ ...conversation, seen: ["a-1"], saved: 7, saved_draft: secondary ? "primary" : "d1", messages: [...conversation.messages, ...beside, draft] }, draft)
    const writer = () => Object.values(t.desk.snapshot().composers)[0]
    const { key } = writer()
    const add = async (name: string) => {
      t.desk.attach(key, [file(name)])
      await flush()
      t.say({ type: "mail.attached", id: t.attaches().at(-1)!.id, key: name })
      await vi.advanceTimersByTimeAsync(1_500)
    }
    const saved = async (n: number) => {
      t.say({ type: "mail.draft", id: t.last("mail.draft.save").id, draft: "d1", opened: "m" + n, ...(!secondary && { version: n + 6 }) })
      await flush()
    }
    await add("A.pdf")
    await saved(2)
    const extra = "pat@example.com"
    const people = field === "to" ? { to: ["ana@example.com", extra] } : { to: ["ana@example.com"], bcc: [extra] }
    const edit = { ...people, draft: "d1", files: [{ key: "A.pdf" }], text: "Edited", shown: ["a-1"] }
    t.desk.composer(key, { ...people, text: "Edited", touched: true })
    if (pause) {
      await vi.advanceTimersByTimeAsync(1_500)
      expect(t.last("mail.draft.save").compose).toMatchObject(edit)
      await saved(3)
    }
    await t.submitReply(key)
    const press = t.last("mail.submit").compose
    expect(press).toMatchObject(edit)
    expect(press.opened_cc).toBeUndefined()
    expect(press.opened_files).toBeUndefined()
    expect(press.base).toBe(secondary ? undefined : pause ? 9 : 8)
    expect(press.opened).toBe(secondary ? pause ? "m3" : "m2" : undefined)
  })

  for (const secondary of [false, true]) for (const queued of [true, false]) it(`uses the saved uploads before each edit including Undo (secondary: ${secondary}, queued: ${queued})`, async () => {
    const t = await reply()
    t.sync({ features: ["mail.v1", "mail.one_draft", "gmail.review.v1"] })
    t.desk.close(t.key)
    const conversation = thread("a")
    const draft = { ...conversation.messages[0], id: "m1", draft: "d1", to: [{ name: "", email: "ana@example.com" }], text: "Original" }
    const beside = secondary ? [{ ...draft, id: "m0", draft: "primary" }] : []
    t.desk.resume({ ...conversation, saved: 7, saved_draft: secondary ? "primary" : "d1", messages: [...conversation.messages, ...beside, draft] }, draft)
    const writer = () => Object.values(t.desk.snapshot().composers)[0]
    const { key } = writer()
    const add = async (name: string) => {
      t.desk.attach(key, [file(name)])
      await flush()
      t.say({ type: "mail.attached", id: t.attaches().at(-1)!.id, key: name })
      await vi.advanceTimersByTimeAsync(1_500)
    }
    const saved = async (n: number) => {
      t.say({ type: "mail.draft", id: t.last("mail.draft.save").id, draft: "d1", opened: "m" + n, ...(!secondary && { version: n + 6 }) })
      await flush()
    }
    await add("A.pdf")
    if (!queued) await saved(2)
    await add("B.pdf")
    if (queued) await saved(2)
    expect(t.count("mail.draft.save")).toBe(1)
    t.desk.writing.review(key, { ...thread("a"), seen: ["a-1"] })
    await vi.advanceTimersByTimeAsync(1_500)
    expect(t.last("mail.draft.save").compose.shown).toEqual(["a-1"])
    const both = { draft: "d1", opened: "m2", opened_files: 1, files: [{ key: "A.pdf" }, { key: "B.pdf" }] }
    expect(t.last("mail.draft.save").compose).toMatchObject(both)
    await saved(3)
    t.desk.unattach(key, writer().files![0].id)
    await vi.advanceTimersByTimeAsync(1_500)
    const one = { draft: "d1", opened: "m3", opened_files: 2, files: [{ key: "B.pdf" }] }
    expect(t.last("mail.draft.save").compose).toMatchObject(one)
    t.say({ type: "error", id: t.last("mail.draft.save").id, error: "Busy" })
    await flush()
    await t.submitReply(key)
    const press = t.last("mail.submit")
    expect(press.compose).toMatchObject(one)
    t.say({ type: "mail.outbox", id: press.id, items: [{ key, account: "work", state: "held", at: NOW, subject: "Reply", to: press.compose.to, thread: "a", compose: press.compose }] })
    await flush()
    const back = t.desk.takeBack(key)
    t.say({ type: "mail.outbox", id: t.last("mail.unsend").id, items: [] })
    await back
    await t.submitReply(writer().key)
    expect(t.last("mail.submit").compose).toMatchObject(one)
    expect(t.count("mail.submit")).toBe(2)
  })

  for (const secondary of [false, true]) it(`keeps an acknowledged local upload through another save and Send (secondary: ${secondary})`, async () => {
    const t = await reply()
    t.sync({ features: ["mail.v1", "mail.one_draft", "gmail.review.v1"] })
    t.desk.close(t.key)
    const conversation = thread("a")
    const draft = { ...conversation.messages[0], id: "m1", draft: "d1", to: [{ name: "", email: "ana@example.com" }], text: "Original" }
    const beside = secondary ? [{ ...draft, id: "m0", draft: "primary" }] : []
    t.desk.resume({ ...conversation, saved: 7, saved_draft: secondary ? "primary" : "d1", messages: [...conversation.messages, ...beside, draft] }, draft)
    const { key } = Object.values(t.desk.snapshot().composers)[0]
    t.desk.attach(key, [file("Terms.pdf")])
    await flush()
    t.say({ type: "mail.attached", id: t.attaches()[0].id, key: "upload" })
    const files = [{ key: "upload", name: "Terms.pdf", mime: "application/pdf", size: 10 }]
    for (const n of [1, 2]) {
      if (n === 2) t.desk.composer(key, { text: "One more line", touched: true })
      await vi.advanceTimersByTimeAsync(1_500)
      const save = t.last("mail.draft.save")
      expect(t.count("mail.draft.save")).toBe(n)
      expect(save.compose).toMatchObject({ draft: "d1", files })
      expect(save.compose.opened).toBe(secondary || n === 1 ? "m" + n : undefined)
      expect(save.base).toBe(secondary ? undefined : n + 6)
      t.say({ type: "mail.draft", id: save.id, draft: "d1", opened: "m" + (n + 1), ...(!secondary && { version: n + 7 }) })
      await flush()
    }
    await t.submitReply(key)
    expect(t.last("mail.submit").compose).toMatchObject({ draft: "d1", files, text: "One more line", ...(secondary ? { opened: "m3" } : { base: 9 }) })
  })

  for (const action of ["pending", "close", "completed", "removed", "cancelled", "late", "failed", "retry", "replacement", "words", "address", "typing", "saving", "savingCancel", "savingTyping", "savingEdit", "saveError"]) it(`keeps only local changes when Home sends during a file edit: ${action}`, async () => {
    const t = await reply()
    const home = (version: number) => t.sync({ features: ["mail.v1", "mail.one_draft"], mail: [{
      app: "gmail", connection_key: "work", id: "gmail:box:a-1", conversation: "a", at: NOW, title: "Subject a", kind: "reply", mail_kind: "person", matters: true,
      from: { name: "Ana", handle: "ana@example.com" }, draft: version === 3 ? "Sent" : "Replacement", saved_reply: { version, key: "another", thread: "a" },
    }] })
    const current = () => Object.values(t.desk.snapshot().composers)[0]
    t.desk.composer(t.key, { text: "Previous", base: 2, draft: "old", saved: "saved" })
    home(3)
    expect(t.writer().text).toBe("Sent")
    t.desk.attach(t.key, [file("New.pdf")])
    await flush()
    const id = t.attaches()[0].id
    const complete = async (id: string, key = "uploaded") => {
      t.say({ type: "mail.attached", id, key })
      await flush()
    }
    const remove = () => t.desk.unattach(current().key, current().files![0].id)
    if (action === "close") t.desk.close(t.key)
    if (action === "words") t.desk.composer(t.key, { text: "Later", touched: true })
    if (action === "address") t.desk.composer(t.key, { cc: ["jo@example.com"], touched: true })
    if (action === "typing") t.desk.composer(t.key, { typing: { bcc: "j" } })
    if (action === "replacement") home(4)
    const saving = action.startsWith("saving") || action === "saveError"
    if (["completed", "removed"].includes(action) || saving) await complete(id)
    if (saving) await vi.advanceTimersByTimeAsync(1_500)
    if (action === "saveError") {
      t.say({ type: "error", id: t.last("mail.draft.save").id, error: "Stopped" })
      await flush()
    }
    if (action === "savingTyping") t.desk.composer(t.key, { typing: { bcc: "j" } })
    if (action === "savingEdit") t.desk.composer(t.key, { text: "Later", touched: true })
    if (["savingCancel", "savingTyping", "savingEdit"].includes(action)) remove()
    if (action === "cancelled" || action === "removed") remove()
    t.say({ type: "mail.replied", account: "work", thread: "a", draft: "sent", key: "another" })
    if (action === "savingCancel" || action === "savingTyping") {
      if (action === "savingTyping") {
        expect(current().typing?.bcc).toBe("j")
        t.desk.composer(current().key, { typing: { bcc: "" } })
      }
      t.say({ type: "mail.draft", id: t.last("mail.draft.save").id, version: 4, draft: "stale", opened: "old" })
      await vi.advanceTimersByTimeAsync(2_000)
      expect([current(), t.count("mail.draft.save"), t.count("mail.draft.discard")]).toEqual([undefined, 1, 0])
      return
    }
    if (action === "savingEdit") {
      expect(current()).toMatchObject({ text: "Later", base: 0, files: [] })
      return
    }
    if (action === "cancelled" || action === "removed") {
      await complete(id)
      await vi.advanceTimersByTimeAsync(2_000)
      expect([current(), t.count("mail.draft.save")]).toEqual([undefined, 0])
      return
    }
    if (action === "replacement") {
      await complete(id)
      await vi.advanceTimersByTimeAsync(2_000)
      expect(current()).toMatchObject({ key: t.key, text: "Sent", files: [{ key: "uploaded" }], other: { version: 4 } })
      expect(t.count("mail.draft.save")).toBe(0)
      return
    }
    const text = action === "words" ? "Later" : action === "address" ? "Sent" : ""
    expect(current()).toMatchObject({ text, base: 0, files: [{ name: "New.pdf" }] })
    expect(current().key).not.toBe(t.key)
    if (action === "late") remove()
    if (action === "typing") {
      expect(current().typing?.bcc).toBe("j")
      t.desk.composer(current().key, { typing: { bcc: "" } })
    }
    if (action === "saving") t.say({ type: "mail.draft", id: t.last("mail.draft.save").id, version: 4, draft: "stale", opened: "old" })
    if (action === "failed" || action === "retry") {
      t.say({ type: "error", id, error: "Stopped" })
      await vi.advanceTimersByTimeAsync(2_000)
      expect(current().files![0].error).toBe("Stopped")
      expect(t.count("mail.draft.save")).toBe(0)
      if (action === "failed") return
      void t.desk.upload(current().files![0].id)
      await flush()
      await complete(id, "stale")
      expect(current().files![0].key).toBeUndefined()
      await complete(t.attaches()[1].id)
    } else await complete(id)
    await vi.advanceTimersByTimeAsync(2_000)
    expect(t.count("mail.send") + t.count("mail.draft.discard")).toBe(0)
    if (action === "late") return expect(t.count("mail.draft.save")).toBe(0)
    expect(t.count("mail.draft.save")).toBe(saving ? 2 : 1)
    expect(t.last("mail.draft.save")).toMatchObject({ base: 0, compose: { key: current().key, text, files: [{ key: "uploaded" }], ...(action === "address" && { cc: ["jo@example.com"] }) } })
    expect(t.last("mail.draft.save").compose.draft).toBeUndefined()
  })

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
    await t.submitReply(t.key)
    expect(t.last("mail.submit").compose.files).toEqual([{ key: "k1", name: "Deck.pdf", mime: "application/pdf", size: 10 }, { key: "k2", name: "notes", mime: "text/plain", size: 5 }])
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

  for (const action of ["untouched", "recipients", "temporary"]) it(`leaves the blank Gmail draft alone on Close (${action})`, async () => {
    const t = await reply()
    const { key } = t
    t.desk.composer(key, { draft: "d1", base: 1, saved: "saved", discardRevision: "m1", shown: ["a-1"] })
    if (action === "recipients") t.desk.composer(key, { cc: ["lee@example.com"], touched: true })
    if (action === "temporary") {
      t.desk.attach(key, [file("Temporary.pdf")])
      t.desk.unattach(key, t.writer().files![0].id)
    }
    t.desk.close(key)
    await vi.advanceTimersByTimeAsync(2_000)
    expect(t.writer()).toBeUndefined()
    expect(t.count("mail.draft.discard")).toBe(0)
    expect(t.count("mail.draft.save")).toBe(0)
  })

  for (const action of ["temporary", "pending", "failed", "saved", "review", "reopen", "words first", "file first"]) it(`closes an intentionally cleared upload-only reply (${action})`, async () => {
    const t = await reply()
    t.sync({ features: ["mail.v1", "mail.one_draft"] })
    const words = action.endsWith("first")
    if (action !== "review") t.desk.composer(t.key, { shown: ["a-1"], ...(words && { text: "Answer", touched: true }) })
    t.desk.attach(t.key, [file("Only.pdf")])
    await flush()
    t.say({ type: "mail.attached", id: t.attaches()[0].id, key: "file" })
    await flush()
    const pending = action === "pending" || action === "failed"
    const temporary = action === "temporary"
    if (!temporary) await vi.advanceTimersByTimeAsync(1_500)
    const ack = async () => {
      const { id, compose } = t.last("mail.draft.save")
      expect(compose).toMatchObject({ text: words ? "Answer" : "", files: [{ key: "file" }] })
      t.say(action === "failed" ? { type: "error", id, error: "Stopped" } : { type: "mail.draft", id, draft: "d1", opened: "m1", version: 7 })
      await flush()
    }
    if (!pending && !temporary) await ack()
    if (action === "reopen") {
      t.desk.close(t.key)
      expect(t.count("mail.draft.discard")).toBe(0)
      const conversation = thread("a")
      const draft = { ...conversation.messages[0], id: "m1", draft: "d1", text: "", labels: ["DRAFT"], to: [{ name: "", email: "ana@example.com" }], files: [{ id: "f", name: "Only.pdf", mime: "application/pdf", size: 10 }] }
      t.desk.resume({ ...conversation, seen: ["a-1"], saved: 7, saved_draft: "d1", messages: [...conversation.messages, draft] }, draft)
    }
    if (action === "words first") t.desk.composer(t.key, { text: "", touched: true })
    t.desk.unattach(t.key, t.writer().files![0].id)
    if (action === "file first") t.desk.composer(t.key, { text: "", touched: true })
    t.desk.close(t.key)
    if (action === "review") {
      expect(t.writer().shut).toBe(true)
      expect(t.count("mail.draft.discard")).toBe(0)
      const read = { ...thread("a"), seen: ["a-1"] }
      t.desk.answer(read, "reply")
      t.desk.writing.review(t.key, read)
      t.desk.close(t.key)
    }
    if (pending) {
      expect(t.count("mail.draft.discard")).toBe(0)
      await ack()
    }
    expect(t.writer()).toBeUndefined()
    expect(t.count("mail.draft.save")).toBe(temporary ? 0 : 1)
    expect(t.count("mail.send")).toBe(0)
    if (temporary || action === "failed") return expect(t.count("mail.draft.discard")).toBe(0)
    expect(t.count("mail.draft.discard")).toBe(1)
    expect(t.last("mail.draft.discard")).toMatchObject({ account: "work", draft: "d1", opened: "m1" })
  })

  it.each([false, true])("discards only the original standalone revision after a thread refresh (Gmail files: %s)", async (kept) => {
    const t = setup(["work"])
    const draft = { ...thread("a").messages[0], draft: "d1", text: "Noon?", labels: ["DRAFT"], files: kept ? [{ id: "f", name: "menu.pdf", mime: "application/pdf", size: 10 }] : [] }
    const whole = { ...thread("a"), subject: "Lunch", messages: [draft], labels: ["DRAFT"] }
    t.desk.resume(whole, draft)
    const composer = Object.values(t.desk.snapshot().composers)[0]
    const read = t.desk.thread("work", "a", true)
    t.say({ type: "mail.thread", id: t.last("mail.thread").id, thread: { ...whole, messages: [{ ...draft, id: "a-2" }] } })
    await read
    t.desk.discard(composer.key)
    if (kept) {
      expect(t.count("mail.draft.discard")).toBe(0)
      await vi.advanceTimersByTimeAsync(7_000)
    }
    const request = t.last("mail.draft.discard")
    expect(request.draft).toEqual({ id: "d1", opened: "a-1" })
    expect(t.desk.threadOf({ account: "work", id: "a" }).thread?.messages[0].id).toBe("a-2")
    t.say({ type: "error", id: request.id, error: "Open it again" })
    await flush()
    expect(t.count("mail.draft.discard")).toBe(1)
    expect(t.count("mail.send")).toBe(0)
  })

  it("removing the last upload replaces only the revision displayed before another window saved", async () => {
    const a = setup(["work"]), b = setup(["work"])
    await vi.advanceTimersByTimeAsync(500)
    for (const t of [a, b]) {
      t.say({ type: "mail.accounts", id: t.last("mail.accounts").id, accounts: [{ key: "work", address: "me@example.com", labels: [] }] })
      t.page(t.last("mail.list").id, "work", [], 0)
    }
    await flush()
    const key = a.desk.write({ to: "ana@example.com", subject: "Lunch", text: "Noon?" })!
    a.desk.attach(key, [file("menu.pdf")])
    await flush()
    a.say({ type: "mail.attached", id: a.sent.find((message) => (message.type as string) === "mail.attach")!.id, key: "upload" })
    await vi.advanceTimersByTimeAsync(1_500)
    a.say({ type: "mail.draft", id: a.last("mail.draft.save").id, draft: "d1", opened: "m1" })
    await flush()
    const draft = { ...thread("a").messages[0], id: "m1", draft: "d1", to: [{ name: "", email: "ana@example.com" }], text: "Noon?", labels: ["DRAFT"], files: [{ id: "f", name: "menu.pdf", mime: "application/pdf", size: 10 }] }
    b.desk.resume({ ...thread("a"), subject: "Lunch", messages: [draft] }, draft)
    const other = Object.values(b.desk.snapshot().composers)[0]
    b.desk.composer(other.key, { touched: true })
    await vi.advanceTimersByTimeAsync(1_500)
    expect(b.last("mail.draft.save").compose).toMatchObject({ draft: "d1", opened: "m1", draft_files: true })
    b.say({ type: "mail.draft", id: b.last("mail.draft.save").id, draft: "d1", opened: "m2" })
    await flush()
    a.desk.unattach(key, a.desk.snapshot().composers[key].files![0].id)
    await vi.advanceTimersByTimeAsync(1_500)
    const replacement = a.last("mail.draft.save")
    expect(replacement.compose.draft).toBeUndefined()
    a.say({ type: "mail.draft", id: replacement.id, draft: "d2", opened: "m3" })
    await flush()
    expect(a.count("mail.draft.discard")).toBe(0)
    expect(replacement).toMatchObject({ replaces: { draft: "d1", opened: "m1" } })
    expect(a.desk.snapshot().composers[key]).toMatchObject({ draft: "d2", opened: "m3" })
    expect(b.desk.snapshot().composers[other.key]).toMatchObject({ draft: "d1", opened: "m2" })
  })

  it("leaves no file behind in Gmail's draft once he has removed them all", async () => {
    const t = await reply()
    t.desk.attach(t.key, [file("Wrong.pdf")])
    await flush()
    t.say({ type: "mail.attached", id: t.attaches()[0].id, key: "k1" })
    await flush()
    void t.desk.saveDraft(composeOf(t.writer()))
    t.say({ type: "mail.draft", id: t.last("mail.draft.save").id, draft: "d1", opened: "m2" })
    await flush()
    t.desk.unattach(t.key, t.writer().files![0].id)
    t.desk.composer(t.key, { text: "Without it" })
    void t.desk.saveDraft(composeOf(t.writer()))
    expect(t.count("mail.draft.save")).toBe(1)
    t.desk.writing.review(t.key, { ...thread("a"), seen: ["a-1"] })
    void t.desk.saveDraft(composeOf(t.writer()))
    const request = t.last("mail.draft.save")
    expect(request.compose).toMatchObject({ draft: "d1", opened: "m2", opened_files: 1, opened_uploads: [{ key: "k1" }], shown: ["a-1"], files: [], text: "Without it" })
    expect(t.count("mail.draft.discard")).toBe(0)
    t.say({ type: "mail.draft", id: request.id, draft: "d2" })
    await flush()
    expect(t.count("mail.draft.discard")).toBe(0)
    expect(t.writer()).toMatchObject({ draft: "d1", discardRevision: "m2", saved: "failed", files: [], text: "Without it" })
  })

  for (const after of ["queued", "missing", "sending", "paused", "removed"]) it(`only cleans up the reply upload this window saved: ${after}`, async () => {
    const t = await reply()
    t.sync({ features: ["mail.v1", "mail.one_draft", "gmail.review.v1"] })
    t.desk.composer(t.key, { text: "Keep these words", draft: "d1", opened: "m1", discardRevision: "m1" })
    t.desk.attach(t.key, [file("Wrong.pdf")])
    await flush()
    t.say({ type: "mail.attached", id: t.attaches()[0].id, key: "k1" })
    await flush()
    void t.desk.saveDraft(composeOf(t.writer()))
    const attached = t.last("mail.draft.save")
    expect(attached.compose).toMatchObject({ draft: "d1", opened: "m1" })
    const remove = () => {
      t.desk.unattach(t.key, t.writer().files![0].id)
      void t.desk.saveDraft(composeOf(t.writer()))
    }
    if (after === "queued") remove()
    t.say({ type: "mail.draft", id: attached.id, draft: "d1", version: 1, ...(after !== "missing" && { opened: "m2" }) })
    await flush()
    if (after !== "queued") remove()
    expect(t.count("mail.draft.save")).toBe(1)
    expect(t.count("mail.draft.discard")).toBe(0)
    if (after === "missing") {
      expect(t.writer()).toMatchObject({ draft: "d1", files: [], saved: "failed", text: "Keep these words" })
      return
    }
    t.desk.writing.review(t.key, { ...thread("a"), seen: ["a-1"] })
    await vi.advanceTimersByTimeAsync(1_500)
    const replacement = t.last("mail.draft.save")
    expect(replacement).toMatchObject({ base: 1, compose: { draft: "d1", opened: "m2", opened_files: 1, opened_uploads: attached.compose.files, files: [], shown: ["a-1"] } })
    expect(replacement.compose.text).toBe("Keep these words")
    if (after === "sending") await t.submitReply(t.key)
    t.say({ type: "mail.draft", id: replacement.id, draft: "d2", opened: "m4", version: 2 })
    if (after === "paused") {
      const paused = gmail("work")
      paused.accounts![0].status = "needs_auth"
      t.sync({ apps: [paused] })
      t.sync({ apps: [gmail("work")] })
    }
    if (after === "removed") t.desk.removed("gmail", "work")
    await flush()
    if (after === "queued") expect(t.writer()).toMatchObject({ draft: "d2", discardRevision: "m4", base: 2, files: [], saved: "saved" })
    expect(t.count("mail.draft.discard")).toBe(0)
    if (after === "sending") {
      expect(t.count("mail.submit") + t.count("mail.send")).toBe(0)
      await t.submitReply(t.key)
      expect(t.last("mail.submit").compose).toMatchObject({ draft: "d2", base: 2, text: "Keep these words" })
    }
  })

  for (const index of [0, 1]) it(`saves native draft ${index + 1} of two without naming a primary`, async () => {
    const t = await reply()
    t.sync({ features: ["mail.v1", "mail.one_draft"] })
    t.desk.close(t.key)
    const conversation = thread("a")
    const drafts = [0, 1].map((n) => ({ ...conversation.messages[0], id: "m" + n, draft: "d" + n, to: [{ name: "", email: "ana@example.com" }], text: "Original" }))
    t.desk.resume({ ...conversation, saved: 7, messages: [...conversation.messages, ...drafts] }, drafts[index])
    const { key } = Object.values(t.desk.snapshot().composers)[0]
    t.desk.composer(key, { text: "Edited", touched: true })
    await vi.advanceTimersByTimeAsync(1_500)
    const save = t.last("mail.draft.save")
    expect(save.compose).toMatchObject({ draft: drafts[index].draft, opened: drafts[index].id, text: "Edited" })
    expect(save.base).toBeUndefined()
    expect(t.count("mail.draft.discard")).toBe(0)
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

  for (const pause of [false, true]) it(`keeps both reviewed Gmail files in order (pause: ${pause})`, async () => {
    const t = await reply()
    t.desk.close(t.key)
    const files = ["a", "b"].map((id) => ({ id, name: id + ".pdf", mime: "application/pdf", size: 10 }))
    const draft = { ...thread("a").messages[0], id: "a-2", draft: "d9", to: [{ name: "", email: "ana@example.com" }], text: "Original", files }
    t.desk.resume({ ...thread("a"), seen: ["a-1"], messages: [...thread("a").messages, draft] }, draft)
    const key = t.desk.replyIn({ account: "work", id: "a" })!.key
    t.desk.composer(key, { text: "Edited", touched: true })
    if (pause) await vi.advanceTimersByTimeAsync(1_500)
    else await t.submitReply(key)
    expect(t.last(pause ? "mail.draft.save" : "mail.submit").compose).toMatchObject({ opened: "a-2", draft: "d9", draft_files: true, opened_kept: files })
  })

  it("binds queued Gmail-file edits and Send to the latest primary receipt", async () => {
    const t = await reply()
    t.sync({ features: ["mail.v1", "mail.one_draft", "gmail.review.v1"] })
    t.desk.close(t.key)
    const files = ["a", "b"].map((id) => ({ id, name: id + ".pdf", mime: "application/pdf", size: 10 }))
    const draft = { ...thread("a").messages[0], id: "m1", draft: "d1", to: [{ name: "", email: "ana@example.com" }], text: "Original", files }
    t.desk.resume({ ...thread("a"), saved: 1, saved_draft: "d1", seen: ["a-1"], messages: [...thread("a").messages, draft] }, draft)
    const key = t.desk.replyIn({ account: "work", id: "a" })!.key
    for (const text of ["Edited", "Queued"]) {
      t.desk.composer(key, { text, touched: true })
      await vi.advanceTimersByTimeAsync(1_500)
    }
    const first = t.last("mail.draft.save")
    expect(first).toMatchObject({ base: 1, compose: { opened: "m1", opened_kept: files } })
    t.say({ type: "mail.draft", id: first.id, draft: "d1", opened: "m2", version: 2 })
    await flush()
    const second = t.last("mail.draft.save")
    expect(second).toMatchObject({ base: 2, compose: { text: "Queued", opened: "m2", opened_kept: files } })
    await t.submitReply(key)
    expect(t.count("mail.submit")).toBe(0)
    t.say({ type: "mail.draft", id: second.id, draft: "d1", opened: "m3", version: 3 })
    await flush()
    expect(t.count("mail.submit")).toBe(0)
    await t.submitReply(key)
    expect(t.last("mail.submit").compose).toMatchObject({ draft: "d1", opened: "m3", base: 3, text: "Queued", opened_kept: files })
  })

  it("refuses an old review with no Gmail draft subject, but accepts an explicitly empty one", async () => {
    const t = await reply()
    const mail = { ...t.desk.forReview(t.writer()!, t.key), draft: "d9", draft_files: true as const }
    const review = { ticket: "one", from: "alias@example.com", to: mail.to, files: [{ id: "f", name: "Lease.pdf", mime: "application/pdf" }], messages: [] }
    const check = t.desk.reviewReply(mail)
    t.say({ type: "mail.review", id: t.last("mail.review").id, review })
    await expect(check).rejects.toThrow(/Update Remy.*Check Sent/)
    expect(t.last("mail.review.cancel").ticket).toBe("one")
    const fresh = t.desk.reviewReply(mail)
    t.say({ type: "mail.review", id: t.last("mail.review").id, review: { ...review, ticket: "two", subject: "" } })
    expect(await fresh).toMatchObject({ ticket: "two", subject: "", from: "alias@example.com" })
    expect(t.count("mail.submit") + t.count("mail.send")).toBe(0)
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
    t.desk.discard(writer().key)
    const { onClick } = vi.mocked(toast).mock.lastCall![1]!.action as unknown as { onClick: () => void }
    await vi.advanceTimersByTimeAsync(3_000)
    onClick()
    await vi.advanceTimersByTimeAsync(20_000)
    expect(t.count("mail.draft.discard")).toBe(0)
    expect(t.count("mail.draft.save")).toBe(0)
    await t.submitReply(writer().key)
    expect(t.last("mail.review").draftHeaders).toBe(true)
    expect(t.last("mail.submit").compose).toMatchObject({ draft: "d9", draft_files: true })
    expect(t.last("mail.submit").compose.files).toBeUndefined()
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

  it("sends the same message with its own key, once however often he presses", async () => {
    const t = await stuck("failed")
    t.desk.sendAgain("k1")
    t.desk.sendAgain("k1")
    expect(t.count("mail.send")).toBe(1)
    expect(t.last("mail.send")).toMatchObject({ compose: t.item.compose, hold: 8_000 })
    expect(t.count("mail.outbox.clear")).toBe(0)
    expect(t.desk.snapshot().outbox).toMatchObject([{ key: "k1", state: "held" }])
    t.say({ type: "mail.outbox", id: t.last("mail.send").id, items: [{ ...t.item, state: "sent", compose: undefined }] })
    await flush()
    t.desk.sendAgain("k1")
    expect(t.count("mail.send")).toBe(1)
  })

  it.each([false, true])("never autosaves an older failed compose over an unknown revision (kept: %s)", async (kept) => {
    const saved = compose({ draft: "d1", ...(kept && { draft_files: true as const }) })
    const t = await stuck("failed", { compose: saved })
    t.desk.reopen("k1")
    await vi.advanceTimersByTimeAsync(1_500)
    expect(t.count("mail.draft.save")).toBe(kept ? 0 : 1)
    if (!kept) expect(t.last("mail.draft.save").compose.draft).toBeUndefined()
    expect(t.count("mail.draft.discard")).toBe(0)
    expect(t.count("mail.send")).toBe(0)
  })

  it.each(["same", "changed", "legacy"])("recovers edits after quitting before autosave with a %s revision", async (version) => {
    const words = new Words()
    const t = setup(["work"], words)
    const draft = { ...thread("a").messages[0], id: "m1", draft: "d1", to: [{ name: "", email: "ana@example.com" }], text: "One", files: [] }
    t.desk.resume({ ...thread("a"), messages: [draft] }, draft)
    const key = Object.keys(t.desk.snapshot().composers)[0]
    t.desk.composer(key, { text: "Local edits", touched: true, ...(version === "legacy" && { opened: undefined }) })
    t.desk.dispose()
    const next = setup(["work"], words)
    expect(next.desk.snapshot().composers[key].text).toBe("Local edits")
    if (version !== "same") {
      const gmail = { ...draft, id: "m2", text: "In Gmail" }
      next.desk.resume({ ...thread("a"), messages: [gmail] }, gmail)
      const action = vi.mocked(toast).mock.lastCall![1]!.action as unknown as { label: string; onClick: () => void }
      expect(action.label).toBe("Keep both")
      action.onClick()
      expect(Object.values(next.desk.snapshot().composers)).toMatchObject([{ text: "Local edits" }, { text: "In Gmail", draft: "d1", opened: "m2" }])
    }
    await vi.advanceTimersByTimeAsync(1_500)
    const request = next.last("mail.draft.save")
    expect(request.compose.text).toBe("Local edits")
    if (version === "same") expect(request.compose.key).toBe(key)
    else {
      expect(request.compose.key).not.toBe(key)
      expect(next.desk.snapshot().composers[key]).toBeUndefined()
      next.say({ type: "mail.draft", id: request.id, draft: "d2", opened: "m3" })
      await flush()
      expect(Object.values(next.desk.snapshot().composers)).toMatchObject([{ draft: "d2", opened: "m3" }, { draft: "d1", opened: "m2" }])
    }
    expect(request.compose.draft).toBe(version === "same" ? "d1" : undefined)
    expect(request.compose.opened).toBe(version === "same" ? "m1" : undefined)
    expect(next.count("mail.draft.discard")).toBe(0)
  })

  for (const after of ["new question", "reviewed", "different retry", "paused", "removed"]) it(`uses only the review at the retry press while reading words: ${after}`, async () => {
    const t = await stuck("failed", { thread: "a", compose: undefined, more: true })
    t.desk.go({ account: "work", id: "a" })
    const first = after === "reviewed" ? ["a-1", "a-2"] : ["a-1"]
    t.say({ type: "mail.thread", id: t.last("mail.thread").id, thread: { ...thread("a"), seen: first } })
    await flush()
    t.desk.sendAgain("k1")
    const id = t.last("mail.outbox.item").id
    if (after === "new question") {
      void t.desk.thread("work", "a", true)
      t.say({ type: "mail.thread", id: t.last("mail.thread").id, thread: { ...thread("a"), seen: ["a-1", "a-2"] } })
      await flush()
    }
    if (after === "different retry") t.say({ type: "mail.outbox", items: [{ ...t.item, at: NOW + 1, compose: compose({ text: "Changed" }), more: undefined }] })
    if (after === "paused") {
      const paused = gmail("work")
      paused.accounts![0].status = "needs_auth"
      t.sync({ apps: [paused] })
      t.sync({ apps: [gmail("work")] })
    }
    if (after === "removed") t.desk.removed("gmail", "work")
    t.say({ type: "mail.outbox.item", id, item: { ...t.item, more: undefined, compose: compose({ thread: "a", shown: ["a-1"] }) } })
    await flush()
    expect(t.count("mail.send") + t.count("mail.submit")).toBe(0)
    if (after === "new question" || after === "reviewed") expect(t.desk.replyIn({ account: "work", id: "a" })?.shown).toEqual(["a-1"])
    if (after === "different retry") expect(t.desk.snapshot().outbox[0].compose?.text).toBe("Changed")
  })

  it.each([false, true])("keeps sole upload removal over another restart (offline: %s)", async (offline) => {
    const words = new Words()
    const t = setup(["work"], words)
    void t.desk.loadOutbox()
    const saved = compose({ draft: "d1", opened: "a-1", files: [{ key: "uploaded", name: "menu.pdf", mime: "application/pdf", size: 10 }] })
    t.say({ type: "mail.outbox", id: t.last("mail.outbox").id, items: [{ key: "k1", account: "work", state: "failed", to: saved.to, subject: saved.subject, at: NOW, compose: saved }] })
    await flush()
    t.desk.reopen("k1")
    const composer = Object.values(t.desk.snapshot().composers)[0]
    if (offline) t.sync({ connection: "offline" })
    t.desk.unattach(composer.key, composer.files![0].id)
    t.desk.dispose()
    const next = setup(["work"], words)
    await vi.advanceTimersByTimeAsync(1_500)
    const request = next.last("mail.draft.save")
    expect(request.compose.draft).toBeUndefined()
    expect(request.compose.files).toBeUndefined()
    expect(request.replaces).toEqual({ draft: "d1", opened: "a-1" })
    expect(next.count("mail.draft.discard")).toBe(0)
  })

  it.each(["before", "after", "no Undo", "late save"])("discards a kept draft only once after both save and Undo deadline: %s", async (when) => {
    const t = setup(["work"])
    const draft = { ...thread("a").messages[0], id: "m1", draft: "d1", to: [{ name: "", email: "ana@example.com" }], text: "One", files: [{ id: "f", name: "Lease.pdf", mime: "application/pdf" }] }
    t.desk.resume({ ...thread("a"), messages: [draft] }, draft)
    const key = Object.keys(t.desk.snapshot().composers)[0]
    t.desk.composer(key, { text: "Two", touched: true })
    await vi.advanceTimersByTimeAsync(1_500)
    const request = t.last("mail.draft.save")
    t.desk.discard(key)
    const { onClick } = vi.mocked(toast).mock.lastCall![1]!.action as unknown as { onClick: () => void }
    if (when === "before") onClick()
    if (when === "late save") await vi.advanceTimersByTimeAsync(7_000)
    expect(t.count("mail.draft.discard")).toBe(0)
    t.say({ type: "mail.draft", id: request.id, draft: "d1", opened: "m2" })
    await flush()
    if (when === "after") onClick()
    if (when !== "late save") {
      await vi.advanceTimersByTimeAsync(6_999)
      expect(t.count("mail.draft.discard")).toBe(0)
    }
    await vi.advanceTimersByTimeAsync(1_000)
    if (when === "before" || when === "after") {
      expect(t.count("mail.draft.discard")).toBe(0)
      expect(Object.values(t.desk.snapshot().composers)).toMatchObject([{ text: "Two", draft: "d1", opened: "m2" }])
    } else {
      expect(t.count("mail.draft.discard")).toBe(1)
      expect(t.last("mail.draft.discard").draft).toEqual({ id: "d1", opened: "m2" })
    }
  })

  it.each([false, true])("removes the sole upload before the first autosave after a restart (compact: %s)", async (more) => {
    const saved = compose({ draft: "d1", opened: "a-1", files: [{ key: "uploaded", name: "menu.pdf", mime: "application/pdf", size: 10 }] })
    const t = await stuck("failed", more ? { more, compose: undefined } : { compose: saved })
    t.desk.reopen("k1")
    if (more) {
      t.say({ type: "mail.outbox.item", id: t.last("mail.outbox.item").id, item: { ...t.item, more: undefined, compose: saved } })
      await flush()
    }
    const composer = Object.values(t.desk.snapshot().composers)[0]
    t.desk.unattach(composer.key, composer.files![0].id)
    await vi.advanceTimersByTimeAsync(1_500)
    const request = t.last("mail.draft.save")
    expect(request.compose.files).toBeUndefined()
    expect(request.compose.draft).toBeUndefined()
    expect(request.replaces).toEqual({ draft: "d1", opened: "a-1" })
    t.say({ type: "mail.draft", id: request.id, draft: "d2", opened: "a-2" })
    await flush()
    expect(t.desk.snapshot().composers[composer.key]).toMatchObject({ draft: "d2", opened: "a-2", saved: "saved" })
    expect(t.count("mail.draft.discard")).toBe(0)
  })

  it.each([false, true])("keeps the opened revision on a fresh desk after a failed send (compact: %s)", async (more) => {
    const saved = compose({ draft: "d1", opened: "a-1" })
    const t = await stuck("failed", more ? { more, compose: undefined } : { compose: saved })
    t.desk.reopen("k1")
    if (more) {
      t.say({ type: "mail.outbox.item", id: t.last("mail.outbox.item").id, item: { ...t.item, more: undefined, compose: saved } })
      await flush()
    }
    const composer = Object.values(t.desk.snapshot().composers)[0]
    expect(composer.key).not.toBe("k1")
    expect(composeOf(composer)).toMatchObject({ draft: "d1", opened: "a-1" })
  })

  it.each([false, true])("retires the prior Check Sent action and progress notice (error: %s)", async (error) => {
    const t = await stuck("sending")
    const item = { ...t.item, state: "unsure" as const }
    t.say({ type: "mail.outbox", items: [item] })
    await flush()
    const notice = vi.mocked(toast.error).mock.lastCall![1]!
    const action = notice.action as unknown as { onClick: (event: Event) => void }
    action.onClick(new Event("click", { cancelable: true }))
    const check = t.last("mail.outbox")
    expect(check.check).toBe("k1")
    const progress = vi.mocked(toast).mock.lastCall![1]!
    expect(toast.dismiss).toHaveBeenCalledWith(notice.id)
    if (error) t.say({ type: "error", id: check.id, error: "Unavailable" })
    else t.say({ type: "mail.outbox", id: check.id, checked: "k1", items: [item] })
    await flush()
    const result = vi.mocked(toast.error).mock.lastCall![1]!
    expect(new Set([notice.id, progress.id, result.id]).size).toBe(3)
    expect(toast.dismiss).toHaveBeenCalledWith(progress.id)
    action.onClick(new Event("click", { cancelable: true }))
    expect(t.count("mail.outbox")).toBe(2)
    expect(t.count("mail.send")).toBe(0)
  })

  it("keeps a fast confirmation when Check Sent is clicked in the notification", async () => {
    const t = await stuck("sending")
    void t.desk.loadOutbox()
    t.say({ type: "mail.outbox", id: t.last("mail.outbox").id, items: [{ ...t.item, state: "unsure" }] })
    await flush()
    const [title, notice] = vi.mocked(toast.error).mock.lastCall!
    expect(title).toBe("Delivery unconfirmed")
    const action = notice!.action as unknown as { label: string; onClick: (event: Event) => void }
    expect(action.label).toBe("Check Sent")
    const click = new Event("click", { cancelable: true })
    action.onClick(click)
    if (!click.defaultPrevented) setTimeout(() => toast.dismiss(notice!.id), 200)
    const check = t.last("mail.outbox")
    expect(check.check).toBe("k1")
    t.say({ type: "mail.outbox", id: check.id, checked: "k1", items: [{ ...t.item, state: "sent", compose: undefined }] })
    await flush()
    const [result, options] = vi.mocked(toast).mock.lastCall!
    expect(result).toBe("Sent")
    await vi.advanceTimersByTimeAsync(201)
    expect(toast.dismiss).not.toHaveBeenCalledWith(options!.id)
    expect(t.count("mail.send")).toBe(0)
  })

  it("Check Sent keeps the original review after the conversation is reopened", async () => {
    const original = compose({ thread: "a", shown: ["a-1"] })
    const t = await stuck("unsure", { thread: "a", compose: original })
    await t.open([row("a", 1)])
    t.desk.go({ account: "work", id: "a" })
    const read = thread("a")
    t.say({ type: "mail.thread", id: t.last("mail.thread").id, thread: { ...read, seen: ["a-1", "a-2"], messages: [...read.messages, { ...read.messages[0], id: "a-2", text: "And now?" }] } })
    await flush()
    expect(t.desk.threadOf({ account: "work", id: "a" }).thread?.seen).toEqual(["a-1", "a-2"])
    void t.desk.checkSent("k1")
    const request = t.last("mail.outbox")
    expect(request).toEqual({ type: "mail.outbox", id: request.id, check: "k1" })
    t.say({ type: "mail.outbox", id: request.id, checked: "k1", items: [t.item] })
    await flush()
    expect(t.desk.snapshot().outbox[0].compose?.shown).toEqual(["a-1"])
    expect(t.count("mail.send")).toBe(0)
  })

  it("does not open an editable original when the only files are in Gmail", async () => {
    const saved = compose({ thread: "a", shown: ["a-1"], draft: "d1", draft_files: true })
    const t = await stuck("unsure", { thread: "a", compose: saved })
    t.desk.reopen("k1")
    await vi.advanceTimersByTimeAsync(10_000)
    expect(t.sent.filter(({ type }) => type === "mail.draft.save" || type === "mail.draft.discard")).toEqual([])
    expect(t.desk.snapshot().composers).toEqual({})
    expect(t.desk.snapshot().outbox).toEqual([t.item])
    expect(t.count("mail.outbox.clear") + t.count("mail.submit") + t.count("mail.send")).toBe(0)
  })

  it("saves a new copy, not the original draft, after the debounce", async () => {
    const saved = compose({ thread: "a", shown: ["a-1"], draft: "d1", opened: "old", base: 23 })
    const t = await stuck("unsure", { thread: "a", compose: saved })
    const next = t.desk.reopen("k1")!
    await vi.advanceTimersByTimeAsync(1_500)
    const request = t.last("mail.draft.save")
    expect(request.compose).toMatchObject({ key: next, text: saved.text, thread: "a" })
    expect(request.compose.draft).toBeUndefined()
    expect(request.compose.opened).toBeUndefined()
    expect(request.base).toBeUndefined()
    expect(request.replaces).toBeUndefined()
    expect(t.count("mail.draft.discard") + t.count("mail.submit")).toBe(0)
  })

  it.each(["debounce", "close", "restart", "compact"])("starts an independent text draft only by choice: %s", async (when) => {
    const words = new Words()
    const t = setup(["work"], words)
    const saved = compose({ thread: "a", draft: "d1", draft_files: true, base: 7, shown: ["a-1"] })
    const item: MailOut = { key: saved.key, account: saved.account, state: "unsure", thread: saved.thread, to: saved.to, at: NOW, subject: saved.subject, compose: saved }
    void t.desk.loadOutbox()
    t.say({ type: "mail.outbox", id: t.last("mail.outbox").id, items: [when === "compact" ? { ...item, more: true, compose: undefined } : item] })
    await flush()
    if (when === "compact") {
      t.desk.reopen(saved.key)
      t.say({ type: "mail.outbox.item", id: t.last("mail.outbox.item").id, item })
      await flush()
    }
    await vi.advanceTimersByTimeAsync(2_000)
    expect(t.count("mail.draft.save") + t.count("mail.outbox.clear")).toBe(0)
    const key = t.desk.reopen(saved.key, t.desk.snapshot().outbox[0].compose)!
    expect(key).not.toBe(saved.key)
    const writer = t.desk.snapshot().composers[key]
    expect(writer.text).toBe(saved.text)
    expect(writer.kept ?? writer.draft ?? writer.opened ?? writer.base).toBeUndefined()
    expect(t.count("mail.outbox.clear")).toBe(1)
    if (when === "close") t.desk.close(key)
    if (when === "restart") t.desk.dispose()
    const next = when === "restart" ? setup(["work"], words) : t
    await vi.advanceTimersByTimeAsync(2_000)
    expect(next.count("mail.draft.save")).toBe(1)
    const request = next.last("mail.draft.save")
    expect(request.compose).toEqual({ key, account: "work", to: saved.to, subject: saved.subject, text: saved.text, thread: "a" })
    expect(request.base ?? request.replaces).toBeUndefined()
    next.say({ type: "mail.draft", id: request.id, draft: "copy", version: 10 })
    await flush()
    if (when !== "close") {
      next.desk.composer(key, { touched: true, text: "My edits" })
      await vi.advanceTimersByTimeAsync(1_500)
      expect(next.last("mail.draft.save").compose).toMatchObject({ key, draft: "copy", text: "My edits" })
      expect(next.count("mail.draft.save")).toBe(2)
    }
    for (const desk of new Set([t, next])) expect(desk.count("mail.draft.discard") + desk.count("mail.submit") + desk.count("mail.send")).toBe(0)
  })

  it("checks an unsure key once without sending or clearing, even with an older brain", async () => {
    const t = await stuck("unsure")
    t.desk.sendAgain("k1")
    void t.desk.checkSent("k1")
    void t.desk.checkSent("k1")
    expect(t.count("mail.outbox")).toBe(2)
    const request = t.last("mail.outbox")
    expect(request).toEqual({ type: "mail.outbox", id: request.id, check: "k1" })
    t.say({ type: "mail.outbox", id: request.id, items: [t.item] })
    await flush()
    expect(toast.error).toHaveBeenCalledWith("Delivery unconfirmed", expect.objectContaining({ description: expect.stringContaining("Check Sent in Gmail") }))
    expect(t.desk.snapshot().outbox).toEqual([t.item])
    void t.desk.checkSent("k1")
    t.say({ type: "mail.outbox", id: t.last("mail.outbox").id, checked: "k1", items: [t.item] })
    await flush()
    expect(toast.error).toHaveBeenCalledWith("Delivery unconfirmed", expect.objectContaining({ description: expect.stringContaining("Nothing was resent") }))
    expect(t.desk.snapshot().outbox).toEqual([t.item])
    void t.desk.checkSent("k1")
    t.say({ type: "mail.outbox", id: t.last("mail.outbox").id, checked: "k1", items: [{ ...t.item, state: "sent", compose: undefined }] })
    await flush()
    expect(t.desk.snapshot().outbox).toMatchObject([{ key: "k1", state: "sent" }])
    t.desk.sendAgain("k1")
    expect(t.count("mail.send")).toBe(0)
    expect(t.count("mail.outbox.clear")).toBe(0)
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
    void t.desk.checkSent("k1")
    t.say({ type: "error", id: t.last("mail.outbox").id, error: "Gmail didn't answer" })
    await flush()
    expect(t.count("mail.send")).toBe(0)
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
  expect(sent).toHaveLength(19)
  expect(sent).toContain("mail.label")
  expect(sent.filter((type) => !set("toBrain").has(type))).toEqual([])
  expect([...set("loads")].filter((type) => type.startsWith("mail.")).sort()).toEqual(["mail.accounts", "mail.body", "mail.file", "mail.list", "mail.outbox", "mail.thread"])
})

describe("chip and picker label writes", () => {
  const labelled = async (owner?: string | null) => {
    const t = setup(["work"])
    const account = "work", address = "work@example.com", label = "Label_1", other = "Label_2"
    const labels = [{ id: label, name: "Trips", kind: "user" as const }, { id: other, name: "Plans", kind: "user" as const }]
    const countRead = () => {
      const request = t.desk.accounts(true)
      const { id } = t.last("mail.accounts")
      return async (labelsFor: string | null = address, unread = 7) => {
        t.say({ type: "mail.accounts", id, accounts: [{ key: account, labelsFor, labels: labels.map((item) => ({ ...item, unread })) }] })
        await request
      }
    }
    const read = (labelsFor?: string | null, unread?: number) => countRead()(labelsFor, unread)
    await read(owner)
    await t.open([row("a", 1, { labels: ["INBOX", label] })])
    const has = (target = label) => t.desk.row("work:a")?.labels.includes(target)
    const chip = (target = label, on = false) => t.desk.change([t.desk.row("work:a")!], { label: target, on }, { undo: false })
    const picker = (kind: "apply" | "remove", target = label) => t.desk.editLabel(account, address, {
      kind, label: target, before: labels.find((entry) => entry.id === target)!.name, threads: ["a"],
    })
    const place = { account, id: "a" }
    const openThread = async () => {
      const pending = t.desk.thread(account, place.id)
      const cached = thread(place.id, account)
      t.say({ type: "mail.thread", id: t.last("mail.thread").id, thread: { ...cached, labels: [...cached.labels, label] } })
      await pending
    }
    const inThread = () => t.desk.threadOf(place).thread?.labels.includes(label)
    return { ...t, read, countRead, has, chip, picker, label, other, openThread, inThread }
  }

  it.each([true, false])("does not send Apply while the same chip removal is pending (confirmed: %s)", async (confirmed) => {
    const t = await labelled()
    const remove = t.chip()
    await flush()
    const old = t.last("mail.change").id
    expect(t.has()).toBe(false)
    await expect(t.picker("apply")).rejects.toThrow("Wait for the other label change")
    expect(t.count("mail.label")).toBe(0)
    const unrelated = t.picker("apply", t.other)
    t.say({ type: "mail.labelled", id: t.last("mail.label").id, label: t.other, done: ["a"] })
    await expect(unrelated).resolves.toBe(1)
    t.say({ type: "mail.changed", id: old, done: confirmed ? ["a"] : [], failed: confirmed ? [] : [{ thread: "a", error: "Denied" }] })
    await remove
    expect(t.has()).toBe(!confirmed)
    expect(t.has(t.other)).toBe(true)
    const apply = t.picker("apply")
    t.say({ type: "mail.labelled", id: t.last("mail.label").id, label: t.label, done: ["a"] })
    await expect(apply).resolves.toBe(1)
    expect(t.has()).toBe(true)
    expect(t.desk.snapshot().list.rows[0].labels).toContain(t.label)
    expect(t.count("mail.change")).toBe(1)
    expect(t.count("mail.label")).toBe(2)
  })

  it.each([true, false])("does not project a chip while the same picker write is pending (confirmed: %s)", async (confirmed) => {
    const t = await labelled()
    const remove = t.picker("remove")
    const id = t.last("mail.label").id
    await expect(t.chip()).resolves.toEqual({ done: [], failed: ["work:a"] })
    expect(t.has()).toBe(true)
    expect(t.count("mail.change")).toBe(0)
    const unrelated = t.chip(t.other, true)
    await flush()
    t.say({ type: "mail.changed", id: t.last("mail.change").id, done: ["a"], failed: [] })
    await unrelated
    if (confirmed) {
      t.say({ type: "mail.labelled", id, label: t.label, done: ["a"] })
      await expect(remove).resolves.toBe(1)
    } else {
      t.say({ type: "error", id, error: "Denied" })
      await expect(remove).rejects.toThrow("Denied")
    }
    expect(t.has()).toBe(!confirmed)
    expect(t.has(t.other)).toBe(true)
    expect(t.count("mail.change")).toBe(1)
    expect(t.count("mail.label")).toBe(1)
  })

  it.each([false, true])("drops a chip and its unread adjustment on a newly verified profile (known before: %s)", async (known) => {
    const t = await labelled(known ? undefined : null)
    await t.openThread()
    const remove = t.chip()
    await flush()
    const id = t.last("mail.change").id
    expect(t.has()).toBe(false)
    expect(t.desk.unread(t.label, "work")).toBe(known ? 6 : 7)
    await t.read("replacement@example.com")
    expect(t.has()).toBe(true)
    expect(t.desk.snapshot().list.rows[0].labels).toContain(t.label)
    expect(t.inThread()).toBe(true)
    expect(t.desk.unread(t.label, "work")).toBe(7)
    expect(toast.error).toHaveBeenCalledWith("Couldn’t verify the label change. Check Labels before trying again.", { id: "mail-undo" })
    await expect(t.picker("apply")).rejects.toThrow("Reopen Labels")
    if (known) await t.read()
    expect(t.desk.unread(t.label, "work")).toBe(7)
    t.say({ type: "mail.changed", id, done: ["a"], failed: [] })
    await expect(remove).resolves.toEqual({ done: [], failed: ["work:a"] })
    expect(t.has()).toBe(true)
    expect(t.inThread()).toBe(true)
    expect(t.desk.unread(t.label, "work")).toBe(7)
    expect(t.count("mail.label")).toBe(0)
    expect(t.count("mail.change")).toBe(1)
  })

  it.each([false, true])("does not keep a settled chip adjustment after a profile changes (known before: %s)", async (known) => {
    const t = await labelled(known ? undefined : null)
    const remove = t.chip()
    await flush()
    const count = t.countRead()
    t.say({ type: "mail.changed", id: t.last("mail.change").id, done: ["a"], failed: [] })
    await expect(remove).resolves.toEqual({ done: ["work:a"], failed: [] })
    expect(t.desk.unread(t.label, "work")).toBe(known ? 6 : 7)
    await count("replacement@example.com")
    expect(t.desk.unread(t.label, "work")).toBe(7)
    await t.read(undefined, 9)
    expect(t.desk.unread(t.label, "work")).toBe(9)
    expect(t.count("mail.change")).toBe(1)
  })

  it.each([false, true])("only corrects a stale account count from the same verified profile (verified: %s)", async (verified) => {
    const t = await labelled()
    const remove = t.chip()
    await flush()
    const stale = t.countRead()
    t.say({ type: "mail.changed", id: t.last("mail.change").id, done: ["a"], failed: [] })
    await expect(remove).resolves.toEqual({ done: ["work:a"], failed: [] })
    await stale(verified ? undefined : null)
    expect(t.desk.unread(t.label, "work")).toBe(verified ? 6 : 7)
    await t.read(undefined, 6)
    expect(t.desk.unread(t.label, "work")).toBe(6)
    expect(t.count("mail.change")).toBe(1)
  })

  it("recovers a legitimate chip write when the same verified profile returns", async () => {
    const t = await labelled()
    await t.openThread()
    const remove = t.chip()
    await flush()
    const id = t.last("mail.change").id
    await t.read(null)
    expect(t.desk.unread(t.label, "work")).toBe(7)
    await t.read()
    expect(t.has()).toBe(false)
    expect(t.desk.unread(t.label, "work")).toBe(6)
    t.say({ type: "mail.changed", id, done: ["a"], failed: [] })
    await expect(remove).resolves.toEqual({ done: ["work:a"], failed: [] })
    expect(t.has()).toBe(false)
    expect(t.inThread()).toBe(false)
    await t.read(undefined, 6)
    expect(t.desk.unread(t.label, "work")).toBe(6)
    expect(toast.error).not.toHaveBeenCalled()
    expect(t.count("mail.change")).toBe(1)
  })
})

describe("label receipts during a profile outage", () => {
  const overlap = async (tagged: boolean | ((id: string) => boolean)) => {
    const t = setup(["work"])
    const account = "work"
    const address = "work@example.com"
    const label = "Label_1"
    const read = (labelsFor: string | null, name = "Travel", created = false) => {
      t.say({ type: "mail.accounts", id: t.last("mail.accounts").id, accounts: [{ key: account, labelsFor, labels: [
        { id: label, name, kind: "user" }, ...(created ? [{ id: "Label_2", name: "Plans", kind: "user" as const }] : []),
      ] }] })
    }
    const initial = t.desk.accounts(true)
    read(address, "Trips")
    await initial
    const initialRows = typeof tagged === "function" ? ["a", "b", "c"] : ["a", "b"]
    await t.open(initialRows.map((id) => row(id, 1, { labels: (typeof tagged === "function" ? tagged(id) : tagged) ? ["INBOX", label] : ["INBOX"] })))
    const rename = t.desk.editLabel(account, address, { kind: "rename", label, before: "Trips", name: "Travel" })
    t.say({ type: "mail.labelled", id: t.last("mail.label").id, label, done: [] })
    await rename
    return { ...t, account, address, label, read }
  }

  it.each(["create", "apply", "remove", "rename"] as const)("keeps the %s outcome but waits for its mailbox to update rows", async (kind) => {
    const t = await overlap(kind === "remove")
    const { label, account, address } = t
    const threads = ["a", "b"]
    const target = kind === "create" ? "Label_2" : label
    const result = t.desk.editLabel(account, address, kind === "create" ? { kind, name: "Plans", threads }
      : kind === "rename" ? { kind, label, before: "Travel", name: "Plans" } : { kind, label, before: "Travel", threads })
    const older = t.last("mail.accounts")
    t.read(null)
    await flush()
    expect(t.desk.snapshot().accounts?.[0].labelsFor).toBeNull()
    t.say({ type: "mail.labelled", id: t.last("mail.label").id, label: target, done: kind === "rename" ? [] : ["a"] })
    await expect(result).resolves.toBe(kind === "rename" ? 0 : 1)
    expect(t.last("mail.accounts").id).not.toBe(older.id)
    const tagged = (id: string) => t.desk.row(account + ":" + id)?.labels.includes(target)
    expect(tagged("a")).toBe(kind === "remove")
    t.read(null)
    await flush()
    expect(tagged("a")).toBe(kind === "remove")
    const healthy = t.desk.accounts(true)
    t.read(address, kind === "rename" ? "Plans" : "Travel", kind === "create")
    await healthy
    expect(t.desk.labelName(account, target)).toBe(kind === "rename" || kind === "create" ? "Plans" : "Travel")
    expect(tagged("a")).toBe(kind === "apply" || kind === "create")
    expect(tagged("b")).toBe(kind === "remove")
    expect(t.count("mail.label")).toBe(2)
  })

  it.each([
    { kind: "apply", confirmed: true }, { kind: "remove", confirmed: true },
    { kind: "apply", confirmed: false }, { kind: "remove", confirmed: false },
  ] as const)("defers the older partial $kind without undoing a newer change (confirmed: $confirmed)", async ({ kind, confirmed }) => {
    const on = kind === "apply"
    const t = await overlap((id) => id === "a" ? on : !on)
    const { label, account, address } = t
    const original = t.desk.editLabel(account, address, { kind, label, before: "Travel", threads: ["a", "b", "c"] })
    t.read(null)
    await flush()
    t.say({ type: "mail.labelled", id: t.last("mail.label").id, label, done: ["a", "b"] })
    await expect(original).resolves.toBe(2)
    const change = async (id: string, target: string, keep: boolean, ok = true) => {
      const result = t.desk.change([t.desk.row(account + ":" + id)!], { label: target, on: keep }, { undo: false })
      await flush()
      t.say({ type: "mail.changed", id: t.last("mail.change").id, done: ok ? [id] : [], failed: ok ? [] : [{ thread: id, error: "Busy" }] })
      await result
    }
    await change("a", label, !on, confirmed)
    await change("b", "Label_other", true)
    t.read(address)
    await flush()
    const tagged = (id: string, target = label) => t.desk.row(account + ":" + id)?.labels.includes(target)
    expect(tagged("a")).toBe(confirmed ? !on : on)
    expect(tagged("b")).toBe(on)
    expect(tagged("b", "Label_other")).toBe(true)
    expect(tagged("c")).toBe(!on)
    expect(t.count("mail.label")).toBe(2)
    expect(t.count("mail.change")).toBe(2)
  })

  it.each(["before receipt", "after receipt", "lost receipt"])("does not project a partial create across a changed profile or missing receipt (%s)", async (when) => {
    const t = await overlap(false)
    const created = t.desk.editLabel(t.account, t.address, { kind: "create", name: "Plans", threads: ["a", "b"] })
    const id = t.last("mail.label").id
    t.read(when === "before receipt" ? "other@example.com" : null)
    await flush()
    if (when === "lost receipt") {
      t.say({ type: "error", id, error: "Unconfirmed" })
      await expect(created).rejects.toThrow("Unconfirmed")
    } else {
      t.say({ type: "mail.labelled", id, label: "Label_2", done: ["a"] })
      if (when === "before receipt") await expect(created).rejects.toThrow("Mailbox changed")
      else await expect(created).resolves.toBe(1)
    }
    if (when !== "before receipt") {
      t.read(when === "after receipt" ? "other@example.com" : t.address, "Travel", true)
      await flush()
    }
    const restored = t.desk.accounts(true)
    t.read(t.address, "Travel", true)
    await restored
    expect(t.desk.row("work:a")?.labels).toEqual(["INBOX"])
    expect(t.count("mail.label")).toBe(2)
  })
})

describe("label deletion", () => {
  it.each([
    { search: false, order: "read first" }, { search: true, order: "read first" },
    { search: false, order: "receipt first" }, { search: true, order: "receipt first" },
    { search: true, order: "both lost" }, { search: false, order: "reverse writes" },
    { search: true, order: "incomplete" }, { search: false, order: "different profile" },
  ])("keeps each delete's receipt and verification separate (%o)", async ({ search, order }) => {
    const t = setup(["work"])
    const account = "work"
    const address = "work@example.com"
    const [a, b] = ["Label_A", "Label_B"]
    const labels = [a, b].map((id) => ({ id, name: id, kind: "user" as const }))
    const load = t.desk.accounts(true)
    t.say({ type: "mail.accounts", id: t.last("mail.accounts").id, accounts: [{ key: account, labelsFor: address, labels }] })
    await load
    t.desk.open({ label: a }, account)
    if (search) t.desk.search("trip", true)
    const start = (label: string) => {
      const result = t.desk.editLabel(account, address, { kind: "delete", label, before: label })
      const { id } = t.last("mail.label")
      return {
        lost: async () => {
          t.say({ type: "error", id, error: "Gmail didn’t confirm the change." })
          await expect(result).rejects.toThrow()
        },
        confirm: async () => {
          t.say({ type: "mail.labelled", id, label, done: [] })
          await expect(result).resolves.toBe(0)
        },
      }
    }
    const first = start(a)
    const reverse = order === "reverse writes"
    const second = reverse ? start(b) : undefined
    if (second) await second.confirm()
    await first.lost()
    const read = t.last("mail.accounts")
    expect(read.checks).toEqual([{ account, label: a }])
    const other = second ?? start(b)
    const proof = async () => {
      t.say({ type: "mail.accounts", id: read.id, accounts: [{ key: account, labelsFor: address, labels: second ? [] : [labels[1]], absentLabels: [a] }] })
      await flush()
    }
    if (order === "read first" || second) await proof()
    if (!second) {
      if (order === "both lost") await other.lost()
      else await other.confirm()
      const latest = t.last("mail.accounts")
      const unresolved = order === "read first" ? [] : order === "both lost" ? [a, b] : [a]
      expect(latest.checks).toEqual(unresolved.length ? unresolved.map((label) => ({ account, label })) : undefined)
      if (order !== "read first") await proof()
      t.say({ type: "mail.accounts", id: latest.id, accounts: [{ key: account, labels: [],
        labelsFor: order === "different profile" ? "new@example.com" : address,
        absentLabels: order === "incomplete" ? undefined : unresolved }] })
      await flush()
    }
    if (search) {
      expect(t.desk.snapshot().list.view).toEqual({ query: "trip" })
      t.desk.search("")
    }
    const stay = order === "incomplete" || order === "different profile"
    expect(t.desk.snapshot().list.view).toEqual({ label: stay ? a : "INBOX" })
    expect(t.desk.snapshot().list.account).toBe(stay ? account : undefined)
    expect(t.count("mail.label")).toBe(2)
  })

  const overlap = async (search: boolean) => {
    const t = setup()
    const label = "Label_1"
    const account = "work"
    const address = "work@example.com"
    const labels = [{ id: label, name: "Trips", kind: "user" as const }]
    const read = (labelsFor: string | null, absent = false) => {
      t.say({ type: "mail.accounts", id: t.last("mail.accounts").id, accounts: [
        { key: account, labelsFor, labels: absent ? [] : labels, ...(absent && { absentLabels: [label] }) },
      ] })
    }
    const answer = () => t.say({ type: "mail.labelled", id: t.last("mail.label").id, label, done: [] })
    const initial = t.desk.accounts(true)
    read(address)
    await initial
    t.desk.open({ label }, account)
    const rename = t.desk.editLabel(account, address, { kind: "rename", label, before: "Trips", name: "Travel" })
    answer()
    await rename
    expect(t.desk.labelName(account, label)).toBe("Travel")
    if (search) t.desk.search("travel", true)
    const deleted = t.desk.editLabel(account, address, { kind: "delete", label, before: "Travel" })
    expect(t.last("mail.accounts").checks).toBeUndefined()
    read(null)
    await flush()
    expect(t.desk.snapshot().accounts?.[0].labelsFor).toBeNull()
    return { ...t, label, account, address, answer, deleted, read }
  }

  it.each([
    { search: false, receipt: true }, { search: true, receipt: true },
    { search: false, receipt: false }, { search: true, receipt: false },
  ])("recovers after a rename refresh loses the profile during Delete (%o)", async ({ search, receipt }) => {
    const t = await overlap(search)
    if (receipt) {
      t.answer()
      await expect(t.deleted).resolves.toBe(0)
    } else {
      const failed = expect(t.deleted).rejects.toThrow("Gmail didn't answer")
      await vi.advanceTimersByTimeAsync(50_000)
      await failed
    }
    expect(t.last("mail.accounts").checks).toEqual([{ account: t.account, label: t.label }])
    t.read(null, true)
    await flush()
    expect(t.desk.snapshot().list.view).toEqual(search ? { query: "travel" } : { label: t.label })
    const healthy = t.desk.accounts(true)
    expect(t.last("mail.accounts").checks).toEqual([{ account: t.account, label: t.label }])
    t.read(t.address, true)
    await healthy
    if (search) {
      expect(t.desk.snapshot().list.view).toEqual({ query: "travel" })
      t.desk.search("")
    }
    expect(t.desk.snapshot().list.view).toEqual({ label: "INBOX" })
    expect(t.desk.snapshot().list.account).toBeUndefined()
    expect(t.count("mail.label")).toBe(2)
  })

  it("does not reconcile an old delete after a mailbox stops and reconnects", async () => {
    const t = await overlap(true)
    const stopped = gmail("work", "home")
    stopped.accounts![0].status = "needs_auth"
    t.sync({ apps: [stopped] })
    t.sync({ apps: [gmail("work", "home")] })
    t.read(t.address)
    await flush()
    const failed = expect(t.deleted).rejects.toThrow()
    t.answer()
    await failed
    t.desk.open({ label: t.label }, t.account)
    const healthy = t.desk.accounts(true)
    expect(t.last("mail.accounts").checks).toBeUndefined()
    t.read(t.address, true)
    await healthy
    expect(t.desk.snapshot().list.view).toEqual({ label: t.label })
    expect(t.count("mail.label")).toBe(2)
  })

  it.each(["profile", "owner", "account"])("drops in-flight recovery across a change of %s", async (change) => {
    const t = await overlap(false)
    const failed = expect(t.deleted).rejects.toThrow()
    if (change === "profile") {
      const replacement = t.desk.accounts(true)
      t.read("replacement@example.com", true)
      await replacement
      const original = t.desk.accounts(true)
      t.read(t.address)
      await original
      t.answer()
    } else if (change === "owner") {
      t.desk.clear()
      t.sync({ settings: { account_key: "replacement" } as never })
    } else {
      t.sync({ apps: [gmail("home")] })
      t.sync({ apps: [gmail("work", "home")] })
    }
    await failed
    t.desk.open({ label: t.label }, t.account)
    const healthy = t.desk.accounts(true)
    expect(t.last("mail.accounts").checks).toBeUndefined()
    t.read(t.address, true)
    await healthy
    expect(t.desk.snapshot().list.view).toEqual({ label: t.label })
    expect(t.count("mail.label")).toBe(2)
  })

  it.each([
    { search: false, folder: "work", evidence: "absent", back: "INBOX" },
    { search: true, folder: "work", evidence: "absent", back: "INBOX" },
    { search: true, folder: "home", evidence: "absent", back: "Label_1" },
    { search: false, folder: "work", evidence: "unknown", back: "Label_1" },
    { search: true, folder: "work", evidence: "changed", back: "Label_1" },
    { search: false, folder: "work", evidence: "error", back: "Label_1" },
  ])("checks a lost delete without repeating it (%o)", async ({ search, folder, evidence, back }) => {
    const t = setup()
    const label = "Label_1"
    const labelsFor = "work@example.com"
    const labels = [{ id: label, name: "Trips", kind: "user" as const }]
    const home = { key: "home", labelsFor: "home@example.com", labels }
    const pending = t.desk.accounts(true)
    t.say({ type: "mail.accounts", id: t.last("mail.accounts").id, accounts: [{ key: "work", labelsFor, labels }, home] })
    await pending
    t.desk.open({ label }, folder)
    if (search) t.desk.search("trip", true)
    const deleted = t.desk.editLabel("work", labelsFor, { kind: "delete", label, before: "Trips" })
    const failed = expect(deleted).rejects.toThrow("Gmail didn't answer")
    await vi.advanceTimersByTimeAsync(50_000)
    await failed
    const request = t.last("mail.accounts")
    expect(request.checks).toEqual([{ account: "work", label }])
    t.say({ type: "mail.accounts", id: request.id, accounts: [
      { key: "work", labels: [], labelsFor: evidence === "changed" ? "new@example.com" : labelsFor,
        absentLabels: evidence === "unknown" ? undefined : [label], error: evidence === "error" ? "Unavailable" : undefined },
      evidence === "unknown" ? { ...home, labels: [], absentLabels: [label] } : home,
    ] })
    await flush()
    if (search) {
      expect(t.desk.snapshot().list.view).toEqual({ query: "trip" })
      t.desk.search("")
    }
    expect(t.desk.snapshot().list.view).toEqual({ label: back })
    expect(t.desk.snapshot().list.account).toBe(back === "INBOX" ? undefined : folder)
    expect(t.count("mail.label")).toBe(1)
  })

  it.each([
    { search: false, folder: "work", selected: undefined, back: undefined },
    { search: true, folder: "work", selected: undefined, back: undefined },
    { search: true, folder: "work", selected: "work", back: "work" },
    { search: true, folder: "home", selected: undefined, back: "home" },
    { search: false, folder: "home", selected: undefined, back: "home" },
  ])("returns to the selected Inbox only for the deleted folder (%o)", async ({ search, folder, selected, back }) => {
    const t = setup()
    const pending = t.desk.accounts(true)
    const label = "Label_1"
    t.say({ type: "mail.accounts", id: t.last("mail.accounts").id, accounts: ["work", "home"].map((key) => ({
      key, labelsFor: key + "@example.com", labels: [{ id: label, name: "Trips", kind: "user" as const }],
    })) })
    await pending
    if (selected) t.desk.pick(selected)
    t.desk.open({ label }, folder)
    if (search) t.desk.search("trip", true)
    const deleted = t.desk.editLabel("work", "work@example.com", { kind: "delete", label, before: "Trips" })
    t.say({ type: "mail.labelled", id: t.last("mail.label").id, label, done: [] })
    await deleted
    if (search) {
      expect(t.desk.snapshot().list.view).toEqual({ query: "trip" })
      t.desk.search("")
    }
    expect(t.desk.snapshot().mailbox).toBe(selected)
    expect(t.desk.snapshot().list.account).toBe(back)
    expect(t.desk.snapshot().list.view).toEqual({ label: folder === "work" ? "INBOX" : label })
    expect(t.desk.labelName("home", label)).toBe("Trips")
    expect(t.desk.labelName("work", label)).toBeUndefined()
  })
})

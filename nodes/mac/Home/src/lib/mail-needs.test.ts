import { beforeEach, expect, test } from "vitest"
import type { FeedItem, MailRow as HomeMailRow } from "@/bridge/types"
import type { MailRow, MailSort } from "./mail"
import { fallbackReady, MAIL_FALLBACK_MS, resetMailFallback } from "./mail-fallback"
import { inShort, mailNeedsHim, needsHim, unanswered, unansweredAt } from "./mail-needs"

const now = new Date(2026, 11, 15, 10).getTime()
const DAY = 86_400_000
const row = (id: string, name: string, sort: MailSort | undefined, days = 0): MailRow => ({
  id, account: "a", subject: id, people: [{ name, email: id + "@example.com" }], snippet: "", at: now - days * DAY, unread: true, starred: false, labels: ["INBOX"], messages: [id], sort,
})
const ids = (rows: MailRow[]) => rows.map((one) => one.id)

beforeEach(resetMailFallback)

test("by the rules alone: what's due soon, then people he hasn't answered, then what's due later", () => {
  const { all } = needsHim([
    row("maya", "Maya Ortiz", { kind: "person", matters: true }),
    row("old", "Old Friend", { kind: "person", matters: true }, 9),
    row("answered", "Sam Lee", { kind: "person", matters: false, reply: "no" }),
    row("unknown", "Dana Whitfield", { kind: "person" }),
    row("later", "Water Works", { kind: "bill", matters: true, reply: "no", due: now + 9 * DAY }),
    row("soon", "Bay Power", { kind: "bill", matters: true, reply: "no", due: now + 2 * DAY }),
    row("past", "Gas Co", { kind: "bill", matters: true, reply: "no", due: now - 2 * DAY }),
    row("undated", "Repo Host", { kind: "bill", matters: true, reply: "no" }),
    row("settled", "Phone Co", { kind: "bill", matters: true, reply: "no", due: now - 20 * DAY }, 30),
    row("far", "Harbor Air", { kind: "travel", matters: true, reply: "no", due: now + 12 * DAY }),
    row("parcel", "Parcel Post", { kind: "delivery", matters: true, reply: "no", due: now + DAY }),
    row("code", "Bank", { kind: "notification", matters: false, reply: "no" }),
  ], now)
  expect(ids(all)).toEqual(["soon", "later", "past", "undated"])
})

test("an unjudged person waits for Remy, then falls back after the grace period", () => {
  const maya = row("maya", "Maya Ortiz", { kind: "person", matters: true })
  expect(ids(needsHim([maya], now).all)).toEqual([])
  expect(ids(needsHim([maya], now + MAIL_FALLBACK_MS).all)).toEqual(["maya"])
})

test("until Remy has read it, only what a person wrote him this week waits for an answer, whatever tab Gmail put it in", () => {
  const person = { kind: "person", matters: true } as const
  const rows = [
    row("maya", "Maya Ortiz", person, 6),
    row("sam", "Sam Lee", person, 9),
    row("dentist", "Dr. Amari's office", { kind: "appointment", matters: true }),
    { ...row("nina", "Nina Park", person), labels: ["INBOX", "CATEGORY_PROMOTIONS"] },
    { ...row("plumber", "Joe Reyes", person), labels: ["INBOX", "CATEGORY_UPDATES"] },
    row("party", "Ana Ruiz", { kind: "invite", matters: true }),
    { ...row("moved", "Nina Park", { kind: "appointment", matters: true }), subject: "Can we move our appointment?" },
  ]
  const waiting = (all: MailRow[]) => ids(all.filter((one) => unansweredAt(one, now, true)))
  expect(waiting(rows)).toEqual(["maya", "nina", "plumber", "party", "moved"])
  expect(waiting(rows.map((one) => ({ ...one, sort: { ...one.sort!, reply: "yes" } })))).toEqual(["maya", "sam", "dentist", "nina", "plumber", "party", "moved"])
})

test("a promotion, a newsletter or a cold pitch never needs him, whatever it's said to be", () => {
  const loud = { matters: true, reply: "yes", due: now + DAY } as const
  expect(needsHim([row("p", "Deals", { kind: "promotion", ...loud }), row("n", "Ledger", { kind: "newsletter", ...loud }), row("o", "Rowan", { kind: "outreach", ...loud }), row("w", "Rowan", { kind: "outreach", matters: true }), row("none", "x", undefined)], now).all).toEqual([])
})

test("once Remy has read a person's mail, only what wants an answer waits for one", () => {
  expect((["yes", "no", "maybe"] as const).filter((reply) => unanswered(row("m", "Maya", { kind: "person", matters: true, reply })))).toEqual(["yes"])
})

test("Home counts an email only after Remy judged it, or after the fallback grace", () => {
  const item: FeedItem = { id: "gmail:a:maya", app: "gmail", kind: "reply", title: "Hi", at: now, reply_expected: null }
  const mail: HomeMailRow[] = [{ ...item, mail_kind: "person", matters: true }]
  expect(mailNeedsHim(item, mail, now)).toBe(false)
  expect(mailNeedsHim(item, mail, now + MAIL_FALLBACK_MS)).toBe(true)
  expect(mailNeedsHim(item, [{ ...mail[0], reply_expected: true }], now)).toBe(true)
  expect(mailNeedsHim(item, [{ ...mail[0], reply_expected: false }], now)).toBe(false)
  expect(mailNeedsHim(item, [{ ...mail[0], reply_expected: null, ask: "Maybe later" }], now)).toBe(false)
  expect(mailNeedsHim(item, [{ ...mail[0], reply_expected: null, needed: "sender" }], now)).toBe(true)
  expect(mailNeedsHim({ ...item, reply_expected: true }, [{ ...mail[0], reply_expected: undefined }], now)).toBe(true)
  expect(mailNeedsHim(item, null, now)).toBe(true)
})

test("Home and Mail share the fallback grace key across mailbox hashes", () => {
  const item: FeedItem = { id: "gmail:hash:maya", connection_key: "conn", app: "gmail", kind: "reply", title: "Hi", at: now, reply_expected: null }
  const mail: HomeMailRow[] = [{ ...item, mail_kind: "person", matters: true }]
  expect(fallbackReady("conn:maya", now)).toBe(false)
  expect(mailNeedsHim(item, mail, now + MAIL_FALLBACK_MS)).toBe(true)
})

test("the short version names people once and says when a bill is due", () => {
  const people = ["Maya Ortiz", "Maya Ortiz", "Alex Chen", "Priya Raman", "Sam Lee"].map((name, i) => row("m" + i, name, { kind: "person", matters: true, reply: "yes" }))
  const bill = (name: string, days: number) => row(name, name, { kind: "bill", matters: true, reply: "no", due: now + days * DAY })
  const say = (rows: MailRow[]) => inShort(needsHim(rows, now), now)
  expect(say([...people, bill("Bay Power", 2)])).toBe("You haven’t answered Maya, Alex and 2 others. Bay Power is due Thursday.")
  expect(say([people[0], bill("Bay Power", 1), bill("Water Works", 3)])).toBe("You haven’t answered Maya. Bay Power and Water Works are due by Friday.")
  expect(say([])).toBe("")
})

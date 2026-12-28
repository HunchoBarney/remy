import { beforeEach, expect, test } from "vitest"
import type { FeedItem, MailRow as HomeMailRow } from "@/bridge/types"
import type { MailRow, MailSort } from "./mail"
import { fallbackReady, MAIL_FALLBACK_MS, resetMailFallback } from "./mail-fallback"
import { homeDecision, inShort, needsHim, unanswered, unansweredAt } from "./mail-needs"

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

test("Home keeps explicit decisions and waits for evidence before counting an unjudged reply", () => {
  const item: FeedItem = { id: "gmail:a:maya", app: "gmail", kind: "reply", title: "Hi", at: now, reply_expected: null }
  const mail: HomeMailRow = { ...item, mail_kind: "person", matters: true, asks: true }
  const deadline = now + MAIL_FALLBACK_MS
  expect(homeDecision(item, undefined, false, now)).toBe("pending")
  expect(homeDecision(item, mail, false, deadline - 1)).toBe("pending")
  expect(homeDecision(item, mail, false, deadline)).toBe("possible")
  expect(homeDecision(item, { ...mail, asks: undefined }, false, deadline)).toBe("hide")
  expect(homeDecision(item, { ...mail, asks: undefined, title: "Redlines: need your OK" }, false, deadline)).toBe("possible")
  expect(homeDecision(item, { ...mail, mail_kind: "newsletter" }, false, deadline)).toBe("hide")
  expect(homeDecision(item, undefined, false, deadline)).toBe("hide")
  expect(homeDecision(item, { ...mail, reply_expected: true }, false, now)).toBe("show")
  expect(homeDecision(item, { ...mail, reply_expected: false }, false, deadline)).toBe("hide")
  expect(homeDecision(item, { ...mail, ask: "Maybe later" }, false, deadline)).toBe("hide")
  expect(homeDecision(item, { ...mail, needed: "sender" }, false, now)).toBe("show")
  expect(homeDecision(item, { ...mail, needed: "said", dealt: true }, false, now)).toBe("hide")
  expect(homeDecision({ ...item, reply_expected: true }, { ...mail, reply_expected: undefined }, false, now)).toBe("show")
  expect(homeDecision({ ...item, reply_expected: true }, undefined, false, now)).toBe("show")
  expect(homeDecision({ ...item, reply_expected: true }, { ...mail, answered: true }, false, now)).toBe("hide")
  expect(homeDecision({ ...item, saved_reply: { version: 1, thread: "draft" } }, mail, false, now)).toBe("show")
  expect(homeDecision(item, mail, true, now)).toBe("show")
  expect(homeDecision({ ...item, kind: "due" }, undefined, false, now)).toBe("show")
})

test("Home can use a visible subject question when the mail preview doesn't ask", () => {
  const item: FeedItem = { id: "gmail:hash:marcus", connection_key: "conn", app: "gmail", kind: "reply", title: "Intro call this week?", at: now, reply_expected: null }
  const mail: HomeMailRow = { ...item, mail_kind: "person", matters: true }
  const grace = now + MAIL_FALLBACK_MS
  expect(homeDecision(item, mail, false, now)).toBe("pending")
  expect(homeDecision(item, mail, false, grace - 1)).toBe("pending")
  expect(homeDecision(item, mail, false, grace)).toBe("possible")
  expect(homeDecision(item, { ...mail, mail_kind: "outreach" }, false, grace)).toBe("hide")
  expect(homeDecision(item, { ...mail, matters: false }, false, grace)).toBe("hide")
  expect(homeDecision({ ...item, reply_expected: false }, undefined, false, grace)).toBe("hide")
})

test("Home can surface an approval from the feed alone until a verdict arrives", () => {
  const item: FeedItem = { id: "gmail:hash:dana", connection_key: "conn", app: "gmail", kind: "reply", title: "Contract redlines, need your OK", at: now, reply_expected: null }
  const late: HomeMailRow = { ...item, title: "Contract redlines", mail_kind: "person", matters: true }
  const grace = now + MAIL_FALLBACK_MS
  expect(homeDecision(item, undefined, false, now)).toBe("pending")
  expect(homeDecision(item, undefined, false, grace - 1)).toBe("pending")
  expect(homeDecision(item, undefined, false, grace)).toBe("possible")
  expect(homeDecision(item, undefined, false, grace + DAY)).toBe("possible")
  expect(homeDecision(item, late, false, grace + DAY)).toBe("possible")
  expect(homeDecision(item, { ...late, reply_expected: false }, false, grace + DAY)).toBe("hide")
  expect(homeDecision(item, { ...late, reply_expected: true }, false, grace + DAY)).toBe("show")
})

test.each([false, true])("Home uses the same visible preview through grace with or without a matching Mail row (%s)", (withMail) => {
  const item: FeedItem = { id: "gmail:hash:mom", connection_key: "conn", app: "gmail", kind: "reply", title: "Christmas Eve", snippet: "Are you still coming for Christmas Eve? Dad wants to know if you're bringing the pie. Call", at: now, reply_expected: null }
  const mail: HomeMailRow = { ...item, snippet: undefined, mail_kind: "person", matters: true }
  const row = withMail ? mail : undefined
  const grace = now + MAIL_FALLBACK_MS
  expect(homeDecision(item, row, false, now)).toBe("pending")
  expect(homeDecision(item, row, false, grace - 1)).toBe("pending")
  expect(homeDecision(item, row, false, grace)).toBe("possible")
  expect(homeDecision(item, row, false, grace + 10_000)).toBe("possible")
  expect(homeDecision(item, mail, false, grace + 10_000)).toBe("possible")
  expect(homeDecision(item, { ...mail, reply_expected: true }, false, grace + 10_000)).toBe("show")
  expect(homeDecision(item, { ...mail, reply_expected: false }, false, grace + 10_000)).toBe("hide")
  expect(homeDecision(item, { ...mail, mail_kind: "newsletter" }, false, grace + 10_000)).toBe("hide")
})

test.each([
  ["Re: Q4 deck", "Hi Sam, The deck reads well. Two things before it goes to the board: slide 7 still says 1"],
  ["The room map", "FYI: The map is posted at https://example.com/map?room=4"],
])("Home leaves an informational preview out of Needs you (%s)", (title, snippet) => {
  const item: FeedItem = { id: "gmail:hash:fyi", connection_key: "conn", app: "gmail", kind: "reply", title, snippet, at: now, reply_expected: null }
  expect(homeDecision(item, undefined, false, now)).toBe("pending")
  expect(homeDecision(item, undefined, false, now + MAIL_FALLBACK_MS)).toBe("hide")
})

test("Home recognizes a question in the middle of a visible preview", () => {
  const item: FeedItem = { id: "gmail:hash:room", connection_key: "conn", app: "gmail", kind: "reply", title: "Friday rooms", snippet: "Hi Sam, which room works? The map is updated.", at: now, reply_expected: null }
  expect(homeDecision(item, undefined, false, now)).toBe("pending")
  expect(homeDecision(item, undefined, false, now + MAIL_FALLBACK_MS)).toBe("possible")
})

test.each(["4 pm or 5 pm? Please choose by noon", "Can we move the call? The agenda is attached"])(
  "Home keeps a question with follow-up text in the feed subject until Mail gives a verdict (%s)", (title) => {
    const item: FeedItem = { id: "gmail:hash:meeting", connection_key: "conn", app: "gmail", kind: "reply", title, at: now, reply_expected: null }
    const late: HomeMailRow = { ...item, title: "Friday reservation", mail_kind: "person", matters: true }
    const grace = now + MAIL_FALLBACK_MS
    expect(homeDecision(item, undefined, false, now)).toBe("pending")
    expect(homeDecision(item, undefined, false, grace - 1)).toBe("pending")
    expect(homeDecision(item, undefined, false, grace)).toBe("possible")
    expect(homeDecision(item, undefined, false, grace + 10_000)).toBe("possible")
    expect(homeDecision(item, late, false, grace + 10_000)).toBe("possible")
    expect(homeDecision(item, { ...late, reply_expected: true }, false, grace + 10_000)).toBe("show")
    expect(homeDecision(item, { ...late, reply_expected: false }, false, grace + 10_000)).toBe("hide")
    expect(homeDecision(item, { ...late, mail_kind: "newsletter" }, false, grace + 10_000)).toBe("hide")
  },
)

test.each([
  "FYI: The room map https://example.com/map?room=4 is posted",
  "FYI: The room map https://example.com/map? is posted",
])("Home does not mistake a URL in the subject for a question (%s)", (title) => {
  const item: FeedItem = { id: "gmail:hash:map", connection_key: "conn", app: "gmail", kind: "reply", title, at: now, reply_expected: null }
  expect(homeDecision(item, undefined, false, now)).toBe("pending")
  expect(homeDecision(item, undefined, false, now + MAIL_FALLBACK_MS)).toBe("hide")
})

test("Home and Mail share the fallback grace key across mailbox hashes", () => {
  const item: FeedItem = { id: "gmail:hash:maya", connection_key: "conn", app: "gmail", kind: "reply", title: "Hi", at: now, reply_expected: null }
  const mail: HomeMailRow = { ...item, mail_kind: "person", matters: true, asks: true }
  expect(fallbackReady("conn:maya", now)).toBe(false)
  expect(homeDecision(item, mail, false, now + MAIL_FALLBACK_MS)).toBe("possible")
})

test("the short version names people once and says when a bill is due", () => {
  const people = ["Maya Ortiz", "Maya Ortiz", "Alex Chen", "Priya Raman", "Sam Lee"].map((name, i) => row("m" + i, name, { kind: "person", matters: true, reply: "yes" }))
  const bill = (name: string, days: number) => row(name, name, { kind: "bill", matters: true, reply: "no", due: now + days * DAY })
  const say = (rows: MailRow[]) => inShort(needsHim(rows, now), now)
  expect(say([...people, bill("Bay Power", 2)])).toBe("You haven’t answered Maya, Alex and 2 others. Bay Power is due Thursday.")
  expect(say([people[0], bill("Bay Power", 1), bill("Water Works", 3)])).toBe("You haven’t answered Maya. Bay Power and Water Works are due by Friday.")
  expect(say([])).toBe("")
})

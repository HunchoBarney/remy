import { expect, test } from "vitest"
import type { MailRow, MailSort } from "./mail"
import { inShort, needsHim, unanswered } from "./mail-needs"

const now = new Date(2026, 11, 15, 10).getTime()
const DAY = 86_400_000
const row = (id: string, name: string, sort: MailSort | undefined, days = 0): MailRow => ({
  id, account: "a", subject: id, people: [{ name, email: id + "@example.com" }], snippet: "", at: now - days * DAY, unread: true, starred: false, labels: ["INBOX"], messages: [id], sort,
})
const ids = (rows: MailRow[]) => rows.map((one) => one.id)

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
  expect(ids(all)).toEqual(["soon", "maya", "later", "past", "undated"])
})

test("a promotion, a newsletter or a cold pitch never needs him, whatever it's said to be", () => {
  const loud = { matters: true, reply: "yes", due: now + DAY } as const
  expect(needsHim([row("p", "Deals", { kind: "promotion", ...loud }), row("n", "Ledger", { kind: "newsletter", ...loud }), row("o", "Rowan", { kind: "outreach", ...loud }), row("w", "Rowan", { kind: "outreach", matters: true }), row("none", "x", undefined)], now).all).toEqual([])
})

test("once Remy has read a person's mail, only what wants an answer waits for one", () => {
  expect((["yes", "no", "maybe"] as const).filter((reply) => unanswered(row("m", "Maya", { kind: "person", matters: true, reply })))).toEqual(["yes"])
})

test("the short version names people once and says when a bill is due", () => {
  const people = ["Maya Ortiz", "Maya Ortiz", "Alex Chen", "Priya Raman", "Sam Lee"].map((name, i) => row("m" + i, name, { kind: "person", matters: true }))
  const bill = (name: string, days: number) => row(name, name, { kind: "bill", matters: true, reply: "no", due: now + days * DAY })
  const say = (rows: MailRow[]) => inShort(needsHim(rows, now), now)
  expect(say([...people, bill("Bay Power", 2)])).toBe("You haven’t answered Maya, Alex and 2 others. Bay Power is due Thursday.")
  expect(say([people[0], bill("Bay Power", 1), bill("Water Works", 3)])).toBe("You haven’t answered Maya. Bay Power and Water Works are due by Friday.")
  expect(say([])).toBe("")
})

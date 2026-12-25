import { expect, test } from "vitest"
import type { MailRow, MailSort } from "./mail"
import { needsOf } from "./mail-order"

const now = new Date(2026, 11, 15, 10).getTime()
const DAY = 86_400_000
const row = (id: string, sort: MailSort, days = 0): MailRow => ({
  id, account: "a", subject: id, people: [{ name: id, email: id + "@example.com" }], snippet: "", at: now - days * DAY, unread: true, starred: false, labels: ["INBOX"], messages: [id], sort,
})
const bill = (id: string, due?: number, days = 0) => row(id, { kind: "bill", matters: true, reply: "no", ...(due !== undefined && { due: now + due * DAY }) }, days)

test("a bill needs him when it's due within three days or its day is past, not when it's weeks away or names no day", () => {
  const rows = [bill("undated"), bill("weeks", 14), bill("past", -2), bill("next-week", 9), row("maya", { kind: "person", matters: true, reply: "yes" }), bill("monday", 2), bill("settled", -20, 30), row("old", { kind: "person", matters: true, reply: "yes" }, 20)]
  expect(needsOf(rows, false, now).map(({ id }) => id)).toEqual(["monday", "maya", "past", "old"])
})

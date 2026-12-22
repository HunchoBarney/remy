import type { MailRow } from "./mail"

const fold = (text: string) => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase()
const DAY = 86_400_000
const SPAN: Record<string, number> = { d: DAY, m: 30 * DAY, y: 365 * DAY }

type Test = (row: MailRow) => boolean

const wrote = (row: MailRow, text: string, to: boolean) =>
  row.people.some((person) => (to ? person.to === true : !person.to) && fold(person.name + " " + person.email + (person.you ? " me" : "")).includes(text))

function operator(name: string, value: string, now: number): Test | null {
  switch (name) {
    case "from": return (row) => wrote(row, value, false)
    case "to": return (row) => wrote(row, value, true)
    case "subject": return (row) => fold(row.subject).includes(value)
    case "has": return value === "attachment" ? (row) => row.files === true : null
    case "is":
      if (value === "unread") return (row) => row.unread
      if (value === "read") return (row) => !row.unread
      return value === "starred" ? (row) => row.starred : null
    case "in": return ["inbox", "sent", "spam", "trash"].includes(value) ? (row) => row.labels.includes(value.toUpperCase()) : null
    case "older_than":
    case "newer_than": {
      const span = /^(\d+)([dmy])$/.exec(value)
      if (!span) return null
      const edge = now - Number(span[1]) * SPAN[span[2]]
      return name === "older_than" ? (row) => row.at < edge : (row) => row.at >= edge
    }
    default: return null
  }
}

/** Matches what he's typing against mail that's already here, or nothing when only Gmail can answer it. */
export function mailMatcher(query: string, now: number): Test | null {
  const tests: Test[] = []
  for (const [, minus, name, quoted, word] of query.matchAll(/(-?)(?:([a-z_]+):)?(?:"([^"]*)"?|(\S+))/gi)) {
    const value = fold(quoted ?? word ?? "")
    if (!value) continue
    if (!name && (/^(?:or|and)$/i.test(value) || /[(){}|]/.test(value))) return null
    const test = name ? operator(name.toLowerCase(), value, now)
      : (row: MailRow) => fold([row.subject, row.snippet, ...row.people.flatMap((person) => [person.name, person.email])].join("\n")).includes(value)
    if (!test) return null
    tests.push(minus ? (row) => !test(row) : test)
  }
  return tests.length ? (row) => tests.every((test) => test(row)) : null
}

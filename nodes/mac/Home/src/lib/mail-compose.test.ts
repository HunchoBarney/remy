import { describe, expect, it } from "vitest"
import type { MailMessage, MailThread } from "./mail"
import { forwardSubject, isAddress, lastWritten, readAddresses, replyPeople, replySubject } from "./mail-compose"
import { mailPeople, matchPeople } from "./mail-people"
import { splitQuote } from "./mail-text"
import { evidence, group, when, who } from "./mail-words"

const ana = { name: "Ana Lim", email: "ana@example.com" }, bo = { name: "Bo Reyes", email: "bo@example.com" }, me = { name: "Karan", email: "karan@example.com" }
const message = (change: Partial<MailMessage>): MailMessage => ({ id: "m", from: ana, to: [me], cc: [], at: 0, labels: [], snippet: "", files: [], ...change })
const mine = ["Karan@example.com", "karan@work.example"]

describe("who a reply goes to", () => {
  it("answers the sender, and everyone else only on reply all, never himself", () => {
    const asked = message({ to: [me, bo, { name: "", email: "karan@work.example" }], cc: [{ name: "Cy", email: "cy@example.com" }, { name: "Ana", email: "ANA@example.com" }] })
    expect(replyPeople(asked, false, mine)).toEqual({ to: ["ana@example.com"], cc: [] })
    expect(replyPeople(asked, true, mine)).toEqual({ to: ["ana@example.com"], cc: ["bo@example.com", "cy@example.com"] })
  })

  it("goes where the sender asked for replies", () => {
    const list = message({ reply_to: [{ name: "", email: "list@example.com" }] })
    expect(replyPeople(list, false, mine).to).toEqual(["list@example.com"])
    expect(replyPeople(list, true, mine)).toEqual({ to: ["list@example.com"], cc: [] })
  })

  it("carries on to the same people after his own message, and lets him write to himself", () => {
    const own = message({ from: { ...me, you: true }, to: [ana, bo], cc: [{ name: "Cy", email: "cy@example.com" }] })
    expect(replyPeople(own, false, mine)).toEqual({ to: ["ana@example.com", "bo@example.com"], cc: [] })
    expect(replyPeople(own, true, mine)).toEqual({ to: ["ana@example.com", "bo@example.com"], cc: ["cy@example.com"] })
    expect(replyPeople(message({ from: { ...me, you: true }, to: [me] }), false, mine).to).toEqual(["karan@example.com"])
  })

  it("never answers a draft", () => {
    const thread: MailThread = { id: "t", account: "a", subject: "", labels: [], messages: [message({ id: "1" }), message({ id: "2", draft: "r1" })] }
    expect(lastWritten(thread)?.id).toBe("1")
  })

  it("says Re and Fwd once", () => {
    expect([replySubject("Lunch"), replySubject("RE: Lunch"), forwardSubject("Re: Lunch"), forwardSubject("Fw: Lunch")]).toEqual(["Re: Lunch", "RE: Lunch", "Fwd: Re: Lunch", "Fw: Lunch"])
  })
})

describe("addresses", () => {
  it("reads what he pastes and keeps what isn't one yet", () => {
    expect(readAddresses("Ana Lim <ana@example.com>, bo@example.com; cy@example.com\ndee")).toEqual({ found: ["ana@example.com", "bo@example.com", "cy@example.com"], rest: "dee" })
    expect(["ana@example.com", "ana+x@mail.example.co", "ana@", "@example.com", "ana@example", "a b@example.com"].map(isAddress)).toEqual([true, true, false, false, false, false])
  })

  it("offers the people he writes to first, once each, without himself", () => {
    const row = (people: object[]) => ({ people, sort: { kind: "person" } }) as never
    const people = mailPeople([{ name: "Ana Lim", emails: ["Ana@example.com"] } as never], [row([bo, { ...me, you: true }]), row([{ name: "Andre", email: "andre@example.com", to: true }]), row([ana])], mine)
    expect(matchPeople(people, "an", []).map((one) => one.email)).toEqual(["andre@example.com", "Ana@example.com"])
    expect(matchPeople(people, "rey", []).map((one) => one.email)).toEqual(["bo@example.com"])
    expect(matchPeople(people, "karan", [])).toEqual([])
    expect(matchPeople(people, "an", ["ana@example.com"]).map((one) => one.email)).toEqual(["andre@example.com"])
  })
})

describe("plain messages", () => {
  it("folds what's quoted below, not answers written between the lines", () => {
    expect(splitQuote("Yes.\n\nOn Thu, Ana Lim <ana@example.com> wrote:\n> Coming?\n> Ana")).toEqual({ words: "Yes.", quote: "On Thu, Ana Lim <ana@example.com> wrote:\n> Coming?\n> Ana" })
    expect(splitQuote("Yes.\n\nOn Thursday, December 17, Ana Lim\n<ana@example.com> wrote:\n\n> Coming?").words).toBe("Yes.")
    expect(splitQuote("> Coming?\nYes.\n> When?\nNoon.").quote).toBe("")
    expect(splitQuote("> Only a quote").words).toBe("> Only a quote")
    expect(splitQuote("Hi\n-----Original Message-----\nFrom: Ana").words).toBe("Hi")
  })
})

describe("rows", () => {
  const now = new Date(2026, 11, 21, 15).getTime(), DAY = 86_400_000
  const row = (change: object) => ({ id: "r", account: "a", subject: "", people: [ana], snippet: "", at: now, unread: false, starred: false, labels: [], messages: ["m"], ...change }) as never
  it("names who's in it", () => {
    expect(who(row({})).text).toBe("Ana Lim")
    expect(who(row({ people: [ana, { ...me, you: true }, bo] })).text).toBe("Ana, me, Bo")
    expect(who(row({ people: [{ ...me, you: true }, { ...bo, to: true }] }))).toEqual({ text: "To Bo Reyes", face: { ...bo, to: true } })
  })
  it("says one thing about it", () => {
    expect(evidence(row({ sort: { kind: "bill", due: now + DAY } }), now)).toEqual({ text: "due tomorrow", soon: true })
    expect(evidence(row({ sort: { kind: "bill", due: now - 3 * DAY } }), now)).toBeUndefined()
    expect(evidence(row({ at: now - 3 * DAY, sort: { kind: "person", reply: "yes" } }), now)).toEqual({ text: "waiting 3 d", soon: true, waits: 3 })
    expect(evidence(row({ sort: { kind: "person", reply: "maybe" } }), now)).toBeUndefined()
  })
  it("tells times and days", () => {
    expect([when(now, now), when(now - 3 * DAY, now), when(now - 400 * DAY, now)]).toEqual(["3:00 PM", "Dec 18", "11/16/25"])
    expect([0, 1, 3, 12, 40, 400].map((days) => group(now - days * DAY, now))).toEqual(["Today", "Yesterday", "This week", "This month", "November", "2025"])
  })
})

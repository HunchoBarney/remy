import { describe, expect, it } from "vitest"
import type { Phone, PhoneCall } from "@/bridge/types"
import { callTitle, outcomeText, phoneNeeds, pinProblem, readNumber, showNumber, sourceSite } from "./phone"

const call = (extra: Partial<PhoneCall> = {}): PhoneCall => ({ id: "c", direction: "out", kind: "business", who: "Juniper Room", number: "+14155550142", state: "done", at: 1_000, outcome: "answered", ...extra })
const phone = (extra: Partial<Phone>): Phone => ({ number: "+14155550100", pin_set: true, quiet: { from: "22:00", to: "08:00" }, call_me: true, other_phones: false, calls_for_you: true, day_minutes: 60, used_minutes: 0, calls: [], requests: [], ...extra })

describe("phone numbers", () => {
  it.each(["(415) 555-0134", "415.555.0134", "4155550134", "1 415 555 0134", "+1 415-555-0134", " +14155550134 "])("reads %s as a US number", (text) => {
    expect(readNumber(text)).toBe("+14155550134")
  })
  it.each(["", "555-0134", "+44 20 7946 0123", "+4155550134", "011 44 20 7946 0123", "115 555 0134", "415 155 0134", "41555501345", "call 4155550134", "4155550134 x2"])("takes %j for no US number", (text) => {
    expect(readNumber(text)).toBeUndefined()
  })
  it("shows a US number the way it's read", () => {
    expect(showNumber("+14155550134")).toBe("(415) 555-0134")
    expect(showNumber("+442079460123")).toBe("+442079460123")
  })
})

describe("PIN", () => {
  it.each(["123456", "987654", "890123", "000000", "121212", "123123", "12345", "12345678901", "12a456"])("refuses %s", (pin) => {
    expect(pinProblem(pin, pin)).toBeTruthy()
  })
  it("takes 6 to 10 digits typed the same twice", () => {
    expect(pinProblem("274915", "274915")).toBeUndefined()
    expect(pinProblem("2749150836", "2749150836")).toBeUndefined()
    expect(pinProblem("274915", "274916")).toBe("The two PINs don't match.")
  })
})

it("names a number's source only for a plain web address", () => {
  expect(sourceSite("https://www.example.com/contact")).toBe("example.com")
  for (const url of ["javascript:alert(1)", "file:///etc/passwd", "https://google.com@evil.example/x", "remy://settings", "not a url", undefined]) expect(sourceSite(url)).toBeUndefined()
})

it("says what happened in plain words, and never calls a stranger with a wrong PIN him", () => {
  expect(outcomeText(call({ outcome: "declined" }))).toBe("They didn't want to talk to an AI. Remy won't call this number again.")
  expect(outcomeText(call({ state: "cancelled", outcome: undefined }))).toBe("Cancelled")
  expect(outcomeText(call({ outcome: "something_new" as never }))).toBe("Ended")
  expect(callTitle(call({ kind: "you", direction: "in", outcome: "wrong_pin", number: "+12125550108" }))).toBe("Call from (212) 555-0108")
  expect(callTitle(call({ kind: "you", direction: "out", outcome: "wrong_pin" }))).toBe("Remy called you")
  expect(callTitle(call({ kind: "you", direction: "in" }))).toBe("You called Remy")
})

it("keeps on Home what's under way first, then what waits and fresh results he hasn't put away", () => {
  const day = 86_400_000
  const now = 10 * day
  const calls = [
    call({ id: "asking", state: "asking", at: now }),
    call({ id: "live", state: "live", at: now }),
    call({ id: "fresh", at: now - 1_000 }),
    call({ id: "away", at: now - 2_000 }),
    call({ id: "his", kind: "you", at: now - 3_000 }),
    call({ id: "his-follow-up", kind: "you", at: now - 4_000, follow_ups: ["Book it"] }),
    call({ id: "cancelled", state: "cancelled", at: now - 5_000 }),
    call({ id: "old", at: now - 2 * day }),
  ]
  const requests = [{ id: "open", call: "live", prompt: "Send it", kind: "send" as const, expires_at: now + 1 }, { id: "expired", call: "live", prompt: "Send it", kind: "send" as const, expires_at: now }]
  const shown = phoneNeeds(phone({ calls, requests }), ["away"], now)
  expect(shown.calls.map((c) => c.id)).toEqual(["live", "asking", "fresh", "his-follow-up"])
  expect(shown.requests.map((r) => r.id)).toEqual(["open"])
})

it("says on Home why a call he approved wasn't made, but not that he cancelled one", () => {
  const calls = [call({ id: "his-own", state: "cancelled" }), call({ id: "too-late", state: "cancelled", summary: "It's outside 9 in the morning to 8 in the evening where that number is, so Remy didn't call." })]
  expect(phoneNeeds(phone({ calls }), [], 2_000).calls.map((c) => c.id)).toEqual(["too-late"])
})

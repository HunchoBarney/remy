import { describe, expect, it } from "vitest"
import type { Phone, PhoneCall } from "@/bridge/types"
import { callTitle, outcomeText, phoneNeeds, pinProblem, readNumber, showNumber, sourceSite } from "./phone"

const call = (extra: Partial<PhoneCall> = {}): PhoneCall => ({ id: "c", direction: "out", kind: "business", who: "Nopa", number: "+14155550142", state: "done", at: 1_000, outcome: "answered", ...extra })
const phone = (extra: Partial<Phone>): Phone => ({ number: "+14155550100", pin_set: true, quiet: { from: "22:00", to: "08:00" }, call_me: true, other_phones: false, calls_for_you: true, day_minutes: 60, used_minutes: 0, calls: [], requests: [], ...extra })

describe("phone numbers", () => {
  it("reads what he types as E.164, and a bare ten digits only beside a US number", () => {
    expect(readNumber("(415) 555-0134", "+14155550100")).toBe("+14155550134")
    expect(readNumber("1 415 555 0134", "+14155550100")).toBe("+14155550134")
    expect(readNumber("+44 20 7946 0123", "+14155550100")).toBe("+442079460123")
    expect(readNumber("4155550134", "+442079460100")).toBeUndefined()
    expect(readNumber("555-0134", "+14155550100")).toBeUndefined()
    expect(readNumber("call 4155550134", "+14155550100")).toBeUndefined()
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
  expect(callTitle(call({ kind: "you", direction: "in" }))).toBe("You called Remy")
})

it("keeps on Home what waits, what's under way and fresh results he hasn't put away", () => {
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
  expect(shown.calls.map((c) => c.id)).toEqual(["asking", "live", "fresh", "his-follow-up"])
  expect(shown.requests.map((r) => r.id)).toEqual(["open"])
})

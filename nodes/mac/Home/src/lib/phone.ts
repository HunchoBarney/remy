import type { Phone, PhoneCall, PhoneOutcome } from "@/bridge/types"
import { clock as timeOf, dayLabel } from "./format"

/** "(415) 555-0134" for a +1 number, else the number as it came. */
export function showNumber(number: string) {
  const us = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(number)
  return us ? `(${us[1]}) ${us[2]}-${us[3]}` : number
}

export const US_ONLY = "Use a US number with 10 digits, like (415) 555-0134."

/** The US number he typed, as +1 and ten digits, or undefined when it isn't one. */
export function readNumber(text: string) {
  if (!/^\s*(\+\s*1)?[\d\s().-]*$/.test(text)) return undefined
  const digits = text.replace(/\D/g, "").replace(/^1/, "")
  return /^([2-9]\d\d){2}\d{4}$/.test(digits) ? "+1" + digits : undefined
}

/** Why a PIN can't be used, checked here so it never leaves the window. */
export function pinProblem(pin: string, again: string) {
  if (!/^\d{6,10}$/.test(pin)) return "Use 6 to 10 digits."
  const steps = [...pin].slice(1).map((digit, i) => (Number(digit) - Number(pin[i]) + 10) % 10)
  const run = steps.every((step) => step === 1) || steps.every((step) => step === 9)
  if (run || /^(\d{1,5})\1+$/.test(pin)) return "That PIN is too easy to guess. Pick another."
  if (pin !== again) return "The two PINs don't match."
}

/** The site a call's number was found on, only for a plain web address. */
export function sourceSite(url?: string) {
  try {
    const target = new URL(url ?? "")
    return /^https?:$/.test(target.protocol) && !target.username && !target.password ? target.hostname.replace(/^www\./, "") : undefined
  } catch { return undefined }
}

/** What Remy says it's calling about, once it has said who it is. */
export const says = (call: PhoneCall) => call.purpose && `“I'm calling to ${call.purpose}.”`

export const over = (call: PhoneCall) => call.state === "done" || call.state === "failed" || call.state === "cancelled"
export const onLine = (call: PhoneCall) => call.state === "dialing" || call.state === "live"

/** Who a call was with. A caller who never proved the PIN isn't him, so only their number is shown. */
export const callTitle = (call: PhoneCall) =>
  call.direction === "in" && (call.outcome === "wrong_pin" || call.outcome === "refused") ? `Call from ${showNumber(call.number)}` : call.kind !== "you" ? call.who : call.direction === "in" ? "You called Remy" : "Remy called you"

const outcomes: Record<PhoneOutcome, string> = {
  answered: "Answered",
  no_answer: "No answer",
  busy: "The line was busy",
  voicemail: "Went to voicemail",
  dropped: "The call dropped",
  refused: "Refused",
  wrong_pin: "Wrong PIN",
  limit: "Stopped at today's limit",
  declined: "They didn't want to talk to an AI. Remy won't call this number again.",
}
export const outcomeText = (call: PhoneCall) =>
  call.state === "cancelled" ? "Cancelled" : call.outcome ? outcomes[call.outcome] ?? "Ended" : call.state === "failed" ? "The call didn't go through" : over(call) ? "Ended" : call.state === "live" ? "On the phone" : call.state === "dialing" ? "Calling" : call.state === "starting" ? "About to call" : "Needs your yes"

export function duration(seconds: number) {
  const s = Math.max(0, Math.round(seconds))
  return s < 60 ? `${s} s` : s % 60 ? `${Math.floor(s / 60)} min ${s % 60} s` : `${s / 60} min`
}

export const talked = (call: PhoneCall) => call.seconds ?? (call.answered_at && call.ended_at ? (call.ended_at - call.answered_at) / 1000 : 0)

export function callWhen(call: PhoneCall, now: number) {
  const day = dayLabel(call.at, now)
  return day === "Today" ? timeOf(call.at) : day
}

const urgency: PhoneCall["state"][] = ["live", "dialing", "starting", "asking"]
/** The calls that aren't over, the one he may need to stop first. */
export const openCalls = (phone: Phone | null) => (phone?.calls ?? []).filter((c) => !over(c)).sort((a, b) => urgency.indexOf(a.state) - urgency.indexOf(b.state))

/** The thread the shared record keeps a call in, which this names the call of. */
export const callOf = (thread?: string) => (thread?.startsWith("thr_call_") ? thread.slice(9) : undefined)
/** Whether a request in the shared record is one that its call's own card already asks, wherever that card shows. */
export const onCard = (phone: Phone | null, thread?: string) => openCalls(phone).some((c) => c.id === callOf(thread))

const FRESH_MS = 24 * 3_600_000
/** How many finished calls Home keeps up at once; the rest are in Settings. */
const RESULTS = 2

/** The calls and requests Home puts under Needs you: anything waiting or under way, then results he hasn't put away. A call with him shows its result only when it left follow-ups, and a cancelled one only when Remy says why. */
export function phoneNeeds(phone: Phone | null, dismissed: readonly string[], now: number) {
  const calls = phone?.calls ?? []
  const results = calls.filter((c) => (c.state === "cancelled" ? c.summary : over(c)) && (c.kind !== "you" ? c.direction === "out" : c.follow_ups?.length) && now - (c.ended_at ?? c.at) < FRESH_MS && !dismissed.includes(c.id))
  return {
    requests: (phone?.requests ?? []).filter((r) => r.expires_at > now),
    calls: [...openCalls(phone), ...results.slice(0, RESULTS)],
  }
}

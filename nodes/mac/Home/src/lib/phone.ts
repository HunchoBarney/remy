import type { Phone, PhoneCall, PhoneOutcome } from "@/bridge/types"
import { clock as timeOf, dayLabel } from "./format"

/** "(415) 555-0134" for a US or Canadian number, else the number as dialled. */
export function showNumber(number: string) {
  const us = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(number)
  return us ? `(${us[1]}) ${us[2]}-${us[3]}` : number
}

/** What he typed as E.164, or undefined when it isn't a whole number; ten digits are read as US only when Remy's own number is. */
export function readNumber(text: string, own?: string) {
  if (/[^\d\s().+-]/.test(text)) return undefined
  const digits = text.replace(/\D/g, "")
  const e164 = text.trim().startsWith("+") ? "+" + digits
    : own?.startsWith("+1") && digits.length === 10 ? "+1" + digits
    : own?.startsWith("+1") && digits.length === 11 && digits.startsWith("1") ? "+" + digits : ""
  return /^\+[1-9]\d{7,14}$/.test(e164) ? e164 : undefined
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

export const over = (call: PhoneCall) => call.state === "done" || call.state === "failed" || call.state === "cancelled"
export const onLine = (call: PhoneCall) => call.state === "dialing" || call.state === "live"

/** Who a call was with. A caller who never proved the PIN isn't him, so only their number is shown. */
export const callTitle = (call: PhoneCall) =>
  call.outcome === "wrong_pin" || (call.direction === "in" && call.outcome === "refused") ? `Call from ${showNumber(call.number)}` : call.kind !== "you" ? call.who : call.direction === "in" ? "You called Remy" : "Remy called you"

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

const FRESH_MS = 24 * 3_600_000
/** How many finished calls Home keeps up at once; the rest are in Settings. */
const RESULTS = 2

/** The calls and requests Home puts under Needs you: anything waiting or under way, then results he hasn't put away. A call with him shows its result only when it left follow-ups. */
export function phoneNeeds(phone: Phone | null, dismissed: readonly string[], now: number) {
  const calls = phone?.calls ?? []
  const results = calls.filter((c) => (c.state === "done" || c.state === "failed") && (c.kind !== "you" ? c.direction === "out" : c.follow_ups?.length) && now - (c.ended_at ?? c.at) < FRESH_MS && !dismissed.includes(c.id))
  return {
    requests: (phone?.requests ?? []).filter((r) => r.expires_at > now),
    calls: [...calls.filter((c) => !over(c)), ...results.slice(0, RESULTS)],
  }
}

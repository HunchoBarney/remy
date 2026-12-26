import { clock } from "../lib/clock"
import type { Bridge, Inbound, Phone, PhoneCall, PhoneCallDetail, PhoneLineTurn, PhoneRequest } from "./types"

/** What the preview's phone line is doing, picked in the preview bar or with ?phone=. */
export const phoneScenes = [
  ["ready", "Set up"], ["setup", "Not set up"], ["none", "No calls yet"], ["asking", "Call to approve"], ["starting", "Counting down"], ["live", "On a call"], ["done", "Call finished"],
  ["warning", "Call with a warning"], ["person", "Call to a person"], ["changed", "Details change"], ["declined", "Turned down"], ["failed", "No answer"], ["request", "Asks from a call"], ["locked", "Locked"],
  ["worst", "Worst case"], ["loading", "Loading"], ["error", "Can't load"], ["silent", "Never confirms"], ["dropped", "Connection drops"],
] as const

const MIN = 60_000
const HOUR = 60 * MIN
const DAY = 24 * HOUR
const long = "ask whether the quarterly planning dinner for twelve on Thursday can move from the main room to the private room upstairs, whether the vegetarian set menu is still available, and what the deposit would be if we confirm by Wednesday at noon."
const script = `<img src=x onerror="alert(1)"> <b>bold</b> [link](https://example.com) https://example.com/pay`

function seedPhone(scene: string) {
  let sequence = 0
  const now = clock()
  const said = new Map<string, PhoneLineTurn[]>()
  const business = (extra: Partial<PhoneCall>): PhoneCall => ({
    id: `call-${++sequence}`, direction: "out", kind: "business", who: "Juniper Room", number: "+14155550142", purpose: "ask if you have a table for two on Friday at 7 PM",
    source_url: "https://www.example.com/juniper-room/contact", action: `shown-${sequence}`, state: "asking", at: clock(), ...extra,
  })
  const talk = (at: number): PhoneLineTurn[] => [
    { who: "remy", text: "Hi, this is Remy, an AI assistant calling for Sam Rivera. I'd like to book a table for two on Friday at 7. Is it OK if I take notes?", at },
    { who: "them", text: "Sure. Friday at 7 is full, but I have 7:30.", at: at + 9_000 },
    { who: "note", text: "Remy checked with you", at: at + 14_000 },
    { who: "remy", text: "7:30 works. It's under Sam Rivera.", at: at + 26_000 },
    { who: "them", text: "You're all set. We hold tables for 15 minutes.", at: at + 33_000 },
  ]
  const finished = (extra: Partial<PhoneCall>): PhoneCall => {
    const call = business({ state: "done", outcome: "answered", summary: "Booked for two on Friday at 7:30 pm, under Sam Rivera. They hold tables for 15 minutes.", follow_ups: ["Add dinner at Juniper Room to your calendar, Friday 7:30 pm", "Tell Maya it's 7:30, not 7"], at: now - 4 * MIN, answered_at: (extra.at ?? now - 4 * MIN) + 6_000, ended_at: (extra.at ?? now - 4 * MIN) + MIN, seconds: 48, ...extra })
    said.set(call.id, call.outcome === "answered" ? talk(call.answered_at ?? call.at) : [])
    return call
  }
  const history = () => [
    finished({ at: now - 26 * HOUR, seconds: 59 }),
    finished({ kind: "you", direction: "in", who: "You", number: "+14155550134", purpose: undefined, source_url: undefined, follow_ups: undefined, summary: "Moved lunch with Jordan to 1:30 and asked what's due tonight.", at: now - 2 * DAY, seconds: 134 }),
    finished({ who: "Maple Street Dental", number: "+14155550177", outcome: "voicemail", summary: "Left a message asking to move Thursday's cleaning.", follow_ups: undefined, at: now - 3 * DAY, seconds: 21 }),
    finished({ kind: "you", direction: "in", who: "Unknown caller", number: "+12125550108", purpose: undefined, source_url: undefined, follow_ups: undefined, state: "failed", outcome: "wrong_pin", summary: undefined, at: now - 5 * DAY, seconds: 12 }),
  ]
  const request = (extra: Partial<PhoneRequest>): PhoneRequest => ({ id: `request-${++sequence}`, call: "call-you", prompt: "Send Alex Chen: “Friday works. 3 pm at the office?”", app: "Mail", kind: "send", expires_at: clock() + 4 * MIN, ...extra })
  const question = (seconds = 40) => ({ id: `question-${++sequence}`, text: "7 is full. Would 7:30 on the patio work?", expires_at: clock() + seconds * 1000 })

  const phone: Phone = {
    number: "+14155550100", owner_number: "+14155550134", owner_name: "Sam Rivera", callback_number: "+14155550134", pin_set: true, quiet: { from: "22:00", to: "08:00" },
    call_me: true, other_phones: false, calls_for_you: true, day_minutes: 60, used_minutes: 12, calls: scene === "setup" || scene === "none" ? [] : history(), requests: [],
  }
  const add = (...calls: PhoneCall[]) => phone.calls.unshift(...calls)
  if (scene === "setup") Object.assign(phone, { owner_number: undefined, owner_name: undefined, callback_number: undefined, pin_set: false, call_me: false, calls_for_you: false, used_minutes: 0 })
  if (scene === "locked") phone.locked_until = clock() + 28 * MIN
  if (scene === "asking" || scene === "silent" || scene === "changed" || scene === "dropped") add(business({}))
  if (scene === "warning") add(business({ who: "Harbor Pharmacy", purpose: "ask if the refill is ready", warning: "It's 9:40 pm there, outside the hours businesses usually take calls." }))
  if (scene === "person") add(business({ may_share: "That he's running late from the office", kind: "contact", who: "Jordan Lee", number: "+14155550161", purpose: "ask if lunch can move to 1:30", source_url: undefined, consent: "needed" }))
  if (scene === "starting") add(business({ state: "starting", find_out: "Whether there's a table inside, and how long they hold it", may_share: "His name and that he's vegetarian" }))
  if (scene === "live") add(business({ state: "live", at: now - 50_000, answered_at: now - 44_000, questions: [question(75)] }))
  if (scene === "done") add(finished({}))
  if (scene === "declined") add(finished({ outcome: "declined", summary: undefined, follow_ups: undefined, seconds: 9 }))
  if (scene === "failed") add(finished({ state: "failed", outcome: "no_answer", summary: undefined, follow_ups: undefined, seconds: undefined, answered_at: undefined }))
  if (scene === "request") phone.requests.push(request({}), request({ prompt: "Delete 3 calendar events on Friday: Standup, Weekly planning, Lunch with Jordan", app: "Calendar", kind: "delete", expires_at: clock() + 45_000 }))
  if (scene === "worst") {
    phone.owner_name = "Maximiliana Featherstonehaugh-Vandersteen"
    phone.owner_number = phone.callback_number = "+15105550187"
    phone.used_minutes = 240
    phone.day_minutes = 240
    phone.requests.push(request({ prompt: `Send Aleksandra Wiśniewska-Kowalczyk: “${long}”`, app: "northwind-industries-holdings.example.com" }))
    add(
      business({ who: "محمد عبد الرحمن", kind: "contact", number: "+13235550119", purpose: long, find_out: long, may_share: script, warning: "This number is on a mobile network, and calling it with an AI voice needs the person's own permission first.", consent: "needed", source_url: undefined }),
      business({ state: "live", who: "Featherstonehaugh-Vandersteen, Okonkwo-Lindqvist & Daughters Restoration-and-Reupholstery", number: "+15105550187", purpose: long, source_url: "https://northwind-industries-holdings-quarterly-reconciliation.example.com/contact", at: now - HOUR, answered_at: now - 62 * MIN, questions: [{ ...question(50), text: script }] }),
      finished({ who: script, summary: `${long} ${long}`, follow_ups: [long, script, "Call back"], seconds: 3725 }),
    )
    said.set(phone.calls[2].id, [...talk(now - 4 * MIN), { who: "them", text: script, at: now - 3 * MIN }, { who: "you", text: long, at: now - 2 * MIN }])
    while (phone.calls.length < 30) phone.calls.push(finished({ at: now - phone.calls.length * DAY }))
  }
  return { phone, said, business, finished, question }
}

export function withPhoneFixtures(bridge: Bridge, scene: string, broken: () => boolean = () => false): Bridge {
  if (!phoneScenes.some(([id]) => id === scene)) return bridge
  let receive: (message: Inbound) => void = () => {}
  let online = false
  const { phone, said, business, finished, question } = seedPhone(scene)
  const timers = new Set<ReturnType<typeof setTimeout>>()
  const later = (ms: number, run: () => void) => {
    const timer = setTimeout(() => { timers.delete(timer); run() }, ms)
    timers.add(timer)
  }
  const send = (message: Inbound, ms = 250) => later(ms, () => { if (online) receive(message) })
  const push = (call: PhoneCall) => send({ type: "phone.call", call: { ...call } }, 0)
  /** Plays a call through: it rings, is answered, asks him something and ends. */
  const dial = (call: PhoneCall) => {
    Object.assign(call, { state: "dialing", starts_at: undefined })
    later(2_500, () => {
      if (call.state !== "dialing") return
      Object.assign(call, { state: "live", answered_at: clock() })
      push(call)
      if (call.kind !== "you") later(4_000, () => {
        if (call.state !== "live") return
        call.questions = [question()]
        push(call)
      })
    })
  }
  const end = (call: PhoneCall) => {
    if (call.state !== "live") return
    const done = finished({ id: call.id, who: call.who, number: call.number, kind: call.kind, purpose: call.purpose, at: call.at, answered_at: call.answered_at, ended_at: clock(), seconds: Math.round((clock() - (call.answered_at ?? clock())) / 1000), questions: call.questions })
    Object.assign(call, done)
    push(call)
  }

  return {
    subscribe(listener) {
      receive = listener
      const stop = bridge.subscribe((message) => {
        if (message.type === "connection") online = message.state === "online"
        listener(message.type === "features" ? { ...message, types: [...message.types, "phone.v1"] } : message)
      })
      if (scene === "dropped") later(3_000, () => { online = false; receive({ type: "connection", state: "offline" }) })
      return () => { timers.forEach(clearTimeout); timers.clear(); receive = () => {}; stop() }
    },
    send(message) {
      if (!message.type.startsWith("phone.")) return bridge.send(message)
      const { id } = message as { id: string }
      const fail = (error: string) => later(250, () => receive({ type: "error", id, error }))
      const call = "call" in message ? phone.calls.find((c) => c.id === message.call) : undefined
      const answer = (reply: PhoneCall | PhoneCallDetail) => send({ type: "phone.call", id, call: { ...reply } })
      const settings = () => send({ type: "phone", id, phone: structuredClone(phone) })
      if (!online) return message.type === "phone.get" ? undefined : fail("Remy can't reach its home right now.")
      if (scene === "loading" || (scene === "silent" && message.type !== "phone.get")) return
      if (scene === "error" || (broken() && message.type !== "phone.get")) return fail("Remy couldn't do that. Try again in a minute.")
      switch (message.type) {
        case "phone.get": return settings()
        case "phone.set": {
          const { pin, unlock, ...changes } = message.changes
          const next = { ...phone, ...changes }
          if (changes.calls_for_you && !next.owner_name) return fail("need_name")
          if (changes.calls_for_you && !next.callback_number) return fail("need_callback")
          if (changes.quiet && changes.quiet.from === changes.quiet.to) return fail("bad_hours")
          Object.assign(phone, changes)
          if (pin) phone.pin_set = true
          if (unlock) delete phone.locked_until
          return settings()
        }
        case "phone.ring": {
          const ring = business({ kind: "you", who: "You", number: phone.owner_number, purpose: undefined, source_url: undefined, action: undefined })
          phone.calls.unshift(ring)
          dial(ring)
          return answer(ring)
        }
        case "phone.call.shown":
          if (call?.state === "starting" && !call.starts_at) {
            call.starts_at = clock() + 8_000
            later(8_000, () => { if (call.state === "starting") { dial(call); push(call) } })
          }
          return call ? answer(call) : fail("not_found")
        case "phone.call.get": return call ? answer({ ...call, transcript: said.get(call.id) ?? [] }) : fail("not_found")
        case "phone.call.answer": {
          if (!call || (call.state !== "asking" && call.state !== "starting")) return fail("gone")
          if (scene === "changed" && call.action !== "shown-moved") {
            Object.assign(call, { action: "shown-moved", number: "+14155550199", purpose: "ask if you have a table for two on Friday at 9 PM" })
            return fail("changed")
          }
          if (message.yes && call.consent === "needed" && !message.consent) return fail("need_consent")
          if (message.yes) dial(call)
          else call.state = "cancelled"
          return answer(call)
        }
        case "phone.call.stop":
          if (!call) return fail("gone")
          if (call.state === "live") end(call)
          else call.state = "cancelled"
          return answer(call)
        case "phone.call.delete":
          phone.calls = phone.calls.filter((c) => c !== call)
          return settings()
        case "phone.call.reply": {
          const asked = call?.questions?.find((q) => q.id === message.question)
          if (!call || !asked) return fail("gone")
          asked.answer = message.text
          later(8_000, () => end(call))
          return answer(call)
        }
        case "phone.request.answer":
          phone.requests = phone.requests.filter((r) => r.id !== message.request)
          return settings()
      }
    },
  }
}

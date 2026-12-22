import { over, US_ONLY } from "@/lib/phone"
import type { Inbound, Outbound, Phone, PhoneCall, PhoneCallDetail, PhoneChanges, PhoneRequest } from "./types"

type PhoneOut = Extract<Outbound, { type: `phone.${string}` }>
type Ask = PhoneOut extends infer T ? (T extends { id: string } ? Omit<T, "id"> : never) : never

export const PHONE_FEATURE = "phone.v1"
/** How long an action waits for its answer before Home says it doesn't know. */
export const PHONE_ANSWER_MS = 15_000
const CALLS = 30
const UNSURE = "Remy didn't confirm that. Check before trying again."
const LOST = "The connection dropped before Remy confirmed that."
const UNREAD = "Couldn't load this. Try again in a minute."
const reads = (type: Ask["type"]) => type === "phone.get" || type === "phone.call.get"

const reasons: Record<string, string> = {
  bad_number: US_ONLY,
  bad_name: "Use a name of 1 to 40 characters.",
  weak_pin: "That PIN is too easy to guess. Pick another.",
  bad_hours: "Check those times.",
  bad_minutes: "Pick 5 to 240 minutes.",
  need_name: "Add the name Remy gives first.",
  need_callback: "Add the callback number first.",
  need_consent: "Tick the box first.",
  changed: "This call's details changed. Check them again.",
  gone: "That call is no longer waiting.",
  busy: "Remy is already on another call.",
  still_going: "Hang up first.",
  not_found: "That call is gone.",
  device_key_required: "Sign in to Remy again on this Mac to change this.",
}
const plain = (error: string) => reasons[error] ?? (!error || /^[a-z0-9_.]+$/.test(error) ? "Remy couldn't do that. Try again in a minute." : error)

const progress: Record<PhoneCall["state"], number> = { asking: 0, starting: 0, dialing: 1, live: 2, done: 3, failed: 3, cancelled: 3 }
/** A call only moves forward, so a frame from before never brings back a question already answered or a call already over. */
const newer = (known: PhoneCall | undefined, next: PhoneCall) => (known && progress[next.state] < progress[known.state] ? known : next)

export interface PhoneState {
  phone: Phone | null
  /** The call whose details are open, with what was said on it. */
  detail: PhoneCallDetail | null
  busy: Record<string, true>
  errors: Record<string, string>
  /** Finished calls he has put away from Home. */
  dismissed: string[]
}

const empty: PhoneState = { phone: null, detail: null, busy: {}, errors: {}, dismissed: [] }
const without = <T,>(record: Record<string, T>, ...keys: string[]) => Object.fromEntries(Object.entries(record).filter(([key]) => !keys.includes(key)))

/** Remy's phone line as Home sees it. It has its own store, so nothing about a call or a PIN reaches the saved Home. */
export class PhoneLine {
  private state = empty
  private listeners = new Set<() => void>()
  private pending = new Map<string, { target: string; type: Ask["type"]; about?: string; was?: PhoneCall["state"]; timer: ReturnType<typeof setTimeout>; done: (ok: boolean) => void }>()
  /** Calls deleted and requests answered here, so an older frame can't bring them back. */
  private gone = new Set<string>()
  /** Calls whose last action wasn't confirmed, with the state it was pressed in: the error goes once the call has moved on. */
  private unsure = new Map<string, { call: string; was?: PhoneCall["state"] }>()
  /** Answers he is still typing, so a card that moves on Home keeps them. */
  readonly typing = new Map<string, string>()
  private opened?: string
  private sequence = 0

  constructor(private post: (message: PhoneOut) => void, private key: () => string | null) {}

  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  snapshot = () => this.state

  private set(change: Partial<PhoneState>) {
    this.state = { ...this.state, ...change }
    this.listeners.forEach((listener) => listener())
  }

  /** Sends one request per target at a time; resolves true once the brain answers it. */
  private ask(message: Ask, target: string, about?: string): Promise<boolean> {
    if (this.state.busy[target]) return Promise.resolve(false)
    const id = `phone-${Date.now().toString(36)}-${++this.sequence}`
    return new Promise((done) => {
      const timer = setTimeout(() => {
        this.settle(id, reads(message.type) ? UNREAD : UNSURE, !reads(message.type))
        if (!reads(message.type)) this.load()
      }, PHONE_ANSWER_MS)
      const was = this.state.phone?.calls.find((call) => call.id === about)?.state
      this.pending.set(id, { target, type: message.type, about, was, timer, done })
      this.set({ busy: { ...this.state.busy, [target]: true }, errors: without(this.state.errors, target) })
      this.post({ ...message, id } as PhoneOut)
    })
  }

  private settle(id: string, error?: string, unsure = false) {
    const ask = this.pending.get(id)
    if (!ask) return
    clearTimeout(ask.timer)
    this.pending.delete(id)
    if (unsure && ask.about) this.unsure.set(ask.target, { call: ask.about, was: ask.was })
    else this.unsure.delete(ask.target)
    this.set({ busy: without(this.state.busy, ask.target), ...(error ? { errors: { ...this.state.errors, [ask.target]: error } } : {}) })
    ask.done(!error)
  }

  load() {
    for (const [id, ask] of this.pending) if (ask.type === "phone.get") this.settle(id)
    void this.ask({ type: "phone.get" }, "load")
    if (this.opened) this.read(this.opened)
  }

  save(changes: PhoneChanges) {
    return this.ask({ type: "phone.set", changes }, `set-${Object.keys(changes)[0]}`)
  }

  ring() {
    return this.ask({ type: "phone.ring" }, "ring")
  }

  answer(call: PhoneCall, yes: boolean, consent = false) {
    return this.ask({ type: "phone.call.answer", call: call.id, yes, ...(call.action ? { action: call.action } : {}), ...(yes && consent ? { consent: true as const } : {}) }, `call-${call.id}`, call.id)
  }

  /** Tells Remy this call is on screen, which starts the countdown to one that dials by itself. */
  shown(call: string) {
    return this.ask({ type: "phone.call.shown", call }, `shown-${call}`, call)
  }

  stop(call: string) {
    return this.ask({ type: "phone.call.stop", call }, `call-${call}`, call)
  }

  remove(call: string) {
    return this.ask({ type: "phone.call.delete", call }, `delete-${call}`, call)
  }

  reply(call: string, question: string, text: string) {
    return this.ask({ type: "phone.call.reply", call, question, text }, `reply-${question}`, call)
  }

  decide(request: PhoneRequest, yes: boolean) {
    return this.ask({ type: "phone.request.answer", request: request.id, yes }, `request-${request.id}`, request.id)
  }

  open(call: string) {
    this.opened = call
    this.set({ detail: null, errors: without(this.state.errors, "detail") })
    this.read(call)
  }

  close(call: string) {
    if (this.opened !== call) return
    this.opened = undefined
    this.set({ detail: null })
  }

  private read(call: string) {
    for (const [id, ask] of this.pending) if (ask.type === "phone.call.get") this.settle(id)
    void this.ask({ type: "phone.call.get", call }, "detail", call)
  }

  clearError(target: string) {
    if (this.state.errors[target]) this.set({ errors: without(this.state.errors, target) })
  }

  private get dismissedKey() {
    const key = this.key()
    return key && `remy.phone.dismissed.${key}`
  }

  dismiss(call: string) {
    const calls = this.state.phone?.calls ?? []
    const dismissed = [...new Set([...this.state.dismissed, call])].filter((id) => calls.some((c) => c.id === id))
    this.set({ dismissed })
    if (this.dismissedKey) try { localStorage.setItem(this.dismissedKey, JSON.stringify(dismissed)) } catch {}
  }

  private remembered(): string[] {
    if (this.state.phone || !this.dismissedKey) return this.state.dismissed
    try {
      const ids = JSON.parse(localStorage.getItem(this.dismissedKey) ?? "[]")
      return Array.isArray(ids) ? ids.filter((id) => typeof id === "string") : []
    } catch { return [] }
  }

  private replace(phone: Phone) {
    const known = new Map(this.state.phone?.calls.map((call) => [call.id, call]))
    this.set({
      dismissed: this.remembered(),
      phone: {
        ...phone,
        calls: (phone.calls ?? []).filter((call) => !this.gone.has(call.id)).slice(0, CALLS).map((call) => newer(known.get(call.id), call)),
        requests: (phone.requests ?? []).filter((request) => !this.gone.has(request.id)),
      },
    })
  }

  private merge(next: PhoneCall | PhoneCallDetail) {
    const { phone, detail } = this.state
    if (!phone || this.gone.has(next.id)) return
    const { transcript: _transcript, ...call } = next as PhoneCallDetail
    const known = phone.calls.find((c) => c.id === call.id)
    const calls = known ? phone.calls.map((c) => (c === known ? newer(known, call) : c)) : [call, ...phone.calls].sort((a, b) => b.at - a.at).slice(0, CALLS)
    this.set({ phone: { ...phone, calls }, ...(detail?.id === call.id ? { detail: { ...detail, ...newer(detail, call) } } : {}) })
  }

  private settled() {
    for (const [target, { call, was }] of this.unsure) {
      if (this.state.phone?.calls.find((c) => c.id === call)?.state === was) continue
      this.unsure.delete(target)
      this.clearError(target)
    }
  }

  /** Takes every phone frame, and errors that answer a phone request; false leaves the message to the rest of Home. */
  receive(message: Inbound): boolean {
    const id = "id" in message ? message.id : undefined
    const ask = id ? this.pending.get(id) : undefined
    if (message.type !== "phone" && message.type !== "phone.call") {
      if (!id?.startsWith("phone-")) return false
      if (message.type === "error" && ask) {
        this.settle(id, reads(ask.type) && !reasons[message.error] ? UNREAD : plain(message.error))
        if (["changed", "gone", "not_found"].includes(message.error)) this.load()
      } else if (message.type === "ok") {
        this.finish(ask)
        this.settle(id)
      }
      return true
    }
    if (id && !ask) return true
    if (message.type === "phone") {
      if (!message.phone) return true
      this.finish(ask)
      this.replace(message.phone)
    } else if (message.call) {
      const { id: name } = message.call
      const ended = over(message.call) && this.state.phone?.calls.some((call) => call.id === name && !over(call))
      this.finish(ask)
      this.merge(message.call)
      if (ended) this.load() // the minutes used today come with the whole line, not with a call
      else if (ask?.type === "phone.call.get" && message.call.id === this.opened) {
        const said = (message.call as PhoneCallDetail).transcript
        this.set({ detail: { ...message.call, transcript: Array.isArray(said) ? said : [] } })
      } else if (!id && message.call.id === this.opened) this.read(message.call.id)
    }
    if (id) this.settle(id)
    this.settled()
    return true
  }

  private finish(ask?: { type: Ask["type"]; about?: string }) {
    if (!ask?.about || (ask.type !== "phone.call.delete" && ask.type !== "phone.request.answer")) return
    this.gone.add(ask.about)
    const { phone } = this.state
    if (phone) this.set({ phone: { ...phone, calls: phone.calls.filter((c) => c.id !== ask.about), requests: phone.requests.filter((r) => r.id !== ask.about) } })
  }

  /** The socket dropped: nothing in flight can be answered on the next one, which starts by asking again. */
  disconnected() {
    for (const [id, ask] of [...this.pending]) {
      this.settle(id, reads(ask.type) ? undefined : LOST, !reads(ask.type))
    }
  }

  clear() {
    for (const { timer, done } of this.pending.values()) { clearTimeout(timer); done(false) }
    this.pending.clear()
    this.gone.clear()
    this.unsure.clear()
    this.typing.clear()
    this.opened = undefined
    this.set(empty)
  }
}

import { clearSnapshot } from "./snapshot"

/** Where his unsent words are kept on this Mac, under the signed-in home's key. */
export const WORDS_KEY = "remy.words"
/** Words he hasn't touched for this long are let go. */
export const WORDS_MAX_AGE_MS = 90 * 86_400_000

interface Kept { at: number; value: unknown }

type Reply = { type: string; at?: number; files?: unknown[]; held?: boolean }
type Draft = { text: string; earlier?: Reply; sent?: Reply; going?: { sent?: Reply } }

function current(entries: Map<string, Kept>, place: string) {
  const item = entries.get(place)
  if (!item || !place.startsWith("ask:thread:")) return item?.value
  const draft = item.value as Draft
  const reply = draft.earlier ?? draft.sent ?? draft.going?.sent
  if (reply?.type !== "thread.say" || reply.files?.length || reply.held) return draft
  reply.at ??= item.at
  if (reply.at > Date.now() - WORDS_MAX_AGE_MS) return draft
  if (!draft.sent && draft.text) {
    item.value = { ...draft, earlier: undefined, going: undefined }
    return item.value
  }
  entries.delete(place)
}

/**
 * What he typed and hasn't sent, by where he typed it. Every change is written down at once, so it is there again
 * after the window closes, the page loads again, or the Mac quits. It is read back only under the key it was
 * written under; without a key it lasts as long as the page. Nothing here is ever sent, and it never leaves this Mac.
 */
export class Words {
  private now = new Map<string, Kept>()
  /** What the next page opens with. */
  private next = new Map<string, Kept>()
  private listeners = new Set<() => void>()

  constructor(public key: string | null = null) {
    this.next = this.saved()
    this.now = new Map(this.next)
  }

  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener) } }

  get<T>(place: string) { return current(this.now, place) as T | undefined }

  expireReply(place: string) {
    this.get(place)
    this.write()
    this.listeners.forEach((listener) => listener())
  }

  /** Everything kept at the places that start with `prefix`, by the rest of the place. */
  all<T>(prefix: string) {
    return [...this.now].flatMap(([place, { value }]): [string, T][] => place.startsWith(prefix) ? [[place.slice(prefix.length), value as T]] : [])
  }

  /** Keeps what is at a place, or nothing. `next` is what the place opens with next time, when that differs: words on their way are out of their box here, and back in it there. */
  set(place: string, value: unknown, next = value) {
    const at = Date.now()
    if (value === undefined) this.now.delete(place)
    else this.now.set(place, { at, value })
    if (next === undefined) this.next.delete(place)
    else this.next.set(place, { at, value: next })
    this.write()
    this.listeners.forEach((listener) => listener())
  }

  /** He signed in while the page was open: what he typed before the key came is written down too. */
  keep(key: string) {
    if (key === this.key) return
    // Another home's words never join these.
    if (this.key) (this.now.clear(), this.next.clear())
    this.key = key
    const saved = this.saved()
    this.now = new Map([...saved, ...this.now])
    this.next = new Map([...saved, ...this.next])
    this.write()
    this.listeners.forEach((listener) => listener())
  }

  private saved(): Map<string, Kept> {
    if (!this.key) return new Map()
    try {
      const saved = JSON.parse(localStorage.getItem(WORDS_KEY) ?? "null")
      if (saved?.key !== this.key) return new Map()
      const old = Date.now() - WORDS_MAX_AGE_MS
      return new Map(Object.entries(saved.places as Record<string, Kept>).filter(([, kept]) => kept?.at > old && kept.value != null))
    } catch { return new Map() }
  }

  private write() {
    if (!this.key) return
    for (const place of this.next.keys()) current(this.next, place)
    const store = () => this.next.size ? localStorage.setItem(WORDS_KEY, JSON.stringify({ key: this.key, places: Object.fromEntries(this.next) })) : localStorage.removeItem(WORDS_KEY)
    try { store() } catch {
      // No room left: his words matter more than a faster start.
      clearSnapshot()
      try { store() } catch { /* They stay in memory. */ }
    }
  }

  /** Nothing is kept here any more, also not what something still on its way puts back. */
  retire() {
    this.key = null
    this.now.clear()
    this.next.clear()
    this.set = () => {}
  }
}

/** Signed out, or another home: nothing he typed stays on this Mac. */
export function forgetWords(old: Words) {
  old.retire()
  try { localStorage.removeItem(WORDS_KEY) } catch { /* A page with no storage kept nothing. */ }
  return new Words()
}

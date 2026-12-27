import { clearSnapshot } from "./snapshot"

/** Where his unsent words are kept on this Mac, under the signed-in home's key. */
export const WORDS_KEY = "remy.words"
/** Words he hasn't touched for this long are let go. */
export const WORDS_MAX_AGE_MS = 90 * 86_400_000

interface Kept { at: number; value: unknown }

function current(place: string, kept: Kept, old: number): Kept | undefined {
  if (!place.startsWith("ask:thread:") || !kept.value) return kept
  const draft = kept.value as { text: string; sent?: { at?: number }; earlier?: { at?: number } }
  if (draft.sent?.at !== undefined && draft.sent.at <= old) return
  if (draft.earlier?.at !== undefined && draft.earlier.at <= old) {
    return draft.text ? { ...kept, value: { ...draft, earlier: undefined } } : undefined
  }
  return kept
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

  get<T>(place: string) {
    const item = this.now.get(place)
    if (!item || !place.startsWith("ask:thread:")) return item?.value as T | undefined
    const kept = current(place, item, Date.now() - WORDS_MAX_AGE_MS)
    if (!kept) this.now.delete(place)
    else if (kept !== item) this.now.set(place, kept)
    return kept?.value as T | undefined
  }

  expireReply(place: string) {
    this.get(place)
    this.write()
    this.listeners.forEach((listener) => listener())
  }

  /** Everything kept at the places that start with `prefix`, by the rest of the place. */
  all<T>(prefix: string) {
    return [...this.now.keys()].flatMap((place): [string, T][] => {
      if (!place.startsWith(prefix)) return []
      const value = this.get<T>(place)
      return value === undefined ? [] : [[place.slice(prefix.length), value]]
    })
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
      const entries = new Map<string, Kept>()
      for (const [place, item] of Object.entries(saved.places as Record<string, Kept>)) {
        if (!(item?.at > old) || item.value == null) continue
        if (place.startsWith("ask:thread:")) {
          type Reply = { type: string; key?: string; at?: number; files?: unknown[]; held?: boolean }
          const { sent, earlier } = item.value as { sent?: Reply; earlier?: Reply }
          for (const reply of [sent, earlier]) {
            if (reply?.type === "thread.say" && reply.key && !reply.files?.length && !reply.held && reply.at === undefined) reply.at = item.at
          }
        }
        const kept = current(place, item, old)
        if (kept) entries.set(place, kept)
      }
      return entries
    } catch { return new Map() }
  }

  private write() {
    if (!this.key) return
    const old = Date.now() - WORDS_MAX_AGE_MS
    for (const [place, item] of this.next) if (place.startsWith("ask:thread:")) {
      const kept = current(place, item, old)
      if (kept) this.next.set(place, kept)
      else this.next.delete(place)
    }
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

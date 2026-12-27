import type { Words } from "@/bridge/words"

/** `key` is that of a press that didn't go, kept until he changes the words, so sending them again is the same press. */
interface Line { text: string; key?: string }
/** The field's words, then any that didn't go while he had started others. `going` are on their way: out of the field, and back in it if the window closes before they are taken. */
interface Lines { all: Line[]; going: Line[] }
const NO_LINES: Lines = { all: [], going: [] }

/** A line he types at `place` and sends. It empties at once, and gets the words back if they didn't go. */
export function lineAt(words: Words, place: string) {
  const at = "line:" + place
  const get = () => words.get<Lines>(at) ?? NO_LINES
  const set = (change: (now: Lines) => Lines) => {
    const now = change(get())
    const left = [...now.all, ...now.going].filter((one) => one.text)
    words.set(at, now.all.some((one) => one.text) || now.going.length ? now : undefined, left.length ? { all: left, going: [] } : undefined)
  }
  return {
    read: () => get().all[0]?.text ?? "",
    // Emptying the field brings up the words still waiting behind it
    write: (text: string) => set(({ all: [, ...kept], going }) => ({ all: text || !kept.length ? [{ text }, ...kept] : kept, going })),
    /** Whether they were taken. */
    send: async (go: (line: string, key: string) => Promise<unknown>) => {
      const now = get().all[0]
      if (!now?.text.trim()) return true
      const sent = { text: now.text, key: now.key ?? crypto.randomUUID() }
      set(({ all, going }) => ({ all: all.slice(1), going: [...going, sent] }))
      const taken = Boolean(await go(sent.text.trim(), sent.key))
      if (!get().going.includes(sent)) return taken
      set(({ all: [first, ...kept], going }) => ({
        all: taken ? (first ? [first, ...kept] : []) : first?.text ? [first, sent, ...kept] : [sent, ...kept],
        going: going.filter((one) => one !== sent),
      }))
      return taken
    },
  }
}

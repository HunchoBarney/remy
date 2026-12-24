import type { Words } from "@/bridge/words"

/** Words typed into a field and not saved: what he started from, and the save while it is on its way. */
export interface Draft { text: string; was: string; sending?: Promise<boolean> }

/** Keeps a field's words in it while `save` is on its way, and after that only if they weren't taken. */
export function sendDraft(words: Words, place: string, { text, was }: Draft, save: Promise<boolean>) {
  const kept: Draft = { text, was }
  const sent: Draft = { ...kept, sending: save.then((taken) => {
    if (words.get(place) === sent) words.set(place, taken ? undefined : kept)
    return taken
  }) }
  words.set(place, sent, kept)
}

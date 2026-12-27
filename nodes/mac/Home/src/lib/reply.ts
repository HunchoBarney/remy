import type { RemyState } from "@/bridge/client"
import type { FeedItem, Message, NewerMail, ReplyBase } from "@/bridge/types"

export interface HomeReply {
  /** What the box holds: what he typed here, else his own from Mail, else Remy's. */
  text: string
  /** Goes with a Send, so the brain can tell it's still what he wrote last. */
  base: ReplyBase
  /** He saved another in Mail after he began this one, so it can't go until he picks. */
  behind: boolean
  /** That other one's words, when Home has them. */
  other?: string
}

/** Remy's own words in a reply box, and none where they are his: those must go when he discards them, so they are never held. */
export const remysWords = (item: FeedItem, { replyEdits }: Pick<RemyState, "replyEdits">) => item.saved_reply || replyEdits[item.id] !== undefined ? "" : item.draft ?? ""

/** `held` is what Remy had in the box when he put the cursor in it: a draft that comes after that leaves it alone. */
export function replyOf(item: FeedItem, { replyEdits, replyBases }: Pick<RemyState, "replyEdits" | "replyBases">, held?: string): HomeReply {
  const edit = replyEdits[item.id]
  const text = edit ?? (item.saved_reply ? undefined : held) ?? item.draft ?? ""
  const { key, other, ...kept } = replyBases[item.id] ?? {}
  if (edit !== undefined && item.saved_reply && !item.draft && (!item.saved_reply.alternative || (!key && !kept.kept))) return { text, base: {}, behind: true }
  if (edit !== undefined && key) return { text, base: { key, ...(kept.over !== undefined && { over: kept.over }) }, behind: other !== undefined, other: other?.text }
  if (!item.saved_reply) return { text, base: {}, behind: false }
  const { version } = item.saved_reply
  if (edit === undefined || (item.draft && edit.trim() === item.draft.trim())) return { text, base: item.draft ? { saved: version } : { over: version }, behind: false }
  const { saved, over } = kept
  return { text, base: saved !== undefined ? { saved, edited: true } : over !== undefined ? { over } : {}, behind: (saved ?? over) !== version, other: item.draft }
}

const sameMessage = (a: Message, b: Message) => a.at === b.at && a.from.name === b.from.name

/** A card's messages with the ones that came since, each once. */
export const withNewer = (messages: Message[], { messages: newer }: Pick<NewerMail, "messages"> = { messages: [] }) =>
  [...messages, ...newer.filter((one) => !messages.some((had) => sameMessage(had, one)))]

/** What came since, once `next` is known too: its words are the fuller ones. */
export const addNewer = (held: NewerMail | undefined, next: NewerMail): NewerMail => ({
  seen: [...new Set([...held?.seen ?? [], ...next.seen])],
  messages: withNewer(next.messages, held).sort((a, b) => a.at - b.at),
})

const box = (item: FeedItem) => item.id.slice(0, item.id.lastIndexOf(":"))
const messageOf = (item: FeedItem) => item.id.slice(item.id.lastIndexOf(":") + 1)

/**
 * A newer email in a conversation takes its card's place, but not from under a reply he is writing: that card stays, and
 * the new email goes on it. When someone else wrote it, their own card shows too, so his words can't go to them by mistake.
 */
export function keepAnswering<T extends FeedItem>(before: T[], after: T[], newerMail: Record<string, NewerMail>, answering: (item: T) => boolean): { items: T[]; newerMail: Record<string, NewerMail> } {
  let items = after
  for (const old of before) {
    if (!old.conversation || after.some((item) => item.id === old.id) || !answering(old)) continue
    const newer = after.filter((item) => item.conversation === old.conversation && box(item) === box(old))
    const held = newerMail[old.id]
    if (!newer.length && !held?.messages.length) continue
    const fresh = newer.filter((item) => item.from && !held?.seen.includes(messageOf(item)) && !held?.messages.some((one) => one.at === item.at))
    if (fresh.length) newerMail = { ...newerMail, [old.id]: addNewer(held, { seen: [], messages: fresh.map((item) => ({ from: item.from!, at: item.at, text: item.snippet ?? item.title, app: item.app })) }) }
    const replaced = newer.filter((item) => item.from?.handle?.toLowerCase() === old.from?.handle?.toLowerCase())
    const at = newer.length ? items.indexOf(newer[0]) : 0
    items = [...items.slice(0, at), fresh.length ? { ...old, thread: undefined } : old, ...items.slice(at)].filter((item) => !replaced.includes(item))
  }
  return { items, newerMail }
}

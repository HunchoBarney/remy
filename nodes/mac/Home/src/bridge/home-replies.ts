import { ONE_DRAFT } from "../../../../../brain/src/mail-contract"
import type { RemyState } from "./client"
import type { MailLoader } from "./mail-loader"
import type { Composer } from "./mail-unsent"
import type { FeedItem, KeptBase, ReplyBase } from "./types"
import type { Words } from "./words"

type Shown = Pick<RemyState, "features" | "feed" | "mail" | "foundMail" | "newerMail" | "replyEdits" | "replyBases">
type Reply = { item: string; text: string } & ReplyBase

/** What this needs of the rest of Home. */
interface Home {
  mail: MailLoader
  state(): Shown
  set(patch: Edits): void
  /** Its reply is on its way or sent. */
  busy(item: string): boolean
}

type Edits = Pick<Shown, "replyEdits" | "replyBases">

/** The replies he was typing on Home's cards when it last closed. */
export function typedReplies(words: Words): Edits {
  const kept = words.all<{ text: string; base?: KeptBase }>("reply:").filter(([, { text }]) => typeof text === "string")
  return {
    replyEdits: Object.fromEntries(kept.map(([id, { text }]) => [id, text])),
    replyBases: Object.fromEntries(kept.flatMap(([id, { base }]) => base ? [[id, base]] : [])),
  }
}

/** Writes them down as they change. */
export function keepReplies(words: Words, was: Edits, { replyEdits, replyBases }: Edits) {
  if (was.replyEdits === replyEdits && was.replyBases === replyBases) return
  for (const id of new Set([...Object.keys(was.replyEdits), ...Object.keys(replyEdits)])) {
    if (was.replyEdits[id] === replyEdits[id] && was.replyBases[id] === replyBases[id]) continue
    words.set("reply:" + id, replyEdits[id] === undefined ? undefined : { text: replyEdits[id], base: replyBases[id] })
  }
}

const blank = (composer: Composer) => !composer.text.trim()

/**
 * The replies on Home's cards. A reply to an email is the message he's writing in Mail, and its card shows that one: what
 * he types on either is typed in both. Until Mail's store is here his words wait on the card, and join Mail's when it comes.
 */
export class HomeReplies {
  private seen: unknown[] = []
  private pending = new WeakMap<KeptBase, string[]>()

  constructor(private home: Home) {
    home.mail.subscribe(() => {
      home.mail.desk?.subscribe(() => this.follow())
      this.follow()
    })
  }

  private items() {
    const { feed, mail, foundMail } = this.home.state()
    return [feed, mail ?? [], foundMail].flat()
  }

  /** Whether the brain keeps one reply for each conversation. */
  private get one() { return this.home.state().features.includes(ONE_DRAFT) }

  /** Mail's store, when it does. */
  private get desk() { return this.one ? this.home.mail.desk : undefined }

  /** The message in Mail that answers this item, when its card can show it. */
  private composer(item: FeedItem) {
    const found = item.app === "gmail" ? this.desk?.writing.find(item.connection_key, item.conversation) : undefined
    return found && this.desk!.writing.fits(found, item) ? found : undefined
  }

  /** Brings the cards and Mail together after either changed. */
  follow() {
    const { desk } = this
    if (!desk) return
    const { feed, mail, foundMail, replyEdits, replyBases } = this.home.state()
    const now = [desk, desk.snapshot().composers, feed, mail, foundMail, replyEdits, replyBases]
    if (now.every((part, n) => part === this.seen[n])) return
    this.seen = now
    for (const item of this.items()) this.adopt(item)
    const { composers } = desk.snapshot()
    const edits = { ...this.home.state().replyEdits }, bases = { ...this.home.state().replyBases }
    let changed = false
    for (const [id, { key, typed }] of Object.entries(bases)) if (key && !typed && !composers[key] && !this.home.busy(id)) {
      delete edits[id]
      delete bases[id]
      changed = true
    }
    for (const item of this.items()) {
      const { id } = item, composer = this.composer(item)
      if (this.home.busy(id)) continue
      if (!composer) {
        if (!bases[id]?.key || bases[id].typed) continue
        delete edits[id]
        delete bases[id]
        changed = true
        continue
      }
      if (blank(composer) && !composer.draft && edits[id] === undefined) continue
      const base: KeptBase = { key: composer.key, ...(composer.base && { over: composer.base }), ...(composer.other && { other: { text: composer.other.text, version: composer.other.version } }) }
      if (edits[id] === composer.text && JSON.stringify(bases[id]) === JSON.stringify(base)) continue
      edits[id] = composer.text
      bases[id] = base
      changed = true
    }
    if (changed) this.home.set({ replyEdits: edits, replyBases: bases })
  }

  private shown(item: FeedItem) {
    return this.home.state().newerMail[item.id]?.seen ?? item.seen
  }

  defer(item: FeedItem, base: KeptBase) {
    if (item.app === "gmail") this.pending.set(base, this.shown(item)?.slice() ?? [])
    return base
  }

  /** What he typed on a card before Mail's store was here. With other words in Mail by now, he picks. */
  private adopt(item: FeedItem, sending = this.home.busy(item.id)) {
    const { replyEdits, replyBases } = this.home.state()
    const { [item.id]: text } = replyEdits, { [item.id]: base } = replyBases
    if (text === undefined || (base?.key && !base.typed) || sending) return
    const composer = this.composer(item)
    if (!composer) {
      const version = base?.saved ?? (base?.kept && base.over)
      const shown = version && base ? this.pending.get(base) ?? [] : undefined
      if (text.trim()) this.desk!.writing.fromHome(item, text, version, shown)
      return
    }
    if (composer.text.trim() === text.trim()) return
    if (blank(composer) || base?.key === composer.key) return this.desk!.composer(composer.key, { text, touched: true })
    if (!text.trim()) return
    this.home.set({ replyEdits, replyBases: { ...replyBases, [item.id]: { key: composer.key } } })
    this.desk!.composer(composer.key, { other: { text } })
  }

  /** He typed on a card. Answers with whether Mail has it, or the base to keep with it on the card. */
  type(item: FeedItem | undefined, text: string, { saved }: ReplyBase): true | KeptBase | undefined {
    if (!item) return
    if (this.desk && (text.trim() || this.composer(item)) && this.desk.writing.fromHome(item, text, saved, this.shown(item))) return true
    const kept = this.home.state().replyBases[item.id]
    if (saved && !kept && this.home.state().replyEdits[item.id] === undefined) return this.defer(item, { saved })
    return kept?.key ? { ...kept, typed: true } : undefined
  }

  /** He picked between the reply on the card and another. Answers with whether that was Mail's to settle. */
  settle(item: FeedItem, keep: boolean) {
    const key = this.composer(item)?.key
    if (key) this.desk!.writing.settle(key, keep, item, this.shown(item))
    return key !== undefined
  }

  /** He pressed Send on these. Each goes as the message Mail has, so it can't go from there too; nothing when one has changed since. */
  press<T extends Reply>(replies: T[]): T[] | undefined | Promise<T[] | undefined> {
    const inMail = replies.some(({ key, item: id }) => {
      const item = key ? undefined : this.items().find((one) => one.id === id)
      return key || (this.one && this.home.state().replyBases[id]?.kept) || (item && this.composer(item))
    })
    return inMail ? this.take(replies) : replies
  }

  private async take<T extends Reply>(replies: T[]): Promise<T[] | undefined> {
    const { newerMail } = this.home.state()
    if (!this.home.mail.desk && this.one) await this.home.mail.load().catch(() => {})
    const pressed: T[] = []
    for (const { key: _, ...reply } of replies as (T & { key?: string })[]) {
      const item = this.items().find(({ id }) => id === reply.item)
      if (item && this.desk) this.adopt(item, false)
      const composer = item && this.composer(item)
      if (!composer || (blank(composer) && !composer.touched)) {
        pressed.push(reply as unknown as T)
        continue
      }
      const its = await this.desk?.writing.press(composer.key, newerMail[reply.item]?.seen)
      if (its) pressed.push({ item: reply.item, text: reply.text, key: its.key, ...(its.base && { over: its.base }) } as unknown as T)
      if (its?.text.trim() === reply.text) continue
      this.release(pressed)
      return
    }
    return pressed
  }

  /** Those that went leave Mail too, but for what he has written since. He can go on with the others, but for one that may have gone. */
  settled(replies: Reply[], sent: Set<string>, unsure: Set<string>) {
    for (const { item, key } of replies) if (key && sent.has(item)) this.home.mail.desk?.writing.went(key)
    this.release(replies.filter(({ item }) => !sent.has(item) && !unsure.has(item)))
  }

  private release(replies: Reply[]) {
    for (const { key } of replies) if (key) this.home.mail.desk?.writing.release(key)
  }
}

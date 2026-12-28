import { written, replyRecipients, recipientEdit, fileEdit, composeOf, newKey, replySubject, sameAddress, savedDraft, uploading } from "@/lib/mail-compose"
import { DRAFT_INCOMING, OVER_ERROR, type MailAnswer, type MailCompose, type MailThread, type MailUpload } from "@/lib/mail"
import { missingFile, withoutKept, type Composer } from "./mail-unsent"
import { mailKey } from "@/lib/mail-rows"
import type { FeedItem } from "./types"

type Saved = Extract<MailAnswer, { type: "mail.draft" }>
interface Saving { uploads?: boolean; key: string; account: string; kept?: { request: MailCompose; restored?: string; saved?: Partial<Composer> }; pending?: { draft?: string; thread: string; account: string; base?: number; opened?: string }; version?: number; opened?: string; sourceRecipients?: Composer["sourceRecipients"]; sourceFiles?: Composer["sourceFiles"]; revision?: { account: string; draft?: string; opened?: string; saved: string; kept?: boolean }; next?: MailCompose; pressing?: boolean; running: Promise<string | undefined> }

/** What this needs of the rest of Mail. */
interface Desk {
  composers(): Record<string, Composer>
  composer(key: string, change: Partial<Composer> | Composer | null): void
  online(account: string): boolean
  /** Whether the brain keeps one reply for each conversation. */
  one(): boolean
  /** Whether Gmail's copy of this one is still being looked for, since the window last closed. */
  checking(key: string): boolean
  /** He has pressed Send on this one here. */
  sent(key: string): boolean
  save(compose: MailCompose, base?: number, replaces?: { draft: string; opened: string }): Promise<Saved>
  active(account: string): () => boolean
  discard(account: string, draft: string | { id: string; opened: string }, opened?: string): void
  held(account: string, thread: string): MailThread | undefined
  reread(account: string, thread: string): void
  /** Gmail has a message he closed. */
  closed(composer: Composer): void
  /** Gmail didn't take one he closed. */
  lost(composer: Composer): void
}

/** How long after his last change a message is saved. */
const AUTOSAVE = 1_500
/** How long until one Gmail didn't take is tried again, each time. */
const AGAIN = [5_000, 30_000, 120_000, 600_000]
/** How often one Gmail said no to is tried before it waits for the next connection. */
const REFUSED = 3

/** Whether a message is just words to one person: only those can take another reply's place as they are. */
const plain = ({ to, cc, bcc, files, kept }: Composer) => to.length === 1 && !cc.length && !bcc.length && !files?.length && !kept

const reviewEdit = ({ opened_people, opened_cc, opened_uploads, opened_files, files, draft_files }: MailCompose) => !!(opened_people || (opened_cc !== undefined && (files?.length || draft_files)) || opened_uploads || (opened_files && !files?.length))

/** Whether a message goes to just the person Home would send this item's reply to, so both can show it. */
export const forItem = (composer: Composer, item: FeedItem) => plain(composer) && sameAddress(composer.to[0], item.from?.handle ?? "")

export const replyFor = (composers: Record<string, Composer>, account?: string, thread?: string) =>
  Object.values(composers).find((one) => !one.card && (one.kind === "reply" || one.kind === "all") && one.thread === thread && one.account === account)

/**
 * The messages he's writing, saved to Gmail as he goes wherever he writes them. A conversation has one reply, which
 * Home and Mail both show: a version saved somewhere else takes its place, unless he has changed it here since. Then he picks.
 */
export class MailDrafts {
  private saves = new Map<string, Saving>()
  private timers = new Map<string, { of: Composer; timer: ReturnType<typeof setTimeout> }>()
  /** Those Gmail didn't take, with what they said. */
  private failed = new Map<string, { account: string; times: number; text: string; refused: number }>()
  /** Drafts on their way out of Gmail. A save waits for them, so it isn't taken for a second reply. */
  private leaving = new Set<Promise<unknown>>()
  /** The version each conversation was last read again for. */
  private asked = new Map<string, number>()
  private items: FeedItem[] = []
  /** What each draft saved from here carries, so more can be added to it. */
  readonly files = new Map<string, { draft: string; account: string; thread?: string; opened?: string; files: MailUpload[]; reply?: { key: string; version: number; closed?: boolean } }>()

  constructor(private desk: Desk) {}

  /** Home is closing. */
  dispose() {
    this.clear()
    this.follow = () => {}
  }

  clear() {
    for (const { timer } of this.timers.values()) clearTimeout(timer)
    for (const map of [this.timers, this.saves, this.failed, this.asked, this.files]) map.clear()
    this.items = []
  }

  retire(account: string) {
    for (const entry of this.files.values()) if (entry.account === account) entry.reply = undefined
    for (const [key, entry] of this.saves) if (entry.account === account) this.saves.delete(key)
    for (const [key, entry] of this.failed) if (entry.account === account) this.failed.delete(key)
  }

  closeSaved(composer: Composer) {
    const saved = composer.draft && this.files.get(mailKey({ account: composer.account, id: composer.draft }))
    if (saved && saved.reply?.key === composer.key && saved.reply.version === composer.base && saved.opened === composer.sourceFiles?.id
      && saved.files === composer.sourceFiles?.original && !composer.pressed && !this.desk.sent(composer.key)) saved.reply.closed = true
    this.desk.composer(composer.key, null)
  }

  saving(key: string) { return this.saves.get(key) }

  private uncertain(entry: Saving) {
    this.saves.delete(entry.key)
    this.desk.composer(entry.key, { other: { version: 0 }, saved: undefined, touched: true, shut: undefined })
    return undefined
  }

  undoKept(composer: Composer, entry?: Saving): Composer {
    if (!entry) return composer
    const { key, account, thread, draft, base } = composer
    const { pending, kept } = entry
    if (kept && pending && pending.account === account && pending.thread === thread && pending.draft === draft && pending.base === base
      && (kept.restored ?? kept.request.key) === entry.key) {
      const touched = this.queuedEdit(kept.request, composeOf(composer)) || this.typing(composer)
      if (kept.saved) return { ...composer, ...kept.saved, reviewed: undefined, touched }
      if (this.saves.get(entry.key) === entry) {
        this.saves.delete(entry.key)
        entry.key = kept.restored = key
        this.saves.set(key, entry)
        return { ...composer, touched }
      }
    }
    return { ...composer, saved: undefined, touched: true, other: { version: 0 } }
  }

  moveSave(key: string, to: Composer) {
    const saving = this.saves.get(key)
    if (!saving) return
    this.saves.delete(key)
    this.saves.set(to.key, Object.assign(saving, { key: to.key, next: saving.next && composeOf(to) }))
  }

  /** The reply to a conversation, also one still on its way to Gmail after he closed it. */
  find(account?: string, thread?: string) { return replyFor(this.desk.composers(), account, thread) }

  /** Whether Home can show this one as the reply to an item. */
  fits(composer: Composer, item: FeedItem) { return forItem(composer, item) }

  /** Called on every change: what he has changed is saved once he pauses. */
  follow() {
    const composers = this.desk.composers()
    for (const [key, { of, timer }] of this.timers) if (composers[key] !== of || !this.desk.online(of.account)) {
      clearTimeout(timer)
      this.timers.delete(key)
    }
    for (const composer of Object.values(composers)) {
      const { key, text } = composer
      if (this.timers.has(key) || !this.due(composer)) continue
      const failed = this.failed.get(key)
      const again = failed?.text === text ? failed : undefined
      if (again && again.refused >= REFUSED) continue
      const timer = setTimeout(() => {
        this.timers.delete(key)
        this.desk.composer(key, { touched: false })
        void this.save(composeOf(composer))
      }, again ? AGAIN[Math.min(again.times, AGAIN.length) - 1] : AUTOSAVE)
      this.timers.set(key, { of: composer, timer })
    }
  }

  needsReview(composer: Composer, seen?: string[]) {
    const { thread, draft, shown, saved } = composer
    if (!thread || (!draft && !composer.base)) return false
    if (shown) return saved === "failed" && !!(seen ?? this.desk.held(composer.account, thread)?.seen)?.some((id) => !shown.includes(id))
    return draft ? reviewEdit(composeOf(composer)) : saved === "failed"
  }

  review(key: string, thread: MailThread) {
    const composer = this.desk.composers()[key]
    if (!composer || !thread.seen?.length || composer.account !== thread.account || composer.thread !== thread.id
      || composer.other || composer.pressed || !this.needsReview(composer, thread.seen)) return
    this.failed.delete(key)
    this.desk.composer(key, { shown: thread.seen.slice(), saved: undefined, touched: true })
  }

  typing(composer: Composer) {
    return (composer.kind === "reply" || composer.kind === "all") && Object.values(composer.typing ?? {}).some(Boolean)
  }

  deferred(composer: Composer) {
    if (this.typing(composer) || this.needsReview(composer)) return true
    if ((composer.kind === "reply" || composer.kind === "all") && composer.files?.some((file) => file.error)) return true
    if (this.saves.get(composer.key)?.pressing) return true
    if (composer.kind === "new") return composer.pressed === "same"
    return !!composer.pressed && (composer.pressed === "same" || !composer.pressedTo || !plain(composer) || !sameAddress(composer.pressedTo, composer.to[0]))
  }

  private due(composer: Composer) {
    const { key, touched, drafting, other, shut } = composer
    if (this.deferred(composer)) return false
    return this.desk.online(composer.account) && touched && !this.desk.checking(key) && !composer.files?.some((file) => file.error === missingFile) && !drafting && !other && written(composer) && !((shut || composer.kind === "reply" || composer.kind === "all") && uploading(composer))
  }

  /** The connection is back: what Gmail didn't get is saved now. */
  again() {
    for (const { timer } of this.timers.values()) clearTimeout(timer)
    this.timers.clear()
    this.failed.clear()
    this.follow()
  }

  /** Saves a message to Gmail. One save at a time for each, and only the latest words wait their turn. */
  save(compose: MailCompose): Promise<string | undefined> {
    if (compose.thread && !compose.forward && (compose.to.length > 1 || compose.cc || compose.bcc)) {
      const { to, cc, bcc } = replyRecipients(compose)
      compose = { ...compose, to, cc: cc.length ? cc : undefined, bcc: bcc.length ? bcc : undefined }
    }
    const held = this.saves.get(compose.key)
    const current = this.desk.composers()[compose.key]
    if (current && this.deferred(current)) return held?.running ?? Promise.resolve(undefined)
    if (held) {
      held.next = compose.thread && current?.thread === compose.thread && current.account === compose.account && current.draft === compose.draft && current.files?.length === 0
        ? { ...compose, files: [] } : compose
      return held.running
    }
    const entry: Saving = { uploads: !!compose.files?.length, key: compose.key, account: compose.account, running: Promise.resolve(undefined) }
    this.desk.composer(compose.key, { saved: "saving" })
    this.saves.set(compose.key, entry)
    entry.running = this.run(compose, entry).catch(() => undefined)
    return entry.running
  }

  private retryCurrent(entry: Saving) {
    this.saves.delete(entry.key)
    this.desk.composer(entry.key, { saved: undefined, touched: true })
    return undefined
  }

  private async run(compose: MailCompose, entry: Saving) {
    let draft = compose.thread || compose.opened || compose.draft_files ? compose.draft : undefined, opened = compose.opened
    let next: MailCompose | undefined = compose
    while (next && !this.desk.sent(entry.key)) {
      entry.next = undefined
      const active = this.desk.active(next.account)
      try {
        if (!next.thread && next.draft_files && !opened) throw Object.assign(new Error("Open the draft to check its files again."), { kind: "answer" })
        if (this.leaving.size && next.thread && this.desk.one()) await Promise.all(this.leaving)
        if (this.saves.get(entry.key) !== entry) return
        if (next.key !== entry.key) return this.retryCurrent(entry)
        if (!active()) throw new Error("Mailbox unavailable")
        if (this.desk.sent(entry.key)) break
        // Gmail keeps a draft's files when it's saved without any, so once he has removed them all it's saved as a new one.
        const current = this.desk.composers()[entry.key]
        const queued = next.thread && draft && current?.draft === draft && "opened" in entry
        const reply = next.thread && current?.kind !== "new"
        const shown = reply && current?.account === next.account && current.thread === next.thread ? current.shown : undefined
        const cached = draft ? this.files.get(mailKey({ account: next.account, id: draft })) : undefined
        const known = draft && !next.files?.length && !next.draft_files && cached?.files.length
        const old: string | undefined = !next.thread && draft && !next.files?.length && !next.draft_files && ((cached?.opened === opened && known) || current?.removedUploads) ? draft : undefined
        const replaces = old && opened && !next.thread ? { draft: old, opened } : undefined
        const source = queued ? { opened: current?.base === undefined || next.draft_files ? entry.opened : undefined, opened_cc: undefined, opened_people: undefined, opened_files: undefined, opened_uploads: undefined, ...recipientEdit(entry.sourceRecipients, next), ...fileEdit(entry.sourceFiles, next.files) } : {}
        const receipt = queued ? entry.opened : current?.draft === draft ? current?.sourceRecipients?.id : undefined
        const request = { ...next, ...source, ...(!next.thread && { opened }), ...(shown && (draft || current?.base) && { shown }),
          ...(shown && receipt && !next.files?.length && !next.draft_files && (queued || !next.opened) && { opened: receipt }), ...(old && { opened: undefined, opened_cc: undefined, opened_people: undefined, opened_files: undefined, opened_uploads: undefined }), draft: old ? undefined : draft }
        if (!shown && reviewEdit(request)) return this.retryCurrent(entry)
        if (reply && known && request.opened_files === undefined) throw new Error("Check your draft in Gmail before continuing.")
        const base = old ? undefined : current?.base
        entry.uploads = !!request.files?.length
        entry.kept = reply && request.draft_files ? { request } : undefined
        const chosen = reply && base && !request.draft && this.desk.one()
        entry.pending = request.thread && (chosen || shown && (request.draft || base !== undefined && this.desk.one()) || entry.kept && request.draft)
          ? { draft: request.draft, thread: request.thread, account: request.account, opened: request.opened, base } : undefined
        const answer = await this.desk.save(request, base, replaces)
        if (this.saves.get(entry.key) !== entry) return
        const { key } = entry
        const moved = !!next.thread && key !== request.key && entry.kept?.restored !== key
        if (moved && (answer.changed || !answer.draft || answer.draft === request.draft)) return this.retryCurrent(entry)
        if (answer.changed) {
          const { version, text } = answer.changed, now = this.desk.composers()[key]
          this.saves.delete(key)
          const eligible = now && plain(now)
          const other = eligible && text !== undefined ? { version, text, ...(answer.draft && { draft: answer.draft }) }
            : eligible && chosen && !answer.draft && version > (base ?? 0) ? { version } : { version: 0 }
          this.desk.composer(key, { other, saved: undefined, touched: true, shut: undefined })
          return
        }
        if ((entry.pending && (!chosen || shown || this.desk.sent(key))) || (reply && request.draft && answer.draft !== request.draft)) {
          const replacing = moved || !request.draft || request.opened_files !== undefined && !request.files?.length
          const valid = base === undefined ? answer.version === undefined : answer.version !== undefined && answer.version > base
          const handoff = moved && !entry.pending && base !== undefined && !request.opened_files && !request.draft_files && !request.files?.length
          const confirmed = answer.opened ? answer.opened !== request.opened : handoff
          if (!valid || !confirmed || !answer.draft || (answer.draft !== request.draft) !== replacing) {
            if (!request.draft && !moved) return this.uncertain(entry)
            throw new Error("Check your draft in Gmail before continuing.")
          }
        }
        if (reply) this.coalesce(entry, entry.kept?.restored === key ? { ...request, key } : request, current)
        entry.version = answer.version
        entry.opened = answer.opened
        entry.sourceFiles = answer.opened && next.files?.length ? { id: answer.opened, count: next.files.length, original: next.files } : undefined
        entry.sourceRecipients = answer.opened ? { id: answer.opened, cc: request.cc ?? [], people: { to: request.to, bcc: request.bcc ?? [] } } : undefined
        entry.revision = answer.draft && answer.opened ? { account: next.account, draft, opened, saved: answer.draft, kept: next.draft_files } : undefined
        draft = answer.draft || (old ? undefined : draft)
        const cleanup = active() && !this.desk.sent(key)
        if (next.account !== entry.account) {
          if (cleanup && draft && next.thread && answer.opened) this.desk.discard(next.account, draft, answer.opened)
          else if (cleanup && !next.thread && answer.draft && answer.opened) this.desk.discard(next.account, { id: answer.draft, opened: answer.opened })
          draft = opened = entry.opened = undefined
        } else {
          opened = answer.opened
          if (draft) {
            const owner = cleanup && reply && key === request.key && entry.sourceFiles && answer.version !== undefined ? { key, version: answer.version } : undefined
            this.files.set(mailKey({ account: next.account, id: draft }), { draft, account: next.account, thread: next.thread, opened: answer.opened, files: next.files ?? [], reply: owner })
          }
          this.failed.delete(key)
          const removed = next.files?.length && !this.desk.composers()[key]?.files?.some((file) => file.key)
          const receipt: Partial<Composer> = { draft, ...(!next.thread && { opened, removedUploads: removed ? true : undefined }), saved: entry.next ? "saving" : "saved", ...(answer.version !== undefined && { base: answer.version }), ...(next.thread && { discardRevision: answer.opened, sourceRecipients: entry.sourceRecipients, sourceFiles: entry.sourceFiles, ...((entry.pending || !request.draft || !entry.next) && { opened: answer.version === undefined ? answer.opened : undefined }) }) }
          if (entry.kept) entry.kept.saved = receipt
          this.desk.composer(key, receipt)
        }
      } catch (error) {
        if (this.saves.get(entry.key) !== entry) return
        if (next.account !== entry.account && !next.thread) {
          draft = opened = entry.opened = undefined
          next = entry.next
          continue
        }
        if (entry.kept?.restored === entry.key) return this.uncertain(entry)
        if (next.key !== entry.key) return this.retryCurrent(entry)
        this.saves.delete(entry.key)
        this.missed(entry.key, next.account, next.text, this.queuedEdit(next, entry.next), error as Error & { kind?: string })
        throw error
      }
      next = entry.next
      const current = this.desk.composers()[entry.key]
      if (next && current && this.typing(current)) return this.retryCurrent(entry)
    }
    const { key } = entry
    this.saves.delete(key)
    const now = this.desk.composers()[key]
    if (now?.shut && !entry.pressing && !now.pressed && !now.touched && !now.other) this.desk.closed(now)
    else this.follow()
    return draft
  }

  private coalesce(entry: Saving, sent: MailCompose, before: Composer | undefined) {
    const next = entry.next, now = this.desk.composers()[entry.key]
    if (!next || !before || !now || sent.key !== entry.key || sent.key !== next.key || sent.draft !== next.draft
      || before.draft !== now.draft || before.base !== now.base || before.base !== next.base || before.shown !== now.shown
      || before.opened !== now.opened || before.reviewed !== now.reviewed || before.sourceRecipients !== now.sourceRecipients || before.sourceFiles !== now.sourceFiles) return
    if (!this.queuedEdit(sent, next)) entry.next = undefined
  }

  private queuedEdit(last: MailCompose, next?: MailCompose) {
    const proposal = ({ account, thread, forward, subject, text, to, cc, bcc, files, draft_files, opened_kept }: MailCompose) =>
      JSON.stringify([account, thread, forward, subject, text, to, cc, bcc, files ?? [], draft_files, opened_kept])
    return !!next && proposal(last) !== proposal(next)
  }

  private missed(key: string, account: string, text: string, queued: boolean, { kind, message }: Error & { kind?: string }) {
    const composer = this.desk.composers()[key]
    // He sent it, or another in its place, somewhere this window hadn't heard of.
    if (Object.values(OVER_ERROR).includes(message)) return composer && this.end(composer, queued || composer.pressed === "changed" || composer.touched === true || composer.text !== text)
    const was = this.failed.get(key)
    const { times, refused } = was?.text === text ? was : { times: 0, refused: 0 }
    this.failed.set(key, { account, times: times + 1, text, refused: refused + Number(kind === "answer") })
    if (message === DRAFT_INCOMING && composer?.thread && composer.base && !composer.draft && !times) this.desk.reread(account, composer.thread)
    const blocked = kind === "answer" && message !== DRAFT_INCOMING && refused + 1 >= REFUSED && typeof composer?.sourceFiles?.original === "string"
    this.desk.composer(key, { saved: "failed", touched: true, ...(blocked && { other: { version: 0 }, shut: undefined }) })
    const now = this.desk.composers()[key]
    if (now?.shut && !times) this.desk.lost(now)
  }

  /** A draft on its way out of Gmail. */
  leave<T>(going: Promise<T>) {
    this.leaving.add(going)
    void going.finally(() => this.leaving.delete(going))
    return going
  }

  /** What Home now says of the replies he has begun: one saved later somewhere else takes the place of what's here, or he picks. */
  home(items: FeedItem[]) {
    this.items = items
    if (this.desk.one()) for (const item of items) this.newer(item)
  }

  private newer(item: FeedItem) {
    const { app, connection_key: account, saved_reply: saved, draft } = item
    if (app !== "gmail" || !account || !saved) return
    const { version, thread, key } = saved
    const composer = this.find(account, thread)
    if (!composer) return this.reread(account, thread, version)
    if (composer.base === undefined || composer.base >= version || composer.pressed || (composer.other?.version ?? 0) >= version || this.saves.has(composer.key)) return
    if (composer.other?.version === 0 || (key === composer.key && saved.unconfirmed)) return
    if (key === composer.key && !composer.opened && !composer.discardRevision && !composer.touched && draft === undefined) return this.desk.composer(composer.key, { base: version })
    const fits = draft && forItem(composer, item)
    // What he typed on the card waits for his pick. Saving the one he keeps asks about this one then.
    const card = composer.other && composer.other.version === undefined ? composer.other.text : undefined
    if (card !== undefined && composer.touched) return
    if (composer.touched || ((composer.opened || composer.discardRevision || composer.base) && fits && draft === composer.text)) return this.desk.composer(composer.key, { other: { version, ...(fits && { text: draft }) } })
    if (fits) return this.desk.composer(composer.key, { text: draft, base: version, draft: undefined, opened: undefined, discardRevision: undefined })
    if (card !== undefined) return this.desk.composer(composer.key, { text: card, touched: true, other: { version } })
    this.desk.composer(composer.key, null)
    this.reread(account, thread, version)
  }

  private reread(account: string, thread: string, version: number) {
    const held = this.desk.held(account, thread), at = account + ":" + thread
    if (!held || (held.saved ?? 0) >= version || (this.asked.get(at) ?? 0) >= version) return
    this.asked.set(at, version)
    this.desk.reread(account, thread)
  }

  private itemOf(thread: Pick<MailThread, "account" | "id">) {
    return this.items.filter((item) => item.app === "gmail" && item.connection_key === thread.account && item.conversation === thread.id && item.draft)
  }

  /** What Remy has ready on Home for a conversation he hasn't answered. */
  suggested(account: string, id: string) {
    return this.items.find((item) => item.app === "gmail" && item.connection_key === account && item.conversation === id && item.draft && !item.saved_reply)?.draft
  }

  /** The reply he has begun there, when Home knows of a later one than this read of the conversation has. */
  begun(thread: MailThread): Partial<Composer> | undefined {
    const item = this.itemOf(thread).find(({ saved_reply: saved }) => saved && saved.version > (thread.saved ?? 0))
    return item && { to: [item.from?.handle ?? ""], cc: [], kind: "reply", text: item.draft, base: item.saved_reply!.version, saved: "saved" }
  }

  /** He writes a reply on Home: it is the one Mail has too. Answers with nothing when Home can't show that one. */
  fromHome(item: FeedItem, text: string, base = 0, seen?: string[]): string | undefined {
    const { connection_key: account, conversation: thread, from } = item
    const held = this.find(account, thread)
    if (!account || !thread || !from?.handle || (held && !forItem(held, item))) return
    const key = held?.key ?? newKey()
    const read = this.desk.held(account, thread)
    const draft = base > 0 && read?.saved === base ? savedDraft(read) : undefined
    const review = !held?.shown && seen && (seen.length || base) ? { shown: seen.slice() } : {}
    this.desk.composer(key, held ? { text, touched: true, shut: undefined, ...review } : {
      key, kind: "reply", account, to: [from.handle], cc: [], bcc: [], subject: replySubject(read?.subject ?? item.title), text, thread, base, draft, touched: true, ...review,
    })
    if (!held) this.newer(item)
    return key
  }

  separate(key: string) {
    const composer = this.desk.composers()[key]
    if (!composer?.other || !this.desk.online(composer.account)) return
    const next = composer.other.fresh ? key : newKey()
    if (next !== key) this.desk.composer(key, null)
    this.desk.composer(next, {
      ...composer, ...withoutKept(composer), key: next, other: undefined, draft: undefined, opened: undefined, reviewed: undefined, sourceRecipients: undefined, sourceFiles: undefined,
      discardRevision: undefined, discardOnly: undefined, base: undefined, saved: undefined, touched: false,
    })
  }

  /** He picked between this and the one saved somewhere else. That holds everywhere. */
  settle(key: string, keep: boolean, home?: FeedItem, seen?: string[]) {
    const composer = this.desk.composers()[key]
    if (!composer?.other) return
    const { version, text, draft } = composer.other
    if (home && version !== undefined && text === undefined) {
      const saved = home.saved_reply
      if (!keep || !version || saved?.version !== version || saved.thread !== composer.thread || (composer.draft && !saved.gmail)) return
    } else if (version === 0 || (composer.draft && version !== undefined && text === undefined)) return keep ? this.separate(key) : undefined
    const prior = keep && !draft && composer.draft && composer.discardRevision ? { draft: composer.draft, opened: composer.discardRevision } : undefined
    if (keep && home && version && !draft && composer.thread) this.reread(composer.account, composer.thread, version)
    const shown = home && version && !composer.shown ? { shown: seen?.slice() ?? [] } : {}
    const chosen = { other: undefined, ...shown, ...(version !== undefined && { base: version, draft, opened: undefined, discardRevision: undefined, discardOnly: prior,
      ...(!draft && { reviewed: undefined, sourceRecipients: undefined, sourceFiles: undefined }) }) }
    if (keep) return this.desk.composer(key, { ...chosen, touched: true })
    if (text !== undefined) return this.desk.composer(key, { ...chosen, text, touched: version === undefined, saved: version === undefined ? undefined : "saved" })
    this.desk.composer(key, null)
    if (composer.thread) this.desk.reread(composer.account, composer.thread)
  }

  /** Home is about to send this one: nothing of it is saved from here on. Answers with it, unless he has to pick first. */
  async press(key: string, seen?: string[]) {
    const before = this.desk.composers()[key]
    if (!before || before.other || !plain(before) || this.typing(before)) return
    if (!before.shown && seen?.length) this.desk.composer(key, { shown: seen.slice() })
    const saving = this.saves.get(key)
    if (saving) {
      saving.pressing = true
      saving.next = undefined
      await saving.running
    }
    const composer = this.desk.composers()[key]
    if (!composer || composer.other) return
    const changed = !plain({ ...composer, ...replyRecipients(composer) }) || !sameAddress(before.to[0], composer.to[0]) || composer.subject !== before.subject || composer.text !== before.text
    const typing = this.typing(composer)
    this.desk.composer(key, { pressed: changed || typing ? "changed" : "same", pressedTo: before.to[0], touched: changed || typing, fragment: !changed && typing ? "clean" : undefined })
    return composer
  }

  /** It didn't go from Home, so he can go on with it. */
  release(key: string) {
    if (!this.desk.composers()[key]?.pressed) return
    this.desk.composer(key, { pressed: undefined, pressedTo: undefined })
    this.desk.composer(key, { touched: true })
  }

  /** Home sent this one. */
  went(key: string) {
    const composer = this.desk.composers()[key]
    if (composer) this.end(composer, composer.pressed === "changed")
  }

  replied(account: string, thread: string, draft?: string, key?: string) {
    const local = this.find(account, thread)
    const fromHome = key && local?.base && !local.draft && !local.other && !local.pressed
      && this.itemOf({ account, id: thread }).find(({ saved_reply: saved }) => saved?.key === key && saved.thread === thread && saved.version === local.base)
    if (fromHome && !local?.filesOnly && local?.files?.length && local.text === fromHome.draft && forItem({ ...local, ...replyRecipients(local), files: undefined }, fromHome)) {
      this.end({ ...local, filesOnly: true }, true)
    }
    this.over((composer) => composer.account === account && ((composer.key === key && composer.pressed !== "changed")
      || Boolean(draft && composer.draft === draft) || Boolean(fromHome && composer === local)))
  }

  /** These were sent, or another reply was in their place. What he has written since stays, as a new message. */
  over(which: (composer: Pick<Composer, "account" | "key" | "draft" | "pressed">) => boolean) {
    for (const saved of this.files.values()) if (saved.reply && which({ account: saved.account, key: saved.reply.key, draft: saved.draft })) saved.reply = undefined
    for (const composer of Object.values(this.desk.composers())) {
      const { key, touched, pressed } = composer
      if (which(composer)) this.end(composer, pressed === "changed" || (touched === true && pressed !== "same") || this.saves.has(key))
    }
  }

  remainingNote(composer: Composer, rekey = false): Composer | undefined {
    const { account, kind, thread, shown, subject, to, cc, bcc, base, note } = composer
    const drafting = rekey ? undefined : composer.drafting
    if (!note && !drafting) return
    return { key: rekey ? newKey() : composer.key, account, kind, thread, shown, subject, to, cc, bcc, text: "", touched: true, note, drafting, ...(base !== undefined && { base: 0 }) }
  }

  /** It's over. What he has written since, and what he typed on the card and hasn't picked against it, is a new message: this one's key is used up. */
  private end(composer: Composer, newer: boolean) {
    const { key, base, other } = composer
    if (other?.version === 0) return
    const card = other?.version === undefined ? other : undefined
    const cancelled = composer.filesOnly && !composer.files?.length
    if (composer.filesOnly) {
      this.saves.delete(key)
      composer = { ...composer, filesOnly: undefined, text: "" }
      newer = !cancelled || this.typing(composer)
    }
    this.desk.composer(key, null)
    if (!newer && card?.text === undefined) {
      const note = this.remainingNote(composer, true)
      if (note) this.desk.composer(note.key, note)
      return
    }
    const onlyTyping = composer.fragment && this.typing(composer) && !this.saves.has(key) && !composer.files?.some((file) => !file.key)
      && (composer.pressed === "changed" || composer.saved === "saved")
    const left: Composer = {
      ...composer, key: newKey(), draft: undefined, saved: undefined, drafting: undefined, touched: true,
      fragment: onlyTyping || (cancelled && newer) ? "sent" : undefined, pressed: undefined, pressedTo: undefined, ...(base !== undefined && { base: 0 }),
      opened: undefined, reviewed: undefined, discardOnly: undefined, discardRevision: undefined, sourceRecipients: undefined, sourceFiles: undefined, keptProof: undefined,
      ...(newer ? { other: card } : { other: undefined, text: card!.text!, cc: [], bcc: [], files: undefined, kept: undefined }),
    }
    // A save under way is of the new one, so its draft is too.
    const saving = this.saves.get(key)
    if (saving) {
      this.saves.delete(key)
      if (!saving.pressing) this.saves.set(left.key, Object.assign(saving, { key: left.key, next: saving.next && composeOf(left) }))
    }
    this.desk.composer(left.key, left)
  }
}

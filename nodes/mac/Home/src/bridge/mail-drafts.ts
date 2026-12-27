import { written, composeOf, newKey, filesOf, replySubject, sameAddress, savedDraft, sourceKey, theirs, uploading } from "@/lib/mail-compose"
import { CHECK_REPLACEMENT, CHECK_REPLY, OVER_ERROR, type MailAnswer, type MailCompose, type MailMessage, type MailThread, type MailUpload } from "@/lib/mail"
import type { Composer } from "./mail-unsent"
import type { ConnectionAccount, FeedItem, KeptBase } from "./types"
import type { RemyState } from "./client"

type Saved = Extract<MailAnswer, { type: "mail.draft" }>
interface Saving { key: string; account: string; next?: MailCompose; saved?: Pick<Saved, "draft" | "revision" | "version">; running: Promise<string | undefined> }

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
  save(compose: MailCompose, base?: number, opened?: string): Promise<Saved>
  discard(account: string, draft: string, opened?: string): void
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
const typing = (composer: Composer) => Object.values(composer.typing ?? {}).some(Boolean)

/** Whether a message goes to just the person Home would send this item's reply to, so both can show it. */
export const forItem = (composer: Composer, item: FeedItem) => composer.other?.review === undefined && plain(composer) && sameAddress(composer.to[0], item.from?.handle ?? "")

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
  private failed = new Map<string, { times: number; text: string; refused: number }>()
  /** Drafts on their way out of Gmail. A save waits for them, so it isn't taken for a second reply. */
  private leaving = new Set<Promise<unknown>>()
  private discarding = new Set<ReturnType<typeof setTimeout>>()
  /** The version each conversation was last read again for. */
  private asked = new Map<string, number>()
  private items: FeedItem[] = []
  /** What each draft saved from here carries, so more can be added to it. */
  private files = new Map<string, { key: string; account: string; thread?: string; revision: string; files: MailUpload[] }>()

  private paused = new Map<string, { stopped: string } | { replacement: string }>()
  private writable = new Set<string>()

  inventory(accounts: ConnectionAccount[] | undefined, before: Set<string> | null) {
    this.writable.clear()
    if (!accounts) return this.follow()
    for (const box of accounts) if (!box.removal && box.status === "connected") this.writable.add(box.key)
    const previous = this.paused
    this.paused = new Map()
    for (const { kind, account } of Object.values(this.desk.composers())) {
      if (kind !== "new") continue
      const box = accounts.find((one) => one.key === account)
      if (box) {
        if (!box.removal && box.status !== "connected" && box.account && box.stopped_at) this.paused.set(account, { stopped: box.account })
        continue
      }
      const lost = previous.get(account)
      if (!lost) continue
      const matches = accounts.filter((one) => !one.removal && one.status === "connected" && ("replacement" in lost
        ? one.key === lost.replacement : !before?.has(one.key) && one.account === lost.stopped))
      if (matches.length === 1) this.paused.set(account, { replacement: matches[0].key })
    }
    this.follow()
  }

  retire(account: string, inventory: boolean) {
    const waiting = this.paused.get(account)
    const keep = inventory && waiting && "replacement" in waiting
    if (!keep) this.paused.delete(account)
    for (const [draft, cached] of this.files) if (cached.account === account) this.files.delete(draft)
    return Object.fromEntries(Object.entries(this.desk.composers()).filter(([, one]) => one.account !== account || (keep && one.kind === "new")))
  }

  stopped(account: string) { return !this.writable.has(account) }

  uploads(account: string, draft: string, revision?: string) {
    const cached = this.files.get(draft)
    return cached?.account === account && cached.revision === revision ? cached.files : undefined
  }

  constructor(private desk: Desk) {}

  /** Home is closing. */
  dispose() {
    this.clear()
    this.follow = () => {}
  }

  clear() {
    for (const { timer } of this.timers.values()) clearTimeout(timer)
    for (const timer of this.discarding) clearTimeout(timer)
    this.discarding.clear()
    for (const map of [this.timers, this.saves, this.failed, this.asked, this.files, this.paused]) map.clear()
    this.writable.clear()
    this.items = []
  }

  saving(key: string) { return this.saves.get(key) }

  submissionKey({ key, pressed }: Composer) {
    if (pressed !== "changed") return key
    const next = newKey(), saving = this.saves.get(key)
    if (saving) {
      this.saves.delete(key)
      this.saves.set(next, Object.assign(saving, { key: next, next: undefined }))
    }
    return next
  }

  acknowledged(compose: MailCompose, saving: Saving, draft?: string): MailCompose | undefined {
    const { saved } = saving
    if (!draft || !saved || saved.draft !== draft || !saved.revision || saving.key !== compose.key || saving.account !== compose.account) return
    return { ...compose, draft, opened: saved.revision, base: saved.version }
  }

  closeSaved(composer: Composer) {
    const { key, kind, thread, account, draft, opened } = composer
    if (kind === "new" && thread && draft && this.uploads(account, draft, opened)) this.desk.closed(composer)
    else this.desk.composer(key, null)
  }

  resume(thread: MailThread, message: MailMessage, text: string) {
    if (!message.draft) return
    const alone = thread.messages.every((one) => one.draft !== undefined)
    const his = alone ? undefined : this.find(thread.account, thread.id)
    if (his) return this.desk.composer(his.key, { shut: undefined })
    const files = this.uploads(thread.account, message.draft, message.id)
    const cached = this.files.get(message.draft)
    const source = thread.messages.find((one) => one.draft === message.draft && one.id === message.id)
    const receipt = alone ? thread.seen?.length === 0 && !message.files.length && !message.inline && source?.standalone_key : sourceKey(source, message.files.length)
    const resume = cached && files?.length === message.files.length && cached.thread === (alone ? undefined : thread.id) &&
      cached.key === receipt && !this.desk.sent(cached.key) && !this.saves.has(cached.key) && !this.desk.composers()[cached.key]
    const key = resume ? cached.key : newKey()
    this.desk.composer(key, {
      key, kind: alone ? "new" : message.to.length + message.cc.length > 1 ? "all" : "reply", account: thread.account, to: message.to.map((one) => one.email), cc: message.cc.map((one) => one.email),
      bcc: message.bcc?.map((one) => one.email) ?? [], subject: alone ? thread.subject : replySubject(thread.subject), text, thread: thread.id, shown: thread.seen, draft: message.draft, opened: message.id, saved: "saved", base: message.draft === savedDraft(thread) ? thread.saved : undefined,
      ...(message.files.length && (files?.length === message.files.length ? { files: filesOf(files) } : { kept: message.files })),
    })
  }

  /** The reply to a conversation, also one still on its way to Gmail after he closed it. */
  find(account?: string, thread?: string) { return replyFor(this.desk.composers(), account, thread) }

  /** Whether Home can show this one as the reply to an item. */
  fits(composer: Composer, item: FeedItem) { return forItem(composer, item) }

  forCard(item: FeedItem) {
    const found = item.app === "gmail" ? this.find(item.connection_key, item.conversation) : undefined
    return found && this.fits(found, item) ? found : undefined
  }

  toHome(items: FeedItem[], { replyEdits, replyBases }: Pick<RemyState, "replyEdits" | "replyBases">, busy: (id: string) => boolean) {
    const composers = this.desk.composers()
    const edits = { ...replyEdits }, bases = { ...replyBases }
    let changed = false
    for (const [id, { key, typed }] of Object.entries(bases)) if (key && !typed && !composers[key] && !busy(id)) {
      delete edits[id]
      delete bases[id]
      changed = true
    }
    for (const item of items) {
      const { id } = item, composer = this.forCard(item)
      if (busy(id)) continue
      if (!composer) {
        if (!bases[id]?.key || bases[id].typed) continue
        delete edits[id]
        delete bases[id]
        changed = true
        continue
      }
      if (!composer.text.trim() && !composer.draft && edits[id] === undefined) continue
      const base: KeptBase = { key: composer.key, ...(composer.base && { over: composer.base }), ...(composer.other && { other: { text: composer.other.text } }) }
      if (edits[id] === composer.text && JSON.stringify(bases[id]) === JSON.stringify(base)) continue
      edits[id] = composer.text
      bases[id] = base
      changed = true
    }
    if (changed) return { replyEdits: edits, replyBases: bases }
  }

  /** Called on every change: what he has changed is saved once he pauses. */
  follow() {
    const composers = this.desk.composers()
    for (const [key, { of, timer }] of this.timers) if (composers[key] !== of || this.stopped(of.account) || !this.desk.online(of.account)) {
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
        if (this.desk.composers()[key] !== composer || !this.due(composer)) return
        this.desk.composer(key, { touched: false })
        void this.save(composeOf(composer))
      }, again ? AGAIN[Math.min(again.times, AGAIN.length) - 1] : AUTOSAVE)
      this.timers.set(key, { of: composer, timer })
    }
  }

  private due(composer: Composer) {
    const { key, touched, drafting, other, pressed } = composer
    return !this.stopped(composer.account) && this.desk.online(composer.account) && touched && !composer.reviewRequired && !this.desk.checking(key) && !drafting && !other && pressed !== "same" && written(composer) && !uploading(composer) && !typing(composer)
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
    const shown = this.desk.composers()[compose.key]?.saveShown?.ids
    if (shown) compose = { ...compose, shown }
    const held = this.saves.get(compose.key)
    if (held) {
      held.next = compose
      return held.running
    }
    const entry: Saving = { key: compose.key, account: compose.account, running: Promise.resolve(undefined) }
    this.desk.composer(compose.key, { saved: "saving" })
    this.saves.set(compose.key, entry)
    entry.running = this.run(compose, entry).catch(() => undefined)
    return entry.running
  }

  private async run(compose: MailCompose, entry: Saving) {
    let { draft, opened } = compose
    let next: MailCompose | undefined = compose
    while (next && !this.desk.sent(entry.key)) {
      entry.next = undefined
      try {
        if (this.leaving.size && next.thread && this.desk.one()) await Promise.all(this.leaving)
        if (this.stopped(next.account)) {
          this.desk.composer(entry.key, { saved: undefined, touched: true })
          break
        }
        // Gmail keeps a draft's files when it's saved without any, so once he has removed them all it's saved as a new one.
        const editing = this.desk.composers()[entry.key]
        if (editing && uploading(editing)) {
          this.desk.composer(entry.key, { touched: true, saved: undefined })
          break
        }
        const removed = draft && (this.uploads(next.account, draft, opened)?.length ?? editing?.files?.length === 0)
        const old: string | undefined = removed && !next.files?.length && !next.draft_files ? draft : undefined
        const picked = this.desk.one() && editing?.picked && editing.picked === editing.base && plain(editing)
        const revision = old || picked ? undefined : opened
        const answer = await this.desk.save({ ...next, draft: old ? undefined : draft, opened: revision }, old ? undefined : editing?.base, old && next.thread ? opened : revision)
        const { key } = entry
        if (answer.changed) {
          const { version, text } = answer.changed, now = this.desk.composers()[key]
          this.saves.delete(key)
          const shown = text !== undefined && now && plain(now)
          const other = { version, ...(shown && { text }), ...(answer.draft && { draft: answer.draft }), ...(!shown && now?.draft && { review: null }) }
          this.desk.composer(key, { other, saved: undefined, touched: true, shut: undefined })
          return
        }
        if (old && next.thread && this.desk.one() && (!answer.draft || answer.draft === old || !answer.revision || answer.revision === opened)) throw new Error(CHECK_REPLACEMENT)
        draft = answer.draft || (old ? undefined : draft)
        if (old && draft && old !== draft) this.desk.discard(next.account, old, opened)
        entry.saved = answer
        opened = answer.revision
        if (next.account !== entry.account) {
          if (draft) this.desk.discard(next.account, draft, opened)
          draft = opened = undefined
        } else {
          if (draft && opened) this.files.set(draft, { key: next.key, account: next.account, thread: next.thread, revision: opened, files: next.files ?? [] })
          else if (draft) this.files.delete(draft)
          this.failed.delete(key)
          this.desk.composer(key, { draft, opened, saved: entry.next ? "saving" : "saved", ...(!entry.next && this.desk.composers()[key]?.saveShown?.ids === next.shown && { saveShown: undefined }), ...((answer.version !== undefined || (old && draft && opened && old !== draft)) && { base: answer.version }) })
        }
      } catch (error) {
        if ((error as Error).message === CHECK_REPLY && next.thread) {
          this.saves.delete(entry.key)
          const now = this.desk.composers()[entry.key]
          const refused = JSON.stringify(next.shown)
          if (now && (!now.saveShown?.ids.length || JSON.stringify(now.saveShown.ids) === refused)) {
            this.desk.composer(entry.key, { saved: "failed", touched: true, shut: undefined, trouble: CHECK_REPLY, reviewRequired: true, ...(JSON.stringify(now.typedShown?.ids) === refused && { typedShown: undefined }) })
            this.desk.reread(next.account, next.thread)
          } else if (now) this.desk.composer(entry.key, { touched: true, saved: undefined })
          return
        }
        if ((error as Error).message === CHECK_REPLACEMENT) {
          this.saves.delete(entry.key)
          this.desk.composer(entry.key, { other: { review: null }, saved: undefined, touched: true, shut: undefined })
          return
        }
        if (draft && next.account !== entry.account) this.desk.discard(next.account, draft, opened)
        if (entry.key !== next.key && this.desk.composers()[entry.key] && Object.values(OVER_ERROR).includes((error as Error).message)) {
          draft = opened = undefined
          next = entry.next
          continue
        }
        this.saves.delete(entry.key)
        this.missed(entry.key, next.text, error as Error & { kind?: string })
        throw error
      }
      next = entry.next
    }
    const { key } = entry
    this.saves.delete(key)
    const now = this.desk.composers()[key]
    if (now?.shut && !now.touched && !now.other) this.desk.closed(now)
    else this.follow()
    return draft
  }

  private missed(key: string, text: string, { kind, message }: Error & { kind?: string }) {
    const composer = this.desk.composers()[key]
    // He sent it, or another in its place, somewhere this window hadn't heard of.
    if (Object.values(OVER_ERROR).includes(message)) return composer && this.end(composer, composer.pressed === "changed" || composer.touched === true || composer.text !== text)
    const was = this.failed.get(key)
    const { times, refused } = was?.text === text ? was : { times: 0, refused: 0 }
    this.failed.set(key, { times: times + 1, text, refused: refused + Number(kind === "answer") })
    this.desk.composer(key, { saved: "failed", touched: true })
    const now = this.desk.composers()[key]
    if (now?.shut && !times) this.desk.lost(now)
  }

  discard(composer: Composer, remove: (draft: string, revision?: string) => Promise<void>) {
    const { account, thread, draft, opened, key } = composer
    const saving = this.saves.get(key)
    if (saving) saving.next = undefined
    const restore = (draft?: string, opened?: string) => {
      const next = draft && saving && this.saves.get(key) === saving ? key : newKey()
      const unchanged = draft && !saving && !composer.touched && composer.saved === "saved"
      this.desk.composer(next, { ...composer, key: next, draft, opened, ...(!unchanged && { saved: undefined, touched: true }), pressed: undefined })
      return true
    }
    if (theirs(composer)) {
      if (thread) this.desk.reread(account, thread)
      return () => restore(draft, opened)
    }
    const discard = async () => {
      const id = saving ? await saving.running : draft
      if (id) await remove(id, saving ? saving.saved?.revision : opened)
    }
    if (!draft || !composer.kept) {
      void discard()
      return () => restore()
    }
    const timer = setTimeout(() => {
      this.discarding.delete(timer)
      void discard()
    }, 7_000)
    this.discarding.add(timer)
    return () => {
      if (!this.discarding.delete(timer)) return
      clearTimeout(timer)
      return restore(draft, saving?.saved?.draft === draft ? saving.saved.revision : opened)
    }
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
    if (composer.other?.review !== undefined) return
    if (composer.other?.version === version && !composer.draft && !composer.other.text && saved.alternative && forItem(composer, item)) {
      return this.desk.composer(composer.key, { other: { version, text: saved.alternative } })
    }
    if (composer.base === undefined || composer.base >= version || composer.pressed || composer.other?.version === version || this.saves.has(composer.key)) return
    if (key === composer.key || draft?.trim() === composer.text.trim()) return this.desk.composer(composer.key, { base: version })
    const fits = draft && forItem(composer, item)
    // What he typed on the card waits for his pick. Saving the one he keeps asks about this one then.
    const card = composer.other && composer.other.version === undefined ? composer.other.text : undefined
    if (card !== undefined && composer.touched) return
    if (composer.touched) {
      const text = forItem(composer, item) ? draft || (!composer.draft ? saved.alternative : undefined) : undefined
      return this.desk.composer(composer.key, { other: { version, ...(text && { text }), ...(!text && composer.draft && { review: null }) } })
    }
    if (fits) return this.desk.composer(composer.key, { text: draft, base: version })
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

  private itemOf(thread: MailThread) {
    return this.items.filter((item) => item.app === "gmail" && item.connection_key === thread.account && item.conversation === thread.id && item.draft)
  }

  /** What Remy has ready on Home for a conversation he hasn't answered. */
  suggested(account: string, id: string) {
    return this.items.find((item) => item.app === "gmail" && item.connection_key === account && item.conversation === id && item.draft && !item.saved_reply)?.draft
  }

  /** The reply he has begun there, when Home knows of a later one than this read of the conversation has. */
  begun(thread: MailThread): Partial<Composer> | undefined {
    const item = this.itemOf(thread).find(({ saved_reply: saved }) => saved && saved.version > (thread.saved ?? 0))
    const draft = savedDraft(thread)
    return item && { to: [item.from?.handle ?? ""], cc: [], kind: "reply", text: item.draft, base: item.saved_reply!.version, saved: "saved", ...(draft && { draft }) }
  }

  /** He writes a reply on Home: it is the one Mail has too. Answers with nothing when Home can't show that one. */
  fromHome(item: FeedItem, text: string, base = 0): string | undefined {
    const { connection_key: account, conversation: thread, from } = item
    const held = this.find(account, thread)
    if ((item.saved_reply && !item.draft && !item.saved_reply.alternative) || !account || !thread || !from?.handle || (held && !forItem(held, item))) return
    const key = held?.key ?? newKey()
    const read = this.desk.held(account, thread)
    const draft = base > 0 && read?.saved === base ? savedDraft(read) : undefined
    this.desk.composer(key, held ? { text, touched: true, shut: undefined } : {
      key, kind: "reply", account, to: [from.handle], cc: [], bcc: [], subject: replySubject(read?.subject ?? item.title), text, thread, base, draft, touched: true, ...(item.seen && { shown: item.seen }),
    })
    if (!held) this.newer(item)
    return key
  }

  canKeep(composer: Composer) {
    const fresh = composer.other?.review
    if (fresh === undefined) return composer.other?.text !== undefined
    if (!fresh?.opened || (fresh.subject !== undefined && fresh.subject !== composer.subject)) return false
    if (!(["to", "cc", "bcc"] as const).every((key) => JSON.stringify(composer[key]) === JSON.stringify(fresh[key]))) return false
    if (composer.thread && composer.files) return composer.other?.upload === composer.key &&
      (composer.kind === "new" ? !fresh.kept : fresh.base === composer.base) && composer.files.every((file) => !!file.key)
    return JSON.stringify(composer.kept) === JSON.stringify(fresh.kept)
  }

  /** He picked between this and the one saved somewhere else. That holds everywhere. */
  settle(key: string, keep: boolean) {
    const composer = this.desk.composers()[key]
    if (!composer?.other || (keep && !this.canKeep(composer))) return
    const review = composer.other.review
    if (review !== undefined) {
      if (!review?.opened) return
      return this.desk.composer(key, {
        ...(keep ? { opened: review.opened, ...(!review.kept && !composer.files?.length && { files: undefined }) } : { ...review, typing: undefined }),
        base: review.base, other: undefined, touched: keep, saved: keep ? undefined : "saved",
      })
    }
    const { version, text, draft } = composer.other
    const base = version ?? composer.base
    if (keep) return this.desk.composer(key, { cleared: !written(composer), other: undefined, base, picked: version, touched: true })
    if (text !== undefined) return this.desk.composer(key, { other: undefined, base, text, touched: version === undefined, saved: version === undefined ? undefined : "saved", ...(draft && { draft }) })
    this.desk.composer(key, null)
    if (composer.thread) this.desk.reread(composer.account, composer.thread)
  }

  /** Home is about to send this one: nothing of it is saved from here on. Answers with it, unless he has to pick first. */
  async press(key: string, item: FeedItem) {
    const saving = this.saves.get(key)
    if (saving) {
      saving.next = undefined
      await saving.running
    }
    const composer = this.desk.composers()[key]
    if (!composer || composer.other || this.forCard(item) !== composer || typing(composer)) return
    this.desk.composer(key, { pressed: "same", touched: false })
    return composer
  }

  /** It didn't go from Home, so he can go on with it. */
  release(key: string) {
    if (!this.desk.composers()[key]?.pressed) return
    this.desk.composer(key, { pressed: undefined })
    this.desk.composer(key, { touched: true })
  }

  /** Home sent this one. */
  went(key: string) {
    const composer = this.desk.composers()[key]
    if (composer) this.end(composer, composer.pressed === "changed")
  }

  /** These were sent, or another reply was in their place. What he has written since stays, as a new message. */
  over(which: (composer: Composer) => boolean) {
    for (const composer of Object.values(this.desk.composers())) {
      const { key, touched, pressed } = composer
      if (which(composer)) this.end(composer, pressed === "changed" || (touched === true && pressed !== "same") || this.saves.has(key))
    }
  }

  /** It's over. What he has written since, and what he typed on the card and hasn't picked against it, is a new message: this one's key is used up. */
  private end(composer: Composer, newer: boolean) {
    const { key, base, other } = composer
    const card = other?.version === undefined ? other : undefined
    newer ||= typing(composer)
    this.desk.composer(key, null)
    if (!newer && card?.text === undefined) return
    const left: Composer = {
      ...composer, key: newKey(), draft: undefined, opened: undefined, saved: undefined, touched: true, pressed: undefined, ...(base !== undefined && { base: 0 }),
      ...(newer ? { other: composer.kept ? { review: null, missing: true } : card } : { other: undefined, text: card!.text!, cc: [], bcc: [], files: undefined, kept: undefined }),
    }
    // A save under way is of the new one, so its draft is too.
    const saving = this.saves.get(key)
    if (saving) {
      this.saves.delete(key)
      this.saves.set(left.key, Object.assign(saving, { key: left.key, next: left.kept || typing(left) ? undefined : saving.next && composeOf(left) }))
    }
    this.desk.composer(left.key, left)
  }
}

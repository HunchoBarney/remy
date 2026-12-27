import { toast } from "sonner"
import { DRAFT_CHANGED, MAIL_CAPABILITY, ONE_DRAFT, openMail, SEND_HOLD_MS, showMail } from "@/lib/mail"
import { MailDrafts } from "./mail-drafts"
import { type Composer, type ComposerFile, missingFile, shownRevision, sourceRecipients, UnsentMail } from "./mail-unsent"
import { Words } from "./words"
import { composeOf, composerOf, FILES_MAX, filesOf, forwardSubject, lastDraft, lastWritten, newKey, replyPeople, replySubject, savedDraft, theirs, uploading, withTyped, written } from "@/lib/mail-compose"
import type { ComposeRequest, MailCompose, MailFileOut, MailMessage, MailOut, MailRequest, MailThread } from "@/lib/mail"
import { mailKey } from "@/lib/mail-rows"
import { subscribeMailFallback } from "@/lib/mail-fallback"
import { base64 } from "@/lib/base64"
import type { RemyState } from "./client"
import type { FeedItem, Inbound } from "./types"
import { DRAFTS, INBOX, initial, MailError, MailReader, type MailState, type Place, type Said, UPLOAD } from "./mail-reader"

export { MailError, type Aside, type MailList, type MailState, type Opened, type OpenThread, type Sorted } from "./mail-reader"
export type { Composer, ComposerFile }

/**
 * All of Mail while Home is open, in memory only: nothing here is written to the saved Home or to storage but the messages
 * he hasn't sent, which are kept with his other unsent words, and it all goes when he signs out. A change shows at once as an overlay on what Gmail last said, so a refused one simply comes off.
 */
export class MailDesk extends MailReader {
  private listeners = new Set<() => void>()
  private started = false
  private held = false
  private heard = false
  private sends = new Set<string>()
  private stopFallback?: () => void
  private unsent: UnsentMail
  private one = false
  /** What he's writing, on its way to Gmail. */
  readonly writing = new MailDrafts({
    composers: () => this.state.composers,
    composer: (key, change) => this.composer(key, change),
    online: (account) => this.state.on && this.state.online && this.writable(account),
    one: () => this.one,
    checking: (key) => this.unsent.checking(key),
    sent: (key) => this.sends.has(key),
    save: (compose, base) => this.ask({ type: "mail.draft.save", compose, ...(this.one && base !== undefined && { base }) }, "mail.draft"),
    active: (account) => this.activeMailbox(account),
    discard: (account, draft, opened) => void this.discardDraft(account, draft, opened),
    held: (account, id) => this.threads.get(mailKey({ account, id }))?.thread,
    reread: (account, id) => void this.thread(account, id, true),
    closed: (composer) => {
      const { key, account, thread } = composer
      if (thread) void this.thread(account, thread, true)
      this.readDrafts(true)
      if (this.draftNotes.delete("mail-draft-" + key)) toast.dismiss("mail-draft-" + key)
      this.writing.closeSaved(composer)
    },
    lost: ({ key, account, thread, card }) => {
      this.draftNotes.add("mail-draft-" + key)
      toast.error("Draft not saved", { id: "mail-draft-" + key, action: { label: "Open", onClick: () => { this.composer(key, { shut: undefined }); thread && !card ? openMail({ account, thread }) : showMail() } } })
    },
  })

  constructor(send: (message: MailRequest | MailFileOut) => void, words?: () => Words) {
    super(send)
    const own = new Words()
    this.unsent = new UnsentMail(words ?? (() => own), {
      composers: () => this.state.composers,
      waiting: () => new Map([...this.local.keys(), ...this.takingBack].map((key) => [key, this.sentFrom.get(key)])),
      session: () => this.session,
      saving: (key) => this.writing.saving(key) !== undefined,
      taken: (composer) => Boolean(composer.thread && !composer.card && this.replyIn({ account: composer.account, id: composer.thread }))
        || Object.values(this.state.composers).some((one) => one.draft === composer.draft) || this.state.outbox.some((out) => out.compose?.draft === composer.draft),
      show: (composers) => this.set({ composers }),
      thread: (account, id, fresh) => this.thread(account, id, fresh),
      resume: async (account, thread, resume) => {
        if (!this.readable(account)) throw new Error("Mailbox unavailable")
        return this.ask({ type: "mail.thread", account, thread, resume }, "mail.thread")
      },
      body: (account, id) => this.body(account, id),
      places: (composer) => this.draftPlaces(composer),
    })
    this.state = { ...initial, composers: this.unsent.open() }
    this.stopFallback = subscribeMailFallback(() => { if (this.state.on) this.show() })
  }

  dispose() {
    this.stopFallback?.()
    this.stopFallback = undefined
    this.writing.dispose()
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  snapshot = () => this.state

  protected set(change: Partial<MailState>) {
    if (change.outbox) {
      const next = new Set(change.outbox.map((out) => out.key))
      for (const out of this.state.outbox) if (!next.has(out.key)) this.dismissSendNotice(out.key)
    }
    this.state = { ...this.state, ...change, revision: this.state.revision + 1 }
    this.unsent.keep()
    this.writing.follow()
    this.listeners.forEach((listener) => listener())
  }

  /** Signed in with Mail open: what he left unsent joins what he has typed since. */
  again() {
    const mine = this.state.composers
    this.set({ composers: { ...this.unsent.open(mine), ...mine } })
    if (!this.started || !this.state.online) return
    void this.loadOutbox()
    void this.unsent.rejoin()
  }

  /** Where in Drafts a new message may be. */
  private async draftPlaces({ account, subject }: Composer) {
    if (!this.readable(account)) throw new MailError("Mailbox unavailable", "gone")
    const at = this.interrupted.get(account)
    const { page } = await this.ask({ type: "mail.list", accounts: [account], view: DRAFTS }, "mail.page")
    if (page?.account !== account || page.error || at !== this.interrupted.get(account)) throw new MailError(page?.error ?? "Couldn't read drafts", "answer")
    return page.rows.filter((row) => row.draft && row.subject.trim() === subject.trim()).slice(0, 5).map((row) => row.id)
  }

  /** Follows Home's own state: whether the brain offers Mail and can be reached, and which mailboxes are still connected. */
  sync(home: Pick<RemyState, "connection" | "features" | "apps" | "loaded" | "settings"> & { stale?: RemyState["stale"]; mail?: RemyState["mail"]; reading?: string[]; feed?: FeedItem[]; foundMail?: FeedItem[] }) {
    if (this.held && (home.settings?.account_key || home.settings?.account?.home)) this.held = false
    const on = !this.held && home.features.includes(MAIL_CAPABILITY)
    const online = home.connection === "online"
    this.one = home.features.includes(ONE_DRAFT)
    this.freshInventory = !!home.loaded.apps && home.stale?.apps === undefined
    if (this.freshInventory) this.follow(home.apps, this.unsent)
    if (online !== this.state.online || on !== this.state.on) {
      const dropped = this.state.online && !online
      this.set({ on, online })
      if (dropped) this.fail((entry) => entry.again, new MailError("Offline", "offline"))
      if (on && online) this.begin()
    }
    this.syncHome(home, on)
    this.writing.home([home.feed ?? [], home.mail ?? [], home.foundMail ?? []].flat())
  }

  protected retire(account: string, unsent: UnsentMail) {
    this.writing.retire(account)
    for (const [key, from] of this.sentFrom) if (from.account === account) {
      this.sentFrom.delete(key)
      this.handingOff.delete(key)
    }
    for (const [key, compose] of this.unheard) if (compose.account === account) {
      this.unheard.delete(key)
      this.takingBack.delete(key)
    }
    super.retire(account, unsent)
  }

  /** A removal the brain pushed: the mailbox it names goes, or, when Home can't tell which it was, all mail until Gmail is asked again. */
  removed(slug: string, key?: string) {
    if (slug !== "gmail") return
    if (key) return this.retire(key, this.unsent)
    const { on, online } = this.state
    this.wipe()
    this.set({ on, online })
    if (on && online) this.begin()
  }

  private wipe() {
    this.clearReader()
    for (const map of [this.takingBack, this.unheard, this.unsent.told, this.sentFrom, this.handingOff]) map.clear()
    this.writing.clear()
    this.sends.clear()
    this.started = this.heard = false
    this.untoast()
    for (const id of this.sendNotices.values()) toast.dismiss(id)
    this.sendNotices.clear()
    for (const id of this.draftNotes) toast.dismiss(id)
    this.draftNotes.clear()
    for (const timer of this.discarding.values()) clearTimeout(timer)
    this.discarding.clear()
    this.state = { ...initial, composers: this.unsent.open(), revision: this.state.revision }
  }

  /** Signed out or another home: everything goes, and answers still on their way are ignored. */
  clear() {
    this.held = true
    this.clearHome()
    this.wipe()
    this.set({})
  }

  private begin() {
    if (this.started) {
      for (const out of this.local.values()) if (out.state === "sending") void this.settleSend(out.key)
      void this.loadOutbox()
      void this.unsent.rejoin()
      this.writing.again()
      if (!this.state.accounts) void this.accounts().catch(() => {})
      this.refresh()
      return
    }
    this.started = true
    const session = this.session
    const warm = () => {
      if (session !== this.session || !this.state.on) return
      void this.accounts().catch(() => {})
      void this.loadOutbox()
      void this.unsent.rejoin()
      this.ensure(INBOX)
      this.show()
    }
    if (globalThis.requestIdleCallback) globalThis.requestIdleCallback(warm, { timeout: 2_000 })
    else setTimeout(warm, 400)
  }

  /** Takes every mail answer, and the errors to Mail's own requests, so a late one never reaches the rest of Home. */
  receive(message: Inbound): boolean {
    if (message.type === "error" || message.type === "ok") {
      if (!message.id?.startsWith("mail-")) return false
      const entry = this.pending.get(message.id)
      if (message.type === "error") entry?.fail(new MailError(message.error || "That didn't work", "answer"))
      else entry?.done()
      return true
    }
    if (!message.type.startsWith("mail.")) return false
    const answer = message as Said
    if (answer.type === "mail.attach.sent") {
      this.pending.get(answer.id)?.wait(UPLOAD)
      this.mark((file) => file.request === answer.id, { sent: answer.sent })
      return true
    }
    if (answer.type === "mail.outbox" && !answer.id) {
      if (this.heard) this.takeOutbox(answer.items)
      return true
    }
    if (answer.type === "mail.replied") {
      this.replied(answer)
      return true
    }
    if (answer.id) this.pending.get(answer.id)?.take(answer)
    return true
  }

  /** The reply he had here was sent, turned down or thrown away somewhere else. The conversation is read again, and that reply closes unless he has changed it since. */
  private replied({ account, thread, draft, key }: Extract<Said, { type: "mail.replied" }>) {
    if (!this.allows(account)) return
    if (draft || key) {
      this.unsent.replied(account, draft, key)
      this.writing.replied(account, thread, draft, key)
    }
    if (draft) this.dropDraft(account, thread, draft)
    const held = this.threads.get(mailKey({ account, id: thread }))
    if (held?.asked) void held.asked.then(() => this.thread(account, thread, true))
    else if (held) void this.thread(account, thread, true)
  }

  // Sending

  private takeOutbox(items: MailOut[], spent: string[] = []) {
    const mine = items.filter((item) => this.allows(item.account))
    for (const item of mine) {
      this.local.delete(item.key)
      const was = this.state.outbox.find((out) => out.key === item.key)
      if (item.state === "held" || item.state === "sending") this.pressed.set(item.key, Math.min(this.pressed.get(item.key) ?? item.at, item.at))
      if (was) this.tell(was, item)
      if ((item.state === "sent" || item.state === "failed") && was?.state !== item.state && item.thread && this.threads.has(mailKey({ account: item.account, id: item.thread }))) void this.thread(item.account, item.thread, true)
    }
    if (spent.length || mine.length) {
      const used = new Set([...spent, ...mine.map((item) => item.key)])
      for (const saved of this.writing.files.values()) if (saved.reply && used.has(saved.reply.key)) saved.reply = undefined
    }
    for (const key of spent) {
      this.local.delete(key)
      this.sentFrom.delete(key)
    }
    this.set({ composers: this.unsent.arrived(mine, spent), outbox: [...this.local.values(), ...mine].sort((a, b) => b.at - a.at) })
    this.show()
  }

  private sendNotices = new Map<string, string>()
  private sentFrom = new Map<string, Composer>()
  private handingOff = new Map<string, { running: Promise<{ draft?: string; opened?: string } | undefined>; undo: boolean }>()
  /** Messages he pressed Undo on that nobody has said came back. */
  private takingBack = new Set<string>()
  /** Those of them where the brain never answered: its list says next time whether they came back. */
  private unheard = new Map<string, MailCompose>()

  private dismissSendNotice(key: string) {
    const id = this.sendNotices.get(key)
    if (id) toast.dismiss(id)
    this.sendNotices.delete(key)
  }

  private nextSendNotice(key: string) {
    this.dismissSendNotice(key)
    const id = "mail-send-" + newKey()
    this.sendNotices.set(key, id)
    return id
  }

  /** Says how a message he sent is getting on, wherever he is in Home by then. */
  private tell(was: MailOut | undefined, out: MailOut) {
    if (was?.state === out.state) return
    if (out.state === "sending" || (out.state === "held" && out.due === out.at)) return this.dismissSendNotice(out.key)
    const id = this.nextSendNotice(out.key)
    const to = out.to.length > 1 ? `${out.to[0]} +${out.to.length - 1}` : out.to[0]
    if (out.state === "held") {
      const undo = () => {
        if (this.sendNotices.get(out.key) !== id || this.takingBack.has(out.key)) return
        const held = this.state.outbox.find((item) => item.key === out.key)
        if (held?.state === "held" && (out.due === undefined || Date.now() < out.due)) void this.takeBack(out.key)
      }
      toast("Sending", { id, description: to, duration: (out.due ?? Date.now()) - Date.now(), action: { label: "Undo", onClick: undo } })
    } else if (out.state === "sent") toast("Sent", { id, description: to, duration: 2_500, action: undefined })
    else toast.error(out.state === "failed" ? "Not sent" : "Gmail didn’t say it was sent", { id, description: out.error ?? out.subject, duration: 12_000, action: { label: "Open", onClick: () => { if (this.sendNotices.get(out.key) === id) this.reopen(out.key) } } })
    if (out.state === "sent") this.sentFrom.delete(out.key)
  }

  private hold(out: MailOut) {
    if (out.state === "held") this.pressed.set(out.key, out.at)
    this.tell(this.state.outbox.find((one) => one.key === out.key), out)
    this.local.set(out.key, out)
    this.set({ outbox: [out, ...this.state.outbox.filter((one) => one.key !== out.key)] })
    this.show()
  }

  /** Answers with the messages the brain has or is done with, or nothing when it can't be asked. */
  async loadOutbox() {
    const unheard = [...this.unheard]
    try {
      const keys = [...Object.values(this.state.composers).filter((composer) => composer.pressed).map((composer) => composer.key), ...this.local.keys(), ...this.takingBack]
      const writing = this.one ? Object.values(this.state.composers).flatMap(({ key, draft }) => draft ? [key, draft] : [key]) : []
      const { items, spent, over = [] } = await this.ask({ type: "mail.outbox", ...(keys.length && { keys }), ...(writing.length && { writing }) }, "mail.outbox")
      this.heard = true
      if (over.length) this.writing.over(({ key, draft }) => over.includes(key) || Boolean(draft && over.includes(draft)))
      const arrived = new Set([...items.map((item) => item.key), ...spent ?? []])
      const back = unheard.filter(([key]) => this.unheard.delete(key) && this.takingBack.delete(key) && !arrived.has(key))
      for (const [key] of back) this.local.delete(key)
      this.takeOutbox(items, spent)
      for (const [, compose] of back) if (this.allows(compose.account)) this.restore(compose, newKey())
      return arrived
    } catch { return undefined }
  }

  /**
   * Hands a message over once, however often it's pressed, and never again on its own. If nobody says it arrived, the
   * brain's own list decides: there, it's going; not there, it never left. One the brain says is
   * spent already went; a brain that can't say has only dealt with it when he had pressed Send `before` the window closed.
   */
  async sendMail(compose: MailCompose, hold = SEND_HOLD_MS, before = false): Promise<void> {
    if (!this.writable(compose.account) || this.sends.has(compose.key)) return
    this.sends.add(compose.key)
    const original = this.sentFrom.get(compose.key)
    if (original && original.account === compose.account && original.thread === compose.thread && compose.shown) this.sentFrom.set(compose.key, { ...original, shown: compose.shown.slice() })
    const lost = this.state.outbox.find((one) => one.key === compose.key)?.state === "unsure" ? "unsure" : "failed"
    const at = Date.now()
    const out: MailOut = { key: compose.key, account: compose.account, state: "held", to: [...compose.to, ...compose.cc ?? [], ...compose.bcc ?? []], subject: compose.subject, thread: compose.thread, at, due: at + hold, compose }
    this.hold(out)
    const saving = this.writing.saving(compose.key)
    if (saving) saving.next = undefined
    const unbound = !saving?.pending && original && compose.base && compose.thread && !compose.forward && !compose.draft && compose.shown?.length
      && original.account === compose.account && original.thread === compose.thread && original.base === compose.base && !original.draft
      && !original.opened && !original.reviewed && !original.kept
    if (saving?.pending || unbound) {
      const { key, account, thread, shown, base } = compose
      const active = this.activeMailbox(account)
      const pending = saving?.pending
      const running = pending && saving ? saving.running.then((draft) => ({ draft, opened: saving.opened, source: undefined })) : this.chosenDraft(account, thread, base)
      const wait = { running, undo: false }
      this.handingOff.set(key, wait)
      const { draft, opened, source } = await wait.running ?? {}
      if (this.handingOff.get(key) !== wait) return
      this.handingOff.delete(key)
      if (this.local.get(key) !== out) return
      if (unbound && active() && draft && original) {
        this.sentFrom.set(key, { ...original, shown, draft, opened, sourceRecipients: source, discardOnly: undefined })
        compose = { ...compose, draft, opened, ...(source && { opened_cc: source.cc, opened_people: source.people }) }
        out.compose = compose
      } else if (saving && pending && active() && original && draft && saving.opened && shown && thread && saving.key === key && saving.account === account
        && pending === saving.pending && pending.account === account && (!pending.opened || !compose.opened || pending.opened === compose.opened)
        && pending.draft === compose.draft && pending.thread === thread && pending.base === compose.base
        && original.account === account && original.thread === thread && original.draft === compose.draft && original.base === compose.base) {
        const saved = { ...original, shown, draft, base: saving.version, reviewed: undefined, opened: saving.opened,
          discardRevision: saving.opened, discardOnly: undefined, sourceRecipients: saving.sourceRecipients, sourceFiles: saving.sourceFiles }
        this.sentFrom.set(key, saved)
        compose = { ...composeOf(saved), shown }
        out.compose = compose
      } else {
        if (wait.undo) return
        return this.hold({ ...out, state: lost, due: undefined, error: DRAFT_CHANGED })
      }
      if (wait.undo) return
      hold -= Date.now() - at
      if (hold <= 0) return this.hold({ ...out, state: lost, due: undefined, error: "It wasn't sent" })
    }
    const session = this.session
    try {
      const { items, spent } = await this.ask({ type: "mail.send", compose, hold }, "mail.outbox")
      this.heard = true
      this.takeOutbox(items)
      if (!this.local.has(compose.key)) return
      if (before && spent && !spent.includes(compose.key)) {
        // He took it back before the window closed, which used up its key.
        const key = newKey(), from = this.sentFrom.get(compose.key)
        if (from) this.sentFrom.set(key, { ...from, key })
        this.sentFrom.delete(compose.key)
        this.local.delete(compose.key)
        this.takeOutbox(items)
        return await this.sendMail({ ...compose, key }, hold)
      }
      if (!(spent?.includes(compose.key) ?? before)) return this.hold({ ...out, state: lost, due: undefined, error: "It wasn't sent" })
      this.takeOutbox(items, [compose.key])
      toast("Already sent", { id: this.nextSendNotice(compose.key), description: compose.to[0], duration: 2_500, action: undefined })
    } catch (error) {
      if (session !== this.session || (error as MailError).kind === "gone" || !this.local.has(compose.key)) return
      if ((error as MailError).kind === "answer") return this.hold({ ...out, state: lost, due: undefined, error: (error as MailError).message })
      if (!this.state.online && (error as MailError).kind === "offline") return this.hold({ ...out, state: lost, due: undefined, error: "Offline" })
      this.hold({ ...out, state: "sending", due: undefined })
      await this.settleSend(compose.key)
    }
  }

  private async chosenDraft(account: string, thread?: string, base?: number) {
    if (!thread || !base) return
    const answer = await this.ask({ type: "mail.thread", account, thread }, "mail.thread").catch(() => undefined)
    const read = answer?.thread
    if (!read || read.account !== account || read.id !== thread || read.saved !== base || !read.saved_draft) return
    const matches = read.messages.filter((one) => one.draft === read.saved_draft && one.labels.includes("DRAFT") && !one.labels.includes("TRASH"))
    if (matches.length !== 1) return
    const one = matches[0], opened = read.saved_opened
    if (opened && (shownRevision(one) !== opened || one.html || one.to.length !== 1 || one.cc.length || one.bcc?.length || one.files.length)) return
    return { draft: read.saved_draft, opened, source: opened ? sourceRecipients(one) : undefined }
  }

  private async settleSend(key: string) {
    const out = this.local.get(key)
    if (!out || !await this.loadOutbox() || !this.local.has(key)) return
    this.hold({ ...out, state: "failed", due: undefined, error: "It wasn't sent" })
  }

  private wordsOf(out: MailOut, undo = false) {
    if (out.more && !undo) return
    const from = this.sentFrom.get(out.key)
    return out.compose ?? (from && from.account === out.account && (!out.thread || from.thread === out.thread) ? { ...composeOf(from), shown: from.shown } : undefined)
  }

  /** His words, when the brain left them out of a long list. */
  private async askWords(out: MailOut, cache = true) {
    if (!out.more) return
    const active = this.activeMailbox(out.account)
    const { item } = await this.ask({ type: "mail.outbox.item", key: out.key }, "mail.outbox.item")
    if (!active() || !this.state.outbox.includes(out) || item.key !== out.key || item.account !== out.account || item.at !== out.at || item.state !== out.state || item.thread !== out.thread) return
    if (item.compose?.key !== out.key || item.compose.account !== out.account || (out.thread && item.compose.thread !== out.thread)) return
    if (!cache) return item.compose
    this.set({ outbox: this.state.outbox.map((one) => one.key === out.key ? { ...one, more: undefined, compose: item.compose } : one) })
    return item.compose
  }

  /** Takes back a message still being held. Answers with his words, or nothing when it had already gone. */
  async unsend(key: string): Promise<MailCompose | undefined> {
    const out = this.state.outbox.find((one) => one.key === key)
    if (!out) return
    const wait = this.handingOff.get(key)
    if (wait) {
      if (wait.undo) return
      wait.undo = true
      await wait.running
      if (this.local.get(key) !== out) return
      this.local.delete(key)
      this.dismissSendNotice(key)
      this.set({ outbox: this.state.outbox.filter((one) => one.key !== key) })
      return out.compose
    }
    let compose = this.wordsOf(out, true)
    try {
      compose ??= await this.askWords(out, false)
      if (out.more && !compose) return
      const { items = [] } = await this.ask({ type: "mail.unsend", key }, "mail.outbox")
      this.local.delete(key)
      this.takeOutbox(items)
      if (items.some((item) => item.key === key && item.state !== "failed")) throw new MailError("Already sent", "answer")
      return compose
    } catch (error) {
      const { kind, message } = error as MailError
      if (compose && (kind === "timeout" || kind === "offline")) {
        this.unheard.set(key, compose)
        const arrived = await this.loadOutbox()
        if (arrived && !arrived.has(key)) return
        return void toast.error("Couldn’t take it back", { description: message })
      }
      if (kind !== "gone") toast.error(message === "Already sent" ? message : "Couldn’t take it back", { description: message === "Already sent" ? undefined : message })
      void this.loadOutbox()
    }
  }

  private restore(compose: MailCompose, key: string, review = false) {
    const from = this.sentFrom.get(compose.key)
    this.sentFrom.delete(compose.key)
    const composer: Composer = from ? { ...from, key, shown: compose.shown ?? from.shown, draft: compose.draft ?? from.draft, saved: undefined, touched: true, shut: undefined, pressed: undefined } : composerOf(compose, key)
    if (compose.thread && !compose.forward && (compose.draft || compose.base)) {
      const sameSave = !review && !compose.opened && compose.base !== undefined && from?.base === compose.base && from.draft === compose.draft && from.account === compose.account && from.thread === compose.thread
      if (!sameSave && (review || !from || from.draft !== compose.draft || (from.base ?? 0) <= (compose.base ?? 0))) {
        composer.reviewed = undefined
        composer.discardOnly = undefined
        composer.opened = compose.opened
        if (composer.sourceFiles?.id !== compose.opened) composer.sourceFiles = compose.opened && compose.opened_files ? { id: compose.opened, count: compose.opened_files, ...(compose.opened_uploads && { original: compose.opened_uploads }) } : undefined
        if (composer.sourceRecipients?.id !== compose.opened) composer.sourceRecipients = compose.opened && (compose.opened_cc !== undefined || compose.opened_people !== undefined) ? { id: compose.opened, cc: compose.opened_cc, people: compose.opened_people } : undefined
        composer.base = compose.base
      }
      if (review) composer.other = { version: 0, fresh: true }
    }
    if (composer.thread && !composer.card) for (const other of Object.values(this.state.composers)) if (!other.card && other.thread === composer.thread && other.account === composer.account) this.close(other.key)
    this.composer(key, composer)
    if (composer.thread && !composer.card) openMail({ account: composer.account, thread: composer.thread })
    else showMail()
  }

  /** Undo on a message still being held: it opens again as he wrote it. Sent once more, it's a new message to the brain. */
  async takeBack(key: string) {
    this.takingBack.add(key)
    this.unsent.keep()
    const compose = await this.unsend(key)
    if (!this.unheard.has(key)) this.takingBack.delete(key)
    if (compose) this.restore(compose, newKey())
    else this.unsent.keep()
  }

  private stuck(key: string) {
    return this.state.outbox.find((out) => out.key === key && (out.state === "failed" || out.state === "unsure"))
  }

  /** Sends a message that didn't go once more, as it is and with its own key: the brain looks in Sent first for one that may have gone, so there's nothing to undo. */
  async sendAgain(key: string) {
    const out = this.stuck(key)
    if (!out || !this.writable(out.account)) return
    const active = this.activeMailbox(out.account)
    const current = () => active() && this.stuck(key) === out
    const { open } = this.state
    const visible = open && !open.auto && open.account === out.account ? { id: open.id, seen: this.threadOf(open).thread?.seen?.slice() } : undefined
    let compose = this.wordsOf(out)
    if (!compose) {
      try {
        compose = await this.askWords(out, false)
      } catch (error) {
        if (current() && (error as MailError).kind !== "gone") toast.error("Couldn’t send it", { description: (error as MailError).message })
        return
      }
    }
    if (!compose || !current() || compose.key !== key || compose.account !== out.account || (out.thread && compose.thread !== out.thread)) return
    const { thread, account } = compose
    const here = thread && visible?.id === thread
    const shown = (here && !compose.updated_from ? visible?.seen : undefined) ?? compose.shown?.slice()
    if (thread && !compose.forward && out.more && !shown) return openMail({ account, thread })
    if (thread && shown && out.state === "failed" && !here) {
      const read = await this.thread(account, thread)
      if (!current()) return
      const his = read?.messages.filter((one) => one.labels.includes("SENT") || one.labels.includes("DRAFT")).map((one) => one.id)
      if ((read?.seen ?? read?.messages.map((one) => one.id))?.some((id) => !shown.includes(id) && !his?.includes(id))) return openMail({ account, thread })
    }
    this.sends.delete(key)
    void this.sendMail(shown ? { ...compose, shown } : compose, out.state === "unsure" ? 0 : undefined)
  }

  /** Opens a message that didn't go. The old one is dealt with then and its key is spent, so what he sends from here is a new one. */
  reopen(key: string) {
    const out = this.stuck(key)
    if (!out) return
    const compose = this.wordsOf(out)
    if (!compose) return void this.askWords(out).then((words) => { if (words) this.reopen(key) }, (error: MailError) => { if (error.kind !== "gone") toast.error("Couldn’t open it", { description: error.message }) })
    const next = newKey()
    this.clearOut(key)
    this.restore(compose, next, out.error === DRAFT_CHANGED)
    return next
  }

  /** Takes a message that failed, or that he has dealt with, off the list. */
  clearOut(key: string) {
    this.local.delete(key)
    this.set({ outbox: this.state.outbox.filter((out) => out.key !== key) })
    void this.ask({ type: "mail.outbox.clear", key }, "mail.outbox").then(({ items }) => { if (items) this.takeOutbox(items) }, () => {})
  }

  // Drafts

  composer(key: string, change: Partial<Composer> | Composer | null) {
    const { [key]: was, ...rest } = this.state.composers
    if (!change) return this.set({ composers: rest })
    // A save still going when he pressed Send: Undo brings the message back on top of it.
    const sent = this.sentFrom.get(key)
    if (!was && !("kind" in change)) {
      if (sent && change.base !== undefined && change.draft === sent.draft) this.sentFrom.set(key, { ...sent, base: change.base, opened: change.opened, reviewed: undefined, sourceRecipients: change.sourceRecipients, sourceFiles: change.sourceFiles, discardOnly: undefined, discardRevision: change.discardRevision })
      return
    }
    if (was && ("opened" in change || "base" in change || "draft" in change)) change = { reviewed: undefined, sourceRecipients: undefined, sourceFiles: undefined, discardOnly: undefined, ...change }
    if (was?.filesOnly && ("base" in change || "draft" in change || (change.touched && ("text" in change || "to" in change || "cc" in change || "bcc" in change || "subject" in change)))) change = { ...change, filesOnly: undefined }
    if (was?.fragment && change.touched && !change.fragment) change = { ...change, fragment: undefined }
    if (was && change.typing && !change.touched) {
      if (this.writing.typing({ ...was, typing: change.typing })) {
        const fragment = was.fragment ?? (!was.touched && was.pressed !== "changed" ? "clean" : undefined)
        change = { ...change, touched: true, fragment }
      } else if (was.fragment) {
        if (was.fragment === "sent" && !was.other) {
          const note = this.writing.remainingNote(was)
          return this.set({ composers: note ? { ...rest, [key]: note } : rest })
        }
        change = { ...change, touched: false, fragment: undefined, ...(was.pressed && { pressed: "same" }) }
      }
    }
    if (was?.reviewed === null && change.touched && !change.fragment && !("draft" in change)) change = { ...change, other: { version: 0 } }
    if (was && (was.kind === "reply" || was.kind === "all") && change.text !== undefined && change.text !== was.text) {
      change = { ...change, cleared: Boolean(change.touched && !change.text.trim() && (was.text.trim() || was.cleared)) }
    }
    if (!was && change.account && !this.allows(change.account)) return
    this.set({ composers: { ...this.state.composers, [key]: { ...was, ...change, ...(was?.pressed && change.touched && { pressed: "changed" }) } as Composer } })
  }

  saveDraft(compose: MailCompose) { return this.writing.save(compose) }

  /** Writes it from another mailbox. The draft in the old one goes, also one still being saved there. */
  from(key: string, account: string) {
    const composer = this.state.composers[key]
    if (!composer || composer.other?.version === 0 || composer.account === account || !this.writable(composer.account) || !this.writable(account)) return
    const saving = this.writing.saving(key)
    if (saving) Object.assign(saving, { account, next: undefined })
    else if (!composer.draft && composer.discardOnly && !theirs(composer)) void this.discardDraft(composer.account, composer.discardOnly.draft, composer.discardOnly.opened)
    else if (composer.draft && !theirs(composer)) {
      if (composer.kind !== "reply" && composer.kind !== "all") void this.discardDraft(composer.account, composer.draft)
      else if (composer.discardRevision) void this.discardDraft(composer.account, composer.draft, composer.discardRevision)
    }
    this.composer(key, { account, draft: undefined, base: undefined, saved: undefined, touched: true, ...(theirs(composer) && { other: undefined }) })
  }

  // Writing

  /** The reply under a conversation, when one is open. */
  replyIn(place?: Place) {
    return place && Object.values(this.state.composers).find((composer) => !composer.card && !composer.shut && composer.thread === place.id && composer.account === place.account)
  }

  private get mine() {
    return (this.state.accounts ?? []).flatMap((account) => account.address ? [account.address] : [])
  }

  /** Opens a new message on the card. */
  write(request: ComposeRequest = {}) {
    const from = request.account ?? this.state.mailbox
    const account = this.state.accounts?.find((one) => (from === undefined || one.key === from) && this.writable(one.key))
    if (!account) return
    const key = newKey()
    this.composer(key, { key, kind: "new", account: account.key, to: [request.to ?? []].flat(), cc: [], bcc: [], subject: request.subject ?? "", text: request.text ?? "", card: true })
    return key
  }

  /** Opens a reply under the conversation, or changes who the open one goes to. His words stay. */
  answer(thread: MailThread, kind: "reply" | "all", message = lastWritten(thread)) {
    if (!message) return
    if (kind === "all" && message.hidden) {
      void this.body(thread.account, message.id).then((whole) => { if (!whole.hidden) this.answer(thread, kind, whole) }, (error: MailError) => { if (error.kind !== "gone") toast.error("Couldn’t read who it went to", { description: error.message }) })
      return
    }
    const people = replyPeople(message, kind === "all", this.mine)
    const open = this.replyIn(thread) ?? this.writing.find(thread.account, thread.id)
    if (open?.shut && open.kind === kind) {
      this.composer(open.key, { shut: undefined })
      return open.key
    }
    const begun = open ? undefined : this.writing.begun(thread)
    const draft = open || begun ? undefined : lastDraft(thread)
    const out = draft && this.state.outbox.find((one) => one.compose?.draft === draft.draft)
    if (draft && !out) return this.pickUp(thread, draft, kind === "all" ? { kind, ...people } : {})
    if (out?.state === "failed") return this.reopen(out.key)
    const key = open?.key ?? newKey()
    this.composer(key, open ? { ...people, kind, shut: undefined, touched: written(open) } : { key, kind, account: thread.account, ...people, bcc: [], subject: replySubject(thread.subject), text: "", thread: thread.id, shown: thread.seen, base: 0, ...begun })
    return key
  }

  /** Goes on with the reply he has already begun. Answers with its key, or nothing while the rest of it is read. */
  private pickUp(thread: MailThread, draft: MailMessage, change: Partial<Composer>) {
    const open = (whole: MailMessage, text?: string) => {
      this.resume(thread, { ...whole, draft: draft.draft }, text)
      const key = this.replyIn(thread)?.key
      if (key && change.kind) this.composer(key, { ...change, touched: true })
      return key
    }
    if (!draft.more && (draft.text || !draft.html)) return open(draft)
    void Promise.all([this.body(thread.account, draft.id), import("@/lib/mail-html")])
      .then(([whole, { mailText }]) => open(whole, whole.text ?? (whole.html ? mailText(whole.html) : "")), (error: MailError) => { if (error.kind !== "gone") toast.error("Couldn’t open your draft", { description: error.message }) })
  }

  async useGmailDraft(key: string) {
    const local = this.state.composers[key]
    if (!local?.thread || !local.draft || !local.other || local.other.text !== undefined || !this.writable(local.account)) return
    const at = this.interrupted.get(local.account)
    const thread = await this.thread(local.account, local.thread, true)
    const draft = thread?.messages.find((one) => one.draft && one.draft === local.draft)
    const whole = draft?.more ? await this.body(local.account, draft.id).catch(() => undefined) : draft
    const text = whole?.text ?? (whole?.html ? await import("@/lib/mail-html").then(({ mailText }) => mailText(whole.html!)).catch(() => undefined) : undefined)
    if (this.state.composers[key] !== local || at !== this.interrupted.get(local.account) || !this.writable(local.account)) return
    if (!thread || !draft || text === undefined || !whole || whole.html || shownRevision(whole) !== draft.id || this.state.outbox.some((out) => out.compose?.draft === local.draft)) {
      return void toast.error("Couldn’t open the Gmail draft", { description: "Your reply is still here. Check Gmail and try again." })
    }
    this.writing.files.delete(local.draft)
    this.composer(key, null)
    this.resume(thread, { ...whole, draft: local.draft }, text)
  }

  forward(thread: MailThread, message = lastWritten(thread)) {
    if (!message) return
    const key = newKey()
    this.composer(key, { key, kind: "forward", account: thread.account, to: [], cc: [], bcc: [], subject: forwardSubject(thread.subject), text: "", forward: message.id, card: true })
    return key
  }

  async body(account: string, message: string): Promise<MailMessage> {
    const { message: whole } = await this.ask({ type: "mail.body", account, message }, "mail.body")
    for (const [key, held] of this.threads) {
      if (!held.thread || held.thread.account !== account) continue
      const entry = held.thread.messages.find((one) => one.id === message)
      if (!entry) continue
      if (entry.draft !== undefined && (whole.draft === undefined || whole.more || whole.id !== message)) throw new MailError("Open the conversation again and check your draft", "answer")
      this.threads.set(key, { ...held, thread: { ...held.thread, messages: held.thread.messages.map((one) => one === entry ? { ...whole, labels: entry.labels, draft: entry.draft } : one) } })
      this.set({})
    }
    return whole
  }

  /** Opens a draft Gmail has: under its conversation, or by itself when nothing else is in it. */
  resume(thread: MailThread, message: MailMessage, text = message.text ?? "") {
    const open = Object.values(this.state.composers).find((composer) => composer.draft === message.draft)
    if (message.draft && open) return void (open.shut && this.composer(open.key, { shut: undefined }))
    if (!message.draft || this.state.outbox.some((out) => out.compose?.draft === message.draft)) return
    const alone = thread.messages.every((one) => one.draft !== undefined)
    const his = alone ? undefined : this.writing.find(thread.account, thread.id)
    if (his) return this.composer(his.key, { shut: undefined })
    const prior = this.writing.files.get(message.draft)
    const files = prior?.account === thread.account && (alone || (prior.thread === thread.id && prior.opened === message.id)) ? prior.files : undefined
    const reply = prior?.reply
    const resume = reply?.closed && !alone && !message.html && shownRevision(message) && files?.length === message.files.length
      && thread.messages.some((one) => one.id === message.id && one.draft === message.draft && !one.labels.includes("TRASH"))
      && thread.saved_draft === message.draft && thread.saved === reply.version && !this.state.composers[reply.key] && !this.writing.saving(reply.key)
      && !this.sends.has(reply.key) && !this.sentFrom.has(reply.key) && !this.state.outbox.some((out) => out.key === reply.key)
    const key = resume ? reply.key : newKey()
    if (resume) reply.closed = false
    this.composer(key, {
      key, kind: alone ? "new" : message.to.length + message.cc.length > 1 ? "all" : "reply", account: thread.account, to: message.to.map((one) => one.email), cc: message.cc.map((one) => one.email),
      bcc: message.bcc?.map((one) => one.email) ?? [], subject: alone ? thread.subject : replySubject(thread.subject), text, thread: thread.id, shown: thread.seen, draft: message.draft, opened: alone ? message.id : shownRevision(message), ...(!alone && !message.html && shownRevision(message) && { sourceRecipients: sourceRecipients(message) }), ...(!alone && !shownRevision(message) && { other: { version: 0 } }), discardRevision: shownRevision(message), saved: "saved", base: message.draft === savedDraft(thread) ? thread.saved : undefined,
      ...(message.files.length && (files?.length === message.files.length ? { files: filesOf(files), ...(!alone && shownRevision(message) && { sourceFiles: { id: message.id, count: files.length, original: files } }) } : { kept: message.files })),
    })
  }

  // Files

  private mark(which: (file: ComposerFile) => boolean, change: Partial<ComposerFile>) {
    const composer = Object.values(this.state.composers).find((one) => one.files?.some(which))
    if (composer) this.composer(composer.key, { files: composer.files!.map((file) => which(file) ? { ...file, ...change } : file), ...(change.key && { touched: true }) })
    return composer?.key
  }

  /** Adds files to a message he's writing and sends them ahead, so Send has nothing left to wait for. */
  attach(key: string, files: File[]) {
    const composer = this.state.composers[key]
    if (!composer || composer.kind === "forward" || composer.kept || !files.length) return
    let room = FILES_MAX - (composer.files ?? []).reduce((sum, file) => sum + file.size, 0)
    const fits = files.filter((file) => file.size <= room && (room -= file.size, true))
    const added = fits.map((file): ComposerFile => {
      const mime = file.type.split(";")[0].trim()
      return { id: newKey(), name: file.name || "File", mime: /^[\w.+-]+\/[\w.+-]+$/.test(mime) ? mime : "application/octet-stream", size: file.size, file }
    })
    const reply = composer.kind === "reply" || composer.kind === "all"
    const only = !composer.files?.length && (composer.saved === "saved" || composer.base || composer.pressed)
      && (!composer.touched || composer.fragment === "clean") && !this.writing.saving(key)
    this.composer(key, { files: [...composer.files ?? [], ...added], ...(added.length && reply && { touched: true, ...(only && { filesOnly: true }) }), trouble: fits.length < files.length ? "Gmail takes up to 20 MB of files" : undefined })
    for (const { id } of added) void this.upload(id)
  }

  async upload(id: string) {
    const request = "mail-file-" + newKey()
    const composer = this.state.composers[this.mark((file) => file.id === id, { request, sent: 0, error: undefined }) ?? ""]
    const file = composer?.files?.find((one) => one.id === id)
    if (!composer || !file?.file) return
    const mine = (one: ComposerFile) => one.request === request
    try {
      const data = await base64(file.file)
      if (!Object.values(this.state.composers).some((one) => one.files?.some(mine))) return
      const { key } = await this.ask({ type: "mail.attach", account: composer.account, name: file.name, mime: file.mime, data }, "mail.attached", undefined, request)
      this.finish(this.mark(mine, { key, request: undefined, file: undefined }))
    } catch (error) {
      if (error instanceof MailError && error.kind !== "answer") this.send({ type: "mail.attach.stop", id: request })
      this.finish(this.mark(mine, { request: undefined, error: error instanceof MailError ? error.message : "Couldn’t read it" }))
    }
  }

  /** A message closed while its files were still going is saved once they have. */
  private finish(key?: string) {
    const composer = key === undefined ? undefined : this.state.composers[key]
    if (composer?.shut && !uploading(composer)) this.close(composer.key)
  }

  unattach(key: string, id: string) {
    const composer = this.state.composers[key]
    const file = composer?.files?.find((one) => one.id === id)
    if (!composer || !file) return
    const files = composer.files!.filter((one) => one !== file)
    const cancel = !files.length && composer.filesOnly && !this.writing.saving(key)
    const typing = this.writing.typing(composer)
    this.composer(key, { files, touched: !cancel || typing, trouble: undefined,
      ...(cancel && { filesOnly: undefined, fragment: typing ? "clean" : undefined, ...(composer.pressed && !typing && { pressed: "same" }) }) })
    this.stop(file)
  }

  private stop({ request }: ComposerFile) {
    if (request) this.pending.get(request)?.fail(new MailError("Stopped", "gone"))
  }

  /** Puts a small file Gmail sent inside a message where he chooses. */
  async keep(name: string, data: string) {
    await this.ask({ type: "mail.save", name, data }, "ok")
  }

  /** Puts Remy's words where his would go. What he had typed is one press away. */
  fill(key: string, text: string) {
    const composer = this.state.composers[key]
    if (composer) this.composer(key, { text, touched: true, ...(composer.text.trim() && composer.text !== text && { before: composer.before ?? composer.text }) })
  }

  /** Asks Remy for the reply, saying what he wants said if he gave it. He can go on typing meanwhile. */
  async draftReply(key: string, note?: string) {
    const composer = this.state.composers[key]
    if (!composer?.thread || composer.drafting) return
    const ready = note?.trim() ? undefined : this.writing.suggested(composer.account, composer.thread)
    // Remy already has one for him on Home. Asked again, he writes another.
    if (ready && composer.text.trim() !== ready.trim()) return this.fill(key, ready)
    this.composer(key, { drafting: true, trouble: undefined })
    try {
      const help = await this.help(composer.account, composer.thread, "reply", note?.trim() || undefined)
      if (help.kind === "reply") this.fill(key, help.text)
      this.composer(key, { drafting: false })
    } catch (error) {
      if ((error as MailError).kind !== "gone") this.composer(key, { drafting: false, trouble: (error as MailError).message })
      return false
    }
  }

  /** Closes a message he's writing. What's in it goes to Gmail's drafts first, and stays here if Gmail can't take it. */
  close(key: string) {
    const was = this.state.composers[key]
    if (!was) return
    if (!this.writable(was.account) || this.writing.typing(was)) return this.composer(key, { shut: true })
    const composer = withTyped(was)
    if (composer !== was) this.composer(key, composer)
    if (this.writing.deferred(composer)) return this.composer(key, { shut: true })
    // He hasn't picked between the two, so both wait here.
    if (composer.other && (written(composer) || composer.other.version === undefined)) return this.composer(key, { shut: true })
    if (!written(composer)) {
      if (!composer.draft && (composer.note || composer.drafting)) return this.composer(key, { shut: true })
      if (composer.kind === "reply" || composer.kind === "all") {
        const removed = composer.files?.length === 0 && (composer.sourceFiles?.count || this.writing.saving(key)?.uploads)
        return composer.cleared || removed ? this.discard(key) : this.composer(key, null)
      }
      this.composer(key, null)
      return void (theirs(composer) ? composer.thread && this.thread(composer.account, composer.thread, true) : composer.draft && this.discardDraft(composer.account, composer.draft))
    }
    if (this.unsent.checking(key) || uploading(composer) || composer.files?.some((file) => file.error === missingFile)) return this.composer(key, { shut: true })
    const lost = composer.files?.filter((file) => !file.key) ?? []
    if (lost.length) toast.error(`${lost[0].name} isn’t in the draft`, { description: lost[0].error })
    if (!composer.touched && composer.saved === "saved") return this.writing.closeSaved(composer)
    this.composer(key, { shut: true, touched: false })
    void this.writing.save(composeOf(composer))
  }

  /** Notices about drafts that can still be opened or taken back. */
  private draftNotes = new Set<string>()

  private activeMailbox(account: string) {
    const session = this.session, at = this.interrupted.get(account)
    return () => session === this.session && at === this.interrupted.get(account) && this.writable(account)
  }

  private discarding = new Map<string, ReturnType<typeof setTimeout>>()

  discard(key: string) {
    const composer = this.state.composers[key]
    if (!composer || !this.writable(composer.account)) return
    const saving = this.writing.saving(key)
    this.composer(key, null)
    composer.files?.forEach((file) => this.stop(file))
    const { account, thread, draft = composer.discardOnly?.draft } = composer, stays = theirs(composer)
    const active = this.activeMailbox(account)
    if (saving) saving.next = undefined
    const reply = composer.kind === "reply" || composer.kind === "all"
    let timer: ReturnType<typeof setTimeout> | undefined
    const notice = (message: string, removed = false) => {
      if (!written(composer)) return
      this.draftNotes.add("mail-draft-" + key)
      let used = false
      const onClick = () => {
        if (used || !active()) return
        used = true
        if (composer.kept && !stays) {
          if (!draft || !timer || this.discarding.get(draft) !== timer) return
          clearTimeout(timer)
          this.discarding.delete(draft)
        }
        if (reply && this.writing.find(account, thread)) return
        const next = newKey()
        const restored: Composer = { ...composer, key: next, pressed: undefined, pressedTo: undefined, shut: undefined, drafting: undefined }
        if (removed && reply) {
          this.composer(next, { ...restored, draft: undefined, base: 0, opened: undefined, reviewed: undefined, discardRevision: undefined, discardOnly: undefined,
            sourceRecipients: undefined, sourceFiles: undefined, keptProof: undefined, saved: undefined, touched: true, fragment: undefined })
        } else if (composer.kept && reply && !stays) {
          this.composer(next, this.writing.undoKept(restored, saving))
        } else {
          this.composer(next, { ...restored, draft: composer.kept || stays ? draft : undefined, saved: undefined, touched: true })
        }
        for (const file of composer.files ?? []) if (!file.key) void this.upload(file.id)
        thread && !composer.card ? openMail({ account, thread }) : showMail()
      }
      toast(message, { id: "mail-draft-" + key, action: { label: "Undo", onClick } })
    }
    const remove = async () => {
      const target = saving ? await saving.running : draft
      if (!active()) return
      const opened = saving ? saving.opened : !composer.draft ? composer.discardOnly?.opened : composer.discardRevision ?? (reply ? undefined : composer.opened)
      const removed = target && (!reply || opened) && await this.discardDraft(account, target, opened)
      if (!active()) return
      if (!removed) {
        if (thread) void this.thread(account, thread, true)
        this.draftNotes.add("mail-draft-" + key)
        toast.error("Couldn’t confirm discard", { id: "mail-draft-" + key, description: reply ? "Open the conversation again and check the draft in Gmail." : "Check Drafts in Gmail.", action: undefined })
        return
      }
      if (thread && target) this.dropDraft(account, thread, target)
      if (!composer.kept) notice("Draft discarded", true)
    }
    if (stays) void (thread && this.thread(account, thread, true))
    else if (draft && composer.kept) {
      timer = setTimeout(() => {
        if (this.discarding.get(draft) !== timer) return
        this.discarding.delete(draft)
        void remove()
      }, 7_000)
      this.discarding.set(draft, timer)
    } else if (saving || draft) return void remove()
    notice(stays ? "Changes discarded" : composer.kept ? "Discarding draft" : "Draft discarded")
  }

  /** A reply says which messages he had on screen, so the brain holds it when someone has written since. */
  private withShown(compose: MailCompose, before = compose.shown): MailCompose {
    if (!compose.thread) return compose
    const { open } = this.state
    const shown = (open && !open.auto && mailKey(open) === mailKey({ account: compose.account, id: compose.thread }) ? this.threadOf(open).thread?.seen : undefined) ?? before
    return shown ? { ...compose, shown: [...shown] } : compose
  }

  submit(at: string) {
    const was = this.state.composers[at]
    if (!was || was.other || this.writing.needsReview(was) || this.writing.typing(was) || this.unsent.checking(at) || !this.writable(was.account) || was.files?.some((file) => !file.key)) return
    if (was.reviewed === null) return this.composer(at, { other: { version: 0 } })
    const key = was.pressed === "changed" ? newKey() : at
    const composer = { ...was, key, pressed: undefined, pressedTo: undefined }
    this.sentFrom.set(key, composer)
    this.composer(at, null)
    this.untoast()
    if (composer.draft && composer.thread) this.dropDraft(composer.account, composer.thread, composer.draft)
    const source = composer.sourceRecipients
    const versioned = source && composer.base !== undefined && !composer.opened && !composer.reviewed && !source.reviewed
      && Array.isArray(composer.sourceFiles?.original) && composer.sourceFiles.id === source.id
    const compose = composeOf(versioned && source ? { ...composer, sourceRecipients: { ...source, people: undefined } } : composer)
    if (composer.kind === "new" && composer.thread) delete compose.thread
    const press = this.withShown(compose, composer.shown)
    if (press.shown && press.draft && source?.reviewed && source.id === press.opened) {
      press.opened_people = source.people
      press.opened_cc = source.cc
    }
    void this.sendMail(press, undefined, was.pressed === "same")
  }

  discardDraft(account: string, draft: string, opened?: string) {
    return this.writing.leave(this.ask({ type: "mail.draft.discard", account, draft, ...(opened && { opened }) }, "ok").then(() => true, () => false))
  }
}

import { toast } from "sonner"
import { MAIL_CAPABILITY, ONE_DRAFT, openMail, SEND_HOLD_MS, showMail } from "@/lib/mail"
import { MailDrafts } from "./mail-drafts"
import { type Composer, type ComposerFile, UnsentMail } from "./mail-unsent"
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
  private preparing = new Set<MailOut>()
  private checkingSent = new Set<string>()
  private stopFallback?: () => void
  private unsent: UnsentMail
  private one = false
  private get reviewable() { return this.state.reviewable }
  /** What he's writing, on its way to Gmail. */
  readonly writing = new MailDrafts({
    composers: () => this.state.composers,
    composer: (key, change) => this.composer(key, change),
    online: (account) => this.state.on && this.state.online && this.writable(account),
    one: () => this.one,
    checking: (key) => this.unsent.checking(key),
    sent: (key) => this.sends.has(key),
    save: (compose, base, replaces) => this.ask({ type: "mail.draft.save", compose, ...(replaces && { replaces }), ...(this.one && base !== undefined && { base }) }, "mail.draft"),
    discard: (account, draft) => void this.discardDraft(account, draft),
    held: (account, id) => this.threads.get(mailKey({ account, id }))?.thread,
    reread: (account, id) => void this.thread(account, id, true),
    closed: ({ key, account, thread }) => {
      if (thread) void this.thread(account, thread, true)
      this.readDrafts(true)
      if (this.draftNotes.delete("mail-draft-" + key)) toast.dismiss("mail-draft-" + key)
      this.composer(key, null)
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
        || Object.values(this.state.composers).some((one) => one.account === composer.account && one.draft === composer.draft) || this.state.outbox.some((out) => out.account === composer.account && out.compose?.draft === composer.draft),
      show: (composers) => this.set({ composers }),
      thread: (account, id, fresh) => this.thread(account, id, fresh),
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
  sync(home: Pick<RemyState, "connection" | "features" | "apps" | "loaded" | "settings"> & { featuresCurrent?: boolean; stale?: RemyState["stale"]; mail?: RemyState["mail"]; reading?: string[]; feed?: FeedItem[]; foundMail?: FeedItem[] }) {
    if (this.held && (home.settings?.account_key || home.settings?.account?.home)) this.held = false
    const on = !this.held && home.features.includes(MAIL_CAPABILITY)
    const online = home.connection === "online"
    this.one = home.features.includes(ONE_DRAFT)
    const reviewable = online && home.featuresCurrent !== false && home.features.includes("gmail.review.v1")
    this.freshInventory = !!home.loaded.apps && home.stale?.apps === undefined
    if (this.freshInventory) this.follow(home.apps, this.unsent)
    if (online !== this.state.online || on !== this.state.on || reviewable !== this.reviewable) {
      const dropped = this.state.online && !online
      const start = on && online && (!this.state.online || !this.state.on)
      this.set({ on, online, reviewable })
      if (dropped) this.fail((entry) => entry.again, new MailError("Offline", "offline"))
      if (start) this.begin()
    }
    this.syncHome(home, on)
    this.writing.home([home.feed ?? [], home.mail ?? [], home.foundMail ?? []].flat())
  }

  protected retire(account: string, unsent: UnsentMail) {
    this.writing.retire(account)
    for (const [key, from] of this.sentFrom) if (from.account === account) this.sentFrom.delete(key)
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
    for (const map of [this.takingBack, this.unheard, this.unsent.told, this.sentFrom]) map.clear()
    this.writing.clear()
    this.preparing.clear()
    this.sends.clear()
    this.checkingSent.clear()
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
      this.writing.over((composer) => composer.account === account && ((composer.key === key && composer.pressed !== "changed") || Boolean(draft && composer.draft === draft)))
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
    for (const key of spent) {
      this.local.delete(key)
      this.sentFrom.delete(key)
    }
    this.set({ composers: this.unsent.arrived(mine, spent), outbox: [...this.local.values(), ...mine].sort((a, b) => b.at - a.at) })
    this.show()
  }

  private sendNotices = new Map<string, string>()
  private sentFrom = new Map<string, Composer>()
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
    else if (out.state === "unsure") toast.error("Delivery unconfirmed", { id, description: "Check Sent without sending again.", duration: 12_000, action: { label: "Check Sent", onClick: (event) => { event.preventDefault(); if (this.sendNotices.get(out.key) === id) void this.checkSent(out.key) } } })
    else if (out.state === "failed") toast.error("Not sent", { id, description: out.error ?? out.subject, duration: 12_000, action: { label: "Open", onClick: () => { if (this.sendNotices.get(out.key) === id) this.reopen(out.key) } } })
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
  async reviewReply(compose: MailCompose) {
    if (!this.reviewable) throw new Error("Update Remy to send Gmail replies.")
    if (!this.state.online) throw new Error("Reconnect to review this reply.")
    const { review } = await this.ask({ type: "mail.review", compose, ...(compose.draft_files && { draftHeaders: true as const }) }, "mail.review")
    if (compose.draft_files && !review.checkOnly && (typeof review.subject !== "string" || !review.from || !review.files?.length)) {
      this.cancelReply(review.ticket)
      throw new Error("Update Remy to review this Gmail draft. Check Sent first.")
    }
    return review
  }

  cancelReply(ticket: string) {
    if (this.reviewable) void this.ask({ type: "mail.review.cancel", ticket }, "ok").catch(() => {})
  }

  async sendMail(compose: MailCompose, hold = SEND_HOLD_MS, before = false, fromKey = compose.key, ticket?: string): Promise<void> {
    if (compose.thread && !compose.forward && (!ticket || !this.reviewable || this.writing.saving(fromKey))) {
      toast.error(this.reviewable ? "Review the reply before sending." : "Update Remy to send Gmail replies.")
      return
    }
    if (!this.writable(compose.account) || this.sends.has(compose.key)) return
    this.sends.add(compose.key)
    const lost = this.state.outbox.find((one) => one.key === compose.key)?.state === "unsure" ? "unsure" : "failed"
    const at = Date.now()
    const out: MailOut = { key: compose.key, account: compose.account, state: "held", to: [...compose.to, ...compose.cc ?? [], ...compose.bcc ?? []], subject: compose.subject, thread: compose.thread, at, due: at + hold, compose }
    const saving = this.writing.saving(fromKey)
    const waiting = saving && this.sentFrom.get(compose.key)?.kind === "new"
    const session = this.session, lifetime = this.interrupted.get(compose.account)
    if (saving) saving.next = undefined
    if (waiting) this.preparing.add(out)
    this.hold(out)
    if (waiting) {
      const draft = await saving.running
      this.preparing.delete(out)
      if (session !== this.session || this.local.get(compose.key) !== out) return
      const old = saving.revision, opened = saving.opened
      if (!draft || !opened || !old || old.saved !== draft || old.account !== compose.account || saving.key !== fromKey
        || old.draft !== compose.draft || old.opened !== compose.opened || old.kept !== compose.draft_files
        || lifetime !== this.interrupted.get(compose.account) || !this.writable(compose.account) || !this.state.online) {
        this.cancelPreparation(out)
        toast.error("Not sent", { description: "Check the draft before sending again." })
        return
      }
      compose = { ...compose, draft, opened }
      out.compose = compose
      const from = this.sentFrom.get(compose.key)
      if (from) this.sentFrom.set(compose.key, { ...from, draft, opened })
      this.unsent.keep()
      hold = Math.max(0, at + hold - Date.now())
    } else if (saving) {
      void saving.running.then((draft) => {
        if (!draft || draft === compose.draft) return
        if (compose.thread) void this.discardDraft(compose.account, draft)
        else if (saving.opened) void this.discardDraft(compose.account, { id: draft, opened: saving.opened })
      })
    }
    try {
      const { items, spent } = await this.ask(ticket ? { type: "mail.submit", ticket, compose, hold } : { type: "mail.send", compose, hold }, "mail.outbox")
      this.heard = true
      this.takeOutbox(items)
      if (!this.local.has(compose.key)) return
      if (!ticket && before && spent && !spent.includes(compose.key)) {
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

  private async settleSend(key: string) {
    const out = this.local.get(key)
    if (!out || !await this.loadOutbox() || !this.local.has(key)) return
    this.hold({ ...out, state: "failed", due: undefined, error: "It wasn't sent" })
  }

  private wordsOf(out: MailOut) {
    const from = this.sentFrom.get(out.key)
    return out.compose ?? (from && composeOf(from))
  }

  /** His words, when the brain left them out of a long list. */
  private async askWords(out: MailOut, opening = false) {
    if (!out.more) return
    const { item } = await this.ask({ type: "mail.outbox.item", key: out.key }, "mail.outbox.item")
    if (opening && (item.key !== out.key || item.state !== out.state || !this.state.outbox.includes(out))) return
    this.set({ outbox: this.state.outbox.map((one) => one.key === out.key ? { ...one, more: undefined, compose: item.compose } : one) })
    return item.compose
  }

  /** Takes back a message still being held. Answers with his words, or nothing when it had already gone. */
  async unsend(key: string): Promise<MailCompose | undefined> {
    const out = this.state.outbox.find((one) => one.key === key)
    if (!out) return
    let compose = this.wordsOf(out)
    try {
      compose ??= await this.askWords(out)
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

  private restore(compose: MailCompose, key: string, copy = false) {
    const from = copy ? undefined : this.sentFrom.get(compose.key)
    if (copy) compose = { ...compose, draft: undefined, opened: undefined, draft_files: undefined, base: undefined }
    this.sentFrom.delete(compose.key)
    const composer: Composer = from ? { ...from, key, draft: compose.draft ?? from.draft, opened: compose.opened ?? from.opened, saved: undefined, touched: true, shut: undefined, pressed: undefined } : composerOf(compose, key)
    if (composer.thread && !composer.card) for (const other of Object.values(this.state.composers)) if (!other.card && other.thread === composer.thread && other.account === composer.account) this.close(other.key)
    this.composer(key, composer)
    if (composer.thread && !composer.card) openMail({ account: composer.account, thread: composer.thread })
    else showMail()
  }

  private cancelPreparation(out: MailOut) {
    this.sends.delete(out.key)
    this.local.delete(out.key)
    this.set({ outbox: this.state.outbox.filter((item) => item !== out) })
    this.restore(out.compose!, out.key)
  }

  /** Undo on a message still being held: it opens again as he wrote it. Sent once more, it's a new message to the brain. */
  async takeBack(key: string) {
    const waiting = this.local.get(key)
    if (waiting && this.preparing.has(waiting)) return this.cancelPreparation(waiting)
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

  async checkSent(key: string) {
    if (this.stuck(key)?.state !== "unsure" || this.checkingSent.has(key)) return
    const session = this.session
    const id = this.nextSendNotice(key)
    this.checkingSent.add(key)
    toast("Checking Sent…", { id, action: undefined })
    try {
      const { items, checked } = await this.ask({ type: "mail.outbox", check: key }, "mail.outbox")
      if (session !== this.session || this.sendNotices.get(key) !== id || this.stuck(key)?.state !== "unsure") return
      if (items.some((one) => one.key === key && one.state === "sent")) return this.takeOutbox(items)
      const description = checked === key ? "Remy couldn’t verify delivery. Nothing was resent." : "Check Sent in Gmail. Remy couldn’t verify delivery."
      toast.error("Delivery unconfirmed", { id: this.nextSendNotice(key), description })
    } catch (error) {
      if (session === this.session && this.sendNotices.get(key) === id && this.stuck(key)?.state === "unsure" && (error as MailError).kind !== "gone") toast.error("Couldn’t check Sent", { id: this.nextSendNotice(key), description: "Nothing was resent. Check Sent in Gmail." })
    } finally {
      if (session === this.session) this.checkingSent.delete(key)
    }
  }

  sendAgain(key: string) {
    const out = this.stuck(key)
    if (out?.state !== "failed") return
    const compose = this.wordsOf(out)
    if (!compose) return void this.askWords(out).then((words) => { if (words) this.sendAgain(key) }, (error: MailError) => { if (error.kind !== "gone") toast.error("Couldn’t send it", { description: error.message }) })
    if (compose.thread && !compose.forward) return this.reopen(key)
    const { thread, shown, account } = compose, { open } = this.state
    const away = thread && shown && !(open && !open.auto && mailKey(open) === mailKey({ account, id: thread }))
    if (!away) return this.sendStuck(key, compose)
    // Someone may have written since. He sees that first, and this message waits there for his next press.
    void this.thread(account, thread).then((read) => {
      const his = read?.messages.filter((one) => one.labels.includes("SENT") || one.labels.includes("DRAFT")).map((one) => one.id)
      if ((read?.seen ?? read?.messages.map((one) => one.id))?.some((id) => !shown.includes(id) && !his?.includes(id))) openMail({ account, thread })
      else if (this.stuck(key)) this.sendStuck(key, compose)
    })
  }

  private sendStuck(key: string, compose: MailCompose) {
    if (this.stuck(key)?.state !== "failed") return
    this.sends.delete(key)
    void this.sendMail(this.withShown(compose))
  }

  /** Opens a message that didn't go. The old one is dealt with then and its key is spent, so what he sends from here is a new one. */
  reopen(key: string, textOnly?: MailCompose) {
    const out = this.stuck(key)
    if (!out) return
    const compose = out.more && !out.compose ? undefined : this.wordsOf(out)
    if (!compose) return void this.askWords(out, true).then((words) => {
      const current = this.stuck(key)
      if (words && current?.state === out.state && current.compose === words) this.reopen(key)
    }, (error: MailError) => { if (error.kind !== "gone") toast.error("Couldn’t open it", { description: error.message }) })
    if (textOnly && textOnly !== out.compose) return
    const copy = out.state === "unsure" || Boolean(compose.thread && !compose.forward && compose.draft)
    if (copy && compose.draft_files && (!textOnly || !compose.text.trim())) {
      return void toast("Files can’t be copied", { description: "Check Sent and Drafts in Gmail. Only the text can go in a new draft." })
    }
    if (copy && compose.thread && Object.values(this.state.composers).some((other) => !other.card && other.account === compose.account && other.thread === compose.thread)) {
      return void toast("Finish the open reply first")
    }
    const next = newKey()
    this.clearOut(key)
    this.restore(compose, next, copy)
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
    if (!was && !("kind" in change)) return void (sent && change.base !== undefined && this.sentFrom.set(key, { ...sent, base: change.base }))
    if (!was && change.account && !this.allows(change.account)) return
    this.set({ composers: { ...this.state.composers, [key]: { ...was, ...change, ...(was?.pressed && change.touched && { pressed: "changed" }) } as Composer } })
  }

  saveDraft(compose: MailCompose) { return this.writing.save(compose) }

  /** Writes it from another mailbox. The draft in the old one goes, also one still being saved there. */
  from(key: string, account: string) {
    const composer = this.state.composers[key]
    if (!composer || composer.kept || composer.account === account || !this.writable(composer.account) || !this.writable(account)) return
    const saving = this.writing.saving(key)
    if (saving) Object.assign(saving, { account, next: undefined })
    else if (composer.draft && !theirs(composer)) void this.discardWritten(composer, composer.draft, composer.opened)
    this.composer(key, { account, draft: undefined, opened: undefined, removedUploads: undefined, base: undefined, saved: undefined, touched: true, ...(theirs(composer) && { other: undefined }) })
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

  forward(thread: MailThread, message = lastWritten(thread)) {
    if (!message) return
    const key = newKey()
    this.composer(key, { key, kind: "forward", account: thread.account, to: [], cc: [], bcc: [], subject: forwardSubject(thread.subject), text: "", forward: message.id, card: true })
    return key
  }

  /** Opens a draft Gmail has: under its conversation, or by itself when nothing else is in it. */
  resume(thread: MailThread, message: MailMessage, text = message.text ?? "") {
    const open = Object.values(this.state.composers).find((composer) => composer.account === thread.account && composer.draft === message.draft)
    if (message.draft && open) {
      if (open.kind === "new" && open.opened !== message.id && !open.pressed && !this.writing.saving(open.key) && !message.more && !message.clipped) {
        const session = this.session
        toast("Gmail has another version", {
          description: open.kept ? "Keep your words separately. The files stay with Gmail’s draft." : "Keep your changes separately and open Gmail’s draft.",
          action: { label: "Keep both", onClick: () => {
            if (session !== this.session || this.state.composers[open.key] !== open || this.writing.saving(open.key)) return
            const key = newKey()
            const { [open.key]: local, ...others } = this.state.composers
            this.set({ composers: { ...others, [key]: { ...local, key, draft: undefined, opened: undefined, kept: undefined, thread: undefined, base: undefined, shown: undefined,
              removedUploads: undefined, saved: undefined, touched: true, shut: undefined } } })
            this.resume(thread, message, text)
          } },
        })
      } else if (open.shut) this.composer(open.key, { shut: undefined })
      return
    }
    if (!message.draft || this.state.outbox.some((out) => out.account === thread.account && out.compose?.draft === message.draft)) return
    if (message.more || message.clipped) return void toast.error("Couldn’t open the full draft", { description: "Check Drafts in Gmail." })
    const key = newKey()
    const alone = thread.messages.every((one) => one.draft !== undefined)
    const his = alone ? undefined : this.writing.find(thread.account, thread.id)
    if (his) return this.composer(his.key, { shut: undefined })
    const cached = this.writing.files.get(mailKey({ account: thread.account, id: message.draft }))
    const files = !alone || cached?.opened === message.id ? cached?.files : undefined
    this.composer(key, {
      key, kind: alone ? "new" : message.to.length + message.cc.length > 1 ? "all" : "reply", account: thread.account, to: message.to.map((one) => one.email), cc: message.cc.map((one) => one.email),
      bcc: message.bcc?.map((one) => one.email) ?? [], subject: alone ? thread.subject : replySubject(thread.subject), text, thread: thread.id, shown: thread.seen, draft: message.draft, ...(alone && { opened: message.id }), saved: "saved", base: message.draft === savedDraft(thread) ? thread.saved : undefined,
      ...(message.files.length && (files?.length === message.files.length ? { files: filesOf(files) } : { kept: message.files })),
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
    this.composer(key, { files: [...composer.files ?? [], ...added], trouble: fits.length < files.length ? "Gmail takes up to 20 MB of files" : undefined })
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
    const removed = file.key && composer.kind === "new" && composer.draft && composer.opened && !files.some((one) => one.key)
    this.composer(key, { files, ...(removed && { removedUploads: true }), touched: true, trouble: undefined })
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
    if (!this.writable(was.account)) return this.composer(key, { shut: true })
    const composer = withTyped(was)
    if (composer !== was) this.composer(key, composer)
    // He hasn't picked between the two, so both wait here.
    if (composer.other && (written(composer) || composer.other.version === undefined)) return this.composer(key, { shut: true })
    if (!written(composer)) {
      this.composer(key, null)
      return void (theirs(composer) ? composer.thread && this.thread(composer.account, composer.thread, true) : composer.touched && composer.draft && this.discardWritten(composer, composer.draft, composer.opened))
    }
    if (uploading(composer)) return this.composer(key, { shut: true })
    const lost = composer.files?.filter((file) => !file.key) ?? []
    if (lost.length) toast.error(`${lost[0].name} isn’t in the draft`, { description: lost[0].error })
    if (!composer.touched && composer.saved === "saved") return this.composer(key, null)
    this.composer(key, { shut: true, touched: false })
    void this.writing.save(composeOf(composer))
  }

  /** Notices about drafts that can still be opened or taken back. */
  private draftNotes = new Set<string>()

  private discarding = new Map<string, ReturnType<typeof setTimeout>>()

  discard(key: string) {
    const session = this.session
    const composer = this.state.composers[key]
    if (!composer || !this.writable(composer.account)) return
    const saving = this.writing.saving(key)
    this.composer(key, null)
    composer.files?.forEach((file) => this.stop(file))
    const { account, thread, draft } = composer, stays = theirs(composer)
    const at = this.interrupted.get(account)
    const active = () => session === this.session && at === this.interrupted.get(account) && this.writable(account)
    if (saving) saving.next = undefined
    if (stays) void (thread && this.thread(account, thread, true))
    else if (saving && !composer.kept) void saving.running.then((draft) => { if (draft && active()) void this.discardWritten(composer, draft, saving.opened) })
    else if (draft && !composer.kept) void this.discardWritten(composer, draft, composer.opened)
    if (draft && thread && !stays && composer.kind !== "new") this.dropDraft(account, thread, draft)
    let saved = draft
    if (draft && composer.kept && !stays) {
      if (saving) void saving.running.then((id) => { saved = id })
      this.discarding.set(key, setTimeout(async () => {
        this.discarding.delete(key)
        const id = saving ? await saving.running : draft
        if (id && active()) void this.discardWritten(composer, id, saving ? saving.opened : composer.opened)
      }, 7_000))
    }
    if (!written(composer)) return
    this.draftNotes.add("mail-draft-" + key)
    toast("Draft discarded", { id: "mail-draft-" + key, action: { label: "Undo", onClick: () => {
      if (!active()) return
      const waiting = this.discarding.get(key)
      if (composer.kept && !waiting && !stays) return
      clearTimeout(waiting)
      this.discarding.delete(key)
      const resume = composer.kind === "new" && composer.kept && saving
      const unchanged = composer.kept && !saving && !composer.touched && composer.saved === "saved"
      const next = resume ? key : newKey()
      this.composer(next, { ...composer, key: next, draft: composer.kept || stays ? saved ?? draft : undefined,
        ...(resume && { opened: resume.opened ?? composer.opened }), saved: unchanged ? "saved" : undefined, touched: !unchanged, pressed: undefined })
      for (const file of composer.files ?? []) if (!file.key) void this.upload(file.id)
      composer.thread && !composer.card ? openMail({ account: composer.account, thread: composer.thread }) : showMail()
    } } })
  }

  /** A reply says which messages he had on screen, so the brain holds it when someone has written since. */
  private withShown(compose: MailCompose, before = compose.shown): MailCompose {
    if (!compose.thread) return compose
    const { open } = this.state
    const shown = (open && !open.auto && mailKey(open) === mailKey({ account: compose.account, id: compose.thread }) ? this.threadOf(open).thread?.seen : undefined) ?? before
    return shown ? { ...compose, shown } : compose
  }

  forReview(composer: Composer, key: string) {
    return this.withShown(composeOf({ ...composer, key }), composer.shown)
  }

  submit(at: string, approval?: { compose: MailCompose; ticket: string }) {
    const was = this.state.composers[at]
    if (!was || was.other || !this.writable(was.account)) return
    const reply = was.kind !== "new" && !!was.thread && !was.forward
    if (reply && (!approval?.ticket || !this.reviewable || this.writing.saving(at) || !this.state.online
      || JSON.stringify(approval.compose) !== JSON.stringify(this.forReview(was, approval.compose.key)))) {
      toast.error(this.reviewable ? "Check the saved reply again before sending." : "Update Remy to send Gmail replies.")
      return
    }
    const key = reply ? approval!.compose.key : was.pressed === "changed" ? newKey() : at
    const composer = { ...was, key, pressed: undefined }
    if (composer.kind === "new" && key !== at) this.writing.moveSave(at, composer)
    this.sentFrom.set(key, composer)
    this.composer(at, null)
    this.untoast()
    if (composer.draft && composer.thread) this.dropDraft(composer.account, composer.thread, composer.draft)
    void this.sendMail(reply ? approval!.compose : this.forReview(composer, key), undefined, was.pressed === "same", composer.kind === "new" ? key : at, reply ? approval!.ticket : undefined)
  }

  private async discardWritten(composer: Composer, draft: string, opened?: string) {
    const { account, thread } = composer
    if (composer.kind !== "new") return this.discardDraft(account, draft)
    const session = this.session
    const removed = opened && await this.discardDraft(account, { id: draft, opened })
    if (session !== this.session) return
    if (!removed) {
      toast.error("Couldn’t confirm draft removal", { description: "Check Drafts in Gmail." })
      if (thread) void this.thread(account, thread, true)
    } else if (thread && this.threadOf({ account, id: thread }).thread?.messages.some((one) => one.draft === draft && one.id === opened)) this.dropDraft(account, thread, draft)
  }

  discardDraft(account: string, draft: string | { id: string; opened: string }) {
    return this.writing.leave(this.ask({ type: "mail.draft.discard", account, draft }, "ok").then(() => true, () => false))
  }
}

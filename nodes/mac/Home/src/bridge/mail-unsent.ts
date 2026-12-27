import { toast } from "sonner"
import type { MailFile, MailMessage, MailOut, MailThread } from "@/lib/mail"
import { reviewed, savedDraft, sourceKey, written } from "@/lib/mail-compose"
import type { Words } from "./words"

/** A file on a message he's writing. With a `key` it's ready to send. */
export interface ComposerFile {
  id: string
  name: string
  mime: string
  size: number
  key?: string
  file?: File
  review?: Composer["saveShown"]
  /** The Mac's name for the upload under way, and how many bytes have gone. */
  request?: string
  sent?: number
  error?: string
}

export interface Composer {
  key: string
  kind: "reply" | "all" | "forward" | "new"
  account: string
  to: string[]
  cc: string[]
  bcc: string[]
  subject: string
  text: string
  thread?: string
  /** The messages its conversation had when he began. */
  shown?: string[]
  saveShown?: { ids: string[]; order: number }
  typedShown?: Composer["saveShown"]
  forward?: string
  draft?: string
  opened?: string
  files?: ComposerFile[]
  /** The files its Gmail draft already has, which go with it as they are. Nothing can be added to them. */
  kept?: MailFile[]
  evidence?: string
  /** What he had written before Remy's words took its place. */
  before?: string
  /** Addresses he is part way through typing. */
  typing?: { to?: string; cc?: string; bcc?: string }
  /** What he has typed for Remy's draft to say. */
  note?: string
  /** He pressed Send on it and the window closed before anyone said it arrived, so its key may be spent: `same` while his words are still the ones he sent. */
  pressed?: "same" | "changed"
  saved?: "saving" | "saved" | "failed"
  /** The version of the conversation's reply these words build on, 0 when there was none. */
  base?: number
  picked?: number
  /** He has since saved this reply somewhere else, and picks between the two. No `text` when only Gmail can show it; no `version` when it was typed on this Mac. */
  other?: { version?: number; text?: string; draft?: string; review?: Partial<Composer> | null; upload?: string; missing?: true }
  /** Changed since it was last saved to Gmail. */
  touched?: boolean
  cleared?: boolean
  /** Remy is writing it. */
  drafting?: boolean
  trouble?: string
  reviewRequired?: true
  /** Closed, but Gmail hasn't got it yet, so his words stay here. */
  shut?: boolean
  /** Shown as the centred card rather than under a conversation. */
  card?: boolean
}

/** What a message opens with next time: his words, without what only this page can go on with. */
function unsentOf({ drafting: _, trouble: __, shut: ___, opened: ____, cleared: _____, picked: ______, evidence: _______, saveShown: ________, typedShown: _________, reviewRequired: __________, ...composer }: Composer, pressed: boolean): Composer | undefined {
  if (!written(composer) && !composer.note && !composer.draft && !Object.values(composer.typing ?? {}).some(Boolean)) return
  const saved = composer.saved === "saved" && !composer.touched
  return {
    ...composer, ...(composer.other?.review !== undefined && { other: undefined }), ...(!saved && { saved: undefined, touched: true }), ...(pressed && { pressed: "same" }),
    ...(composer.files && { files: composer.files.map(({ id, name, mime, size, key }) => ({ id, name, mime, size, ...(key ? { key } : { error: "Remy closed before it was attached" }) })) }),
  }
}

/** What this needs of the rest of Mail. */
interface Desk {
  composers(): Record<string, Composer>
  /** Messages he pressed Send or Undo on that nobody has answered for, each as he wrote it. */
  waiting(): Map<string, Composer | undefined>
  session(): string
  saving(key: string): boolean
  /** Whether he is already writing or sending this one, or another reply where it would go. */
  taken(composer: Composer): boolean
  show(composers: Record<string, Composer>): void
  thread(account: string, id: string, fresh: boolean): Promise<MailThread | undefined>
  body(account: string, id: string): Promise<MailMessage>
  /** Conversations in Drafts a new message may be. */
  places(composer: Composer): Promise<{ places: string[]; more: boolean }>
}

/** The messages he hasn't sent, kept with his other unsent words and brought back when Mail opens. */
export class UnsentMail {
  /** The messages as last kept. */
  private kept = new Map<string, Composer>()
  /** Messages Gmail already had as drafts when the window closed. He may have changed or sent them somewhere else since, so none is shown until Gmail's copy is read. */
  readonly parked = new Map<string, Composer>()
  /** Replies he had written more of than Gmail had. They show at once; he's told if the draft has gone from Gmail since. */
  private changed: Composer[] = []
  /** Those of them Gmail couldn't be asked about this time. */
  private unread = new Set<string>()
  private reading?: string
  /** Messages he changed after Send, once he's been told the first version went. */
  readonly told = new Set<string>()

  constructor(private words: () => Words, private desk: Desk) {}

  /** What he left unsent, but for what this page is writing or sending. What Gmail had whole waits in `parked`. */
  open(mine: Record<string, Composer> = {}) {
    const all = this.words().all<Composer>("mail:"), waiting = this.desk.waiting()
    this.kept = new Map(all)
    this.parked.clear()
    this.changed = []
    this.unread.clear()
    const back: Record<string, Composer> = {}
    for (const [key, composer] of all) {
      if (mine[key] || waiting.has(key)) continue
      const { draft, saved, touched, pressed } = composer
      if (draft !== undefined && saved === "saved" && !touched && !pressed) {
        this.parked.set(key, composer)
        continue
      }
      const compare = draft !== undefined && !composer.other && (composer.thread || composer.files?.length !== 0)
      back[key] = composer.kept && !draft ? { ...composer, other: { review: null, missing: true } } : compare ? { ...composer, other: { review: null } } : composer
      if (compare) this.changed.push(composer)
    }
    return back
  }

  /** Writes down what changed in the messages he hasn't sent, and in those nobody has said arrived. */
  keep() {
    const now = new Map(Object.entries(this.desk.composers())), waiting = this.desk.waiting()
    for (const [key, from] of waiting) if (from) now.set(key, from)
    for (const [key, composer] of this.parked) now.set(key, composer)
    for (const [key, composer] of now) if (this.kept.get(key) !== composer) this.words().set("mail:" + key, unsentOf(composer, waiting.has(key)))
    for (const key of this.kept.keys()) if (!now.has(key)) this.words().set("mail:" + key, undefined)
    this.kept = now
  }

  /** Whether it isn't known yet if Gmail still has the draft he wrote more of. */
  checking(key: string) { return !this.unread.has(key) && this.changed.some((composer) => composer.key === key) }

  /** What the brain has or is done with. One he pressed Send on before the window closed is the brain's now; one he changed since stays, and he's told once. */
  arrived(items: MailOut[], spent: string[]) {
    const went = new Set([...items.filter((item) => ["held", "sending", "sent"].includes(item.state)).map((item) => item.key), ...spent])
    const has = new Set([...items.map((item) => item.key), ...spent])
    const composers = Object.fromEntries(Object.entries(this.desk.composers()).filter(([key, { pressed }]) => pressed !== "same" || !has.has(key)))
    for (const { key, pressed, to } of Object.values(composers)) {
      if (pressed !== "changed" || this.told.has(key) || !went.has(key)) continue
      this.told.add(key)
      toast("The first version was sent", { id: "mail-send-" + key, description: `${to[0] ? to[0] + ". " : ""}What you’ve changed since is still here`, duration: 12_000, action: undefined })
    }
    return composers
  }

  retire(account: string) {
    const gone = [...this.parked].filter(([, composer]) => composer.account === account)
    for (const [key] of gone) this.parked.delete(key)
    this.changed = this.changed.filter((composer) => composer.account !== account)
  }

  /** The reply saved as this draft, or from this message, is over. */
  replied(account: string, draft?: string, over?: string) {
    for (const [key, composer] of this.parked) if (key === over || (draft && composer.account === account && composer.draft === draft)) this.parked.delete(key)
  }

  /** Brings the parked ones back as Gmail has them now. One that's gone from there was sent or thrown away; one that can't be read stays for next time. */
  async rejoin() {
    const session = this.desk.session()
    if (this.reading === session) return
    this.reading = session
    for (const composer of [...this.parked.values()]) {
      const read = await this.inGmail(composer).catch(() => undefined)
      if (session !== this.desk.session()) return
      if (!read || this.parked.get(composer.key) !== composer) continue
      this.parked.delete(composer.key)
      const composers = this.desk.composers()
      // Before what he is writing by now, which stays in front of him.
      this.desk.show(read.now && !this.desk.taken(composer) ? { [composer.key]: { ...composer, ...read.now }, ...composers } : composers)
    }
    for (const composer of [...this.changed]) {
      const read = await this.inGmail(composer).catch(() => undefined)
      if (session !== this.desk.session()) return
      if (read) this.found(composer, read.now, read.message)
      else this.unread.add(composer.key)
    }
    this.reading = undefined
    if (this.unread.size || Object.keys(this.desk.composers()).length) this.desk.show(this.desk.composers())
  }

  private found(composer: Composer, now?: Partial<Composer>, message?: MailMessage) {
    this.changed = this.changed.filter((one) => one !== composer)
    const { key, draft, subject } = composer, composers = this.desk.composers()
    const current = composers[key]
    if (this.desk.saving(key) || !current || current.account !== composer.account || current.draft !== draft || current.other?.review !== null) return
    if (now) {
      const standalone = current.kind === "new"
      const sameReply = !standalone && current.other.version === undefined && current.thread && now.base && now.base === current.base && now.opened && current.to.length === 1 && now.to?.length === 1 && current.to[0] === now.to[0] &&
        !current.cc.length && !current.bcc.length && !now.cc?.length && !now.bcc?.length && !current.kept && !now.kept && !current.files
      const upload = standalone ? message?.standalone_key : sourceKey(message, now.kept?.length)
      const change = sameReply ? { opened: now.opened, other: undefined } : { other: { text: now.text, review: now, upload } }
      this.desk.show({ ...composers, [key]: { ...current, ...change } })
      return
    }
    if (current.kept || (current.thread && current.files)) return this.desk.show({ ...composers, [key]: { ...current, other: { review: null, missing: true } } })
    if (!composer.thread) return
    this.desk.show({ ...composers, [key]: { ...current, draft: undefined, other: undefined, saved: undefined } })
    toast("Gmail no longer has this draft", { id: "mail-draft-" + key, description: `“${subject}” may have been sent from somewhere else`, duration: 12_000 })
  }

  resume(composer: Composer, message: MailMessage, thread: MailThread) {
    if (composer.shut) this.desk.show({ ...this.desk.composers(), [composer.key]: { ...composer, shut: undefined } })
    if (composer.other?.review !== null || !reviewed(message)) return
    const session = this.desk.session()
    void this.asSaved(composer, message, thread.subject).then((now) => {
      if (session === this.desk.session()) this.found(composer, { ...now, base: savedDraft(thread) === composer.draft ? thread.saved : undefined }, message)
    }, () => {})
  }

  /** What Gmail's draft of it says now, or nothing when it has none. Throws when that can't be told. */
  private async inGmail(composer: Composer): Promise<{ now?: Partial<Composer>; message?: MailMessage }> {
    for (const last of [false, true]) {
      // Gmail can take a moment to list one he has just saved.
      if (last) await new Promise((resolve) => setTimeout(resolve, 3_000))
      const { places, more } = composer.thread ? { places: [composer.thread], more: false } : await this.desk.places(composer)
      for (const place of places) {
        const thread = await this.desk.thread(composer.account, place, last)
        if (thread && (thread.account !== composer.account || thread.id !== place)) throw new Error("Wrong draft")
        const message = thread?.messages.find((one) => one.draft === composer.draft)
        if (message) return { message, now: { ...await this.asSaved(composer, message, thread!.subject), ...(composer.thread && thread!.saved !== undefined && savedDraft(thread!) === composer.draft && { base: thread!.saved }) } }
        if (!thread || thread.messages.some((one) => one.draft === "")) throw new Error("Gmail didn't say")
      }
      if (more) throw new Error("Gmail didn't list all drafts")
    }
    return {}
  }

  private async asSaved(composer: Composer, message: MailMessage, subject: string): Promise<Partial<Composer>> {
    const whole = message.more ? await this.desk.body(composer.account, message.id) : message
    if (whole.id !== message.id || !reviewed(whole) || !whole.labels.includes("DRAFT")) throw new Error("Gmail didn't return the whole draft")
    const text = whole.text ?? (whole.html ? (await import("@/lib/mail-html")).mailText(whole.html) : "")
    const plain = (words: string) => words.replace(/\s+/g, " ").trim()
    const files = whole.files
    return {
      text: plain(text) === plain(composer.text) ? composer.text : text, to: whole.to.map((one) => one.email), cc: whole.cc.map((one) => one.email),
      bcc: whole.bcc?.map((one) => one.email) ?? [], ...((composer.kind === "new" || !composer.thread) && { subject }),
      opened: whole.id, files: undefined, kept: files.length ? files : undefined,
    }
  }
}

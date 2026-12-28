import { toast } from "sonner"
import type { MailAnswer, MailCompose, MailFile, MailMessage, MailOut, MailRequest, MailThread } from "@/lib/mail"
import { newKey, savedDraft, written } from "@/lib/mail-compose"
import type { Words } from "./words"

/** A file on a message he's writing. With a `key` it's ready to send. */
export interface ComposerFile {
  id: string
  name: string
  mime: string
  size: number
  key?: string
  file?: File
  /** The Mac's name for the upload under way, and how many bytes have gone. */
  request?: string
  sent?: number
  error?: string
}

export const shownRevision = (message: MailMessage) =>
  message.more || message.hidden || message.clipped || message.inline || (message.text === undefined && message.html === undefined) ? undefined : message.id

export const sourceRecipients = (message: MailMessage) => ({
  id: message.id, reviewed: true, cc: message.cc.map((one) => one.email),
  people: { to: message.to.map((one) => one.email), bcc: message.bcc?.map((one) => one.email) ?? [] },
})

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
  forward?: string
  draft?: string
  opened?: string
  discardRevision?: string
  discardOnly?: { draft: string; opened: string }
  reviewed?: string | null
  sourceRecipients?: { id: string; reviewed?: boolean; cc?: MailCompose["opened_cc"]; people?: MailCompose["opened_people"] }
  sourceFiles?: { id: string; count: number; original?: MailCompose["opened_uploads"] }
  cleared?: boolean
  files?: ComposerFile[]
  filesOnly?: boolean
  removedUploads?: boolean
  /** The files its Gmail draft already has, which go with it as they are. Nothing can be added to them. */
  kept?: MailFile[]
  keptProof?: string
  /** What he had written before Remy's words took its place. */
  before?: string
  /** Addresses he is part way through typing. */
  fragment?: "clean" | "sent"
  typing?: { to?: string; cc?: string; bcc?: string }
  /** What he has typed for Remy's draft to say. */
  note?: string
  /** He pressed Send on it and the window closed before anyone said it arrived, so its key may be spent: `same` while his words are still the ones he sent. */
  pressed?: "same" | "changed"
  pressedTo?: string
  saved?: "saving" | "saved" | "failed"
  /** The version of the conversation's reply these words build on, 0 when there was none. */
  base?: number
  /** He has since saved this reply somewhere else, and picks between the two. No `text` when only Gmail can show it; no `version` when it was typed on this Mac. */
  other?: { version?: number; text?: string; draft?: string; fresh?: boolean }
  /** Changed since it was last saved to Gmail. */
  touched?: boolean
  /** Remy is writing it. */
  drafting?: boolean
  trouble?: string
  /** Closed, but Gmail hasn't got it yet, so his words stay here. */
  shut?: boolean
  /** Shown as the centred card rather than under a conversation. */
  card?: boolean
}

export const missingFile = "Remove this file or attach it again"

export function withoutKept({ kept, files }: Composer) {
  if (!kept) return {}
  const missing = kept.length ? kept : [{ name: "Gmail attachment", mime: "", size: 0 }]
  return { kept: undefined, files: [...files ?? [], ...missing.map(({ name, mime, size }) => ({ id: newKey(), name, mime, size: size ?? 0, error: missingFile }))] }
}

type Unsent = Omit<Composer, "touched"> & { touched?: boolean | Composer["fragment"] }

/** What a message opens with next time: his words, without what only this page can go on with. */
function unsentOf({ filesOnly: _only, fragment, reviewed, pressedTo: _to, sourceRecipients: _source, sourceFiles: _files, discardOnly: _prior, keptProof: _kept, drafting: _, trouble: __, shut: ___, cleared: ____, ...composer }: Composer, pressed: boolean): Unsent | undefined {
  if (!written(composer) && !composer.note && !composer.draft && !Object.values(composer.typing ?? {}).some(Boolean)) return
  const saved = composer.saved === "saved" && !composer.touched
  const clean = fragment === "clean" && composer.saved === "saved"
  const sent = fragment === "sent" && !composer.draft && !composer.pressed
  const touched = !pressed && (clean || sent) ? fragment : true
  return {
    ...composer, ...(!saved && { saved: undefined, touched, ...((reviewed || _source?.id) && { opened: reviewed || _source?.id }) }), ...(pressed && { pressed: "same" }),
    ...(composer.files && { files: composer.files.map(({ id, name, mime, size, key, error }) => ({ id, name, mime, size, ...(key ? { key } : { error: error === missingFile ? error : "Remy closed before it was attached" }) })) }),
  }
}

function payload(value?: Unsent) {
  return JSON.stringify(value, (_, part) => {
    if (!part || typeof part !== "object" || Array.isArray(part)) return part
    return Object.fromEntries(Object.keys(part).sort().map((key) => [key, part[key]]))
  })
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
  resume(account: string, thread: string, resume: Extract<MailRequest, { type: "mail.thread" }>["resume"]): Promise<Extract<MailAnswer, { type: "mail.thread" }>>
  body(account: string, id: string): Promise<MailMessage>
  /** Conversations in Drafts a new message may be. */
  places(composer: Composer): Promise<string[]>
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
    const waiting = this.desk.waiting()
    const all = this.words().all<Unsent>("mail:").map(([key, { touched, ...composer }]): [string, Composer] => {
      if (touched === "clean" || touched === "sent") return [key, { ...composer, touched: true, fragment: touched, ...(touched === "clean" && { saved: "saved" }) }]
      return [key, { ...composer, touched }]
    })
    this.kept = new Map(all)
    this.parked.clear()
    this.changed = []
    this.unread.clear()
    const back: Record<string, Composer> = {}
    for (const [key, composer] of all) {
      if (mine[key] || waiting.has(key)) continue
      const { draft, saved, touched, pressed, thread, card } = composer
      if (draft !== undefined && saved === "saved" && !touched && !pressed) {
        this.parked.set(key, composer)
        continue
      }
      back[key] = composer
      if (draft !== undefined && composer.kind !== "new" && thread && !card && !pressed) this.changed.push(composer)
    }
    return back
  }

  /** Writes down what changed in the messages he hasn't sent, and in those nobody has said arrived. */
  keep() {
    const now = new Map(Object.entries(this.desk.composers())), waiting = this.desk.waiting()
    for (const [key, from] of waiting) if (from) now.set(key, from)
    for (const [key, composer] of this.parked) now.set(key, composer)
    for (const [key, composer] of now) {
      if (this.kept.get(key) === composer) continue
      const words = this.words(), place = "mail:" + key
      const before = words.get<Unsent>(place), next = unsentOf(composer, waiting.has(key))
      if (before?.text !== next?.text || payload(before) !== payload(next)) words.set(place, next)
    }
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
    for (const [key, composer] of this.parked) if (composer.account === account) this.parked.delete(key)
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
      if (read || composer.opened) this.found(composer, read)
      else this.unread.add(composer.key)
    }
    this.reading = undefined
    if (this.unread.size || Object.keys(this.desk.composers()).length) this.desk.show(this.desk.composers())
  }

  private found(composer: Composer, read?: { now?: Partial<Composer> }) {
    this.changed = this.changed.filter((one) => one !== composer)
    const { key, draft, subject } = composer, composers = this.desk.composers()
    const current = composers[key]
    if (!current || this.desk.saving(key) || current.draft !== draft || current.account !== composer.account || current.thread !== composer.thread
      || current.opened !== composer.opened || current.base !== composer.base || current.pressed || current.reviewed !== undefined) return
    if (!read || read.now) {
      if (!composer.opened || current.other) return
      const source = read?.now
      const verified = source?.reviewed === composer.opened && source.base === composer.base && source.sourceRecipients?.id === composer.opened
      const proof = verified ? { sourceRecipients: source.sourceRecipients, sourceFiles: source.sourceFiles } : { other: { version: 0 }, shut: undefined }
      this.desk.show({ ...composers, [key]: { ...current, ...proof } })
      return
    }
    const missing = current.kind === "reply" || current.kind === "all"
      ? { ...withoutKept(current), other: { version: 0 }, base: undefined, opened: undefined, reviewed: undefined, sourceRecipients: undefined, sourceFiles: undefined, discardRevision: undefined, shut: undefined }
      : {}
    this.desk.show({ ...composers, [key]: { ...current, draft: undefined, saved: undefined, ...missing } })
    toast("Gmail no longer has this draft", { id: "mail-draft-" + key, description: `“${subject}” may have been sent from somewhere else`, duration: 12_000 })
  }

  /** What Gmail's draft of it says now, or nothing when it has none. Throws when that can't be told. */
  private async inGmail(composer: Composer): Promise<{ now?: Partial<Composer> }> {
    for (const last of [false, true]) {
      // Gmail can take a moment to list one he has just saved.
      if (last) await new Promise((resolve) => setTimeout(resolve, 3_000))
      for (const place of composer.thread ? [composer.thread] : await this.desk.places(composer)) {
        const { account, key, opened, draft, base } = composer
        const resumed = opened && draft && composer.files && !composer.kept && composer.touched && composer.thread
          ? await this.desk.resume(account, place, { key, opened, draft, base }) : undefined
        const thread = resumed ? resumed.thread : await this.desk.thread(account, place, last)
        if (thread && (thread.account !== composer.account || thread.id !== place)) throw new Error("Check the conversation")
        const message = thread?.messages.find((one) => one.draft === composer.draft)
        if (message && thread) {
          const now = await this.asSaved(composer, message, thread.subject)
          if (composer.thread && thread.saved !== undefined && savedDraft(thread) === draft) now.base = thread.saved
          if (resumed && (now.kept?.length || resumed.uploads)) {
            const proof = resumed.uploads
            if (!proof || proof.id !== opened || proof.count !== now.kept?.length || !proof.count || !/^[a-f0-9]{64}$/.test(proof.original)) throw new Error("Check the draft files")
            now.sourceFiles = proof
          }
          return { now }
        }
        if (!thread || thread.messages.some((one) => one.draft === "")) throw new Error("Gmail didn't say")
      }
    }
    return {}
  }

  private async asSaved(composer: Composer, message: MailMessage, subject: string): Promise<Partial<Composer>> {
    const whole = message.more ? await this.desk.body(composer.account, message.id) : message
    if (whole.id !== message.id || whole.more || whole.clipped) throw new Error("Gmail didn’t return the full draft")
    const text = whole.text ?? (whole.html ? (await import("@/lib/mail-html")).mailText(whole.html) : "")
    const plain = (words: string) => words.replace(/\s+/g, " ").trim()
    const files = whole.files
    const reply = composer.kind === "reply" || composer.kind === "all"
    const changed = reply && whole.id !== (composer.discardRevision ?? composer.opened)
    const revision = whole.id === message.id && !message.hidden && (!whole.draft || whole.draft === composer.draft) ? shownRevision(whole) : undefined
    return {
      ...(reply && { opened: undefined, reviewed: whole.html ? null : revision ?? null, sourceFiles: undefined, sourceRecipients: revision && !whole.html ? sourceRecipients(whole) : undefined, discardRevision: revision, base: undefined }),
      text: !changed && plain(text) === plain(composer.text) ? composer.text : text, to: whole.to.map((one) => one.email), cc: whole.cc.map((one) => one.email),
      bcc: whole.bcc?.map((one) => one.email) ?? (changed || composer.kind === "new" ? [] : composer.bcc), ...(composer.kind === "new" && { opened: message.id, subject }),
      ...(((composer.kind === "new" && composer.opened !== message.id) || (reply && files.length) || files.length !== (composer.files ?? composer.kept ?? []).length) && { files: undefined, kept: files.length ? files : undefined }),
    }
  }
}

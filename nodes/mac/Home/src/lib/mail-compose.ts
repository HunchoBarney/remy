import type { Composer, MailDesk } from "@/bridge/mail"
import type { MailAddress, MailCompose, MailMessage, MailOut, MailThread, MailUpload } from "./mail"

const ADDRESS = /^[^\s@<>,;"]+@(?:[\p{L}\p{N}](?:[\p{L}\p{N}-]*[\p{L}\p{N}])?\.)+[\p{L}]{2,}$/u
export const isAddress = (value: string) => ADDRESS.test(value.trim())
export const sameAddress = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase()

/** The addresses in what he typed or pasted: names, commas, semicolons and line breaks between them included. */
export function readAddresses(text: string): { found: string[]; rest: string } {
  const found: string[] = []
  let rest = ""
  for (const part of text.split(/[,;\n]+/)) {
    const inside = /<([^<>]+)>\s*$/.exec(part)?.[1] ?? part
    const words = inside.trim().split(/\s+/).filter(Boolean)
    if (words.length && words.every(isAddress)) found.push(...words)
    else rest += (rest && part.trim() ? ", " : "") + part.trim()
  }
  return { found, rest }
}

const once = (people: MailAddress[], without: string[] = []) => {
  const seen = new Set(without.map((one) => one.trim().toLowerCase()))
  return people.map((person) => person.email.trim()).filter((email) => {
    const key = email.toLowerCase()
    return email !== "" && !seen.has(key) && Boolean(seen.add(key))
  })
}

/** The message a reply answers when he doesn't pick one: the last that was really sent. */
export const lastWritten = (thread: MailThread) => thread.messages.filter((message) => message.draft === undefined).at(-1)

/** Who a reply goes to. Never to himself, unless it's a note he wrote to himself. */
export function replyPeople(message: MailMessage, all: boolean, mine: string[]): { to: string[]; cc: string[] } {
  const wrote = message.from.you === true || mine.some((address) => sameAddress(address, message.from.email))
  const first = wrote ? message.to : message.reply_to?.length ? message.reply_to : [message.from]
  const to = once(first, mine)
  if (!to.length) to.push(...once(wrote ? message.to : [message.from]))
  if (!all) return { to: wrote ? to : to.slice(0, message.reply_to?.length || 1), cc: [] }
  const others = once([...(wrote ? [] : message.to), ...message.cc], [...mine, ...to])
  return { to, cc: others }
}

export const replySubject = (subject: string) => /^\s*re\s*:/i.test(subject) ? subject : "Re: " + subject
export const forwardSubject = (subject: string) => /^\s*fwd?\s*:/i.test(subject) ? subject : "Fwd: " + subject

export const newKey = () => crypto.randomUUID()

/** The draft in a conversation that is the reply its `saved` is about: the one the brain names, or else the only one. */
export const savedDraft = ({ messages, saved_draft: named }: MailThread) => {
  const drafts = messages.filter((message) => message.draft !== undefined)
  if (named && drafts.some((message) => message.draft === named)) return named
  return drafts.length === 1 ? drafts[0].draft || undefined : undefined
}

/** The draft Reply goes on with: the one Home shows, or else the last. */
export const lastDraft = (thread: MailThread) => {
  const drafts = thread.messages.filter((message) => message.draft)
  return drafts.find((message) => message.draft === savedDraft(thread)) ?? drafts.at(-1)
}

/** Whether its Gmail draft has words from somewhere else that he hasn't turned down, so it isn't this one's to delete. */
export const theirs = ({ other }: Composer) => other?.version !== undefined

/** A message with the addresses he had typed but not yet entered. */
export function withTyped(composer: Composer): Composer {
  const { typing, to, cc, bcc } = composer
  const more = (had: string[], text = "") => readAddresses(text).found.filter((email) => !had.some((one) => sameAddress(one, email)))
  const found = { to: more(to, typing?.to), cc: more(cc, typing?.cc), bcc: more(bcc, typing?.bcc) }
  if (!found.to.length && !found.cc.length && !found.bcc.length) return composer
  return { ...composer, to: [...to, ...found.to], cc: [...cc, ...found.cc], bcc: [...bcc, ...found.bcc], typing: undefined, touched: true }
}

/** Gmail's limit for everything attached to one message. */
export const FILES_MAX = 20 * 1024 * 1024
const uploaded = (composer: Composer): MailUpload[] => (composer.files ?? []).flatMap(({ key, name, mime, size }) => key ? [{ key, name: name.slice(0, 255), mime, size }] : [])
export const filesOf = (files: MailUpload[] = []) => files.map((file) => ({ ...file, id: newKey() }))
export const uploading = (composer: Composer) => (composer.files ?? []).some((file) => !file.key && !file.error)

const changed = (source: string[], proposed: string[]) => source.length !== proposed.length || source.some((one, i) => !sameAddress(one, proposed[i]))

export const recipientEdit = (source: Composer["sourceRecipients"], { to, cc = [], bcc = [] }: Pick<MailCompose, "to" | "cc" | "bcc">) => {
  if (!source) return {}
  const copies = source.cc !== undefined && (typeof source.cc === "string" || changed(source.cc, cc))
  const people = source.people && (typeof source.people === "string" || changed(source.people.to, to) || changed(source.people.bcc, bcc))
  return { ...((copies || people) && { opened: source.id }), ...(copies && { opened_cc: source.cc }), ...(people && { opened_people: source.people }) }
}

type Recipients = Pick<MailCompose, "to" | "cc" | "bcc">

export function replyRecipients({ to, cc, bcc }: Recipients) {
  const seen = new Set<string>()
  const take = (list: string[] = []) => list.map((one) => one.trim()).filter((one) => one !== "" && !seen.has(one) && Boolean(seen.add(one)))
  return { to: take(to), cc: take(cc), bcc: take(bcc) }
}

export function changesRecipients(composer: Composer, change: Partial<Recipients>) {
  const before = replyRecipients(composer)
  const after = replyRecipients({ ...composer, ...change })
  if (changed(before.to, after.to) || changed(before.cc, after.cc) || changed(before.bcc, after.bcc)) return true
  const source = composer.sourceRecipients
  return source?.reviewed === true && !!recipientEdit(source, before).opened
}

export const fileEdit = (source: Composer["sourceFiles"], files?: MailUpload[]) => {
  if (!source || !files) return {}
  const { id, count, original } = source
  const changed = typeof original === "string" || original?.some((one, i) => {
    const file = files[i]
    return !file || one.key !== file.key || one.name !== file.name || one.size !== file.size || one.mime !== file.mime
  })
  return !original || changed || files.length !== count ? { opened: id, opened_files: count, ...(original && { opened_uploads: original }), files } : {}
}

const snapshot = (value: MailCompose | MailOut) => JSON.stringify(value, (_, part) =>
  part && typeof part === "object" && !Array.isArray(part) ? Object.fromEntries(Object.keys(part).sort().map((key) => [key, part[key]])) : part)

export class HeldReplies {
  private acknowledged = new WeakSet<MailOut>()

  duringUndo(out: MailOut, desk: Pick<MailDesk, "subscribe" | "snapshot">) {
    if (out.state !== "held" || out.more || !out.compose?.opened || out.compose.opened_people !== undefined || out.compose.opened_cc !== undefined) return
    let last = out
    let receipt: MailCompose | undefined
    const stop = desk.subscribe(() => {
      const current = desk.snapshot().outbox.find((one) => one.key === out.key)
      if (!current) return stop()
      if (current === last) return
      last = current
      if (this.identical(out, current)) return
      receipt = this.take(out, current) === current ? current.compose : undefined
      if (!receipt) stop()
    })
    return {
      finish: () => { stop(); return true },
      get receipt() { return receipt },
    }
  }

  private identical(item: MailOut, other: MailOut) {
    return snapshot(item) === snapshot(other)
  }

  take(item: MailOut, was?: MailOut, submit?: MailCompose) {
    const mail = item.compose
    if (item.state !== "held" || item.more || !item.due || item.due <= Date.now() || !mail) return item
    if (submit && submit.key === item.key) {
      const { opened, opened_people, opened_cc, ...proposal } = mail
      if (item.account === submit.account && item.thread === submit.thread && submit.thread && !submit.forward
        && submit.draft && submit.base && submit.shown?.length && opened && !submit.opened
        && opened_people && typeof opened_people === "object" && opened_people.to.length === 1 && !opened_people.bcc.length
        && Array.isArray(opened_cc) && !opened_cc.length
        && snapshot(proposal) === snapshot(submit)) this.acknowledged.add(item)
      return item
    }
    if (!was?.compose || !this.acknowledged.has(was)) return item
    const compose = mail.opened_people === undefined && mail.opened_cc === undefined
      ? { ...was.compose, opened_people: undefined, opened_cc: undefined } : was.compose
    return this.identical(item, { ...was, compose }) ? was : item
  }
}

export function restoredComposer(compose: MailCompose, key: string, from: Composer | undefined, copy: boolean, review: boolean) {
  if (copy) compose = { ...compose, draft: undefined, opened: undefined, draft_files: undefined, opened_cc: undefined, opened_people: undefined, opened_uploads: undefined, opened_files: undefined, opened_kept: undefined, updated_from: undefined, base: undefined }
  const composer: Composer = from ? { ...from, key, opened: compose.opened ?? from.opened, shown: compose.shown ?? from.shown, draft: compose.draft ?? from.draft, saved: undefined, touched: true, shut: undefined, pressed: undefined } : composerOf(compose, key)
  if (copy && review) composer.touched = false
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
  return composer
}

export function forReview(composer: Composer, key: string) {
  const source = composer.sourceRecipients
  const versioned = source && composer.base !== undefined && !composer.opened && !composer.reviewed && !source.reviewed
    && Array.isArray(composer.sourceFiles?.original) && composer.sourceFiles.id === source.id
  const compose = composeOf(versioned && source ? { ...composer, key, sourceRecipients: { ...source, people: undefined } } : { ...composer, key })
  if (composer.kind === "new" && composer.thread) delete compose.thread
  return compose
}

export const composeOf = (composer: Composer): MailCompose =>
  messageOf(composer.kind === "reply" || composer.kind === "all" ? {
    ...composer, ...replyRecipients(composer), subject: composer.subject.replace(/[\p{Cc}]+/gu, " ").trim().slice(0, 900).trimEnd(),
  } : composer)

const messageOf = (composer: Composer): MailCompose => ({
  key: composer.key, account: composer.account, to: composer.to, subject: composer.subject, text: composer.text,
  ...(composer.cc.length && { cc: composer.cc }), ...(composer.bcc.length && { bcc: composer.bcc }),
  ...(composer.kind !== "new" && composer.thread && { thread: composer.thread, ...(composer.base !== undefined && { base: composer.base }) }),
  ...(composer.forward && { forward: composer.forward }), ...(composer.draft && { draft: composer.draft }), ...(composer.draft && (composer.opened || composer.reviewed) && { opened: composer.opened ?? composer.reviewed ?? undefined }),
  ...(composer.kind !== "new" && composer.draft && composer.thread && recipientEdit(composer.sourceRecipients, composer)),
  ...(composer.kind !== "new" && composer.draft && composer.thread && fileEdit(composer.sourceFiles, composer.files?.every((file) => file.key) ? uploaded(composer) : undefined)),
  ...(uploaded(composer).length && { files: uploaded(composer) }), ...(composer.kept && composer.draft && { draft_files: true as const,
    ...(composer.thread && composer.kind !== "new" && { opened_kept: composer.kept.length ? composer.kept : composer.keptProof ?? [],
      opened: composer.opened ?? composer.reviewed ?? composer.sourceRecipients?.id }),
  }),
})

/** His words back on screen from what the brain still holds of them. */
export const composerOf = (compose: MailCompose, key: string): Composer => ({
  key, account: compose.account, kind: compose.forward ? "forward" : compose.thread ? "reply" : "new", to: compose.to, cc: compose.cc ?? [], bcc: compose.bcc ?? [],
  subject: compose.subject, text: compose.text, thread: compose.thread, shown: compose.shown, forward: compose.forward, draft: compose.draft, opened: compose.opened, card: !compose.thread, touched: true, files: filesOf(compose.files), ...(compose.draft_files && { kept: Array.isArray(compose.opened_kept) ? compose.opened_kept : [], ...(typeof compose.opened_kept === "string" && { keptProof: compose.opened_kept }) }),
})

/** Whether there's anything in it worth keeping. */
export const written = (composer: Composer) => composer.text.trim() !== "" || Boolean(composer.files?.length || composer.kept) || (composer.kind === "new" && (composer.subject.trim() !== "" || composer.to.length + composer.cc.length + composer.bcc.length > 0))
export const ready = (composer: Composer) => composer.to.length > 0 && (composer.files ?? []).every((file) => file.key) && (composer.kind === "forward" || Boolean(composer.files?.length || composer.kept) || composer.text.trim() !== "")

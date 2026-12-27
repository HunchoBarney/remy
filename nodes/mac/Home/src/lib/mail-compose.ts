import type { Composer } from "@/bridge/mail"
import { CHECK_REPLY, type MailAddress, type MailCompose, type MailMessage, type MailThread, type MailUpload } from "./mail"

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
export const theirs = ({ other }: Composer) => other?.version !== undefined || other?.review !== undefined

export const additional = (value: string[], emails: string[]) => emails.filter((email, i) => !value.some((one) => sameAddress(one, email)) && emails.findIndex((one) => sameAddress(one, email)) === i)

let order = 0
export const capture = (ids?: string[]) => ids && { ids, order: ++order }

function apply(next: Composer, review: Composer["saveShown"]) {
  if (review && review.order > (next.saveShown?.order ?? 0)) {
    next.saveShown = review
    delete next.reviewRequired
    if (next.trouble === CHECK_REPLY) delete next.trouble
  }
}

/** A message with the addresses he had typed but not yet entered. */
export function withTyped(composer: Composer): Composer {
  const { typing, to, cc, bcc } = composer
  const more = (had: string[], text = "") => additional(had, readAddresses(text).found)
  const found = { to: more(to, typing?.to), cc: more(cc, typing?.cc), bcc: more(bcc, typing?.bcc) }
  if (!found.to.length && !found.cc.length && !found.bcc.length) return composer
  return { ...composer, to: [...to, ...found.to], cc: [...cc, ...found.cc], bcc: [...bcc, ...found.bcc], typing: undefined, touched: true }
}

/** Gmail's limit for everything attached to one message. */
export const FILES_MAX = 20 * 1024 * 1024
const uploaded = (composer: Composer): MailUpload[] => (composer.files ?? []).flatMap(({ key, name, mime, size }) => key ? [{ key, name, mime, size }] : [])
export const filesOf = (files: MailUpload[] = []) => files.map((file) => ({ ...file, id: newKey() }))
export const uploading = (composer: Composer) => (composer.files ?? []).some((file) => !file.key && !file.error)

export const composeOf = (composer: Composer): MailCompose => ({
  key: composer.key, account: composer.account, to: composer.to, subject: composer.subject, text: composer.text,
  ...(composer.cc.length && { cc: composer.cc }), ...(composer.bcc.length && { bcc: composer.bcc }),
  ...(composer.kind !== "new" && composer.thread && { thread: composer.thread, ...(composer.base !== undefined && { base: composer.base }) }), ...(composer.forward && { forward: composer.forward }), ...(composer.draft && { draft: composer.draft }),
  ...(composer.draft && composer.opened && { opened: composer.opened }),
  ...(uploaded(composer).length && { files: uploaded(composer) }), ...(composer.kept && composer.draft && { draft_files: true as const, draft_evidence: composer.kept.length ? composer.kept : composer.evidence }),
})

/** His words back on screen from what the brain still holds of them. */
export const composerOf = (compose: MailCompose, key: string): Composer => ({
  key, account: compose.account, kind: compose.forward ? "forward" : compose.thread ? "reply" : "new", to: compose.to, cc: compose.cc ?? [], bcc: compose.bcc ?? [],
  subject: compose.subject, text: compose.text, thread: compose.thread, shown: compose.shown, forward: compose.forward, draft: compose.draft, opened: compose.opened, base: compose.base, card: !compose.thread, touched: true, ...(compose.files && { files: filesOf(compose.files) }), ...(compose.draft_files && { kept: Array.isArray(compose.draft_evidence) ? compose.draft_evidence : [], evidence: typeof compose.draft_evidence === "string" ? compose.draft_evidence : undefined }),
})

export const sourceKey = (message: MailMessage | undefined, files?: number) => files ? message?.upload_key : message?.plain_key

export const reviewed = (message: MailMessage) => !!message.id && !message.more && !message.hidden && !message.clipped && !message.labels.includes("TRASH") && (message.text !== undefined || message.html !== undefined)

function recipients({ to, cc, bcc }: Composer) {
  const seen = new Set<string>()
  const address = (value: string) => (/<([^<>]*)>\s*$/.exec(value)?.[1] ?? value.replace(/^[^":]*:/, "")).trim()
  return JSON.stringify([to, cc, bcc].map((field) => field.map(address)
    .filter((email) => email && !seen.has(email) && seen.add(email)))).toLowerCase()
}

export function edited(was: Composer | undefined, change: Partial<Composer>, viewed?: () => string[] | undefined): Composer {
  const next = { ...was, ...change, ...(was?.pressed && change.touched && { pressed: "changed" }) } as Composer
  if (viewed && was?.thread && was.kind !== "new" && (was.files || was.kept)) {
    if (next.typing !== was.typing) {
      const typed = withTyped(next)
      if (typed === next) delete next.typedShown
      else if (recipients(typed) !== recipients(withTyped(was))) next.typedShown = capture(viewed() ?? [])
    }
    if (change.files && was.trouble === CHECK_REPLY) next.trouble = CHECK_REPLY
    if (change.touched) {
      const people = recipients(next), changed = people !== recipients(was)
      if (changed && people === recipients(withTyped(was))) apply(next, was.typedShown)
      else if (changed || next.text !== was.text || change.opened && was.other?.review) apply(next, capture(viewed() ?? []))
      else if (change.to || change.cc || change.bcc) next.touched = was.touched
      else if (change.files && uploaded(next).length < uploaded(was).length) apply(next, capture(viewed()))
      else if (change.files) apply(next, was.files?.[change.files.findIndex((file) => file.key && !was.files?.includes(file))]?.review)
    }
  }
  if (written(next)) delete next.cleared
  else if (was && change.touched && written(was)) next.cleared = true
  return next
}

/** Whether there's anything in it worth keeping. */
export const written = (composer: Composer) => composer.text.trim() !== "" || Boolean(composer.files?.length || composer.kept || (composer.draft && (composer.cc.length || composer.bcc.length))) || (composer.kind === "new" && (composer.subject.trim() !== "" || composer.to.length > 0))
export const ready = (composer: Composer) => composer.to.length > 0 && (composer.files ?? []).every((file) => file.key) && (composer.kind === "forward" || Boolean(composer.files?.length || composer.kept) || composer.text.trim() !== "")

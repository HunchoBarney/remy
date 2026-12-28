import { toast } from "sonner"
import { openMail, type MailThread } from "@/lib/mail"
import type { MailAnswer, MailCompose, MailFileIn, MailFileOut, MailOut, MailRequest } from "@/lib/mail"

export type Said = MailAnswer | MailFileIn
export type Asking = MailRequest | Exclude<MailFileOut, { type: "mail.attach.stop" }>
export type Answer<T extends Said["type"]> = Extract<Said, { type: T }>
export type Ask = Asking extends infer R ? (R extends { id: string } ? Omit<R, "id"> : never) : never

/** offline and timeout: nobody answered. answer: Gmail or Remy said no. gone: he signed out or removed the mailbox, so nothing shows. */
export class MailError extends Error {
  constructor(message: string, readonly kind: "offline" | "timeout" | "answer" | "gone") { super(message) }
}

const SECOND = 1_000
export const WAIT: Record<Asking["type"], number> = {
  "mail.accounts": 45 * SECOND, "mail.list": 45 * SECOND, "mail.thread": 45 * SECOND, "mail.body": 45 * SECOND, "mail.file": 60 * SECOND,
  "mail.prepare": 15 * SECOND, "mail.commit": 20 * SECOND,
  "mail.change": 30 * SECOND, "mail.send": 20 * SECOND, "mail.unsend": 15 * SECOND, "mail.outbox": 15 * SECOND, "mail.outbox.clear": 15 * SECOND, "mail.outbox.item": 15 * SECOND,
  "mail.draft.save": 30 * SECOND, "mail.draft.discard": 30 * SECOND, "mail.upload": 30 * SECOND, "mail.help": 90 * SECOND,
  "mail.attach": 60 * SECOND, "mail.save": 600 * SECOND,
}
/** Once a file is on its way the Mac says how it ends, after 15 minutes at most. */
export const UPLOAD = 16 * 60 * SECOND
/** What does no harm asked twice, so it's given up as soon as the connection drops. */
export const AGAIN = new Set<Asking["type"]>(["mail.prepare", "mail.accounts", "mail.list", "mail.thread", "mail.body", "mail.file", "mail.outbox", "mail.draft.save", "mail.draft.discard"])
export interface Pending { account?: string; again: boolean; wait(ms?: number): void; take(message: Said): boolean; done(): void; fail(error: MailError): void; timer?: ReturnType<typeof setTimeout> }

const snapshot = (item: MailOut | MailCompose) => JSON.stringify(item, (_, value) => value && typeof value === "object" && !Array.isArray(value)
  ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, value[key]])) : value)

export type LocalSend = MailOut & { resume?: boolean; previous?: MailOut }
export type Checking = { previous?: MailOut; abbreviated: boolean | "reading" }

export function holding(compose: MailCompose, hold: number, resume = false, previous?: MailOut): LocalSend {
  const at = Date.now()
  return { key: compose.key, account: compose.account, state: "held", to: [...compose.to, ...compose.cc ?? [], ...compose.bcc ?? []],
    subject: compose.subject, thread: compose.thread, at, due: at + hold, compose, ...(resume && { resume }), ...(previous && { previous }) }
}

export function failedSend(out: LocalSend, check: Checking, error: string): LocalSend {
  const { previous } = check
  if (previous && check.abbreviated) return { ...previous, previous, more: true, error: "Check this message again before sending." }
  return { ...out, state: previous?.state === "unsure" ? "unsure" : "failed", due: undefined, error }
}

const receipt = (out: LocalSend) => out.more && out.previous ? { ...out.previous, more: true as const } : out

function matches(full: MailOut, row: MailOut) {
  full = receipt(full)
  row = receipt(row)
  const compact: MailOut = { ...full, more: true, draft: row.draft === undefined ? undefined : full.compose?.draft, compose: undefined }
  return row.more ? snapshot(compact) === snapshot({ ...row, compose: undefined }) : snapshot(full) === snapshot(row)
}

export function refreshed(item: MailOut, was?: MailOut): MailOut {
  return item.more && was?.more && was.compose && matches(was, item) ? was : item
}

export function verifyWords(out: MailOut, item: MailOut) {
  if (out.compose && (!item.compose || snapshot(out.compose) !== snapshot(item.compose))) throw new MailError("The message changed. Review it before sending.", "answer")
}

export function checkedItem(out: MailOut, item: MailOut, current: MailOut | undefined) {
  const { compose } = item
  if (!compose || item.more || !current || !matches(item, out) || !matches(item, current) ||
    compose.key !== out.key || compose.account !== out.account || compose.thread !== out.thread) throw new MailError("Check this message again", "answer")
  return compose
}

export function unchanged(check: Checking | undefined, item: MailOut) {
  if (!check?.previous || !matches(check.previous, item)) return false
  check.abbreviated = !!item.more
  return true
}

export function cancelReview(key: string, preparing: Map<string, Checking>, local: Map<string, LocalSend>) {
  const check = preparing.get(key)
  if (!check?.previous) return
  preparing.delete(key)
  local.delete(key)
  toast.dismiss("mail-send-" + key)
  return check.abbreviated ? { ...check.previous, more: true as const } : check.previous
}

export const checkOnly = (out?: MailOut) => out?.state === "unsure" && !!out.thread && !out.compose?.forward && !out.compose?.seen && !out.compose?.shown

export async function reviewOlder(out: MailOut, words: MailCompose | Promise<MailCompose | undefined>) {
  try {
    if (await words) openMail({ account: out.account, thread: out.thread! })
  } catch (error) {
    if ((error as MailError).kind !== "gone") toast.error("Couldn’t open it", { description: (error as MailError).message })
  }
}

export async function checkSent(
  compose: MailCompose, check: Checking, row: () => MailOut | undefined, viewed: () => string[] | undefined,
  available: () => boolean, ask: Parameters<typeof sendChecked>[9], update: (items: MailOut[]) => void,
) {
  const live = row()
  const current = () => !!live && row() === live
  const id = "mail-send-" + compose.key
  toast("Checking Sent…", { id })
  const answer = await sendChecked(compose, 0, false, check, new Map(), viewed, () => {}, current, available, ask).catch(() => undefined)
  if (!current()) return
  if (answer) update(answer.items)
  if (!answer?.items.some((item) => item.key === compose.key && item.state === "sent")) {
    toast("Couldn’t confirm delivery", { id, description: "Review the conversation in Gmail before replying. Sending again could send two copies." })
  }
}

export async function reviewAgain(
  out: MailOut, local: LocalSend | undefined, reviewed: string[] | undefined, words: MailCompose | Promise<MailCompose | undefined>,
  current: () => MailOut | undefined, read: (account: string, thread: string) => Promise<MailThread | undefined>,
  send: (compose: MailCompose, check: Checking) => void | Promise<void>,
) {
  const compose = words instanceof Promise ? await words.catch((error: MailError) => {
    if (error.kind !== "gone") toast.error("Couldn’t send it", { description: error.message })
  }) : words
  if (!compose) return
  if (out.more && out.draft && !out.compose) return void toast("Review the reply before sending")
  const previous = local ? local.previous : out.more ? { ...receipt(out), draft: undefined, more: undefined, compose } : out
  const check: Checking = { previous, abbreviated: false }
  const valid = () => {
    const now = current()
    return now === out || !!now && unchanged(check, now)
  }
  if (!valid()) return
  const { thread, shown, account } = compose
  if (!reviewed && thread && shown && out.state === "failed") {
    const messages = await read(account, thread)
    if (!valid()) return
    const his = messages?.messages.filter((one) => one.labels.includes("SENT") || one.labels.includes("DRAFT")).map((one) => one.id)
    if ((messages?.seen ?? messages?.messages.map((one) => one.id))?.some((id) => !shown.includes(id) && !his?.includes(id))) return openMail({ account, thread })
  }
  return send(reviewed ? { ...compose, shown: reviewed } : compose, check)
}

export async function sendChecked(
  compose: MailCompose, hold: number, resume: boolean, check: Checking, preparing: Map<string, Checking>,
  viewed: () => string[] | undefined, replace: (next: MailCompose) => void,
  current: () => boolean, available: () => boolean, ask: <T extends Said["type"]>(message: Ask, type: T) => Promise<Answer<T>>,
) {
  if (!available()) throw new MailError("Reconnect or update Remy to send Gmail replies. Check Sent before trying again.", "answer")
  const key = compose.key, { previous } = check
  const request = { compose: structuredClone(compose), hold, ...(previous?.state === "unsure" && { retry: true as const }) }
  const still = JSON.stringify([compose, viewed()])
  preparing.set(key, check)
  try {
    const ready = await ask({ type: "mail.prepare", ...request, ...(resume && { resume: true }) }, "mail.ready")
    if (!current()) return
    const review = () => new MailError("Review the conversation again before sending.", "answer")
    const valid = () => ready.permit && available() && still === JSON.stringify([compose, viewed()])
    if (!valid()) throw review()
    for (let reads = 0; check.abbreviated; reads++) {
      if (reads >= 2) throw review()
      check.abbreviated = "reading"
      const full = await ask({ type: "mail.outbox.item", key }, "mail.outbox.item").catch(() => undefined)
      if (!current()) return
      if (!valid() || !previous || !full?.item?.compose || snapshot(full.item) !== snapshot(previous)) {
        check.abbreviated = true
        throw review()
      }
      if (check.abbreviated === "reading") check.abbreviated = false
    }
    if (ready.replacement !== undefined) {
      if (!resume || previous?.state === "unsure" || typeof ready.replacement !== "string" || !/^[a-zA-Z0-9_-]{8,100}$/.test(ready.replacement) || ready.replacement === key) throw review()
      request.compose = { ...request.compose, key: ready.replacement }
      replace(request.compose)
    }
    return ask({ type: "mail.commit", ...request, permit: ready.permit }, "mail.outbox").catch((error: MailError) => {
      if (previous && error.kind === "answer") check.abbreviated = true
      throw error
    })
  } finally { if (preparing.get(key) === check) preparing.delete(key) }
}

export function notifyOutbox(out: MailOut, desk: { takeBack(key: string): unknown; reopen(key: string): unknown }) {
  const id = "mail-send-" + out.key
  const to = out.to.length > 1 ? `${out.to[0]} +${out.to.length - 1}` : out.to[0]
  if (out.state === "held" && out.due === out.at) toast.dismiss(id)
  else if (out.state === "held") toast("Sending", { id, description: to, duration: (out.due ?? Date.now()) - Date.now(), action: { label: "Undo", onClick: () => { void desk.takeBack(out.key) } } })
  else if (out.state === "sent") toast("Sent", { id, description: to, duration: 2_500, action: undefined })
  else if (out.state !== "sending") toast.error(out.state === "failed" ? "Not sent" : "Gmail didn’t say it was sent", { id, description: out.error ?? out.subject, duration: 12_000, action: { label: "Open", onClick: () => { desk.reopen(out.key) } } })
}

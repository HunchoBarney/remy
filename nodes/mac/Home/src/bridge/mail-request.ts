import { toast } from "sonner"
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

const snapshot = (item: MailOut) => JSON.stringify(item, (_, value) => value && typeof value === "object" && !Array.isArray(value)
  ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, value[key]])) : value)

export type LocalSend = MailOut & { resume?: boolean }
export type Checking = { previous?: MailOut; abbreviated: boolean }

export function holding(compose: MailCompose, hold: number, resume = false): LocalSend {
  const at = Date.now()
  return { key: compose.key, account: compose.account, state: "held", to: [...compose.to, ...compose.cc ?? [], ...compose.bcc ?? []],
    subject: compose.subject, thread: compose.thread, at, due: at + hold, compose, ...(resume && { resume }) }
}

export function unchanged(check: Checking | undefined, item: MailOut) {
  const previous = check?.previous
  if (!check || !previous || (item.state !== "failed" && item.state !== "unsure")) return false
  if (!item.more) return snapshot(previous) === snapshot(item)
  if (!previous.compose || snapshot({ ...previous, compose: undefined, more: true }) !== snapshot(item)) return false
  check.abbreviated = true
  return true
}

export async function sendChecked(
  compose: MailCompose, hold: number, resume: boolean, previous: MailOut | undefined, preparing: Map<string, Checking>,
  viewed: () => string[] | undefined, replace: (next: MailCompose) => void,
  current: () => boolean, available: () => boolean, ask: <T extends Said["type"]>(message: Ask, type: T) => Promise<Answer<T>>,
) {
  if (!available()) throw new MailError("Reconnect or update Remy to send Gmail replies. Check Sent before trying again.", "answer")
  const key = compose.key
  const request = { compose: structuredClone(compose), hold, ...(previous?.state === "unsure" && { retry: true as const }) }
  const still = JSON.stringify([compose, viewed()])
  const check: Checking = { previous, abbreviated: false }
  preparing.set(key, check)
  try {
    const ready = await ask({ type: "mail.prepare", ...request, ...(resume && { resume: true }) }, "mail.ready")
    if (!current()) return
    const review = () => new MailError("Review the conversation again before sending.", "answer")
    const valid = () => ready.permit && available() && still === JSON.stringify([compose, viewed()])
    if (!valid()) throw review()
    for (let reads = 0; check.abbreviated; reads++) {
      if (reads >= 2) throw review()
      check.abbreviated = false
      const full = await ask({ type: "mail.outbox.item", key }, "mail.outbox.item").catch(() => undefined)
      if (!current()) return
      if (!valid() || !previous || !full?.item?.compose || snapshot(full.item) !== snapshot(previous)) throw review()
    }
    if (ready.replacement !== undefined) {
      if (!resume || previous?.state === "unsure" || typeof ready.replacement !== "string" || !/^[a-zA-Z0-9_-]{8,100}$/.test(ready.replacement) || ready.replacement === key) throw review()
      request.compose = { ...request.compose, key: ready.replacement }
      replace(request.compose)
    }
    return ask({ type: "mail.commit", ...request, permit: ready.permit }, "mail.outbox")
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

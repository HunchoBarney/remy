import type { MailAnswer, MailCompose, MailFileIn, MailFileOut, MailRequest } from "@/lib/mail"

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

export async function sendChecked(
  compose: MailCompose, hold: number, retry: boolean, preparing: Set<string>, viewed: () => string[] | undefined,
  current: () => boolean, available: () => boolean, ask: <T extends Said["type"]>(message: Ask, type: T) => Promise<Answer<T>>,
) {
  if (!available()) throw new MailError("Reconnect or update Remy to send Gmail replies. Check Sent before trying again.", "answer")
  const key = compose.key
  const request = { compose: structuredClone(compose), hold, ...(retry && { retry: true as const }) }
  const still = JSON.stringify([compose, viewed()])
  preparing.add(key)
  try {
    const ready = await ask({ type: "mail.prepare", ...request }, "mail.ready")
    if (!current()) return
    if (!ready.permit || !available() || still !== JSON.stringify([compose, viewed()])) throw new MailError("Review the conversation again before sending.", "answer")
    return ask({ type: "mail.commit", ...request, permit: ready.permit }, "mail.outbox")
  } finally { preparing.delete(key) }
}

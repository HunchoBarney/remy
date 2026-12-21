import { useSyncExternalStore } from "react"

export { MAIL_CAPABILITY, MAIL_PAGE_SIZE, SEND_HOLD_MAX_MS, SEND_HOLD_MS } from "../../../../../brain/src/mail-contract"
export type {
  MailAccount, MailAddress, MailAnswer, MailChange, MailCompose, MailEventDraft, MailFile, MailHelp, MailLabel, MailMessage, MailOut,
  MailOutState, MailPage, MailRequest, MailRow, MailSort, MailTaskDraft, MailThread, MailUpload, MailView,
} from "../../../../../brain/src/mail-contract"

/** A conversation handed to another part of Remy, such as a new issue or a bot. */
export interface MailWork { account: string; thread: string; title: string }
export interface MailHandOff { onIssue?: (mail: MailWork) => void; onGive?: (mail: MailWork) => void }
export interface ComposeRequest { to?: string | string[]; subject?: string; text?: string; account?: string }
export type MailIntent = { kind: "show" } | { kind: "open"; account: string; thread: string } | ({ kind: "compose" } & ComposeRequest)

/** Fired on window with the intent as its detail, so the shell can bring Mail forward. */
export const MAIL_EVENT = "remy:mail"

let intent: MailIntent | null = null
const listeners = new Set<() => void>()
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } }

function ask(next: MailIntent | null) {
  intent = next
  listeners.forEach((listener) => listener())
  if (next) window.dispatchEvent(new CustomEvent<MailIntent>(MAIL_EVENT, { detail: next }))
}

/** Opens one conversation in Mail. It waits here until Mail is on screen to take it. */
export function openMail({ account, thread }: { account: string; thread: string }) {
  ask({ kind: "open", account, thread })
}

/** Brings Mail forward as he left it. */
export function showMail() {
  ask({ kind: "show" })
}

/** Opens a new message. Nothing is sent until he presses Send. */
export function openCompose(request: ComposeRequest = {}) {
  ask({ kind: "compose", ...request })
}

export const useMailIntent = () => useSyncExternalStore(subscribe, () => intent)
export const takeMailIntent = (taken: MailIntent) => { if (intent === taken) ask(null) }

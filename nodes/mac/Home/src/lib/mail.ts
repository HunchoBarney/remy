import { type ComponentType, useSyncExternalStore } from "react"

export { CHECK_REPLACEMENT, CHECK_REPLY, MAIL_CAPABILITY, MAIL_PAGE_SIZE, ONE_DRAFT, OVER_ERROR, SEND_HOLD_MAX_MS, SEND_HOLD_MS } from "../../../../../brain/src/mail-contract"
export type {
  MailAccount, MailAddress, MailAnswer, MailChange, MailCompose, MailEventDraft, MailFile, MailHelp, MailLabel, MailMessage, MailOut,
  MailOutState, MailPage, MailRequest, MailRow, MailSort, MailTaskDraft, MailThread, MailUpload, MailView,
} from "../../../../../brain/src/mail-contract"

/** Files between Mail and the Mac, which takes one's bytes to where the brain says. The page is never told the address. */
export type MailFileOut =
  | { type: "mail.attach"; id: string; account: string; name: string; mime: string; /** The bytes in base64. */ data: string; source?: { thread: string; draft: string; opened: string } }
  | { type: "mail.attach.stop"; id: string }
  | { type: "mail.save"; id: string; name: string; data: string }
export type MailFileIn =
  | { type: "mail.attach.sent"; id: string; sent: number }
  | { type: "mail.attached"; id: string; key: string }

/** A conversation handed to another part of Remy, such as a new issue or a bot. `from` is who wrote the last of it, and when. */
export interface MailWork { account: string; thread: string; title: string; from: string }
/** `Hand` is where else in Remy a conversation can go, as items of its menu. What one does waits for `onPick`, or the closing menu takes the first letters he types. */
export interface MailHandOff { Hand?: ComponentType<{ mail: MailWork; onPick: (run: () => void) => void }> }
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

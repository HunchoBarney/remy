import { useSyncExternalStore } from "react"
import type { MailDesk } from "@/bridge/mail"
import { useClient } from "@/state"

/** One plain value from Mail's store, for the app around Mail, which starts before that store has loaded. */
function useStore<T extends string | number>(read: (desk: MailDesk) => T | undefined): T | undefined {
  const { mail } = useClient()
  return useSyncExternalStore((listener) => {
    let stop = mail.desk?.subscribe(listener)
    const wait = mail.subscribe(() => { stop ??= mail.desk?.subscribe(listener); listener() })
    return () => { stop?.(); wait() }
  }, () => mail.desk && read(mail.desk))
}

function openIn(desk: MailDesk) {
  const { open } = desk.snapshot()
  return open && JSON.stringify([open.account, open.id, desk.threadOf(open).thread?.subject ?? desk.row(open.account + ":" + open.id)?.subject ?? ""])
}

/** The conversation he has open in Mail, for whatever Remy is asked while it's on screen. */
export function useMailContext(): { account: string; id: string; subject: string } | undefined {
  const text = useStore(openIn)
  if (!text) return
  const [account, id, subject] = JSON.parse(text) as string[]
  return { account, id, subject }
}

let counted: { desk: MailDesk; list: unknown; mailbox: unknown; count: number } | undefined
function waitingIn(desk: MailDesk) {
  const { list, mailbox } = desk.snapshot()
  if (counted?.desk !== desk || counted.list !== list || counted.mailbox !== mailbox) counted = { desk, list, mailbox, count: desk.sorting().find(({ id }) => id === "reply")?.count ?? 0 }
  return counted.count
}

/** How many conversations wait for an answer from him, as Mail counts them. */
export const useMailWaiting = () => useStore(waitingIn) ?? 0

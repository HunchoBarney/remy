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
  return open && JSON.stringify([open.account, open.id, desk.threadOf(open).thread?.subject ?? desk.row(open.account + ":" + open.id)?.subject ?? "", open.auto ?? false])
}

/** The conversation he has open in Mail, for whatever Remy is asked while it's on screen. `auto`: it opened by itself. */
export function useMailContext(): { account: string; id: string; subject: string; auto: boolean } | undefined {
  const text = useStore(openIn)
  if (!text) return
  const [account, id, subject, auto] = JSON.parse(text) as [string, string, string, boolean]
  return { account, id, subject, auto }
}

const waitingIn = (desk: MailDesk) => desk.sorting().find(({ id }) => id === "reply")?.count ?? 0

/** How many conversations wait for an answer from him, as Mail counts them. */
export const useMailWaiting = () => useStore(waitingIn) ?? 0

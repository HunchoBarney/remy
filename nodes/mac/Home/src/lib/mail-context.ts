import { useSyncExternalStore } from "react"
import type { RemyClient } from "@/bridge/client"
import { useClient } from "@/state"

function openIn(client: RemyClient) {
  const { desk } = client.mail
  const { open } = desk?.snapshot() ?? {}
  return desk && open && JSON.stringify([open.account, open.id, desk.threadOf(open).thread?.subject ?? desk.row(open.account + ":" + open.id)?.subject ?? ""])
}

/** The conversation he has open in Mail, for whatever Remy is asked while it's on screen. */
export function useMailContext(): { account: string; id: string; subject: string } | undefined {
  const client = useClient()
  const text = useSyncExternalStore((listener) => {
    let stop = client.mail.desk?.subscribe(listener)
    const wait = client.mail.subscribe(() => { stop ??= client.mail.desk?.subscribe(listener); listener() })
    return () => { stop?.(); wait() }
  }, () => openIn(client))
  if (!text) return
  const [account, id, subject] = JSON.parse(text) as string[]
  return { account, id, subject }
}

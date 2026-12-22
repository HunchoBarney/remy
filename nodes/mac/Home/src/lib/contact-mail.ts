import type { RemyClient, RemyState } from "@/bridge/client"
import { MAIL_CAPABILITY } from "@/lib/mail"

/** Whether Remy's own Mail can write one; without it an address opens the Mac's mail app. */
export const hasMail = (state: Pick<RemyState, "features">) => state.features.includes(MAIL_CAPABILITY)

/** Gmail's search, while there is a mailbox to search and someone to ask. */
export function mailFinder(client: RemyClient) {
  const { state } = client
  if (!hasMail(state) || state.connection !== "online" || !state.apps.some(app => app.slug === "gmail" && app.status === "connected")) return undefined
  return (query: string, limit?: number) => client.mail.find(query, limit)
}

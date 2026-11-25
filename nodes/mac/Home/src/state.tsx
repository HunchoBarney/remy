import { createContext, useContext, useSyncExternalStore, type ReactNode } from "react"
import type { RemyClient, RemyState } from "./bridge/client"

const ClientContext = createContext<RemyClient | null>(null)

export function RemyProvider({ client, children }: { client: RemyClient; children: ReactNode }) {
  return <ClientContext.Provider value={client}>{children}</ClientContext.Provider>
}

export function useClient() {
  const client = useContext(ClientContext)
  if (!client) throw new Error("RemyProvider is missing")
  return client
}

export function useRemyState(): RemyState {
  const client = useClient()
  return useSyncExternalStore(client.subscribe, () => client.state)
}

export const agentColors = ["#507EEC", "#B8DC36", "#F784AA", "#E85262"]

export const spring = { type: "spring", duration: 0.4, bounce: 0 } as const
export const easeOut = [0.23, 1, 0.32, 1] as const

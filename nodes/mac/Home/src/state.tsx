import { createContext, useCallback, useContext, useEffect, useSyncExternalStore, type ReactNode } from "react"
import type { RemyClient, RemyState } from "./bridge/client"
import { guardClickThrough } from "./lib/click-through"
import { openDetail } from "./lib/detail"
import { useFields } from "./lib/fields"

const ClientContext = createContext<RemyClient | null>(null)

export function RemyProvider({ client, children }: { client: RemyClient; children: ReactNode }) {
  const generation = () => client.state.homeGeneration
  const subscribe = useCallback((notify: () => void) => {
    let previous = client.state.homeGeneration
    return client.subscribe(() => {
      if (previous === client.state.homeGeneration) return
      previous = client.state.homeGeneration
      openDetail(null)
      notify()
    })
  }, [client])
  const home = useSyncExternalStore(subscribe, generation, generation)
  useEffect(() => guardClickThrough(document), [])
  return <ClientContext.Provider key={home} value={client}>{children}</ClientContext.Provider>
}

export function useClient() {
  const client = useContext(ClientContext)
  if (!client) throw new Error("RemyProvider is missing")
  return client
}

/** The app's state. The component redraws when a field it reads changes, not on every change. */
export function useRemyState(): RemyState {
  const client = useClient()
  return useFields(client.subscribe, () => client.state)
}

/** The logo's four, then the cua-driver cursor palette's amber, mint, violet and cyan: slot n is run n's cursor on the Mac. */
export const agentColors = ["#507EEC", "#B8DC36", "#F784AA", "#E85262", "#F4B242", "#60DAAE", "#B284FF", "#4CCCE0"]

export const spring = { type: "spring", duration: 0.4, bounce: 0 } as const
export const easeOut = [0.23, 1, 0.32, 1] as const

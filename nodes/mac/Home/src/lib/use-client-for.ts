import { useEffect, useMemo } from "react"
import type { RemyClient } from "@/bridge/client"

/** One client per deps, started on mount and disposed on unmount or when the deps change. */
export function useClientFor(make: () => RemyClient, deps: unknown[]) {
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const client = useMemo(make, deps)
  useEffect(() => {
    client.start()
    return () => client.dispose()
  }, [client])
  return client
}

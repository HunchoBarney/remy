import { useEffect } from "react"
import type { RemyClient } from "@/bridge/client"

export function useStartedClient(client: RemyClient) {
  useEffect(() => {
    client.start()
    return () => client.dispose()
  }, [client])
}

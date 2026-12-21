import type { RemyClient } from "@/bridge/client"

export function homeCache<T>(create: () => T) {
  const entries = new WeakMap<RemyClient, { generation: number; value: T }>()
  return (client: RemyClient) => {
    const generation = client.state.homeGeneration
    const entry = entries.get(client)
    if (entry?.generation === generation) return entry.value
    const value = create()
    entries.set(client, { generation, value })
    return value
  }
}

import { useSyncExternalStore, type ReactNode } from "react"
import { codeClient, type CodeClient } from "@/bridge/code"
import { Harness } from "./code/harness"
import { CodeWorkspace } from "./code/workspace"

/** `origin` shows where a task from the shared core came from. */
export function CodeView({ client = codeClient, origin }: { client?: CodeClient; origin?: (core: string) => ReactNode }) {
  const harness = useSyncExternalStore(client.subscribe, () => client.getSnapshot().harness === true)
  return harness ? <Harness client={client} origin={origin} /> : <CodeWorkspace client={client} />
}

export default CodeView

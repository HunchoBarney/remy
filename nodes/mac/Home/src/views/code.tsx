import { useSyncExternalStore } from "react"
import { codeClient, type CodeClient } from "@/bridge/code"
import { Harness } from "./code/harness"
import { CodeWorkspace } from "./code/workspace"

export function CodeView({ client = codeClient }: { client?: CodeClient }) {
  const harness = useSyncExternalStore(client.subscribe, () => client.getSnapshot().harness === true)
  return harness ? <Harness client={client} /> : <CodeWorkspace client={client} />
}

export default CodeView

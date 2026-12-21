import { codeClient, type CodeClient } from "@/bridge/code"
import { CodeWorkspace } from "./code/workspace"

export function CodeView({ client = codeClient }: { client?: CodeClient }) {
  return <CodeWorkspace client={client} />
}

export default CodeView

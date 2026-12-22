import type { CodeClient } from "@/bridge/code"
import { useActions } from "./parts"

const reveal = (node: HTMLElement | null) => node?.scrollIntoView?.({ block: "nearest" })

/** Why a commit, push, pull request or merge didn't go, in the pane he did it from: in a small window it covers the task. */
export function WorkError({ client, threadId }: { client: CodeClient; threadId: string }) {
  const error = useActions(client).error(`${threadId}:work`)
  return error ? <p ref={reveal} role="alert" className="mb-3 text-small wrap-anywhere text-destructive">{error}</p> : null
}

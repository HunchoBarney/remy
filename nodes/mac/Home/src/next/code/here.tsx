import { createContext, useContext, useEffect, useSyncExternalStore, type ReactNode } from "react"
import { codeClient, type CodeClient } from "@/bridge/code"
import { later } from "@/components/later"
import { Skeleton } from "@/components/ui/skeleton"
import type { Thread } from "@/work/model"

/** The Mac's own Code, whose parts show a task that runs here as it is now. */
export const CodeHere = createContext<CodeClient>(codeClient)
export interface Here { client: CodeClient; task: string }

const quiet = () => () => {}
/** The task on this Mac behind a coding conversation. None when its work is on another device, or its task was deleted here. */
export function useHere(thread?: Thread): Here | undefined {
  const client = useContext(CodeHere)
  const core = thread?.project && thread.id
  const task = useSyncExternalStore(core ? client.subscribe : quiet, () => core ? client.getSnapshot().threads.find((t) => t.core === core)?.id : undefined)
  useEffect(() => {
    if (!task) return
    void client.wake?.()
    return () => client.sleep?.()
  }, [client, task])
  return task ? { client, task } : undefined
}

export const HerePane = later<{ here: Here; pane: "changes" | "tests" | "terminal" | "pull"; commands: ReactNode }>(() => import("./here-pane").then((m) => m.HerePane), () => <Skeleton className="h-24" />)
export const NextStep = later<Parameters<typeof import("@/views/code/next-step").NextStepBar>[0]>(() => import("@/views/code/next-step").then((m) => m.NextStepBar))

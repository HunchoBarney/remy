import { useLayoutEffect, useRef, useState, useSyncExternalStore } from "react"
import { CodeXml } from "lucide-react"
import { toast } from "sonner"
import { codeClient, type CodeThread } from "@/bridge/code"
import { Button } from "@/components/ui/button"

type RowsClient = Pick<typeof codeClient, "subscribe" | "getSnapshot" | "openThread" | "send">
type Props = { openCode: () => void; client?: RowsClient }
type Section = "decisions" | "working" | "ready"
const labels = {
  starting: "Starting", running: "Running", waiting: "Review", stopping: "Stopping",
  interrupted: "Interrupted", completed: "Review changes", failed: "Failed",
}
function sectionFor({ status }: CodeThread): Section {
  if (status === "waiting") return "decisions"
  if (status === "running" || status === "starting" || status === "stopping") return "working"
  return "ready"
}

function Row({ thread, name, openCode, client = codeClient }: Props & { thread: CodeThread; name: string }) {
  const pending = useRef(false)
  const mounted = useRef(false)
  const [busy, setBusy] = useState(false)
  useLayoutEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  async function stop() {
    if (pending.current || !client.getSnapshot().threads.some(t => t.id === thread.id && t.turnId === thread.turnId)) return
    pending.current = true
    setBusy(true)
    try {
      await client.send({ type: "stop", threadId: thread.id })
    } catch {
      if (mounted.current && client.getSnapshot().threads.some(t => t.id === thread.id && t.turnId === thread.turnId)) {
        toast.error("Stop not confirmed. Check Code.")
      }
    } finally {
      pending.current = false
      setBusy(false)
    }
  }
  const label = thread.approval ? `Review ${thread.approval.kind === "command" ? "command" : "edit"}`
    : thread.status === "completed" && !thread.diff ? "Completed" : labels[thread.status]
  return (
    <div className="flex min-w-0 items-center gap-1">
      <Button className="h-auto min-w-0 flex-1 justify-start py-1 text-left" variant="ghost" onClick={() => {
        client.openThread(thread.id)
        openCode()
      }}>
        <CodeXml className="text-muted-foreground" />
        <span className="min-w-0">
          <span className="block truncate text-body">{thread.title}</span>
          <span className="block truncate text-meta text-muted-foreground">{name} · {label}{client.getSnapshot().offline && " · Offline"}</span>
        </span>
      </Button>
      {sectionFor(thread) !== "ready" && thread.status !== "stopping" &&
        <Button size="xs" variant="ghost" aria-label={`Stop ${thread.title}`} disabled={busy} onClick={stop}>Stop</Button>}
    </div>
  )
}

export function CodeHome({ section, openCode, client = codeClient }: Props & { section?: Section }) {
  const state = useSyncExternalStore(client.subscribe, client.getSnapshot)
  if (state.offline && !state.threads.length) return null
  const threads = state.threads.filter(t => !section || sectionFor(t) === section)
  if (!threads.length) return null
  return <>{threads.map(thread => <Row key={thread.id} thread={thread} openCode={openCode} client={client}
    name={state.folders.find(f => f.id === thread.folderId)?.name ?? "Code"} />)}</>
}

export function CodeWork(props: Props) {
  return <CodeHome {...props} />
}

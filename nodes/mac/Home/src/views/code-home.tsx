import { useLayoutEffect, useRef, useState, useSyncExternalStore } from "react"
import { CodeXml } from "lucide-react"
import { toast } from "sonner"
import { codeClient, onlyRead, type CodeThread } from "@/bridge/code"
import { Button } from "@/components/ui/button"
import { PressRow, RowActions } from "@/components/press-row"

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
    : onlyRead(thread, client.getSnapshot()) ? "Completed · Read-only"
    : thread.status === "completed" && !thread.diff ? "Completed" : labels[thread.status]
  const meta = `${name} · ${label}${client.getSnapshot().offline ? " · Offline" : ""}`
  return (
    <div data-item={`code:${thread.id}`}>
      <PressRow label={`${thread.title}, ${meta}`} onPress={() => {
        client.openThread(thread.id)
        openCode()
      }}>
        <span className="mt-0.5 grid size-8 shrink-0 place-items-center rounded-full bg-muted"><CodeXml className="size-4 text-muted-foreground" /></span>
        <div className="min-w-0 flex-1">
          <p className="flex items-baseline gap-1.5 text-small text-muted-foreground">
            <span className="truncate">{name}</span><span className="text-faint">·</span>
            <span className="truncate">{label}{client.getSnapshot().offline && " · Offline"}</span>
          </p>
          <p className="mt-0.5 truncate text-body font-medium">{thread.title}</p>
        </div>
        {sectionFor(thread) !== "ready" && thread.status !== "stopping" &&
          <RowActions className="pt-0.5">
            <Button size="xs" variant="secondary" className="rounded-full px-2.5" aria-label={`Stop ${thread.title}`} disabled={busy} onClick={stop}>Stop</Button>
          </RowActions>}
      </PressRow>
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

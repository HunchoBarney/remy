import { Fragment, useEffect, useState } from "react"
import { Button } from "@/components/ui/button"
import type { Thread } from "@/work/model"
import { useStore, useWork, type ArchiveHistory } from "@/work/store"
import { useToday } from "../../bits"
import { Moment } from "../../thread"
import { Follow, Words } from "./bits"

export function ArchivedConversation({ thread }: { thread: Thread }) {
  const { source } = useStore()
  const { projects } = useWork()
  const project = projects.find((p) => p.id === thread.project)
  const today = useToday()
  const [attempt, setAttempt] = useState(0)
  const [history, setHistory] = useState<ArchiveHistory & { signal: AbortSignal }>()
  const [failed, setFailed] = useState(false)
  const [older, setOlder] = useState<"loading" | "failed">()
  const id = thread.id
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    const read = source.archiveHistory?.(id, signal) ?? Promise.resolve({ entries: source.entries(id) ?? [] })
    read.then((result) => { if (!signal.aborted) setHistory({ ...result, signal }) }, () => { if (!signal.aborted) setFailed(true) })
    return () => controller.abort()
  }, [source, id, attempt])
  const earlier = history?.earlier && (async () => {
    const { signal, earlier: back } = history
    if (!back || signal.aborted || older === "loading") return
    setOlder("loading")
    try {
      const result = await back()
      if (signal.aborted) return
      setHistory({ ...result, signal })
      setOlder(undefined)
    } catch { if (!signal.aborted) setOlder("failed") }
  })
  const entries = history?.entries.filter((entry) => entry.kind !== "request" && entry.kind !== "team")
  return (
    <section aria-label={thread.title} className="flex min-h-0 min-w-0 flex-1 flex-col">
      <header className="flex h-9 shrink-0 items-center gap-2 px-3">
        <h1 title={thread.title} className="min-w-0 truncate text-lead font-semibold">{thread.title}</h1>
        <span className="shrink-0 text-small text-muted-foreground">Archived</span>
        {project && <span title={project.name} className="min-w-0 truncate text-small text-muted-foreground">{project.name}</span>}
      </header>
      <Follow label="Archived conversation" stamp={history} earlier={earlier}>
        <div className="mx-auto w-full max-w-[760px] space-y-2.5 px-4 py-3">
          {older && <p role="status" className="text-body text-muted-foreground">{older === "loading" ? "Loading earlier messages…" : "Couldn’t load earlier messages."}</p>}
          {failed ? <p role="status" className="text-body text-muted-foreground">Couldn’t load this conversation. <Button variant="ghost" size="sm" onClick={() => { setFailed(false); setAttempt((n) => n + 1) }}>Try again</Button></p>
            : !entries ? <p role="status" className="text-body text-muted-foreground">Loading conversation…</p>
            : entries.length ? entries.map((entry, i) => <Fragment key={entry.id}><Moment before={entries[i - 1]?.at} at={entry.at} today={today} /><Words entry={entry} readOnly /></Fragment>)
            : <p className="text-body text-muted-foreground">No messages in this conversation.</p>}
        </div>
      </Follow>
    </section>
  )
}

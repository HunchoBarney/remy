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
  const [history, setHistory] = useState<ArchiveHistory>()
  const [failed, setFailed] = useState(false)
  const [older, setOlder] = useState<"loading" | "failed">()
  const id = thread.id
  useEffect(() => {
    let left = false
    const read = source.archiveHistory?.(id) ?? Promise.resolve({ entries: source.entries(id) ?? [] })
    read.then((result) => { if (!left) setHistory(result) }, () => { if (!left) setFailed(true) })
    return () => { left = true }
  }, [source, id, attempt])
  const back = history?.earlier
  const earlier = back && (async () => {
    if (older === "loading") return
    setOlder("loading")
    try { setHistory(await back()); setOlder(undefined) }
    catch { setOlder("failed") }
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

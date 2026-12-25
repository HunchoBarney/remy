import { lazy, Suspense, useRef, useState } from "react"
import { ChevronRight } from "lucide-react"
import type { CodeClient, CodeFile } from "@/bridge/code"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { DiffView } from "./diff-view"
import { count, isActive, shortCommit, useActions, useDraft, useFolder, useKeepFocus, useOffline, useRequest, useThread } from "./parts"
import { WorkError } from "./work-error"
import "./harness.css"

const Patch = lazy(() => import("./changes"))
const FILES = 200
const marks = { added: "A", modified: "M", deleted: "D", renamed: "R" }
const words = { added: "Added", modified: "Edited", deleted: "Deleted", renamed: "Renamed" }

export function Counts({ additions, deletions }: { additions?: number | null; deletions?: number | null }) {
  return (
    <span className="shrink-0 font-mono text-small tabular-nums">
      <span className="text-event-green">+{(additions ?? 0).toLocaleString()}</span>{" "}
      <span className="text-event-red">−{(deletions ?? 0).toLocaleString()}</span>
    </span>
  )
}

function FileChange({ client, threadId, file, chosen, choose }: {
  client: CodeClient; threadId: string; file: CodeFile; chosen?: boolean; choose?: (on: boolean) => void
}) {
  const [open, setOpen] = useState(false)
  const [restarted, setRestarted] = useState(false)
  const diff = useThread(client, threadId)?.diffs?.[file.path]
  const offline = useOffline(client)
  const actions = useActions(client)
  const key = `${threadId}:diff:${file.path}`
  useRequest(client, key, { type: "diff", threadId, path: file.path }, { needed: open && !file.binary && !diff, have: Boolean(diff) })
  const cut = file.path.lastIndexOf("/") + 1
  const error = actions.error(key)
  /** The rest of a diff that has changed since can't follow what is shown, so then it is read again from its start. */
  const read = async () => {
    setRestarted(false)
    const command = { type: "diff", threadId, path: file.path } as const
    if (diff?.next == null) return void actions.run(key, command)
    if (!await actions.run(key, { ...command, offset: diff.next })) setRestarted(await actions.run(key, command))
  }
  return (
    <li className="border-b last:border-0">
      <div className="flex items-center gap-1">
        {choose && <Checkbox checked={chosen} aria-label={`Commit ${file.path}`} onCheckedChange={on => choose(on === true)} />}
        <button type="button" aria-expanded={open} title={file.oldPath ? `${file.oldPath} → ${file.path}` : file.path} onClick={() => setOpen(!open)}
          className="flex h-8 min-w-0 flex-1 items-center gap-2 rounded-md px-1 text-left text-small outline-ring hover:bg-muted">
          <ChevronRight className={`size-3.5 shrink-0 text-muted-foreground ${open ? "rotate-90" : ""}`} />
          <span className="flex min-w-0 flex-1">
            <span className="min-w-0 truncate text-muted-foreground">{file.path.slice(0, cut)}</span>
            <span className="max-w-full shrink-0 truncate font-medium">{file.path.slice(cut)}</span>
          </span>
          {file.binary ? <span className="text-muted-foreground">Binary</span> : <Counts {...file} />}
          <span className="w-3 shrink-0 text-center font-mono text-muted-foreground" aria-label={words[file.status]} title={words[file.status]}>{marks[file.status]}</span>
        </button>
      </div>
      {open && <div className="pb-2">
        {file.oldPath && <p className="px-1 text-small wrap-anywhere text-muted-foreground">From {file.oldPath}</p>}
        {file.binary ? <p className="px-1 text-small text-muted-foreground">Can’t show a binary file</p> :
          diff ? <>{restarted && <p role="status" className="px-1 pb-1 text-small text-muted-foreground">This file changed, so it’s shown from the top again</p>}
            <DiffView diff={diff.diff} loading={actions.pending(key)}
            more={diff.next == null || offline ? undefined : () => void read()} /></> :
          actions.pending(key) && <p role="status" className="px-1 text-small text-muted-foreground">Loading…</p>}
        {error && <p role="alert" className="flex flex-wrap items-center gap-2 px-1 text-small text-destructive">{error}
          <Button size="xs" variant="ghost" disabled={offline} onClick={() => void read()}>Try again</Button></p>}
      </div>}
    </li>
  )
}

/** Everything a task changed since its base, and committing it. */
export function Changes(props: { client: CodeClient; threadId: string }) {
  const thread = useThread(props.client, props.threadId)
  return thread?.readOnly ? <Compare {...props} /> : <><WorkError {...props} /><Files {...props} /></>
}

/** A task from before the harness: its private copy can still be compared. */
function Compare({ client, threadId }: { client: CodeClient; threadId: string }) {
  const thread = useThread(client, threadId)
  const offline = useOffline(client)
  const actions = useActions(client)
  const key = `${threadId}:review`
  return (
    <div>
      <Button size="sm" variant="outline" className="mb-3" disabled={offline || actions.pending(key)} onClick={() => void actions.run(key, { type: "review", threadId })}>Compare working copy</Button>
      {actions.error(key) && <p role="alert" className="mb-2 wrap-anywhere text-destructive">{actions.error(key)}</p>}
      {thread?.diff ? <Suspense><Patch patch={thread.diff} /></Suspense> : thread?.baseline && <p className="text-muted-foreground">No changes</p>}
    </div>
  )
}

function Files({ client, threadId }: { client: CodeClient; threadId: string }) {
  const thread = useThread(client, threadId)
  const folder = useFolder(client, thread?.folderId)
  const offline = useOffline(client)
  const actions = useActions(client)
  const [left, setLeft] = useState<string[]>([])
  const [limit, setLimit] = useState(FILES)
  const [message, setMessage] = useDraft(client, `commit:${threadId}`, thread?.title ?? "")
  const key = `${threadId}:changes`, work = `${threadId}:work`
  const active = !!thread && isActive(thread)
  const box = useRef<HTMLDivElement>(null)
  useKeepFocus(box, "button")
  useRequest(client, key, { type: "changes", threadId }, {
    needed: !!thread && !active && !thread.workspaceMissing, have: Boolean(thread?.changes), about: `${thread?.turnId}:${thread?.status}`,
  })
  if (!thread) return null
  const { changes } = thread
  const error = actions.error(key)
  const failed = error && <p role="alert" className="mb-2 flex flex-wrap items-center gap-2 text-small text-destructive">{error}
    <Button size="xs" variant="ghost" disabled={offline || actions.pending(key)} onClick={() => void actions.run(key, { type: "changes", threadId })}>Try again</Button></p>
  if (!changes) return failed || (
    <p role="status" className="text-muted-foreground">
      {thread.workspaceMissing ? "This task’s folder is gone" : actions.pending(key) ? "Loading…" : active ? "Changes show when this finishes" : offline ? "Offline" : "No changes yet"}
    </p>
  )
  const { files, uncommitted, ahead } = changes
  const added = files.reduce((sum, file) => sum + (file.additions ?? 0), 0)
  const removed = files.reduce((sum, file) => sum + (file.deletions ?? 0), 0)
  const choosing = uncommitted > 0 && ahead === 0 && !changes.more && files.length > 1 && !active
  const paths = files.filter(file => !left.includes(file.path)).flatMap(file => file.oldPath ? [file.oldPath, file.path] : [file.path])
  const some = choosing && files.some(file => left.includes(file.path))
  const amount = some ? files.filter(file => !left.includes(file.path)).length : uncommitted
  const busy = actions.pending(work) || Boolean(thread.busy)
  const commit = async () => {
    if (await actions.run(work, { type: "commit", threadId, message: message.trim(), ...(some && { paths }) })) {
      setMessage(thread.title)
      setLeft([])
    }
  }
  return (
    <div ref={box}>
      {failed}
      {uncommitted > 0 && !active && <form className="mb-4" onSubmit={e => { e.preventDefault(); void commit() }}>
        <textarea aria-label="Commit message" rows={2} className="code-field resize-none" value={message} readOnly={busy} onChange={e => setMessage(e.target.value)} />
        {!!folder?.project?.hooks.length && <p className="mt-1 text-small text-muted-foreground">Git hooks don’t run here: {folder.project.hooks.join(", ")}</p>}
        <Button variant="primary" type="submit" className="mt-2" disabled={busy || offline || !message.trim() || !amount}>
          {thread.busy === "commit" ? "Committing…" : `Commit ${count(amount, "file")}`}</Button>
      </form>}
      <div className="mb-1 flex items-center gap-2 text-small text-muted-foreground">
        <span className="min-w-0 truncate" title={changes.branch}>{count(files.length, "file")}{changes.more && "+"} since {changes.base.length > 39 ? shortCommit(changes.base) : changes.base}</span>
        <span className="ml-auto"><Counts additions={added} deletions={removed} /></span>
      </div>
      {!files.length && <p className="text-muted-foreground">No changes</p>}
      <ul aria-label="Changed files">
        {files.slice(0, limit).map(file => <FileChange key={file.path} client={client} threadId={threadId} file={file}
          chosen={!left.includes(file.path)}
          choose={choosing ? on => setLeft(all => on ? all.filter(p => p !== file.path) : [...all, file.path]) : undefined} />)}
      </ul>
      {files.length > limit && <Button size="sm" variant="ghost" onClick={() => setLimit(limit + FILES)}>Show {count(Math.min(FILES, files.length - limit), "more file", "more files")}</Button>}
      {changes.more && files.length <= limit && <p className="mt-2 text-small text-muted-foreground">Too many files to list them all</p>}
    </div>
  )
}

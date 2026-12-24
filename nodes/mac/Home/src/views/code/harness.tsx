import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react"
import { ArrowLeft, Folder, GitBranch, SquarePen, X } from "lucide-react"
import type { CodeClient, CodeThread } from "@/bridge/code"
import { Button } from "@/components/ui/button"
import { Changes } from "./changes-pane"
import { Composer } from "./composer"
import { Projects } from "./controls"
import { Conversation, TaskStatus } from "./conversation"
import { NextStepBar } from "./next-step"
import { draftsFor, taskState, useActions, useCode, useFolder, useThread, type Pane } from "./parts"
import { PullRequest } from "./pull-request-pane"
import { StartTask } from "./start-task"
import { TaskMenu } from "./task-menu"
import { TaskTerminal } from "./terminal-pane"
import { Tests } from "./tests-pane"
import "./workspace.css"
import "./harness.css"

const panes = { Changes, Tests, "Pull request": PullRequest, Terminal: TaskTerminal }
type Place = { folderId?: string; threadId?: string; write?: boolean }

const TaskList = memo(Projects)
/** The list redraws when a task appears, moves or changes state, not on each word one of them writes. */
function useListed(client: CodeClient) {
  const listed = useCode(client, s => JSON.stringify(s.threads.filter(t => !t.parentId).map(({ id, folderId, title, status, mode, waitingFor }) => ({ id, folderId, title, status, mode, waitingFor }))))
  const folders = useCode(client, s => s.folders)
  const offline = useCode(client, s => s.offline)
  return useMemo(() => ({
    ...client.getSnapshot(), folders, offline,
    threads: (JSON.parse(listed) as Pick<CodeThread, "id" | "folderId" | "title" | "status" | "mode" | "waitingFor">[]).map(t => ({ ...t, branch: "", steps: [] })),
  }), [client, listed, folders, offline])
}

/** The harness parts in today's Code view, until the app's one conversation place holds them. */
export function Harness({ client, origin }: { client: CodeClient; origin?: (core: string) => ReactNode }) {
  const listed = useListed(client)
  const open = useCode(client, s => s.open)
  const actions = useActions(client)
  const [place, setPlace] = useState<Place>(() => {
    const { threads, folders } = client.getSnapshot()
    if (client.handoff) return { folderId: client.handoff.folderId }
    const kept = client.kept?.target
    if (kept?.folderId || kept?.threadId) return kept
    const last = threads.filter(t => !t.parentId).at(-1)
    return last ? { threadId: last.id } : { folderId: folders.at(-1)?.id }
  })
  const [pane, setPane] = useState<Pane>()
  const opener = useRef<HTMLElement>(null)
  const back = useRef<HTMLButtonElement>(null)
  const root = useRef<HTMLDivElement>(null)
  const shown = useRef<Pane>(undefined)
  const thread = useThread(client, place.threadId ?? "")
  const folderId = thread?.folderId ?? place.folderId ?? listed.folders.at(-1)?.id
  const folder = useFolder(client, folderId)
  const Shown = pane && panes[pane]

  useEffect(() => {
    void client.wake?.()
    return () => client.sleep?.()
  }, [client])
  useLayoutEffect(() => {
    if (client.kept) client.kept.target = { folderId, threadId: place.threadId }
  }, [client, folderId, place.threadId])
  const go = (next: Place) => {
    setPlace(next)
    setPane(undefined)
    opener.current = null
  }
  useLayoutEffect(() => {
    if (client.handoff) {
      draftsFor(client).restore("new", client.handoff.text)
      client.handoff = undefined
    }
    if (!open) return
    if (open.draft !== undefined) {
      draftsFor(client).restore("new", open.draft)
      go({ folderId })
    } else if (open.threadId) go({ threadId: open.threadId })
    client.consumeOpen()
  }, [client, open, folderId])
  useLayoutEffect(() => {
    if (pane) {
      shown.current = pane
      return back.current?.focus({ preventScroll: true })
    }
    const from = opener.current
    opener.current = null
    // The button that opened it may have changed into the next step.
    const target = from?.isConnected ? from : from && root.current?.querySelector<HTMLElement>(`[data-pane="${shown.current}"]`)
    target?.focus({ preventScroll: true })
  }, [pane])

  const show = (next: Pane, from: HTMLElement) => {
    opener.current = from
    setPane(next === pane ? undefined : next)
  }
  const parent = thread?.parentId
  return (
    <div ref={root} className="code-view h-full text-body" onKeyDown={e => {
      if (e.key !== "Escape" || e.defaultPrevented || e.nativeEvent.isComposing || !e.currentTarget.contains(e.target as Node)) return
      if (!(e.target as Element).closest(".xterm")) setPane(undefined)
    }}>
      <div className="code-layout" data-review={pane} data-empty={!listed.folders.length || undefined}>
        {!!listed.folders.length && <TaskList state={listed} folder={folder} thread={listed.threads.find(t => t.id === (parent ?? place.threadId))}
          select={(id, threadId) => go({ folderId: id, threadId })} choosing={actions.pending("choose")}
          choose={() => void actions.run("choose", { type: "chooseFolder" }).then(done => {
            const last = client.getSnapshot().folders.at(-1)
            if (done && last && last.id !== listed.folders.at(-1)?.id) go({ folderId: last.id })
          })} />}
        <section className="code-task" aria-label="Coding task">
          <div className="code-heading">
            {parent && <Button variant="ghost" size="icon" aria-label="Back to the main task" title="Back to the main task" onClick={() => go({ threadId: parent })}><ArrowLeft /></Button>}
            <h2 className="min-w-0 flex-1 truncate text-display font-semibold" title={thread?.title}>
              {thread?.title ?? (place.threadId ? "Task unavailable" : "New task")}</h2>
            {place.threadId && <Button variant="ghost" size="icon-lg" aria-label="New task" title="New task" onClick={() => go({ folderId })}><SquarePen /></Button>}
            {thread && !parent && <TaskMenu key={thread.id} client={client} threadId={thread.id} forgotten={() => go({ folderId })} />}
          </div>
          {thread && <div className="mb-4 flex flex-wrap items-center gap-x-3 gap-y-1 px-1 text-small text-muted-foreground">
            <span className="flex min-w-0 max-w-full items-center gap-1.5" title={folder?.path}><Folder className="size-4 shrink-0" /><span className="truncate">{folder?.name}</span></span>
            {thread.branch && <span className="flex min-w-0 max-w-72 items-center gap-1.5" title={thread.branch}><GitBranch className="size-4 shrink-0" /><span className="truncate">{thread.branch}</span></span>}
            {thread.core && origin?.(thread.core)}
            <span role="status" className="min-w-0"><TaskStatus state={taskState(thread)} /></span>
          </div>}
          {place.threadId ? <>
            <Conversation key={place.threadId} client={client} threadId={place.threadId} openThread={threadId => go({ threadId })} />
            <NextStepBar key={`next:${place.threadId}`} client={client} threadId={place.threadId} pane={pane} show={show} />
            <Composer key={`composer:${place.threadId}`} client={client} threadId={place.threadId} focus={place.write} />
          </> : <StartTask client={client} folderId={folderId} pick={id => go({ folderId: id })} started={threadId => go({ threadId, write: true })} />}
        </section>
        {Shown && place.threadId && <aside className="code-review" aria-label={pane}>
          <header className="mb-4 flex items-center justify-between">
            <h2 className="text-lead font-semibold">{pane}</h2>
            <Button ref={back} aria-label="Back to task" variant="ghost" onClick={() => setPane(undefined)}>
              <X className="code-close" /><span className="code-back"><ArrowLeft /> Back to task</span></Button>
          </header>
          <div className="min-h-0 flex-1 overflow-y-auto p-1">
            <Shown key={place.threadId} client={client} threadId={place.threadId} />
          </div>
        </aside>}
      </div>
    </div>
  )
}

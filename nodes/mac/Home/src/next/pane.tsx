import { lazy, Suspense, useEffect, useState } from "react"
import { Check as CheckIcon, CircleX, ExternalLink, GitBranch, GitMerge, GitPullRequest, LoaderCircle, X } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { later } from "@/components/later"
import { ViewBoundary } from "@/components/view-boundary"
import { ago } from "@/lib/format"
import { cn } from "@/lib/utils"
import { useClient } from "@/state"
import { checksState, type Check, type Pull, type Thread, type Workspace } from "@/work/model"
import { useStore, useWork } from "@/work/store"
import { useMinute } from "./bits"
import { RequestCard } from "./request"
import { HerePane, type Here } from "./code/here"

const Changes = lazy(() => import("@/views/code/changes"))
const Commands = later<{ thread: Thread }>(() => import("./commands").then((m) => m.Commands), () => <Skeleton className="h-24" />)
export type Pane = "changes" | "tests" | "terminal" | "pull"

export function CheckMark({ state, className }: { state: Check["state"]; className?: string }) {
  const Icon = state === "pass" ? CheckIcon : state === "fail" ? CircleX : LoaderCircle
  return <Icon role="img" aria-label={{ pass: "Passed", fail: "Failed", running: "Running" }[state]} className={cn("size-3.5 shrink-0", state === "pass" ? "text-lime-600 dark:text-lime-500" : state === "fail" ? "text-destructive" : "text-muted-foreground", className)} strokeWidth={2.5} />
}
export const PullIcon = ({ pull, className }: { pull: Pull; className?: string }) => pull.state === "merged"
  ? <GitMerge className={cn("size-3.5 text-event-purple", className)} />
  : <GitPullRequest className={cn("size-3.5", checksState(pull) === "fail" ? "text-destructive" : checksState(pull) === "running" ? "text-muted-foreground" : "text-lime-600 dark:text-lime-500", className)} />
export const pullState: Record<Pull["state"], string> = { draft: "Draft", open: "Open", merged: "Merged", closed: "Closed" }

const mergeWords = { ready: "Shows you the commit, changes and checks first", busy: "Once the work in this task is done", offline: "Its computer is offline", asking: "Checking the pull request…" }
/** Has its computer look at the pull request as it is now and ask him about that commit. Only his yes to that question merges it. */
function Merge({ thread: { id, merge }, url, asked }: { thread: Thread; url: string; asked?: boolean }) {
  const { run } = useStore()
  const request = useWork().requests.find((r) => r.thread === id && r.kind === "merge")
  if (!merge) return null
  if (merge.state === "asking" && request && !asked) return <RequestCard request={request} inThread />
  return (
    <section aria-label="Merge">
      {merge.why && merge.state !== "asking" && <p role="alert" className="mb-2 text-pretty text-destructive">{merge.why}</p>}
      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
        <Button size="sm" variant="outline" disabled={merge.state !== "ready"} onClick={() => void run({ type: "pull.merge", thread: id, url })}><GitMerge /> Merge…</Button>
        <span role="status" className="text-small text-muted-foreground">{merge.state === "asking" && request ? "Waiting for your answer" : mergeWords[merge.state]}</span>
      </div>
    </section>
  )
}

function PullView({ thread, pull, asked }: { thread: Thread; pull: Pull; asked?: boolean }) {
  const client = useClient()
  const work = useWork()
  const now = useMinute()
  const repo = work.projects.find((p) => p.id === thread.project)?.name
  return (
    <div className="space-y-5 text-body">
      <div>
        <p className="flex items-center gap-1.5 text-small text-muted-foreground"><PullIcon pull={pull} /> {repo}#{pull.number} · {pullState[pull.state]}{pull.at !== undefined && (pull.state === "open" || pull.state === "draft") && <> · {ago(pull.at, now)}</>}
          {pull.url && <Button size="icon-xs" variant="ghost" className="ml-auto" aria-label="Open on GitHub" title="Open on GitHub" onClick={() => client.send({ type: "open", target: pull.url! })}><ExternalLink /></Button>}</p>
        {pull.title !== thread.title && <h3 className="mt-1 text-lead font-semibold text-pretty">{pull.title}</h3>}
        {(thread.branch || thread.added !== undefined) && <p className="mt-1 flex flex-wrap items-center gap-x-3 text-small text-muted-foreground">
          {thread.branch && <span className="flex min-w-0 items-center gap-1"><GitBranch className="size-3.5 shrink-0" /><span className="font-mono text-small wrap-anywhere">{thread.branch}</span></span>}
          {thread.added !== undefined && <span className="tabular"><span className="text-event-green">+{thread.added}</span> <span className="text-event-red">−{thread.removed}</span></span>}
        </p>}
        {pull.body && <p className="mt-1.5 whitespace-pre-wrap text-pretty text-foreground/85 wrap-anywhere">{pull.body}</p>}
      </div>
      {pull.url && <Merge thread={thread} url={pull.url} asked={asked} />}
      {pull.checks.length > 0 && <section aria-label="Checks">
        <h4 className="mb-1 text-small font-medium text-muted-foreground">Checks</h4>
        <ul>{pull.checks.map((c) => <li key={c.name} className="flex h-7 items-center gap-2"><CheckMark state={c.state} /> <span className="flex-1">{c.name}</span><span className="text-small text-muted-foreground tabular">{c.detail}</span></li>)}</ul>
      </section>}
      {!!pull.comments?.length && <section aria-label="Review">
        <h4 className="mb-1 text-small font-medium text-muted-foreground">Review</h4>
        {pull.comments.map((c, i) => <div key={i} className="py-1.5"><p className="text-small text-muted-foreground"><span className="font-medium text-foreground">{c.by}</span>{c.file && <span className="ml-1.5 font-mono text-small">{c.file}</span>}</p><p className="mt-0.5 text-pretty">{c.text}</p></div>)}
      </section>}
    </div>
  )
}

export const panes: { pane: Pane; label: string }[] = [{ pane: "changes", label: "Changes" }, { pane: "tests", label: "Tests" }, { pane: "terminal", label: "Terminal" }, { pane: "pull", label: "Pull request" }]
export const hasPane = (thread: Thread, here: Here | undefined, pane: Pane) => Boolean(here) || pane === "changes" || pane === "terminal" || (pane === "pull" && Boolean(thread.pull))
/** This Mac's working copy or what the computer it runs on last sent. `asked`: what waits for his yes already shows beside it. */
export const PaneBody = ({ thread, here, pane, asked }: { thread: Thread; here?: Here; pane: Pane; asked?: boolean }) =>
  here && !(pane === "changes" && thread.diff?.unavailable) ? <ViewBoundary key={pane}><HerePane here={here} pane={pane} commands={<Commands thread={thread} />} /></ViewBoundary> : pane === "pull" ? thread.pull && <PullView thread={thread} pull={thread.pull} asked={asked} /> : pane === "terminal" ? <Commands key={thread.id} thread={thread} /> : <Sent key={[thread.id, thread.diff?.workspace, thread.diff?.unavailable].join()} thread={thread} />
export function WorkPane({ thread, here, pane: asked, show, close }: { thread: Thread; here?: Here; pane: Pane; show: (pane: Pane) => void; close: () => void }) {
  const has = (pane: Pane) => hasPane(thread, here, pane)
  const pane = has(asked) ? asked : "changes"
  return (
    <aside aria-label="Workspace" className="mx-3 mb-3 flex min-h-0 flex-1 flex-col overflow-hidden rounded-card border bg-card/95">
      <div className="flex items-center gap-2 px-3 pt-2">
        <h2 className="flex-1 truncate text-body font-semibold">{thread.title}</h2>
        <Button size="icon-xs" variant="ghost" aria-label="Close workspace" autoFocus onClick={close}><X /></Button>
      </div>
      <div className="flex shrink-0 flex-wrap items-center gap-0.5 border-b px-1.5 py-1" role="tablist">
        {panes.filter((t) => has(t.pane)).map((t) => <button key={t.pane} role="tab" aria-selected={pane === t.pane} onClick={() => show(t.pane)} className="h-[24px] rounded-md px-2.5 text-small font-medium text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 aria-selected:bg-muted aria-selected:text-foreground">{t.label}</button>)}
      </div>
      <div className="min-h-0 flex-1 overflow-auto p-3 text-body" role="tabpanel">
        <PaneBody thread={thread} here={here} pane={pane} />
      </div>
    </aside>
  )
}

/** Diffs stay where the work runs, and are fetched when this opens. */
function Sent({ thread }: { thread: Thread }) {
  const { source } = useStore()
  const [space, setSpace] = useState<(Workspace & { title?: string }) | { error: true }>()
  const [again, setAgain] = useState(0)
  const stamp = thread.diff?.revision ?? thread.added
  // What is said about a patch stays with it until the next one is here.
  const title = thread.diff?.title
  useEffect(() => {
    let current = true
    source.workspace(thread.id).then((w) => current && setSpace({ ...w, title }), () => current && setSpace({ error: true }))
    return () => { current = false }
  }, [source, thread.id, stamp, title, again])
  if (thread.diff?.unavailable) return <p role="status" className="text-body text-muted-foreground">{thread.diff.title}. <Button size="xs" variant="ghost" onClick={() => setAgain((n) => n + 1)}>Retry</Button></p>
  return !space ? <div className="space-y-2"><Skeleton className="h-4 w-40" /><Skeleton className="h-24" /></div>
    : "error" in space ? <p className="text-body text-muted-foreground">Couldn’t reach {thread.runner ?? "the computer it runs on"}. <Button size="xs" variant="ghost" onClick={() => { setSpace(undefined); setAgain((n) => n + 1) }}>Retry</Button></p>
    : <>{space.title && <p className="mb-2 text-small text-muted-foreground">{space.title}</p>}{space.patch ? <Suspense fallback={<Skeleton className="h-24" />}><Changes patch={space.patch} /></Suspense> : <p className="text-body text-muted-foreground">{thread.diff && !thread.diff.full ? "Patch unavailable" : "No changes yet"}</p>}</>
}

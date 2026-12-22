import { ArrowRight } from "lucide-react"
import type { ReactNode } from "react"
import { Button } from "@/components/ui/button"
import { TextShimmer } from "@/components/ui/text-shimmer"
import { ago } from "@/lib/format"
import { blocked, checksState, childrenOf, live, type Thread } from "@/work/model"
import { useRun, useWork } from "@/work/store"
import { Ask, taker } from "../ask"
import { agentOf, Face, IssueGlyph, Since, Priority, useMinute } from "../bits"
import { CheckMark, PullIcon } from "../pane"
import { RequestCard } from "../request"
import { addDevice, threadPlace, type Route } from "../route"
import { Repositories } from "./repos"
import { useProject } from "./side"

export function Panel({ title, action, children, className }: { title: string; action?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section aria-label={title} className={className}>
      <div className="mb-1.5 flex h-6 items-center justify-between px-1"><h3 className="text-small font-semibold">{title}</h3>{action}</div>
      {children}
    </section>
  )
}
export const Sheet = ({ children }: { children: ReactNode }) => <div className="overflow-hidden rounded-card border bg-card/90 [&>*+*]:border-t">{children}</div>

function Working({ thread, route }: { thread: Thread; route: Route }) {
  const work = useWork()
  const agent = agentOf(work, thread.agent)
  return (
    <button onClick={() => route.go(threadPlace(thread))} className="flex w-full items-center gap-3 px-3 py-2.5 text-left outline-none transition-colors duration-100 hover:bg-muted/60 focus-visible:bg-muted">
      <Face agent={agent} size={28} className="face-work" />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-body font-medium">{thread.title}</span>
        <span className="flex min-w-0 items-center gap-1 text-small text-muted-foreground">{agent?.name} · <TextShimmer as="span" duration={2} className="min-w-0 truncate">{thread.step ?? "Working"}</TextShimmer></span>
      </span>
      <span className="shrink-0 text-right text-small text-muted-foreground tabular">
        <span className="block">{thread.started_at && <Since from={thread.started_at} />}</span>
        {thread.added !== undefined && <span className="text-meta"><span className="text-event-green">+{thread.added}</span> <span className="text-event-red">−{thread.removed}</span></span>}
      </span>
    </button>
  )
}

/** What this project looks like right now, and the one place to start more. */
export function CodeOverview({ route }: { route: Route }) {
  const work = useWork()
  const run = useRun()
  const now = useMinute()
  const project = useProject()
  const here = (p?: string) => Boolean(p) && (!project || p === project.id)
  const threads = work.threads.filter((t) => here(t.project))
  const running = threads.filter((t) => (t.state === "running" || t.state === "queued") && !(childrenOf(work, t.id).length && t.agent === "remy"))
  const waiting = work.requests.filter((r) => threads.some((t) => t.id === r.thread))
  const pulls = threads.filter((t) => t.pull && t.pull.state === "open")
  const next = work.issues.filter((i) => here(i.project) && i.state === "todo" && !i.threads.some((id) => live(work.threads.find((t) => t.id === id)?.state))).sort((a, b) => b.priority - a.priority).slice(0, 6)
  const recent = threads.filter((t) => !live(t.state)).sort((a, b) => b.at - a.at).slice(0, 5)
  const target = project ?? work.projects[0]
  const only = project ?? (work.projects.length === 1 ? target : undefined)
  return (
    <div className="@container h-full overflow-y-auto px-6 pt-1 pb-10">
      <div className="mx-auto max-w-[1040px]">
        <Ask key={target?.id} place={"code:" + (target?.id ?? "")} project={target?.id} autoFocus placeholder={target ? "What should change in " + target.name + "?" : "What should change?"} onStarted={(t) => route.go(threadPlace(t))} onAddDevice={() => route.go(addDevice)} />
        <div className="mt-6 grid gap-x-6 gap-y-7 @min-[760px]:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
          <div className="space-y-7">
            {waiting.length > 0 && <Panel title="Needs you"><div className="space-y-2">{waiting.map((r) => <RequestCard key={r.id} request={r} route={route} />)}</div></Panel>}
            {running.length > 0 && <Panel title="Working now"><Sheet>{running.map((t) => <Working key={t.id} thread={t} route={route} />)}</Sheet></Panel>}
            {!waiting.length && !running.length && <Panel title="Working now"><p className="px-1 text-body text-muted-foreground">Nothing running</p></Panel>}
          </div>
          <div className="space-y-7">
            <Panel title="Up next" action={<Button size="xs" variant="ghost" className="text-muted-foreground" onClick={() => route.go({ area: "code", page: "issues" })}>Issues <ArrowRight /></Button>}>
              {next.length ? <Sheet>{next.map((i) => {
                const bot = agentOf(work, i.assignee) ?? taker(work, i.project)
                const held = blocked(work, i)
                return (
                  <div key={i.id} className="flex h-10 items-center gap-2.5 px-3 transition-colors duration-100 hover:bg-muted/60">
                    <Priority level={i.priority} /><IssueGlyph state={i.state} />
                    <button className="min-w-0 flex-1 truncate rounded text-left text-body outline-none focus-visible:ring-2 focus-visible:ring-ring/50" onClick={() => route.go({ area: "code", page: "issues", id: i.id })}>{i.title}</button>
                    {held ? <span className="text-small text-muted-foreground">Blocked</span> : bot && <Button size="xs" variant="pill" className="rounded-full pl-1" onClick={() => void run({ type: "issue.update", issue: i.id, patch: { assignee: bot.id, state: "doing" } })}><Face agent={bot} size={15} /> Start</Button>}
                  </div>
                )
              })}</Sheet> : <p className="px-1 text-body text-muted-foreground">No issues waiting</p>}
            </Panel>
            {pulls.length > 0 && <Panel title="Pull requests"><Sheet>{pulls.map((t) => (
              <button key={t.id} onClick={() => route.go(threadPlace(t))} className="flex h-10 w-full items-center gap-2.5 px-3 text-left outline-none hover:bg-muted/60 focus-visible:bg-muted">
                <PullIcon pull={t.pull!} /><span className="text-small text-muted-foreground tabular">#{t.pull!.number}</span><span className="min-w-0 flex-1 truncate text-body">{t.pull!.title}</span><CheckMark state={checksState(t.pull!)} />
              </button>
            ))}</Sheet></Panel>}
            {only && <Repositories key={only.id} project={only} />}
            {recent.length > 0 && <Panel title="Lately"><Sheet>{recent.map((t) => (
              <button key={t.id} onClick={() => route.go(threadPlace(t))} className="flex h-10 w-full items-center gap-2.5 px-3 text-left outline-none hover:bg-muted/60 focus-visible:bg-muted">
                <Face agent={agentOf(work, t.agent)} size={20} state={t.state === "failed" ? "failed" : undefined} /><span className="min-w-0 flex-1 truncate text-body">{t.title}</span><span className="text-small text-faint tabular">{ago(t.at, now)}</span>
              </button>
            ))}</Sheet></Panel>}
          </div>
        </div>
      </div>
    </div>
  )
}

export function Pulls({ route }: { route: Route }) {
  const work = useWork()
  const now = useMinute()
  const project = useProject()
  const threads = work.threads.filter((t) => t.pull && t.project && (!project || t.project === project.id)).sort((a, b) => Number(b.pull!.state === "open") - Number(a.pull!.state === "open") || b.at - a.at)
  return (
    <div className="h-full overflow-y-auto px-4 pb-8">
      {threads.map((t) => {
        const pull = t.pull!, state = checksState(pull)
        return (
          <button key={t.id} onClick={() => route.go(threadPlace(t))} className="flex w-full items-center gap-3 rounded-row px-3 py-2.5 text-left outline-none hover:bg-muted/70 focus-visible:ring-2 focus-visible:ring-ring/50">
            <PullIcon pull={pull} className="size-4" />
            <span className="min-w-0 flex-1">
              <span className="block truncate text-body font-medium">{pull.title}</span>
              <span className="block truncate text-small text-muted-foreground">{work.projects.find((p) => p.id === t.project)?.name}#{pull.number} · {agentOf(work, t.agent)?.name} · {t.branch}</span>
            </span>
            {pull.comments?.length ? <span className="text-small text-muted-foreground">{pull.comments.length} to answer</span> : null}
            <span className="text-small tabular"><span className="text-event-green">+{t.added}</span> <span className="text-event-red">−{t.removed}</span></span>
            <span className="flex w-24 items-center gap-1.5 text-small text-muted-foreground">{pull.state === "merged" ? "Merged" : <><CheckMark state={state} /> {pull.checks.filter((c) => c.state === "pass").length} of {pull.checks.length}</>}</span>
            <span className="w-16 text-right text-small text-faint tabular">{ago(t.at, now)}</span>
          </button>
        )
      })}
      {!threads.length && <p className="px-3 py-2 text-body text-muted-foreground">No pull requests</p>}
    </div>
  )
}

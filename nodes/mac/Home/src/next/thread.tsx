import { Fragment, memo, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react"
import { ArrowDown, ChevronRight, FileDiff, Folder, GitBranch, Phone, SquareTerminal } from "lucide-react"
import { LiveCalls } from "@/components/live-calls"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { TextShimmer } from "@/components/ui/text-shimmer"
import { usePhone } from "@/hooks/use-phone"
import { onCard } from "@/lib/phone"
import { apart, whenOf } from "@/lib/format"
import { onResize } from "@/lib/on-resize"
import { cn } from "@/lib/utils"
import { checksState, childrenOf, live, type Entry, type Thread, type Work } from "@/work/model"
import { useEntries, useRun, useStore, useWork } from "@/work/store"
import { Ask, useBoxWords } from "./ask"
import { agentOf, BotFace, Dot, Face, IssueGlyph, Since, stateWords, statusOf, useToday } from "./bits"
import { NextStep, useHere } from "./code/here"
import { ThreadMenu } from "./manage"
import { CheckMark, PullIcon, pullState, WorkPane, type Pane } from "./pane"
import { Prose, WebLink } from "@/components/prose"
import { RequestCard } from "./request"
import { issuePlace, type Route } from "./route"
import { ShortlistCard } from "./shortlist"
import { useStopThread } from "./stop"

function Steps({ entry }: { entry: Extract<Entry, { kind: "steps" }> }) {
  return (
    <details className="group/steps text-small text-muted-foreground">
      <summary className="flex w-fit cursor-default list-none items-center gap-1 rounded-md py-0.5 outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50">{entry.label}<ChevronRight className="size-3.5 transition-transform group-open/steps:rotate-90" /></summary>
      <ul className="mt-1 mb-1 space-y-1 border-l pl-3 font-mono text-small">
        {entry.items.map((s, i) => <li key={i} className={cn("wrap-anywhere", s.failed && "text-destructive")}>{s.text}{s.output && <pre className="mt-0.5 max-h-40 overflow-auto whitespace-pre-wrap text-faint">{s.output}</pre>}</li>)}
      </ul>
    </details>
  )
}

/** The agents this conversation started, each a door into its own. */
function Team({ threads, route }: { threads: Thread[]; route: Route }) {
  const work = useWork()
  return (
    <div className="overflow-hidden rounded-card border bg-card">
      {threads.map((t) => (
        <button key={t.id} onClick={() => route.open(t)} className="flex w-full items-center gap-2.5 px-3 py-2 text-left outline-none transition-colors not-first:border-t hover:bg-muted/60 focus-visible:bg-muted">
          <Face agent={agentOf(work, t.agent)} size={24} />
          <span className="min-w-0 flex-1">
            <span className="block truncate text-body font-medium">{t.title}</span>
            <span className="flex items-center gap-1.5 truncate text-small text-muted-foreground">
              {t.state && <Dot state={t.state} />}<span className="truncate">{statusOf(t)}</span>
            </span>
          </span>
          {t.pull && <span className="flex shrink-0 items-center gap-1 text-small text-muted-foreground tabular"><PullIcon pull={t.pull} />#{t.pull.number}</span>}
          {live(t.state) && t.started_at && <Since from={t.started_at} step={t.step} />}
          <ChevronRight className="size-3.5 shrink-0 text-faint" />
        </button>
      ))}
    </div>
  )
}

export const Line = memo(function Line({ entry, route, lead }: { entry: Entry; route: Route; lead: boolean }) {
  const work = useWork()
  if (entry.kind === "you") return <p className={cn("ml-auto w-fit max-w-[82%] rounded-[18px] rounded-br-md bg-secondary px-3.5 py-2 text-body leading-[19px] whitespace-pre-wrap text-pretty wrap-anywhere", entry.unsent && "text-muted-foreground")}>{entry.text}{entry.unsent && <span className="block text-small text-faint">Not sent</span>}</p>
  if (entry.kind === "other") return <div className="flex gap-2.5"><span className="w-[22px] shrink-0"><Phone className="mt-1 ml-1 size-3.5 text-muted-foreground" /></span><p className="min-w-0 flex-1 border-l-2 pl-2.5 text-body leading-[20px] whitespace-pre-wrap text-pretty wrap-anywhere"><span className="block text-small font-medium text-muted-foreground">{entry.name}</span>{entry.text}</p></div>
  if (entry.kind === "made") return (
    <div className="talk-made ml-8 rounded-card border bg-card px-3 py-2 text-body">
      <div className="flex items-start gap-2">
        {entry.pull && <PullIcon pull={entry.pull} className="mt-0.5 shrink-0" />}
        <p className="min-w-0 flex-1 font-medium wrap-anywhere">{entry.url ? <WebLink url={entry.url}>{entry.title}</WebLink> : entry.title}</p>
      </div>
      {entry.text && <p className="mt-0.5 whitespace-pre-wrap text-pretty text-muted-foreground wrap-anywhere">{entry.text}</p>}
      {(entry.pull || entry.stats) && (
        <p className="mt-1 flex flex-wrap items-center gap-x-2 text-small text-muted-foreground">
          {entry.pull && entry.pull.number > 0 && <span className="tabular">#{entry.pull.number}</span>}
          {entry.pull && <span>{pullState[entry.pull.state]}</span>}
          {entry.stats && <span className="tabular">{entry.stats.files} {entry.stats.files === 1 ? "file" : "files"}</span>}
          {entry.stats && <span className="tabular"><span className="text-event-green">+{entry.stats.added}</span> <span className="text-event-red">−{entry.stats.removed}</span></span>}
        </p>
      )}
    </div>
  )
  if (entry.kind === "shortlist") return <ShortlistCard title={entry.title} list={entry.list} photos={entry.photos} />
  if (entry.kind === "notice") return <p className="text-center text-small text-muted-foreground">{entry.text}</p>
  const request = entry.kind === "request" && work.requests.find((r) => r.id === entry.request)
  if (entry.kind === "request" && !request) return null
  const agent = agentOf(work, entry.kind === "say" || entry.kind === "steps" ? entry.agent : undefined)
  return (
    <div className="flex gap-2.5">
      <span className="talk-lead w-[22px] shrink-0">{lead && agent && <Face agent={agent} size={22} />}</span>
      <div className="min-w-0 flex-1">
        {entry.kind === "say" && <Prose text={entry.text} />}
        {entry.kind === "steps" && <Steps entry={entry} />}
        {entry.kind === "team" && <Team threads={work.threads.filter((t) => entry.threads.includes(t.id))} route={route} />}
        {request && <RequestCard request={request} route={route} inThread />}
      </div>
    </div>
  )
})

/** Whether every word in it besides his is Remy's, so nothing has to say whose they are. */
export const onlyRemy = (thread?: Thread, entries?: readonly Entry[]) => (!thread || thread.agent === "remy") && !entries?.some((e) => "agent" in e && e.agent !== "remy")

/** What a conversation shows. A question he has answered is there as his answer. */
export const shown = (entries: Entry[] | undefined, work: Work) => entries?.filter((e) => e.kind !== "request" || work.requests.some((r) => r.id === e.request))

/** When what follows was said, where the conversation starts or picks up again. */
export const Moment = memo(function Moment({ before, at, today }: { before?: number; at: number; today: number }) {
  return before === undefined || apart(before, at) ? <p className="text-center text-small text-muted-foreground tabular"><time dateTime={new Date(at).toISOString()}>{whenOf(at, today)}</time></p> : null
})

/** What it is doing now, in its place in the conversation. */
export function Working({ thread, lead, helpers }: { thread: Thread; lead: boolean; helpers?: number }) {
  const agent = agentOf(useWork(), thread.agent)
  const doing = helpers ? "Waiting for " + (helpers === 1 ? "a helper" : helpers + " helpers") : thread.step ?? (thread.state === "queued" ? "Waiting to start" : "Thinking")
  return (
    <div aria-label={(agent?.name ?? "Remy") + (helpers || thread.state === "queued" ? " is waiting" : " is working")} role="status" className="flex items-center gap-2.5">
      <span className="talk-lead w-[22px] shrink-0">{lead && agent && <Face agent={agent} size={22} />}</span>
      <TextShimmer as="span" duration={2} className="min-w-0 truncate text-body leading-[20px]">{doing}</TextShimmer>
      {thread.started_at && <Since from={thread.started_at} step={doing} />}
    </div>
  )
}

/** Goes on with what was cut off when its computer closed, in the same conversation. Pressed again, or in two places, it is the same press. Words he is typing to it in `box` go on with it instead. */
export function GoOn({ thread, box = "thread:" + thread.id, className }: { thread: Thread; box?: string; className?: string }) {
  const { offline } = useWork()
  const run = useRun()
  const [going, setGoing] = useState(false)
  const [words] = useBoxWords(box)
  if (!thread.cut || words.trim()) return null
  const go = async () => { setGoing(true); await run({ type: "thread.say", thread: thread.id, text: "Go on.", key: "go-on:" + thread.cut }); setGoing(false) }
  return <Button size="sm" variant="pill" className={cn("flex rounded-full px-3.5 text-small", className)} disabled={offline || going} onClick={() => void go()}>Continue</Button>
}

export const names = { changes: "Changes", tests: "Tests", terminal: "Terminal", pull: "Pull request" } as const
export const paneOf = { Changes: "changes", Tests: "tests", Terminal: "terminal", "Pull request": "pull" } as const

export function ThreadView({ id, route }: { id: string; route: Route }) {
  const work = useWork()
  const stop = useStopThread()
  const entries = useEntries(id)
  const { source, subscribe } = useStore()
  const before = () => Boolean(source.earlier?.(id))
  const more = useSyncExternalStore(subscribe, before, before)
  const thread = work.threads.find((t) => t.id === id)
  const today = useToday()
  const { on, phone } = usePhone()
  const [pane, setPane] = useState<Pane>()
  const here = useHere(thread)
  const opener = useRef<HTMLElement>(undefined)
  const log = useRef<HTMLDivElement>(null)
  const following = useRef(true)
  const [below, setBelow] = useState(false)
  const latest = () => { const el = log.current; if (el) el.scrollTop = el.scrollHeight; following.current = true; setBelow(false) }
  useLayoutEffect(() => { if (following.current) latest(); else setBelow(true) }, [entries, thread?.state, thread?.step, pane])
  const tall = useRef(0)
  const atEnd = (height = log.current?.clientHeight) => { const el = log.current; return Boolean(el && height) && el!.scrollHeight - el!.scrollTop - height! < 40 }
  const gone = !thread
  // At its end it stays there when the offline notice makes it shorter. A taller window can show the end without a scroll.
  useLayoutEffect(() => log.current ? onResize(log.current, () => {
    if (atEnd() || following.current && atEnd(tall.current)) latest()
    tall.current = log.current?.clientHeight || tall.current
  }) : undefined, [gone])
  if (gone) return <div className="grid h-full place-items-center text-body text-muted-foreground"><span>This chat is gone. <Button size="sm" variant="ghost" onClick={() => route.go({ area: "home", page: "new" })}>New chat</Button></span></div>

  const agent = agentOf(work, thread.agent)
  const project = work.projects.find((p) => p.id === thread.project)
  const issue = work.issues.find((i) => i.id === thread.issue)
  const parent = work.threads.find((t) => t.id === thread.parent)
  const busy = thread.state === "running" || thread.state === "queued"
  const children = childrenOf(work, id).filter((c) => live(c.state))
  const toggle = (next: Pane, from?: HTMLElement) => { opener.current = from ?? document.activeElement as HTMLElement; setPane(pane === next ? undefined : next) }
  const chip = "flex h-6 min-w-0 items-center gap-1 rounded-full px-2 text-small text-muted-foreground"
  const said = shown(entries, work)?.filter((e) => e.kind !== "request" || !on || !onCard(phone, id))
  const last = said?.at(-1)
  /** Keeps what he is reading where it is while older lines arrive above it. */
  const back = async () => {
    const el = log.current!
    const from = el.scrollHeight - el.scrollTop
    following.current = false
    await source.earlier?.(id)?.().catch(() => undefined)
    requestAnimationFrame(() => { el.scrollTop = el.scrollHeight - from })
  }
  return (
    <div className="talk flex h-full flex-col">
      {/* At the top, where no notice can cover Cancel or Hang up, and outside the conversation, which a narrow window hides behind the terminal or changes. */}
      <div className="mx-auto max-h-1/2 w-full max-w-[720px] shrink-0 overflow-y-auto px-6 empty:hidden"><LiveCalls view="thread" /></div>
      <div className="talk-grid" data-pane={pane}>
        <section aria-label={thread.title} className="talk-main flex min-w-0 flex-col">
          <header className="mx-auto w-full max-w-[720px] shrink-0 px-6 pb-2">
            {parent && <button onClick={() => route.open(parent)} className="mb-0.5 flex max-w-full items-center gap-1 rounded text-small text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"><BotFace agent={agentOf(work, parent.agent)} size={14} /><span className="truncate">{parent.title}</span><ChevronRight className="size-3" /></button>}
            <div className="flex items-center gap-1">
              <h2 className="truncate text-lead font-semibold" title={thread.title}>{thread.title}</h2>
              <ThreadMenu thread={thread} route={route} />
            </div>
            <div className="mt-0.5 -ml-2 flex flex-wrap items-center gap-0.5">
              {agent?.deleted
                ? <span className={chip}><BotFace agent={agent} size={15} /> {agent.name}</span>
                : <button className={cn(chip, "outline-none hover:bg-muted/70 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50")} onClick={() => route.go({ area: "bots", id: thread.agent })}><BotFace agent={agent} size={15} /> {agent?.name}</button>}
              {thread.state === "failed" && <span className={cn(chip, "text-destructive")}><Dot state="failed" /> {stateWords.failed}</span>}
              {issue && <button className={cn(chip, "outline-none hover:bg-muted/70 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50")} onClick={() => route.go(issuePlace(issue))}><IssueGlyph state={issue.state} size={13} /> {issue.key || "To-do"}</button>}
              {project && <span className={chip}><Folder className="size-3.5" /> {project.name}</span>}
              {thread.branch && <span className={cn(chip, "max-w-56")} title={thread.branch}><GitBranch className="size-3.5 shrink-0" /> <span className="truncate font-mono text-small">{thread.branch}</span></span>}
              {project && !here && <span className="ml-auto flex items-center gap-0.5">
                <Button size="xs" variant="ghost" aria-pressed={pane === "changes"} aria-label="Changes" title="Changes" className="aria-pressed:bg-muted" onClick={() => toggle("changes")}><FileDiff />{thread.added !== undefined && <span className="tabular"><span className="text-event-green">+{thread.added}</span> <span className="text-event-red">−{thread.removed}</span></span>}</Button>
                <Button size="icon-xs" variant="ghost" aria-pressed={pane === "terminal"} aria-label="Terminal" title="Terminal" className="aria-pressed:bg-muted" onClick={() => toggle("terminal")}><SquareTerminal /></Button>
                {thread.pull && <Button size="xs" variant="ghost" aria-pressed={pane === "pull"} aria-label="Pull request" title="Pull request" className="aria-pressed:bg-muted" onClick={() => toggle("pull")}><PullIcon pull={thread.pull} /><span className="tabular">#{thread.pull.number}</span>{thread.pull.state === "open" && thread.pull.checks.length > 0 && <CheckMark state={checksState(thread.pull)} />}</Button>}
              </span>}
            </div>
          </header>
          <div className="relative min-h-0 flex-1">
            <div ref={log} role="log" aria-label="Conversation" tabIndex={0} onScroll={({ currentTarget: el }) => { if (!el.clientHeight) return; following.current = atEnd(); if (following.current) setBelow(false) }} className="h-full overflow-y-auto outline-none [overflow-anchor:none]">
              <div className={cn("mx-auto w-full max-w-[720px] space-y-3.5 px-6 pt-3 pb-4", onlyRemy(thread, entries) && "talk-remy")}>
                {more && <Button size="xs" variant="ghost" className="mx-auto flex rounded-full text-muted-foreground" onClick={() => void back()}>Earlier</Button>}
                {!said ? <><Skeleton className="ml-auto h-9 w-56 rounded-2xl" /><Skeleton className="h-14 w-96" /></> : said.map((entry, i) => {
                  const before = said[i - 1]
                  const mine = "agent" in entry ? entry.agent : undefined
                  return <Fragment key={entry.id}><Moment before={before?.at} at={entry.at} today={today} /><Line entry={entry} route={route} lead={!before || !("agent" in before) || before.agent !== mine} /></Fragment>
                })}
                {said && (busy || children.length > 0) && <Working thread={thread} helpers={busy ? 0 : children.length} lead={!last || !("agent" in last) || last.agent !== thread.agent} />}
                {said && <GoOn thread={thread} className="mx-auto" />}
              </div>
            </div>
            {below && <Button size="sm" variant="outline" className="absolute bottom-1 left-1/2 -translate-x-1/2 rounded-full shadow-sm" onClick={latest}><ArrowDown /> Latest</Button>}
          </div>
          <div className="mx-auto w-full max-w-[720px] shrink-0 px-6 pt-1 pb-4">
            {here && <NextStep key={here.task} client={here.client} threadId={here.task} pane={pane && names[pane]} show={(next, from) => toggle(paneOf[next], from)} />}
            <Ask key={id} place={"thread:" + id} thread={id} running={busy} onStop={() => void stop(id)} placeholder={busy ? "Add something while " + (agent?.name ?? "it") + " works" : thread.state === "needs_you" && !thread.started_at ? "Add something before it starts" : last?.kind === "request" ? "Or say it in your own words" : "Reply to " + (agent?.name ?? "Remy")} />
          </div>
        </section>
        {pane && <WorkPane thread={thread} here={here} pane={pane} show={setPane} close={() => { setPane(undefined); requestAnimationFrame(() => opener.current?.focus()) }} />}
      </div>
    </div>
  )
}

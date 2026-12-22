import { useState } from "react"
import { CalendarClock, Folder, MonitorSmartphone, Pause, Play, Plus, Square, X } from "lucide-react"
import { DetailCard } from "@/components/detail-card"
import { Button } from "@/components/ui/button"
import { TextShimmer } from "@/components/ui/text-shimmer"
import { ago, clock as timeOf, dayLabel } from "@/lib/format"
import { every, nextAt, scheduleWords, weekdays } from "@/lib/schedule"
import { cn } from "@/lib/utils"
import { childrenOf, closed, live, type Access, type Agent, type NewAgent, type Work } from "@/work/model"
import { useRun, useWork } from "@/work/store"
import { Ask } from "./ask"
import { AppMark, Dot, Face, Since, Pick, stateWords, useMinute } from "./bits"
import { draftBot } from "./bot-draft"
import { DidRow } from "./did"
import { PullIcon } from "./pane"
import { RequestCard } from "./request"
import { addDevice, issuePlace, threadPlace, useAreaPlace, type Route } from "./route"
import { Side, SideItem } from "./side"
import { useStopThread } from "./stop"
import { UsersRound } from "lucide-react"

/** What an agent is on right now: the thread that is live, or nothing. */
export function nowOf(work: Work, agent: Agent) {
  const threads = work.threads.filter((t) => t.agent === agent.id && live(t.state)).sort((a, b) => Number(b.state === "needs_you") - Number(a.state === "needs_you") || b.at - a.at)
  return { thread: threads[0], more: threads.length - 1 }
}
function idleLine(agent: Agent, now: number) {
  if (agent.paused) return "Paused"
  const next = agent.schedule && nextAt(agent.schedule, now)
  return next ? "Next " + (dayLabel(next, now) === "Today" ? "at " : dayLabel(next, now).toLowerCase() + " at ") + timeOf(next) : "Free"
}

export function BotsSide({ route }: { route: Route }) {
  const work = useWork()
  const now = useMinute()
  const place = useAreaPlace(route, "bots")
  return (
    <Side label="Bots" foot={<Button variant="pill" className="w-full rounded-full" onClick={() => route.go({ ...place, page: "new" })}><Plus /> New bot</Button>}>
      <SideItem icon={UsersRound} label="Everyone" current={!place.id} onClick={() => route.go({ area: "bots" })} />
      <ul className="mt-2 space-y-px">
        {work.agents.map((a) => {
          const { thread } = nowOf(work, a)
          return (
            <li key={a.id}>
              <button onClick={() => route.go({ area: "bots", id: a.id })} aria-current={place.id === a.id ? "page" : undefined} className="relative flex w-full items-center gap-2.5 rounded-xl px-2.5 py-1.5 text-left outline-none transition-colors duration-100 hover:bg-sidebar-accent/60 focus-visible:ring-2 focus-visible:ring-ring/60">
                {place.id === a.id && <span className="nav-pill absolute inset-0 rounded-xl bg-sidebar-accent" />}
                <Face agent={a} size={32} state={thread?.state} className="relative" />
                <span className="relative min-w-0 flex-1"><span className="block truncate text-body font-medium">{a.name}</span><span className="block truncate text-small text-sidebar-foreground/60">{thread ? thread.step ?? thread.title : idleLine(a, now)}</span></span>
              </button>
            </li>
          )
        })}
      </ul>
    </Side>
  )
}

function Everyone({ route }: { route: Route }) {
  const work = useWork()
  const now = useMinute()
  const midnight = new Date(now).setHours(0, 0, 0, 0)
  const coming = work.agents.flatMap((agent) => { const at = !agent.paused && agent.schedule && nextAt(agent.schedule, now); return at ? [{ agent, at }] : [] }).sort((a, b) => a.at - b.at)
  const finished = work.threads.filter((t) => t.state && !live(t.state)).sort((a, b) => b.at - a.at).slice(0, 6)
  return (
    <div className="@container h-full overflow-y-auto px-6 pb-10">
      <div className="mx-auto grid max-w-[1080px] gap-x-8 gap-y-8 @min-[820px]:grid-cols-[minmax(0,1fr)_320px]">
        <div className="min-w-0"><ul aria-label="Everyone">
          {work.agents.map((a) => {
            const { thread, more } = nowOf(work, a)
            const kids = thread ? childrenOf(work, thread.id).filter((c) => live(c.state)) : []
            const today = work.did.filter((d) => d.agent === a.id && d.at >= midnight).length
            return (
              <li key={a.id} className="group flex items-start gap-4 border-b py-4 first:pt-1 last:border-0">
                <button onClick={() => route.go({ area: "bots", id: a.id })} aria-label={a.name} className="rounded-2xl outline-none transition-transform duration-150 ease-out hover:-translate-y-0.5 focus-visible:ring-2 focus-visible:ring-ring/50"><Face agent={a} size={56} className={thread?.state === "running" ? "face-work" : undefined} /></button>
                <div className="min-w-0 flex-1">
                  <div className="flex items-baseline gap-2">
                    <button onClick={() => route.go({ area: "bots", id: a.id })} className="rounded text-lead font-semibold outline-none focus-visible:ring-2 focus-visible:ring-ring/50">{a.name}</button>
                    <span className="min-w-0 truncate text-small text-muted-foreground">{a.role}</span>
                    <span className="ml-auto shrink-0 text-small text-muted-foreground tabular">{today ? today + " done today" : idleLine(a, now)}</span>
                  </div>
                  {thread ? (
                    <button onClick={() => route.go(threadPlace(thread))} className="mt-1 -ml-2 flex w-[calc(100%+8px)] items-center gap-2 rounded-lg px-2 py-1 text-left outline-none hover:bg-muted/70 focus-visible:ring-2 focus-visible:ring-ring/50">
                      <Dot state={thread.state!} /><span className="min-w-0 truncate text-body font-medium">{thread.title}</span>
                      <span className="min-w-0 flex-1 truncate text-small text-muted-foreground">{thread.step}</span>
                      {kids.length > 0 && <span className="flex -space-x-1.5">{kids.map((k) => <Face key={k.id} agent={work.agents.find((x) => x.id === k.agent)} size={18} />)}</span>}
                      {thread.started_at && <Since from={thread.started_at} />}
                    </button>
                  ) : <p className="mt-1 text-body text-muted-foreground">{idleLine(a, now)}</p>}
                  {more > 0 && <p className="mt-0.5 text-small text-muted-foreground">and {more} more</p>}
                </div>
              </li>
            )
          })}
        </ul>
        {finished.length > 0 && <section aria-label="Finished" className="mt-6">
          <h3 className="mb-1 text-small font-semibold">Finished</h3>
          {finished.map((t) => (
            <button key={t.id} onClick={() => route.go(threadPlace(t))} className="-mx-2 flex h-9 w-[calc(100%+16px)] items-center gap-2.5 rounded-row px-2 text-left text-body outline-none hover:bg-muted/70 focus-visible:ring-2 focus-visible:ring-ring/50">
              <Face agent={work.agents.find((a) => a.id === t.agent)} size={22} />
              <span className="min-w-0 truncate font-medium">{t.title}</span>
              <span className="min-w-0 flex-1 truncate text-small text-muted-foreground">{t.state === "done" ? t.step : t.step ?? stateWords[t.state!]}</span>
              {t.pull && <span className="flex shrink-0 items-center gap-1 text-small text-muted-foreground tabular"><PullIcon pull={t.pull} />#{t.pull.number}</span>}
              {t.state !== "done" && <Dot state={t.state!} />}
              <span className="shrink-0 text-small text-faint tabular">{ago(t.at, now)}</span>
            </button>
          ))}
        </section>}</div>
        <div className="space-y-6">
        {coming.length > 0 && <section aria-label="Coming up">
          <h3 className="mb-1 px-2 text-small font-semibold">Coming up</h3>
          {coming.map(({ agent, at }) => (
            <button key={agent.id} onClick={() => route.go({ area: "bots", id: agent.id })} className="flex h-9 w-full items-center gap-2.5 rounded-row px-2 text-left text-body outline-none hover:bg-muted/70 focus-visible:ring-2 focus-visible:ring-ring/50">
              <Face agent={agent} size={22} /><span className="min-w-0 flex-1 truncate"><span className="font-medium">{agent.name}</span> <span className="text-small text-muted-foreground">{scheduleWords(agent.schedule!)}</span></span>
              <span className="shrink-0 text-small text-faint tabular">{dayLabel(at, now) === "Today" ? timeOf(at) : dayLabel(at, now)}</span>
            </button>
          ))}
        </section>}
        <section aria-label="Lately">
          <h3 className="mb-1 px-2 text-small font-semibold">Lately</h3>
          {work.did.slice(0, 9).map((d) => <DidRow key={d.id} did={d} route={route} />)}
        </section>
        </div>
      </div>
    </div>
  )
}

const accessChoices = [{ value: "act", label: "Read and act" }, { value: "read", label: "Read only" }, { value: "", label: "No access" }]
function Accounts({ agent }: { agent: Agent }) {
  const work = useWork()
  const run = useRun()
  const mine = work.connections.filter((c) => c.allowed[agent.id])
  const others = work.connections.filter((c) => !c.allowed[agent.id])
  return (
    <section aria-label="Accounts">
      <h3 className="mb-1 flex h-6 items-center justify-between text-small font-semibold">Accounts
        {others.length > 0 && <Pick label="Let it use" align="end" choices={others.map((c) => ({ value: c.id, label: c.app, icon: <AppMark slug={c.slug} />, hint: c.account }))} onPick={(id) => void run({ type: "connection.allow", connection: id, agent: agent.id, access: "read" })}><Button size="icon-xs" variant="ghost" aria-label="Add an account"><Plus /></Button></Pick>}
      </h3>
      {mine.map((c) => (
        <div key={c.id} className="flex h-10 items-center gap-2.5">
          <AppMark slug={c.slug} className="size-[18px]" />
          <span className="min-w-0 flex-1 leading-4"><span className="block truncate text-body">{c.app}</span><span className="block truncate text-meta text-muted-foreground">{c.account}</span></span>
          <Pick label="Access" align="end" value={c.allowed[agent.id]} choices={accessChoices} onPick={(v) => void run({ type: "connection.allow", connection: c.id, agent: agent.id, access: (v || undefined) as Access | undefined })}><Button size="xs" variant="ghost" className="text-muted-foreground">{c.allowed[agent.id] === "act" ? "Read and act" : "Read only"}</Button></Pick>
        </div>
      ))}
      {!mine.length && <p className="text-body text-muted-foreground">None</p>}
    </section>
  )
}

const asking = [{ value: "always", label: "Every run" }, { value: "scheduled", label: "Scheduled runs" }, { value: "", label: "Never" }]
const changing = [{ value: "", label: "Allowed" }, { value: "no", label: "Never" }]
const seeing = [{ value: "all", label: "Everything" }, { value: "titles", label: "Titles and times" }]
function Limits({ agent }: { agent: Agent }) {
  const run = useRun()
  const set = (patch: Partial<Omit<Agent, "id">>) => void run({ type: "agent.update", agent: agent.id, patch })
  const rows = [
    { label: "Ask before it runs", value: agent.asks ?? "", choices: asking.filter((c) => c.value !== "scheduled" || agent.schedule || agent.asks === "scheduled"), pick: (v: string) => set({ asks: (v || undefined) as Agent["asks"] }) },
    { label: "Changes", value: agent.read_only ? "no" : "", choices: changing, pick: (v: string) => set({ read_only: v === "no" }) },
    ...(agent.sees ? [{ label: "To-dos and events", value: agent.sees as string, choices: seeing, pick: (v: string) => set({ sees: v as Agent["sees"] }) }] : []),
  ]
  return (
    <section aria-label="Limits">
      <h3 className="mb-1 text-small font-semibold">Limits</h3>
      {rows.map(({ label, value, choices, pick }) => (
        <div key={label} className="flex h-8 items-center gap-2.5">
          <span className="min-w-0 flex-1 truncate text-body">{label}</span>
          <Pick label={label} align="end" value={value} choices={choices} onPick={pick}><Button size="xs" variant="ghost" className="text-muted-foreground">{choices.find((c) => c.value === value)?.label}</Button></Pick>
        </div>
      ))}
    </section>
  )
}

function Instructions({ agent }: { agent: Agent }) {
  const run = useRun()
  /** What he has changed and isn't saved: it stays in the field until a save goes through. */
  const [typed, setTyped] = useState<string>()
  const save = async () => {
    if (typed === undefined || typed.trim() === agent.instructions) return
    if (await run({ type: "agent.update", agent: agent.id, patch: { instructions: typed.trim() } })) setTyped((now) => (now === typed ? undefined : now))
  }
  return <textarea aria-label="Instructions" value={typed ?? agent.instructions} rows={5} onChange={(e) => setTyped(e.target.value === agent.instructions ? undefined : e.target.value)} onBlur={save} onKeyDown={(e) => { if (e.key === "Enter" && e.metaKey) e.currentTarget.blur() }} className="-mx-2 field-sizing-content w-[calc(100%+16px)] resize-none rounded-lg bg-transparent px-2 py-1.5 text-body leading-[19px] outline-none hover:bg-muted/50 focus:bg-muted/70" />
}

function Room({ agent, route }: { agent: Agent; route: Route }) {
  const work = useWork()
  const run = useRun()
  const stop = useStopThread()
  const now = useMinute()
  const { thread } = nowOf(work, agent)
  const requests = work.requests.filter((r) => r.agent === agent.id)
  const threads = work.threads.filter((t) => t.agent === agent.id && t !== thread).sort((a, b) => b.at - a.at)
  const issues = work.issues.filter((i) => i.assignee === agent.id && !closed(i))
  const did = work.did.filter((d) => d.agent === agent.id)
  const project = work.projects.find((p) => p.id === agent.project)
  const busy = thread?.state === "running" || thread?.state === "queued"
  return (
    <div className="@container h-full overflow-y-auto px-6 pb-10">
      <div className="mx-auto max-w-[1000px]">
        <header className="flex items-center gap-4 pb-4">
          <Face agent={agent} size={76} className={busy ? "face-work" : undefined} />
          <div className="min-w-0 flex-1"><h2 className="text-display font-semibold">{agent.name}</h2><p className="text-body text-muted-foreground">{agent.role}</p></div>
          {agent.kind !== "lead" && <Button variant="pill" size="sm" className="rounded-full" onClick={() => void run({ type: "agent.update", agent: agent.id, patch: { paused: !agent.paused } })}>{agent.paused ? <><Play className="fill-current" /> Resume</> : <><Pause className="fill-current" /> Pause</>}</Button>}
        </header>
        {thread && (
          <div className="mb-3 flex items-center gap-3 rounded-card border bg-card px-3.5 py-2.5">
            <Dot state={thread.state!} />
            <button onClick={() => route.go(threadPlace(thread))} className="min-w-0 flex-1 rounded text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/50">
              <span className="block truncate text-body font-medium">{thread.title}</span>
              {busy ? <TextShimmer as="span" duration={2} className="block truncate text-small">{thread.step ?? "Working"}</TextShimmer> : <span className="block truncate text-small text-muted-foreground">{thread.step ?? stateWords[thread.state!]}</span>}
            </button>
            {thread.started_at && <Since from={thread.started_at} />}
            {busy && <Button size="xs" variant="ghost" onClick={() => void stop(thread.id)}><Square className="size-2.5! fill-current" /> Stop</Button>}
          </div>
        )}
        <Ask key={agent.id} place={"bot:" + agent.id} agent={agent.id} quiet placeholder={"Ask " + agent.name} onStarted={(t) => route.go(threadPlace(t))} onAddDevice={() => route.go(addDevice)} />
        <div className="mt-6 grid gap-x-10 gap-y-7 @min-[720px]:grid-cols-[minmax(0,1fr)_280px]">
          <div className="space-y-7">
            {requests.length > 0 && <section aria-label="Needs you" className="space-y-2"><h3 className="text-small font-semibold">Needs you</h3>{requests.map((r) => <RequestCard key={r.id} request={r} route={route} />)}</section>}
            {issues.length > 0 && <section aria-label="Issues"><h3 className="mb-1 text-small font-semibold">On its list</h3>{issues.map((i) => <button key={i.id} onClick={() => route.go(issuePlace(i))} className="-mx-2 flex h-8 w-[calc(100%+16px)] items-center gap-2.5 rounded-lg px-2 text-left text-body outline-none hover:bg-muted/70 focus-visible:ring-2 focus-visible:ring-ring/50"><Dot state={i.state === "doing" ? "running" : i.state === "review" ? "needs_you" : "queued"} /><span className="text-small text-muted-foreground tabular">{i.key}</span><span className="min-w-0 flex-1 truncate">{i.title}</span></button>)}</section>}
            <section aria-label="Work">
              <h3 className="mb-1 text-small font-semibold">Past work</h3>
              {threads.map((t) => <button key={t.id} onClick={() => route.go(threadPlace(t))} className="-mx-2 flex w-[calc(100%+16px)] items-center gap-2.5 rounded-lg px-2 py-1.5 text-left text-body outline-none hover:bg-muted/70 focus-visible:ring-2 focus-visible:ring-ring/50">{t.state && <Dot state={t.state} />}<span className="min-w-0 flex-1 truncate">{t.title}</span>{t.pull && <span className="text-small text-muted-foreground tabular">#{t.pull.number}</span>}<span className="text-small text-faint tabular">{ago(t.at, now)}</span></button>)}
              {!threads.length && <p className="text-body text-muted-foreground">Nothing yet</p>}
              {did.length > 0 && <div className="mt-2 -mx-2">{did.map((d) => <DidRow key={d.id} did={d} route={route} />)}</div>}
            </section>
          </div>
          <div className="space-y-6">
            <Accounts agent={agent} />
            {(project || agent.runner || agent.schedule) && <section aria-label="Setup" className="space-y-1.5 text-body">
              {agent.schedule && <p className="flex items-center gap-2.5"><CalendarClock className="size-4 text-muted-foreground" /> {scheduleWords(agent.schedule)}</p>}
              {project && <p className="flex items-center gap-2.5"><Folder className="size-4 text-muted-foreground" /> {project.name}</p>}
              {agent.runner && <p className="flex items-center gap-2.5"><MonitorSmartphone className="size-4 text-muted-foreground" /> {agent.runner}</p>}
            </section>}
            {agent.kind !== "lead" && <Limits agent={agent} />}
            {agent.kind !== "lead" && <section aria-label="Instructions"><h3 className="text-small font-semibold">Instructions</h3><Instructions key={agent.id} agent={agent} /></section>}
          </div>
        </div>
      </div>
    </div>
  )
}

const usual = [every(8 * 60), every(9 * 60, weekdays), every(21 * 60), every(9 * 60, [1])]
const examples = ["A coding bot that fixes failing tests in remy every night", "A mail bot that files receipts and tells me about anything due", "Watch flight prices to Vancouver every morning"]
function NewBot({ route, container, open }: { route: Route; container: HTMLElement | null; open: boolean }) {
  const work = useWork()
  const run = useRun()
  const [text, setText] = useState("")
  const [edits, setEdits] = useState<Partial<NewAgent>>({})
  const [busy, setBusy] = useState(false)
  const bot = text.trim().length > 3 ? { ...draftBot(text, work), ...edits } : undefined
  const place = useAreaPlace(route, "bots")
  const close = () => { route.go({ area: "bots", id: place.id }); setText(""); setEdits({}) }
  const create = async () => {
    if (!bot || !bot.name.trim() || busy) return
    setBusy(true)
    const answer = await run({ type: "agent.create", agent: bot })
    setBusy(false)
    if (answer?.id) { setText(""); setEdits({}); route.go({ area: "bots", id: answer.id }) }
  }
  const change = (patch: Partial<NewAgent>) => setEdits((e) => ({ ...e, ...patch }))
  return (
    <DetailCard open={open} onOpenChange={(o) => !o && close()} container={container} layoutId="new-bot" title="New bot" footer={bot && <Button className="ml-auto rounded-full px-4" disabled={busy || !bot.name.trim()} onClick={() => void create()}>Create {bot.name}</Button>}>
      <textarea autoFocus aria-label="What should it do?" placeholder="What should it do?" rows={2} value={text} onChange={(e) => setText(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void create() } }} className="field-sizing-content min-h-16 w-full resize-none rounded-card border bg-card px-3.5 py-2.5 text-[14px] leading-5 outline-none focus-visible:ring-2 focus-visible:ring-ring/40" />
      {!bot ? <div className="mt-3 flex flex-col items-start gap-1">{examples.map((e) => <Button key={e} size="sm" variant="ghost" className="max-w-full rounded-full font-normal text-muted-foreground" onClick={() => setText(e)}><span className="truncate">{e}</span></Button>)}</div> : (
        <div className="mt-5 flex gap-5">
          <button aria-label="Another face" title="Another face" onClick={() => change({ face: (bot.face + 1) % 6 })} className="size-[84px] shrink-0 rounded-2xl outline-none transition-transform duration-150 ease-out hover:-translate-y-0.5 active:scale-95 focus-visible:ring-2 focus-visible:ring-ring/50"><Face agent={bot} size={84} /></button>
          <div className="min-w-0 flex-1 space-y-3">
            <div><input aria-label="Name" value={bot.name} maxLength={24} onChange={(e) => change({ name: e.target.value })} className="-ml-1.5 w-full rounded-md bg-transparent px-1.5 text-[19px] font-semibold tracking-[-0.01em] outline-none hover:bg-muted/60 focus:bg-muted/70" /><p className="text-body text-muted-foreground">{bot.role}</p></div>
            <div className="flex flex-wrap gap-1.5 text-small">
              {bot.kind === "code" && <Pick label="Project" value={bot.project} choices={work.projects.map((p) => ({ value: p.id, label: p.name }))} onPick={(project) => change({ project })}><Button size="xs" variant="pill" className="rounded-full"><Folder /> {work.projects.find((p) => p.id === bot.project)?.name ?? "Project"}</Button></Pick>}
              <Pick label="Starts" value={bot.schedule ? scheduleWords(bot.schedule) : ""} choices={[{ value: "", label: "When you ask" }, ...usual.map((s) => ({ value: scheduleWords(s), label: scheduleWords(s) }))]} onPick={(words) => change({ schedule: usual.find((s) => scheduleWords(s) === words) })}><Button size="xs" variant="pill" className="rounded-full"><CalendarClock /> {bot.schedule ? scheduleWords(bot.schedule) : "When you ask"}</Button></Pick>
              {Object.entries(bot.connections).map(([id, access]) => { const c = work.connections.find((x) => x.id === id)!; return <span key={id} className="btn-pill flex h-6 items-center gap-1.5 rounded-full pr-1 pl-2"><AppMark slug={c.slug} className="size-3.5" /> {c.account}<button className="text-muted-foreground outline-none hover:text-foreground" onClick={() => change({ connections: { ...bot.connections, [id]: access === "act" ? "read" : "act" } })}>· {access === "act" ? "Read and act" : "Read only"}</button><button aria-label={"Remove " + c.account} className="grid size-4 place-items-center rounded-full outline-none hover:bg-muted" onClick={() => { const { [id]: _, ...rest } = bot.connections; change({ connections: rest }) }}><X className="size-3" /></button></span> })}
              <Pick label="Let it use" choices={work.connections.filter((c) => !bot.connections[c.id]).map((c) => ({ value: c.id, label: c.app, icon: <AppMark slug={c.slug} />, hint: c.account }))} onPick={(id) => change({ connections: { ...bot.connections, [id]: "read" } })}><Button size="xs" variant="ghost" className={cn("rounded-full text-muted-foreground")}><Plus /> Account</Button></Pick>
            </div>
          </div>
        </div>
      )}
    </DetailCard>
  )
}

export function Bots({ route, container }: { route: Route; container: HTMLElement | null }) {
  const work = useWork()
  const place = useAreaPlace(route, "bots")
  const agent = work.agents.find((a) => a.id === place.id)
  return <>{agent ? <Room key={agent.id} agent={agent} route={route} /> : <Everyone route={route} />}<NewBot route={route} container={container} open={place.page === "new"} /></>
}

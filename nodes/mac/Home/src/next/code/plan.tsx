import { ArrowUp, Check, ChevronDown, CircleAlert, Clock, Cloud, Folder, ListTree, Monitor, Plus, RotateCw, Square, User, X } from "lucide-react"
import { useState, type ReactNode } from "react"
import { Button } from "@/components/ui/button"
import { DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { Textarea } from "@/components/ui/textarea"
import { useWords } from "@/hooks/use-words"
import { cn } from "@/lib/utils"
import { useClient } from "@/state"
import { coderFor, codes, takes } from "@/work/from-core"
import { BRAIN, draftOf, live, MAX_PIECES, samePieces, stepsOf, type Command, type Plan, type PlanDraftPiece, type PlanPiece, type Thread, type Work } from "@/work/model"
import { useRun, useStore, useWork } from "@/work/store"
import { agentChoices, Pick, Since, stateWords, useLine } from "../bits"
import type { Route } from "../route"
import { useStopThread } from "../stop"
import { family, Results, type Inspect } from "./agents"
import { PickTask, warn, type Several } from "./several"

type Create = Extract<Command, { type: "plan.create" }>
interface Goal { on: boolean; text: string; project?: string; sending?: boolean; /** A press the brain didn't answer, so sending it again is the same press. */ sent?: Create }
const none: Goal = { on: false, text: "" }

const count = (n: number) => `${n} ${n === 1 ? "task" : "tasks"}`
const nameOf = (work: Work, piece: PlanDraftPiece) => (work.agents.find((a) => a.id === piece.agent) ?? work.gone?.find((a) => a.id === piece.agent))?.name ?? "Someone"

/** The goal he is typing in this view, kept until it is sent. */
export function useGoal(view: string) {
  const work = useWork()
  const store = useStore()
  const { words } = useClient()
  const [it = none] = useWords<Goal>("goal:" + view)
  const set = (patch: Partial<Goal>) => {
    const now = { ...(words.get<Goal>("goal:" + view) ?? none), ...patch }
    words.set("goal:" + view, now.on || now.text ? now : undefined, now.text ? { ...now, sending: undefined } : undefined)
  }
  return {
    ...it, offered: Boolean(work.plans),
    start: () => set({ on: true }),
    cancel: () => set({ on: false }),
    edit: (patch: { text?: string; project?: string }) => set({ sent: undefined, ...patch }),
    send: async (project: string) => {
      const goal = it.text.trim()
      if (!goal || it.sending || work.offline) return
      const command: Create = it.sent ?? { type: "plan.create", project, goal, key: crypto.randomUUID() }
      set({ sending: true, sent: command })
      if (await store.run(command)) return set({ ...none, project: undefined, sending: false, sent: undefined })
      const failure = store.failure(command)
      set({ sending: false, sent: failure === "refused" ? undefined : failure === "unsent" ? it.sent : command })
    },
  }
}

/** The plans in view, and the threads that aren't already shown in one. */
export function usePlans(threads: Thread[], project?: string) {
  const plans = (useWork().plans ?? []).filter((p) => !project || p.project === project)
  const started = plans.filter((p) => p.state === "started"), drafts = plans.filter((p) => p.state !== "started" && p.state !== "done")
  const { team } = family(threads)
  const shown = new Set(plans.flatMap((p) => p.thread ?? []))
  for (const { thread } of started.flatMap((p) => p.pieces)) {
    const t = threads.find((one) => one.id === thread)
    if (t) [t, ...team(t)].forEach((one) => shown.add(one.id))
  }
  return { started, drafts, rest: threads.filter((t) => !shown.has(t.id)) }
}

const Card = ({ label, children }: { label: string; children: ReactNode }) => <section aria-label={label} className="overflow-hidden rounded-[20px] border bg-card">{children}</section>

/** Asks once more before something is dropped, in place of what it sits beside. */
function Sure({ ask, yes, onYes, label, icon, disabled }: { ask: string; yes: string; onYes: () => Promise<unknown>; label: string; icon: ReactNode; disabled?: boolean }) {
  const [asking, setAsking] = useState(false)
  const [busy, setBusy] = useState(false)
  if (!asking) return <Button size="icon-xs" variant="ghost" className="text-muted-foreground" aria-label={label} title={label} disabled={disabled} onClick={() => setAsking(true)}>{icon}</Button>
  return (
    <span className="flex flex-wrap items-center gap-1 text-small">
      {ask}
      <Button size="xs" variant="ghost" autoFocus onClick={() => setAsking(false)}>Cancel</Button>
      <Button size="xs" variant="destructive" disabled={busy || disabled} onClick={async () => { setBusy(true); await onYes(); setBusy(false); setAsking(false) }}>{yes}</Button>
    </span>
  )
}

export function PlanGoal({ goal, project }: { goal: ReturnType<typeof useGoal>; project: string }) {
  const work = useWork()
  const at = work.projects.find((p) => p.id === (goal.sent?.project ?? goal.project)) ?? work.projects.find((p) => p.id === project)
  if (!at) return null
  return (
    <Card label="Plan a goal">
      <Textarea
        autoFocus rows={2} value={goal.text} disabled={goal.sending} aria-label="Goal" placeholder="What do you want done?" maxLength={4000}
        className="max-h-52 min-h-16 resize-none rounded-none border-0 px-4 pt-3 text-[14px] leading-[20px] focus-visible:ring-0 dark:bg-transparent"
        onChange={(e) => goal.edit({ text: e.target.value })}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || e.keyCode === 229 || e.key !== "Enter" || e.shiftKey) return
          e.preventDefault()
          if (!e.repeat) void goal.send(at.id)
        }}
      />
      <div className="flex items-center gap-1 px-2 pb-2">
        <Pick label="Project" value={at.id} onPick={(id) => { if (id !== at.id) goal.edit({ project: id }) }} choices={work.projects.map((p) => ({ value: p.id, label: p.name, icon: <Folder className="size-3.5" /> }))}>
          <Button size="xs" variant="ghost" disabled={goal.sending} className="rounded-full font-normal"><Folder /> {at.name}</Button>
        </Pick>
        <Button size="sm" variant="ghost" className="ml-auto" disabled={goal.sending} onClick={goal.cancel}>Cancel</Button>
        <Button size="sm" className="rounded-full" disabled={!goal.text.trim() || goal.sending || work.offline} onClick={() => void goal.send(at.id)}><ListTree />{goal.sending ? "Sending…" : goal.sent ? "Try again" : "Make a plan"}</Button>
      </div>
    </Card>
  )
}

/** The most of these that can be going at once, which is the most of them that never wait for each other. */
function widest(pieces: PlanDraftPiece[], all: PlanDraftPiece[]): number {
  const [first, ...rest] = pieces
  if (!first) return 0
  const after = waitsFor(first, all)
  const beside = rest.filter((p) => !after.has(p.id) && !waitsFor(p, all).has(first.id))
  return beside.length === rest.length ? 1 + widest(rest, all) : Math.max(1 + widest(beside, all), widest(rest, all))
}
/** Every piece this one waits for, through others too. */
function waitsFor(piece: PlanDraftPiece, all: PlanDraftPiece[]) {
  const before = new Set(piece.after)
  for (const id of before) all.find((p) => p.id === id)?.after.forEach((other) => before.add(other))
  return before
}

/** What of these waits for a computer, and why. */
export function outlook(work: Work, pieces: PlanDraftPiece[]): string[] {
  const lines: string[] = []
  for (const coder of work.coders) {
    const together = widest(pieces.filter((p) => p.runner === coder.id), pieces)
    if (!together) continue
    const most = work.parallel?.[coder.id], busy = work.threads.filter((t) => t.runner_id === coder.id && t.state === "running").length
    if (!coder.online) lines.push(`${coder.name} is offline, so its tasks wait`)
    else if (most && together + busy > most) lines.push(`${coder.name} does ${most} at a time${busy ? ` and has ${busy} going` : ""}, so some may wait their turn`)
  }
  return lines
}

/** Why this piece can't run where it is set to. */
function misplaced(work: Work, piece: PlanDraftPiece, project: string) {
  if (piece.runner === BRAIN) return undefined
  const coder = work.coders.find((c) => c.id === piece.runner)
  return !coder ? "Choose a computer" : takes(coder, work.projects.find((p) => p.id === project)) ? undefined : coder.name + " doesn’t have this project"
}

/** Words in a field that aren't saved, by piece and field, and what was there when he began. */
type Typed = Record<string, { text: string; was: string }>
const untyped: Typed = {}

/** The plan before it starts, his to change. */
export function PlanDraft({ plan, open: first, name, onStarted }: { plan: Plan; open: boolean; onStarted: () => void; /** Its project, where more than one is in view. */ name?: string }) {
  const work = useWork()
  const run = useRun()
  const { words } = useClient()
  const place = "plan:" + plan.id
  const [typed = untyped] = useWords<Typed>(place)
  const setTyped = (change: Typed | ((now: Typed) => Typed)) => {
    const next = typeof change === "function" ? change(words.get<Typed>(place) ?? untyped) : change
    words.set(place, Object.keys(next).length ? next : undefined)
  }
  const [open, setOpen] = useState(first || typed !== untyped)
  const [starting, setStarting] = useState(false)
  const [different, write, send] = useLine(plan.id)
  const [more, writeMore, sendMore] = useLine("more:" + plan.id)
  const drafting = plan.state === "drafting"
  const pieces = plan.pieces.map(draftOf)
  const still = drafting || starting || Boolean(work.offline)
  const save = (next: PlanDraftPiece[]) => run({ type: "plan.update", plan: plan.id, pieces: next, was: pieces })
  const change = (id: string, patch: Partial<PlanDraftPiece>) => save(pieces.map((p) => (p.id === id ? { ...p, ...patch } : p)))
  const [saving, setSaving] = useState(false)
  /** What someone else made of a field while his words were in it, which only he can choose between. */
  const theirs = (piece: PlanDraftPiece, key: "title" | "text") => {
    const mine = typed[`${piece.id}.${key}`]
    return mine && !saving && mine.was !== piece[key] && mine.text.trim() !== piece[key] ? piece[key] : undefined
  }
  const worded = pieces.map((p) => ({ ...p, title: typed[p.id + ".title"]?.text.trim() || p.title, text: typed[p.id + ".text"]?.text.trim() || p.text }))
  const unsaved = !samePieces(worded, pieces)
  /** His words for tasks that are no longer in the plan. */
  const gone = Object.entries(typed).filter(([key, { text }]) => text.trim() && !pieces.some((p) => key.startsWith(p.id + ".")))
  const torn = pieces.some((p) => theirs(p, "title") !== undefined || theirs(p, "text") !== undefined)
  /** Saves every field's words together, and keeps them in their fields if that fails. */
  const settle = async (mine = false) => {
    if (saving || (torn && !mine)) return
    if (!unsaved) return setTyped(Object.fromEntries(gone))
    setSaving(true)
    const saved = await save(worded)
    setSaving(false)
    // What he typed meanwhile began from what was just saved.
    if (saved) setTyped((now) => Object.fromEntries(Object.entries(now).flatMap(([key, value]) => {
      const p = worded.find((p) => key.startsWith(p.id + "."))
      return !p ? [[key, value]] : value.text === typed[key]?.text ? [] : [[key, { ...value, was: key.endsWith(".title") ? p.title : p.text }]]
    })))
  }
  const field = (piece: PlanDraftPiece, key: "title" | "text") => {
    const name = `${piece.id}.${key}`
    const set = (text?: string) => setTyped(({ [name]: before, ...rest }) => (text === undefined ? rest : { ...rest, [name]: { text, was: before?.was ?? piece[key] } }))
    return {
      value: typed[name]?.text ?? piece[key], disabled: still, theirs: theirs(piece, key), take: () => set(),
      onChange: (e: { target: { value: string } }) => set(e.target.value), onBlur: () => void settle(),
    }
  }
  const remove = <Sure ask="Remove this plan?" yes="Remove" label="Remove plan" icon={<X />} disabled={work.offline} onYes={() => run({ type: "plan.delete", plan: plan.id })} />
  const again = (text?: string) => run({ type: "plan.draft", plan: plan.id, text, was: pieces })
  const add = (words: string) => {
    const at = work.projects.find((p) => p.id === plan.project), remy = work.agents.find((a) => a.id === "remy")
    const id = "h" + crypto.randomUUID().slice(0, 8)
    return save([...pieces, { id, title: words.slice(0, 120), text: words, agent: "remy", runner: codes(at, remy) ? coderFor(work.coders, at, remy)?.id ?? BRAIN : BRAIN, after: [] }])
  }
  const start = async () => {
    setStarting(true)
    const went = await run({ type: "plan.start", plan: plan.id, pieces })
    setStarting(false)
    if (went) onStarted()
  }
  const wrong = pieces.some((p) => misplaced(work, p, plan.project))
  return (
    <Card label={"Plan: " + plan.title}>
      <div className="flex items-center gap-2 py-2 pr-2 pl-4">
        <button aria-expanded={open} disabled={!pieces.length} onClick={() => setOpen(!open)} className="flex min-w-0 flex-1 items-center gap-2 rounded text-left outline-none focus-visible:ring-2 focus-visible:ring-ring">
          <span className="min-w-0 truncate text-body font-semibold" title={plan.goal}>{plan.title}</span>
          <span role="status" className={cn("shrink-0 text-small text-muted-foreground", drafting && "work-pulse")}>{drafting ? "Planning…" : plan.state === "failed" ? "No plan" : count(pieces.length)}</span>
          {pieces.length > 0 && <ChevronDown className={cn("size-3.5 shrink-0 text-muted-foreground transition-transform", open && "rotate-180")} />}
        </button>
        {name && <span className="shrink-0 text-small text-muted-foreground">{name}</span>}
        {remove}
      </div>
      {plan.reason && !drafting && <p className={cn("flex items-center gap-1.5 px-4 pb-2 text-small", warn)}><CircleAlert className="size-3.5 shrink-0" />{plan.reason}</p>}
      {plan.state === "failed" && <div className="px-3 pb-3"><Button size="sm" variant="pill" disabled={work.offline} onClick={() => void again()}><RotateCw />Try again</Button></div>}
      {open && pieces.length > 0 && <>
        {stepsOf(pieces).map((step, n) => (
          <div key={n} role="group" aria-label={n ? "Step " + (n + 1) : "First"}>
            <p className="border-t bg-muted/40 px-4 py-1 text-small font-medium text-muted-foreground">{n ? "Then" : "First"}{step.length > 1 && " · at the same time"}</p>
            <ul className="[&>*+*]:border-t">{step.map((piece) => (
              <Piece key={piece.id} piece={piece} all={pieces} project={plan.project} still={still} title={field(piece, "title")} text={field(piece, "text")} change={(patch) => void change(piece.id, patch)}
                remove={pieces.length > 1 ? () => void save(pieces.filter((p) => p.id !== piece.id).map((p) => ({ ...p, after: p.after.filter((id) => id !== piece.id) }))) : undefined} />
            ))}</ul>
          </div>
        ))}
        {gone.map(([key, { text }]) => (
          <div key={key} className={cn("flex items-start gap-2 border-t px-4 py-2 text-small", warn)}><p className="min-w-0 flex-1 whitespace-pre-wrap">Not saved, its task is gone: {text}</p><Button size="xs" variant="pill" onClick={() => setTyped(({ [key]: _, ...rest }) => rest)}>Dismiss</Button></div>
        ))}
        {pieces.length < MAX_PIECES && <Line icon={<Plus />} label="Add a task" value={more} write={writeMore} disabled={still} send={() => void sendMore(add)} />}
        <Line icon={<RotateCw />} label="Ask Remy to change the plan" value={different} write={write} disabled={still} send={() => void send(again)} />
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-t py-2 pr-2 pl-4">
          <div className="min-w-40 flex-1 text-small text-muted-foreground">{outlook(work, pieces).map((line) => <p key={line}>{line}</p>)}</div>
          {unsaved ? <Button key="save" size="sm" className="rounded-full" disabled={still || saving} onClick={() => void settle(true)}>Save changes</Button>
            : <Button key="start" size="sm" className="rounded-full" disabled={still || wrong} onClick={(e) => { if (e.detail < 2) void start() }}><ArrowUp />{starting ? "Starting…" : "Start " + count(pieces.length)}</Button>}
        </div>
      </>}
    </Card>
  )
}

function Line({ icon, label, value, write, send, disabled }: { icon: ReactNode; label: string; value: string; write: (text: string) => void; send: () => void; disabled: boolean }) {
  return (
    <form className="flex items-center gap-2 border-t px-4 py-1 text-muted-foreground [&>svg]:size-3.5" onSubmit={(e) => { e.preventDefault(); if (!disabled) send() }}>
      {icon}
      <input aria-label={label} placeholder={label} value={value} disabled={disabled} maxLength={4000} onChange={(e) => write(e.target.value)} className="h-7 min-w-0 flex-1 bg-transparent text-body text-foreground outline-none placeholder:text-muted-foreground" />
      {value.trim() && <Button size="icon-xs" aria-label={"Send: " + label} disabled={disabled} className="rounded-full"><ArrowUp /></Button>}
    </form>
  )
}

type Field = { value: string; disabled: boolean; theirs?: string; take: () => void; onChange: (e: { target: { value: string } }) => void; onBlur: () => void }
function Piece({ piece, all, project, still, title, text, change, remove }: { piece: PlanDraftPiece; all: PlanDraftPiece[]; project: string; still: boolean; title: Field; text: Field; change: (patch: Partial<PlanDraftPiece>) => void; remove?: () => void }) {
  const work = useWork()
  const at = work.projects.find((p) => p.id === project)
  const coder = work.coders.find((c) => c.id === piece.runner)
  const wrong = misplaced(work, piece, project)
  // One that waits for this one, through others too, can't also go before it.
  const others = all.filter((p) => p !== piece && !waitsFor(p, all).has(piece.id))
  const before = all.filter((p) => piece.after.includes(p.id))
  const { theirs: newTitle, take: takeTitle, ...titled } = title, { theirs: newText, take: takeText, ...worded } = text
  const pill = "max-w-56 rounded-full font-normal text-muted-foreground"
  return (
    <li aria-label={piece.title} className="px-4 py-2">
      <div className="flex items-center gap-1">
        <input aria-label="Task" maxLength={120} {...titled} onKeyDown={(e) => { if (e.key === "Enter" && !e.nativeEvent.isComposing) e.currentTarget.blur() }} className="-mx-1 h-7 min-w-0 flex-1 truncate rounded px-1 text-body font-medium outline-none hover:bg-muted/60 focus-visible:bg-muted/60" />
        {remove && <Button size="icon-xs" variant="ghost" className="text-muted-foreground" aria-label={"Remove " + piece.title} disabled={still} onClick={remove}><X /></Button>}
      </div>
      <div className="-ml-2 flex flex-wrap items-center">
        <Pick label="Who does it" value={piece.agent} choices={agentChoices(work, false, project)} onPick={(agent) => { if (agent !== piece.agent) change({ agent, ...(work.agents.find((a) => a.id === agent)?.no_code && { runner: BRAIN }) }) }}>
          <Button size="xs" variant="ghost" disabled={still} className={pill} aria-label={"Done by " + nameOf(work, piece)}><User /><span className="truncate">{nameOf(work, piece)}</span></Button>
        </Pick>
        <Pick label="Computer" value={piece.runner} onPick={(runner) => { if (runner !== piece.runner) change({ runner }) }} choices={[{ value: BRAIN, label: "No computer", icon: <Cloud className="size-3.5" />, hint: "Can’t code" }, ...work.coders.map((c) => ({ value: c.id, label: c.name, icon: <Monitor className="size-3.5" />, hint: !takes(c, at) ? "No project" : c.online ? undefined : "Offline" }))]}>
          <Button size="xs" variant="ghost" disabled={still} className={cn(pill, wrong && warn)} aria-label={"Runs on " + (coder?.name ?? "no computer")}>{piece.runner === BRAIN ? <Cloud /> : <Monitor />}<span className="truncate">{wrong ?? coder?.name ?? "No computer"}</span></Button>
        </Pick>
        {(others.length > 0 || before.length > 0) && <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button size="xs" variant="ghost" disabled={still} className={pill} aria-label={before.length ? "Waits for " + before.map((p) => p.title).join(", ") : "Waits for nothing"}><Clock />{before.length > 0 && <span className="truncate">{before.length === 1 ? "After " + before[0].title : `After ${before.length} tasks`}</span>}</Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="w-64">
            {others.map((p) => <DropdownMenuCheckboxItem key={p.id} checked={piece.after.includes(p.id)} onSelect={(e) => e.preventDefault()} onCheckedChange={(on) => change({ after: on ? [...piece.after, p.id] : piece.after.filter((id) => id !== p.id) })}><span className="truncate">{p.title}</span></DropdownMenuCheckboxItem>)}
          </DropdownMenuContent>
        </DropdownMenu>}
      </div>
      {([[newTitle, takeTitle], [newText, takeText]] as const).map(([changed, take], n) => changed !== undefined && (
        <div key={n} className={cn("flex items-start gap-2 text-small", warn)}><p className="min-w-0 flex-1 whitespace-pre-wrap">Changed meanwhile: {changed}</p><Button size="xs" variant="pill" disabled={still} onClick={take}>Use this</Button></div>
      ))}
      {/* All of it shows, because it goes out as his words. */}
      <Textarea aria-label={"What " + nameOf(work, piece) + " is asked"} maxLength={4000} rows={text.value.split("\n").reduce((rows, line) => rows + 1 + Math.floor(line.length / 80), 0)} {...worded} className="-mx-1 min-h-0 w-auto self-stretch resize-none border-0 px-1 py-0.5 text-small text-muted-foreground hover:bg-muted/60 focus-visible:bg-muted/60 focus-visible:text-foreground focus-visible:ring-0 md:text-small dark:bg-transparent" />
    </li>
  )
}

/** A started plan: what each piece is doing, and what holds up the rest. */
export function PlanBoard({ plan, route, inspect, name, picking }: { plan: Plan; route: Route; inspect: Inspect; /** Its project, where more than one is in view. */ name?: string; picking?: Several }) {
  const work = useWork()
  const run = useRun()
  const { team } = family(work.threads)
  const left = plan.pieces.filter((p) => p.state === "blocked" || p.state === "waiting").length
  const busy = plan.pieces.some((p) => p.state === "going")
  return (
    <Card label={"Plan: " + plan.title}>
      <div className={cn("flex flex-wrap items-center gap-x-2 py-2 pl-4", busy ? "pr-4" : "pr-2")}>
        <h4 className="min-w-0 flex-1 truncate text-body font-semibold" title={plan.goal}>{plan.title}</h4>
        {name && <span className="text-small text-muted-foreground">{name}</span>}
        <span role="status" className="text-small text-muted-foreground">{plan.pieces.filter((p) => p.state === "done").length} of {plan.pieces.length} done</span>
        {!busy && <Sure ask={left ? `${count(left)} never started.` : "Close this plan?"} yes="Close" label="Close plan" icon={<X />} disabled={work.offline} onYes={() => run({ type: "plan.delete", plan: plan.id })} />}
      </div>
      {stepsOf(plan.pieces).map((step, n) => (
        <ul key={n} aria-label={n ? "Step " + (n + 1) : "First"} className="border-t [&>*+*]:border-t">
          {step.map((piece) => <PlanTask key={piece.id} plan={plan} piece={piece} team={team} route={route} inspect={inspect} picking={picking} />)}
        </ul>
      ))}
    </Card>
  )
}

/** What each state looks like. */
const tone = { going: "text-blue", waiting: "text-faint", blocked: warn, done: "text-event-green", failed: "text-destructive", stopped: "text-muted-foreground" }
export function PlanTask({ plan, piece, team, route, inspect, picking }: { plan: Plan; piece: PlanPiece; team: (t: Thread) => Thread[]; route: Route; inspect: Inspect; picking?: Several }) {
  const work = useWork()
  const run = useRun()
  const stop = useStopThread()
  const [sending, setSending] = useState(false)
  const thread = work.threads.find((t) => t.id === piece.thread)
  const on = thread && live(thread.state) ? thread : undefined
  const state = piece.state ?? "waiting"
  const helpers = on ? team(on).filter((t) => live(t.state)).length : 0
  const mark = on?.state === "needs_you" ? "blocked" : on ? "going" : state
  const says = on ? [on.stopping ? "Stopping" : stateWords[on.state!], ...(on.step && !on.stopping ? [on.step] : []), ...(helpers ? [`${helpers} ${helpers === 1 ? "helper" : "helpers"}`] : [])]
    : state === "waiting" ? ["After " + plan.pieces.filter((p) => piece.after.includes(p.id) && p.state !== "done").map((p) => p.title).join(", ")]
    : state === "blocked" ? ["Blocked", ...(piece.reason ? [piece.reason] : [])]
    : state === "going" ? ["Working"] : [stateWords[state], ...(piece.reason ? [piece.reason] : [])]
  const icon = mark === "done" ? <Check /> : mark === "waiting" || on?.state === "queued" ? <Clock /> : mark === "going" ? <span className="size-2 rounded-full bg-current work-pulse" /> : mark === "stopped" ? <Square /> : <CircleAlert />
  return (
    <li aria-label={piece.title} data-state={state} className="flex flex-wrap items-center gap-x-2 gap-y-1 px-4 py-2">
      <span aria-hidden className={cn("flex h-5 w-3.5 shrink-0 items-center justify-center self-start [&>svg]:size-3.5", on?.state === "queued" ? "text-faint" : tone[mark])}>{icon}</span>
      <div className="min-w-40 flex-1">
        {thread ? <button onClick={() => route.open(thread)} className="block max-w-full truncate rounded text-left text-body font-medium outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring">{piece.title}</button>
          : <span className="block truncate text-body font-medium">{piece.title}</span>}
        <p className={cn("truncate text-small text-muted-foreground", (mark === "blocked" || mark === "failed") && tone[mark])} title={says.join(" · ")}>{says.join(" · ")}</p>
        {picking && on && <PickTask thread={on} several={picking} />}
      </div>
      <span className="flex shrink-0 items-center gap-2 text-small text-muted-foreground">
        {nameOf(work, piece)}{thread?.runner && <span className="max-w-32 truncate">{thread.runner}</span>}{on?.started_at && on.state !== "queued" && <Since from={on.started_at} />}
      </span>
      {thread && !picking && <Results thread={thread} inspect={inspect} />}
      {state === "blocked" && !on && <Button size="xs" variant="pill" disabled={sending || work.offline} onClick={async () => { setSending(true); await run({ type: "plan.go", plan: plan.id, piece: piece.id }); setSending(false) }}>Start anyway</Button>}
      {on && !on.stopping && !picking && <Sure ask="Stop it?" yes="Stop" label={"Stop: " + piece.title} icon={<Square className="size-3! fill-current" />} disabled={work.offline} onYes={() => stop(on.id)} />}
    </li>
  )
}

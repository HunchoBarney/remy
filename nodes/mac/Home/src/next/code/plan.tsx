import { ArrowUp, CircleAlert, Clock, Cloud, Monitor, Paperclip, Plus, RotateCw, User, X } from "lucide-react"
import { useLayoutEffect, useRef, useState, type ReactNode } from "react"
import { Button } from "@/components/ui/button"
import { DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { Textarea } from "@/components/ui/textarea"
import { useWords } from "@/hooks/use-words"
import { cn } from "@/lib/utils"
import { useClient } from "@/state"
import { count as countFiles, type FileInfo } from "@/work/files"
import { unfit } from "@/work/unfit"
import { available, coderFor, codes, takes } from "@/work/from-core"
import { BRAIN, draftOf, MAX_PIECES, samePieces, stepsOf, type Command, type Plan, type PlanDraftPiece, type Work } from "@/work/model"
import { UNSURE } from "@/work/refused"
import { useRun, useWork } from "@/work/store"
import { ConnectPlan } from "../subscription"
import { useBoxWords } from "../ask"
import { agentChoices, Pick, useLine } from "../bits"
import { Repositories } from "./repos"

const warn = "text-[color:light-dark(#b54a20,#ffab82)]"

const count = (n: number) => `${n} ${n === 1 ? "task" : "tasks"}`
const nameOf = (work: Work, piece: PlanDraftPiece) => (work.agents.find((a) => a.id === piece.agent) ?? work.gone?.find((a) => a.id === piece.agent))?.name ?? "Someone"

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
  const at = work.projects.find((p) => p.id === project)
  return !coder ? "Choose a computer" : takes(coder, at) ? undefined : at?.folders?.length ? coder.name + " doesn’t have this project" : "Needs a repository"
}

/** Those of the goal's files this task gets. One he removed is in none. */
const filesOf = (piece: PlanDraftPiece, files: FileInfo[] = []) => files.filter(({ id }) => piece.files?.includes(id))
/** Why the one who does it can't take its files. */
const unread = (work: Work, piece: PlanDraftPiece, files?: FileInfo[]) => {
  const coder = work.coders.find((c) => c.id === piece.runner)
  return coder || piece.runner === BRAIN ? unfit(filesOf(piece, files), coder) : undefined
}

const SEND_FIRST = "Send or clear the change you’re writing first"
/** Words in a field that aren't saved, by piece and field, and what was there when he began. */
type Typed = Record<string, { text: string; was: string }>
const untyped: Typed = {}

export function teamMacs(work: Work, project: string, id: string) {
  const agent = work.agents.find((a) => a.id === id)
  if (!agent || agent.no_code || agent.paused || agent.deleted || !work.subscription || work.subscription.problem) return []
  const at = work.projects.find((p) => p.id === project)
  return available(work, agent, project).filter((mac) => mac.online && mac.kind === "mac" && takes(mac, at))
}

const task = (text: string, runner: string): PlanDraftPiece => ({
  id: "h" + crypto.randomUUID().slice(0, 8), title: text.split("\n")[0].replaceAll("\t", " ").trim().slice(0, 120), text, agent: "remy", runner, after: [],
})

export function TeamPlan({ project, initial, cancel, review }: { project: string; initial: string; cancel: () => void; review: (id: string) => void }) {
  const work = useWork(), run = useRun()
  const [goal, setGoal] = useState("")
  const [text, setText] = useState("")
  const [runner, setRunner] = useState(initial)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string>()
  const active = useRef(false)
  useLayoutEffect(() => {
    active.current = true
    return () => { active.current = false }
  }, [])
  const last = useRef<Extract<Command, { type: "plan.manual" }>>(undefined)
  if (work.subscription?.problem) return <ConnectPlan problem={work.subscription.problem} />
  const at = work.projects.find((p) => p.id === project)
  const macs = teamMacs(work, project, "remy")
  const mac = macs.find((m) => m.id === runner)
  const ready = !saving && !work.offline && work.manualPlans && work.plans && mac && goal.trim() && text.trim()
  const save = async () => {
    if (!ready) return
    setSaving(true)
    setError(undefined)
    const saved = last.current
    if (!saved || saved.project !== project || saved.goal !== goal.trim() || saved.pieces[0].text !== text.trim() || saved.pieces[0].runner !== runner) {
      last.current = { type: "plan.manual", project, goal: goal.trim(), pieces: [task(text.trim(), runner)], key: crypto.randomUUID() }
    }
    const answer = await run(last.current!, setError)
    setSaving(false)
    if (active.current && answer?.id) review(answer.id)
  }
  return (
    <section aria-label="Team plan" className="space-y-4">
      <header>
        <h2 className="wrap-anywhere text-lead font-semibold">Team plan · {at?.name ?? "Project unavailable"}</h2>
        <p className="mt-1 text-small text-muted-foreground">Start with one task. Add the rest and choose who does what before anything runs.</p>
      </header>
      <label className="block text-body">Goal
        <Textarea autoFocus rows={2} maxLength={4000} className="mt-1 max-h-32" value={goal} disabled={saving} onChange={(e) => setGoal(e.target.value)} />
      </label>
      <label className="block text-body">First task
        <Textarea rows={3} maxLength={4000} className="mt-1 max-h-40" placeholder="What should the first agent do?" value={text} disabled={saving} onChange={(e) => setText(e.target.value)} />
      </label>
      {error && <p role="status" className={cn("text-small wrap-anywhere", warn)}>{error === UNSURE ? "Save not confirmed. Check your plans or save again without changes. Saving edits creates a new plan." : error}</p>}
      {!mac && <p role="status" className="text-small text-muted-foreground">Choose a connected Mac with this project open.</p>}
      <div className="flex flex-wrap items-center gap-2">
        <Pick label="Computer" value={runner} onPick={setRunner} choices={macs.map((m) => ({ value: m.id, label: m.name }))}>
          <Button variant="ghost" size="sm" className="mr-auto max-w-full" disabled={saving || !macs.length}><Monitor /><span className="truncate">{mac?.name ?? "Choose Mac"}</span></Button>
        </Pick>
        <Button variant="ghost" size="sm" disabled={saving} onClick={cancel}>Cancel</Button>
        <Button variant="primary" size="sm" disabled={!ready} onClick={() => void save()}>{saving ? "Saving…" : "Save draft"}</Button>
      </div>
    </section>
  )
}

/** The plan before it starts, his to change. */
export function PlanDraft({ plan, removed }: { plan: Plan; removed?: () => void }) {
  const work = useWork()
  const run = useRun()
  const { words } = useClient()
  const place = "plan:" + plan.id
  const [typed = untyped] = useWords<Typed>(place)
  const setTyped = (change: Typed | ((now: Typed) => Typed)) => {
    const next = typeof change === "function" ? change(words.get<Typed>(place) ?? untyped) : change
    words.set(place, Object.keys(next).length ? next : undefined)
  }
  const [starting, setStarting] = useState(false)
  const [more, writeMore, sendMore] = useLine("more:" + plan.id)
  /** What he is asking Remy to change in it, beside this. */
  const [asking] = useBoxWords(place)
  const drafting = plan.state === "drafting"
  const [saving, setSaving] = useState(false)
  const [repair, setRepair] = useState<{ was: PlanDraftPiece[]; revision?: number; pieces: PlanDraftPiece[] }>()
  const original = plan.pieces.map(draftOf)
  const pieces = repair?.pieces ?? original
  const stale = repair && !saving && (repair.revision !== plan.revision || !samePieces(original, repair.was))
  const still = drafting || starting || Boolean(work.offline || work.subscription?.problem || stale || (repair && (saving || !work.subscription)))
  const unavailable = (p: PlanDraftPiece) => !teamMacs(work, plan.project, p.agent).some((mac) => mac.id === p.runner)
  const unsupported = work.subscription && pieces.some(unavailable)
  const [pending, setPending] = useState(0)
  const [error, setError] = useState<string>()
  const save = async (next: PlanDraftPiece[]) => {
    setPending((n) => n + 1)
    setError(undefined)
    try { return await run({ type: "plan.update", plan: plan.id, pieces: next, was: repair?.was ?? original, expect: repair?.revision }, setError) }
    finally { setPending((n) => n - 1) }
  }
  const edit = (next: PlanDraftPiece[]) => {
    if (still) return
    if (repair || unsupported || (work.subscription && next.some(unavailable))) {
      setError(undefined)
      setRepair({ was: repair?.was ?? original, revision: repair?.revision ?? plan.revision, pieces: next })
    } else void save(next)
  }
  const change = (id: string, patch: Partial<PlanDraftPiece>) => edit(pieces.map((p) => (p.id === id ? { ...p, ...patch } : p)))
  /** What someone else made of a field while his words were in it, which only he can choose between. */
  const theirs = (piece: PlanDraftPiece, key: "title" | "text") => {
    const mine = typed[`${piece.id}.${key}`]
    return mine && !saving && mine.was !== piece[key] && mine.text.trim() !== piece[key] ? piece[key] : undefined
  }
  const worded = pieces.map((p) => ({ ...p, title: typed[p.id + ".title"]?.text.trim() ?? p.title, text: typed[p.id + ".text"]?.text.trim() ?? p.text }))
  const matched = stale && repair?.revision !== plan.revision && samePieces(original, worded)
  const blank = worded.some((p) => !p.title || !p.text)
  const unsaved = Boolean(repair) || !samePieces(worded, pieces)
  /** His words for tasks that are no longer in the plan. */
  const gone = Object.entries(typed).filter(([key, { text }]) => text.trim() && !pieces.some((p) => key.startsWith(p.id + ".")))
  const torn = pieces.some((p) => theirs(p, "title") !== undefined || theirs(p, "text") !== undefined)
  /** Saves every field's words together, and keeps them in their fields if that fails. */
  const settle = async (mine = false) => {
    if (blank || saving || unsupported || (repair && (still || !mine || pending || wrong)) || (torn && !mine)) return
    if (!unsaved) return setTyped(Object.fromEntries(gone))
    setSaving(true)
    const saved = await save(worded)
    if (saved) setRepair(undefined)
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
  const remove = <Sure ask="Remove this plan?" yes="Remove" label="Remove plan" icon={<X />} disabled={work.offline} onYes={() => { removed?.(); return run({ type: "plan.delete", plan: plan.id }) }} />
  const add = (words: string) => {
    const at = work.projects.find((p) => p.id === plan.project), remy = work.agents.find((a) => a.id === "remy")
    const runner = work.subscription ? pieces[0].runner : codes(at, remy) ? coderFor(work.coders, at, remy)?.id ?? BRAIN : BRAIN
    return save([...pieces, task(words, runner)])
  }
  const start = async () => {
    setStarting(true)
    await run({ type: "plan.start", plan: plan.id, pieces, expect: plan.revision })
    setStarting(false)
  }
  /** Words he meant for the plan come before Start: a task not added yet, or a change not asked for. */
  const adding = pieces.length < MAX_PIECES && Boolean(more.trim()), waits = Boolean(asking.trim())
  const wrong = unsupported || pieces.some((p) => misplaced(work, p, plan.project) || unread(work, p, plan.files))
  const unused = drafting ? [] : (plan.files ?? []).filter(({ id }) => !pieces.some((p) => p.files?.includes(id)))
  const notes = blank ? ["Give every task a title and instructions."] : waits ? [SEND_FIRST] : [...outlook(work, pieces), ...(unused.length ? [`No task gets ${unused.length === 1 ? unused[0].name : countFiles(unused)}`] : [])]
  const project = work.projects.find((p) => p.id === plan.project)
  return (
    <>
      <header className="flex h-9 shrink-0 items-center gap-2 pr-3 pl-4">
        <h2 className="text-body font-semibold">Plan</h2>
        <span role="status" className="min-w-0 flex-1 truncate text-small text-muted-foreground">{drafting ? "Remy is writing it" : plan.state === "failed" ? "Not made" : count(pieces.length)}</span>
        {remove}
      </header>
      {plan.reason && !drafting && <p className={cn("flex items-start gap-1.5 px-4 pb-2 text-small", warn)}><CircleAlert className="mt-px size-3.5 shrink-0" />{plan.reason}</p>}
      {error && !matched && <p role="alert" className={cn("px-4 pb-2 text-small wrap-anywhere", warn)}>{error}</p>}
      {matched ? <p role="status" className="px-4 pb-2 text-small text-muted-foreground">The saved plan matches your changes.</p> : stale && <p role="alert" className={cn("px-4 pb-2 text-small", warn)}>This plan changed elsewhere. Reset tasks to review the latest plan. Your typed edits stay.</p>}
      {!stale && unsupported && <p role="status" className="px-4 pb-2 text-small text-muted-foreground">{work.subscription?.problem ?? "Choose a coding agent and a connected Mac with this project open for each task."}</p>}
      {!work.subscription && plan.state === "failed" && <div className="space-y-2 px-4 pb-3">{waits && <p className="text-small text-muted-foreground">{SEND_FIRST}</p>}<Button size="sm" variant="pill" className="rounded-full" disabled={work.offline || waits} onClick={() => void run({ type: "plan.draft", plan: plan.id, was: pieces })}><RotateCw />Try again</Button></div>}
      {pieces.length > 0 && <>
        <div className="min-h-0 flex-1 overflow-y-auto pb-2">
        {stepsOf(pieces).map((step, n) => (
          <div key={n} role="group" aria-label={n ? "Step " + (n + 1) : "First"}>
            <p className="px-4 pt-2 pb-1 text-small font-medium text-foreground/70">{n ? "Then" : "First"}{step.length > 1 && " · at the same time"}</p>
            <ul className="[&>*+*]:border-t">{step.map((piece) => (
              <Piece key={piece.id} piece={piece} all={pieces} files={plan.files} project={plan.project} still={still} title={field(piece, "title")} text={field(piece, "text")} change={(patch) => void change(piece.id, patch)}
                remove={pieces.length > 1 ? () => edit(pieces.filter((p) => p.id !== piece.id).map((p) => ({ ...p, after: p.after.filter((id) => id !== piece.id) }))) : undefined} />
            ))}</ul>
          </div>
        ))}
        {gone.map(([key, { text }]) => (
          <div key={key} className={cn("flex items-start gap-2 border-t px-4 py-2 text-small", warn)}><p className="min-w-0 flex-1 whitespace-pre-wrap">Not saved, its task is gone: {text}</p><Button size="xs" variant="pill" onClick={() => setTyped(({ [key]: _, ...rest }) => rest)}>Dismiss</Button></div>
        ))}
        {pieces.length < MAX_PIECES && <Line icon={<Plus />} label="Add a task" value={more} write={writeMore} disabled={still || pending > 0 || Boolean(repair || unsupported)} send={() => void sendMore(add)} />}
        </div>
        {project && !project.repo && pieces.some((p) => misplaced(work, p, project.id) && work.coders.some((c) => c.id === p.runner)) && <div className="shrink-0 border-t px-1 py-1.5"><Repositories project={project} /></div>}
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-t py-2.5 pr-4 pl-4">
          <div className="min-w-40 flex-1 text-small text-muted-foreground">{notes.map((line) => <p key={line} className="wrap-anywhere">{line}</p>)}</div>
          {repair && !matched && <Button size="sm" variant="ghost" disabled={saving} onClick={() => { setError(undefined); setRepair(undefined) }}>Reset tasks</Button>}
          {matched ? <Button key="review" size="sm" variant="primary" className="rounded-full" onClick={() => { setError(undefined); setRepair(undefined); setTyped(Object.fromEntries(gone)) }}>Review saved plan</Button>
            : unsaved ? <Button key="save" size="sm" variant="primary" className="rounded-full" disabled={still || saving || blank || Boolean(unsupported || (repair && (wrong || pending)))} onClick={() => void settle(true)}>Save changes</Button>
            : adding ? <Button key="add" size="sm" variant="primary" className="rounded-full" disabled={still || pending > 0 || Boolean(unsupported)} onClick={() => void sendMore(add)}>Add this task</Button>
            : <Button key={plan.revision ?? "start"} size="sm" variant="primary" className="rounded-full" disabled={still || wrong || waits || saving || pending > 0} onClick={(e) => { if (e.detail < 2) void start() }}><ArrowUp />{starting ? "Starting…" : "Start " + count(pieces.length)}</Button>}
        </div>
      </>}
    </>
  )
}

function Line({ icon, label, value, write, send, disabled }: { icon: ReactNode; label: string; value: string; write: (text: string) => void; send: () => void; disabled: boolean }) {
  return (
    <form className="flex items-center gap-2 border-t px-4 py-1 text-muted-foreground [&>svg]:size-3.5" onSubmit={(e) => { e.preventDefault(); if (!disabled) send() }}>
      {icon}
      <input aria-label={label} placeholder={label} value={value} disabled={disabled} maxLength={4000} onChange={(e) => write(e.target.value)} className="h-7 min-w-0 flex-1 bg-transparent text-body text-foreground outline-none placeholder:text-muted-foreground" />
      {value.trim() && <Button size="icon-xs" variant="primary" aria-label={"Send: " + label} disabled={disabled} className="rounded-full"><ArrowUp /></Button>}
    </form>
  )
}

type Field = { value: string; disabled: boolean; theirs?: string; take: () => void; onChange: (e: { target: { value: string } }) => void; onBlur: () => void }
function Piece({ piece, all, files, project, still, title, text, change, remove }: { piece: PlanDraftPiece; all: PlanDraftPiece[]; /** Those he sent with the goal. */ files?: FileInfo[]; project: string; still: boolean; title: Field; text: Field; change: (patch: Partial<PlanDraftPiece>) => void; remove?: () => void }) {
  const work = useWork()
  const at = work.projects.find((p) => p.id === project)
  const coder = work.coders.find((c) => c.id === piece.runner)
  const wrong = misplaced(work, piece, project)
  // One that waits for this one, through others too, can't also go before it.
  const others = all.filter((p) => p !== piece && !waitsFor(p, all).has(piece.id))
  const before = all.filter((p) => piece.after.includes(p.id))
  const { theirs: newTitle, take: takeTitle, ...titled } = title, { theirs: newText, take: takeText, ...worded } = text
  const its = filesOf(piece, files), no = unread(work, piece, files)
  const pill = "max-w-full rounded-full font-normal text-muted-foreground"
  const agents = agentChoices(work, false, project).filter((a) => !work.subscription || teamMacs(work, project, a.value).length)
  const computers = work.subscription ? teamMacs(work, project, piece.agent) : work.coders
  const missingAgent = work.subscription && !agents.some((a) => a.value === piece.agent)
  const missingMac = work.subscription && !computers.some((m) => m.id === piece.runner)
  const assign = (agent: string) => {
    if (agent === piece.agent) return
    if (!work.subscription) return change({ agent, ...(work.agents.find((a) => a.id === agent)?.no_code && { runner: BRAIN }) })
    change({ agent })
  }
  return (
    <li aria-label={piece.title} className="px-4 py-2">
      <div className="flex items-center gap-1">
        <input aria-label="Task" maxLength={120} {...titled} onKeyDown={(e) => { if (e.key === "Enter" && !e.nativeEvent.isComposing) e.currentTarget.blur() }} className="-mx-1 h-7 min-w-0 flex-1 truncate rounded px-1 text-body font-medium outline-none hover:bg-muted/60 focus-visible:bg-muted/60" />
        {remove && <Button size="icon-xs" variant="ghost" className="text-muted-foreground" aria-label={"Remove " + piece.title} disabled={still} onClick={remove}><X /></Button>}
      </div>
      <div className="-ml-2 flex flex-wrap items-center">
        <Pick label="Who does it" value={piece.agent} choices={agents} onPick={assign}>
          <Button size="xs" variant="ghost" disabled={still} className={cn(pill, missingAgent && warn)} aria-label={"Done by " + nameOf(work, piece)}><User /><span className="truncate">{missingAgent ? "Choose agent" : nameOf(work, piece)}</span></Button>
        </Pick>
        <Pick label="Computer" value={piece.runner} onPick={(runner) => { if (runner !== piece.runner) change({ runner }) }} choices={[...(work.subscription ? [] : [{ value: BRAIN, label: "No computer", icon: <Cloud className="size-3.5" />, hint: "Can’t code" }]), ...computers.map((c) => ({ value: c.id, label: c.name, icon: <Monitor className="size-3.5" />, hint: !takes(c, at) ? "No project" : c.online ? undefined : "Offline" }))]}>
          <Button size="xs" variant="ghost" disabled={still || Boolean(missingAgent)} className={cn(pill, (wrong || missingMac) && warn)} aria-label={"Runs on " + (coder?.name ?? "no computer")}>{piece.runner === BRAIN ? <Cloud /> : <Monitor />}<span className="truncate">{missingMac ? "Choose Mac" : wrong ?? coder?.name ?? "No computer"}</span></Button>
        </Pick>
        {(others.length > 0 || before.length > 0) && <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button size="xs" variant="ghost" disabled={still} className={pill} aria-label={before.length ? "Waits for " + before.map((p) => p.title).join(", ") : "Waits for nothing"}><Clock /><span className="truncate">{before.length ? "After " + before.map((p) => p.title).join(", ") : "Wait for…"}</span></Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="w-64">
            {others.map((p) => <DropdownMenuCheckboxItem key={p.id} checked={piece.after.includes(p.id)} onSelect={(e) => e.preventDefault()} onCheckedChange={(on) => change({ after: on ? [...piece.after, p.id] : piece.after.filter((id) => id !== p.id) })}><span className="truncate">{p.title}</span></DropdownMenuCheckboxItem>)}
          </DropdownMenuContent>
        </DropdownMenu>}
        {files && <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button size="xs" variant="ghost" disabled={still} className={cn(pill, no && warn)} aria-label={its.length ? "Gets " + its.map(({ name }) => name).join(", ") : "Gets no files"}><Paperclip />{its.length > 0 && <span className="truncate">{its.length === 1 ? its[0].name : countFiles(its)}</span>}</Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="w-64">
            {files.map(({ id, name }) => <DropdownMenuCheckboxItem key={id} checked={its.some((file) => file.id === id)} onSelect={(e) => e.preventDefault()} onCheckedChange={(on) => change({ files: files.filter((file) => (file.id === id ? on : its.includes(file))).map((file) => file.id) })}><span className="truncate" title={name}>{name}</span></DropdownMenuCheckboxItem>)}
          </DropdownMenuContent>
        </DropdownMenu>}
      </div>
      {no && <p className={cn("text-small", warn)}>{no}</p>}
      {([[newTitle, takeTitle], [newText, takeText]] as const).map(([changed, take], n) => changed !== undefined && (
        <div key={n} className={cn("flex items-start gap-2 text-small", warn)}><p className="min-w-0 flex-1 whitespace-pre-wrap">Changed meanwhile: {changed}</p><Button size="xs" variant="pill" disabled={still} onClick={take}>Use this</Button></div>
      ))}
      {/* All of it shows, because it goes out as his words. */}
      <Textarea aria-label={"What " + nameOf(work, piece) + " is asked"} maxLength={4000} rows={text.value.split("\n").reduce((rows, line) => rows + 1 + Math.floor(line.length / 80), 0)} {...worded} className="-mx-1 min-h-0 w-auto self-stretch resize-none border-0 px-1 py-0.5 text-small text-muted-foreground hover:bg-muted/60 focus-visible:bg-muted/60 focus-visible:text-foreground focus-visible:ring-0 md:text-small dark:bg-transparent" />
    </li>
  )
}

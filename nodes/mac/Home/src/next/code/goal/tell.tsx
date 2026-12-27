import { type ReactNode } from "react"
import { Users } from "lucide-react"
import { Button } from "@/components/ui/button"
import { DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { useWords } from "@/hooks/use-words"
import { useClient } from "@/state"
import { live, MAX_TOLD, type Command, type Project, type Thread, type Told, type Work } from "@/work/model"
import { useStore, useWork } from "@/work/store"
import { agentOf, stateWords } from "../../bits"
import type { Route } from "../../route"
import { Mark, Words } from "./bits"
import { agentName, alone, type Goal } from "./goals"

type Tell = Extract<Command, { type: "tell" }>
/** The work he picked, not just its conversation: what starts there later is never told. */
interface Picked { thread: string; run: string; title: string }
interface Kept {
  /** Who gets it: everyone at work, or those he picked. Left out for the goal's own choice. */
  to?: "all" | "lead" | Picked[]
  sending?: boolean
  /** A press on its way, or one the brain didn't answer, kept until he changes something, so sending it again is the same press. */
  sent?: Tell
}
const none: Kept = {}

/** Why this task can't be told anything now. */
export const unable = (t?: Thread) =>
  !t ? "No longer here" : !live(t.state) ? stateWords[t.state ?? "done"] : t.stopping ? "Stopping" : t.state === "needs_you" ? "Waiting for your answer" : t.run ? undefined : t.state === "queued" ? "Hasn’t started yet" : "Can’t take messages"
const now = (work: Work, picked: Picked) => {
  const t = work.threads.find((one) => one.id === picked.thread)
  return t?.run && t.run !== picked.run ? "On to other work now" : unable(t)
}
const nameIn = (work: Work, goal: Goal, t: Thread) => (alone(goal) || !goal.team.includes(t) ? t.title : agentName(work, goal, t))
const several = (n: number) => `${n} ${n === 1 ? "agent" : "agents"}`

/** Who hears what he types beside a goal, and sending it to each of them once. */
export function useTell(goal: Goal) {
  const work = useWork()
  const store = useStore()
  const { words } = useClient()
  const place = "tell:" + goal.id
  const [it = none] = useWords<Kept>(place)
  const set = (patch: Partial<Kept>) => {
    const now = { ...words.get<Kept>(place), ...patch }, { to, sent } = now
    words.set(place, to || sent || now.sending ? now : undefined, to || sent ? { to, sent } : undefined)
  }
  const able = goal.team.filter((t) => t.project === goal.project && !unable(t))
  const beside = work.tells ? work.threads.filter((t) => t.project === goal.project && t !== goal.lead && !goal.team.includes(t) && !unable(t)) : []
  const usual = goal.plan ? "all" : "lead", to = it.to ?? usual
  const picked = Array.isArray(to) ? to : []
  const left = it.sent ? [] : picked.flatMap((p) => { const why = now(work, p); return why ? [`${p.title}: ${why.toLowerCase()}`] : [] })
  const runs = it.sent?.runs ?? (to === "all" ? able.map((t) => t.run!) : picked.filter((p) => !now(work, p)).map((p) => p.run))
  return {
    to, usual, able, beside, left, count: runs.length, sending: it.sending, can: Boolean(work.tells), again: Boolean(it.sent && !it.sending),
    /** One message goes to so many at most, and never quietly to fewer than it says. */
    crowd: to === "all" && able.length > MAX_TOLD,
    choose: (next: "all" | "lead") => set({ to: next, sent: undefined }),
    /** Nobody he chose can hear him now, where the conversation's own agent still can. */
    lost: !goal.plan && to !== "lead" && !it.sent && !runs.length,
    pick: (t: Thread, on: boolean) => {
      const rest = picked.filter((p) => p.thread !== t.id && !now(work, p)), next = on ? [...rest, { thread: t.id, run: t.run!, title: nameIn(work, goal, t) }] : rest
      set({ to: next.length ? next : undefined, sent: undefined })
    },
    has: (t: Thread) => picked.some((p) => p.thread === t.id),
    full: picked.filter((p) => !now(work, p)).length >= MAX_TOLD,
    changed: () => { if (it.sent) set({ sent: undefined }) },
    send: async (text: string) => {
      const command: Tell = it.sent ?? { type: "tell", project: goal.project, runs, text, key: crypto.randomUUID() }
      set({ sending: true, sent: command })
      if (await store.run(command)) { set({ sending: false, sent: undefined }); return true }
      const failure = store.failure(command)
      set({ sending: false, sent: failure === "refused" ? undefined : failure === "unsent" ? it.sent : command })
    },
  }
}
export type Telling = ReturnType<typeof useTell>

/** Picks who hears it: one, some or everyone at work here, and others at work in the same project. */
export function To({ goal, tell, open, setOpen }: { goal: Goal; tell: Telling; /** Kept by the box's owner, because picking someone changes the box around this. */ open: boolean; setOpen: (open: boolean) => void }) {
  const work = useWork()
  const { to, able, beside } = tell
  const lead = !goal.plan && goal.lead
  /** Each of them by name, unless that is only who hears him anyway. */
  const named = able.length > 1 || (to !== tell.usual && Boolean(goal.plan)) || able.some((t) => lead && t !== lead)
  if (!work.tells || (!named && !beside.length && to === tell.usual)) return null
  const says = to === "lead" ? undefined : to === "all" ? "Everyone" : to.length === 1 ? to[0].title : several(to.length)
  const row = (t: Thread) => (
    <DropdownMenuCheckboxItem key={t.id} checked={tell.has(t)} disabled={tell.full && !tell.has(t)} onSelect={(e) => e.preventDefault()} onCheckedChange={(on) => tell.pick(t, on)}>
      <span className="truncate" title={t.title}>{nameIn(work, goal, t)}</span>
    </DropdownMenuCheckboxItem>
  )
  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <DropdownMenuTrigger asChild>
        <Button type="button" variant="ghost" size={says ? "sm" : "icon-sm"} disabled={tell.sending} aria-label={"To " + (says ?? agentOf(work, goal.lead?.agent)?.name ?? "one agent")} title="Who gets it" className="max-w-36 shrink-0 rounded-full px-2 font-normal text-muted-foreground"><Users />{says && <span className="truncate">{says}</span>}</Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="max-h-80 w-60">
        {lead && <DropdownMenuCheckboxItem checked={to === "lead"} onCheckedChange={() => tell.choose("lead")}><span className="truncate">Only {agentOf(work, lead.agent)?.name}</span></DropdownMenuCheckboxItem>}
        {able.length > 1 && <DropdownMenuCheckboxItem checked={to === "all"} disabled={able.length > MAX_TOLD} onCheckedChange={() => tell.choose("all")} className="whitespace-nowrap">Everyone at work<span className="ml-auto pl-2 text-small text-muted-foreground tabular">{able.length > MAX_TOLD ? MAX_TOLD + " at most" : able.length}</span></DropdownMenuCheckboxItem>}
        {named && able.length > 0 && <>{(lead || able.length > 1) && <DropdownMenuSeparator />}{able.map(row)}</>}
        {beside.length > 0 && <>{(lead || able.length > 0) && <DropdownMenuSeparator />}<DropdownMenuLabel className="text-small font-normal text-muted-foreground">Also at work in {work.projects.find((p) => p.id === goal.project)?.name}</DropdownMenuLabel>{beside.map(row)}</>}
        {!lead && !able.length && !beside.length && <DropdownMenuItem disabled>No one is at work</DropdownMenuItem>}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

const meaning = "“Got it” means the agent accepted the message, not that it acted on it."

const receipt = (one: Told) => {
  const has = one.targets.filter((t) => t.state === "taken").length, all = one.targets.length
  return has === all ? `Sent to ${several(all)}` : `${has} of ${all} got it`
}

export function GroupMessages({ project }: { project: Project }) {
  const work = useWork()
  const messages = work.told?.filter((one) => one.project === project.id)
  if (!messages?.length) return null
  return (
    <Popover modal>
      <PopoverTrigger asChild>
        <Button type="button" variant="ghost" size="sm" className="w-full justify-start gap-2.5 px-2.5 font-normal text-sidebar-foreground/70"><Users />Group messages</Button>
      </PopoverTrigger>
      <PopoverContent align="start" collisionPadding={8} aria-label="Group messages" className="max-h-[min(75vh,var(--radix-popover-content-available-height))] w-96 max-w-[calc(100vw-1rem)] overflow-y-auto wrap-anywhere">
        <div>
          <h2 className="font-medium">Recent messages in {project.name}</h2>
          <p className="text-muted-foreground">{meaning}</p>
        </div>
        {messages.map((one) => (
          <details key={one.id} className="shrink-0 border-t pt-2">
            <summary className="rounded outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60">
              <time className="text-muted-foreground tabular">{new Date(one.at).toLocaleString()}</time>
              <span className="mt-0.5 block">{one.text}</span>
              <span className="text-muted-foreground">{receipt(one)}</span>
            </summary>
            <ul aria-label="Who got it" className="mt-2 space-y-2 text-muted-foreground">{one.targets.map((target) => <Target key={target.run} target={target} told={one} work={work} />)}</ul>
          </details>
        ))}
      </PopoverContent>
    </Popover>
  )
}

/** What he told several, and which of them have it. */
export function ToldLine({ told, route }: { told: Told; route: Route }) {
  const work = useWork()
  const missed = told.targets.some((t) => t.state === "missed" || t.state === "unconfirmed")
  return (
    <div>
      <Words entry={{ kind: "you", id: told.id, at: told.at, text: told.text }} />
      <details className="mt-1 text-small text-muted-foreground" open={missed}>
        <summary className="ml-auto w-fit cursor-default list-none rounded-md outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60">{receipt(told)}</summary>
        <p className="my-1 text-right">{meaning}</p>
        <ul aria-label="Who got it" tabIndex={0} className="max-h-52 space-y-1 overflow-y-auto">{told.targets.map((target) => <Target key={target.run} {...{ target, told, route, work }} />)}</ul>
      </details>
    </div>
  )
}
function Target({ target, told, route, work }: { target: Told["targets"][number]; told: Told; route?: Route; work: Work }): ReactNode {
  const t = work.threads.find((one) => one.id === target.thread && one.project === told.project && one.run === target.run)
  const shared = told.targets.some((one) => one.run !== target.run && one.title === target.title)
  const worker = t && shared ? agentOf(work, t.agent)?.name : undefined
  const title = target.title || t?.title || "A deleted task"
  const label = worker ? `${worker} · ${title}` : title
  const away = t && work.coders.find((c) => c.id === t.runner_id && !c.online)
  const bad = target.state === "missed" || target.state === "unconfirmed"
  const says = target.state === "taken" ? "Got it" : target.state === "waiting" ? (!t || t.stopping || !live(t.state) || work.offline ? "Not confirmed yet" : away ? `Goes when ${away.name} is back online` : "On its way")
    : [target.state === "missed" ? "Didn’t get it." : "Can’t tell if it got this.", target.reason].filter(Boolean).join(" ")
  return (
    <li className="flex items-baseline gap-2 wrap-anywhere">
      {bad ? <span className="shrink-0"><Mark state="failed" /></span> : <span className="w-3 shrink-0" />}
      {route && t ? <button type="button" onClick={() => route.open(t)} className="max-w-[55%] shrink-0 rounded text-left text-foreground/85 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/60">{label}</button> : <span className="max-w-[55%] shrink-0 text-foreground/85">{label}</span>}
      <span className="min-w-0 text-pretty">{says}</span>
    </li>
  )
}

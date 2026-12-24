import { useEffect, useState, useSyncExternalStore, type ComponentProps, type ReactNode } from "react"
import { ChevronsUp, MessageCircle } from "lucide-react"
import { Command, CommandEmpty, CommandInput, CommandItem, CommandList } from "@/components/ui/command"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { SourceIcon } from "@/components/source-icon"
import { useShown } from "@/hooks/use-awake"
import { clock } from "@/lib/clock"
import { cn } from "@/lib/utils"
import { useClient } from "@/state"
import { isTask } from "@/work/from-core"
import { cantCode, type Agent, type Issue, type IssueState, type RunState, type Thread, type Work } from "@/work/model"

const faces = import.meta.glob<string>("../assets/bots/*.svg", { eager: true, import: "default", query: "?url" })

const Plain = ({ size }: { size: number }) => size < 32
  ? <MessageCircle size={size * 0.8} strokeWidth={1.75} className="text-muted-foreground" aria-hidden />
  : <span className="grid size-full place-items-center rounded-[28%] bg-muted text-muted-foreground"><MessageCircle size={size * 0.5} strokeWidth={1.75} aria-hidden /></span>

/** A bot's own icon, with a mark on it for what it is doing. Remy gets a plain one: his face is only on Ask Remy, in the bar. */
export function Face({ agent, size = 20, state, className }: { agent?: Pick<Agent, "face" | "name" | "paused">; size?: number; state?: RunState; className?: string }) {
  if (!agent) return <span className={cn("shrink-0 rounded-full border border-dashed border-faint", className)} style={{ width: size, height: size }} />
  return (
    <span className={cn("relative grid shrink-0 place-items-center", agent.paused && "opacity-50 grayscale", className, agent.face < 0 && "[animation:none]")} style={{ width: size, height: size }}>
      {agent.face < 0 ? <Plain size={size} /> : <img src={faces["../assets/bots/" + agent.face + ".svg"]} width={size} height={size} alt="" draggable={false} />}
      {state && state !== "done" && state !== "stopped" && <Dot state={state} className="absolute -right-0.5 -bottom-0.5 shadow-[0_0_0_1.5px_var(--background)]" />}
    </span>
  )
}

/** Where Remy's name says enough: a bot's icon, and nothing for him. */
export const BotFace = (props: ComponentProps<typeof Face>) => props.agent && props.agent.face < 0 ? null : <Face {...props} />

/** `key` is that of a press that didn't go, kept until he changes the words, so sending them again is the same press. */
interface Line { text: string; key?: string }
/** The field's words, then any that didn't go while he had started others. `going` are on their way: out of the field, and back in it if the window closes before they are taken. */
interface Lines { all: Line[]; going: Line[] }
const NO_LINES: Lines = { all: [], going: [] }

/** A line he types at `place` and sends. It empties at once, and gets the words back if they didn't go. */
export function useLine(place = "") {
  const { words } = useClient()
  const at = "line:" + place
  const get = () => words.get<Lines>(at) ?? NO_LINES
  const line = useSyncExternalStore(words.subscribe, get, get).all[0]?.text ?? ""
  const set = (change: (now: Lines) => Lines) => {
    const now = change(get())
    const left = [...now.all, ...now.going].filter((one) => one.text)
    words.set(at, now.all.some((one) => one.text) || now.going.length ? now : undefined, left.length ? { all: left, going: [] } : undefined)
  }
  // Emptying the field brings up the words still waiting behind it
  const write = (text: string) => set(({ all: [, ...kept], going }) => ({ all: text || !kept.length ? [{ text }, ...kept] : kept, going }))
  const send = async (go: (line: string, key: string) => Promise<unknown>) => {
    const now = get().all[0]
    if (!now?.text.trim()) return
    const sent = { text: now.text, key: now.key ?? crypto.randomUUID() }
    set(({ all, going }) => ({ all: all.slice(1), going: [...going, sent] }))
    const taken = await go(sent.text.trim(), sent.key)
    set(({ all: [first, ...kept], going }) => ({
      all: taken ? (first ? [first, ...kept] : []) : first?.text ? [first, sent, ...kept] : [sent, ...kept],
      going: going.filter((one) => one !== sent),
    }))
  }
  return [line, write, send] as const
}

export const stateWords: Record<RunState, string> = { queued: "Queued", running: "Working", needs_you: "Needs you", done: "Done", failed: "Failed", stopped: "Stopped" }
/** What a task is doing in its own words, or the word for its state when it gave none. */
export const statusOf = (t: Pick<Thread, "state" | "step">) => t.step ?? (t.state && stateWords[t.state])
const dots: Record<RunState, string> = { queued: "bg-faint", running: "bg-blue work-pulse", needs_you: "bg-coral", done: "bg-lime-600 dark:bg-lime-500", failed: "bg-destructive", stopped: "bg-faint" }
export function Dot({ state, className }: { state: RunState; className?: string }) {
  return <span role="img" aria-label={stateWords[state]} className={cn("size-[7px] shrink-0 rounded-full", dots[state], className)} />
}

export const issueStates: { state: IssueState; label: string }[] = [
  { state: "backlog", label: "Backlog" }, { state: "todo", label: "To do" }, { state: "doing", label: "In progress" }, { state: "review", label: "In review" }, { state: "done", label: "Done" }, { state: "canceled", label: "Canceled" },
]
/** Where he can move it. One from another to-do app can only be ticked off here. */
export const movesOf = (issue: Issue) => issueStates.filter((s) => !isTask(issue) || s.state === "todo" || s.state === "done").map((s) => ({ value: s.state, label: s.label, icon: <IssueGlyph state={s.state} /> }))
export const stateLabel = (state: IssueState) => issueStates.find((s) => s.state === state)!.label
const petals = ["M8,7 L4.6,3.6 A4.9,4.9 0 0 1 11.4,3.6 Z", "M9,8 L12.4,4.6 A4.9,4.9 0 0 1 12.4,11.4 Z", "M8,9 L11.4,12.4 A4.9,4.9 0 0 1 4.6,12.4 Z", "M7,8 L3.6,11.4 A4.9,4.9 0 0 1 3.6,4.6 Z"]
const filled: Record<IssueState, number> = { backlog: 0, todo: 0, doing: 2, review: 3, done: 4, canceled: 0 }
const tint: Record<IssueState, string> = { backlog: "text-faint", todo: "text-muted-foreground", doing: "text-blue", review: "text-[#c98a12] dark:text-[#f4b242]", done: "text-lime-600 dark:text-lime-500", canceled: "text-faint" }
/** How far an issue is, as the petals of Remy's mark filling in. */
export function IssueGlyph({ state, size = 15 }: { state: IssueState; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" role="img" aria-label={stateLabel(state)} className={cn("shrink-0", tint[state])}>
      {petals.map((d, i) => <path key={i} d={d} fill="currentColor" fillOpacity={i < filled[state] ? 1 : 0} stroke="currentColor" strokeWidth="1.1" strokeLinejoin="round" strokeDasharray={state === "backlog" ? "1.4 1.5" : undefined} />)}
    </svg>
  )
}

export const priorities = ["No priority", "Low", "Medium", "High", "Urgent"]
export function Priority({ level }: { level: number }) {
  if (level === 4) return <ChevronsUp role="img" aria-label="Urgent" className="size-3.5 shrink-0 text-coral" strokeWidth={2.75} />
  return (
    <span role="img" aria-label={priorities[level]} className="flex w-3.5 shrink-0 flex-col-reverse items-center gap-[2px]">
      {[1, 2, 3].map((n) => <span key={n} className={cn("h-[2px] rounded-full", n <= level ? "bg-muted-foreground" : "bg-foreground/15")} style={{ width: 4 + n * 2 }} />)}
    </span>
  )
}

export const AppMark = ({ slug, className }: { slug: string; className?: string }) => <SourceIcon source={slug} mac="Reminders" className={className} />

/** Who did it, a deleted bot included. To choose one, look in `work.agents`. */
export const agentOf = (work: Work, id?: string) => work.agents.find((a) => a.id === id) ?? work.gone?.find((a) => a.id === id)
export const nameOf = (work: Work, id?: string) => id === "me" ? "You" : agentOf(work, id)?.name ?? "Someone"

/** Minutes first, seconds only in the first one: "42s", "18m", "2h". */
function lasted(from: number, now: number) {
  const s = Math.max(0, Math.round((now - from) / 1000))
  return s < 60 ? s + "s" : s < 3600 ? Math.floor(s / 60) + "m" : s < 86_400 ? Math.floor(s / 3600) + "h" : Math.floor(s / 86_400) + "d"
}
function useClock(read: () => number) {
  const shown = useShown()
  const [now, setNow] = useState(read)
  useEffect(() => {
    if (!shown) return
    setNow(read())
    const timer = setInterval(() => setNow(read()), 30_000)
    return () => clearInterval(timer)
  }, [shown, read])
  return now
}
/** The time, renewed every half minute while the window is on screen. */
export const useMinute = () => useClock(clock)
const midnight = () => new Date(clock()).setHours(0, 0, 0, 0)
/** When today began. It changes once a day, so a long page that only names days isn't drawn again every half minute. */
export const useToday = () => useClock(midnight)

/** How long work has gone on, by the second for the first minute. */
export function Since({ from }: { from: number }) {
  const shown = useShown()
  const [now, setNow] = useState(clock)
  useEffect(() => {
    if (!shown) return
    let timer: ReturnType<typeof setTimeout>
    const tick = () => { const at = clock(); setNow(at); timer = setTimeout(tick, at - from < 60_000 ? 1000 : 30_000) }
    tick()
    return () => clearTimeout(timer)
  }, [shown, from])
  return <span className="shrink-0 text-small text-faint tabular">{lasted(from, now)}</span>
}

export interface Choice { value: string; label: string; icon?: ReactNode; hint?: string }
/** One picker for every property: opens from a click or a key, type to narrow, Enter to choose. */
export function Pick({ label, value, choices, onPick, open, onOpenChange, children, align = "start" }: {
  label: string; value?: string; choices: Choice[]; onPick: (value: string) => void
  open?: boolean; onOpenChange?: (open: boolean) => void; children: ReactNode; align?: "start" | "end"
}) {
  const [own, setOwn] = useState(false)
  const shown = open ?? own
  const change = onOpenChange ?? setOwn
  return (
    <Popover open={shown} onOpenChange={change}>
      <PopoverTrigger asChild>{children}</PopoverTrigger>
      <PopoverContent align={align} onCloseAutoFocus={(e) => { if (open !== undefined) e.preventDefault() }} className="w-60 p-0" aria-label={label} onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}>
        <Command>
          <CommandInput placeholder={label} />
          <CommandList className="max-h-64">
            <CommandEmpty>No matches</CommandEmpty>
            {choices.map((c) => (
              <CommandItem key={c.value} value={c.label + " " + c.value} data-checked={value === c.value} className={cn(value === undefined && "[&>svg:last-child]:hidden")} onSelect={() => { change(false); onPick(c.value) }}>
                {c.icon}<span className="min-w-0 flex-1 truncate">{c.label}</span>
                {c.hint && <span className="shrink-0 text-meta text-muted-foreground">{c.hint}</span>}
              </CommandItem>
            ))}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  )
}
/** `project` is the one the work is in, so a bot that can’t do it says so. */
export const agentChoices = (work: Work, me = false, project?: string): Choice[] => {
  const at = work.projects.find((p) => p.id === project)
  return [
    ...(me ? [{ value: "me", label: "You" }] : []),
    ...work.agents.map((a) => ({ value: a.id, label: a.name, icon: <Face agent={a} size={18} />, hint: cantCode(at, a) ? "Can’t code" : a.paused ? "Paused" : work.projects.find((p) => p.id === a.project)?.name })),
  ]
}

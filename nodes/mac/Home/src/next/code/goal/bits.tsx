import { memo, useLayoutEffect, useRef, useState, type ReactNode } from "react"
import { useReducedMotionConfig } from "motion/react"
import { ArrowDown, ArrowUp, Check, ChevronRight, CircleAlert, GitBranch, Monitor, Square, PanelRight } from "lucide-react"
import { Prose, WebLink } from "@/components/prose"
import { Button, buttonVariants } from "@/components/ui/button"
import { quick } from "@/lib/motion"
import { onResize } from "@/lib/on-resize"
import { cn } from "@/lib/utils"
import type { Entry, IssueState, Thread } from "@/work/model"
import { useBox, useBoxWords } from "../../ask"
import { outOfView } from "@/lib/out-of-view"
import { Since } from "../../bits"
import { PullIcon, pullState } from "../../pane"
import { ShortlistCard } from "../../shortlist"
import { NOTE, short, spentOn, type Look } from "./goals"
import "./flat.css"

/** A thin ring going round while something works. */
export const Works = () => <svg ref={outOfView} viewBox="0 0 12 12" className="goal-works size-3 text-blue" role="img" aria-label="Working" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round"><circle cx="6" cy="6" r="4.4" opacity="0.28" /><path d="M6 1.6 A4.4 4.4 0 0 1 10.4 6" /></svg>
export function Mark({ state }: { state: Look }) {
  return (
    <span className="grid size-3 shrink-0 place-items-center">
      {state === "asks" ? <span role="img" aria-label="Needs you" className="size-[7px] rounded-full bg-coral" /> : state === "works" ? <Works /> : state === "failed" ? <CircleAlert aria-label="Couldn’t finish" className="size-3 text-destructive" strokeWidth={2.25} /> : <span className="size-[5px] rounded-full bg-foreground/25" />}
    </span>
  )
}
export function TaskMark({ state, asks, failed }: { state: IssueState; asks?: boolean; failed?: boolean }) {
  if (asks || failed || state === "doing") return <Mark state={asks ? "asks" : failed ? "failed" : "works"} />
  return (
    <span className="grid size-3 shrink-0 place-items-center text-muted-foreground">
      {state === "done" ? <Check className="size-3 text-lime-600 dark:text-lime-500" strokeWidth={2.75} aria-label="Done" /> : <span className={cn("size-[9px] rounded-full border-[1.5px] border-current", state === "todo" && "opacity-50")}>{state === "review" && <span className="block size-full scale-50 rounded-full bg-current" />}</span>}
    </span>
  )
}

/** Words that change in place, without the line moving. Out of view they just change. */
export function Now({ children, className }: { children: string; className?: string }) {
  const reduce = useReducedMotionConfig()
  const line = useRef<HTMLSpanElement>(null)
  const said = useRef(children)
  useLayoutEffect(() => {
    if (said.current === children) return
    said.current = children
    const el = line.current!
    if (!reduce && !el.parentElement!.hasAttribute("data-out")) el.animate?.([{ opacity: 0, transform: "translateY(5px)" }, { opacity: 1, transform: "none" }], { duration: quick.duration * 1000, easing: `cubic-bezier(${quick.ease})` })
  }, [children, reduce])
  return <span ref={outOfView} className={cn("grid min-w-0 flex-1 overflow-hidden", className)} title={children}><span ref={line} className="min-w-0 truncate">{children}</span></span>
}

/** How many are under a shared heading. */
export const Count = ({ of }: { of: number }) => <span className="text-small text-muted-foreground tabular">{of}</span>

/** A heading in the narrow pane beside a conversation. Whole pages use the one in components/row.tsx. */
export const Heading = ({ children, count }: { children: ReactNode; count: number }) => <h3 className="flex h-8 items-end gap-1.5 px-3 pb-1.5 text-small font-medium text-foreground/70">{children}<span className="font-normal text-foreground/50 tabular">{count}</span></h3>

/** One line, the same everywhere: a mark, a name, what is happening, and a time. `act` is a button of its own at the end. */
export function Row({ mark, name, says, asks, end, act, since, onClick, dim, wide }: { mark: ReactNode; name: string; says?: string; asks?: boolean; end?: ReactNode; act?: ReactNode; since?: number; onClick?: () => void; dim?: boolean; /** Room kept for the name, so what follows lines up. */ wide?: number }) {
  return (
    <div className="flex items-center">
      <button onClick={onClick} disabled={!onClick} className="flex h-[30px] min-w-0 flex-1 items-center gap-2.5 rounded-lg px-3 text-left text-body outline-none transition-colors enabled:hover:bg-foreground/[0.055] focus-visible:ring-2 focus-visible:ring-ring/60">
        {mark}
        <span className={cn("max-w-[65%] shrink-0 truncate", !says && "min-w-0 max-w-none flex-1 shrink", dim ? "text-foreground/70" : "font-medium")} style={{ minWidth: wide && wide + "ch" }} title={name}>{name}</span>
        {says && <Now className={cn("text-foreground/65", asks && "text-foreground")}>{says}</Now>}
        {end}
        {since !== undefined && <span className="goal-time min-w-7 shrink-0 text-right"><Since from={since} /></span>}
      </button>
      {act}
    </div>
  )
}

/** Tabs without a box of their own. The one he is on has the same pill as the sidebar's. */
export function Tabs<T extends string>({ tabs, on, pick, label }: { tabs: { tab: T; label: string; count?: number; /** Something there can't go on without him. */ held?: boolean }[]; on: T; pick: (tab: T) => void; label: string }) {
  return (
    <div role="tablist" aria-label={label} className="flex min-w-0 gap-0.5 overflow-x-auto [scrollbar-width:none]">
      {tabs.map((t) => <button key={t.tab} role="tab" aria-selected={on === t.tab} onClick={() => pick(t.tab)} className={cn("flex h-[24px] shrink-0 items-center gap-1.5 rounded-lg px-2.5 text-small font-medium text-foreground/70 outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60 focus-visible:ring-inset aria-selected:text-foreground", on === t.tab && "nav-pill bg-sidebar-accent")}>{t.label}{t.held && <CircleAlert role="img" aria-label="Something can’t start" className="size-3 text-destructive" strokeWidth={2.25} />}{t.count ? <span className="font-normal text-foreground/55 tabular">{t.count}</span> : null}</button>)}
    </div>
  )
}

/** Something he said or was told, or what an agent did. */
export const Words = memo(function Words({ entry, open }: { entry: Entry; /** Its steps show without a press. */ open?: boolean }) {
  if (entry.kind === "you") return <p className={cn("ml-auto w-fit max-w-[88%] rounded-[18px] rounded-br-md bg-secondary px-3.5 py-2 text-body whitespace-pre-wrap text-pretty wrap-anywhere", entry.unsent && "text-muted-foreground")}>{entry.text}{entry.unsent && <span className="block text-small text-faint">Not sent</span>}</p>
  if (entry.kind === "say") return <Prose text={entry.text} />
  if (entry.kind === "steps") return <Steps entry={entry} open={open} />
  if (entry.kind === "notice") return <p className="text-small text-muted-foreground">{entry.text}</p>
  if (entry.kind === "other") return <p className="border-l-2 pl-2.5 text-body whitespace-pre-wrap text-pretty wrap-anywhere"><span className="block text-small font-medium text-muted-foreground">{entry.name}</span>{entry.text}</p>
  if (entry.kind === "shortlist") return <ShortlistCard title={entry.title} list={entry.list} photos={entry.photos} />
  if (entry.kind === "made") return (
    <div className="text-body">
      <p className="flex min-w-0 items-center gap-2">{entry.pull && <PullIcon pull={entry.pull} className="shrink-0" />}<span className="min-w-0 truncate font-medium" title={entry.title}>{entry.url ? <WebLink url={entry.url}>{entry.title}</WebLink> : entry.title}</span>
        <span className="ml-auto flex shrink-0 gap-2 text-small text-muted-foreground tabular">
          {entry.pull && <span>{entry.pull.number > 0 && `#${entry.pull.number} `}{pullState[entry.pull.state]}</span>}
          {entry.stats && <span><span className="text-event-green">+{entry.stats.added}</span> <span className="text-event-red">−{entry.stats.removed}</span></span>}
        </span></p>
      {entry.text && <p className="mt-0.5 whitespace-pre-wrap text-pretty text-muted-foreground wrap-anywhere">{entry.text}</p>}
    </div>
  )
  return null
})
type Steps = Extract<Entry, { kind: "steps" }>
/** Counts of lines added and removed keep their colours. */
const tinted = (text: string) => text.split(" ").map((word, n) => <span key={n} className={/^\+\d+$/.test(word) ? "text-event-green" : /^[−-]\d+$/.test(word) ? "text-event-red" : undefined}>{n > 0 && " "}{word}</span>)
function Step({ text, output, failed }: Steps["items"][number]) {
  const short = output !== undefined && output.length < 32 && !output.includes("\n")
  const line = <><span className={cn("min-w-0 truncate", failed && "text-destructive")} title={text}>{text}</span>{short && <span className={cn("ml-auto shrink-0 font-sans text-small", failed && "text-destructive")}>{tinted(output)}</span>}</>
  if (!output || short) return <p className="flex min-w-0 gap-3 font-mono text-small leading-[19px] text-foreground/60">{line}</p>
  return (
    <details className="group/step font-mono text-small leading-[19px] text-foreground/60">
      <summary className="flex min-w-0 cursor-default list-none gap-3 rounded outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60">{line}<ChevronRight className="ml-auto size-3 shrink-0 self-center transition-transform group-open/step:rotate-90" /></summary>
      <pre className="my-1 max-h-56 overflow-auto rounded-lg bg-foreground/[0.045] px-2.5 py-1.5 text-small whitespace-pre-wrap wrap-anywhere">{output}</pre>
    </details>
  )
}
function Steps({ entry, open }: { entry: Steps; open?: boolean }) {
  const steps = <div className="space-y-0.5">{entry.items.map((step, i) => <Step key={i} {...step} />)}</div>
  if (open || entry.items.length === 1) return steps
  return (
    <details className="group/steps text-small text-muted-foreground">
      <summary className="flex w-fit cursor-default list-none items-center gap-1 rounded-md outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60">{entry.label}<ChevronRight className="size-3.5 transition-transform group-open/steps:rotate-90" /></summary>
      <div className="mt-1 border-l pl-3">{steps}</div>
    </details>
  )
}

/** A list that stays at its newest line until he scrolls away, and loads older ones without moving what he reads. */
export function Follow({ stamp, earlier, className, label, children }: { stamp: unknown; earlier?: () => Promise<unknown>; className?: string; label: string; children: ReactNode }) {
  const list = useRef<HTMLDivElement>(null)
  const near = useRef(true)
  const [below, setBelow] = useState(false)
  const latest = () => { const box = list.current; if (box) box.scrollTop = box.scrollHeight; near.current = true; setBelow(false) }
  useLayoutEffect(() => { if (near.current) latest(); else setBelow(true) }, [stamp])
  const tall = useRef(0)
  const atEnd = (height = list.current?.clientHeight) => { const box = list.current; return Boolean(box && height) && box!.scrollHeight - box!.scrollTop - height! < 40 }
  // At its end it stays there when the offline notice makes it shorter. A taller window can show the end without a scroll.
  useLayoutEffect(() => onResize(list.current!, () => {
    if (atEnd() || near.current && atEnd(tall.current)) latest()
    tall.current = list.current?.clientHeight || tall.current
  }), [])
  const back = async () => {
    const box = list.current!, from = box.scrollHeight - box.scrollTop
    near.current = false
    await earlier!().catch(() => undefined)
    requestAnimationFrame(() => { box.scrollTop = box.scrollHeight - from; setBelow(false) })
  }
  return (
    <div className="relative min-h-0 flex-1">
      <div ref={list} role="log" aria-label={label} tabIndex={0} onScroll={({ currentTarget: b }) => { if (!b.clientHeight) return; near.current = atEnd(); if (near.current) setBelow(false) }} className={cn("h-full overflow-y-auto outline-none [overflow-anchor:none]", className)}>
        {earlier && <button className={cn(quiet, "mx-auto flex text-muted-foreground")} onClick={() => void back()}>Earlier</button>}
        {children}
      </div>
      {below && <Button size="sm" variant="outline" className="absolute bottom-1 left-1/2 -translate-x-1/2 rounded-full shadow-sm" onClick={latest}><ArrowDown /> Latest</Button>}
    </div>
  )
}

/** A text box with one button, whose words stay until they went. */
export function Box({ place, label, placeholder, send, disabled, busy, again, changed, children }: { place: string; label: string; placeholder: string; send: (text: string) => Promise<unknown>; disabled?: boolean; busy?: boolean; /** The last press got no answer. */ again?: boolean; changed?: () => void; children?: ReactNode }) {
  const [text, write] = useBoxWords(place)
  const area = useRef<HTMLTextAreaElement>(null)
  useBox(place, area)
  const [going, setGoing] = useState(false)
  const still = busy || going
  const on = Boolean(text.trim()) && !disabled && !still
  const submit = async () => {
    if (!on) return
    setGoing(true)
    const went = await send(text.trim())
    setGoing(false)
    // Only what went leaves the box.
    if (went) write((now) => (now.startsWith(text) ? now.slice(text.length).trimStart() : now))
  }
  return (
    <form onSubmit={(e) => { e.preventDefault(); void submit() }} className="flex items-end gap-1.5 rounded-[20px] border bg-card py-1.5 pr-1.5 pl-4 shadow-[0_1px_2px_rgb(0_0_0/0.04)] transition-[border-color,box-shadow] focus-within:border-ring/50 focus-within:shadow-[0_0_0_3px_rgb(80_126_236/0.14)]">
      <textarea ref={area} aria-label={label} placeholder={placeholder} rows={1} maxLength={4000} value={text} readOnly={still} onChange={(e) => { changed?.(); write(e.target.value) }}
        onKeyDown={(e) => { if (e.key !== "Enter" || e.shiftKey || e.nativeEvent.isComposing || e.keyCode === 229) return; e.preventDefault(); if (!e.repeat) void submit() }}
        className="field-sizing-content max-h-44 min-h-8 min-w-0 flex-1 resize-none bg-transparent py-1.5 text-lead outline-none placeholder:text-faint" />
      {children}
      <Button type="submit" variant="primary" size={again ? "sm" : "icon-sm"} aria-label={again ? undefined : "Send"} disabled={!on} className="rounded-full"><ArrowUp />{again && "Send again"}</Button>
    </form>
  )
}

/** Stops at the first press, or after one more when that ends the work of several. */
export function Stop({ count, ask = count > 1 ? `Stop all ${count}?` : undefined, all = count > 1, stop, stopping }: { count: number; /** What he says yes to first. */ ask?: string; all?: boolean; stop: () => Promise<unknown>; stopping?: boolean }) {
  const [sure, setSure] = useState(false)
  const [busy, setBusy] = useState(false)
  const go = async () => { setBusy(true); await stop(); setBusy(false); setSure(false) }
  // The question went with what it was about, so it doesn't come back by itself.
  if (sure && !ask) setSure(false)
  if (sure && ask && !stopping) return <Sure ask={ask} yes="Stop" busy={busy} go={() => void go()} cancel={() => setSure(false)} />
  return <button className={cn(quiet, "shrink-0")} disabled={stopping || busy} onClick={() => (ask ? setSure(true) : void go())}><Square className="size-2.5 fill-current" />{stopping || busy ? "Stopping" : all ? "Stop all" : "Stop"}</button>
}
export const Sure = ({ ask, yes, busy, go, cancel }: { ask: string; yes: string; busy?: boolean; go: () => void; cancel: () => void }) => (
  <span role="group" aria-label={ask} className="flex shrink-0 items-center gap-1 text-small">{ask}<button autoFocus className={quiet} onClick={cancel}>Cancel</button><Button size="sm" variant="destructive" className="rounded-full px-3 text-small" disabled={busy} onClick={go}>{yes}</Button></span>
)

export const quiet = buttonVariants({ variant: "ghost", size: "sm", className: "rounded-full px-3 text-small" })
export const plain = buttonVariants({ variant: "pill", size: "sm", className: "rounded-full px-3.5 text-small" })

/** Where one of them works, and what it used. */
export function Where({ thread, tokens: counts = true }: { thread: Thread; tokens?: boolean }) {
  const { tokens, more } = spentOn([thread])
  return <>
    {thread.runner && <span className="flex shrink-0 items-center gap-1"><Monitor className="size-3" />{thread.runner}</span>}
    {thread.branch && <span className="flex min-w-0 items-center gap-1 @max-[190px]/facts:hidden" title={thread.branch}><GitBranch className="size-3 shrink-0" /><span className="truncate">{thread.branch}</span></span>}
    {counts && tokens > 0 && <span className="ml-auto shrink-0 tabular @max-[260px]/facts:hidden" title={NOTE}>{short(tokens)}{more && "+"} tokens</span>}
  </>
}

export interface Beside { open: boolean; toggle: () => void }
/** Opens and closes the side pane. While it is closed, it says how much `thread` changed. */
export function PaneButton({ beside: { open, toggle }, thread }: { beside: Beside; thread?: Thread }) {
  const counts = !open && thread && (thread.added || thread.removed)
  const label = open ? "Hide details" : "Show details"
  return <Button variant="ghost" size={counts ? "sm" : "icon-sm"} aria-label={label} title={label} aria-expanded={open} className={cn("shrink-0 text-muted-foreground", counts && "px-2 font-normal tabular")} onClick={toggle}>{counts ? <span className="text-small"><span className="text-event-green">+{thread.added ?? 0}</span> <span className="text-event-red">−{thread.removed ?? 0}</span></span> : null}<PanelRight /></Button>
}

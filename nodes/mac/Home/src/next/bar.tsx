import { BellDot, Search, Square, WifiOff } from "lucide-react"
import { AppLogo } from "@/components/app-logo"
import { ConfirmCard } from "@/components/cards"
import { Retrying, StoppedRows, useOffline, useStopped } from "@/components/connection-notice"
import { useClient, useRemyState } from "@/state"
import { RemyMark } from "@/components/remy-mark"
import { Button } from "@/components/ui/button"
import { Kbd } from "@/components/ui/kbd"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { cn } from "@/lib/utils"
import { useWork } from "@/work/store"
import { atWork, live } from "@/work/model"
import { agentOf, Dot, Face, Since, statusOf } from "./bits"
import { useRequestCards } from "./request"
import { threadPlace, usePlace, type Route } from "./route"
import { OpenMicrophone } from "./talk"
import { useState } from "react"
import { ordered } from "./side"

const pill = "btn-frost flex h-[24px] items-center gap-1.5 rounded-full px-2.5 text-small font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/60"

/** What is going on, from any area, with the one Stop. Counts only what is at work, or what is queued when nothing is. */
function Working({ route, stop }: { route: Route; stop: () => void }) {
  const work = useWork()
  const [open, setOpen] = useState(false)
  const working = work.threads.filter((t) => atWork(work, t)).length
  const count = working || work.threads.filter((t) => t.state === "queued").length
  const state = working ? "running" : "queued", says = count + (working ? " working" : " queued")
  const list = ordered(work.threads.filter((t) => live(t.state))).flatMap((t) => [t, ...work.threads.filter((c) => c.parent === t.id && live(c.state))])
  if (!count) return null
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild><button className={pill} aria-label={says}><Dot state={state} />{says}</button></PopoverTrigger>
      <PopoverContent align="end" className="w-[380px] gap-0 p-1.5">
        {list.map((t) => (
          <button key={t.id} onClick={() => { setOpen(false); route.go(threadPlace(t)) }} className={cn("flex w-full items-center gap-2.5 rounded-lg px-2 py-1.5 text-left outline-none hover:bg-muted focus-visible:bg-muted", t.parent && list.some((p) => p.id === t.parent) && "pl-8")}>
            <Face agent={agentOf(work, t.agent)} size={24} /><span className="min-w-0 flex-1"><span className="block truncate text-body font-medium">{t.title}</span><span className="flex items-center gap-1.5 text-small text-muted-foreground"><Dot state={t.state!} /><span className="truncate">{statusOf(t)}</span></span></span>
            {t.started_at && <Since from={t.started_at} step={t.step} />}
          </button>
        ))}
        <Button variant="ghost" size="sm" className="mt-1 justify-start text-muted-foreground" onClick={() => { setOpen(false); stop() }}><Square className="size-2.5! fill-current" /> Stop everything <Kbd className="ml-auto">⌘.</Kbd></Button>
      </PopoverContent>
    </Popover>
  )
}
function Needs({ route }: { route: Route }) {
  const work = useWork()
  const { confirms } = useRemyState()
  const needs = work.requests.filter((r) => !r.closed).length + confirms.length
  const [open, setOpen] = useState(false)
  const cards = useRequestCards(work.requests, route)
  if (!needs) return null
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild><button className={pill} aria-label={needs + " to answer"}><BellDot className="size-3.5 text-coral" strokeWidth={2.25} /> {needs}<span className="max-[1000px]:hidden">to answer</span></button></PopoverTrigger>
      <PopoverContent align="end" className="max-h-[min(560px,75vh)] w-[380px] gap-2 overflow-y-auto p-2" onClick={(e) => { if ((e.target as Element).closest("[data-goes]")) setOpen(false) }}>
        {confirms.map((c) => <ConfirmCard key={c.id} confirm={c} />)}
        {cards && <div className="-mb-2">{cards}</div>}
      </PopoverContent>
    </Popover>
  )
}

/** The lost link, in the bar so it never pushes down what he is reading. */
function Offline() {
  const client = useClient()
  const offline = useOffline()
  return (
    <>
      {/* Here before it says anything, or VoiceOver wouldn't read it out. */}
      <span role="status" className="sr-only">{offline && "Can't reach Remy's servers"}</span>
      {offline && (
        <Popover>
          <PopoverTrigger asChild><button className={pill}><WifiOff className="size-3.5 text-muted-foreground" /> Offline</button></PopoverTrigger>
          <PopoverContent align="end" className="w-[280px] flex-row items-center gap-3 py-3 pr-3 pl-3.5">
            <p className="min-w-0 flex-1 text-body font-medium">Can't reach Remy's servers<span className="tabular block text-small font-normal text-muted-foreground"><Retrying /></span></p>
            <Button size="xs" variant="outline" className="rounded-full" onClick={() => client.reconnect()}>Try again</Button>
          </PopoverContent>
        </Popover>
      )}
    </>
  )
}

/** An app that stopped, small enough to leave the page alone. */
function Broken() {
  const rows = useStopped()
  if (!rows.length) return null
  const apps = [...new Set(rows.map((r) => r.app))]
  const says = apps.length === 1 ? apps[0].name + " stopped" : apps.length + " apps stopped"
  return (
    <Popover>
      <span role="status" className="sr-only">{says}</span>
      <PopoverTrigger asChild><button className={pill} aria-label={says}><AppLogo src={apps[0].logo} name={apps[0].name} className="size-3.5" /><span className="max-[1000px]:hidden">{says}</span><span aria-hidden className="size-1.5 rounded-full bg-coral" /></button></PopoverTrigger>
      <PopoverContent align="end" className="max-h-[60vh] w-[380px] gap-0 divide-y overflow-y-auto p-0 text-[12.5px]"><StoppedRows rows={rows} /></PopoverContent>
    </Popover>
  )
}

/** Create lists its own work, so there the bar has only the Stop. */
function StopAll({ stop }: { stop: () => void }) {
  if (!useWork().threads.some((t) => t.state === "running" || t.state === "queued")) return null
  return <button className={pill} title="Stop everything (⌘.)" onClick={stop}><Square className="size-2.5 fill-current" /> Stop everything</button>
}

/** What comes and goes is left of what is always there, so Search never moves under his pointer. */
export function Bar({ route, search, stop, dock, setDock }: { route: Route; search: () => void; stop: () => void; dock: boolean; setDock: (on: boolean) => void }) {
  const create = usePlace(route).area === "code"
  return (
    <div className="flex items-center gap-1.5">
      <div data-passing className="contents">
        <Offline />
        <OpenMicrophone route={route} />
        <Broken />
        {create ? <StopAll stop={stop} /> : <><Working route={route} stop={stop} /><Needs route={route} /></>}
      </div>
      <button onClick={search} className={cn(pill, "font-normal text-muted-foreground")}><Search className="size-3.5" /> <span className="max-[860px]:hidden">Search</span> <Kbd>⌘K</Kbd></button>
      <button onClick={() => setDock(!dock)} aria-pressed={dock} title="Remy (⌘J)" className={cn(pill, "pl-1.5 aria-pressed:bg-foreground aria-pressed:text-background")}><RemyMark size={18} blink={false} talk /> Ask Remy</button>
    </div>
  )
}

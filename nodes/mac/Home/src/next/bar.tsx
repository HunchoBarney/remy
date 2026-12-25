import { CloudOff, Search, Square, WifiOff } from "lucide-react"
import { AppLogo } from "@/components/app-logo"
import { Checks, useChecks } from "@/components/checks"
import { Retrying, StoppedRows, useOffline, useStopped } from "@/components/connection-notice"
import { useClient } from "@/state"
import { RemyMark } from "@/components/remy-mark"
import { Button } from "@/components/ui/button"
import { Kbd } from "@/components/ui/kbd"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { cn } from "@/lib/utils"
import { useWork } from "@/work/store"
import { atWork, live } from "@/work/model"
import { agentOf, Dot, Face, Since, statusOf } from "./bits"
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

/** What is wrong with his apps, those that stopped and those Remy couldn't read, small enough to leave the page alone. */
function Broken() {
  const rows = useStopped()
  const checks = useChecks()
  if (!rows.length && !checks.length) return null
  const names = [...new Set([...rows.map((r) => r.app.name), ...checks.flatMap((c) => c.apps)])]
  const says = "Check " + (names.length > 2 ? names.length + " apps" : names.join(" and "))
  return (
    <Popover>
      <span role="status" className="sr-only">{says}</span>
      <PopoverTrigger asChild><button className={pill} aria-label={says}>{rows[0] ? <AppLogo src={rows[0].app.logo} name={rows[0].app.name} className="size-3.5" /> : <CloudOff className="size-3.5 text-muted-foreground" />}<span className="max-[1000px]:hidden">{says}</span></button></PopoverTrigger>
      <PopoverContent align="end" className="max-h-[60vh] w-[380px] gap-0 divide-y overflow-y-auto p-0 text-small"><StoppedRows rows={rows} /><Checks className="py-2 pr-2.5 pl-3.5" /></PopoverContent>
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
        {create ? <StopAll stop={stop} /> : <Working route={route} stop={stop} />}
      </div>
      <button onClick={search} className={cn(pill, "font-normal text-muted-foreground")}><Search className="size-3.5" /> <span className="max-[860px]:hidden">Search</span> <Kbd>⌘K</Kbd></button>
      <button onClick={() => setDock(!dock)} aria-pressed={dock} title="Remy (⌘J)" className={cn(pill, "pl-1.5 aria-pressed:bg-foreground aria-pressed:text-background")}><RemyMark size={18} blink={false} talk /> Ask Remy</button>
    </div>
  )
}

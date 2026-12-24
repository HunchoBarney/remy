import { useEffect } from "react"
import { Check } from "lucide-react"
import { hasLine, WHOOP_FEATURE, WHOOP_GUIDE, type WhoopReading, type WhoopRecovery, type WhoopSleep, type WhoopView } from "@/bridge/whoop"
import { Button } from "@/components/ui/button"
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger } from "@/components/ui/alert-dialog"
import { Skeleton } from "@/components/ui/skeleton"
import { useWhoop, useWhoopDay } from "@/hooks/use-whoop"
import { closeDetail, morphId, openDetail, useDetail } from "@/lib/detail"
import { cn } from "@/lib/utils"
import { useClient, useRemyState } from "@/state"
import type { PersonalApp } from "./app-browser"
import { AppLogo } from "./app-logo"
import { DetailCard } from "./detail-card"
import { InlineError } from "./inline-error"

const DAY = { kind: "whoop", id: "day" } as const

function duration(minutes: number) {
  const hours = Math.floor(minutes / 60), rest = minutes % 60
  return hours && rest ? `${hours}h ${rest}m` : hours ? `${hours}h` : `${rest}m`
}

const sleepText = ({ state, asleep }: WhoopSleep) => state === "scored" && asleep !== undefined ? `${duration(asleep)} asleep` : state === "pending" ? "Sleep not scored yet" : "Sleep not scored"
const recoveryText = ({ state, score }: WhoopRecovery) => state === "scored" ? `${score}% recovery` : state === "pending" ? "Recovery not scored yet" : undefined

/** What the line says, in one or two parts. */
function lineText(reading: WhoopReading): string[] {
  if (reading.state === "none") return ["No sleep from last night"]
  if (reading.state !== "ok") return ["Couldn't load WHOOP"]
  const recovery = recoveryText(reading.recovery)
  return [sleepText(reading.sleep), ...(recovery && reading.sleep.state !== "pending" ? [recovery] : [])]
}

/** Last night and today's recovery, in one quiet line of his day. */
export function WhoopDay() {
  const { on, ready, status, reading, kept } = useWhoopDay()
  const { features, connection, paused } = useRemyState()
  // The line keeps its place while it can't be read, so nothing under it moves when the link is lost.
  if (status ? on && !ready && hasLine(status) : kept && (!features.length || features.includes(WHOOP_FEATURE))) {
    const why = paused ? "WHOOP can't load while Remy is paused" : connection === "offline" ? "WHOOP can't load while offline" : reading && "Couldn't load WHOOP"
    return <div className="day-whoop text-muted-foreground" role="status" aria-label={why ? undefined : "Loading WHOOP"}>{why || <Skeleton className="h-3 w-44" />}</div>
  }
  if (!on || !status || !hasLine(status)) return null
  const parts = status.state === "expired" ? ["WHOOP signed out"] : reading && lineText(reading)
  if (!parts) return <div className="day-whoop" role="status" aria-label="Loading WHOOP"><Skeleton className="h-3 w-44" /></div>
  const named = parts.some((part) => part.includes("WHOOP"))
  return (
    <button className="day-whoop" data-morph={morphId(DAY)} aria-label={`WHOOP: ${parts.join(", ")}`} onClick={() => openDetail(DAY)}>
      <span className="min-w-0 truncate">{parts.join(" · ")}</span>
      {!named && <span className="day-whoop-source">WHOOP</span>}
    </button>
  )
}

/** A time on the clock where he slept. */
const there = (at: number, offset: number) => new Date(at + offset * 60_000).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: "UTC" })

const stages = [
  { key: "light", label: "Light", color: "bg-blue/45" },
  { key: "deep", label: "Deep", color: "bg-blue" },
  { key: "rem", label: "REM", color: "bg-pink" },
  { key: "awake", label: "Awake", color: "bg-foreground/20" },
] as const

function Figure({ label, value, small }: { label: string; value: string; small?: boolean }) {
  return <div className="min-w-0"><dt className="text-small text-muted-foreground">{label}</dt><dd className={cn("mt-0.5 font-semibold tabular", small ? "text-body" : "text-display tracking-[-0.02em]")}>{value}</dd></div>
}

function Night({ sleep, recovery }: { sleep: WhoopSleep; recovery: WhoopRecovery }) {
  const parts = stages.flatMap(({ key, ...stage }) => sleep[key] === undefined ? [] : [{ ...stage, minutes: sleep[key] }])
  const known = { none: "None yet", pending: "Not scored yet", unscorable: "Not scored", unavailable: "Couldn't load" }
  const words = recovery.state !== "scored"
  return (
    <>
      <dl className="grid grid-cols-2 gap-4">
        <Figure label="Asleep" value={sleep.asleep !== undefined ? duration(sleep.asleep) : sleep.state === "pending" ? "Not scored yet" : "Not scored"} small={sleep.asleep === undefined} />
        <Figure label={recovery.calibrating ? "Recovery · Calibrating" : "Recovery"} value={recovery.state === "scored" ? `${recovery.score}%` : known[recovery.state]} small={words} />
      </dl>
      {parts.length > 0 && <>
        <div aria-hidden className="mt-5 flex h-2.5 gap-0.5 overflow-hidden rounded-full">
          {parts.map(({ label, minutes, color }) => minutes > 0 && <span key={label} className={color} style={{ flexGrow: minutes }} />)}
        </div>
        <dl className="mt-2.5 grid grid-cols-4 gap-2">
          {parts.map(({ label, minutes, color }) => (
            <div key={label}><dt className="flex items-center gap-1.5 text-small text-muted-foreground"><span aria-hidden className={cn("size-2 rounded-full", color)} />{label}</dt><dd className="mt-0.5 text-body font-medium tabular">{duration(minutes)}</dd></div>
          ))}
        </dl>
      </>}
      {(sleep.performance !== undefined || recovery.hrv !== undefined || recovery.resting !== undefined) && (
        <dl className="mt-5 divide-y border-t text-body [&>div]:flex [&>div]:justify-between [&>div]:gap-4 [&>div]:py-2 [&_dd]:font-medium [&_dd]:tabular-nums">
          {sleep.performance !== undefined && <div><dt>Sleep performance</dt><dd>{sleep.performance}%</dd></div>}
          {recovery.hrv !== undefined && <div><dt>Heart rate variability</dt><dd>{recovery.hrv} ms</dd></div>}
          {recovery.resting !== undefined && <div><dt>Resting heart rate</dt><dd>{recovery.resting} bpm</dd></div>}
        </dl>
      )}
    </>
  )
}

/** What the line opens: the night in full, or the way back in when WHOOP signed out. */
export function WhoopCard({ container, open }: { container: HTMLElement | null; open: boolean }) {
  const current = useDetail()
  const { on, ready, link, status, reading, waiting, busy, error } = useWhoopDay(open)
  const gone = open && (!on || !ready || (status?.state !== "connected" && status?.state !== "expired"))
  useEffect(() => { if (gone) closeDetail(current) }, [gone, current])
  const night = reading?.state === "ok" ? reading : undefined
  const expired = status?.state === "expired"
  return (
    <DetailCard
      open={open && !gone}
      onOpenChange={(next) => { if (!next) openDetail(null) }}
      container={container}
      layoutId={morphId(DAY)}
      size="sm"
      eyebrow={<span className="truncate tabular">WHOOP{night && ` · ${there(night.sleep.start, night.sleep.offset)} – ${there(night.sleep.end, night.sleep.offset)}`}</span>}
      title={expired ? "Signed out" : "Last night"}
    >
      {expired ? (
        <>
          {waiting ? <p role="status" className="text-body">Continue in your browser</p> : <Button size="sm" className="rounded-full px-3" disabled={busy !== null} onClick={() => link.connect()}>Reconnect</Button>}
          <InlineError message={error} onDismiss={() => link.clearError()} />
        </>
      ) : night ? <Night {...night} /> : reading?.state === "none" ? (
        <p className="text-body text-muted-foreground">No sleep recorded</p>
      ) : reading ? (
        <InlineError message="Couldn't load this" onRetry={() => link.refresh()} />
      ) : (
        <div role="status" aria-label="Loading WHOOP" className="space-y-4"><Skeleton className="h-12 w-2/3" /><Skeleton className="h-2.5 w-full rounded-full" /><Skeleton className="h-9 w-full" /></div>
      )}
    </DetailCard>
  )
}

const secrets: Record<string, string> = { WHOOP_CLIENT_ID: "Client ID", WHOOP_CLIENT_SECRET: "Client Secret" }

/** How the connection stands, in a few words. */
export function whoopWords({ status, waiting, busy, confirmed }: WhoopView): string {
  if (waiting) return "Continue in your browser"
  if (busy === "disconnect") return "Disconnecting…"
  switch (status?.state) {
    case "needs_setup": return `Remy's server needs your WHOOP ${(status.missing ?? Object.keys(secrets)).map((name) => secrets[name] ?? name).join(" and ")}`
    case "connected": return "Connected"
    case "expired": return "Signed out"
    case "unconfirmed": return status.lost ? "Disconnected here · Remove Remy in WHOOP's app to finish" : "Disconnected here · WHOOP hasn't confirmed it yet"
    default: return confirmed ? "Disconnected · WHOOP confirmed it" : "Not connected"
  }
}

function Disconnect() {
  const { link, ready, busy } = useWhoop()
  return (
    <AlertDialog>
      <AlertDialogTrigger asChild><Button size="xs" variant="ghost" className="rounded-full text-muted-foreground" disabled={!ready || busy !== null}>Disconnect</Button></AlertDialogTrigger>
      <AlertDialogContent size="sm">
        <AlertDialogHeader>
          <AlertDialogTitle>Disconnect WHOOP?</AlertDialogTitle>
          <AlertDialogDescription>Your sleep and recovery leave Home.</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction variant="destructive" onClick={() => link.disconnect()}>Disconnect</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

function Connection({ tile, close }: { tile?: boolean; close?: () => void }) {
  const client = useClient()
  const whoop = useWhoop()
  const { link, ready, status, waiting, busy, error } = whoop
  const state = status?.state
  const enter = () => { close?.(); link.connect() }
  return (
    <div className={tile ? "rounded-xl border bg-card p-3" : "px-3.5 py-2.5"}>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <AppLogo name="WHOOP" className={tile ? "size-8 rounded-lg" : "size-6"} />
        <div className="min-w-0 flex-[1_1_150px] wrap-anywhere">
          <p className={cn("text-[13px]", tile && "font-medium")}>WHOOP</p>
          <p role="status" className="mt-0.5 text-[11.5px] leading-[16px] text-muted-foreground">{tile && state === "connected" && <Check aria-hidden className="mr-1 inline size-3.5 text-lime-600 dark:text-lime-400" />}{whoopWords(whoop)}</p>
        </div>
        <div className="ml-auto flex flex-wrap items-center gap-1">
          {waiting ? <Button size="xs" variant="ghost" className="rounded-full text-muted-foreground" onClick={() => link.cancel()}>Cancel</Button>
            : state === "needs_setup" ? <Button size="xs" variant="pill" className="rounded-full px-2.5" onClick={() => client.send({ type: "open", target: WHOOP_GUIDE })}>How to set up</Button>
            : state !== "connected" && <Button size="xs" variant="pill" className="rounded-full px-2.5" disabled={!ready || busy !== null} onClick={enter}>{state === "expired" ? "Reconnect" : "Connect"}</Button>}
          {!tile && !waiting && state === "unconfirmed" && status?.lost && <Button size="xs" variant="ghost" className="rounded-full text-muted-foreground" disabled={!ready || busy !== null} onClick={() => link.disconnect(true)}>I removed it</Button>}
          {!tile && !waiting && (state === "connected" || state === "expired") && <Disconnect />}
        </div>
      </div>
      {!tile && <InlineError message={error} onDismiss={() => link.clearError()} />}
    </div>
  )
}

/** WHOOP among his connections, while the server offers it. */
export function useWhoopApp(): PersonalApp | undefined {
  const { on } = useWhoop()
  return on ? { name: "WHOOP", row: <Connection />, tile: (close) => <Connection tile close={close} /> } : undefined
}

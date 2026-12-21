import { useEffect, useId, useRef, useState } from "react"
import { Check } from "lucide-react"
import { useRemyState } from "@/state"
import { Button } from "./ui/button"
import { AppLogo } from "./app-logo"

const labels = {
  setup: "Use your own developer app",
  verify: "This Mac needs verification",
  ready: "Sleep and Recovery · Read only",
  pending: "Waiting for WHOOP",
  connected: "Connected",
  other_mac: "Connected on another Mac",
  reconnect: "Access expired",
  denied: "Permission declined",
  failed: "Sign-in failed",
  expired: "Sign-in expired",
  revoking: "Access stopped · Revocation unconfirmed",
}

export type WhoopStatus = keyof typeof labels
type Score = number | "pending" | "missing" | "unscorable"
export type WhoopLatest = {
  ended: number; sleep: Score; light?: number; deep?: number; rem?: number; performance?: number
  recovery: Score | "unavailable"; hrvMs?: number; restingBpm?: number
} | "missing" | "unavailable" | "private"

export interface WhoopLink {
  account: string
  status: WhoopStatus
  connect: () => void
  disconnect: () => void
  latest: () => Promise<WhoopLatest>
}

const score = { missing: "Not available", unscorable: "Not scored", pending: "Pending", unavailable: "Couldn’t load" }

function duration(minutes: number) {
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60
  return hours && rest ? `${hours}h ${rest}m` : hours ? `${hours}h` : `${rest}m`
}

function reading(value: WhoopLatest) {
  if (value === "missing") return <p>No main sleep in the last 3 days</p>
  if (value === "unavailable") return <p>Couldn’t load WHOOP</p>
  if (value === "private") return <p>Unavailable while screen sharing is enabled</p>
  const date = new Date(value.ended)
  const stages = [
    { label: "Light", minutes: value.light, color: "bg-blue/50 dark:bg-blue-300" },
    { label: "Deep", minutes: value.deep, color: "bg-blue" },
    { label: "REM", minutes: value.rem, color: "bg-pink" },
  ]
  const total = typeof value.sleep === "number" ? value.sleep : 0
  const breakdown = total > 0 && value.light !== undefined && value.deep !== undefined && value.rem !== undefined
    && value.light + value.deep + value.rem === total
  const heart = typeof value.recovery === "number" || value.hrvMs !== undefined || value.restingBpm !== undefined
  const columns = "grid grid-cols-[1fr_1fr_1.3fr] gap-2 @min-[360px]:grid-cols-3"
  return (
    <>
      <time className="text-small text-muted-foreground" dateTime={date.toISOString()}>
        {date.toLocaleDateString(undefined, { dateStyle: "medium" })} · Sleep ended {date.toLocaleTimeString(undefined, { timeStyle: "short" })}
      </time>
      <dl className="mt-3 flex flex-wrap items-baseline justify-between gap-x-3 gap-y-2">
        <div>
          <dt>Time asleep</dt>
          <dd className={typeof value.sleep === "number" ? "text-display" : "text-lead"}>
            {typeof value.sleep === "number" ? duration(value.sleep) : score[value.sleep]}
          </dd>
        </div>
        {(typeof value.sleep === "number" || value.performance !== undefined) && (
          <div className="text-right">
            <dt>Sleep performance</dt>
            <dd className={value.performance === undefined ? "text-lead" : "text-[18px] leading-[28px]"}>{value.performance === undefined ? score.missing : `${value.performance}%`}</dd>
          </div>
        )}
      </dl>
      {breakdown && (
        <div data-slot="sleep-stages" aria-hidden className="mt-3 flex h-2.5 gap-0.5 overflow-hidden rounded-full">
          {stages.map(({ label, minutes, color }) => minutes ? (
            <div key={label} className={color} style={{ width: `${minutes / total * 100}%` }} />
          ) : null)}
        </div>
      )}
      {stages.some(({ minutes }) => minutes !== undefined) && (
        <dl className={`mt-2.5 ${columns}`}>
          {stages.map(({ label, minutes, color }) => (
            <div key={label}>
              <dt className="flex items-center gap-1.5">{breakdown && <span aria-hidden className={`size-2 rounded-full ${color}`} />}{label}</dt>
              <dd className={minutes === undefined ? "text-small" : "text-lead"}>{minutes === undefined ? score.missing : duration(minutes)}</dd>
            </div>
          ))}
        </dl>
      )}
      <dl className={`mt-4 border-t pt-3 text-lead ${columns}`}>
        <div className={heart ? "" : "col-span-3"}>
          <dt>Recovery</dt>
          <dd>{typeof value.recovery === "number" ? `${value.recovery}%` : score[value.recovery]}</dd>
        </div>
        {heart && <>
          <div>
            <dt>HRV<span className="sr-only"> (heart rate variability)</span></dt>
            <dd>{value.hrvMs === undefined ? score.missing : `${value.hrvMs} ms`}</dd>
          </div>
          <div>
            <dt>Resting heart rate</dt>
            <dd>{value.restingBpm === undefined ? score.missing : `${value.restingBpm} bpm`}</dd>
          </div>
        </>}
      </dl>
    </>
  )
}

export function Whoop({ link, catalog = false }: { link: WhoopLink; catalog?: boolean }) {
  const { settings, connection } = useRemyState()
  if (connection !== "online" || !link.account || settings?.epoch !== link.account) return null
  return <WhoopRow key={`${link.account}-${link.status}`} link={link} catalog={catalog} />
}

function WhoopRow({ link, catalog }: { link: WhoopLink; catalog: boolean }) {
  const details = useId()
  const whoop = link.status
  const [loading, setLoading] = useState(false)
  const [latest, setLatest] = useState<WhoopLatest>()
  const generation = useRef(0)
  useEffect(() => {
    const clear = () => { generation.current++; setLatest(undefined); setLoading(false) }
    window.addEventListener("blur", clear)
    document.addEventListener("visibilitychange", clear)
    return () => {
      generation.current++
      window.removeEventListener("blur", clear)
      document.removeEventListener("visibilitychange", clear)
    }
  }, [])
  const show = async () => {
    const request = ++generation.current
    if (latest) return setLatest(undefined)
    setLoading(true)
    const answer = await link.latest().catch(() => "unavailable" as const)
    if (request === generation.current) {
      setLoading(false)
      if (!document.hidden) setLatest(answer)
    }
  }
  const connected = whoop === "connected"
  const remove = connected || whoop === "pending" || whoop === "other_mac" || whoop === "revoking"
  const action = whoop === "pending" ? "Cancel" : whoop === "revoking" ? "Retry disconnect" : "Disconnect"
  return (
    <div className={catalog ? "rounded-xl border bg-card p-3" : "px-3.5 py-2.5"}>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <AppLogo name="WHOOP" className={catalog ? "size-8 rounded-lg" : "size-6"} />
        <div className="@container min-w-28 flex-1">
          <p className="text-[13px] font-medium">WHOOP</p>
          <p className="mt-0.5 text-[11.5px] leading-4 text-muted-foreground" role="status">
            {connected && <Check aria-hidden className="mr-1 inline size-3.5 text-lime-600 dark:text-lime-400" />}
            {labels[whoop]}
            {connected && <><span className="@max-[136px]:hidden"> · </span><span className="@max-[136px]:block">Read only</span></>}
          </p>
        </div>
        {connected && !catalog && (
          <Button size="xs" variant="outline" className="min-w-[84px] rounded-full px-2.5 pointer-coarse:min-h-[44px]" disabled={loading} aria-expanded={!!latest} aria-controls={latest ? details : undefined} onClick={show}>
            {latest ? "Hide" : "View latest"}
          </Button>
        )}
        {remove ? !(catalog && connected) && (
          <Button size="xs" variant="ghost" className="rounded-full px-2.5 text-muted-foreground pointer-coarse:min-h-[44px]"
            onClick={() => { generation.current++; setLatest(undefined); setLoading(false); link.disconnect() }}>{action}</Button>
        ) : whoop !== "verify" && (
          <Button size="xs" variant="outline" className="rounded-full px-2.5 pointer-coarse:min-h-[44px]"
            onClick={link.connect}>{whoop === "setup" ? "Set up" : whoop === "reconnect" ? "Reconnect" : "Connect"}</Button>
        )}
      </div>
      {loading && <p className="mt-2 text-[12px] text-muted-foreground" role="status">Checking WHOOP…</p>}
      {!catalog && connected && latest && (
        <section id={details} aria-label="Latest WHOOP readings" className="@container mt-3 border-t pt-3 pb-1.5 text-body tabular-nums [&_dd]:mt-0.5 [&_dd]:font-medium [&_dt]:text-small [&_dt]:text-muted-foreground">
          {reading(latest)}
        </section>
      )}
    </div>
  )
}

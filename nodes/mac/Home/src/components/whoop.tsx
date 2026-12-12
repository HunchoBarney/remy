import { useEffect, useRef, useState } from "react"
import { Check } from "lucide-react"
import type { WhoopLatest, WhoopStatus } from "@/bridge/types"
import { useClient, useRemyState } from "@/state"
import { Button } from "./ui/button"
import { AppLogo } from "./app-logo"

const labels: Record<WhoopStatus, string> = {
  setup: "Needs setup in Remy",
  verify: "This Mac needs verification",
  ready: "Sleep and Recovery · Read only",
  pending: "Waiting for WHOOP",
  connected: "Connected · Read only",
  other_mac: "Connected on another Mac",
  reconnect: "Access expired",
  denied: "Permission declined",
  failed: "Sign-in failed",
  expired: "Sign-in expired",
  revoking: "Access stopped · Revocation unconfirmed",
}

function reading(value: WhoopLatest) {
  if (value === "missing") return <p>No main sleep in the last 3 days</p>
  if (value === "unavailable") return <p>Couldn’t load WHOOP</p>
  if (value === "private") return <p>Unavailable while screen sharing is enabled</p>
  const score = { missing: "Not available", unscorable: "Not scored", pending: "Pending" }
  const date = new Date(value.ended)
  return (
    <>
      <time className="text-[12px] text-muted-foreground" dateTime={date.toISOString()}>Sleep ended {date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}</time>
      <dl className="mt-2 flex flex-wrap gap-x-10 gap-y-2 tabular-nums">
        <div><dt className="text-[12px] text-muted-foreground">Time asleep</dt><dd className="text-[18px] font-medium">{typeof value.sleep === "number" ? `${Math.floor(value.sleep / 60)}h ${value.sleep % 60}m` : score[value.sleep]}</dd></div>
        <div><dt className="text-[12px] text-muted-foreground">Recovery</dt><dd className="text-[18px] font-medium">{typeof value.recovery === "number" ? `${value.recovery}%` : score[value.recovery]}</dd></div>
      </dl>
    </>
  )
}

export function Whoop({ catalog = false }: { catalog?: boolean }) {
  const client = useClient()
  const { whoop, writing, errors } = useRemyState()
  const [latest, setLatest] = useState<WhoopLatest>()
  const generation = useRef(0)
  useEffect(() => {
    const clear = () => { generation.current++; setLatest(undefined) }
    window.addEventListener("blur", clear)
    document.addEventListener("visibilitychange", clear)
    return () => {
      generation.current++
      window.removeEventListener("blur", clear)
      document.removeEventListener("visibilitychange", clear)
    }
  }, [])
  if (!whoop) return null
  const show = async () => {
    const request = ++generation.current
    if (latest) return setLatest(undefined)
    const answer = await client.whoop("latest")
    if (request === generation.current && !document.hidden) setLatest(answer)
  }
  const connected = whoop === "connected"
  const remove = connected || whoop === "pending" || whoop === "other_mac" || whoop === "revoking"
  const action = whoop === "pending" ? "Cancel" : whoop === "revoking" ? "Retry disconnect" : "Disconnect"
  return (
    <div className={catalog ? "rounded-xl border bg-card p-3" : "px-3.5 py-2.5"}>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <AppLogo name="WHOOP" className={catalog ? "size-8 rounded-lg" : "size-6"} />
        <div className="min-w-28 flex-1">
          <p className="text-[13px] font-medium">WHOOP</p>
          <p className="mt-0.5 text-[11.5px] leading-4 text-muted-foreground" role="status">
            {connected && <Check aria-hidden className="mr-1 inline size-3.5 text-lime-600 dark:text-lime-400" />}
            {labels[whoop]}
          </p>
        </div>
        {connected && !catalog && (
          <Button size="xs" variant="outline" className="min-w-[70px] rounded-full px-2.5 pointer-coarse:min-h-[44px]" disabled={writing.whoop || writing["whoop-latest"]} aria-expanded={!!latest} onClick={show}>
            {latest ? "Hide" : "View latest"}
          </Button>
        )}
        {remove ? !(catalog && connected) && (
          <Button size="xs" variant="ghost" className="rounded-full px-2.5 text-muted-foreground pointer-coarse:min-h-[44px]" disabled={writing.whoop}
            onClick={() => { generation.current++; setLatest(undefined); void client.whoop("disconnect") }}>{action}</Button>
        ) : whoop !== "setup" && whoop !== "verify" && (
          <Button size="xs" variant="outline" className="rounded-full px-2.5 pointer-coarse:min-h-[44px]" disabled={writing.whoop}
            onClick={() => void client.whoop("connect")}>{whoop === "reconnect" ? "Reconnect" : "Connect"}</Button>
        )}
      </div>
      {(writing.whoop || connected && writing["whoop-latest"]) && <p className="mt-2 text-[12px] text-muted-foreground" role="status">Checking WHOOP…</p>}
      {connected && errors["whoop-latest"] && <p className="mt-2 text-[12px] text-destructive" role="alert">Couldn’t load WHOOP</p>}
      {errors.whoop && <p className="mt-2 text-[12px] text-destructive" role="alert">{errors.whoop}</p>}
      {!catalog && connected && latest && <div className="mt-3 border-t pt-3 pb-1 text-[13px]" role="status">{reading(latest)}</div>}
    </div>
  )
}

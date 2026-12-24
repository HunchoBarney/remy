import type { ReactNode } from "react"
import { Blocks, Bot, ChevronRight, Lightbulb, MonitorSmartphone, ShieldCheck, Sparkles, type LucideIcon } from "lucide-react"
import { useStopped } from "@/components/connection-notice"
import { onlineWords, useDevices } from "@/lib/devices"
import { planName, planPercent } from "@/lib/plans"
import { cn } from "@/lib/utils"
import { useRemyState } from "@/state"
import { Group, SettingsView, type SettingsSection } from "@/views/settings"
import { useWork } from "@/work/store"
import { Allowed } from "./connections"
import { placeFor } from "./home"
import { memory, type Route } from "./route"

export function Settings({ route }: { route: Route }) {
  const { connections } = useWork()
  const uses = (slug: string, key?: string) => {
    const connection = connections.find((c) => c.slug === slug && c.account_key === key)
    return connection && <Allowed connection={connection} />
  }
  return <SettingsView uses={uses} glance={(pick) => <Glance pick={pick} route={route} />} go={(view) => route.go(view === "memory" ? memory() : placeFor(view))} />
}

/** How this home stands, each line leading to where it is changed. */
function Glance({ pick, route }: { pick: (section: SettingsSection) => void; route: Route }) {
  const work = useWork()
  const { settings, apps, facts, usage, loaded, appOnly } = useRemyState()
  const devices = useDevices() ?? []
  const stopped = [...new Set(useStopped().map((r) => r.app.name))]
  const connected = apps.filter((a) => a.status === "connected").length
  const coders = work.adds ? work.computers.map((c) => ({ name: c.name, pc: c.kind === "pc", online: !work.offline && c.online })) : []
  const bots = work.agents.filter((a) => a.id !== "remy"), paused = bots.filter((a) => a.paused).length
  const allowed = settings?.apps.filter((a) => a.granted).length ?? 0, asked = settings?.apps.length ?? 0
  const row = (Icon: LucideIcon, label: string, value: ReactNode, go: () => void, warn = false) => (
    <button key={label} onClick={go} className="flex min-h-11 w-full items-center gap-3 px-3.5 py-2 text-left outline-none first:rounded-t-[16px] last:rounded-b-[16px] hover:bg-muted/50 focus-visible:bg-muted">
      <Icon className="size-4 shrink-0 text-muted-foreground" strokeWidth={1.75} />
      <span className="flex-1 text-[13px]">{label}</span>
      <span className={cn("min-w-0 truncate text-[12px] tabular", warn ? "text-coral" : "text-muted-foreground")}>{value}</span>
      <ChevronRight className="size-3.5 shrink-0 text-faint" />
    </button>
  )
  return (
    <Group title="This home">
      {loaded.apps && row(Blocks, "Apps", stopped.length ? (stopped.length === 1 ? stopped[0] : stopped.length + " apps") + " stopped" : connected + " connected", () => pick("apps"), stopped.length > 0)}
      {devices.length > 0 && row(MonitorSmartphone, "Devices", onlineWords(devices, coders), () => route.go({ area: "devices" }))}
      {bots.length > 0 && row(Bot, "Bots", bots.length + (paused ? " · " + paused + " paused" : ""), () => route.go({ area: "bots" }))}
      {loaded.memory && row(Lightbulb, "Remembered", facts.length, () => route.go(memory()))}
      {!appOnly && asked > 0 && row(ShieldCheck, "Permissions", allowed + " of " + asked + " allowed", () => pick("permissions"), allowed < asked)}
      {usage && row(Sparkles, "Plan", planName(usage.plan) + " · " + planPercent(usage) + "% used", () => pick("plan"))}
    </Group>
  )
}

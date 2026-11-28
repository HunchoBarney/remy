import type { Device, Run, TurnAction } from "@/bridge/types"
import { ago } from "@/lib/format"
import { useRemyState } from "@/state"

export type { Device }
export type DeviceKind = NonNullable<Device["kind"]>
export const kindOf = (d: Device): DeviceKind => d.kind ?? "mac"

/** Each kind takes the colour of the Remy arm that points at it: TV up (red), PC right (lime), Mac down (blue), iPhone left (pink). */
export const arms: Record<DeviceKind, { color: string; dir: readonly [number, number] }> = {
  tv: { color: "#E85262", dir: [0, -1] },
  windows: { color: "#B8DC36", dir: [1, 0] },
  mac: { color: "#507EEC", dir: [0, 1] },
  ios: { color: "#F784AA", dir: [-1, 0] },
}

export const isLive = (r: Run) => r.state === "running" || r.state === "waiting"
/** Runs and actions name their device by device_id; a run without one falls back to its label, and an action without one ran in the brain, on no device. */
export const acts = (x: { device_id?: string; device?: string }, d: Device) => (x.device_id ? x.device_id === d.id : x.device ? x.device === d.name : false)

export interface Seen { d: Device; known: boolean; online: boolean; runs: Run[]; last?: TurnAction & { at: number }; status: string; stuck: boolean }

const here: Device = { id: "this", kind: "mac", name: "This Mac", this: true, online: true }

/** Every device with what it's doing now. null while loading. Offline, Home can vouch only for this Mac. */
export function useDevices(): Seen[] | null {
  const { devices, connection, loaded, runs, turns } = useRemyState()
  const offline = connection === "offline"
  if (!loaded.node || (!devices && !offline)) return null
  const live = runs.filter(isLive)
  const actions = turns.flatMap((t) => (t.actions ?? []).map((a) => ({ ...a, at: t.at })))
  return (devices ?? [here]).map((d) => {
    const known = !offline || Boolean(d.this)
    const online = known && (Boolean(d.this) || d.online === true)
    const mine = online ? live.filter((r) => acts(r, d)) : []
    const last = actions.filter((a) => acts(a, d)).pop()
    const status = !known ? "Can't check" : !online ? (d.seen_at ? "Asleep · " + ago(d.seen_at) : "Asleep") : mine.length > 1 ? mine.length + " things at once" + (mine.some((r) => r.stuck) ? " · 1 stuck" : "") : mine[0] ? (mine[0].stuck ? "Stuck · " + mine[0].app : mine[0].step ?? mine[0].title) : last ? last.summary : "Idle"
    return { d, known, online, runs: mine, last, status, stuck: mine.some((r) => r.stuck) }
  })
}

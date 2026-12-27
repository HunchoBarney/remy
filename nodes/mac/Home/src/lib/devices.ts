import type { Device, Run, TurnAction } from "@/bridge/types"
import { pairs } from "./computer-names"
import { ago } from "@/lib/format"
import { useRemyState } from "@/state"

export { pairs }

export type DeviceKind = NonNullable<Device["kind"]>
export const kindOf = (d: Device): DeviceKind => d.kind ?? "mac"
export const isLive = (r: Run) => r.state === "running" || r.state === "waiting"
/** Runs and actions name their device by device_id; a run without one falls back to its label, and an action without one ran in the brain, on no device. */
export const acts = (x: { device_id?: string; device?: string }, d: Device) => (x.device_id ? x.device_id === d.id : x.device ? x.device === d.name : false)

/** A device with what it's doing now. A run that names no device in this home counts as this Mac's, where the brain started it. known is false while Home is offline and can only vouch for this Mac. */
export interface Seen { d: Device; known: boolean; online: boolean; runs: Run[]; last?: TurnAction & { at: number }; status: string; stuck: boolean }

/** How many of his devices are on, as every screen says it. A PC that has Remy and also codes counts once. */
export function onlineWords(devices: Seen[], coders: { name: string; pc: boolean; online: boolean }[]) {
  const both = pairs(devices, coders), paired = new Set(both.values())
  const all = [...devices.map((s) => s.online || Boolean(both.get(s.d.id)?.online)), ...coders.filter((c) => !paired.has(c)).map((c) => c.online)]
  return all.filter(Boolean).length + " of " + all.length + " online"
}

const here: Device = { id: "this", kind: "mac", name: "This Mac", this: true, online: true }

export function useDevices(): Seen[] | null {
  const { devices, connection, errors, stale, runs, turns } = useRemyState()
  const offline = connection === "offline"
  if (!devices && !offline) return errors["load-devices"] ? [] : null
  const live = runs.filter(isLive)
  const list = devices ?? [here]
  const orphan = (r: Run) => !list.some((d) => acts(r, d))
  const actions = turns.flatMap((t) => (t.actions ?? []).map((a) => ({ ...a, at: t.at })))
  return list.map((d) => {
    const known = Boolean(d.this) || (!offline && !errors["load-devices"] && stale.devices === undefined)
    const current = connection === "online" && known
    const online = current && (d.this || d.online === true)
    const mine = online || d.this ? live.filter((r) => acts(r, d) || (Boolean(d.this) && orphan(r))) : []
    const stuck = mine.some((r) => r.stuck)
    const status = !d.this && !current ? "Can't check" : !d.kind ? "Setting up" : !online && !d.this ? (d.seen_at ? "Offline · " + ago(d.seen_at) : "Offline") : mine.length > 1 ? mine.length + " working" + (stuck ? " · 1 stuck" : "") : mine[0] ? (mine[0].stuck ? "Stuck · " + mine[0].app : mine[0].step ?? mine[0].title) : online ? "Online" : "Offline"
    return { d, known, online, runs: mine, last: actions.filter((a) => acts(a, d)).pop(), status, stuck }
  })
}

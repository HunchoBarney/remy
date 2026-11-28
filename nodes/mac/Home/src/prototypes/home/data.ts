import type { Run } from "@/bridge/types"
import { clock } from "@/lib/clock"
import { useRemyState } from "@/state"

export type DeviceKind = "mac" | "windows" | "ios" | "tv"
/** What a devices message from the brain would carry (JARA-165's devices list); mocked here until Home receives one. */
export interface Device { id: string; kind: DeviceKind; name: string; model?: string; here?: boolean; online: boolean | null; seen?: number; now?: string; battery?: number }

const MIN = 60_000

/** null while loading. Offline Home can't vouch for the other devices, so their online state is null. */
export function useDevices(): Device[] | null {
  const { loaded, connection, apps, turns, voice, paused } = useRemyState()
  if (!loaded.node) return null
  const mac: Device = { id: "mac", kind: "mac", name: "This Mac", model: "MacBook Pro", here: true, online: true, now: paused ? "Paused" : voice.state === "standby" ? "Listening for you" : voice.state === "listening" ? "Listening" : voice.state === "thinking" ? "Thinking" : "Speaking" }
  const t = clock()
  const others: Device[] = [
    { id: "pc", kind: "windows", name: "Karanvir's PC", model: "Windows 11", online: true, now: "PowerPoint" },
    { id: "iphone", kind: "ios", name: "iPhone", model: "iPhone 17 Pro", online: true, battery: 64, seen: t - 4 * MIN, now: "Used 4 min ago" },
    { id: "tv", kind: "tv", name: "Living Room TV", model: "Fire TV", online: true, now: "YouTube" },
  ]
  if (connection === "offline") return [{ ...mac, online: null, now: "Offline" }, ...others.map((d) => ({ ...d, online: null, now: undefined, battery: undefined }))]
  if (loaded.apps && !apps.length && !turns.length) return [mac]
  return [mac, ...others]
}

/** The runs acting on a device: the brain names it by the device's name or its model. */
export const runsOn = (runs: Run[], d: Device) => runs.filter((r) => (r.state === "running" || r.state === "waiting") && (r.device === d.name || r.device === d.model || (d.here && !r.device)))

import { clock } from "../lib/clock"
import type { Bridge, Inbound } from "./types"
import type { WhoopReading, WhoopStatus } from "./whoop"

/** What the preview's WHOOP is doing, with ?whoop=. Every number is invented. */
export const whoopScenes = ["connected", "setup", "secret", "out", "expired", "unconfirmed", "lost", "unscored", "unscorable", "norecovery", "calibrating", "none", "unavailable", "loading", "refused", "silent", "worst"] as const
export type WhoopScene = (typeof whoopScenes)[number]

const MINUTE = 60_000

export function whoopReading(scene: string, now = clock()): WhoopReading {
  const woke = new Date(now).setHours(6, 52, 0, 0)
  const end = woke > now ? now - 20 * MINUTE : woke
  const night = { start: end - 471 * MINUTE, end, offset: -new Date(end).getTimezoneOffset() }
  const sleep = { ...night, state: "scored" as const, asleep: 438, light: 231, deep: 88, rem: 119, awake: 33, performance: 86 }
  const recovery = { state: "scored" as const, score: 71, hrv: 58, resting: 54 }
  switch (scene) {
    case "none": return { state: "none" }
    case "unavailable": return { state: "unavailable" }
    case "unscored": return { state: "ok", sleep: { ...night, state: "pending" }, recovery: { state: "pending" } }
    case "unscorable": return { state: "ok", sleep: { ...night, state: "unscorable" }, recovery: { state: "unscorable" } }
    case "norecovery": return { state: "ok", sleep, recovery: { state: "none" } }
    case "calibrating": return { state: "ok", sleep, recovery: { ...recovery, calibrating: true } }
    case "worst": return { state: "ok", sleep: { ...sleep, start: end - 1_439 * MINUTE, asleep: 1_379, light: 1_019, deep: 1, rem: 359, awake: 60, performance: 100 }, recovery: { state: "scored", score: 100, hrv: 248, resting: 104, calibrating: true } }
    default: return { state: "ok", sleep, recovery }
  }
}

const starts: Partial<Record<WhoopScene, WhoopStatus>> = {
  setup: { state: "needs_setup", missing: ["WHOOP_CLIENT_ID", "WHOOP_CLIENT_SECRET"] },
  secret: { state: "needs_setup", missing: ["WHOOP_CLIENT_SECRET"] },
  out: { state: "signed_out" },
  refused: { state: "signed_out" },
  expired: { state: "expired" },
  unconfirmed: { state: "unconfirmed" },
  lost: { state: "unconfirmed", lost: true },
}

export function withWhoopFixtures(bridge: Bridge, scene: string): Bridge {
  if (!whoopScenes.some((id) => id === scene)) return bridge
  let receive: (message: Inbound) => void = () => {}
  let online = false
  let status: WhoopStatus = starts[scene as WhoopScene] ?? { state: "connected" }
  const timers = new Set<ReturnType<typeof setTimeout>>()
  const later = (ms: number, message: () => Inbound) => {
    const timer = setTimeout(() => { timers.delete(timer); if (online) receive(message()) }, ms)
    timers.add(timer)
  }
  return {
    subscribe(listener) {
      receive = listener
      const stop = bridge.subscribe((message) => {
        if (message.type === "connection") online = message.state === "online"
        listener(message.type === "features" ? { ...message, types: [...message.types, "whoop"] } : message)
      })
      return () => { timers.forEach(clearTimeout); timers.clear(); receive = () => {}; stop() }
    },
    send(message) {
      const { type } = message
      if (type === "open" && message.target.startsWith("https://whoop.example/")) {
        later(3_000, () => ({ type: "whoop", ...(status = { state: "connected" }) }))
        return
      }
      if (type !== "whoop.status" && type !== "whoop.connect" && type !== "whoop.disconnect" && type !== "whoop.day") return bridge.send(message)
      const { id } = message
      if (type === "whoop.status") later(150, () => ({ type: "whoop", id, ...status }))
      else if (scene === "silent" || (type === "whoop.day" && scene === "loading")) return
      else if (scene === "refused") later(300, () => ({ type: "error", id, error: "Reconnect this Mac to use WHOOP." }))
      else if (type === "whoop.connect") later(300, () => ({ type, id, url: "https://whoop.example/sign-in" }))
      else if (type === "whoop.day") later(700, () => ({ type, id, ...whoopReading(scene) }))
      else {
        later(100, () => ({ type: "whoop", ...(status = { state: "unconfirmed" }) }))
        later(900, () => ({ type: "whoop", id, ...(status = scene === "worst" ? { state: "unconfirmed" } : { state: "signed_out" }) }))
      }
    },
  }
}

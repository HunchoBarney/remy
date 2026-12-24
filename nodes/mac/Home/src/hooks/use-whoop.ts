import { useEffect, useSyncExternalStore } from "react"
import { WHOOP_FEATURE } from "@/bridge/whoop"
import { useClient, useRemyState } from "@/state"
import { useShown } from "./use-awake"

/** His WHOOP connection: `on` while the server offers it, `ready` while an action can reach it. */
export function useWhoop() {
  const { whoop: link } = useClient()
  const { features, connection } = useRemyState()
  const state = useSyncExternalStore(link.subscribe, link.snapshot, link.snapshot)
  return { ...state, link, on: features.includes(WHOOP_FEATURE) && state.status !== null, ready: connection === "online" }
}

/** The same with last night's reading, asked for while what shows it is `open` and on screen. */
export function useWhoopDay(open = true) {
  const whoop = useWhoop()
  const shown = useShown()
  const { link } = whoop
  const reads = whoop.on && whoop.ready && whoop.status?.state === "connected" && shown && open
  useEffect(() => (reads ? link.watch() : undefined), [link, reads])
  return whoop
}

import { lazy, startTransition, Suspense, useEffect, useLayoutEffect, useState, type ComponentType } from "react"
import { keepNavigation, takeNavigation } from "@/bridge/native"
import type { Bridge } from "@/bridge/types"
import { useRemyState } from "@/state"

const NextApp = lazy(() => import("./app"))
const LegacyShell = lazy(() => import("@/shell").then((m) => ({ default: m.Shell })))
const KEY = "remy.core"
const kept = () => { try { return localStorage.getItem(KEY) === "on" } catch { return false } }

let loadedNext: ComponentType<{ bridge: Bridge; native: boolean }> | undefined
let loadedLegacy: ComponentType<{ native: boolean }> | undefined
let stopKeeping: (() => void) | undefined
/** Have the last app ready before anything is drawn, and keep where the Mac asks to go while it loads. */
export const loadChosen = async () => {
  stopKeeping = keepNavigation()
  if (kept()) loadedNext = (await import("./app")).default
  else loadedLegacy = (await import("@/shell")).Shell
}

/** The new app when the brain has the shared core, and today's otherwise. The last answer is kept, so a launch doesn't show one and then the other. */
export function ChosenShell({ bridge, native }: { bridge: Bridge; native: boolean }) {
  const { features, connection } = useRemyState()
  const [on, setOn] = useState(kept)
  const [Next] = useState(() => loadedNext ?? NextApp)
  const [Legacy] = useState(() => loadedLegacy ?? LegacyShell)
  const said = connection === "online" && features.length > 0
  const has = features.includes("core.v1")
  useEffect(() => {
    if (!said) return
    startTransition(() => setOn(has))
    try { if (has) localStorage.setItem(KEY, "on"); else localStorage.removeItem(KEY) } catch { /* Asked again next time. */ }
  }, [said, has])
  const today = !on && said && !has
  useLayoutEffect(() => {
    stopKeeping?.()
    stopKeeping = undefined
    if (!native) return
    // Today's app has gone there itself. The new one may still be loading, or not chosen yet.
    if (today) return void takeNavigation()
    return keepNavigation()
  }, [native, today])
  return <Suspense>{on ? <Next bridge={bridge} native={native} /> : <Legacy native={native} />}</Suspense>
}

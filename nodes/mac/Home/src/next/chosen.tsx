import { lazy, Suspense, useEffect, useLayoutEffect, useState, type ComponentType } from "react"
import { keepNavigation, takeNavigation } from "@/bridge/native"
import type { Bridge } from "@/bridge/types"
import { Shell } from "@/shell"
import { useRemyState } from "@/state"

const NextApp = lazy(() => import("./app"))
const KEY = "remy.core"
const kept = () => { try { return localStorage.getItem(KEY) === "on" } catch { return false } }

let loaded: ComponentType<{ bridge: Bridge; native: boolean }> | undefined
let stopKeeping: (() => void) | undefined
/** Has the new app ready before anything is drawn when it was the last one shown, so the kept frame gives way to it and not to an empty page. Where the Mac asks to go before either app is listening is kept for it. */
export const loadChosen = async () => {
  stopKeeping = keepNavigation()
  if (!kept()) return
  loaded = (await import("./app")).default
}

/** The new app when the brain has the shared core, and today's otherwise. The last answer is kept, so a launch doesn't show one and then the other. */
export function ChosenShell({ bridge, native }: { bridge: Bridge; native: boolean }) {
  const { features, connection } = useRemyState()
  const [on, setOn] = useState(kept)
  const [Next] = useState(() => loaded ?? NextApp)
  const said = connection === "online" && features.length > 0
  const has = features.includes("core.v1")
  useEffect(() => {
    if (!said) return
    setOn(has)
    try { if (has) localStorage.setItem(KEY, "on"); else localStorage.removeItem(KEY) } catch { /* Asked again next time. */ }
  }, [said, has])
  const today = said && !has
  useLayoutEffect(() => {
    stopKeeping?.()
    stopKeeping = undefined
    if (!native) return
    // Today's app has gone there itself. The new one may still be loading, or not chosen yet.
    if (today) return void takeNavigation()
    return keepNavigation()
  }, [native, today])
  return on ? <Suspense><Next bridge={bridge} native={native} /></Suspense> : <Shell native={native} />
}

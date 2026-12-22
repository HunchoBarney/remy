import { lazy, Suspense, useEffect, useLayoutEffect, useState } from "react"
import { keepNavigation, takeNavigation } from "@/bridge/native"
import type { Bridge } from "@/bridge/types"
import { Shell } from "@/shell"
import { useRemyState } from "@/state"

const NextApp = lazy(() => import("./app"))
const KEY = "remy.core"

/** The new app when the brain has the shared core, and today's otherwise. The last answer is kept, so a launch doesn't show one and then the other. */
export function ChosenShell({ bridge, native }: { bridge: Bridge; native: boolean }) {
  const { features, connection } = useRemyState()
  const [on, setOn] = useState(() => { try { return localStorage.getItem(KEY) === "on" } catch { return false } })
  const said = connection === "online" && features.length > 0
  const has = features.includes("core.v1")
  useEffect(() => {
    if (!said) return
    setOn(has)
    try { if (has) localStorage.setItem(KEY, "on"); else localStorage.removeItem(KEY) } catch { /* Asked again next time. */ }
  }, [said, has])
  const today = said && !has
  useLayoutEffect(() => {
    if (!native) return
    // Today's app has gone there itself. The new one may still be loading, or not chosen yet.
    if (today) return void takeNavigation()
    return keepNavigation()
  }, [native, today])
  return on ? <Suspense><NextApp bridge={bridge} native={native} /></Suspense> : <Shell native={native} />
}

import { useEffect, useMemo, useRef, useState } from "react"
import type { Bridge } from "@/bridge/types"
import { homeKey } from "@/bridge/snapshot"
import { watchAway } from "@/lib/away"
import { useClient, useRemyState } from "@/state"
import { CoreSource } from "@/work/core"
import { WorkProvider, WorkStore } from "@/work/store"
import { sayRefused } from "./alerts"
import { mailSlot } from "./mail"
import { windowRoute } from "./nav"
import { NextShell } from "./shell"

/** The new app over the brain's shared core. Another home starts it over, so nothing typed or open here follows. */
export default function NextApp({ bridge, native }: { bridge: Bridge; native: boolean }) {
  const client = useClient()
  const { homeGeneration } = useRemyState()
  const [source] = useState(() => new CoreSource(bridge, client))
  const route = useMemo(() => windowRoute(homeKey(), homeGeneration > 0), [homeGeneration])
  const shown = useRef(route)
  useEffect(() => { shown.current = route }, [route])
  const [store] = useState(() => new WorkStore(source, sayRefused(() => shown.current)))
  useEffect(() => source.start(), [source])
  // He may leave from any page, and Home says what happened while he was gone.
  useEffect(() => { watchAway() }, [])
  return <WorkProvider store={store}><NextShell key={homeGeneration} native={native} route={route} mail={mailSlot} /></WorkProvider>
}

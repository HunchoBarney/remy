import { useEffect, useState } from "react"
import { toast } from "sonner"
import type { Bridge } from "@/bridge/types"
import { useClient } from "@/state"
import { CoreSource } from "@/work/core"
import { WorkProvider, WorkStore } from "@/work/store"
import { NextShell } from "./shell"

/** The new app over the brain's shared core. */
export default function NextApp({ bridge, native }: { bridge: Bridge; native: boolean }) {
  const client = useClient()
  const [source] = useState(() => new CoreSource(bridge, client))
  const [store] = useState(() => new WorkStore(source, (message) => toast.error(message)))
  useEffect(() => source.start(), [source])
  return <WorkProvider store={store}><NextShell native={native} /></WorkProvider>
}

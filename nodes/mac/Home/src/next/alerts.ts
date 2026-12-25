import { useEffect, useEffectEvent, useRef, useSyncExternalStore } from "react"
import { toast } from "sonner"
import type { RemyClient } from "@/bridge/client"
import type { Work } from "@/work/model"
import { NO_CODER } from "@/work/from-core"
import { useStore } from "@/work/store"
import { nameOf } from "./bits"
import { addDevice, threadPlace, type Place, type Route } from "./route"
import { inDock } from "./talk"

/** Says what didn't go through, with the way to fix it when there is one. */
export const sayRefused = (route: () => Route, client: RemyClient) => (message: string) =>
  void toast.error(message, message === NO_CODER && client.state.features.includes("devices.link") ? { action: { label: "Add a device", onClick: () => route().go(addDevice) } } : undefined)

export interface Alert { id: string; title: string; detail: string; place: Place }
/** What changed between two looks that he should hear about: something needs him, finished or failed. A child reports to its parent, so only a child that needs him is news. */
export function news(before: Work, after: Work): Alert[] {
  const alerts: Alert[] = []
  for (const request of after.requests) {
    if (request.closed || before.requests.some((r) => r.id === request.id)) continue
    const thread = after.threads.find((t) => t.id === request.thread)
    alerts.push({ id: "request:" + request.id, title: nameOf(after, request.agent) + " needs you", detail: request.title, place: thread ? threadPlace(thread) : { area: "home", page: "needs" } })
  }
  for (const thread of after.threads) {
    const was = before.threads.find((t) => t.id === thread.id)
    if (!was || was.state === thread.state || thread.parent || thread.about) continue
    // A merge that ends with its pull request still open is one he said no to, and nothing finished.
    const declined = was.merge?.state === "asking" && thread.merge
    if (thread.state === "done" && was.state === "running" && !declined) alerts.push({ id: "done:" + thread.id, title: nameOf(after, thread.agent) + " finished", detail: thread.title, place: threadPlace(thread) })
    if (thread.state === "failed") alerts.push({ id: "failed:" + thread.id, title: nameOf(after, thread.agent) + " couldn’t finish", detail: thread.title, place: threadPlace(thread) })
  }
  return alerts
}

/** The one alert path: once per event, never for what is already on screen. It compares all the work on every change, so it is a component of its own, where a redraw costs nothing. */
export function Alerts({ route }: { route: Route }) {
  const { subscribe, read } = useStore()
  const work = useSyncExternalStore(subscribe, read, read)
  const last = useRef(work)
  const tell = useEffectEvent((next: Work) => {
    const before = last.current
    last.current = next
    if (before === next || !before.agents.length) return
    const here = route.read()
    for (const alert of news(before, next)) {
      // A conversation can be on screen in Bots, wherever its alert would open it.
      if ((here.area === alert.place.area || here.page === "chat") && here.page === alert.place.page && here.id === alert.place.id) continue
      if (alert.place.page === "chat" && alert.place.id && inDock(alert.place.id)) continue
      toast(alert.title, { id: alert.id, description: alert.detail, action: { label: "Open", onClick: () => route.go(alert.place) } })
    }
  })
  useEffect(() => { tell(work) }, [work])
  return null
}

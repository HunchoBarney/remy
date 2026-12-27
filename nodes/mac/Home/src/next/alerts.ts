import { useEffect, useEffectEvent, useRef, useSyncExternalStore } from "react"
import { toast } from "sonner"
import type { RemyClient } from "@/bridge/client"
import type { Work } from "@/work/model"
import { NO_CODER } from "@/work/from-core"
import { OFFLINE, Refused, UNSURE } from "@/work/refused"
import { useStore, type WorkNotices } from "@/work/store"
import { isAwake } from "@/hooks/use-awake"
import { nameOf } from "./bits"
import { goalsOf, openAt, started } from "./code/goal/goals"
import { addDevice, threadPlace, type Place, type Route } from "./route"
import { inDock } from "./talk"

/** Says what didn't go through, with the way to fix it when there is one. */
export const sayRefused = (route: () => Route, client: RemyClient): WorkNotices => {
  const say = (message: string) =>
    void toast.error(message, message === NO_CODER && client.state.features.includes("devices.link") ? { action: { label: "Add a device", onClick: () => route().go(addDevice) } } : undefined)
  const scope = () => "unsent:" + client.state.homeGeneration + ":"
  let prefix = scope()
  const reset = () => {
    for (const { id } of toast.getToasts()) if (typeof id === "string" && id.startsWith(prefix)) toast.dismiss(id)
    prefix = scope()
  }
  const result: WorkNotices["result"] = (command, failure) => {
    const id = "key" in command && command.key ? prefix + command.type + ":" + command.key : undefined
    if (failure?.fail === say && failure.message === OFFLINE && failure.cause instanceof Refused && failure.cause.code === "unsent") {
      toast.error("Remy wasn’t ready. This attempt wasn’t sent.", { id })
      return
    }
    if (id && toast.getToasts().some((notice) => notice.id === id)) toast.dismiss(id)
    if (!failure) return
    const { message, cause, fail } = failure
    fail(message === OFFLINE && cause instanceof Refused && !cause.code ? UNSURE : message)
  }
  return Object.assign(say, { result, reset })
}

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

/** Whether he is looking at it: the window is in front, and the page or the Dock shows it. A goal shows its whole team, an agent itself and its helpers, and Needs you every request. */
function inFront(work: Work, here: Place, { id, place }: Alert): boolean {
  if (!isAwake()) return false
  const asks = id.startsWith("request:")
  if (asks && here.area === "home") {
    if (here.page === "needs") return true
    if (!here.page && document.querySelector<HTMLElement>("[data-detail-card][data-state=open] [data-request]")?.dataset.request === id.slice("request:".length)) return true
  }
  if (place.page !== "chat" || !place.id) return false
  // A conversation can be on screen in Bots, wherever its alert would open it.
  if (inDock(place.id) || (here.page === "chat" && here.id === place.id)) return true
  const { goal, agent } = here.area === "code" ? openAt(goalsOf(work), here) : {}
  if (!goal) return false
  // What the one that wrote the plan asks isn't on the goal's page.
  const shown = agent && agent !== goal.lead ? [agent, ...started(goal, agent.id)] : asks ? goal.team : [goal.lead, ...goal.team]
  return shown.some((t) => t?.id === place.id)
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
      if (inFront(next, here, alert)) continue
      toast(alert.title, { id: alert.id, description: alert.detail, action: { label: "Open", onClick: () => route.go(alert.place) } })
    }
  })
  useEffect(() => { tell(work) }, [work])
  return null
}

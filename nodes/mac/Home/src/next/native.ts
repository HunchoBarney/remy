import { useEffectEvent, useLayoutEffect, useState } from "react"
import { acknowledgeNativeView } from "@/bridge/native"
import { openDetail } from "@/lib/detail"
import type { View } from "@/shell"
import { placeFor } from "./home"
import type { Place, Route } from "./route"

/** What the Mac calls the place on screen. It only says a view is open once the page has said so. */
export function viewOf({ area, page }: Place, mail = false): View | null {
  if (area === "home") return page === "inbox" ? "inbox" : page === "todos" ? "tasks" : page === "did" ? "activity" : page === "new" || page === "chat" || page === "earlier" ? "chat" : page ? null : "home"
  return area === "mail" ? mail ? "mail" : "inbox" : area === "notes" ? "memory" : area
}

/** Goes where the Mac asks, from a notification, the menu or his voice, and tells it what is showing. */
export function useNativeViews(native: boolean, route: Route, place: Place, mail: boolean) {
  const [revision, setRevision] = useState<number>()
  const go = useEffectEvent((event: Event) => {
    const detail = (event as CustomEvent<{ type: string; view: View; offer?: string; revision?: number }>).detail
    const to = detail?.type === "navigate" ? placeFor(detail.view, mail) : undefined
    if (!to) return
    route.go(to)
    if (detail.view === "home" && typeof detail.offer === "string") openDetail({ kind: "suggestion", id: detail.offer })
    setRevision(detail.revision)
  })
  useLayoutEffect(() => {
    if (!native) return
    window.addEventListener("remy:navigate", go)
    return () => window.removeEventListener("remy:navigate", go)
  }, [native])
  useLayoutEffect(() => { if (native) acknowledgeNativeView(viewOf(place, mail) ?? "", revision) }, [native, place, mail, revision])
}

import { useEffect, useEffectEvent, useLayoutEffect, useState } from "react"
import { acknowledgeNativeView, takeNavigation } from "@/bridge/native"
import { openDetail } from "@/lib/detail"
import type { View } from "@/shell"
import { useWork } from "@/work/store"
import { placeFor } from "./home"
import { threadPlace, type Place, type Route } from "./route"

/** What the Mac calls the place on screen. It only says a view is open once the page has said so. */
export function viewOf({ area, page }: Place, mail = false): View | null {
  if (area === "home") return page === "inbox" ? "inbox" : page === "todos" ? "tasks" : page === "did" ? "activity" : page === "new" || page === "chat" || page === "earlier" ? "chat" : page ? null : "home"
  return area === "mail" ? mail ? "mail" : "inbox" : area === "notes" ? "memory" : area
}

/** Goes where the Mac asks, from a notification, the menu or his voice, and tells it what is showing. */
export function useNativeViews(native: boolean, route: Route, place: Place, mail: boolean) {
  const [revision, setRevision] = useState<number>()
  const { threads, loading } = useWork()
  /** The conversation a notification asked for, while the shared record that says where it lives is still loading. */
  const [wanted, setWanted] = useState<string>()
  const open = useEffectEvent((id: string) => {
    const thread = threads.find((t) => t.id === id)
    if (thread) route.go(threadPlace(thread))
  })
  useEffect(() => {
    if (!wanted || loading) return
    open(wanted)
    setWanted(undefined)
  }, [wanted, loading])
  const go = useEffectEvent(() => {
    const detail = takeNavigation() as { type: string; view: View; offer?: string; needs?: boolean; thread?: string; revision?: number } | undefined
    if (detail?.type !== "navigate") return
    const to: Place | undefined = detail.needs ? { area: "home", page: "needs" } : placeFor(detail.view, mail)
    if (!to) return
    route.go(to)
    if (detail.view === "home" && typeof detail.offer === "string") openDetail({ kind: "suggestion", id: detail.offer })
    setWanted(detail.thread)
    setRevision(detail.revision)
  })
  useLayoutEffect(() => {
    if (!native) return
    go()
    window.addEventListener("remy:navigate", go)
    return () => window.removeEventListener("remy:navigate", go)
  }, [native])
  useLayoutEffect(() => { if (native) acknowledgeNativeView(viewOf(place, mail) ?? "", revision, place.page === "chat" ? place.id : undefined) }, [native, place, mail, revision])
}

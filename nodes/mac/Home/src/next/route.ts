import { useSyncExternalStore } from "react"
import type { Issue, Thread } from "@/work/model"

export type Area = "home" | "mail" | "code" | "bots" | "calendar" | "contacts" | "notes" | "devices" | "settings"
/** Where the window is: an area, the page open in it, and what that page shows. */
export interface Place { area: Area; page?: string; id?: string; resumeNotes?: true; todoFilter?: "undated" | "done" }

const same = (a: Place, b: Place) => a.area === b.area && a.page === b.page && a.id === b.id && a.todoFilter === b.todoFilter

/** One history over every area. Each area also remembers where he left it, so coming back is coming back. */
export class Route {
  private stack: Place[]
  private index = 0
  private arrival = 0
  private displayedNote?: () => string | undefined
  private kept = new Map<Area, Place>()
  private listeners = new Set<() => void>()
  constructor(first: Place = { area: "home" }) { this.stack = [first]; this.kept.set(first.area, first) }
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener) } }
  read = () => this.stack[this.index]
  visit = () => this.arrival
  showingNote = (read: () => string | undefined) => {
    this.displayedNote = read
    return () => { this.displayedNote = undefined }
  }
  /** Where an area was left; its front page when it hasn't been opened. */
  last = (area: Area) => {
    const place = this.kept.get(area) ?? { area }
    this.kept.set(area, place)
    return place
  }
  go = (place: Place) => {
    const resume = place.area === "notes" && place === this.kept.get("notes")
    const requestNote = place.area === "notes" && place.page === "note" && !resume
    if (requestNote ? this.read().area === "notes" && place.id === this.displayedNote?.() : same(place, this.read())) return
    if (resume) place = { ...place, resumeNotes: true }
    this.stack = [...this.stack.slice(0, this.index + 1), place].slice(-50)
    this.index = this.stack.length - 1
    this.arrive(place)
  }
  /** A conversation opened from inside Bots stays there, so back is the bot's page. */
  open = (thread: Pick<Thread, "id" | "project">) => this.go(this.read().area === "bots" ? { area: "bots", page: "chat", id: thread.id } : threadPlace(thread))
  /** Changes area, back to where he left it. Asking for the area he is in goes to its front page. */
  enter = (area: Area) => this.go(this.read().area === area ? { area } : this.last(area))
  step = (by: -1 | 1) => {
    const next = this.stack[this.index + by]
    if (!next) return
    this.index += by
    this.arrive(next)
  }
  /** Closes what is open on a page. Where he came to it from that page, this goes back, so Back doesn't open it again. */
  close = (to?: Place) => {
    const { id: _, ...rest } = this.read()
    const page = to ?? rest
    const before = this.stack[this.index - 1]
    if (before && same(before, page)) this.step(-1)
    else this.go(page)
  }
  private arrive(place: Place) {
    this.arrival++
    this.kept.set(place.area, place)
    this.listeners.forEach((l) => l())
  }
}
export const newChat: Place = { area: "home", page: "new" }
export const addDevice: Place = { area: "devices", page: "add" }
/** What Remy remembers, beside his notes. A place of its own each time, so asking again opens it again. */
export const memory = (): Place => ({ area: "notes", page: "memory" })
export const usePlace = (route: Route) => useSyncExternalStore(route.subscribe, route.read, route.read)
/** An area's own place, whether or not it is the one on screen, so a hidden area never re-renders to another's page. */
export const useAreaPlace = (route: Route, area: Area) => {
  const get = () => route.last(area)
  return useSyncExternalStore(route.subscribe, get, get)
}

/** An issue opens in Code; his own to-dos open in Home. */
export const issuePlace = (issue: Pick<Issue, "id" | "project">): Place => (issue.project ? { area: "code", page: "issues", id: issue.id } : { area: "home", page: "todos", id: issue.id })
/** A thread with a project opens in Code's workspace; any other is a conversation with Remy. */
export const threadPlace = (thread: Pick<Thread, "id" | "project">): Place => ({ area: thread.project ? "code" : "home", page: "chat", id: thread.id })

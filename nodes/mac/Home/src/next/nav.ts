import { useSyncExternalStore } from "react"
import { BookUser, Bot, CalendarDays, CodeXml, House, Mail, MonitorSmartphone, NotebookText, Settings2, type LucideIcon } from "lucide-react"
import type { Area } from "./route"

export interface AreaInfo { area: Area; label: string; icon: LucideIcon; keep?: true; /** Its colours in the dither: one petal of the mark each, all four on Home. */ palette?: string[] }
/** The areas, top to bottom. Change this list to change the app's main places; Settings always sits at the bottom. */
export const areas: AreaInfo[] = [
  { area: "home", label: "Home", icon: House, keep: true },
  { area: "mail", label: "Mail", icon: Mail, palette: ["#A9C1FF", "#507EEC", "#D3E0FF", "#F784AA"] },
  { area: "code", label: "Code", icon: CodeXml, palette: ["#D9EC95", "#B8DC36", "#8FD3A8", "#507EEC"] },
  { area: "bots", label: "Bots", icon: Bot, palette: ["#FBC3D5", "#F784AA", "#F4B242", "#E85262"] },
  { area: "calendar", label: "Calendar", icon: CalendarDays, palette: ["#F9BFC5", "#E85262", "#F4B242", "#F784AA"] },
  { area: "contacts", label: "People", icon: BookUser, palette: ["#DCCBFF", "#B284FF", "#A9C1FF", "#F784AA"] },
  { area: "notes", label: "Notes", icon: NotebookText, palette: ["#FBE3A6", "#F4B242", "#F9BFC5", "#B8DC36"] },
  { area: "devices", label: "Devices", icon: MonitorSmartphone, palette: ["#BFEFF5", "#4CCCE0", "#A9C1FF", "#B8DC36"] },
]
export const settingsArea: AreaInfo = { area: "settings", label: "Settings", icon: Settings2, palette: ["#D9DCE4", "#B9BECB", "#E6E8EE", "#A9C1FF"] }
export const areaInfo = (area: Area) => areas.find((a) => a.area === area) ?? settingsArea

export interface Layout { order: Area[]; hidden: Area[] }
const KEY = "remy.areas"

/** His order first, then any area added since he last arranged them, where it belongs by default. */
export function arrange({ order, hidden }: Layout) {
  const rank = (area: Area) => { const at = order.indexOf(area); return at < 0 ? areas.findIndex((p) => p.area === area) : at }
  const sorted = [...areas].sort((a, b) => rank(a.area) - rank(b.area))
  return { shown: sorted.filter((p) => p.keep || !hidden.includes(p.area)), hidden: sorted.filter((p) => !p.keep && hidden.includes(p.area)) }
}
export function move(layout: Layout, area: Area, by: -1 | 1): Layout {
  const { shown, hidden } = arrange(layout)
  const order = shown.map((p) => p.area)
  const at = order.indexOf(area)
  if (at < 0 || !order[at + by]) return layout
  ;[order[at], order[at + by]] = [order[at + by], order[at]]
  return { ...layout, order: [...order, ...hidden.map((p) => p.area)] }
}

/** A choice kept on this Mac and shared by every component that reads it. */
export function keptChoice<T>(key: string, fallback: T, valid: (value: unknown) => value is T) {
  const listeners = new Set<() => void>()
  let value = fallback
  try { const kept: unknown = JSON.parse(localStorage.getItem(key) ?? "null"); if (valid(kept)) value = kept } catch { /* nothing kept, or private mode */ }
  const read = () => value
  return {
    read,
    set(next: T) {
      value = next
      try { localStorage.setItem(key, JSON.stringify(next)) } catch { /* private mode */ }
      listeners.forEach((l) => l())
    },
    use: () => useSyncExternalStore((l) => { listeners.add(l); return () => { listeners.delete(l) } }, read, read),
  }
}
const isLayout = (v: unknown): v is Layout => Boolean(v) && Array.isArray((v as Layout).order) && Array.isArray((v as Layout).hidden)
export const layoutChoice = keptChoice<Layout>(KEY, { order: [], hidden: [] }, isLayout)
/** The project Code shows; "" is all of them. */
export const projectChoice = keptChoice<string>("remy.code.project", "", (v): v is string => typeof v === "string")

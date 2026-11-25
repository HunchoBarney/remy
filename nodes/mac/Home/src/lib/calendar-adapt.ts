import type { CalEvent, NewEvent } from "@/bridge/types"

export type ColorName = "red" | "orange" | "yellow" | "green" | "blue" | "purple" | "gray"

export function colorName(hex: string): ColorName {
  const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex)
  if (!m) return "gray"
  const [r, g, b] = m.slice(1).map((x) => parseInt(x, 16) / 255)
  const max = Math.max(r, g, b), min = Math.min(r, g, b)
  if (max - min < 0.08) return "gray"
  const h = max === r ? ((g - b) / (max - min) + 6) % 6 : max === g ? (b - r) / (max - min) + 2 : (r - g) / (max - min) + 4
  const deg = h * 60
  if (deg < 15 || deg >= 330) return "red"
  if (deg < 40) return "orange"
  if (deg < 65) return "yellow"
  if (deg < 170) return "green"
  if (deg < 255) return "blue"
  return "purple"
}

export function conferenceProvider(url: string) {
  if (/zoom\.us/.test(url)) return "zoom" as const
  if (/meet\.google/.test(url)) return "google-meet" as const
  if (/teams\.(microsoft|live)/.test(url)) return "microsoft-teams" as const
  return "other" as const
}

export const href = (link: string) => (/^https?:/.test(link) ? link : `https://${link}`)

export const travelNote = (e: CalEvent) =>
  e.leave_by ? `Leave by ${new Date(e.leave_by).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })}${e.travel ? ` · ${e.travel}` : ""}` : undefined

export function draftEvent(calendar: string, title: string, start: Date, end: Date, all_day?: boolean, place?: string, link?: string, notes?: string): NewEvent {
  return { calendar, title: title.trim() || "New event", start: start.getTime(), end: end.getTime(), all_day: all_day || undefined, place: place || undefined, link: link || undefined, notes: notes || undefined }
}

import type { CalEvent, Travel, Weather } from "@/bridge/types"

export function leaveFor(e: CalEvent, asked: Travel | undefined, now: number) {
  const t = asked && drivable(e.place) && asked.place === e.place && asked.start === e.start ? asked : undefined
  const at = t?.leave_by ?? e.leave_by
  if (!at || at >= e.start || e.start <= now) return undefined
  return { at, minutes: t?.minutes, travel: t?.minutes ? `${t.minutes} min drive` : e.travel }
}

const ONLINE = /^(zoom|google meet|meet|microsoft teams|teams|webex|facetime|skype|slack huddle|phone( call)?|call|online|virtual|remote|tbd|tba|n\/?a)\b/i

export const drivable = (place?: string) => {
  const p = place?.trim() ?? ""
  return p.length >= 3 && !p.includes("://") && !p.toLowerCase().startsWith("www.") && !ONLINE.test(p)
}

export type Departure = { at: number; title: string; travel?: string }

export function dayWindow(events: CalEvent[], travel: Record<string, Travel>, now: number) {
  let departure: Departure | undefined
  let until = Infinity
  let commitment: string | undefined
  for (const event of events) {
    if (event.all_day || event.end <= now) continue
    const leave = leaveFor(event, travel[event.id], now)
    const at = leave?.at ?? event.start
    if (at < until) {
      until = at
      commitment = leave ? `you leave for ${event.title}` : event.title
    }
    if (leave && leave.at > now && (!departure || leave.at < departure.at)) {
      departure = { at: leave.at, title: event.title, travel: leave.travel }
    }
  }
  const minutes = Math.ceil((until - now) / 60_000)
  return Number.isFinite(minutes) && minutes > 0 ? { departure, minutes, until: commitment } : { departure }
}

export function departureHour(hours: Weather["hours"], leave: number) {
  let closest: Weather["hours"][number] | undefined
  for (const hour of hours) {
    const delta = Math.abs(hour.at - leave)
    if (delta <= 30 * 60_000 && (!closest || delta < Math.abs(closest.at - leave))) closest = hour
  }
  return closest
}

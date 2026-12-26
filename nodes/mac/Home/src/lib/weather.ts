import type { AgendaItem, Weather } from "@/bridge/types"

const KEY = "remy.weather"
/** Older than this, a cached forecast's "now" is no longer now, so Home waits for a fresh one instead. */
export const WEATHER_MAX_AGE_MS = 3 * 3_600_000

/** The last forecast the brain pushed, so Home draws weather on open without waiting for the socket. */
export function cachedWeather(now = Date.now()): Weather | null {
  try {
    const raw = localStorage.getItem(KEY)
    const w = raw ? (JSON.parse(raw) as Weather) : null
    return w?.credit && Array.isArray(w.hours) && typeof w.at === "number" && now - w.at < WEATHER_MAX_AGE_MS ? w : null
  } catch {
    return null
  }
}

export function cacheWeather(w: Weather) {
  try { localStorage.setItem(KEY, JSON.stringify(w)) } catch { return }
}

const kinds: Record<number, string> = {
  0: "clear", 1: "mostly-clear", 2: "partly-cloudy", 3: "overcast", 45: "fog", 48: "fog",
  51: "drizzle", 53: "drizzle", 55: "drizzle", 61: "rain", 63: "rain", 65: "rain", 66: "sleet", 67: "sleet",
  71: "snow", 73: "snow", 75: "snow", 77: "snow", 80: "rain", 81: "rain", 82: "rain", 85: "snow", 86: "snow",
  95: "thunderstorms", 96: "thunderstorms", 99: "thunderstorms",
}

export function icon(code: number, day: boolean) {
  const kind = kinds[code] ?? "overcast"
  const tod = day ? "day" : "night"
  return ["clear", "mostly-clear", "partly-cloudy", "overcast", "fog", "thunderstorms"].includes(kind) ? `${kind}-${tod}` : `partly-cloudy-${tod}-${kind}`
}

export function isDay(w: Weather, at: number) {
  if (w.today.sunrise && w.today.sunset) {
    const d = new Date(at), rise = new Date(w.today.sunrise), set = new Date(w.today.sunset)
    const minutes = (x: Date) => x.getHours() * 60 + x.getMinutes()
    return minutes(d) >= minutes(rise) && minutes(d) < minutes(set)
  }
  const h = new Date(at).getHours()
  return h >= 6 && h < 18
}

/** Rain worth mentioning: a likely chance when the source gives one, else a measurable amount. */
export const wet = (w: Weather, x: { rain: number; rain_chance?: number }) => (x.rain_chance !== undefined ? x.rain_chance >= 50 : x.rain >= (w.units === "f" ? 0.02 : 0.5))

const hour = (ms: number) => new Date(ms).toLocaleTimeString("en-US", { hour: "numeric" })

/** One plain line about what the weather means for today, or tomorrow in the evening. */
export function cue(w: Weather, agenda: AgendaItem[], evening: boolean): string {
  if (evening && w.days[1]) {
    const t = w.days[1]
    return wet(w, t) ? `Rain likely tomorrow, high ${t.high}°` : `${t.text} tomorrow, ${t.high}° / ${t.low}°`
  }
  const rain = w.hours.find((h) => wet(w, h))
  if (rain) {
    const out = agenda.find((e) => e.kind === "event" && e.place && !e.link && Math.abs(e.at - rain.at) < 3 * 3_600_000)
    return out ? `Rain from ${hour(rain.at)}, take an umbrella to ${out.title}` : `Rain from ${hour(rain.at)}`
  }
  const cold = w.units === "f" ? w.today.low <= 45 : w.today.low <= 7
  if (cold) return `Down to ${w.today.low}° later`
  return `High ${w.today.high}°, low ${w.today.low}°`
}

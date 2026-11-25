import { useEffect, useState } from "react"
import type { AgendaItem, Place } from "@/bridge/types"
import { clock } from "./clock"

export interface Forecast {
  unit: "F" | "C"
  now: { temp: number; feels: number; code: number; day: boolean }
  hours: { at: number; temp: number; rain: number; code: number; day: boolean }[]
  today: { high: number; low: number; rain: number; code: number }
  tomorrow: { high: number; low: number; rain: number; code: number }
}

const conditions: Record<number, [string, string]> = {
  0: ["Clear", "clear"], 1: ["Mostly clear", "mostly-clear"], 2: ["Partly cloudy", "partly-cloudy"], 3: ["Overcast", "overcast"],
  45: ["Fog", "fog"], 48: ["Fog", "fog"], 51: ["Light drizzle", "drizzle"], 53: ["Drizzle", "drizzle"], 55: ["Drizzle", "drizzle"],
  61: ["Light rain", "rain"], 63: ["Rain", "rain"], 65: ["Heavy rain", "rain"], 66: ["Freezing rain", "sleet"], 67: ["Freezing rain", "sleet"],
  71: ["Light snow", "snow"], 73: ["Snow", "snow"], 75: ["Heavy snow", "snow"], 77: ["Snow grains", "snow"],
  80: ["Showers", "rain"], 81: ["Showers", "rain"], 82: ["Heavy showers", "rain"], 85: ["Snow showers", "snow"], 86: ["Snow showers", "snow"],
  95: ["Thunderstorms", "thunderstorms"], 96: ["Thunderstorms", "thunderstorms"], 99: ["Thunderstorms", "thunderstorms"],
}

export const describe = (code: number) => conditions[code]?.[0] ?? "—"

export function icon(code: number, day: boolean) {
  const kind = conditions[code]?.[1] ?? "overcast"
  const tod = day ? "day" : "night"
  if (kind === "clear") return `clear-${tod}`
  if (kind === "mostly-clear") return `mostly-clear-${tod}`
  if (kind === "partly-cloudy") return `partly-cloudy-${tod}`
  if (kind === "overcast") return `overcast-${tod}`
  if (kind === "fog") return `fog-${tod}`
  if (kind === "thunderstorms") return `thunderstorms-${tod}`
  return `partly-cloudy-${tod}-${kind}`
}

export async function fetchForecast(place: Place): Promise<Forecast> {
  const unit = place.country === "US" ? "F" : "C"
  const url = new URL("https://api.open-meteo.com/v1/forecast")
  url.search = new URLSearchParams({
    latitude: String(place.lat),
    longitude: String(place.lon),
    current: "temperature_2m,apparent_temperature,weather_code,is_day",
    hourly: "temperature_2m,precipitation_probability,weather_code,is_day",
    daily: "weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max",
    timezone: "auto",
    forecast_days: "3",
    temperature_unit: unit === "F" ? "fahrenheit" : "celsius",
    timeformat: "unixtime",
  }).toString()
  const res = await fetch(url)
  if (!res.ok) throw new Error(`Open-Meteo ${res.status}`)
  const j = await res.json()
  const t = clock()
  const hours = (j.hourly.time as number[])
    .map((s, i) => ({ at: s * 1000, temp: Math.round(j.hourly.temperature_2m[i]), rain: j.hourly.precipitation_probability[i] ?? 0, code: j.hourly.weather_code[i], day: j.hourly.is_day[i] === 1 }))
    .filter((h) => h.at > t)
    .slice(0, 12)
  const day = (i: number) => ({ high: Math.round(j.daily.temperature_2m_max[i]), low: Math.round(j.daily.temperature_2m_min[i]), rain: j.daily.precipitation_probability_max[i] ?? 0, code: j.daily.weather_code[i] })
  return {
    unit,
    now: { temp: Math.round(j.current.temperature_2m), feels: Math.round(j.current.apparent_temperature), code: j.current.weather_code, day: j.current.is_day === 1 },
    hours,
    today: day(0),
    tomorrow: day(1),
  }
}

export function useForecast(place: Place | null) {
  const [state, setState] = useState<{ forecast: Forecast | null; error: boolean }>({ forecast: null, error: false })
  useEffect(() => {
    if (!place) return
    let cancelled = false
    fetchForecast(place)
      .then((forecast) => !cancelled && setState({ forecast, error: false }))
      .catch(() => !cancelled && setState({ forecast: null, error: true }))
    return () => {
      cancelled = true
    }
  }, [place?.lat, place?.lon])
  return state
}

export function cue(f: Forecast, agenda: AgendaItem[], evening: boolean): string {
  if (evening) {
    const t = f.tomorrow
    return t.rain >= 50 ? `Tomorrow ${t.high}°, rain likely. Take an umbrella.` : `Tomorrow ${describe(t.code).toLowerCase()}, ${t.high}° / ${t.low}°.`
  }
  const wet = f.hours.find((h) => h.rain >= 50)
  if (wet) {
    const out = agenda.find((e) => e.kind === "event" && e.place && e.place !== "Zoom" && Math.abs(e.at - wet.at) < 3 * 3_600_000)
    const when = new Date(wet.at).toLocaleTimeString("en-US", { hour: "numeric" })
    return out ? `Rain from ${when}. Take an umbrella to ${out.title}.` : `Rain likely from ${when}.`
  }
  const cold = f.unit === "F" ? f.today.low <= 45 : f.today.low <= 7
  if (cold) return `Cold later, down to ${f.today.low}°. Bring a jacket.`
  return `${describe(f.today.code)} today, high ${f.today.high}°.`
}

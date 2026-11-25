import type { Place, Weather } from "./types"

const texts: Record<number, string> = {
  0: "Clear", 1: "Mostly clear", 2: "Partly cloudy", 3: "Overcast", 45: "Fog", 48: "Fog", 51: "Light drizzle", 53: "Drizzle", 55: "Drizzle",
  61: "Light rain", 63: "Rain", 65: "Heavy rain", 66: "Freezing rain", 67: "Freezing rain", 71: "Light snow", 73: "Snow", 75: "Heavy snow", 77: "Snow",
  80: "Showers", 81: "Showers", 82: "Heavy showers", 85: "Snow showers", 86: "Snow showers", 95: "Thunderstorms", 96: "Thunderstorms", 99: "Thunderstorms",
}

/** Stands in for the brain's weather prefetch in the preview: one Open-Meteo call, in the shape the brain pushes. */
export async function brainWeather(place: Place): Promise<Weather> {
  const f = place.country === "US"
  const url = new URL("https://api.open-meteo.com/v1/forecast")
  url.search = new URLSearchParams({
    latitude: String(place.lat),
    longitude: String(place.lon),
    current: "temperature_2m,apparent_temperature,weather_code,wind_speed_10m,relative_humidity_2m",
    hourly: "temperature_2m,precipitation_probability,precipitation,weather_code",
    daily: "weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max,precipitation_sum,sunrise,sunset",
    timezone: "auto",
    forecast_days: "7",
    temperature_unit: f ? "fahrenheit" : "celsius",
    wind_speed_unit: f ? "mph" : "kmh",
    precipitation_unit: f ? "inch" : "mm",
    timeformat: "unixtime",
  }).toString()
  const res = await fetch(url)
  if (!res.ok) throw new Error(`Open-Meteo ${res.status}`)
  const j = await res.json()
  const now = Date.now()
  const r = Math.round
  const amount = (x: number) => Number((x ?? 0).toFixed(f ? 2 : 1))
  return {
    place: { city: place.city, source: place.source },
    at: now,
    units: f ? "f" : "c",
    credit: { name: "Open-Meteo", url: "https://open-meteo.com" },
    now: { temp: r(j.current.temperature_2m), feels: r(j.current.apparent_temperature), code: j.current.weather_code, text: texts[j.current.weather_code] ?? "Cloudy", wind: r(j.current.wind_speed_10m), humidity: j.current.relative_humidity_2m },
    today: { high: r(j.daily.temperature_2m_max[0]), low: r(j.daily.temperature_2m_min[0]), rain: amount(j.daily.precipitation_sum[0]), rain_chance: j.daily.precipitation_probability_max[0] ?? undefined, sunrise: j.daily.sunrise[0] * 1000, sunset: j.daily.sunset[0] * 1000 },
    hours: (j.hourly.time as number[]).map((s, i) => ({ at: s * 1000, temp: r(j.hourly.temperature_2m[i]), code: j.hourly.weather_code[i], rain: amount(j.hourly.precipitation[i]), rain_chance: j.hourly.precipitation_probability[i] ?? undefined })).filter((h) => h.at > now).slice(0, 12),
    days: (j.daily.time as number[]).map((s, i) => ({ date: new Date(s * 1000).toISOString().slice(0, 10), high: r(j.daily.temperature_2m_max[i]), low: r(j.daily.temperature_2m_min[i]), code: j.daily.weather_code[i], text: texts[j.daily.weather_code[i]] ?? "Cloudy", rain: amount(j.daily.precipitation_sum[i]), rain_chance: j.daily.precipitation_probability_max[i] ?? undefined })),
  }
}

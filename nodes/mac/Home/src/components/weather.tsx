import { useReducedMotionConfig } from "motion/react"
import { MapPin } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import type { AgendaItem, Place } from "@/bridge/types"
import { cue, describe, icon, useForecast } from "@/lib/weather"
import { useClient, useRemyState } from "@/state"
import { useWeatherVariant } from "@/lib/prototype"
import { PlacePicker } from "./place-picker"

const animated = import.meta.glob("/node_modules/@meteocons/svg/fill/{clear,mostly-clear,partly-cloudy,overcast,fog,thunderstorms}-{day,night}.svg", { eager: true, query: "?url", import: "default" }) as Record<string, string>
const animatedWet = import.meta.glob("/node_modules/@meteocons/svg/fill/partly-cloudy-{day,night}-{drizzle,rain,sleet,snow}.svg", { eager: true, query: "?url", import: "default" }) as Record<string, string>
const still = import.meta.glob("/node_modules/@meteocons/svg-static/fill/{clear,mostly-clear,partly-cloudy,overcast,fog,thunderstorms}-{day,night}.svg", { eager: true, query: "?url", import: "default" }) as Record<string, string>
const stillWet = import.meta.glob("/node_modules/@meteocons/svg-static/fill/partly-cloudy-{day,night}-{drizzle,rain,sleet,snow}.svg", { eager: true, query: "?url", import: "default" }) as Record<string, string>

function Icon({ code, day, size, reduce }: { code: number; day: boolean; size: number; reduce: boolean }) {
  const name = icon(code, day)
  const src = reduce
    ? still[`/node_modules/@meteocons/svg-static/fill/${name}.svg`] ?? stillWet[`/node_modules/@meteocons/svg-static/fill/${name}.svg`]
    : animated[`/node_modules/@meteocons/svg/fill/${name}.svg`] ?? animatedWet[`/node_modules/@meteocons/svg/fill/${name}.svg`]
  return <img src={src} alt="" width={size} height={size} draggable={false} className="shrink-0" style={{ width: size, height: size }} />
}

export function WeatherCard({ place, agenda, evening, onAsk }: { place: Place | null; agenda: AgendaItem[]; evening: boolean; onAsk: (text: string) => void }) {
  const client = useClient()
  const confirmed = place && place.source !== "ip" ? place : null
  const { forecast, error } = useForecast(confirmed)
  const { loaded } = useRemyState()
  const variant = useWeatherVariant()
  const reduce = Boolean(useReducedMotionConfig())
  if (!place && !loaded.place) return <Skeleton className="h-[148px] rounded-[14px]" />
  if (!confirmed) {
    return (
      <div className="rounded-[14px] border bg-card p-3.5">
        <p className="flex items-center gap-1.5 text-[13px] font-medium"><MapPin className="size-3.5 text-muted-foreground" />{place ? `Are you in ${place.city}?` : "Where are you?"}</p>
        <p className="mt-1 text-[12px] leading-[17px] text-muted-foreground">{place ? "That's a guess from your network. Confirm it, or pick your city, and Remy will show your weather." : "Pick your city and Remy will show your weather and travel times."}</p>
        <div className="mt-2.5 flex gap-1.5">
          {place && <Button size="xs" className="rounded-full px-3 active:scale-[0.97]" onClick={() => client.send({ type: "place.set", place: { ...place, source: "set" } }, "place")}>Yes, {place.city}</Button>}
          <PlacePicker place={place}><Button size="xs" variant="outline" className="rounded-full px-3">{place ? "Somewhere else" : "Choose city"}</Button></PlacePicker>
        </div>
      </div>
    )
  }
  if (!forecast) return error ? null : <Skeleton className={variant === "line" ? "h-11 rounded-[14px]" : "h-[148px] rounded-[14px]"} />
  const f = forecast
  const show = evening ? { temp: f.tomorrow.high, code: f.tomorrow.code, day: true } : f.now
  const city = (
    <PlacePicker place={confirmed}>
      <button onClick={(e) => e.stopPropagation()} className="flex shrink-0 items-center gap-1 rounded-full px-1.5 py-0.5 text-[11px] text-muted-foreground transition-colors hover:bg-muted hover:text-foreground" aria-label={`Location: ${confirmed.city}. Change`}><MapPin className="size-3" />{confirmed.city}</button>
    </PlacePicker>
  )
  if (variant === "line") {
    return (
      <div className="flex items-center gap-2.5 rounded-[14px] border bg-card px-3 py-2">
        <Icon code={show.code} day={show.day} size={28} reduce={reduce} />
        <button onClick={() => onAsk(evening ? "What's the weather tomorrow?" : "What's the weather looking like today?")} className="min-w-0 flex-1 truncate text-left text-[12.5px]">
          <span className="font-semibold tabular">{show.temp}°</span> <span className="text-muted-foreground">· {cue(f, agenda, evening)}</span>
        </button>
        {city}
      </div>
    )
  }
  return (
    <div className="relative">
    <div className="absolute top-3 right-3 z-10">{city}</div>
    <button
      onClick={() => onAsk(evening ? "What's the weather tomorrow?" : "What's the weather looking like today?")}
      className="group block w-full rounded-[14px] border bg-card p-3.5 text-left transition-[border-color,box-shadow] duration-150 hover:border-foreground/15 focus-visible:ring-2 focus-visible:ring-ring/60 focus-visible:outline-none active:scale-[0.99]"
      aria-label={`Weather: ${describe(show.code)}, ${show.temp} degrees. Ask Remy about the weather`}
    >
      <div className="flex items-start gap-3">
        <Icon code={show.code} day={show.day} size={52} reduce={reduce} />
        <div className="min-w-0 flex-1">
          <p className="flex items-baseline gap-1.5">
            <span className="font-heading text-[26px] leading-none font-semibold tracking-[-0.02em] tabular">{show.temp}°</span>
            <span className="truncate text-[12.5px] text-muted-foreground">{evening ? "Tomorrow" : describe(show.code)}</span>
          </p>
          <p className="mt-1 text-[11.5px] text-muted-foreground tabular">
            H {evening ? f.tomorrow.high : f.today.high}° · L {evening ? f.tomorrow.low : f.today.low}°
          </p>
        </div>
      </div>
      <p className="mt-2.5 text-[12.5px] leading-[17px] font-medium text-pretty">{cue(f, agenda, evening)}</p>
      {!evening && (
        <div className="mt-3 grid grid-cols-6 gap-1 border-t pt-2.5">
          {f.hours.slice(0, 6).map((h) => (
            <div key={h.at} className="flex flex-col items-center gap-0.5">
              <span className="text-[10.5px] text-muted-foreground">{new Date(h.at).toLocaleTimeString("en-US", { hour: "numeric" }).replace(" ", "").toLowerCase()}</span>
              <Icon code={h.code} day={h.day} size={24} reduce />
              <span className="text-[11.5px] font-medium tabular">{h.temp}°</span>
              <span className={h.rain >= 40 ? "text-[10px] text-blue tabular" : "text-[10px] text-transparent"}>{h.rain}%</span>
            </div>
          ))}
        </div>
      )}
      <p className="mt-2 text-[10px] text-faint">Weather data by Open-Meteo.com</p>
    </button>
    </div>
  )
}

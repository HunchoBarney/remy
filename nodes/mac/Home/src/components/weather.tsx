import { useReducedMotionConfig } from "motion/react"
import { MapPin } from "lucide-react"
import { Skeleton } from "@/components/ui/skeleton"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import type { AgendaItem, Place } from "@/bridge/types"
import { cue, describe, icon, useForecast } from "@/lib/weather"
import { useRemyState } from "@/state"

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
  const { forecast, error } = useForecast(place)
  const { loaded } = useRemyState()
  const reduce = Boolean(useReducedMotionConfig())
  if (!place) return loaded.place ? null : <Skeleton className="h-[148px] rounded-[14px]" />
  if (!forecast) return error ? null : <Skeleton className="h-[148px] rounded-[14px]" />
  const f = forecast
  const show = evening ? { temp: f.tomorrow.high, code: f.tomorrow.code, day: true } : f.now
  return (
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
        <Tooltip>
          <TooltipTrigger asChild>
            <span className="flex items-center gap-1 text-[11px] text-faint"><MapPin className="size-3" />{place.city}</span>
          </TooltipTrigger>
          <TooltipContent>{place.source === "mac" ? "From this Mac's location" : "Approximate, from your network"}</TooltipContent>
        </Tooltip>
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
  )
}

import { Car, MapPin } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import type { AgendaItem } from "@/bridge/types"
import { cue, icon, isDay, wet, WEATHER_MAX_AGE_MS } from "@/lib/weather"
import { departureHour, type Departure } from "@/lib/day-strip"
import { clock } from "@/lib/format"
import { daypart } from "@/lib/clock"
import { useClient, useRemyState } from "@/state"
import { later } from "./later"

const PlacePicker = later(() => import("./place-picker").then((m) => m.PlacePicker), ({ children }) => (
  <fieldset disabled className="contents">{children}</fieldset>
))

const icons = import.meta.glob("/node_modules/@meteocons/svg-static/fill/{clear,mostly-clear,partly-cloudy,overcast,fog,thunderstorms}-{day,night}.svg", { eager: true, query: "?url", import: "default" }) as Record<string, string>
const wetIcons = import.meta.glob("/node_modules/@meteocons/svg-static/fill/partly-cloudy-{day,night}-{drizzle,rain,sleet,snow}.svg", { eager: true, query: "?url", import: "default" }) as Record<string, string>

function Icon({ code, day, size }: { code: number; day: boolean; size: number }) {
  const path = `/node_modules/@meteocons/svg-static/fill/${icon(code, day)}.svg`
  return <img src={icons[path] ?? wetIcons[path]} alt="" width={size} height={size} draggable={false} className="shrink-0" style={{ width: size, height: size }} />
}

/** `small` is the temperature alone; the rest is in what it opens. */
export function WeatherChip({ agenda, now, departure, small }: { agenda: AgendaItem[]; now: number; departure?: Departure; small?: boolean }) {
  const client = useClient()
  const { weather: w, place } = useRemyState()
  if (!w || now - w.at >= WEATHER_MAX_AGE_MS) return null
  const guess = place?.source === "ip"
  const forecast = departure && departureHour(w.hours, departure.at)
  const line = cue(w, agenda, daypart(now) === "evening")
  const summary = forecast ? `${forecast.temp}° when you leave` : line
  const hours = w.hours.slice(0, 6)
  if (forecast && !hours.includes(forecast)) hours[5] = forecast
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button className="day-weather" aria-label={`Weather in ${w.place.city}: ${w.now.temp} degrees, ${w.now.text}. ${summary}${departure ? `. ${departure.title}, leave at ${clock(departure.at)}` : ""}`}>
          <Icon code={w.now.code} day={isDay(w, now)} size={small ? 26 : 36} />
          {small ? <b>{w.now.temp}°</b> : <><span className="min-w-0">
            <span><b>{w.now.temp}°</b> now</span>
            <span className="block truncate" title={summary}>{summary}</span>
          </span>
          <span className="day-place min-w-0">
            <span className="block truncate font-medium">{w.place.city}{guess && "?"}</span>
            <span className="block truncate">{w.now.text}</span>
          </span>
          {departure && (
            <span className="day-place min-w-0">
              <span className="block truncate font-medium">{departure.title}</span>
              <span className="block truncate">Leave at {clock(departure.at)}</span>
            </span>
          )}</>}
        </button>
      </PopoverTrigger>
      <PopoverContent align={small ? "end" : "start"} collisionPadding={10} aria-label="Weather details" className="max-h-(--radix-popover-content-available-height) w-[min(300px,calc(100vw-20px))] gap-0 overflow-y-auto p-0 motion-reduce:animate-none">
        <div className="flex items-start gap-3 px-4 pt-4">
          <Icon code={w.now.code} day={isDay(w, now)} size={44} />
          <div className="min-w-0 flex-1">
            <p className="flex items-baseline gap-2"><span className="text-display font-semibold tabular">{w.now.temp}°</span><span className="truncate text-small text-muted-foreground">{w.now.text}</span></p>
            <p className="text-small text-muted-foreground tabular">Feels {w.now.feels}° · H {w.today.high}° L {w.today.low}°</p>
          </div>
        </div>
        {departure && forecast && (
          <div className="flex items-center gap-2.5 px-4 pt-3 text-body">
            <Car className="size-4 shrink-0 text-event-blue-strong" />
            <div className="min-w-0 wrap-anywhere">
              <p className="font-medium">{departure.title} · Leave at {clock(departure.at)}</p>
              <p className="text-small text-muted-foreground">{departure.travel && `${departure.travel} · `}{forecast.temp}° at {clock(forecast.at)}</p>
            </div>
          </div>
        )}
        <p className="px-4 pt-2 text-body text-pretty">{line}</p>
        <div className="mt-3 grid grid-cols-6 border-t px-2 py-3">
          {hours.map((h) => (
            <div key={h.at} data-departure={h === forecast || undefined} className="flex flex-col items-center gap-0.5 rounded-lg py-1 data-[departure]:bg-muted">
              <span className="text-small text-muted-foreground">{new Date(h.at).toLocaleTimeString("en-US", { hour: "numeric" }).replace(" ", "").toLowerCase()}</span>
              <Icon code={h.code} day={isDay(w, h.at)} size={24} />
              <span className="text-small font-medium tabular">{h.temp}°</span>
              <span className={wet(w, h) ? "text-small text-blue tabular" : "text-small text-transparent"}>{h.rain_chance !== undefined ? `${h.rain_chance}%` : `${h.rain}${w.units === "f" ? "″" : " mm"}`}</span>
            </div>
          ))}
        </div>
        <div className="flex items-center gap-2 border-t px-3 py-2">
          {import.meta.env.MODE === "day-strip" ? (
            <span className="flex items-center gap-2 text-small"><MapPin className="size-3.5" />{w.place.city} · Sample</span>
          ) : guess && place ? (
            <>
              <span className="flex min-w-0 flex-1 items-center gap-1 text-small text-muted-foreground"><MapPin className="size-3.5 shrink-0" /><span className="truncate">{place.city}?</span></span>
              <Button size="xs" className="rounded-full px-2.5" onClick={() => client.send({ type: "place.set", place: { ...place, source: "set" } }, "place")}>Yes</Button>
              <PlacePicker><Button size="xs" variant="ghost" className="rounded-full px-2.5">Change</Button></PlacePicker>
            </>
          ) : (
            <>
              <PlacePicker><button className="flex min-w-0 flex-1 items-center gap-1 rounded-full px-1 text-small text-muted-foreground hover:text-foreground"><MapPin className="size-3.5 shrink-0" /><span className="truncate">{w.place.city}</span></button></PlacePicker>
              <button onClick={() => client.send({ type: "open", target: w.credit.url })} className="text-small text-faint hover:text-muted-foreground">{w.credit.name}</button>
            </>
          )}
        </div>
      </PopoverContent>
    </Popover>
  )
}

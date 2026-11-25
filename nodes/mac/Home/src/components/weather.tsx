import { MapPin } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import type { AgendaItem } from "@/bridge/types"
import { cue, icon, isDay, wet } from "@/lib/weather"
import { clock } from "@/lib/clock"
import { useClient, useRemyState } from "@/state"
import { PlacePicker } from "./place-picker"

const icons = import.meta.glob("/node_modules/@meteocons/svg-static/fill/{clear,mostly-clear,partly-cloudy,overcast,fog,thunderstorms}-{day,night}.svg", { eager: true, query: "?url", import: "default" }) as Record<string, string>
const wetIcons = import.meta.glob("/node_modules/@meteocons/svg-static/fill/partly-cloudy-{day,night}-{drizzle,rain,sleet,snow}.svg", { eager: true, query: "?url", import: "default" }) as Record<string, string>

function Icon({ code, day, size }: { code: number; day: boolean; size: number }) {
  const path = `/node_modules/@meteocons/svg-static/fill/${icon(code, day)}.svg`
  return <img src={icons[path] ?? wetIcons[path]} alt="" width={size} height={size} draggable={false} className="shrink-0" style={{ width: size, height: size }} />
}

/** Weather as one line in Home's header, drawn from the brain's cached forecast; the detail lives in its popover. */
export function WeatherChip({ agenda, evening }: { agenda: AgendaItem[]; evening: boolean }) {
  const client = useClient()
  const { weather: w, place } = useRemyState()
  if (!w) return null
  const now = clock()
  const guess = place?.source === "ip"
  const line = cue(w, agenda, evening)
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button className="flex h-8 min-w-0 items-center gap-1.5 rounded-full pr-3 pl-1.5 text-small text-muted-foreground transition-colors duration-150 outline-none hover:bg-muted/70 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 data-[state=open]:bg-muted" aria-label={`Weather: ${w.now.temp} degrees, ${w.now.text}. ${line}`}>
          <Icon code={w.now.code} day={isDay(w, now)} size={24} />
          <span className="font-medium text-foreground tabular">{w.now.temp}°</span>
          <span className="truncate">{line}</span>
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-[300px] p-0">
        <div className="flex items-start gap-3 px-4 pt-4">
          <Icon code={w.now.code} day={isDay(w, now)} size={44} />
          <div className="min-w-0 flex-1">
            <p className="flex items-baseline gap-2"><span className="text-display font-semibold tabular">{w.now.temp}°</span><span className="truncate text-small text-muted-foreground">{w.now.text}</span></p>
            <p className="text-small text-muted-foreground tabular">Feels {w.now.feels}° · H {w.today.high}° L {w.today.low}°</p>
          </div>
        </div>
        <p className="px-4 pt-3 text-body text-pretty">{line}</p>
        <div className="mt-3 grid grid-cols-6 border-t px-2 py-3">
          {w.hours.slice(0, 6).map((h) => (
            <div key={h.at} className="flex flex-col items-center gap-0.5">
              <span className="text-meta text-muted-foreground">{new Date(h.at).toLocaleTimeString("en-US", { hour: "numeric" }).replace(" ", "").toLowerCase()}</span>
              <Icon code={h.code} day={isDay(w, h.at)} size={24} />
              <span className="text-small font-medium tabular">{h.temp}°</span>
              <span className={wet(w, h) ? "text-meta text-blue tabular" : "text-meta text-transparent"}>{h.rain_chance !== undefined ? `${h.rain_chance}%` : `${h.rain}${w.units === "f" ? "″" : " mm"}`}</span>
            </div>
          ))}
        </div>
        <div className="flex items-center gap-2 border-t px-3 py-2">
          {guess && place ? (
            <>
              <span className="flex min-w-0 flex-1 items-center gap-1 text-small text-muted-foreground"><MapPin className="size-3.5 shrink-0" /><span className="truncate">{place.city}?</span></span>
              <Button size="xs" className="rounded-full px-2.5" onClick={() => client.send({ type: "place.set", place: { ...place, source: "set" } }, "place")}>Yes</Button>
              <PlacePicker><Button size="xs" variant="ghost" className="rounded-full px-2.5">Change</Button></PlacePicker>
            </>
          ) : (
            <>
              <PlacePicker><button className="flex min-w-0 flex-1 items-center gap-1 rounded-full px-1 text-small text-muted-foreground hover:text-foreground"><MapPin className="size-3.5 shrink-0" /><span className="truncate">{w.place.city}</span></button></PlacePicker>
              <button onClick={() => client.send({ type: "open", target: w.credit.url })} className="text-meta text-faint hover:text-muted-foreground">{w.credit.name}</button>
            </>
          )}
        </div>
      </PopoverContent>
    </Popover>
  )
}

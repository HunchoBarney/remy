import { useEffect, useState, type ReactNode } from "react"
import { MapPin, Search } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import type { Place } from "@/bridge/types"
import { useClient } from "@/state"

type Hit = { id: number; name: string; admin1?: string; country: string; country_code: string; latitude: number; longitude: number; timezone?: string }

export function PlacePicker({ place, children }: { place: Place | null; children: ReactNode }) {
  const client = useClient()
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState("")
  const [hits, setHits] = useState<Hit[]>([])
  useEffect(() => {
    if (query.trim().length < 2) return setHits([])
    const ctl = new AbortController()
    const timer = setTimeout(() => {
      fetch(`https://geocoding-api.open-meteo.com/v1/search?count=6&language=en&format=json&name=${encodeURIComponent(query.trim())}`, { signal: ctl.signal })
        .then((r) => r.json())
        .then((j: { results?: Hit[] }) => setHits(j.results ?? []))
        .catch(() => {})
    }, 180)
    return () => { clearTimeout(timer); ctl.abort() }
  }, [query])
  const choose = (h: Hit) => {
    client.send({ type: "place.set", place: { city: h.name, region: h.admin1, country: h.country_code, lat: h.latitude, lon: h.longitude, tz: h.timezone, source: "set" } }, "place")
    setOpen(false)
    setQuery("")
  }
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>{children}</PopoverTrigger>
      <PopoverContent align="end" className="w-72 p-1.5">
        <label className="flex h-8 items-center gap-2 rounded-md px-2">
          <Search className="size-3.5 text-muted-foreground" />
          <input autoFocus value={query} onChange={(e) => setQuery(e.target.value)} placeholder={place ? `Not ${place.city}? Type a city` : "Type your city"} className="min-w-0 flex-1 bg-transparent text-[13px] outline-none placeholder:text-faint" aria-label="City" />
        </label>
        {hits.length > 0 && (
          <ul className="mt-1 border-t pt-1">
            {hits.map((h) => (
              <li key={h.id}>
                <Button variant="ghost" size="sm" className="h-auto w-full justify-start gap-2 px-2 py-1.5 text-left font-normal" onClick={() => choose(h)}>
                  <MapPin className="size-3.5 text-muted-foreground" />
                  <span className="min-w-0 flex-1 truncate text-[13px]">{h.name}<span className="text-muted-foreground">{h.admin1 ? `, ${h.admin1}` : ""}, {h.country}</span></span>
                </Button>
              </li>
            ))}
          </ul>
        )}
        <p className="px-2 pt-1.5 pb-1 text-[11px] text-muted-foreground">Remy uses this for weather and travel times. Search by Open-Meteo.</p>
      </PopoverContent>
    </Popover>
  )
}

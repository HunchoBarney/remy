import { RotateCcw, Search, Settings2, X } from "lucide-react"
import { Popover as Primitive } from "radix-ui"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { Switch } from "@/components/ui/switch"

export const defaults = {
  query: "", notes: true, facts: true, topics: true, depth: 2,
  color: false, groups: [] as { query: string; color: string }[], labels: 1, radius: 1, thickness: 1, repel: 140, distance: 60,
}

type Settings = typeof defaults

export function GraphSettings({ value, update, local }: {
  value: Settings
  update: (next: Settings) => void
  local: boolean
}) {
  function toggle(key: "notes" | "topics" | "facts" | "color", label: string) {
    return (
      <label className="flex h-9 items-center justify-between px-1">
        {label}
        <Switch size="sm" checked={value[key]} onCheckedChange={checked => update({ ...value, [key]: checked })} />
      </label>
    )
  }

  function slider(key: "labels" | "radius" | "thickness" | "repel" | "distance" | "depth", label: string, min: number, max: number, step: number) {
    return (
      <label className="flex h-9 items-center justify-between px-1">
        {label}
        <input type="range" min={min} max={max} step={step} value={value[key]} className="w-[44%] accent-event-purple"
          onChange={e => update({ ...value, [key]: e.currentTarget.valueAsNumber })} />
      </label>
    )
  }

  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button variant="ghost" size="icon" aria-label="Graph settings" title="Graph settings"><Settings2 /></Button>
      </PopoverTrigger>
      <PopoverContent side="left" align="start" sideOffset={8} aria-label="Graph settings"
        className="max-h-[min(90vh,var(--radix-popover-content-available-height))] w-[254px] gap-1 overflow-y-auto rounded-xl p-3 text-small">
        <div className="flex items-center gap-1 pl-1">
          <span className="mr-auto font-medium">Filters</span>
          <Button variant="ghost" size="icon-sm" aria-label="Reset graph settings" title="Reset" onClick={() => update(defaults)}><RotateCcw /></Button>
          <Primitive.Close asChild>
            <Button variant="ghost" size="icon-sm" aria-label="Close settings"><X /></Button>
          </Primitive.Close>
        </div>
        <div className="relative my-1">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input aria-label="Search graph" placeholder="Search graph…" type="search" value={value.query}
            onChange={e => update({ ...value, query: e.target.value })} className="h-9 border-0 bg-muted pl-8 text-small" />
        </div>
        {local && slider("depth", "Depth", 1, 4, 1)}
        {toggle("topics", "Topics")}
        {toggle("notes", "Notes")}
        {toggle("facts", "Facts")}
        <details className="border-t">
          <summary className="py-2.5 font-medium">Groups</summary>
          {toggle("color", "Color by topic")}
          {value.groups.map((group, i) => <div key={i} className="mb-1 flex items-center gap-1">
            <input type="color" className="size-6 shrink-0" aria-label={`Group ${i + 1} color`} value={group.color}
              onChange={e => update({ ...value, groups: value.groups.map((g, j) => i === j ? { ...g, color: e.target.value } : g) })} />
            <Input className="h-7 min-w-0 flex-1" aria-label={`Group ${i + 1} search`} placeholder="Match text" value={group.query}
              onChange={e => update({ ...value, groups: value.groups.map((g, j) => i === j ? { ...g, query: e.target.value } : g) })} />
            <Button size="icon-sm" variant="ghost" aria-label={`Remove group ${i + 1}`}
              onClick={() => update({ ...value, groups: value.groups.filter((_, j) => i !== j) })}><X /></Button>
          </div>)}
          <Button variant="ghost" size="xs" className="mb-2" onClick={() => update({ ...value, groups: [...value.groups, { query: "", color: "#36a181" }] })}>Add group</Button>
        </details>
        <details className="border-t">
          <summary className="py-2.5 font-medium">Display</summary>
          {slider("labels", "Text fade", 0, 2, 0.1)}
          {slider("radius", "Node size", 0.5, 1.8, 0.1)}
          {slider("thickness", "Line thickness", 0.5, 2.5, 0.1)}
        </details>
        <details className="border-t">
          <summary className="py-2.5 font-medium">Forces</summary>
          {slider("repel", "Repel force", 30, 360, 10)}
          {slider("distance", "Link distance", 20, 140, 5)}
        </details>
      </PopoverContent>
    </Popover>
  )
}

import { useState } from "react"
import { useTheme } from "next-themes"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import { Switch } from "@/components/ui/switch"
import { Button } from "@/components/ui/button"
import type { MockBrain, MockMode } from "@/bridge/mock"
import { setDither, useDither } from "@/lib/dither"

export function PreviewBar({ mock, mode, setMode, reduce, setReduce, hour, setHour }: { mock: MockBrain; mode: MockMode; setMode: (mode: MockMode) => void; reduce: boolean; setReduce: (on: boolean) => void; hour: string; setHour: (hour: string) => void }) {
  const { resolvedTheme, setTheme } = useTheme()
  const [fail, setFail] = useState(false)
  const dither = useDither()
  return (
    <div className="pointer-events-auto flex flex-wrap items-center justify-center gap-x-4 gap-y-2 rounded-2xl border bg-background/80 px-3 py-2 text-[12px] shadow-lg backdrop-blur-xl" role="toolbar" aria-label="Prototype controls">
      <span className="font-medium text-muted-foreground">Prototype</span>
      <ToggleGroup type="single" size="sm" variant="outline" spacing={0} value={resolvedTheme ?? "light"} onValueChange={(v) => v && setTheme(v)} aria-label="Appearance">
        <ToggleGroupItem value="light" className="px-2.5 text-[12px]">Light</ToggleGroupItem>
        <ToggleGroupItem value="dark" className="px-2.5 text-[12px]">Dark</ToggleGroupItem>
      </ToggleGroup>
      <ToggleGroup type="single" size="sm" variant="outline" spacing={0} value={mode} onValueChange={(v) => v && setMode(v as MockMode)} aria-label="Data">
        {(["live", "empty", "loading", "offline"] as const).map((m) => (
          <ToggleGroupItem key={m} value={m} className="px-2.5 text-[12px] capitalize">{m === "live" ? "Typical day" : m === "empty" ? "New user" : m}</ToggleGroupItem>
        ))}
      </ToggleGroup>
      <ToggleGroup type="single" size="sm" variant="outline" spacing={0} value={hour} onValueChange={(v) => v && setHour(v)} aria-label="Time of day">
        {[["now", "Now"], ["8", "Morning"], ["13", "Midday"], ["19", "Evening"]].map(([v, l]) => (
          <ToggleGroupItem key={v} value={v} className="px-2.5 text-[12px]">{l}</ToggleGroupItem>
        ))}
      </ToggleGroup>
      <label className="flex items-center gap-1.5"><Switch size="sm" checked={fail} onCheckedChange={(on) => { setFail(on); mock.failWrites = on }} /> Write errors</label>
      <label className="flex items-center gap-1.5"><Switch size="sm" checked={dither} onCheckedChange={setDither} /> Dither</label>
      <label className="flex items-center gap-1.5"><Switch size="sm" checked={reduce} onCheckedChange={setReduce} /> Reduce motion</label>
      <span className="flex gap-1">
        <Button size="xs" variant="secondary" className="rounded-full" onClick={() => mock.heyRemy()}>Say “Hey Remy”</Button>
        <Button size="xs" variant="secondary" className="rounded-full" onClick={() => mock.newConfirm()}>Ask for a yes</Button>
        <Button size="xs" variant="secondary" className="rounded-full" onClick={() => mock.finishRun()}>Finish task</Button>
        <Button size="xs" variant="secondary" className="rounded-full" onClick={() => mock.manyRuns()}>Six at once</Button>
        <Button size="xs" variant="secondary" className="rounded-full" onClick={() => mock.togglePC()}>PC on/off</Button>
        <Button size="xs" variant="secondary" className="rounded-full" onClick={() => mock.worstDevices()}>Worst-case devices</Button>
        <Button size="xs" variant="secondary" className="rounded-full" onClick={() => mock.meetingSoon()}>Meeting soon</Button>
        <Button size="xs" variant="secondary" className="rounded-full" disabled={mode === "empty"} onClick={() => mock.planNotice()}>80% notice</Button>
        <Button size="xs" variant="secondary" className="rounded-full" disabled={mode === "empty"} onClick={() => mock.planUsedUp()}>Plan used up</Button>
      </span>
    </div>
  )
}

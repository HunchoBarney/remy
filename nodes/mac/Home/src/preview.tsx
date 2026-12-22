import { useState } from "react"
import { useTheme } from "next-themes"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import { Switch } from "@/components/ui/switch"
import { Button } from "@/components/ui/button"
import { scanScenes, type MockBrain, type MockMode } from "@/bridge/mock"
import { mailScenes } from "@/bridge/mock-mail"
import { phoneScenes } from "@/bridge/mock-phone"
import { setDither, useDither } from "@/lib/dither"
import { RemyMark } from "@/components/remy-mark"

export function PreviewBar({ mock, mode, setMode, reduce, setReduce, hour, setHour, mail, setMail, scan, setScan, phone, setPhone }: { mock: MockBrain; mode: MockMode; setMode: (mode: MockMode) => void; reduce: boolean; setReduce: (on: boolean) => void; hour: string; setHour: (hour: string) => void; mail: string; setMail: (scene: string) => void; scan: string; setScan: (scene: string) => void; phone: string; setPhone: (scene: string) => void }) {
  const { resolvedTheme, setTheme } = useTheme()
  const [fail, setFail] = useState(false)
  const dither = useDither()
  return (
    <div className="pointer-events-auto flex flex-wrap items-center justify-center gap-x-4 gap-y-2 rounded-2xl border bg-background/80 px-3 py-2 text-[12px] shadow-lg backdrop-blur-xl" role="toolbar" aria-label="Prototype controls">
      <span className="font-medium text-muted-foreground">{mail ? "Synthetic mail preview" : "Prototype"}</span>
      <ToggleGroup type="single" size="sm" variant="outline" spacing={0} value={resolvedTheme ?? "light"} onValueChange={(v) => v && setTheme(v)} aria-label="Appearance">
        <ToggleGroupItem value="light" className="px-2.5 text-[12px]">Light</ToggleGroupItem>
        <ToggleGroupItem value="dark" className="px-2.5 text-[12px]">Dark</ToggleGroupItem>
      </ToggleGroup>
      <ToggleGroup type="single" size="sm" variant="outline" spacing={0} value={mode} onValueChange={(v) => v && setMode(v as MockMode)} aria-label="Data">
        {(["live", "empty", "connections", "loading", "offline", "worst", "lists"] as const).map((m) => (
          <ToggleGroupItem key={m} value={m} className="px-2.5 text-[12px] capitalize">{m === "live" ? "Typical day" : m === "empty" ? "New user" : m === "worst" ? "Worst case" : m === "lists" ? "List errors" : m}</ToggleGroupItem>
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
      <label className="flex items-center gap-1.5">
        Mail scene
        <select className="h-6 rounded-md border bg-background px-1.5" value={mail} onChange={(e) => setMail(e.target.value)}>
          <option value="">Typical day</option>
          {mailScenes.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
        </select>
      </label>
      <label className="flex items-center gap-1.5">
        Connect scan
        <select className="h-6 rounded-md border bg-background px-1.5" value={scan} onChange={(e) => setScan(e.target.value)}>
          <option value="">None</option>
          {scanScenes.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
        </select>
      </label>
      <label className="flex items-center gap-1.5">
        Phone
        <select className="h-6 rounded-md border bg-background px-1.5" value={phone} onChange={(e) => setPhone(e.target.value)}>
          <option value="">None</option>
          {phoneScenes.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
        </select>
      </label>
      <span className="flex gap-1">
        <Button size="xs" variant="secondary" className="rounded-full" onClick={() => mock.heyRemy()}>Say “Hey Remy”</Button>
        <Button size="xs" variant="secondary" className="rounded-full" onClick={() => mock.newConfirm()}>Ask for a yes</Button>
        <Button size="xs" variant="secondary" className="rounded-full" onClick={() => mock.finishRun()}>Finish task</Button>
        <Button size="xs" variant="secondary" className="rounded-full" onClick={() => mock.manyRuns()}>Six at once</Button>
        <Button size="xs" variant="secondary" className="rounded-full" onClick={() => mock.togglePC()}>PC on/off</Button>
        <Button size="xs" variant="secondary" className="rounded-full" onClick={() => mock.worstDevices()}>Worst-case devices</Button>
        <Button size="xs" variant="secondary" className="rounded-full" onClick={() => mock.emailSkipped()}>Email skipped</Button>
        <Button size="xs" variant="secondary" className="rounded-full" onClick={() => mock.meetingSoon()}>Meeting soon</Button>
        <Button size="xs" variant="secondary" className="rounded-full" disabled={mode !== "live"} onClick={() => mock.signOut()}>Gmail signs out</Button>
        <Button size="xs" variant="secondary" className="rounded-full" disabled={mode !== "live"} onClick={() => mock.quietDay()}>Nothing waiting</Button>
        <Button size="xs" variant="secondary" className="rounded-full" disabled={mode === "empty"} onClick={() => mock.planNotice()}>80% notice</Button>
        <Button size="xs" variant="secondary" className="rounded-full" disabled={mode === "empty"} onClick={() => mock.planUsedUp()}>Plan used up</Button>
      </span>
    </div>
  )
}

const alertHeadings: Record<string, string> = { travel: "Trip", bill: "Bill due soon", invite: "Invitation waiting on you" }

/** What macOS shows for an important offer (KAR-500), drawn for the preview only; the real banner is the system's. */
export function NotificationPreview({ scene, title, detail, onOpen, onClose }: { scene: string; title: string; detail?: string; onOpen: () => void; onClose: () => void }) {
  return (
    <div role="alert" aria-label="Notification preview" className="pointer-events-auto fixed top-3 right-3 z-50 flex w-[356px] gap-3 rounded-[18px] border bg-background/85 p-3 text-left shadow-lg backdrop-blur-xl">
      <RemyMark size={32} blink={false} className="mt-0.5 shrink-0" />
      <div className="min-w-0 flex-1">
        <p className="flex items-center justify-between text-[11px] text-muted-foreground"><span>Remy</span><span>now</span></p>
        <p className="truncate text-[13px] font-semibold">{alertHeadings[scene] ?? "Remy"}</p>
        <p className="truncate text-[13px]">{title}</p>
        {detail && <p className="line-clamp-2 text-[12px] text-muted-foreground">{detail}</p>}
        <span className="mt-2 flex gap-1.5">
          <Button size="xs" variant="pill" className="rounded-full px-3" onClick={onOpen}>Open</Button>
          <Button size="xs" variant="ghost" className="rounded-full px-3 text-muted-foreground" onClick={onClose}>Not now</Button>
        </span>
      </div>
    </div>
  )
}

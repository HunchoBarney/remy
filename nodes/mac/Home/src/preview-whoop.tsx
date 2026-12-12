import { useEffect, useMemo, useState } from "react"
import { createRoot } from "react-dom/client"
import { MotionConfig } from "motion/react"
import { ThemeProvider, useTheme } from "next-themes"
import { RemyClient } from "./bridge/client"
import type { Inbound, WhoopLatest, WhoopStatus } from "./bridge/types"
import { HomeDither } from "./components/home-dither"
import { Button } from "./components/ui/button"
import { Switch } from "./components/ui/switch"
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "./components/ui/alert-dialog"
import { RemyProvider } from "./state"
import { SettingsView } from "./views/settings"
import "./index.css"

const readings = ["connected", "partial", "older", "scoring", "missing", "unavailable", "private"] as const
const states = [...readings, "before", "ready", "setup", "verify", "denied", "failed", "expired", "reconnect", "other_mac", "revoking"] as const
type Scene = typeof states[number]

function sample(scene: Scene): WhoopLatest {
  if (scene === "missing" || scene === "unavailable" || scene === "private") return scene
  const ended = +new Date(2026, 11, scene === "older" ? 9 : 10, 7, 10)
  if (scene === "scoring") return { ended, sleep: "unscorable", recovery: "pending" }
  if (scene === "partial") return { ended, sleep: "missing", light: 240, rem: 120, performance: 88, recovery: "unavailable" }
  return { ended, sleep: 444, light: 240, deep: 84, rem: 120, performance: 88, recovery: 72, hrvMs: 64, restingBpm: 52 }
}

function fixture(scene: Scene, consent: (show: boolean) => void) {
  let push: (message: Inbound) => void = () => {}
  let status = (readings.some((state) => state === scene) ? "connected" : scene) as WhoopStatus
  const client = new RemyClient({
    subscribe: (receive) => { push = receive; return () => { push = () => {} } },
    send(message) {
      const { id } = message
      if (message.type === "hello") {
        push({ type: "settings", settings: { epoch: "demo", hotkey: "⌥ Space", apps: [] } })
        push({ type: "connection", state: "online" })
      }
      if (message.type === "apps.catalog") push({ type: "apps.catalog", id, apps: [], total: 0 })
      if (message.type === "apps.list" && message.whoop === "latest") {
        window.setTimeout(() => push({ type: "apps.whoop", id, status, latest: sample(scene) }), 650)
      } else if (message.type === "apps.list") {
        push({ type: "apps", id, apps: [] })
        if (scene !== "before") push({ type: "apps.whoop", status })
      }
      if (message.type === "apps.connect" || message.type === "apps.disconnect") {
        status = message.type === "apps.connect" ? "pending" : "ready"
        push({ type: "apps.whoop", id, status })
        consent(status === "pending")
      }
    },
  })
  return { client, answer(yes: boolean) {
    status = yes ? "connected" : "denied"
    push({ type: "apps.whoop", status })
    consent(false)
  } }
}

function Gallery() {
  const [preview, setPreview] = useState<{ scene: Scene; key: number }>({ scene: "connected", key: 0 })
  const select = (scene: Scene) => setPreview({ scene, key: preview.key + 1 })
  const [reduce, setReduce] = useState(false)
  const [asking, setAsking] = useState(false)
  const { resolvedTheme, setTheme } = useTheme()
  const { client, answer } = useMemo(() => fixture(preview.scene, setAsking), [preview])
  useEffect(() => { client.start(); return () => client.dispose() }, [client])
  return (
    <MotionConfig reducedMotion={reduce ? "always" : "user"}>
      <div className="flex min-h-dvh flex-col items-center gap-5 bg-[var(--desk)] p-2 sm:p-6">
        <div className="flex flex-wrap items-center justify-center gap-3 rounded-xl border bg-background px-4 py-2 text-[12px]" role="toolbar" aria-label="Synthetic preview">
          <span className="font-medium">WHOOP · Sample data</span>
          <select className="rounded-md border bg-background p-1 capitalize" aria-label="Scene" value={preview.scene} onChange={(e) => select(e.target.value as Scene)}>
            {states.map((state) => <option key={state} value={state}>{state === "ready" ? "Add an app" : state.replace("_", " ")}</option>)}
          </select>
          <div className="flex items-center gap-3">
            <label className="flex gap-1.5"><Switch size="sm" checked={resolvedTheme === "dark"} onCheckedChange={(on) => setTheme(on ? "dark" : "light")} />Dark</label>
            <label className="flex gap-1.5"><Switch size="sm" checked={reduce} onCheckedChange={setReduce} />Reduce motion</label>
            <Button size="xs" variant="outline" onClick={() => select("connected")}>Reset</Button>
          </div>
        </div>
        <div className="relative isolate min-h-[520px] w-full max-w-[880px] overflow-hidden rounded-xl bg-background pt-16 shadow-[var(--window-shadow)]">
          <HomeDither />
          <RemyProvider client={client}><SettingsView key={preview.key} section="apps" /></RemyProvider>
        </div>
        <AlertDialog open={asking} onOpenChange={(open) => { if (!open) setAsking(false) }}>
          <AlertDialogContent>
            <AlertDialogHeader><AlertDialogTitle>Simulate WHOOP consent</AlertDialogTitle>
              <AlertDialogDescription>Preview only. Read sleep and Recovery. No account or service is contacted.</AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel onClick={() => answer(false)}>Decline</AlertDialogCancel>
              <AlertDialogAction onClick={() => answer(true)}>Allow</AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </div>
    </MotionConfig>
  )
}

createRoot(document.getElementById("root")!).render(<ThemeProvider attribute="class" defaultTheme="light"><Gallery /></ThemeProvider>)

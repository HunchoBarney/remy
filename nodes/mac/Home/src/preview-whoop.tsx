import { useEffect, useMemo, useState } from "react"
import { createRoot } from "react-dom/client"
import { MotionConfig } from "motion/react"
import { ThemeProvider, useTheme } from "next-themes"
import { RemyClient } from "./bridge/client"
import type { Inbound, WhoopLatest, WhoopStatus } from "./bridge/types"
import { HomeDither } from "./components/home-dither"
import { Switch } from "./components/ui/switch"
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "./components/ui/alert-dialog"
import { RemyProvider } from "./state"
import { SettingsView } from "./views/settings"
import "./index.css"

const states = ["before", "ready", "setup", "verify", "connected", "older", "scoring", "missing", "unavailable", "private", "denied", "failed", "expired", "reconnect", "other_mac", "revoking"] as const
type Scene = typeof states[number]

function fixture(scene: Scene, consent: (show: boolean) => void) {
  let push: (message: Inbound) => void = () => {}
  let status = (["older", "scoring", "missing", "unavailable", "private"].includes(scene) ? "connected" : scene) as WhoopStatus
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
        const ended = new Date()
        ended.setHours(7, 12, 0, 0)
        if (+ended > Date.now() || scene === "older") ended.setDate(ended.getDate() - 1)
        const latest: WhoopLatest = scene === "missing" || scene === "unavailable" || scene === "private" ? scene
          : { ended: +ended, sleep: scene === "scoring" ? "unscorable" : 435, recovery: scene === "scoring" ? "pending" : 82 }
        push({ type: "apps.whoop", id, status, latest })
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
  const [scene, setScene] = useState<Scene>("connected")
  const [reduce, setReduce] = useState(false)
  const [asking, setAsking] = useState(false)
  const { resolvedTheme, setTheme } = useTheme()
  const { client, answer } = useMemo(() => fixture(scene, setAsking), [scene])
  useEffect(() => { client.start(); return () => client.dispose() }, [client])
  return (
    <MotionConfig reducedMotion={reduce ? "always" : "user"}>
      <div className="flex min-h-dvh flex-col items-center gap-5 bg-[var(--desk)] p-2 sm:p-6">
        <div className="flex flex-wrap items-center justify-center gap-3 rounded-xl border bg-background px-4 py-2 text-[12px]" role="toolbar" aria-label="Synthetic preview">
          <span className="font-medium">WHOOP · Synthetic preview</span>
          <select className="rounded-md border bg-background p-1 capitalize" aria-label="Scene" value={scene} onChange={(e) => setScene(e.target.value as Scene)}>
            {states.map((state) => <option key={state} value={state}>{state === "ready" ? "Add an app" : state.replace("_", " ")}</option>)}
          </select>
          <label className="flex gap-1.5"><Switch size="sm" checked={resolvedTheme === "dark"} onCheckedChange={(on) => setTheme(on ? "dark" : "light")} />Dark</label>
          <label className="flex gap-1.5"><Switch size="sm" checked={reduce} onCheckedChange={setReduce} />Reduce motion</label>
        </div>
        <div className="relative isolate min-h-[520px] w-full max-w-[880px] overflow-hidden rounded-xl bg-background pt-16 shadow-[var(--window-shadow)]">
          <HomeDither />
          <RemyProvider client={client}><SettingsView key={scene} section="apps" /></RemyProvider>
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

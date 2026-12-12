import { useEffect, useMemo, useState } from "react"
import { createRoot } from "react-dom/client"
import { MotionConfig } from "motion/react"
import { ThemeProvider, useTheme } from "next-themes"
import { RemyClient } from "./bridge/client"
import type { Inbound } from "./bridge/types"
import { Whoop, type WhoopLatest, type WhoopLink } from "./components/whoop"
import { WhoopSetup } from "./components/whoop-setup"
import { HomeDither } from "./components/home-dither"
import { Button } from "./components/ui/button"
import { Switch } from "./components/ui/switch"
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "./components/ui/alert-dialog"
import { RemyProvider } from "./state"
import { SettingsView } from "./views/settings"
import "./index.css"

const readings = ["connected", "partial", "older", "scoring", "missing", "unavailable", "private"] as const
const states = ["setup", ...readings, "before", "ready", "verify", "denied", "failed", "expired", "reconnect", "other_mac", "revoking"] as const
type Scene = typeof states[number]
type Member = "Mira" | "Kai"

function isReading(scene: Scene): scene is typeof readings[number] {
  return readings.some(state => state === scene)
}

function sample(scene: Scene, member: Member): WhoopLatest {
  if (scene === "missing" || scene === "unavailable" || scene === "private") return scene
  const ended = +new Date(2026, 11, scene === "older" ? 9 : 10, 7, 10)
  if (scene === "scoring") return { ended, sleep: "unscorable", recovery: "pending" }
  if (scene === "partial") return { ended, sleep: "missing", light: 240, rem: 120, performance: 88, recovery: "unavailable" }
  if (member === "Kai") return { ended, sleep: 416, light: 219, deep: 76, rem: 121, performance: 81, recovery: 69, hrvMs: 57, restingBpm: 58 }
  return { ended, sleep: 444, light: 240, deep: 84, rem: 120, performance: 88, recovery: 72, hrvMs: 64, restingBpm: 52 }
}

function fixture(member: Member) {
  let push: (message: Inbound) => void = () => {}
  return new RemyClient({
    subscribe: (receive) => { push = receive; return () => { push = () => {} } },
    send(message) {
      const { id } = message
      if (message.type === "hello") {
        push({ type: "settings", settings: { epoch: member, hotkey: "⌥ Space", apps: [] } })
        push({ type: "connection", state: "online" })
      }
      if (message.type === "apps.catalog") push({ type: "apps.catalog", id, apps: [], total: 0 })
      if (message.type === "apps.list") push({ type: "apps", id, apps: [] })
    },
  })
}

function Gallery() {
  const [member, setMember] = useState<Member>("Mira")
  const [scenes, setScenes] = useState<Record<Member, Scene>>({ Mira: "setup", Kai: "setup" })
  const [dialog, setDialog] = useState<"guide" | "consent" | null>("guide")
  const scene = scenes[member]
  const select = (next: Scene) => {
    setScenes(current => ({ ...current, [member]: next }))
    setDialog(next === "setup" ? "guide" : null)
  }
  const [reduce, setReduce] = useState(false)
  const { resolvedTheme, setTheme } = useTheme()
  const client = useMemo(() => fixture(member), [member])
  useEffect(() => { client.start(); return () => client.dispose() }, [client])
  const host = `${member.toLowerCase()}.example`
  const link: WhoopLink = {
    account: member,
    status: isReading(scene) ? "connected" : scene === "before" ? "setup" : scene,
    connect: () => setDialog(scene === "setup" ? "guide" : "consent"),
    disconnect: () => select("ready"),
    latest: () => new Promise(resolve => window.setTimeout(() => resolve(sample(scene, member)), 650)),
  }
  const canLink = ["setup", "ready", "denied", "failed", "expired", "reconnect"].includes(scene)
  const personal = scene === "before" ? undefined : {
    name: "WHOOP",
    row: !dialog && !["setup", "verify", "ready"].includes(scene) ? <Whoop link={link} /> : null,
    tile: (close: () => void) => <Whoop catalog link={{ ...link, connect: () => { close(); link.connect() } }} />,
  }
  return (
    <MotionConfig reducedMotion={reduce ? "always" : "user"}>
      <div className="flex min-h-dvh flex-col items-center gap-5 bg-[var(--desk)] p-2 sm:p-6">
        <div className="flex flex-wrap items-center justify-center gap-3 rounded-xl border bg-background px-4 py-2 text-[12px]" role="toolbar" aria-label="Synthetic preview">
          <span className="font-medium">WHOOP · Sample only</span>
          <select className="rounded-md border bg-background p-1" aria-label="Sample account" value={member} onChange={e => setMember(e.target.value as Member)}>
            <option>Mira</option><option>Kai</option>
          </select>
          <select className="rounded-md border bg-background p-1 capitalize" aria-label="Scene" value={scene} onChange={e => select(e.target.value as Scene)}>
            {states.map(state => <option key={state} value={state}>{state === "ready" ? "Add an app" : state.replace("_", " ")}</option>)}
          </select>
          <div className="flex items-center gap-3">
            <label className="flex gap-1.5"><Switch size="sm" checked={resolvedTheme === "dark"} onCheckedChange={(on) => setTheme(on ? "dark" : "light")} />Dark</label>
            <label className="flex gap-1.5"><Switch size="sm" checked={reduce} onCheckedChange={setReduce} />Reduce motion</label>
            <Button size="xs" variant="outline" onClick={() => setDialog("guide")}>Guide</Button>
            <Button size="xs" variant="ghost" onClick={() => select("setup")}>Reset</Button>
          </div>
        </div>
        <div className="relative isolate min-h-[520px] w-full max-w-[880px] overflow-hidden rounded-xl bg-background pt-16 shadow-[var(--window-shadow)]">
          <HomeDither />
          <RemyProvider client={client}><SettingsView key={`${member}-${scene}`} section="apps" personal={personal} /></RemyProvider>
        </div>
        {dialog === "guide" && <WhoopSetup host={host} close={() => setDialog(null)} next={canLink ? () => setDialog("consent") : undefined} />}
        <AlertDialog open={dialog === "consent"} onOpenChange={open => { if (!open) setDialog(null) }}>
          <AlertDialogContent className="max-h-[92dvh] overflow-y-auto rounded-2xl data-[size=default]:max-w-[min(400px,92vw)] data-[size=default]:sm:max-w-[400px]">
            <AlertDialogHeader className="gap-2 px-2 pt-2">
              <AlertDialogTitle className="text-[18px] font-semibold">Allow {member}’s sample app?</AlertDialogTitle>
              <AlertDialogDescription className="text-[13px] leading-[19px] text-foreground">Simulated WHOOP consent for {host}. No live account is contacted.</AlertDialogDescription>
            </AlertDialogHeader>
            <ul className="mx-2 divide-y text-[13px] leading-[19px] [&_li]:py-2">
              <li>Read sleep stages and performance</li>
              <li>Read Recovery, HRV and resting heart rate</li>
              <li>Renew access when you request a reading</li>
            </ul>
            <AlertDialogFooter>
              <AlertDialogCancel className="pointer-coarse:min-h-[44px]" onClick={() => select("denied")}>Decline</AlertDialogCancel>
              <AlertDialogAction className="pointer-coarse:min-h-[44px]" onClick={() => select("connected")}>Allow sample</AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </div>
    </MotionConfig>
  )
}

createRoot(document.getElementById("root")!).render(<ThemeProvider attribute="class" defaultTheme="light"><Gallery /></ThemeProvider>)

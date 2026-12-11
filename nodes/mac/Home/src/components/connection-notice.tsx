import { useEffect, useState } from "react"
import { AnimatePresence, motion } from "motion/react"
import { WifiOff } from "lucide-react"
import { Button } from "@/components/ui/button"
import { AppLogo } from "@/components/app-logo"
import { InlineError } from "@/components/inline-error"
import type { ConnectedApp } from "@/bridge/types"
import { clock, dayLabel } from "@/lib/format"
import { clock as currentTime } from "@/lib/clock"
import { useClient, useRemyState } from "@/state"

const reveal = { initial: { height: 0, opacity: 0 }, animate: { height: "auto", opacity: 1 }, exit: { height: 0, opacity: 0 }, transition: { duration: 0.22, ease: [0.23, 1, 0.32, 1] }, className: "overflow-hidden" } as const

/** One connection that stopped: an app that stopped working, or one of its accounts while another still works. */
export interface Stopped { app: ConnectedApp; account?: string; stopped_at?: number }

/** Every connection that needs a reconnect, from the apps list. */
export function stoppedConnections(apps: ConnectedApp[]): Stopped[] {
  return apps.flatMap((app): Stopped[] => app.status !== "connected"
    ? [{ app, account: app.lost?.[0]?.account, stopped_at: app.stopped_at ?? app.lost?.[0]?.stopped_at }]
    : (app.lost ?? []).map((lost) => ({ app, account: lost.account, stopped_at: lost.stopped_at })))
}

const label = (s: Stopped) => (s.account ? `${s.app.name} (${s.account})` : s.app.name)

/** "Gmail stopped at 9:08": when the provider ended it, or what happened when that isn't known. */
export function stopped(s: Stopped, now = currentTime()): string {
  if (s.stopped_at === undefined) return s.app.status === "error" ? `${label(s)}'s connection failed` : `${label(s)} signed Remy out`
  const day = dayLabel(s.stopped_at, now)
  const when = day === "Today" ? `at ${clock(s.stopped_at)}` : day === "Yesterday" ? `yesterday at ${clock(s.stopped_at)}` : `on ${day}`
  return `${label(s)} stopped ${when}`
}

/** The card's headline for every connection that stopped. */
export function brokenTitle(broken: Stopped[], now = currentTime()): string {
  if (broken.length === 1) return stopped(broken[0], now)
  const all = broken.map(label)
  return `${all.slice(0, -1).join(", ")} and ${all.at(-1)} stopped working`
}

const names = (apps: ConnectedApp[]) => apps.length > 3 ? `your ${apps.length} apps` : apps.length === 1 ? apps[0].name : `${apps.slice(0, -1).map((a) => a.name).join(", ")} and ${apps.at(-1)!.name}`

/** Why Needs you is empty, so an empty Home never looks broken. */
export function emptyReason({ apps, connection, paused }: { apps: ConnectedApp[]; connection: string; paused: boolean }): string {
  if (connection === "offline") return "Nothing new shows while Remy can't reach its servers."
  if (paused) return "Remy is paused, so it isn't checking your apps."
  const healthy = apps.filter((a) => a.status === "connected")
  const broken = apps.filter((a) => a.status !== "connected")
  if (!healthy.length && broken.length) return `Remy can't check ${names(broken)} until you reconnect.`
  if (!healthy.length) return "Nothing is waiting on you"
  const checked = `Nothing needs you in ${names(healthy)} right now.`
  return broken.length ? `${checked} ${names(broken)} ${broken.length === 1 ? "isn't" : "aren't"} checked until you reconnect.` : checked
}

/** "Retrying in 10 s", from when the Mac next tries Remy's servers. */
export function retrying(at: number | null, now = Date.now()): string {
  if (at === null) return "Retrying on its own"
  const seconds = Math.ceil((at - now) / 1000)
  return seconds > 0 ? `Retrying in ${seconds} s` : "Retrying now…"
}

/** The one place Home asks for a reconnect: every app that stopped working, each with its Reconnect. */
export function BrokenApps() {
  const client = useClient()
  const { apps, errors, connection } = useRemyState()
  const broken = connection === "offline" ? [] : stoppedConnections(apps)
  const connect = (slug: string) => client.send({ type: "apps.connect", slug }, `connect-${slug}`)
  return (
    <AnimatePresence initial={false}>
      {broken.length > 0 && (
        <motion.div {...reveal}>
          <section aria-label="Apps that stopped working" role="status" className="mx-5 mb-2 rounded-xl bg-muted px-3.5 py-2.5 text-[12.5px]">
            <div className="flex items-center gap-3">
              {broken.length === 1 ? <AppLogo src={broken[0].app.logo} name={broken[0].app.name} className="size-4 shrink-0" /> : <span className="flex shrink-0 -space-x-1">{broken.slice(0, 3).map((b, i) => <AppLogo key={i} src={b.app.logo} name={b.app.name} className="size-4 ring-2 ring-muted" />)}</span>}
              <p className="min-w-0 flex-1">
                <span className="font-medium">{brokenTitle(broken)}.</span>{" "}
                <span className="text-muted-foreground">Remy can't read or act in {broken.length === 1 ? label(broken[0]) : "them"} until you reconnect.</span>
              </p>
              {broken.length === 1 && <Button size="xs" variant="outline" className="shrink-0 rounded-full" onClick={() => connect(broken[0].app.slug)}>Reconnect</Button>}
            </div>
            {broken.length > 1 && (
              <div className="mt-2 flex flex-wrap gap-1.5 pl-7">
                {[...new Map(broken.map((b) => [b.app.slug, b.app])).values()].map((a) => (
                  <Button key={a.slug} size="xs" variant="outline" className="gap-1.5 rounded-full pl-1.5" onClick={() => connect(a.slug)}>
                    <AppLogo src={a.logo} name={a.name} className="size-3.5" /> Reconnect {a.name}
                  </Button>
                ))}
              </div>
            )}
            {[...new Set(broken.map((b) => b.app.slug))].map((slug) => <InlineError key={slug} message={errors[`connect-${slug}`]} onDismiss={() => client.clearError(`connect-${slug}`)} />)}
          </section>
        </motion.div>
      )}
    </AnimatePresence>
  )
}

/** Shown while the Mac can't reach Remy's servers: what's wrong and when it tries again. */
export function OfflineNotice() {
  const client = useClient()
  const { connection, retryAt, loaded } = useRemyState()
  const [now, setNow] = useState(() => Date.now())
  const offline = connection === "offline" && loaded.node
  useEffect(() => {
    if (!offline || retryAt === null) return
    setNow(Date.now())
    const tick = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(tick)
  }, [offline, retryAt])
  return (
    <AnimatePresence initial={false}>
      {offline && (
        <motion.div {...reveal}>
          <div className="mx-5 mb-2 flex items-center gap-3 rounded-xl bg-muted px-3.5 py-2.5 text-[12.5px]">
            <WifiOff className="size-4 shrink-0 text-muted-foreground" />
            <p className="min-w-0 flex-1"><span role="status" className="font-medium">Can't reach Remy's servers</span> <span className="tabular text-muted-foreground">· {retrying(retryAt, now)}</span></p>
            <Button size="xs" variant="outline" className="rounded-full" onClick={() => client.start()}>Try again</Button>
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  )
}

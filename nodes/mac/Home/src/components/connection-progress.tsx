import { useEffect, useState } from "react"
import { Button } from "@/components/ui/button"
import { useClient, useRemyState } from "@/state"

/** After this long, Connect says it's still working, so a slow sign-in page doesn't look stuck. */
const SLOW_MS = 8_000

function Opening({ at }: { at?: number }) {
  const [slow, setSlow] = useState(at !== undefined && Date.now() - at >= SLOW_MS)
  useEffect(() => {
    if (at === undefined || slow) return
    const timer = setTimeout(() => setSlow(true), Math.max(0, at + SLOW_MS - Date.now()))
    return () => clearTimeout(timer)
  }, [at, slow])
  return slow ? "Still opening sign-in. Your browser opens when it's ready." : "Opening sign-in…"
}

export function ConnectionProgress() {
  const client = useClient()
  const { connectingApps, apps, errors, connection } = useRemyState()
  if (!Object.keys(connectingApps).length) return null
  return (
    <div role="status" className="mx-5 mb-2 max-h-28 shrink-0 space-y-1 overflow-y-auto rounded-xl bg-muted px-3.5 py-2 text-[12.5px]">
      {Object.entries(connectingApps).map(([slug, { name, phase, id, at }]) => (
        <div key={slug} className="flex items-center gap-2">
          <p className="min-w-0 flex-1 [overflow-wrap:anywhere]"><span className="font-medium">{apps.find(a => a.slug === slug)?.name ?? name ?? (slug === "gmail" ? "Gmail" : slug === "googlecalendar" ? "Google Calendar" : slug)}</span>
            <span className="text-muted-foreground"> · {phase === "opening" ? <Opening key={id} at={at} /> : phase === "browser" ? "Continue in your browser." : phase === "unverified" ? "Sign-in not confirmed." : errors[slug === "googlecalendar" ? "load-calendar" : "load-feed"] ? "Connected. Couldn't finish checking." : "Connected. Checking for updates…"}</span>
          </p>
          {(phase === "browser" || phase === "unverified") && <Button size="xs" variant="outline" className="rounded-full" disabled={connection !== "online"} onClick={() => client.checkConnections()}>Check again</Button>}
          <Button size="xs" variant="ghost" className="rounded-full" onClick={() => client.cancelCheck(slug)}>Dismiss</Button>
        </div>
      ))}
    </div>
  )
}

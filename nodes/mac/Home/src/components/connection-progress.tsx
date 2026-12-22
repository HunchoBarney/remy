import { Button } from "@/components/ui/button"
import { useClient, useRemyState } from "@/state"

export function ConnectionProgress() {
  const client = useClient()
  const { connectingApps, apps, errors, connection } = useRemyState()
  if (!Object.keys(connectingApps).length) return null
  return (
    <div role="status" className="mx-5 mb-2 max-h-28 shrink-0 space-y-1 overflow-y-auto rounded-xl bg-muted px-3.5 py-2 text-[12.5px]">
      {Object.entries(connectingApps).map(([slug, { name, phase }]) => (
        <div key={slug} className="flex items-center gap-2">
          <p className="min-w-0 flex-1 [overflow-wrap:anywhere]"><span className="font-medium">{apps.find(a => a.slug === slug)?.name ?? name ?? (slug === "gmail" ? "Gmail" : slug === "googlecalendar" ? "Google Calendar" : slug)}</span>
            <span className="text-muted-foreground"> · {phase === "opening" ? "Opening sign-in…" : phase === "browser" ? "Continue in your browser." : phase === "unverified" ? "Sign-in not confirmed." : errors[slug === "googlecalendar" ? "load-calendar" : "load-feed"] ? "Connected. Couldn't finish checking." : "Connected. Checking for updates…"}</span>
          </p>
          {(phase === "browser" || phase === "unverified") && <Button size="xs" variant="outline" className="rounded-full" disabled={connection !== "online"} onClick={() => client.checkConnections()}>Check again</Button>}
          <Button size="xs" variant="ghost" className="rounded-full" onClick={() => client.cancelCheck(slug)}>Dismiss</Button>
        </div>
      ))}
    </div>
  )
}

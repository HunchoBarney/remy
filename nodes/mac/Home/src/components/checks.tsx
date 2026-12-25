import { RotateCw } from "lucide-react"
import { issues } from "@/bridge/connections"
import { Button } from "@/components/ui/button"
import { TextShimmer } from "@/components/ui/text-shimmer"
import { ago } from "@/lib/format"
import { cn } from "@/lib/utils"
import { useClient, useRemyState } from "@/state"

/** What Remy couldn't read, or hasn't read yet, each with its way to try again. */
export function useChecks() {
  const client = useClient()
  const state = useRemyState()
  const { apps, errors, partial, connection, stale } = state
  if (connection !== "online") return []
  const missed = [...issues(state).values()]
  const nameOf = (slug: string) => apps.find((a) => a.slug === slug)?.name ?? slug
  const parts = [
    { key: "calendar", name: "Calendar", retry: () => client.refreshCalendar(true) },
    { key: "tasks", name: "Tasks", retry: () => client.refreshTasks() },
    { key: "apps", name: "Connected apps", retry: () => client.loadApps() },
    { key: "feed", name: partial.length ? partial.map(nameOf).join(", ") : "Inbox", retry: () => client.refreshFeed(false, true) },
  ] as const
  return parts.flatMap(({ key, name, retry }) => {
    const found = missed.filter((read) => read.channel === key)
    const failed = errors[`load-${key}`] || (key === "feed" && partial.length)
    if (!failed && !found.length) return []
    const at = stale[key]
    if (at !== undefined && (errors[`load-${key}`] || !found.length) && !(key === "feed" && partial.length)) return []
    const status = found.some((read) => read.status === "failed") ? "Couldn’t check" : found.some((read) => read.status === "partial") ? "Check incomplete" : "Not checked"
    const last = found.length && found.every((read) => read.last) ? Math.min(...found.map((read) => read.last!)) : undefined
    const names = found.map((read) => read.label).join(", ")
    return [{ key, retry, at, last,
      apps: failed && !(key === "feed" && !partial.length && found.length) ? key === "feed" ? partial.length ? partial.map(nameOf) : [name] : [name] : found.map((read) => read.label.split(" · ")[0]),
      says: failed ? `Couldn’t check ${key === "feed" && !partial.length && found.length ? names : name}` : `${names} · ${status}` }]
  })
}

/** The apps being read for the first time. */
export function Reading() {
  const { apps, reading, scan, connection } = useRemyState()
  const opening = reading.filter((slug) => scan?.state !== "running" || scan.source !== slug)
  if (connection !== "online" || !opening.length) return null
  return <p role="status" className="px-3 text-small text-muted-foreground"><TextShimmer as="span" duration={1.6}>{`Reading ${opening.map((slug) => apps.find((a) => a.slug === slug)?.name ?? slug).join(", ")}`}</TextShimmer></p>
}

export function Checks({ className }: { className?: string }) {
  return useChecks().map(({ key, says, at, last, retry }) => (
    <div key={key} role="status" className={cn("flex items-center justify-between gap-2 px-3 text-small", className)}>
      <span className="min-w-0 wrap-anywhere">{says}{at !== undefined ? <span className="text-muted-foreground"> · Last updated {ago(at)}</span> : last !== undefined && <span className="text-muted-foreground"> · Last checked {ago(last)}</span>}</span>
      <Button size="xs" variant="ghost" aria-label={`Retry ${key}`} onClick={retry}><RotateCw /> Retry</Button>
    </div>
  ))
}

import { useEffect, useRef, useState, type ReactNode } from "react"
import { Check, Search } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Skeleton } from "@/components/ui/skeleton"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import { ScrollArea } from "@/components/ui/scroll-area"
import type { CatalogApp } from "@/bridge/types"
import { useClient, useRemyState } from "@/state"
import { AppLogo } from "./app-logo"
import { InlineError } from "./inline-error"

export interface PersonalApp {
  name: string
  tile: (close: () => void) => ReactNode
  row?: ReactNode
}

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

function Tile({ app, onConnect, disabled }: { app: CatalogApp; onConnect: () => void; disabled: boolean }) {
  const connected = app.status === "connected"
  const expired = app.status !== undefined && !connected
  return (
    <div className="flex items-start gap-3 rounded-xl border bg-card p-3">
      <AppLogo src={app.logo} name={app.name} className="size-8 rounded-lg" />
      <div className="min-w-0 flex-1">
        <p className="truncate text-[13px] font-medium">{app.name}</p>
        <p className="line-clamp-2 text-[11.5px] leading-[15px] text-muted-foreground">{app.description}</p>
      </div>
      {connected ? (
        <span className="flex shrink-0 items-center gap-1 pt-0.5 text-[11.5px] text-muted-foreground"><Check className="size-3.5 text-lime-600 dark:text-lime-400" /> Connected</span>
      ) : (
        <Button size="xs" variant="outline" disabled={disabled} className="shrink-0 rounded-full px-2.5 active:scale-[0.97]" onClick={onConnect}>{expired ? "Reconnect" : app.auth === "none" ? "Add" : "Connect"}</Button>
      )}
    </div>
  )
}

export function AppBrowser({ open, onOpenChange, personal }: { open: boolean; onOpenChange: (open: boolean) => void; personal?: PersonalApp }) {
  const client = useClient()
  const { catalog, connection, errors, apps: inventory, connectingApps, loaded } = useRemyState()
  const [query, setQuery] = useState("")
  const [category, setCategory] = useState("")
  const more = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open || connection !== "online") return
    const timer = setTimeout(() => client.browse(query, category), query ? 160 : 0)
    return () => clearTimeout(timer)
  }, [open, query, category, connection, client])

  useEffect(() => {
    const el = more.current
    if (!el || connection !== "online") return
    const io = new IntersectionObserver(([e]) => e.isIntersecting && client.browse(query, category, true), { rootMargin: "200px" })
    io.observe(el)
    return () => io.disconnect()
  }, [catalog?.next, query, category, connection, client])

  const current = catalog?.query === query && catalog?.category === category ? catalog : null
  const apps = current?.apps ?? []
  const extra = !category && personal?.name.toLowerCase().includes(query.trim().toLowerCase()) ? personal : undefined
  const count = apps.length + Number(!!extra)
  const offline = connection === "offline"
  const failed = current ? errors.catalog : undefined
  const loading = !offline && !failed && (!current || current.loading)
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent aria-describedby={undefined} className="flex h-[min(640px,85vh)] flex-col gap-0 p-0 sm:max-w-[760px]">
        <DialogHeader className="border-b px-5 pt-5 pb-3">
          <DialogTitle>Connect an app</DialogTitle>
          <div className="mt-3 flex items-center gap-3">
            <label className="flex h-9 flex-1 items-center gap-2 rounded-lg border bg-background px-3 focus-within:border-ring/50 focus-within:ring-[3px] focus-within:ring-ring/20">
              <Search className="size-4 text-muted-foreground" />
              <input autoFocus value={query} onChange={(e) => setQuery(e.target.value)} placeholder={`Search ${catalog?.total && !query && !category ? catalog.total.toLocaleString() + " " : ""}apps`} className="min-w-0 flex-1 bg-transparent text-[13px] outline-none placeholder:text-faint" aria-label="Search apps" />
            </label>
          </div>
          <ToggleGroup type="single" size="sm" variant="outline" spacing={4} value={category || "all"} onValueChange={(v) => setCategory(v === "all" || !v ? "" : v)} className="mt-3 flex-wrap justify-start" aria-label="Categories">
            <ToggleGroupItem value="all" className="h-7 rounded-full px-3 text-[12px]">All</ToggleGroupItem>
            {(catalog?.categories ?? []).slice(0, 9).map((c) => (
              <ToggleGroupItem key={c.id} value={c.id} className="h-7 rounded-full px-3 text-[12px]">{c.name} <span className="text-faint tabular">{c.count}</span></ToggleGroupItem>
            ))}
          </ToggleGroup>
        </DialogHeader>
        <ConnectionProgress />
        <InlineError message={errors["load-apps"]} onRetry={() => client.loadApps()} />
        <ScrollArea className="min-h-0 flex-1">
          <div className="grid grid-cols-1 gap-2 p-4 sm:grid-cols-2">
            {extra?.tile(() => onOpenChange(false))}
            {apps.map(a => {
              const status = loaded.apps ? inventory.find(item => item.slug === a.slug)?.status : a.status
              const phase = connectingApps[a.slug]?.phase
              return <div key={a.slug}>
                <Tile app={{ ...a, status: phase && phase !== "reading" ? undefined : status }} disabled={connection !== "online" || phase === "opening" || phase === "browser"} onConnect={() => client.send({ type: "apps.connect", slug: a.slug }, `connect-${a.slug}`)} />
                <InlineError message={errors[`connect-${a.slug}`]} onDismiss={() => client.clearError(`connect-${a.slug}`)} />
              </div>
            })}
            {loading && [0, 1, 2, 3, 4, 5].map((i) => <Skeleton key={i} className="h-[66px] rounded-xl" />)}
          </div>
          {offline ? (
            <p className="px-5 pb-8 text-center text-[13px] text-muted-foreground">Offline</p>
          ) : failed ? (
            <div className="px-5 pb-4"><InlineError message={failed} onRetry={() => client.browse(query, category)} /></div>
          ) : !loading && count === 0 && (
            <p className="px-5 pb-8 text-center text-[13px] text-muted-foreground">{query.trim() || category ? "No matching apps" : "No apps available"}</p>
          )}
          <div ref={more} className="h-px" />
        </ScrollArea>
        <p className="border-t px-5 py-2.5 text-[11.5px] text-muted-foreground tabular">{current && count ? `Showing ${count} of ${(current.total + Number(!!extra)).toLocaleString()}` : " "}</p>
      </DialogContent>
    </Dialog>
  )
}

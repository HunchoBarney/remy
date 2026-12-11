import { lazy, Suspense, useEffect, useLayoutEffect, useState, type ReactNode } from "react"
import { AnimatePresence, motion, useReducedMotionConfig } from "motion/react"
import NumberFlow from "@number-flow/react"
import { useTheme } from "next-themes"
import { toast } from "sonner"
import { CalendarDays, Inbox, ListChecks, History, House, MessageCircle, MonitorSmartphone, NotebookText, PanelLeft, RotateCw, Search, Settings2, WifiOff, type LucideIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Kbd } from "@/components/ui/kbd"
import { Command, CommandDialog, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList, CommandShortcut } from "@/components/ui/command"
import { RemyMark } from "@/components/remy-mark"
import { StatusLine, StatusMark } from "@/components/status-line"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { Home } from "@/views/home"
import { Tasks } from "@/views/tasks"
import { Inbox as InboxView } from "@/views/inbox"
import { Chat } from "@/views/chat"
import { Activity } from "@/views/activity"
import { type SettingsSection, SettingsView } from "@/views/settings"
import { FeedbackDialog } from "@/components/feedback"
import { DetailHost } from "@/components/details"
import { PlanEvents } from "@/components/plan-sheet"
import { HomeDither } from "@/components/home-dither"
import { useDither } from "@/lib/dither"
import { useClient, useRemyState } from "@/state"
import { cn } from "@/lib/utils"
import { acknowledgeNativeView } from "@/bridge/native"

/** Views first paint never needs load on their own, then once the page is idle, so opening one never waits. */
const later = {
  calendar: () => import("@/views/calendar").then((m) => ({ default: m.CalendarView })),
  devices: () => import("@/views/devices").then((m) => ({ default: m.DevicesView })),
  memory: () => import("@/views/memory").then((m) => ({ default: m.Memory })),
}
const CalendarView = lazy(later.calendar)
const DevicesView = lazy(later.devices)
const Memory = lazy(later.memory)

export type View = "home" | "calendar" | "tasks" | "inbox" | "chat" | "devices" | "memory" | "activity" | "settings"

const nav: { view: View; label: string; icon: LucideIcon }[] = [
  { view: "home", label: "Home", icon: House },
  { view: "calendar", label: "Calendar", icon: CalendarDays },
  { view: "tasks", label: "Tasks", icon: ListChecks },
  { view: "inbox", label: "Inbox", icon: Inbox },
  { view: "chat", label: "Chat", icon: MessageCircle },
  { view: "devices", label: "Devices", icon: MonitorSmartphone },
  { view: "memory", label: "Memory", icon: NotebookText },
  { view: "activity", label: "Activity", icon: History },
  { view: "settings", label: "Settings", icon: Settings2 },
]

function Status({ onApps, compact }: { onApps: () => void; compact: boolean }) {
  const { connection } = useRemyState()
  const client = useClient()
  if (connection === "offline") {
    if (compact) return <Tip label="Offline, retrying"><Button size="icon-sm" variant="ghost" aria-label="Offline. Retry now" className="text-muted-foreground" onClick={() => client.start()}><WifiOff /></Button></Tip>
    return (
      <div className="flex items-center gap-2.5 rounded-xl px-2.5 py-2">
        <span className="grid size-5 place-items-center text-muted-foreground"><WifiOff className="size-3.5" /></span>
        <div className="min-w-0 flex-1">
          <p className="text-[12px] font-medium">Offline</p>
          <p className="text-[11px] text-muted-foreground">Retrying…</p>
        </div>
        <Button size="icon-xs" variant="ghost" aria-label="Retry now" onClick={() => client.start()}><RotateCw /></Button>
      </div>
    )
  }
  return compact ? <StatusMark /> : <StatusLine onApps={onApps} />
}

function Tip({ label, children }: { label: string; children: ReactNode }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      <TooltipContent side="right" sideOffset={6}>{label}</TooltipContent>
    </Tooltip>
  )
}

const RAIL = 56
const WIDE = 212
const NARROW = "(max-width: 900px)"
const STORED = "remy.sidebar"

/** Collapsed or not: his choice, remembered between launches, except that a narrow window starts collapsed. */
function useSidebar() {
  const [narrow, setNarrow] = useState(() => window.matchMedia(NARROW).matches)
  const [pref, setPref] = useState(() => { try { return localStorage.getItem(STORED) === "collapsed" } catch { return false } })
  const [peek, setPeek] = useState(false)
  useEffect(() => {
    const query = window.matchMedia(NARROW)
    const update = () => { setNarrow(query.matches); setPeek(false) }
    query.addEventListener("change", update)
    return () => query.removeEventListener("change", update)
  }, [])
  const collapsed = narrow ? !peek : pref
  const toggle = () => {
    if (narrow) return setPeek(!peek)
    try { localStorage.setItem(STORED, pref ? "expanded" : "collapsed") } catch { /* private mode */ }
    setPref(!pref)
  }
  return { collapsed, toggle }
}

/** Labels leave before the sidebar narrows and come back once it has opened, so no text is squeezed. */
function useMotions(reduce: boolean) {
  return {
    width: reduce ? { duration: 0 } : { type: "spring" as const, duration: 0.38, bounce: 0 },
    hide: reduce ? { duration: 0 } : { duration: 0.1, ease: "easeOut" as const },
    show: reduce ? { duration: 0 } : { duration: 0.18, delay: 0.14, ease: "easeOut" as const },
  }
}

function Sidebar({ view, go, openApps, native, collapsed }: { view: View; go: (view: View) => void; openApps: () => void; native: boolean; collapsed: boolean }) {
  const client = useClient()
  const { tasks, feed, confirms } = useRemyState()
  const m = useMotions(Boolean(useReducedMotionConfig()))
  const end = new Date(); end.setHours(23, 59, 59, 999)
  const badge: Partial<Record<View, number>> = { tasks: tasks?.tasks.filter((t) => !t.done && t.due !== undefined && t.due <= end.getTime()).length, inbox: feed.length + confirms.length }
  const label = { initial: false as const, animate: { opacity: collapsed ? 0 : 1 }, transition: collapsed ? m.hide : m.show }
  return (
    <motion.aside
      initial={false}
      animate={{ width: collapsed ? RAIL : WIDE }}
      transition={{ ...m.width, delay: collapsed && m.hide.duration ? 0.06 : 0 }}
      data-collapsed={collapsed || undefined}
      className="relative flex shrink-0 flex-col overflow-hidden"
    >
      <div className="h-[52px] shrink-0" onMouseDown={(e) => native && e.target === e.currentTarget && client.send({ type: "window.drag" })} />
      <div className="flex items-center gap-2 pt-1 pb-4 pl-[15px]">
        <RemyMark size={26} className="shrink-0" />
        <motion.span {...label} className="font-heading text-[15px] font-semibold whitespace-nowrap tracking-[-0.01em]">Remy</motion.span>
      </div>
      <nav className="flex flex-col gap-0.5 px-2" aria-label="Sections">
        {nav.map(({ view: v, label: name, icon: Icon }, i) => {
          const count = badge[v]
          const item = (
            <button
              key={v}
              onClick={() => go(v)}
              aria-current={view === v ? "page" : undefined}
              aria-label={collapsed && count ? `${name}, ${count}` : name}
              title={collapsed ? undefined : `${name} (⌘${i + 1})`}
              className={cn(
                "relative flex h-8 items-center gap-2.5 overflow-hidden rounded-lg px-3 text-[13px] text-sidebar-foreground/80 transition-colors duration-150 outline-none hover:bg-sidebar-accent/60 focus-visible:ring-2 focus-visible:ring-ring/60",
                view === v && "text-sidebar-foreground"
              )}
            >
              {view === v && <span className="nav-pill absolute inset-0 rounded-lg bg-sidebar-accent" />}
              <Icon className="relative size-4 shrink-0" strokeWidth={1.75} />
              <motion.span {...label} className="relative flex-1 text-left whitespace-nowrap">{name}</motion.span>
              {count ? <motion.span {...label} className="relative text-[11px] text-muted-foreground tabular"><NumberFlow value={count} /></motion.span> : null}
              {count ? <motion.span initial={false} animate={{ opacity: collapsed ? 1 : 0, scale: collapsed ? 1 : 0.5 }} transition={collapsed ? m.show : m.hide} className="absolute top-[7px] left-[25px] size-[7px] rounded-full bg-coral shadow-[0_0_0_1.5px_var(--sidebar)]" aria-hidden /> : null}
            </button>
          )
          return collapsed ? <Tip key={v} label={`${name}${count ? ` · ${count}` : ""}  ⌘${i + 1}`}>{item}</Tip> : item
        })}
      </nav>
      <div className="mt-auto p-2">
        <AnimatePresence mode="wait" initial={false}>
          <motion.div key={collapsed ? "rail" : "full"} initial={{ opacity: 0 }} animate={{ opacity: 1, transition: m.show }} exit={{ opacity: 0, transition: m.hide }} className={cn(collapsed ? "flex flex-col items-center" : "w-[196px]")}>
            <Status onApps={openApps} compact={collapsed} />
          </motion.div>
        </AnimatePresence>
      </div>
    </motion.aside>
  )
}

const titles: Record<View, string> = { home: "Home", calendar: "Calendar", tasks: "Tasks", inbox: "Inbox", chat: "Chat", devices: "Devices", memory: "Memory", activity: "Activity", settings: "Settings" }

export function Shell({ native }: { native: boolean }) {
  const client = useClient()
  const { learning, connection, loaded, link, quick, settings, paused } = useRemyState()
  const { resolvedTheme, setTheme } = useTheme()
  const [view, setView] = useState<View>("home")
  const [nativeViewRevision, setNativeViewRevision] = useState<number>()
  const [settingsOpen, setSettingsOpen] = useState<{ section?: SettingsSection; n: number }>({ n: 0 })
  const openSettings = (section?: SettingsSection) => {
    if (section) setSettingsOpen(({ n }) => ({ section, n: n + 1 }))
    setView("settings")
  }
  useEffect(() => { if (view !== "settings") setSettingsOpen(({ n }) => ({ n })) }, [view])
  const [root, setRoot] = useState<HTMLElement | null>(null)
  const [palette, setPalette] = useState(false)
  const [feedback, setFeedback] = useState(false)
  const [query, setQuery] = useState("")
  const sidebar = useSidebar()
  const m = useMotions(Boolean(useReducedMotionConfig()))
  const dither = useDither()

  useEffect(() => {
    const load = () => Object.values(later).forEach((view) => void view())
    if (window.requestIdleCallback) {
      const idle = window.requestIdleCallback(load, { timeout: 3000 })
      return () => window.cancelIdleCallback(idle)
    }
    const timer = setTimeout(load, 2000)
    return () => clearTimeout(timer)
  }, [])

  useLayoutEffect(() => {
    if (!native) return
    const navigate = (event: Event) => {
      const { detail } = event as CustomEvent<{ type: "navigate"; view: View; section?: string; revision?: number }>
      if (detail?.type !== "navigate") return
      if (detail.view === "settings") openSettings(detail.section as SettingsSection | undefined)
      else if (detail.view === "home" || detail.view === "chat" || detail.view === "activity") setView(detail.view)
      else return
      setNativeViewRevision(detail.revision)
    }
    window.addEventListener("remy:navigate", navigate)
    return () => window.removeEventListener("remy:navigate", navigate)
  }, [native])

  useLayoutEffect(() => {
    if (native) acknowledgeNativeView(view, nativeViewRevision)
  }, [native, view, nativeViewRevision])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!e.metaKey || e.altKey || e.shiftKey || e.defaultPrevented || e.isComposing) return
      const inDialog = Boolean((e.target as Element | null)?.closest?.("[role=dialog],[role=alertdialog]"))
      if (e.key === "k" && !e.ctrlKey && (palette || !inDialog)) { e.preventDefault(); setPalette((o) => !o); return }
      if (inDialog) return
      if (e.ctrlKey && e.code === "KeyS") { e.preventDefault(); sidebar.toggle(); return }
      const n = Number(e.key)
      if (!e.ctrlKey && n >= 1 && n <= nav.length) { e.preventDefault(); setView(nav[n - 1].view) }
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [sidebar, palette])

  useEffect(() => {
    const onFocus = () => client.refreshFeed()
    window.addEventListener("focus", onFocus)
    return () => window.removeEventListener("focus", onFocus)
  }, [client])

  useEffect(() => {
    if (!link) return
    const name = link.name ?? "That app"
    if (link.error === "no_managed_auth" || link.error === "no_auth") toast(`${name} isn't available yet`)
    else if (link.error === "unknown") toast("Remy couldn't find that app")
    else if (link.error === "ambiguous") toast(`More than one app matches ${link.name ?? "that"}`)
    else if (link.error === "unavailable") toast("Connecting apps isn't available right now")
    else if (link.url) toast("Finish signing in, in your browser")
  }, [link])

  const run = (fn: () => void) => { setPalette(false); setQuery(""); fn() }

  return (
    <div ref={setRoot} className="relative isolate flex h-full min-h-0 bg-background text-foreground">
      {dither && <HomeDither />}
      <Sidebar view={view} go={setView} openApps={() => openSettings("apps")} native={native} collapsed={sidebar.collapsed} />
      {!native && (
        <span className="pointer-events-none absolute top-5 left-4 z-20 flex gap-2" aria-hidden>
          <span className="size-3 rounded-full bg-[#FF5F57] shadow-[inset_0_0_0_0.5px_rgb(0_0_0/0.12)]" />
          <span className="size-3 rounded-full bg-[#FEBC2E] shadow-[inset_0_0_0_0.5px_rgb(0_0_0/0.12)]" />
          <span className="size-3 rounded-full bg-[#28C840] shadow-[inset_0_0_0_0.5px_rgb(0_0_0/0.12)]" />
        </span>
      )}
      <Tooltip>
        <TooltipTrigger asChild>
          <Button variant="ghost" size="icon-sm" aria-label={sidebar.collapsed ? "Show sidebar" : "Hide sidebar"} aria-expanded={!sidebar.collapsed} onClick={sidebar.toggle} className="absolute top-3 left-[80px] z-20 text-muted-foreground"><PanelLeft /></Button>
        </TooltipTrigger>
        <TooltipContent side="bottom">{sidebar.collapsed ? "Show sidebar" : "Hide sidebar"} <Kbd className="ml-1">⌃⌘S</Kbd></TooltipContent>
      </Tooltip>
      <main className="relative isolate flex min-w-0 flex-1 flex-col">
        <motion.div initial={false} animate={{ paddingLeft: sidebar.collapsed ? 64 : 20 }} transition={m.width} className="flex h-[52px] shrink-0 items-center justify-between pr-5" onMouseDown={(e) => native && e.target === e.currentTarget && client.send({ type: "window.drag" })}>
          <h1 className="text-body font-semibold">{view === "home" ? "" : titles[view]}</h1>
          <Button variant="ghost" size="sm" onClick={() => setPalette(true)} className="gap-2 rounded-full pr-1.5 pl-2.5 text-muted-foreground">
            <Search className="size-3.5" /> Search <Kbd>⌘K</Kbd>
          </Button>
        </motion.div>
        <AnimatePresence initial={false}>
          {connection === "offline" && loaded.node && (
            <motion.div initial={{ height: 0, opacity: 0 }} animate={{ height: "auto", opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={{ duration: 0.22, ease: [0.23, 1, 0.32, 1] }} className="overflow-hidden">
              <div className="mx-5 mb-2 flex items-center gap-3 rounded-xl bg-muted px-3.5 py-2.5 text-[12.5px]">
                <WifiOff className="size-4 shrink-0 text-muted-foreground" />
                <p className="flex-1"><span className="font-medium">Remy can't reach its home.</span></p>
                <Button size="xs" variant="outline" className="rounded-full" onClick={() => client.start()}>Try again</Button>
              </div>
            </motion.div>
          )}
        </AnimatePresence>
        <div className="relative min-h-0 flex-1">
            <div
              key={view}
              className={cn("@container/view absolute inset-0", view === "chat" ? "flex flex-col" : view === "calendar" ? "flex flex-col overflow-hidden" : "overflow-y-auto")}
            >
              {view === "home" && <Home go={(to) => (to === "settings" ? openSettings("apps") : setView(to))} />}
              {view === "calendar" && <Suspense><CalendarView /></Suspense>}
              {view === "tasks" && <Tasks />}
              {view === "inbox" && <InboxView onChat={() => setView("chat")} />}
              {view === "chat" && <Chat />}
              {view === "devices" && <Suspense><DevicesView /></Suspense>}
              {view === "memory" && <Suspense><Memory /></Suspense>}
              {view === "activity" && <Activity />}
              {view === "settings" && <SettingsView key={settingsOpen.n} section={settingsOpen.section} go={setView} />}
            </div>
        </div>
      </main>
      <DetailHost container={root} go={setView} />
      <PlanEvents />
      <FeedbackDialog open={feedback} onOpenChange={setFeedback} />

      <CommandDialog open={palette} onOpenChange={setPalette} title="Search Remy" description="Jump to a section or run an action">
        <Command filter={(value, search) => (value.startsWith("ask ") ? 0.01 : value.toLowerCase().includes(search.trim().toLowerCase()) ? 1 : 0)}>
        <CommandInput placeholder="Search or ask Remy…" value={query} onValueChange={setQuery} />
        <CommandList>
          <CommandEmpty>No matches.</CommandEmpty>
          <CommandGroup heading="Go to">
            {nav.map(({ view: v, label, icon: Icon }, i) => (
              <CommandItem key={v} value={label} onSelect={() => run(() => setView(v))}>
                <Icon /> {label} <CommandShortcut>⌘{i + 1}</CommandShortcut>
              </CommandItem>
            ))}
          </CommandGroup>
          {quick.length > 0 && (
            <CommandGroup heading="You ask often">
              {[...quick].sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) || b.count - a.count).slice(0, 5).map((q) => (
                <CommandItem key={q.text} value={q.text} disabled={paused} onSelect={() => run(() => { client.ask(q.text); setView("chat") })}>{q.text}</CommandItem>
              ))}
            </CommandGroup>
          )}
          <CommandGroup heading="Actions">
            <CommandItem value="Talk to Remy" disabled={paused || settings?.wake?.on === false} onSelect={() => run(() => client.send({ type: "voice.start" }, "composer"))}>Talk to Remy</CommandItem>
            <CommandItem value="Stop everything" onSelect={() => run(() => { void client.stopRun().then((ok) => { if (ok) toast("Stopped everything Remy was doing") }) })}>Stop everything</CommandItem>
            <CommandItem value={learning ? "Pause learning" : "Resume learning"} onSelect={() => run(() => client.send({ type: "memory.learning", on: !learning }, "learning"))}>{learning ? "Pause learning" : "Resume learning"}</CommandItem>
            <CommandItem value="Send feedback" onSelect={() => run(() => setFeedback(true))}>Send feedback</CommandItem>
            <CommandItem value="Toggle appearance dark light" onSelect={() => run(() => setTheme(resolvedTheme === "dark" ? "light" : "dark"))}>Switch to {resolvedTheme === "dark" ? "light" : "dark"} appearance</CommandItem>
          </CommandGroup>
          {query.trim() && (
            <CommandGroup heading="Ask">
              <CommandItem value={`ask ${query}`} disabled={paused} onSelect={() => run(() => { client.ask(query.trim()); setView("chat") })}>
                <MessageCircle /> Ask Remy “{query.trim()}”
              </CommandItem>
            </CommandGroup>
          )}
        </CommandList>
        </Command>
      </CommandDialog>
    </div>
  )
}

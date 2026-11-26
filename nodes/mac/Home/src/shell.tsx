import { useEffect, useState } from "react"
import { AnimatePresence, motion } from "motion/react"
import NumberFlow from "@number-flow/react"
import { useTheme } from "next-themes"
import { toast } from "sonner"
import { CalendarDays, Inbox, ListChecks, History, House, MessageCircle, NotebookText, RotateCw, Search, Settings2, WifiOff, type LucideIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Kbd } from "@/components/ui/kbd"
import { Command, CommandDialog, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList, CommandShortcut } from "@/components/ui/command"
import { RemyMark } from "@/components/remy-mark"
import { StatusLine } from "@/components/status-line"
import { Home } from "@/views/home"
import { CalendarView } from "@/views/calendar"
import { Tasks } from "@/views/tasks"
import { Inbox as InboxView } from "@/views/inbox"
import { Chat } from "@/views/chat"
import { Memory } from "@/views/memory"
import { Activity } from "@/views/activity"
import { SettingsView } from "@/views/settings"
import { DetailHost } from "@/components/details"
import { HomeDither } from "@/components/home-dither"
import { useClient, useRemyState } from "@/state"
import { cn } from "@/lib/utils"

export type View = "home" | "calendar" | "tasks" | "inbox" | "chat" | "memory" | "activity" | "settings"

const nav: { view: View; label: string; icon: LucideIcon }[] = [
  { view: "home", label: "Home", icon: House },
  { view: "calendar", label: "Calendar", icon: CalendarDays },
  { view: "tasks", label: "Tasks", icon: ListChecks },
  { view: "inbox", label: "Inbox", icon: Inbox },
  { view: "chat", label: "Chat", icon: MessageCircle },
  { view: "memory", label: "Memory", icon: NotebookText },
  { view: "activity", label: "Activity", icon: History },
  { view: "settings", label: "Settings", icon: Settings2 },
]

function Status({ onApps }: { onApps: () => void }) {
  const { connection } = useRemyState()
  const client = useClient()
  if (connection === "offline") {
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
  return <StatusLine onApps={onApps} />
}

function Sidebar({ view, go, native }: { view: View; go: (view: View) => void; native: boolean }) {
  const client = useClient()
  const { tasks, feed, confirms } = useRemyState()
  const end = new Date(); end.setHours(23, 59, 59, 999)
  const badge: Partial<Record<View, number>> = { tasks: tasks?.tasks.filter((t) => !t.done && t.due !== undefined && t.due <= end.getTime()).length, inbox: feed.length + confirms.length }
  return (
    <aside className="material flex w-[212px] shrink-0 flex-col border-r border-sidebar-border bg-sidebar/85 backdrop-blur-2xl max-[760px]:w-[60px]">
      <div className="flex h-[52px] items-center gap-2 px-4" onMouseDown={(e) => native && e.target === e.currentTarget && client.send({ type: "window.drag" })}>
        {!native && (
          <span className="flex gap-2" aria-hidden>
            <span className="size-3 rounded-full bg-[#FF5F57] shadow-[inset_0_0_0_0.5px_rgb(0_0_0/0.12)]" />
            <span className="size-3 rounded-full bg-[#FEBC2E] shadow-[inset_0_0_0_0.5px_rgb(0_0_0/0.12)]" />
            <span className="size-3 rounded-full bg-[#28C840] shadow-[inset_0_0_0_0.5px_rgb(0_0_0/0.12)]" />
          </span>
        )}
      </div>
      <div className="flex items-center gap-2 px-4 pt-1 pb-4 max-[760px]:justify-center max-[760px]:px-0">
        <RemyMark size={26} />
        <span className="font-heading text-[15px] font-semibold tracking-[-0.01em] max-[760px]:hidden">Remy</span>
      </div>
      <nav className="flex flex-col gap-0.5 px-2.5" aria-label="Sections">
        {nav.map(({ view: v, label, icon: Icon }, i) => (
          <button
            key={v}
            onClick={() => go(v)}
            aria-current={view === v ? "page" : undefined}
            title={`${label} (⌘${i + 1})`}
            className={cn(
              "relative flex h-8 items-center gap-2.5 rounded-lg px-2.5 text-[13px] text-sidebar-foreground/80 transition-colors duration-150 outline-none hover:bg-sidebar-accent/60 focus-visible:ring-2 focus-visible:ring-ring/60 max-[760px]:justify-center",
              view === v && "text-sidebar-foreground"
            )}
          >
            {view === v && <span className="absolute inset-0 rounded-lg bg-sidebar-accent" />}
            <Icon className="relative size-4 shrink-0" strokeWidth={1.75} />
            <span className="relative flex-1 text-left max-[760px]:hidden">{label}</span>
            {badge[v] ? <span className="relative text-[11px] text-muted-foreground tabular max-[760px]:hidden"><NumberFlow value={badge[v]!} /></span> : null}
          </button>
        ))}
      </nav>
      <div className="mt-auto p-2.5 max-[760px]:hidden">
        <Status onApps={() => go("settings")} />
      </div>
    </aside>
  )
}

const titles: Record<View, string> = { home: "Home", calendar: "Calendar", tasks: "Tasks", inbox: "Inbox", chat: "Chat", memory: "Memory", activity: "Activity", settings: "Settings" }

export function Shell({ native }: { native: boolean }) {
  const client = useClient()
  const { learning, connection, loaded, link, quick } = useRemyState()
  const { resolvedTheme, setTheme } = useTheme()
  const [view, setView] = useState<View>("home")
  const [root, setRoot] = useState<HTMLElement | null>(null)
  const [palette, setPalette] = useState(false)
  const [query, setQuery] = useState("")

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!e.metaKey) return
      if (e.key === "k") { e.preventDefault(); setPalette((o) => !o) }
      const n = Number(e.key)
      if (n >= 1 && n <= nav.length) { e.preventDefault(); setView(nav[n - 1].view) }
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [nav])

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
    <div ref={setRoot} className="relative flex h-full min-h-0 bg-background text-foreground">
      <Sidebar view={view} go={setView} native={native} />
      <main className="relative isolate flex min-w-0 flex-1 flex-col">
        {view === "home" && <HomeDither />}
        <div className="flex h-[52px] shrink-0 items-center justify-between px-5" onMouseDown={(e) => native && e.target === e.currentTarget && client.send({ type: "window.drag" })}>
          <h1 className="text-body font-semibold">{view === "home" ? "" : titles[view]}</h1>
          <Button variant="ghost" size="sm" onClick={() => setPalette(true)} className="gap-2 rounded-full pr-1.5 pl-2.5 text-muted-foreground">
            <Search className="size-3.5" /> Search <Kbd>⌘K</Kbd>
          </Button>
        </div>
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
              className={cn("absolute inset-0", view === "chat" ? "flex flex-col" : view === "calendar" ? "flex flex-col overflow-hidden" : "overflow-y-auto")}
            >
              {view === "home" && <Home go={setView} />}
              {view === "calendar" && <CalendarView />}
              {view === "tasks" && <Tasks />}
              {view === "inbox" && <InboxView />}
              {view === "chat" && <Chat />}
              {view === "memory" && <Memory />}
              {view === "activity" && <Activity />}
              {view === "settings" && <SettingsView />}
            </div>
        </div>
      </main>
      <DetailHost container={root} go={setView} />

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
                <CommandItem key={q.text} value={q.text} onSelect={() => run(() => { client.ask(q.text); setView("chat") })}>{q.text}</CommandItem>
              ))}
            </CommandGroup>
          )}
          <CommandGroup heading="Actions">
            <CommandItem value="Talk to Remy" onSelect={() => run(() => client.send({ type: "voice.start" }, "composer"))}>Talk to Remy <CommandShortcut>⌃⌥Space</CommandShortcut></CommandItem>
            <CommandItem value="Stop everything" onSelect={() => run(() => { client.send({ type: "stop" }, "stop-all"); toast("Stopped everything Remy was doing") })}>Stop everything</CommandItem>
            <CommandItem value={learning ? "Pause learning" : "Resume learning"} onSelect={() => run(() => client.send({ type: "memory.learning", on: !learning }, "learning"))}>{learning ? "Pause learning" : "Resume learning"}</CommandItem>
            <CommandItem value="Toggle appearance dark light" onSelect={() => run(() => setTheme(resolvedTheme === "dark" ? "light" : "dark"))}>Switch to {resolvedTheme === "dark" ? "light" : "dark"} appearance</CommandItem>
          </CommandGroup>
          {query.trim() && (
            <CommandGroup heading="Ask">
              <CommandItem value={`ask ${query}`} onSelect={() => run(() => { client.ask(query.trim()); setView("chat") })}>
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

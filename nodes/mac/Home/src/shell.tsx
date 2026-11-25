import { useEffect, useState } from "react"
import { AnimatePresence, motion, useReducedMotionConfig } from "motion/react"
import NumberFlow from "@number-flow/react"
import { ThinkingOrb } from "thinking-orbs"
import { useTheme } from "next-themes"
import { toast } from "sonner"
import { History, House, MessageCircle, NotebookText, RotateCw, Search, Settings2, WifiOff, type LucideIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Kbd } from "@/components/ui/kbd"
import { Command, CommandDialog, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList, CommandShortcut } from "@/components/ui/command"
import { RemyMark } from "@/components/remy-mark"
import { Home } from "@/views/home"
import { Chat } from "@/views/chat"
import { Memory } from "@/views/memory"
import { Activity } from "@/views/activity"
import { SettingsView } from "@/views/settings"
import { useClient, useRemyState } from "@/state"
import { cn } from "@/lib/utils"

export type View = "home" | "chat" | "memory" | "activity" | "settings"

const nav: { view: View; label: string; icon: LucideIcon }[] = [
  { view: "home", label: "Home", icon: House },
  { view: "chat", label: "Chat", icon: MessageCircle },
  { view: "memory", label: "Memory", icon: NotebookText },
  { view: "activity", label: "Activity", icon: History },
  { view: "settings", label: "Settings", icon: Settings2 },
]

function Status() {
  const { voice, connection, runs } = useRemyState()
  const { resolvedTheme } = useTheme()
  const reduce = useReducedMotionConfig()
  const client = useClient()
  const working = runs.some((r) => r.state === "running")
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
  const orb = voice.state === "listening" ? "listening" : voice.state === "thinking" ? "solving" : voice.state === "speaking" ? "composing" : working ? "working" : "breathing"
  const label = connection === "connecting" ? "Connecting…" : voice.state === "listening" ? "Listening" : voice.state === "thinking" ? "Thinking" : voice.state === "speaking" ? "Speaking" : "Say “Hey Remy”"
  return (
    <div className="flex items-center gap-2.5 rounded-xl px-2.5 py-2">
      <ThinkingOrb state={orb} size={20} theme={resolvedTheme === "dark" ? "dark" : "light"} paused={Boolean(reduce)} />
      <div className="min-w-0 flex-1">
        <AnimatePresence mode="wait" initial={false}>
          <motion.p key={label} initial={{ opacity: 0, y: 2 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -2 }} transition={{ duration: 0.14 }} className="truncate text-[12px] font-medium">{label}</motion.p>
        </AnimatePresence>
        <p className="truncate text-[11px] text-muted-foreground">Live voice · MacBook Pro</p>
      </div>
    </div>
  )
}

function Sidebar({ view, go, native }: { view: View; go: (view: View) => void; native: boolean }) {
  const client = useClient()
  const { confirms, facts, runs } = useRemyState()
  const badge: Partial<Record<View, number>> = { home: confirms.length + runs.filter((r) => r.state === "running").length, memory: facts.length }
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
            {view === v && <motion.span layoutId="nav-pill" className="absolute inset-0 rounded-lg bg-sidebar-accent" transition={{ type: "spring", duration: 0.35, bounce: 0.12 }} />}
            <Icon className="relative size-4 shrink-0" strokeWidth={1.75} />
            <span className="relative flex-1 text-left max-[760px]:hidden">{label}</span>
            {badge[v] ? <span className="relative text-[11px] text-muted-foreground tabular max-[760px]:hidden"><NumberFlow value={badge[v]!} /></span> : null}
          </button>
        ))}
      </nav>
      <div className="mt-auto p-2.5 max-[760px]:hidden">
        <Status />
      </div>
    </aside>
  )
}

const titles: Record<View, string> = { home: "Home", chat: "Chat", memory: "Memory", activity: "Activity", settings: "Settings" }

export function Shell({ native }: { native: boolean }) {
  const client = useClient()
  const { learning, connection, loaded, link } = useRemyState()
  const { resolvedTheme, setTheme } = useTheme()
  const [view, setView] = useState<View>("home")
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
  }, [])

  useEffect(() => {
    const onFocus = () => client.refreshFeed()
    window.addEventListener("focus", onFocus)
    return () => window.removeEventListener("focus", onFocus)
  }, [client])

  useEffect(() => {
    if (!link) return
    const name = link.name ?? "That app"
    if (link.error === "no_managed_auth" || link.error === "no_auth") toast(`${name} isn't available yet`, { description: "Remy can't sign in to it yet. Ask again soon." })
    else if (link.error === "unknown") toast("Remy couldn't find that app", { description: "Try its full name." })
    else if (link.error === "ambiguous") toast(`More than one app matches ${link.name ?? "that"}`, { description: "Pick it from the list instead." })
    else if (link.error === "unavailable") toast("Connecting apps isn't available right now", { description: "Remy's home can't reach the app service. Try again later." })
    else if (link.url) toast("Finish signing in, in your browser", { description: "Remy picks it up as soon as you're done." })
  }, [link])

  const run = (fn: () => void) => { setPalette(false); setQuery(""); fn() }

  return (
    <div className="flex h-full min-h-0 bg-background text-foreground">
      <Sidebar view={view} go={setView} native={native} />
      <main className="flex min-w-0 flex-1 flex-col">
        <div className="flex h-[52px] shrink-0 items-center justify-between px-5" onMouseDown={(e) => native && e.target === e.currentTarget && client.send({ type: "window.drag" })}>
          <AnimatePresence mode="wait" initial={false}>
            <motion.h1 key={view} initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.1 }} className="text-[13px] font-semibold">
              {view === "home" ? "" : titles[view]}
            </motion.h1>
          </AnimatePresence>
          <Button variant="ghost" size="sm" onClick={() => setPalette(true)} className="gap-2 rounded-full pr-1.5 pl-2.5 text-muted-foreground">
            <Search className="size-3.5" /> Search <Kbd>⌘K</Kbd>
          </Button>
        </div>
        <AnimatePresence initial={false}>
          {connection === "offline" && loaded.node && (
            <motion.div initial={{ height: 0, opacity: 0 }} animate={{ height: "auto", opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={{ duration: 0.22, ease: [0.23, 1, 0.32, 1] }} className="overflow-hidden">
              <div className="mx-5 mb-2 flex items-center gap-3 rounded-xl bg-muted px-3.5 py-2.5 text-[12.5px]">
                <WifiOff className="size-4 shrink-0 text-muted-foreground" />
                <p className="flex-1"><span className="font-medium">Remy can't reach its home.</span> <span className="text-muted-foreground">Chat and memory are paused. Your agenda and today's activity still work.</span></p>
                <Button size="xs" variant="outline" className="rounded-full" onClick={() => client.start()}>Try again</Button>
              </div>
            </motion.div>
          )}
        </AnimatePresence>
        <div className="relative min-h-0 flex-1">
          <AnimatePresence mode="wait" initial={false}>
            <motion.div
              key={view}
              initial={{ opacity: 0, y: 6 }}
              animate={{ opacity: 1, y: 0, transition: { duration: 0.2, ease: [0.23, 1, 0.32, 1] } }}
              exit={{ opacity: 0, transition: { duration: 0.08 } }}
              className={cn("absolute inset-0", view === "chat" ? "flex flex-col" : "overflow-y-auto")}
            >
              {view === "home" && <Home go={setView} />}
              {view === "chat" && <Chat />}
              {view === "memory" && <Memory />}
              {view === "activity" && <Activity />}
              {view === "settings" && <SettingsView />}
            </motion.div>
          </AnimatePresence>
        </div>
      </main>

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

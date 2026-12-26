import { Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState, type ComponentType, type ReactNode } from "react"
import { motion, useReducedMotionConfig } from "motion/react"
import { AnimatePresence } from "@/components/in-place"
import { useTheme } from "next-themes"
import { toast } from "sonner"
import { BookUser, Bot, CalendarDays, CodeXml, Inbox, ListChecks, History, House, Mail, MessageCircle, MonitorSmartphone, NotebookText, PanelLeft, RotateCw, Search, Settings2, WifiOff, type LucideIcon } from "lucide-react"
import { Rolling } from "@/components/number"
import { Button } from "@/components/ui/button"
import { ContactSearch } from "@/components/contact-search"
import { MailSearch } from "@/components/mail-search"
import { PaletteGroup } from "@/components/palette-group"
import { Kbd } from "@/components/ui/kbd"
import { Command, CommandDialog, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList, CommandShortcut } from "@/components/ui/command"
import { RemyMark } from "@/components/remy-mark"
import { retryableLazy, ViewBoundary } from "@/components/view-boundary"
import { later, loadAfterHome } from "@/components/later"
import { CloseMicrophone, StatusLine, StatusMark, useTalking } from "@/components/status-line"
import { BrokenApps, OfflineNotice } from "@/components/connection-notice"
import { ConnectionProgress } from "@/components/connection-progress"
import { LiveCalls } from "@/components/live-calls"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { Home } from "@/views/home"
import { inboxItems } from "@/lib/inbox"
import { useMailFallback } from "@/lib/mail-fallback"
import type { SettingsSection } from "@/views/settings"
import { HomeDither } from "@/components/home-dither"
import { pick } from "@/lib/cursor"
import { useDither } from "@/lib/dither"
import { useMailCheck } from "@/hooks/use-mail-check"
import { useMediaQuery } from "@/hooks/use-media-query"
import { useMinute } from "@/hooks/use-minute"
import { useClient, useRemyState } from "@/state"
import { viewRoom } from "@/lib/room"
import { cn } from "@/lib/utils"
import { codeClient } from "@/bridge/code"
import { acknowledgeNativeView, keptNavigation } from "@/bridge/native"
import type { Turn } from "@/bridge/types"
import { openDetail } from "@/lib/detail"
import { MAIL_CAPABILITY, MAIL_EVENT } from "@/lib/mail"
import { matchingNotes, noteTitle, useNotebook } from "@/bridge/notes"

/** First paint is Home and this frame. Everything else loads right after it, in this order, so opening one never waits. */
const ChatView = retryableLazy<{ openCode: () => void; target?: { id: string } }>(() => import("@/views/chat").then((m) => ({ default: m.Chat })))
const DetailHost = later(() => import("@/components/details").then((m) => m.DetailHost))
const InboxView = retryableLazy<{ onChat: () => void }>(() => import("@/views/inbox").then((m) => ({ default: m.Inbox })))
const MailPage = retryableLazy<object>(() => import("@/views/mail").then((m) => ({ default: m.MailPage })))
const CalendarView = retryableLazy<object>(() => import("@/views/calendar").then((m) => ({ default: m.CalendarView })))
const Tasks = retryableLazy<object>(() => import("@/views/tasks").then((m) => ({ default: m.Tasks })))
const notes = Object.values(import.meta.glob<{ NotesView: ComponentType<{ openCode?: () => void; target?: { id: string } }> }>("./views/notes.tsx")).at(0)
const code = Object.values(import.meta.glob<{ CodeView: ComponentType }>("./views/code.tsx")).at(0)
const bots = Object.values(import.meta.glob<{ BotsView: ComponentType<{ openCode: () => void; openChat: () => void }> }>("./views/bots.tsx")).at(0)
const contacts = Object.values(import.meta.glob<{ ContactsView: ComponentType }>("./views/contacts.tsx")).at(0)
const Memory = notes && retryableLazy(async () => ({ default: (await notes()).NotesView }))
const Code = code && retryableLazy(async () => ({ default: (await code()).CodeView }))
const Bots = bots && retryableLazy(async () => ({ default: (await bots()).BotsView }))
const Contacts = contacts && retryableLazy(async () => ({ default: (await contacts()).ContactsView }))
const Activity = retryableLazy<object>(() => import("@/views/activity").then((m) => ({ default: m.Activity })))
const DevicesView = retryableLazy<object>(() => import("@/views/devices").then((m) => ({ default: m.DevicesView })))
const SettingsView = retryableLazy<{ section?: SettingsSection; go: (view: View) => void }>(() => import("@/views/settings").then((m) => ({ default: m.SettingsView })))
const PlanEvents = later(() => import("@/components/plan-sheet").then((m) => m.PlanEvents))
const FeedbackDialog = later(() => import("@/components/feedback").then((m) => m.FeedbackDialog))

export type View = "home" | "calendar" | "tasks" | "inbox" | "mail" | "chat" | "code" | "bots" | "contacts" | "devices" | "memory" | "activity" | "settings"

const today: { view: View; label: string; icon: LucideIcon }[] = [
  { view: "home", label: "Home", icon: House },
  { view: "chat", label: "Chat", icon: MessageCircle },
  { view: "code", label: "Code", icon: CodeXml },
  { view: "memory", label: "Notes & Memory", icon: NotebookText },
  { view: "calendar", label: "Calendar", icon: CalendarDays },
  { view: "bots", label: "Bots", icon: Bot },
  { view: "contacts", label: "Contacts", icon: BookUser },
  { view: "tasks", label: "Tasks", icon: ListChecks },
  { view: "inbox", label: "Inbox", icon: Inbox },
  { view: "activity", label: "Activity", icon: History },
  { view: "devices", label: "Devices", icon: MonitorSmartphone },
  { view: "settings", label: "Settings", icon: Settings2 },
]

const inboxEntry = today.find(({ view }) => view === "inbox")!
/** Once the brain offers Mail it takes Inbox's place. Inbox, with what isn't email, stays a step from Home and in search. */
const withMail = today.map((entry) => entry === inboxEntry ? { view: "mail" as const, label: "Mail", icon: Mail } : entry)
const useNav = () => useRemyState().features.includes(MAIL_CAPABILITY) ? withMail : today

function Unavailable({ name, back }: { name: string; back: () => void }) {
  return (
    <div className="flex flex-1 flex-col items-start gap-2 px-5 py-4 text-body">
      <p>{name} isn’t available in this build.</p>
      <Button size="sm" variant="secondary" onClick={back}>Back to Home</Button>
    </div>
  )
}

function Status({ onApps, compact }: { onApps: () => void; compact: boolean }) {
  const { connection } = useRemyState()
  const client = useClient()
  const talking = useTalking()
  if (connection === "offline" && !talking) {
    if (compact) return <Tip label="Offline, retrying"><Button size="icon-sm" variant="ghost" aria-label="Offline. Retry now" className="text-muted-foreground" onClick={() => client.reconnect()}><WifiOff /></Button></Tip>
    return (
      <div className="flex items-center gap-2.5 rounded-xl px-2.5 py-2">
        <span className="grid size-5 place-items-center text-muted-foreground"><WifiOff className="size-3.5" /></span>
        <div className="min-w-0 flex-1">
          <p className="text-small font-medium">Offline</p>
          <p className="text-small text-muted-foreground">Retrying…</p>
        </div>
        <Button size="icon-xs" variant="ghost" aria-label="Retry now" onClick={() => client.reconnect()}><RotateCw /></Button>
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
  return { collapsed, toggle, narrow, setPeek }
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
  const state = useRemyState()
  useMailFallback()
  const { confirms, stale } = state
  const nav = useNav()
  const m = useMotions(Boolean(useReducedMotionConfig()))
  const inbox = inboxItems(state)
  const decisions = confirms.length + inbox.suggestions.filter((s) => s.kind !== "brief").length
    + (stale.feed === undefined ? inbox.feed.filter(f => !f.bundle && f.kind !== "waiting" && f.kind !== "promised" && f.kind !== "due" && f.reply_expected !== false).length : 0)
  const label = { initial: false as const, animate: { opacity: collapsed ? 0 : 1 }, transition: collapsed ? m.hide : m.show }
  return (
    <motion.aside
      initial={false}
      animate={{ width: collapsed ? RAIL : WIDE }}
      transition={{ ...m.width, delay: collapsed && m.hide.duration ? 0.06 : 0 }}
      data-collapsed={collapsed || undefined}
      className="relative flex shrink-0 flex-col overflow-hidden"
    >
      <div className="h-[52px] shrink-0" onMouseDown={(e) => native && e.button === 0 && e.target === e.currentTarget && client.send({ type: "window.drag" })} />
      <div className="flex items-center gap-2 pt-1 pb-4 pl-[15px] [@media(max-height:600px)]:hidden">
        <RemyMark size={26} className="shrink-0" />
        <motion.span {...label} className="font-heading text-lead font-semibold whitespace-nowrap tracking-[-0.01em]">Remy</motion.span>
      </div>
      <nav className="flex min-h-0 flex-col gap-0.5 overflow-y-auto px-2" aria-label="Sections">
        {nav.map(({ view: v, label: name, icon: Icon }, i) => {
          const count = v === (nav === withMail ? "home" : "inbox") ? decisions : 0
          const shortcut = i < 9 ? `⌘${i + 1}` : ""
          const item = (
            <button
              key={v}
              onClick={() => go(v)}
              aria-current={view === v ? "page" : undefined}
              aria-label={name}
              data-decisions={count || undefined}
              aria-description={count ? `${count} decisions` : undefined}
              title={collapsed ? undefined : shortcut ? `${name} (${shortcut})` : name}
              className={cn(
                "relative flex h-8 items-center gap-2.5 overflow-hidden rounded-lg px-3 text-body text-sidebar-foreground/80 transition-colors outline-none hover:bg-sidebar-accent/60 focus-visible:ring-2 focus-visible:ring-ring/60",
                "shrink-0",
                (v === "activity" || v === "tasks") && "mt-2",
                view === v && "text-sidebar-foreground"
              )}
            >
              {view === v && <span className="nav-pill absolute inset-0 rounded-lg bg-sidebar-accent" />}
              <Icon className="relative size-4 shrink-0" strokeWidth={1.75} />
              <motion.span {...label} className="relative flex-1 text-left whitespace-nowrap">{name}</motion.span>
              {count ? <motion.span {...label} className="relative text-small text-muted-foreground tabular"><Rolling value={count} /></motion.span> : null}
              {count ? <motion.span initial={false} animate={{ opacity: collapsed ? 1 : 0, scale: collapsed ? 1 : 0.5 }} transition={collapsed ? m.show : m.hide} className="absolute top-[7px] left-[25px] size-[7px] rounded-full bg-coral shadow-[0_0_0_1.5px_var(--sidebar)]" aria-hidden /> : null}
            </button>
          )
          return collapsed ? <Tip key={v} label={`${name}${count ? ` · ${count}` : ""}  ${shortcut}`}>{item}</Tip> : item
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

const titles = Object.fromEntries([...today, ...withMail].map(({ view, label }) => [view, label]))

function NoteResults({ query, select }: { query: string; select: (id: string) => void }) {
  const { notes } = useNotebook()
  return <PaletteGroup heading="Notes on this Mac" items={matchingNotes(notes, query)}>
    {note => <CommandItem key={note.id} value={`note ${note.id} ${query}`} onSelect={() => select(note.id)}>
      <NotebookText /><span className="truncate">{noteTitle(note)}</span>
    </CommandItem>}
  </PaletteGroup>
}

function useShellNavigation(native: boolean) {
  const nav = useNav()
  const mail = nav === withMail
  const [view, setView] = useState<View>(() => !native && new URLSearchParams(location.search).get("gallery") === "notes" ? "memory" : "home")
  const [memoryTarget, setMemoryTarget] = useState<{ tab?: "notes"; id: string; query?: string }>()
  useEffect(() => {
    const lookup = (event: Event) => {
      event.preventDefault()
      const { detail } = event as CustomEvent<string | { id: string } | { fact: string }>
      setMemoryTarget(typeof detail === "string" ? { tab: "notes", id: "", query: detail } : "fact" in detail ? { id: detail.fact } : { tab: "notes", id: detail.id })
      setView("memory")
    }
    window.addEventListener("remy:find-note", lookup)
    return () => window.removeEventListener("remy:find-note", lookup)
  }, [])
  useEffect(() => {
    if (!mail) return
    const show = () => setView("mail")
    window.addEventListener(MAIL_EVENT, show)
    return () => window.removeEventListener(MAIL_EVENT, show)
  }, [mail])
  const [nativeViewRevision, setNativeViewRevision] = useState<number>()
  const sidebar = useSidebar()
  const [settingsOpen, setSettingsOpen] = useState<{ section?: SettingsSection; n: number }>({ n: 0 })
  const { setPeek } = sidebar
  const openSettings = useCallback((section?: SettingsSection) => {
    setPeek(false)
    if (section) setSettingsOpen(({ n }) => ({ section, n: n + 1 }))
    setView("settings")
  }, [setPeek])
  useEffect(() => { if (view !== "settings") setSettingsOpen(({ n }) => ({ n })) }, [view])
  const [root, setRoot] = useState<HTMLElement | null>(null)
  const [palette, setPalette] = useState(false)
  const overlay = useMediaQuery("(max-width: 740px)") && !sidebar.collapsed
  const sidebarButton = useRef<HTMLButtonElement>(null)
  const heading = useRef<HTMLHeadingElement>(null)
  const viewSlot = useRef<HTMLDivElement>(null)
  const listened = useRef(false)
  const slot = useCallback((el: HTMLDivElement | null) => { viewSlot.current = el; return viewRoom(el) }, [])
  const holdFocus = () => {
    if (!heading.current) return
    heading.current.tabIndex = -1
    heading.current.focus({ preventScroll: true })
  }
  const landFocus = () => {
    if (!heading.current || document.activeElement !== heading.current) return
    viewSlot.current?.querySelector<HTMLElement>("[role=region][tabindex='0']")?.focus({ preventScroll: true })
  }
  const [chatTarget, setChatTarget] = useState<{ id: string }>()
  useEffect(() => {
    if (view !== "memory") setMemoryTarget(undefined)
    if (view !== "chat") setChatTarget(undefined)
  }, [view])
  const m = useMotions(Boolean(useReducedMotionConfig()))
  const dither = useDither()
  useMinute()

  useLayoutEffect(() => {
    setPeek(false)
  }, [view, nativeViewRevision, palette, setPeek])

  useLayoutEffect(() => {
    if (!overlay || !root) return
    const trigger = sidebarButton.current
    root.querySelector<HTMLElement>("aside nav [aria-current=page]")?.focus()
    return () => trigger?.focus({ preventScroll: true })
  }, [overlay, root])

  useEffect(loadAfterHome, [])

  useLayoutEffect(() => {
    if (!native) return
    const navigate = (event: Event) => {
      const { detail } = event as CustomEvent<{ type: "navigate"; view: View; section?: string; offer?: string; revision?: number }>
      if (detail?.type !== "navigate") return
      if (detail.view === "settings") openSettings(detail.section as SettingsSection | undefined)
      else if (detail.view === "inbox" || nav.some(item => item.view === detail.view)) setView(detail.view)
      else return
      if (detail.view === "home" && typeof detail.offer === "string") openDetail({ kind: "suggestion", id: detail.offer })
      setNativeViewRevision(detail.revision)
    }
    if (!listened.current) {
      listened.current = true
      navigate(new CustomEvent("remy:navigate", { detail: keptNavigation() }))
    }
    window.addEventListener("remy:navigate", navigate)
    return () => window.removeEventListener("remy:navigate", navigate)
  }, [native, nav, openSettings])

  useLayoutEffect(() => {
    if (native) acknowledgeNativeView(view, nativeViewRevision)
  }, [native, view, nativeViewRevision])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && sidebar.narrow && !sidebar.collapsed && !palette && (!e.defaultPrevented || e.target === sidebarButton.current)) {
        sidebar.toggle()
        return
      }
      if (!e.metaKey || e.altKey || e.shiftKey || e.defaultPrevented || e.isComposing) return
      const inDialog = Boolean((e.target as Element | null)?.closest?.("[role=dialog],[role=alertdialog]"))
      if (e.key === "k" && !e.ctrlKey && (palette || !inDialog)) { e.preventDefault(); setPalette((o) => !o); return }
      if (inDialog) return
      if (e.ctrlKey && e.code === "KeyS") { e.preventDefault(); sidebar.toggle(); return }
      const n = Number(e.key)
      if (!e.ctrlKey && n >= 1 && n <= 9) { e.preventDefault(); if (sidebar.narrow && !sidebar.collapsed) sidebar.toggle(); setView(nav[n - 1].view) }
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [sidebar, palette, nav])

  return {
    nav, mail, view, setView, sidebar, sidebarButton, openSettings, settingsOpen, root, setRoot, overlay,
    heading, viewSlot, slot, holdFocus, landFocus, m, dither, palette, setPalette,
    memoryTarget, setMemoryTarget, chatTarget, setChatTarget,
  }
}

function ShellPalette({ navigation, feedback }: { navigation: ReturnType<typeof useShellNavigation>; feedback: () => void }) {
  const { nav, mail, palette, setPalette, setView, setChatTarget, setMemoryTarget, viewSlot } = navigation
  const client = useClient()
  const { learning, quick, settings, paused, facts, turns, feed, stale, appOnly, homeGeneration } = useRemyState()
  const { resolvedTheme, setTheme } = useTheme()
  const [query, setQuery] = useState("")
  useEffect(() => { if (!palette) setQuery("") }, [palette])
  const run = (fn: () => void) => {
    if (client.state.homeGeneration !== homeGeneration) return
    pick(() => { setPalette(false); setQuery("") }, fn, () => viewSlot.current)
  }
  const needle = query.trim().toLowerCase()
  const matches = (text?: string) => text?.toLowerCase().includes(needle)
  const memories = needle ? facts.filter((fact) => matches(fact.text)) : []
  const conversations = new Map<string, Turn>()
  if (needle) {
    for (const turn of turns) {
      if (matches(turn.text)) conversations.set(turn.conversation, turn)
    }
  }
  const threads = needle && stale.feed === undefined ? feed.filter((item) => !(item.kind === "reply" && (item.app === "gmail" || item.app === "outlook"))).filter((item) =>
    matches(item.title) || matches(item.from?.name) || matches(item.snippet) || item.thread?.some((message) => matches(message.text))
  ) : []
  const contacts = nav.find((item) => String(item.view) === "contacts")
  return (
    <CommandDialog open={palette} onOpenChange={setPalette} title="Search Remy" description="Search mail, memory, conversations and Inbox, or run an action">
      <Command filter={(value, search, keywords) => (keywords?.length ? 1 : value.startsWith("ask ") ? 0.01 : value.toLowerCase().includes(search.trim().toLowerCase()) ? 0.5 : 0)}>
      <CommandInput placeholder="Search or ask Remy…" value={query} onValueChange={setQuery} />
      <CommandList className="max-h-[min(320px,55vh)]">
        <CommandEmpty>No matches.</CommandEmpty>
        {query.trim() && <ContactSearch query={query} openContacts={contacts && ((id) => run(() => { client.contacts.select(id); setView(contacts.view) }))} />}
        {palette && <MailSearch query={query} run={run} />}
        <PaletteGroup heading="Memory" items={memories}>
          {(fact) => (
            <CommandItem key={fact.id} value={`fact:${fact.id}`} keywords={[fact.text]} onSelect={() => run(() => { setMemoryTarget({ id: fact.id }); setView("memory") })}>
              <NotebookText /><span className="truncate">{fact.text}</span>
            </CommandItem>
          )}
        </PaletteGroup>
        <PaletteGroup heading="Chat" items={[...conversations.values()].reverse()}>
          {(turn) => (
            <CommandItem key={turn.id} value={`turn:${turn.id}`} keywords={[turn.text]} onSelect={() => run(() => { setChatTarget({ id: turn.id }); setView("chat") })}>
              <MessageCircle /><span className="truncate">{turn.text}</span>
            </CommandItem>
          )}
        </PaletteGroup>
        <PaletteGroup heading="Inbox" items={threads}>
          {(item) => (
            <CommandItem key={item.id} value={`feed:${item.id}`} keywords={[item.title]} onSelect={() => run(() => openDetail({ kind: "feed", id: item.id }))}>
              <Inbox /><span className="truncate">{item.title}</span>
            </CommandItem>
          )}
        </PaletteGroup>
        {palette && !!query.trim() && <NoteResults query={query} select={id => run(() => {
          setMemoryTarget({ tab: "notes", id })
          setView("memory")
        })} />}
        <CommandGroup heading="Go to">
          {nav.map(({ view: v, label, icon: Icon }, i) => (
            <CommandItem key={v} value={label} onSelect={() => run(() => setView(v))}>
              <Icon /> {label} {i < 9 && <CommandShortcut>⌘{i + 1}</CommandShortcut>}
            </CommandItem>
          ))}
          {mail && <CommandItem value="Inbox" onSelect={() => run(() => setView("inbox"))}><Inbox /> Inbox</CommandItem>}
        </CommandGroup>
        {quick.length > 0 && (
          <CommandGroup heading="You ask often">
            {[...quick].sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) || b.count - a.count).slice(0, 5).map((q) => (
              <CommandItem key={q.text} value={q.text} disabled={paused} onSelect={() => run(() => { client.ask(q.text); setView("chat") })}>{q.text}</CommandItem>
            ))}
          </CommandGroup>
        )}
        <CommandGroup heading="Actions">
          {(!appOnly || settings?.talk) && <CommandItem value="Talk to Remy" disabled={paused || (!appOnly && settings?.wake?.on === false)} onSelect={() => run(() => client.send({ type: "voice.start" }, "composer"))}>Talk to Remy</CommandItem>}
          <CommandItem value="Stop everything" onSelect={() => run(() => {
            const stopped = Promise.allSettled([client.stopRun(), codeClient.send({ type: "stopAll" })])
            import("@/lib/stop-everything").then((m) => m.sayStopped(toast, client, codeClient, stopped)).catch(() => toast.error("Remy couldn’t confirm everything stopped"))
          })}>Stop everything</CommandItem>
          <CommandItem value={learning ? "Pause learning" : "Resume learning"} onSelect={() => run(() => client.send({ type: "memory.learning", on: !learning }, "learning"))}>{learning ? "Pause learning" : "Resume learning"}</CommandItem>
          <CommandItem value="Send feedback" onSelect={() => run(feedback)}>Send feedback</CommandItem>
          <CommandItem value="Toggle appearance dark light" onSelect={() => run(() => setTheme(resolvedTheme === "dark" ? "light" : "dark"))}>Switch to {resolvedTheme === "dark" ? "light" : "dark"} appearance</CommandItem>
        </CommandGroup>
        {query.trim() && (
          <CommandGroup heading="Ask">
            <CommandItem value={`ask ${query}`} disabled={paused} onSelect={() => run(() => { client.ask(query.trim()); setView("chat") })}>
              <MessageCircle /><span className="truncate">Ask Remy “{query.trim()}”</span>
            </CommandItem>
          </CommandGroup>
        )}
      </CommandList>
      </Command>
    </CommandDialog>
  )
}

export function Shell({ native }: { native: boolean }) {
  const navigation = useShellNavigation(native)
  const {
    mail, view, setView, sidebar, sidebarButton, openSettings, settingsOpen, root, setRoot, overlay,
    heading, slot, holdFocus, landFocus, m, dither, setPalette,
    memoryTarget, chatTarget,
  } = navigation
  const [feedback, setFeedback] = useState(false)
  const client = useClient()
  const { link } = useRemyState()
  useMailCheck()

  useEffect(() => {
    const onFocus = () => { client.checkConnections(); client.refreshFeed() }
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
  }, [link])

  const openCode = useCallback(() => setView("code"), [setView])
  const unavailable = <Unavailable name={titles[view]} back={() => setView("home")} />

  return (
    <div ref={setRoot} data-shell={view} data-collapsed={sidebar.collapsed} className="relative isolate flex h-full min-h-0 bg-background text-foreground">
      {dither && <HomeDither />}
      {overlay && <button aria-label="Close sidebar" className="absolute inset-0 z-10 bg-black/15" onClick={sidebar.toggle} />}
      <Sidebar view={view} go={(to) => { if (sidebar.narrow && !sidebar.collapsed) sidebar.toggle(); setView(to) }} openApps={() => openSettings("apps")} native={native} collapsed={sidebar.collapsed} />
      {!native && (
        <span className="pointer-events-none absolute top-5 left-4 z-20 flex gap-2" aria-hidden>
          <span className="size-3 rounded-full bg-[#FF5F57] shadow-[inset_0_0_0_0.5px_rgb(0_0_0/0.12)]" />
          <span className="size-3 rounded-full bg-[#FEBC2E] shadow-[inset_0_0_0_0.5px_rgb(0_0_0/0.12)]" />
          <span className="size-3 rounded-full bg-[#28C840] shadow-[inset_0_0_0_0.5px_rgb(0_0_0/0.12)]" />
        </span>
      )}
      <div data-mic-alone className="absolute top-3.5 left-[112px] z-20 hidden"><CloseMicrophone /></div>
      <Tooltip>
        <TooltipTrigger asChild>
          <Button ref={sidebarButton} variant="ghost" size="icon-sm" aria-label={sidebar.collapsed ? "Show sidebar" : "Hide sidebar"} aria-expanded={!sidebar.collapsed} onClick={sidebar.toggle} className="absolute top-3 left-[80px] z-20 text-muted-foreground"><PanelLeft /></Button>
        </TooltipTrigger>
        <TooltipContent side="bottom">{sidebar.collapsed ? "Show sidebar" : "Hide sidebar"} <Kbd className="ml-1">⌃⌘S</Kbd></TooltipContent>
      </Tooltip>
      <main inert={overlay} className="relative isolate flex min-w-0 flex-1 flex-col">
        <motion.div initial={false} animate={{ paddingLeft: sidebar.collapsed ? 64 : 20 }} transition={m.width} className="flex h-[52px] shrink-0 select-none items-center justify-between pr-5" onMouseDown={(e) => native && e.button === 0 && e.target === e.currentTarget && client.send({ type: "window.drag" })}>
          <h1 ref={heading} onBlur={(e) => e.currentTarget.removeAttribute("tabindex")} className="text-body font-semibold outline-none">{view === "home" ? "" : titles[view]}</h1>
          <Button variant="ghost" size="sm" onClick={() => setPalette(true)} className="gap-2 rounded-full pr-1.5 pl-2.5 text-muted-foreground">
            <Search className="size-3.5" /> Search <Kbd>⌘K</Kbd>
          </Button>
        </motion.div>
        <OfflineNotice />
        <ConnectionProgress />
        {view !== "chat" && <LiveCalls view={view} />}
        {(view === "home" || view === "inbox") && <BrokenApps />}
        <div className="relative min-h-0 flex-1">
            <div
              key={view}
              ref={slot}
              data-page
              className={cn("group/view absolute inset-0 outline-none", view === "chat" ? "flex flex-col" : view === "mail" ? "overflow-hidden" : view === "calendar" ? "flex flex-col overflow-hidden" : "overflow-y-auto")}
            >
              <ViewBoundary onRetry={holdFocus} onLoaded={landFocus}>
              {view === "home" && <Home go={(to) => (to === "settings" ? openSettings("apps") : setView(to))} />}
              {view === "calendar" && <Suspense><CalendarView /></Suspense>}
              {view === "tasks" && <Suspense><Tasks /></Suspense>}
              {view === "inbox" && <Suspense><InboxView onChat={() => setView("chat")} /></Suspense>}
              {view === "chat" && <Suspense><ChatView openCode={openCode} target={chatTarget} /></Suspense>}
              {view === "mail" && (mail ? <Suspense><MailPage /></Suspense> : unavailable)}
              {view === "code" && <Suspense>{Code ? <Code /> : unavailable}</Suspense>}
              {view === "bots" && <Suspense>{Bots ? <Bots openCode={openCode} openChat={() => setView("chat")} /> : unavailable}</Suspense>}
              {view === "contacts" && <Suspense>{Contacts ? <Contacts /> : unavailable}</Suspense>}
              {view === "devices" && <Suspense><DevicesView /></Suspense>}
              {view === "memory" && <Suspense>{Memory ? <Memory openCode={openCode} target={memoryTarget} /> : unavailable}</Suspense>}
              {view === "activity" && <Suspense><Activity /></Suspense>}
              {view === "settings" && <Suspense><SettingsView key={settingsOpen.n} section={settingsOpen.section} go={setView} /></Suspense>}
              </ViewBoundary>
            </div>
        </div>
      </main>
      <DetailHost container={root} go={setView} />
      <PlanEvents />
      <FeedbackDialog open={feedback} onOpenChange={setFeedback} />

      <ShellPalette navigation={navigation} feedback={() => setFeedback(true)} />
    </div>
  )
}

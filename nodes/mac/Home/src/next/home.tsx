import { AudioLines, BellDot, History, ListTodo, Search, Sun } from "lucide-react"
import { useCallback, useEffect, useState, useSyncExternalStore, type ReactNode } from "react"
import { Button } from "@/components/ui/button"
import { NewButton } from "@/components/new-button"
import { later } from "@/components/later"
import { Skeleton } from "@/components/ui/skeleton"
import { InlineError } from "@/components/inline-error"
import { HeldAsks, HeldWorking, useHeld } from "@/components/held"
import { Row } from "@/components/row"
import { useMailFallback } from "@/lib/mail-fallback"
import { useClient, useRemyState } from "@/state"
import { Chat } from "@/views/chat"
import { outOfView } from "@/lib/out-of-view"
import { TextShimmer } from "@/components/ui/text-shimmer"
import { Home, type OwnToDo } from "@/views/home"
import { Inbox } from "@/views/inbox"
import type { View } from "@/shell"
import { useRun, useStore, useWork } from "@/work/store"
import { atWork, closed, live, type IssueState } from "@/work/model"
import { isTask } from "@/work/from-core"
import { hasTime } from "@/lib/format"
import { Ask, hasDraft } from "./ask"
import { Issues, matching } from "./code/issues"
import { agentOf, Dot, Face, Since, statusOf, useClockAt, useMinute } from "./bits"
import { useNeeds, useNeedsCount } from "./calls"
import { DidView, Done } from "./did"
import { Reminders } from "./reminders"
import { useRequestRows } from "./request-row"
import { addDevice, issuePlace, newChat, threadPlace, useAreaPlace, type Place, type Route } from "./route"
import { Older, Side, SideGroup, SideItem, ThreadTree } from "./side"
import { ThreadView } from "./thread"

const PhoneCards = later(() => import("@/components/phone-cards").then((m) => m.PhoneCards))

export function HomeSide({ route }: { route: Route }) {
  const work = useWork()
  const place = useAreaPlace(route, "home")
  const { turns } = useRemyState()
  useMailFallback()
  const needs = useNeedsCount()
  const [query, setQuery] = useState("")
  const [finding, setFinding] = useState(false)
  const q = query.trim().toLowerCase()
  const { source } = useStore()
  useEffect(() => {
    if (!q) return
    const timer = setTimeout(() => void source.find?.(q).catch(() => undefined), 200)
    return () => clearTimeout(timer)
  }, [source, q])
  const chats = work.threads.filter((t) => !t.project && (!q || (t.title + " " + agentOf(work, t.agent)?.name).toLowerCase().includes(q)))
  const today = work.did.filter((d) => d.at > new Date().setHours(0, 0, 0, 0)).length
  return (
    <Side label="Home">
      <NewButton label="New chat" className="mb-2" onClick={() => route.go(newChat)} />
      <SideItem icon={Sun} label="Today" current={!place.page} onClick={() => route.go({ area: "home" })} />
      <SideItem icon={BellDot} label="Needs you" count={needs} strong={needs > 0} current={place.page === "needs"} onClick={() => route.go({ area: "home", page: "needs" })} />
      <SideItem icon={ListTodo} label="To-dos" count={matching(work.issues, "mine", undefined, true).length} current={place.page === "todos"} onClick={() => route.go({ area: "home", page: "todos" })} />
      <SideItem icon={History} label="What Remy did" count={today} current={place.page === "did"} onClick={() => route.go({ area: "home", page: "did" })} />
      <SideGroup title="Chats" action={<Button size="icon-xs" variant="ghost" aria-label="Find a chat" aria-pressed={finding} onClick={() => { setFinding(!finding); setQuery("") }}><Search /></Button>}>
        {finding && <input autoFocus type="search" aria-label="Find a chat" placeholder="Find a chat" value={query} onChange={(e) => setQuery(e.target.value)} onKeyDown={(e) => { if (e.key === "Escape") { setFinding(false); setQuery("") } if (e.key === "Enter" && chats[0]) route.go(threadPlace(chats[0])) }} className="mb-1 h-7 w-full rounded-lg bg-foreground/[0.05] px-2.5 text-body outline-none focus-visible:ring-2 focus-visible:ring-ring/50" />}
        <ThreadTree threads={chats} place={place} route={route} />
        {!q && <Older />}
        {turns.length > 0 && !q && <SideItem icon={AudioLines} label="Earlier chats" current={place.page === "earlier"} onClick={() => route.go({ area: "home", page: "earlier" })} />}
        {!chats.length && !work.loading && <p className="px-2.5 py-1 text-small text-sidebar-foreground/55">{q ? "No matches" : "No chats yet"}</p>}
      </SideGroup>
    </Side>
  )
}

function HomeAsk({ route, place }: { route: Route; place: "home" | "new" }) {
  const client = useClient()
  const visit = useSyncExternalStore(route.subscribe, route.visit, route.visit)
  return <Ask place={place} quiet={place === "home"} autoFocus={place === "new"} onAddDevice={() => route.go(addDevice)}
    onStarted={(thread) => {
      if (route.visit() === visit && !hasDraft(client, place)) route.go(threadPlace(thread))
    }} />
}

function NewChat({ route }: { route: Route }) {
  const work = useWork()
  const active = work.threads.filter((t) => !t.parent && live(t.state)).slice(0, 5)
  return (
    <div className="flex h-full flex-col items-center overflow-y-auto px-6 pt-[13vh] pb-8">
      <div className="w-full max-w-[640px]">
        <h2 className="mb-4 text-center text-display font-semibold">What needs doing?</h2>
        <HomeAsk route={route} place="new" />
        {active.length > 0 && <section aria-label="In progress" className="mt-8">
          <h3 className="mb-1 px-2.5 text-small font-semibold">In progress</h3>
          {active.map((t) => <button key={t.id} onClick={() => route.go(threadPlace(t))} className="flex h-9 w-full items-center gap-2.5 rounded-row px-2.5 text-left text-body outline-none hover:bg-muted/70 focus-visible:ring-2 focus-visible:ring-ring/50"><Face agent={agentOf(work, t.agent)} size={20} /><span className="min-w-0 shrink truncate font-medium">{t.title}</span><span className="min-w-0 flex-1 truncate text-small text-muted-foreground">{statusOf(t)}</span><Dot state={t.state!} /></button>)}
        </section>}
      </div>
    </div>
  )
}

function NeedsPage({ route }: { route: Route }) {
  const work = useWork()
  const { requests, calls, waiting } = useNeeds()
  const cards = useRequestRows(requests, route)
  const due = useDueReminders(route)
  const [phone, setPhone] = useState(calls)
  if (calls && !phone) setPhone(true)
  const { paused } = useRemyState()
  const { source } = useStore()
  const reading = Boolean(work.loading && !work.offline && !paused)
  const [late, setLate] = useState(false)
  useEffect(() => {
    if (!reading) return setLate(false)
    if (late) return
    const timer = setTimeout(() => setLate(true), 10_000)
    return () => clearTimeout(timer)
  }, [reading, late])
  return (
    <div data-above-notices className="h-full overflow-y-auto">
      <Inbox onChat={() => route.go(placeFor("chat"))} judged decided={requests.filter((r) => !r.closed).length + waiting + due.length} decisions={phone || cards || reading || due.length ? <><Reminders due={due} />{phone && <PhoneCards onGone={() => setPhone(false)} />}{reading && <div className="shared-row p-3.5">{late ? <InlineError message="Couldn’t load what your bots asked for" onRetry={() => { setLate(false); source.reload?.() }} /> : <Skeleton className="h-9 rounded-row" />}</div>}{cards}</> : undefined} />
    </div>
  )
}

/** Where a link from one of today's screens leads now. What they ask still goes to today's Chat, so its answer is there. With `mail`, his Gmail has the Mail area and what else waits for him is a page of Home. */
export const placeFor = (view: View, mail = false): Place => mail && view === "inbox" ? { area: "home", page: "inbox" } : ({ home: { area: "home" }, chat: { area: "home", page: "earlier" }, code: { area: "code" }, tasks: { area: "home", page: "todos" }, inbox: { area: "mail" }, mail: { area: "mail" }, activity: { area: "home", page: "did" }, memory: { area: "notes" }, calendar: { area: "calendar" }, bots: { area: "bots" }, contacts: { area: "contacts" }, devices: { area: "devices" }, settings: { area: "settings" } } satisfies Record<View, Place>)[view]

/** His own to-dos due today or overdue, and any issue with a reminder by then. One he ticks off here stays, so he can take it back. */
export function useDueToDos(route: Route): OwnToDo[] {
  const work = useWork()
  const run = useRun()
  const tomorrow = new Date(useMinute()).setHours(24, 0, 0, 0)
  const [ticked, setTicked] = useState<Record<string, IssueState>>({})
  const his = matching(work.issues, "mine", undefined, true)
  const mine = [...his, ...work.issues.filter((i) => (i.remind_at !== undefined && !closed(i) && !his.includes(i)) || (i.id in ticked && i.state === "done"))]
  return mine.filter((i) => !isTask(i) && Math.min(i.due ?? Infinity, i.remind_at ?? Infinity) < tomorrow).map((i) => ({
    id: i.id, title: i.title, due: i.due ?? i.remind_at, due_all_day: i.due !== undefined && !hasTime(i.due), remind_at: i.remind_at, done: closed(i),
    onPress: () => route.go(issuePlace(i)),
    onToggle: () => {
      if (!closed(i)) setTicked((was) => ({ ...was, [i.id]: i.state }))
      void run({ type: "issue.update", issue: i.id, patch: { state: closed(i) ? ticked[i.id] : "done" } })
    },
  }))
}

/** What he asked to be reminded of by now. */
function useDueReminders(route: Route) {
  const own = useDueToDos(route)
  const now = useClockAt(own.map((t) => t.remind_at))
  return own.filter((t) => !t.done && t.remind_at !== undefined && t.remind_at <= now)
}

function Today({ route, preview }: { route: Route; preview?: ReactNode }) {
  const work = useWork()
  const own = useDueToDos(route)
  const now = useClockAt(own.map((t) => t.remind_at))
  const due = own.filter((t) => !t.done && t.remind_at !== undefined && t.remind_at <= now)
  const { requests, calls, waiting } = useNeeds()
  const cards = useRequestRows(requests, route)
  const running = work.threads.filter((t) => (t.lost && t.state === "running") || atWork(work, t))
  const todos = own.filter((t) => !due.includes(t))
  const { paused } = useRemyState()
  const held = useHeld({ loading: work.loading, offline: work.offline, paused }, { asks: requests.map((r) => r.id), working: running.length, todos: todos.flatMap((t): [string, number][] => t.done || t.due === undefined ? [] : [[t.id, t.due]]) })
  return (
    <Home dayRight held={held} todos={todos} todoList={{ undated: matching(work.issues, "undated", undefined, true).length, open: (which) => route.go({ area: "home", page: "todos", todoFilter: which === "undated" ? which : undefined }) }} done={<Done route={route} />} preview={preview} judged go={(view) => route.go(view === "inbox" ? { area: "home", page: "needs" } : placeFor(view))} ask={<HomeAsk route={route} place="home" />}
      decided={requests.filter((r) => !r.closed).length + waiting + due.length} clear={!due.length && !requests.length && !calls && !held}
      decisions={<><Reminders due={due} />{held && (held.state !== "reading" || held.room?.asks.length) ? <HeldAsks held={held} /> : cards}</>}
      working={held?.room?.working ? <HeldWorking held={held} /> : running.length ? running.map((t) => (
        <div key={t.id} ref={outOfView}>
          <Row title={t.title} onPress={() => route.go(threadPlace(t))} lead={<Face agent={agentOf(work, t.agent)} size={26} className={t.lost ? undefined : "face-work"} />}
            about={<span className="block truncate">{t.lost ? statusOf(t) : <TextShimmer as="span" duration={2}>{statusOf(t) ?? "Working"}</TextShimmer>}</span>} end={t.started_at && !t.lost && <Since from={t.started_at} step={t.step} />} />
        </div>
      )) : null} />
  )
}

export function HomeArea({ route, preview, inbox, container }: { route: Route; preview?: ReactNode; /** Today's Inbox, when the Mail area is his Gmail. */ inbox?: ReactNode; container: HTMLElement | null }) {
  const place = useAreaPlace(route, "home")
  const openCode = useCallback(() => route.go({ area: "code", page: "local" }), [route])
  if (place.page === "chat" && place.id) return <ThreadView key={place.id} id={place.id} route={route} />
  if (place.page === "new") return <NewChat route={route} />
  if (place.page === "earlier") return <div className="flex h-full flex-col"><Chat openCode={openCode} /></div>
  if (place.page === "inbox" && inbox) return inbox
  if (place.page === "needs") return <NeedsPage route={route} />
  if (place.page === "todos") return <Issues todos route={route} container={container} />
  if (place.page === "did") return <DidView route={route} />
  return <Today route={route} preview={preview} />
}

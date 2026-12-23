import { AudioLines, BellDot, History, ListTodo, Search, SquarePen, Sun } from "lucide-react"
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react"
import { createPortal } from "react-dom"
import { Button } from "@/components/ui/button"
import { later } from "@/components/later"
import { Skeleton } from "@/components/ui/skeleton"
import { ComingUp } from "@/components/coming-up"
import { Fresh } from "@/components/stale"
import { InlineError } from "@/components/inline-error"
import { inboxItems } from "@/lib/inbox"
import { useMailFallback } from "@/lib/mail-fallback"
import { useRemyState } from "@/state"
import { Chat } from "@/views/chat"
import { TextShimmer } from "@/components/ui/text-shimmer"
import { Home, type OwnToDo } from "@/views/home"
import { Inbox } from "@/views/inbox"
import type { View } from "@/shell"
import { useRun, useStore, useWork } from "@/work/store"
import { closed, live, type IssueState } from "@/work/model"
import { isTask } from "@/work/from-core"
import { hasTime } from "@/lib/format"
import { Ask } from "./ask"
import { Issues, matching } from "./code/issues"
import { agentOf, Dot, Face, Since, useMinute } from "./bits"
import { useNeeds } from "./calls"
import { DidView, Done } from "./did"
import { Reminders, useClockAt } from "./reminders"
import { RequestCard } from "./request"
import { addDevice, issuePlace, threadPlace, useAreaPlace, type Place, type Route } from "./route"
import { Older, Side, SideGroup, SideItem, ThreadTree } from "./side"
import { ThreadView } from "./thread"

const PhoneCards = later(() => import("@/components/phone-cards").then((m) => m.PhoneCards))

export function HomeSide({ route }: { route: Route }) {
  const work = useWork()
  const place = useAreaPlace(route, "home")
  const state = useRemyState()
  useMailFallback()
  const { confirms, turns } = state
  const { requests, waiting } = useNeeds()
  const decided = requests.length + waiting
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
      <SideItem icon={Sun} label="Today" current={!place.page} onClick={() => route.go({ area: "home" })} />
      <SideItem icon={BellDot} label="Needs you" count={decided + inboxItems(state, true).needs} strong={decided + confirms.length > 0} current={place.page === "needs"} onClick={() => route.go({ area: "home", page: "needs" })} />
      <SideItem icon={ListTodo} label="To-dos" count={matching(work.issues, "mine", undefined, true).length} current={place.page === "todos"} onClick={() => route.go({ area: "home", page: "todos" })} />
      <SideItem icon={History} label="What Remy did" count={today} current={place.page === "did"} onClick={() => route.go({ area: "home", page: "did" })} />
      <SideGroup title="Chats" action={<span className="flex"><Button size="icon-xs" variant="ghost" aria-label="Find a chat" aria-pressed={finding} onClick={() => { setFinding(!finding); setQuery("") }}><Search /></Button><Button size="icon-xs" variant="ghost" aria-label="New chat" title="New chat (⌘N)" onClick={() => route.go({ area: "home", page: "new" })}><SquarePen /></Button></span>}>
        {finding && <input autoFocus type="search" aria-label="Find a chat" placeholder="Find a chat" value={query} onChange={(e) => setQuery(e.target.value)} onKeyDown={(e) => { if (e.key === "Escape") { setFinding(false); setQuery("") } if (e.key === "Enter" && chats[0]) route.go(threadPlace(chats[0])) }} className="mb-1 h-7 w-full rounded-lg bg-foreground/[0.05] px-2.5 text-body outline-none focus-visible:ring-2 focus-visible:ring-ring/50" />}
        <ThreadTree threads={chats} place={place} route={route} />
        {!q && <Older />}
        {turns.length > 0 && !q && <SideItem icon={AudioLines} label="Earlier chats" current={place.page === "earlier"} onClick={() => route.go({ area: "home", page: "earlier" })} />}
        {!chats.length && !work.loading && <p className="px-2.5 py-1 text-small text-sidebar-foreground/55">{q ? "No matches" : "No chats yet"}</p>}
      </SideGroup>
    </Side>
  )
}

function NewChat({ route }: { route: Route }) {
  const work = useWork()
  const active = work.threads.filter((t) => !t.parent && live(t.state)).slice(0, 5)
  return (
    <div className="flex h-full flex-col items-center overflow-y-auto px-6 pt-[13vh] pb-8">
      <div className="w-full max-w-[640px]">
        <h2 className="mb-4 text-center text-display font-semibold">What needs doing?</h2>
        <Ask place="new" autoFocus onStarted={(t) => route.go(threadPlace(t))} onAddDevice={() => route.go(addDevice)} />
        {active.length > 0 && <section aria-label="Working now" className="mt-8">
          <h3 className="mb-1 px-2.5 text-small font-semibold">Working now</h3>
          {active.map((t) => <button key={t.id} onClick={() => route.go(threadPlace(t))} className="flex h-9 w-full items-center gap-2.5 rounded-row px-2.5 text-left text-body outline-none hover:bg-muted/70 focus-visible:ring-2 focus-visible:ring-ring/50"><Face agent={agentOf(work, t.agent)} size={20} /><span className="min-w-0 shrink truncate font-medium">{t.title}</span><span className="min-w-0 flex-1 truncate text-small text-muted-foreground">{t.step}</span><Dot state={t.state!} /></button>)}
        </section>}
      </div>
    </div>
  )
}

function NeedsPage({ route }: { route: Route }) {
  const work = useWork()
  const { requests, calls, waiting } = useNeeds()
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
    <div className="@container/view h-full overflow-y-auto">
      <Inbox onChat={() => route.go(placeFor("chat"))} judged decided={requests.length + waiting} decisions={calls || requests.length || reading ? <>{calls && <PhoneCards />}{(requests.length > 0 || reading) && <div className="space-y-2.5 px-3 pb-1">{reading && (late ? <InlineError message="Couldn’t load what your bots asked for" onRetry={() => { setLate(false); source.reload?.() }} /> : <Skeleton className="h-[62px] rounded-row" />)}{requests.map((r) => <RequestCard key={r.id} request={r} route={route} />)}</div>}</> : undefined} />
    </div>
  )
}

/** Where a link from one of today's screens leads now. What they ask still goes to today's Chat, so its answer is there. With `mail`, his Gmail has the Mail area and what else waits for him is a page of Home. */
export const placeFor = (view: View, mail = false): Place => mail && view === "inbox" ? { area: "home", page: "inbox" } : ({ home: { area: "home" }, chat: { area: "home", page: "earlier" }, code: { area: "code" }, tasks: { area: "home", page: "todos" }, inbox: { area: "mail" }, mail: { area: "mail" }, activity: { area: "home", page: "did" }, memory: { area: "notes" }, calendar: { area: "calendar" }, bots: { area: "bots" }, contacts: { area: "contacts" }, devices: { area: "devices" }, settings: { area: "settings" } } satisfies Record<View, Place>)[view]

/** Whether there's room for a column beside Home. */
function useWide() {
  const ref = useRef<HTMLDivElement>(null)
  const [wide, setWide] = useState(false)
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const measure = () => setWide(el.clientWidth >= 1080)
    measure()
    const resized = new ResizeObserver(measure)
    resized.observe(el)
    return () => resized.disconnect()
  }, [])
  return { ref, wide }
}

/** Something shown in one of two places that keeps its state and the focus when it moves: `place` goes where it should be now. The focus is only put back within the commit that moved it, not when a hidden Home shows again. */
function useMovable(children: ReactNode) {
  const [{ host, ref }] = useState(() => {
    const host = document.createElement("div")
    host.className = "contents"
    let focused: HTMLElement | undefined
    return { host, ref: (el: HTMLDivElement | null) => {
      if (!el) {
        focused = host.contains(document.activeElement) ? document.activeElement as HTMLElement : undefined
        return queueMicrotask(() => { focused = undefined })
      }
      el.append(host)
      focused?.focus({ preventScroll: true })
    } }
  })
  return { place: <div ref={ref} className="contents" />, portal: createPortal(children, host) }
}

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

function Today({ route, preview }: { route: Route; preview?: ReactNode }) {
  const work = useWork()
  const own = useDueToDos(route)
  const now = useClockAt(own.map((t) => t.remind_at))
  const rings = (t: OwnToDo) => !t.done && t.remind_at !== undefined && t.remind_at <= now
  const { ref, wide } = useWide()
  const coming = useMovable(<Fresh parts={["suggestions"]}><ComingUp /></Fresh>)
  const { requests, waiting } = useNeeds()
  const running = work.threads.filter((t) => t.state === "running")
  return (
    <div ref={ref} data-wide={wide || undefined} className="home-wide"><div>
      <div className="@container/view min-w-0"><Home todos={own.filter((t) => !rings(t))} reminders={<Reminders due={own.filter(rings)} />} coming={wide ? null : coming.place} done={wide ? null : <Done route={route} narrow />} preview={preview} judged go={(view) => route.go(view === "inbox" ? { area: "home", page: "needs" } : placeFor(view))} ask={<Ask place="home" quiet onStarted={(t) => route.go(threadPlace(t))} onAddDevice={() => route.go(addDevice)} />}
        decided={requests.length + waiting}
        decisions={requests.length ? <div className="space-y-2 pb-1">{requests.map((r) => <RequestCard key={r.id} request={r} route={route} />)}</div> : null}
        working={running.length ? running.map((t) => (
          <button key={t.id} onClick={() => route.go(threadPlace(t))} className="flex w-full items-center gap-3 rounded-row px-3 py-1.5 text-left outline-none hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-ring/50">
            <Face agent={agentOf(work, t.agent)} size={26} className="face-work" />
            <span className="min-w-0 flex-1"><span className="block truncate text-body font-medium">{t.title}</span><TextShimmer as="span" duration={2} className="block truncate text-small">{t.step ?? "Working"}</TextShimmer></span>
            {t.started_at && <Since from={t.started_at} />}
          </button>
        )) : null} /></div>
      {wide && <aside aria-label="Coming up and Remy’s work" className="flex min-h-0 flex-col gap-5 overflow-y-auto pt-1 pr-4 pb-6">
        {coming.place}
        <Done route={route} />
      </aside>}
    </div>{coming.portal}</div>
  )
}

export function HomeArea({ route, preview, inbox, container }: { route: Route; preview?: ReactNode; /** Today's Inbox, when the Mail area is his Gmail. */ inbox?: ReactNode; container: HTMLElement | null }) {
  const place = useAreaPlace(route, "home")
  if (place.page === "chat" && place.id) return <ThreadView key={place.id} id={place.id} route={route} />
  if (place.page === "new") return <NewChat route={route} />
  if (place.page === "earlier") return <div className="flex h-full flex-col"><Chat openCode={() => route.go({ area: "code", page: "local" })} /></div>
  if (place.page === "inbox" && inbox) return inbox
  if (place.page === "needs") return <NeedsPage route={route} />
  if (place.page === "todos") return <Issues todos route={route} container={container} />
  if (place.page === "did") return <DidView route={route} />
  return <Today route={route} preview={preview} />
}

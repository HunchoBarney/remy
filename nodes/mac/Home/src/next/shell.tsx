import { Activity, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentProps, type ComponentType, type ReactNode } from "react"
import { animate, motion, useMotionValue, useReducedMotionConfig, useTransform } from "motion/react"
import { ChevronLeft, ChevronRight, PanelLeft } from "lucide-react"
import { toast } from "sonner"
import { FaceOnce } from "@/components/remy-mark"
import { NewKeys } from "@/components/new-button"
import { ConnectionProgress } from "@/components/connection-progress"
import { LiveCalls } from "@/components/live-calls"
import { DetailHost } from "@/components/details"
import { FeedbackDialog } from "@/components/feedback"
import { HomeDither } from "@/components/home-dither"
import { loadAfterHome } from "@/components/later"
import { PlanEvents } from "@/components/plan-sheet"
import { NewRows } from "@/components/row"
import { StaleNote } from "@/components/stale"
import { Button } from "@/components/ui/button"
import { InPlace } from "@/components/in-place"
import { retryableLazy, ViewBoundary } from "@/components/view-boundary"
import { useMailCheck } from "@/hooks/use-mail-check"
import { useMediaQuery } from "@/hooks/use-media-query"
import { toPage } from "@/lib/cursor"
import { useDither } from "@/lib/dither"
import { askNew } from "@/lib/ask-new"
import { MAIL_EVENT, openCompose, type MailHandOff } from "@/lib/mail"
import { viewRoom } from "@/lib/room"
import { spring } from "@/lib/motion"
import { cn } from "@/lib/utils"
import { useMinute } from "@/hooks/use-minute"
import type { RemyClient } from "@/bridge/client"
import { useClient, useRemyState } from "@/state"
import type { View } from "@/shell"
import { Inbox as TodayInbox } from "@/views/inbox"
import type { Work } from "@/work/model"
import { useRun, useStore, useWork } from "@/work/store"
import { Alerts } from "./alerts"
import { Bots, BotsSide, newBot } from "./bots"
import { Bar } from "./bar"
import { Issues } from "./code/issues"
import { boxAt } from "./code/goal/goals"
import { Divider, goalsWidth, SIDE } from "./code/goal/panes"
import { GoalSide } from "./code/goal/side"
import { IssueCard } from "./code/issue-card"
import { Origin } from "./code/origin"
import { carry, focusAsk } from "./ask"
import { Dock, latestChat, onScreen, type OpenMail, useAsked } from "./dock"
import { codeClient } from "@/bridge/code"
import { newContact } from "./contact-edit"
import { useGiving } from "./hand"
import { useKeptFrame } from "./frame"
import { HomeArea, HomeSide, placeFor, useDueToDos } from "./home"
import { areaInfo, areas, arrange, keptChoice, layoutChoice } from "./nav"
import { useNativeViews } from "./native"
import { Palette } from "./palette"
import { Rail } from "./rail"
import { addDevice, newChat, Route, threadPlace, useAreaPlace, usePlace, type Area, type Place } from "./route"
import { unstopped, useStoppedHere } from "./stop"
import { useOpenMicrophone } from "./talk"
import "./next.css"

const TodayCode = retryableLazy<ComponentProps<typeof import("@/views/code").CodeView>>(() => import("@/views/code").then((m) => ({ default: m.CodeView })))
const Create = retryableLazy<{ route: Route }>(() => import("./code/goal/page").then((m) => ({ default: m.Create })))
const Pulls = retryableLazy<{ route: Route }>(() => import("./code/pulls").then((m) => ({ default: m.Pulls })))
const CalendarView = retryableLazy<ComponentProps<typeof import("@/views/calendar").CalendarView>>(() => import("@/views/calendar").then((m) => ({ default: m.CalendarView })))
const People = retryableLazy<{ route: Route; container?: HTMLElement | null }>(() => import("./person").then((m) => ({ default: m.People })))
const NotesView = retryableLazy<ComponentProps<typeof import("@/views/notes").NotesView>>(() => import("@/views/notes").then((m) => ({ default: m.NotesView })))
const Devices = retryableLazy<{ route: Route }>(() => import("./device").then((m) => ({ default: m.Devices })))
const Settings = retryableLazy<{ route: Route }>(() => import("./settings").then((m) => ({ default: m.Settings })))

/** What the mail area brings: its sidebar, its view, what it has open, and how many wait for him. Until it is on, the area is today's Inbox. */
export interface MailSlot { Side: ComponentType; Main: ComponentType<{ active: () => boolean; folders: boolean } & MailHandOff>; useOn: () => boolean; useOpen: () => OpenMail | undefined; useWaiting: () => number }

/** Home, Needs you and every conversation show a call's own card, so the line under the bar is for the rest. */
const showsCalls = ({ area, page, id }: Place) => page === "chat" || (area === "code" && Boolean(id) && page !== "issues" && page !== "archived") || (area === "home" && (!page || page === "needs" || page === "earlier"))

/** The box a page has of its own. Where there is one, "Ask Remy" goes to it and no panel opens beside it. */
const ownBox = (work: Work, place: Place) => {
  const { area, page, id } = place
  return area === "code" ? boxAt(work, place) : page === "chat" && id ? "thread:" + id : area !== "home" ? undefined : page === "new" ? "new" : page ? undefined : "home"
}

/** Puts the cursor on the page he picked in search: in its own box, or on the page itself. */
const land = (work: Work, place: Place) => {
  const box = ownBox(work, place)
  toPage()
  if (box) focusAsk(box)
}

const sideChoice = keptChoice<boolean>("remy.side", true, (v): v is boolean => typeof v === "boolean")

function Code({ route, container, native }: { route: Route; container: HTMLElement | null; native: boolean }) {
  const place = useAreaPlace(route, "code")
  if (native && place.page === "local") return <TodayCode origin={(core) => <Origin core={core} route={route} />} />
  if (place.page === "issues") return <Issues route={route} container={container} />
  if (place.page === "pulls") return <Pulls route={route} />
  return <Create route={route} />
}

/** Today's Calendar, where one of his to-dos due today opens over it. */
function CalendarArea({ route, container }: { route: Route; container: HTMLElement | null }) {
  const { id } = useAreaPlace(route, "calendar")
  const todos = useDueToDos(route).map((t) => ({ ...t, onPress: () => route.go({ area: "calendar", id: t.id }) }))
  const run = useRun()
  const find = async (text: string) => {
    const started = await run({ type: "thread.start", text, agent: "remy" })
    return started?.id ? () => { if (route.read().area === "calendar") route.go({ area: "home", page: "chat", id: started.id! }) } : undefined
  }
  return <><CalendarView todos={todos} todosLoading={useWork().loading} onFind={find} /><IssueCard id={id} route={route} container={container} onClose={route.close} /></>
}

function NotesArea({ route }: { route: Route }) {
  const place = useAreaPlace(route, "notes")
  const target = useMemo(() => { const { page, id } = place; return page === "find" ? { id: "", query: id, tab: "notes" as const } : id ? { id, ...(page === "note" && { tab: "notes" as const }) } : page === "memory" ? { id: "", tab: "memory" as const } : undefined }, [place])
  return <NotesView canAddToDo entry={place} showingNote={route.showingNote} target={target} openCode={() => route.go({ area: "code", page: "local" })} />
}

/** The name of what is open, for the bar. Conversations carry their own title. */
function Title({ route }: { route: Route }) {
  const work = useWork()
  const place = usePlace(route)
  const page = place.area === "code" ? { issues: "Issues", pulls: "Pull requests" }[place.page ?? ""] ?? "" : place.area === "home" ? { needs: "Needs you", todos: "To-dos", did: "What Remy did", earlier: "Earlier chats", inbox: "Inbox" }[place.page ?? ""] ?? "" : place.area === "bots" ? (place.page === "chat" || work.agents.some((a) => a.id === place.id) ? "" : "Everyone") : place.area === "mail" ? "" : areaInfo(place.area).label
  if (place.area === "home" && !place.page) return <><h1 className="sr-only">Home</h1><StaleNote /></>
  return <h1 className="truncate text-body font-semibold">{page}</h1>
}

/** An area, redrawn every half minute while he is in it, as a "5m ago" is as old as the last redraw. */
function Timely({ of }: { of: () => ReactNode }) {
  useMinute()
  return of()
}

/** Makes each area's view when it is first asked for, and gives the same one after. */
function onceEach(make: (area: Area) => ReactNode) {
  const made = new Map<Area, ReactNode>()
  return (area: Area) => {
    if (!made.has(area)) made.set(area, make(area))
    return made.get(area)
  }
}

/** ⌘N is the New button of the area he is in, and a chat where there is none. */
function makeNew(route: Route, work: Work, client: RemyClient, mail: boolean) {
  const { area } = route.read(), { features, connection } = client.state
  if (area === "code") {
    const before = route.visit()
    route.go({ area })
    const visit = route.visit(), box = ownBox(work, route.read())
    if (box) focusAsk(box, () => before !== visit && route.visit() === visit)
    return
  }
  if (area === "bots") return route.go(newBot(work, route))
  if (area === "mail" && mail) return openCompose()
  if (area === "calendar") return askNew("event")
  if (area === "contacts" && work.contacts) return route.go(newContact)
  if (area === "notes") return askNew("note")
  if (area === "devices" && features.includes("devices.link")) return connection === "online" ? route.go(addDevice) : undefined
  route.go(newChat)
}

function useShellSidebar(route: Route, place: Place, native: boolean, mail: MailSlot | undefined, root: HTMLElement | null) {
  const wide = sideChoice.use()
  const goals = goalsWidth.use()
  const layout = layoutChoice.use()
  const narrow = useMediaQuery("(max-width: 940px)")
  const adjustable = !narrow && place.area === "code" && !["issues", "pulls", "local"].includes(place.page ?? "")
  const width = adjustable ? goals : SIDE
  const title = width - 122
  const [peek, setPeek] = useState(false)
  const reduce = Boolean(useReducedMotionConfig())
  const dither = useDither()
  // The areas follow the work themselves, so they are made once here, and one he left doesn't redraw behind the one he is in.
  const sides = useMemo<Partial<Record<Area, ReactNode>>>(() => ({ home: <Timely of={() => <HomeSide route={route} />} />, code: <Timely of={() => <GoalSide route={route} native={native} />} />, bots: <Timely of={() => <BotsSide route={route} />} />, ...(mail && { mail: <Timely of={() => <mail.Side />} /> }) }), [route, native, mail])
  const hasSide = Boolean(sides[place.area])
  const sideOpen = hasSide && (narrow ? peek : wide)
  useKeptFrame(root, place.area === "home" && !place.page, sideOpen, dither, Boolean(mail), layout)
  const toggleSide = useCallback(() => { if (narrow) setPeek((p) => !p); else sideChoice.set(!sideChoice.read()) }, [narrow])
  const [at, setAt] = useState(place)
  if (at !== place) { setAt(place); setPeek(false) }
  // Everything takes its final layout at once and slides there from where it was, so a page is never laid out again on the way. Another area just opens.
  const slide = useMotionValue(0)
  const was = useRef({ open: sideOpen, area: place.area, narrow })
  useLayoutEffect(() => {
    const before = was.current
    was.current = { open: sideOpen, area: place.area, narrow }
    if (before.open === sideOpen) return
    if (reduce || before.area !== place.area || before.narrow !== narrow) return slide.jump(0)
    slide.jump(slide.get() + (sideOpen ? -width : width))
    animate(slide, 0, spring)
  }, [sideOpen, place.area, narrow, reduce, slide, width])
  const sideX = useTransform(slide, (x) => (sideOpen ? x : x - width))
  const pageX = useTransform(slide, (x) => (narrow ? 0 : x))
  const titleX = useTransform(slide, (x) => (narrow ? 0 : (x * title) / width))
  return { adjustable, width, title, wide, narrow, peek, setPeek, dither, sides, hasSide, sideOpen, toggleSide, sideX, pageX, titleX }
}

function useShellCommands(route: Route, native: boolean, mail: MailSlot | undefined, toggleSide: () => void) {
  const client = useClient()
  const run = useRun()
  const store = useStore()
  const [palette, setPalette] = useState(false)
  const [dock, setDock] = useState(false)
  /** Goes to the page's own box, and from Today to his latest chat with what he had typed there. False where there is none. */
  const toBox = useCallback(() => {
    const current = store.read(), box = ownBox(current, route.read())
    if (!box) return false
    const chat = box === "home" && !current.syncing ? latestChat(current) : undefined
    const target = chat ? "thread:" + chat.id : box
    if (chat) {
      carry(client, box, target)
      route.go(threadPlace(chat))
    }
    focusAsk(target)
    return true
  }, [client, route, store])
  const stop = useCallback(() => {
    const confirm = store.source.stopping?.(), pressed = { code: codeClient.getSnapshot(), runs: client.state.runs }
    const stopped = Promise.allSettled([client.stopRun(), codeClient.send({ type: "stopAll" })])
    const shared = run({ type: "stop" })
    import("@/lib/stop-everything").then((m) => m.sayStopped(toast, client, codeClient, stopped, shared.then(async (answer) => {
      if (!answer) return undefined
      if (!answer.unreached && !store.read().offline) return { unsure: unstopped(store.read(), answer), away: [] }
      const [, tasks] = await stopped
      return m.leftElsewhere(store.read(), codeClient, pressed, tasks.status === "fulfilled" ? confirm : undefined)
    }))).catch(() => toast.error("Remy couldn’t confirm everything stopped"))
  }, [client, run, store])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!e.metaKey && !(e.ctrlKey && !native) || e.altKey || e.shiftKey || e.defaultPrevented || e.isComposing) return
      const inDialog = Boolean((e.target as Element | null)?.closest?.("[role=dialog]:not([data-state=closed]),[role=alertdialog]:not([data-state=closed])"))
      const { shown } = arrange(layoutChoice.read())
      const n = Number(e.key)
      const act = e.key === "k" ? () => setPalette((p) => !p) : inDialog ? undefined
        : e.ctrlKey && e.metaKey && e.code === "KeyS" ? toggleSide
        : e.key === "j" ? () => { if (!toBox()) setDock((d) => !d) }
        : e.key === "." ? stop
        : e.key === "n" ? () => makeNew(route, store.read(), client, Boolean(mail))
        : e.key === "," ? () => route.go({ area: "settings" })
        : e.key === "[" ? () => route.step(-1) : e.key === "]" ? () => route.step(1)
        : n >= 1 && shown[n - 1] ? () => route.enter(shown[n - 1].area) : undefined
      if (!act) return
      e.preventDefault()
      act()
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [client, mail, native, route, stop, store, toBox, toggleSide])
  return { palette, setPalette, dock, setDock, stop, toBox }
}

function useShellLinks(route: Route, mail: MailSlot | undefined) {
  const { link } = useRemyState()
  useEffect(() => {
    const find = (event: Event) => {
      event.preventDefault()
      const { detail } = event as CustomEvent<string | { id: string } | { fact: string }>
      route.go({ area: "notes", ...(typeof detail === "string" ? { page: "find", id: detail } : "fact" in detail ? { page: "fact", id: detail.fact } : { page: "note", id: detail.id }) })
    }
    window.addEventListener("remy:find-note", find)
    return () => window.removeEventListener("remy:find-note", find)
  }, [route])
  useEffect(() => {
    if (!mail) return
    const show = () => route.go({ area: "mail" })
    window.addEventListener(MAIL_EVENT, show)
    return () => window.removeEventListener(MAIL_EVENT, show)
  }, [mail, route])
  useEffect(() => {
    if (link?.error) toast(link.error === "unknown" ? "Remy couldn’t find that app" : link.error === "ambiguous" ? "More than one app matches " + (link.name ?? "that") : link.error === "unavailable" ? "Connecting apps isn’t available right now" : (link.name ?? "That app") + " isn’t available yet")
  }, [link])
}

export function NextShell({ native, mail: slot, dayPreview, route: given }: { native: boolean; mail?: MailSlot; dayPreview?: ReactNode; route?: Route }) {
  const client = useClient()
  const work = useWork()
  const store = useStore()
  const [route] = useState(() => given ?? new Route())
  const place = usePlace(route)
  const [root, setRoot] = useState<HTMLElement | null>(null)
  const [visited, setVisited] = useState<Area[]>([place.area])
  if (!visited.includes(place.area)) setVisited([...visited, place.area])
  const mail = slot?.useOn() ? slot : undefined
  const { adjustable, width, title, wide, narrow, peek, setPeek, dither, sides, hasSide, sideOpen, toggleSide, sideX, pageX, titleX } =
    useShellSidebar(route, place, native, mail, root)
  const { palette, setPalette, dock, setDock, stop, toBox } = useShellCommands(route, native, mail, toggleSide)
  const microphone = useOpenMicrophone(route)
  const openMail = useAsked(slot?.useOpen(), dock)
  const waiting = slot?.useWaiting() ?? 0
  const about = onScreen(place, work, openMail)
  const { Hand, to } = useGiving(route, about, dock, setDock)
  // On a page with its own box the panel stays away, and is back when he leaves.
  const panel = dock && !ownBox(work, place)
  const beside = useRef<HTMLElement>(null)
  useStoppedHere(codeClient)
  useNativeViews(native, route, place, Boolean(mail))
  const [feedback, setFeedback] = useState(false)
  useShellLinks(route, mail)

  // What he asked for in an area that never took it isn't made once he comes back
  useEffect(() => () => askNew(null), [place.area])

  useMailCheck()
  useEffect(loadAfterHome, [])

  useLayoutEffect(() => client.contacts.keep(work.contacts, store.source.photo), [client, store, work.contacts])
  // Someone he deleted leaves the saved People even if he never opens it
  useEffect(() => { if (work.contacts) void import("@/bridge/saved-people").then((m) => m.savedPeople(client), () => {}) }, [client, work.contacts])

  useEffect(() => {
    const onFocus = () => { client.checkConnections(); client.refreshFeed() }
    window.addEventListener("focus", onFocus)
    return () => window.removeEventListener("focus", onFocus)
  }, [client])

  const go = (view: View) => route.go(placeFor(view, Boolean(mail)))
  // Only Mail asks, which always has a sidebar. It doesn't change with the area, or going to another would redraw them all.
  const folders = wide && !narrow
  const views = useMemo(() => {
    const inbox = <div className="h-full overflow-y-auto"><TodayInbox onChat={() => route.go(placeFor("chat", Boolean(mail)))} /></div>
    const view = (area: Area) => {
      switch (area) {
        case "home": return <HomeArea route={route} preview={dayPreview} inbox={mail && inbox} container={root} />
        case "code": return <Code route={route} container={root} native={native} />
        case "bots": return <Bots route={route} container={root} />
        case "mail": return mail ? <mail.Main active={() => route.read().area === "mail"} folders={folders} Hand={Hand} /> : inbox
        case "calendar": return <CalendarArea route={route} container={root} />
        case "contacts": return <People route={route} container={root} />
        case "notes": return <NotesArea route={route} />
        case "devices": return <Devices route={route} />
        case "settings": return <div className="h-full overflow-y-auto"><Settings route={route} /></div>
      }
    }
    return onceEach((area) => <Timely of={() => view(area)} />)
  }, [route, mail, dayPreview, root, native, folders, Hand])
  return (
    <FaceOnce value><NewRows value={root}><NewKeys value>
    <Alerts route={route} />
    <div ref={setRoot} data-shell="next" data-area={place.area} className="relative isolate flex h-full min-h-0 flex-col bg-background text-foreground">
      {dither && <HomeDither palette={areaInfo(place.area).palette} />}
      {!native && <span className="pointer-events-none absolute top-5 left-4 z-20 flex gap-2" aria-hidden>{["#FF5F57", "#FEBC2E", "#28C840"].map((c) => <span key={c} className="size-3 rounded-full shadow-[inset_0_0_0_0.5px_rgb(0_0_0/0.12)]" style={{ background: c }} />)}</span>}
      <header className="flex h-[52px] shrink-0 select-none items-center gap-2 pr-3 pl-[84px]" onMouseDown={(e) => native && e.button === 0 && e.target === e.currentTarget && client.send({ type: "window.drag" })}>
        <Button variant="ghost" size="icon-sm" aria-label={sideOpen ? "Hide sidebar" : "Show sidebar"} aria-expanded={sideOpen} title="Sidebar (⌃⌘S)" disabled={!hasSide} onClick={toggleSide} className="text-muted-foreground"><PanelLeft /></Button>
        <Button variant="ghost" size="icon-sm" aria-label="Back" title="Back (⌘[)" onClick={() => route.step(-1)} className="text-muted-foreground"><ChevronLeft /></Button>
        <Button variant="ghost" size="icon-sm" aria-label="Forward" title="Forward (⌘])" onClick={() => route.step(1)} className="-ml-2 text-muted-foreground"><ChevronRight /></Button>
        <motion.div style={{ x: titleX, marginLeft: 4 + (sideOpen && !narrow ? title : 0) }} data-title className="pointer-events-none min-w-0 flex-1"><Title route={route} /></motion.div>
        <Bar route={route} microphone={!palette && microphone} search={() => setPalette(true)} stop={stop} dock={panel} setDock={(on) => { if (!on || !toBox()) setDock(on) }} />
      </header>
      <ConnectionProgress />
      {!showsCalls(place) && <LiveCalls view={place.page ?? place.area} />}
      <div className="flex min-h-0 flex-1">
        <Rail route={route} unread={{ mail: waiting }} />
        {hasSide && narrow && peek && <button aria-label="Close sidebar" className="absolute inset-0 z-10 bg-black/15" onClick={() => setPeek(false)} />}
        <div className={cn("shrink-0", narrow ? "absolute top-[52px] bottom-0 left-[72px] z-20" : "relative")} style={{ width: sideOpen && !narrow ? "var(--drag, " + width + "px)" : 0 }}>
          <div className="pointer-events-none absolute inset-y-0 left-0 [clip-path:inset(0_-40px_0_0)]" style={{ width: sideOpen && !narrow ? "100%" : width }}>
          <motion.div inert={!sideOpen} style={{ x: sideX }} className={cn("pointer-events-auto h-full", narrow && "rounded-r-xl bg-background", narrow && sideOpen && "shadow-xl")}>{visited.map((a) => sides[a] && <Activity key={a} mode={a === place.area ? "visible" : "hidden"}><InPlace><div className="h-full">{sides[a]}</div></InPlace></Activity>)}</motion.div>
          </div>
          {sideOpen && adjustable && <Divider left />}
        </div>
        <main className="relative mb-(--notice-room) min-w-0 flex-1 outline-none" style={{ clipPath: "inset(0 0 0 -" + width + "px)" }} data-page>
          <motion.div style={{ x: pageX }} className="absolute inset-0">
          {visited.map((a) => a === "code" && place.area !== "code" && route.last(a).page === "archived" ? null : (
            <Activity key={a} mode={a === place.area ? "visible" : "hidden"}>
              <InPlace>
                <div ref={viewRoom} className="group/view absolute inset-0 flex flex-col overflow-hidden [&>*]:min-h-0 [&>*]:flex-1" data-shell={a}>
                  <ViewBoundary><Suspense>{views(a)}</Suspense></ViewBoundary>
                </div>
              </InPlace>
            </Activity>
          ))}
          </motion.div>
        </main>
        {panel && <Dock ref={beside} route={route} about={about} to={to} close={() => setDock(false)} />}
      </div>
      <DetailHost container={root} go={go} uber prep />
      <PlanEvents />
      <FeedbackDialog open={feedback} onOpenChange={setFeedback} />
      <Palette microphone={palette && microphone} open={palette} onOpenChange={setPalette} route={route} stop={stop} dock={() => { if (toBox()) return; setDock(true); beside.current?.querySelector("textarea")?.focus() }} land={() => land(store.read(), route.read())} feedback={() => setFeedback(true)} />
    </div>
    </NewKeys></NewRows></FaceOnce>
  )
}
export { areas }

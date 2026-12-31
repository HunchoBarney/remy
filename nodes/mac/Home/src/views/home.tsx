import { motion, useReducedMotionConfig } from "motion/react"
import { AnimatePresence } from "@/components/in-place"
import { MovingRow } from "@/components/moving-row"
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react"
import { ArrowRight, Bell, Check, ChevronRight } from "lucide-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { Skeleton } from "@/components/ui/skeleton"
import { TextShimmer } from "@/components/ui/text-shimmer"
import { Composer } from "@/components/composer"
import { Section } from "@/components/cards"
import { NextEvent, useNextEvent } from "@/components/next-up"
import type { CounterProps } from "@/vendor/react-bits/Counter"
import { later } from "@/components/later"
import { needsEmail } from "@/components/needs-you"
import { HomeStream } from "./home-stream"
import { WeatherChip } from "@/components/weather"
import { WhoopDay } from "@/components/whoop"
import { SourceIcon } from "@/components/source-icon"
import { RemyMark } from "@/components/remy-mark"
import { useMediaQuery } from "@/hooks/use-media-query"
import { Fresh, StaleLine } from "@/components/stale"
import { HeldToDo, type Held } from "@/components/held"
import { PressRow, RowActions } from "@/components/press-row"
import { All, useNewRows } from "@/components/row"
import { Prose } from "@/components/prose"
import type { RemyState } from "@/bridge/client"
import type { ActivityItem, CalEvent, Task } from "@/bridge/types"
import { clock as timeOf, whenOf, whenRange } from "@/lib/format"
import { dueText, nextToDos, openTasksOn, undatedCount } from "@/lib/todos"
import { clock as currentTime } from "@/lib/clock"
import { dayWindow, leaveFor } from "@/lib/day-strip"
import { declined, timelineEvents } from "@/lib/calendar-adapt"
import { dayColumns } from "@/lib/day-columns"
import { openDetail } from "@/lib/detail"
import { useClient, useRemyState } from "@/state"
import { appear } from "@/lib/motion"
import { stillWhileResizing } from "@/lib/resizing"
import { room, workRoom } from "@/lib/room"
import { cn } from "@/lib/utils"
import type { View } from "@/shell"
import "./home.css"

const homeRoom = room(791)
const workList = (el: HTMLElement | null) => {
  const offs = [workRoom(el), stillWhileResizing(el)]
  return () => offs.forEach((off) => off?.())
}

const Counter = later<CounterProps & { value: number }>(() => import("@/vendor/react-bits/Counter").then((m) => m.default), ({ value }) => value)

export function useUndo() {
  const client = useClient()
  return async (item: ActivityItem) => {
    if (await client.undo(item.id, item.run)) toast(`Undid “${item.text}”`, { description: item.app })
  }
}

/** A to-do of his own that the shell lists among other apps' tasks, with what pressing and ticking it do. With no due day, `due` is when he is reminded. */
export type OwnToDo = Pick<Task, "id" | "title" | "due" | "due_all_day" | "done"> & { remind_at?: number; onPress: () => void; onToggle: () => void }

function TaskRow({ t, source, onToggle, onPress }: { t: Omit<OwnToDo, "onPress" | "onToggle">; source: string; onToggle: () => void; onPress?: () => void }) {
  const due = dueText(t, currentTime())
  return (
    <PressRow label={`${t.title}, ${due.overdue ? "overdue" : `due ${due.text}`}`} {...(onPress ? { onPress } : { detail: { kind: "task" as const, id: t.id } })} className="items-center py-1.5">
      <RowActions>
        <button aria-label={`Complete ${t.title}`} aria-pressed={t.done} onClick={onToggle} className={cn("grid size-[18px] shrink-0 place-items-center rounded-full border-[1.5px] transition-[background-color,border-color,transform] active:scale-90 focus-visible:ring-2 focus-visible:ring-ring/60 focus-visible:outline-none", t.done ? "border-lime-600 bg-lime-600" : "border-faint hover:border-lime-600")}>
          <Check className={cn("size-2.5 text-white transition-opacity", t.done ? "opacity-100" : "opacity-0")} strokeWidth={3} />
        </button>
      </RowActions>
      <span className={cn("min-w-0 flex-1 truncate text-body", t.done && "text-muted-foreground line-through decoration-faint")}>{t.title}</span>
      {t.remind_at !== undefined && !t.done && <Bell role="img" aria-label={`Reminder ${whenOf(t.remind_at, currentTime())}`} className="size-3.5 shrink-0 text-muted-foreground" />}
      <SourceIcon source={source} mac="Reminders" className="size-3.5 opacity-70" />
      <span className={cn("min-w-[58px] shrink-0 text-right text-small whitespace-nowrap tabular", due.overdue ? "text-coral" : "text-muted-foreground")}>{due.text}</span>
    </PressRow>
  )
}

/** The next three to-dos with a due date, overdue first, whether or not any is due today. With `own`, those are listed too, and so is every other one due today, up to `limit` rows. One checked off here stays, struck through, so it can be unchecked. */
type TodoList = { undated: number; open: (which: "all" | "undated") => void }

function ToDo({ go, own, held, todoList, limit = Infinity }: { go: (view: View) => void; own?: OwnToDo[]; held?: Held | null; todoList?: TodoList; limit?: number }) {
  const client = useClient()
  const { tasks, connection, macFresh, errors } = useRemyState()
  const [checked, setChecked] = useState<string[]>([])
  const lists = new Map((tasks?.lists ?? []).map((l) => [l.id, l]))
  const { rows: theirs, open } = nextToDos(tasks?.tasks ?? [], checked, own && currentTime())
  const toggle = (t: Task) => {
    if (!t.done) setChecked((c) => [...c, t.id])
    client.completeTask(t.id, !t.done)
  }
  const all = [
    ...theirs.map((t) => ({ t, source: lists.get(t.list)?.source ?? "remy", live: macFresh.tasks && lists.get(t.list)?.source === "mac", onToggle: () => toggle(t), onPress: undefined, held: undefined })),
    ...(own ?? []).map((t) => ({ t, source: "remy", live: true, onToggle: t.onToggle, onPress: t.onPress, held: undefined })),
    ...(held?.room?.todos ?? []).map(([id, due]) => ({ t: { id, due, title: "", due_all_day: true, done: false }, source: "remy", live: false, onToggle: () => {}, onPress: () => {}, held: held! })),
  ].sort((a, b) => a.t.due! - b.t.due!)
  let room = limit
  const rows = all.filter(({ t }) => t.done || room-- > 0)
  const total = open + (own?.filter((t) => !t.done).length ?? 0)
  const later = total - rows.filter(({ t, held }) => !t.done && !held).length
  const undated = todoList?.undated ?? undatedCount(tasks?.tasks ?? [])
  const surface = useNewRows()
  const openAll = todoList?.open ?? ((which: "all" | "undated") => { openTasksOn(client, which); go("tasks") })
  const more = surface ? <All onClick={() => openAll("all")}>{later > 0 ? `${later} more` : "All"}</All> : (
    <div data-live className="flex items-center text-muted-foreground">
      {undated > 0 && <Button size="xs" variant="ghost" className="rounded-full" onClick={() => openAll("undated")}>No date <span className="tabular">{undated}</span></Button>}
      <Button size="xs" variant="ghost" className="rounded-full" onClick={() => openAll("all")}>{later > 0 ? <><span className="tabular">{later}</span> more</> : "All tasks"} <ArrowRight /></Button>
    </div>
  )
  const wrap = cn("day-todos mt-2 max-h-[38%] min-h-0 overflow-y-auto border-t pt-2", !surface && "-mx-3")
  const unknown = held?.state === "reading" && !held.room
  if (unknown || (!tasks && !own?.length && !rows.length && !undated)) return !unknown && (connection === "offline" || errors["load-tasks"]) ? null : <div className={wrap}><Section plain title="To do"><div className="space-y-1 px-3">{[0, 1].map((i) => <Skeleton key={i} className="h-8 rounded-row" />)}</div></Section></div>
  if (!rows.length && !undated) return null
  return (
    <div className={wrap}>
      <Section plain title="To do" action={more}>
        {rows.length > 0 && (
          <ul aria-label={`Next ${total - later} of ${total} to-dos with a due date`}>
            <AnimatePresence initial={false}>
              {rows.map(({ t, live, held, ...row }) => (
                <MovingRow as="li" key={(row.onPress ? "issue:" : "task:") + t.id} data-live={live || undefined}>
                  {held ? <HeldToDo held={held} /> : <TaskRow t={t} {...row} />}
                </MovingRow>
              ))}
            </AnimatePresence>
          </ul>
        )}
        {surface && undated > 0 && <button data-live onClick={() => openAll("undated")} className="flex h-6 items-center rounded text-small text-muted-foreground tabular outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60">{undated} with no date</button>}
      </Section>
    </div>
  )
}

function AnswerPeek({ go }: { go: (view: View) => void }) {
  const { turns, voice } = useRemyState()
  const last = turns[turns.length - 1]
  const fresh = last && last.who === "remy" && currentTime() - last.at < 3 * 60_000
  const thinking = voice.state === "thinking"
  return (
    <AnimatePresence initial={false}>
      {(thinking || fresh) && (
        <motion.div key="peek" initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: "auto" }} exit={{ opacity: 0, height: 0 }} transition={appear} className="overflow-hidden">
          <PressRow label="Open chat" onPress={() => go("chat")} className="mt-2 items-center bg-muted/50">
            <RemyMark size={18} blink={false} className="shrink-0" />
            <div className="min-w-0 flex-1 text-body">{thinking ? <TextShimmer as="span" duration={1.6}>Thinking</TextShimmer> : <div inert className="max-h-[92px] overflow-hidden mask-[linear-gradient(#000_68px,transparent_92px)]"><Prose text={last.markdown ?? last.text} /></div>}</div>
            {!thinking && <ArrowRight className="size-3.5 shrink-0 text-muted-foreground" />}
          </PressRow>
        </motion.div>
      )}
    </AnimatePresence>
  )
}

function Starters({ go }: { go: (view: View) => void }) {
  const client = useClient()
  const { loaded, paused, turns, composerDraft, feed, confirms, runs, suggestions, connection, appOnly } = useRemyState()
  if (appOnly || !loaded.node || paused || connection === "offline" || turns.length || composerDraft || feed.length || confirms.length || runs.length || suggestions.length) return null
  return (
    <section aria-label="Try Remy" className="mt-1 flex flex-wrap gap-1">
      {["What's due this week?", "Help me plan tomorrow"].map(text => (
        <Button key={text} variant="ghost" size="xs" className="rounded-full text-muted-foreground" onClick={() => { client.setComposerDraft(text); go("chat") }}>{text}</Button>
      ))}
    </section>
  )
}

function useDay() {
  const { confirms, agenda, loaded, apps, calendar, connection, travel, feed, stale, settings } = useRemyState()
  const next = useNextEvent()
  const hidden = new Set(calendar?.calendars.filter((c) => !c.shown).map((c) => c.id))
  const visible = agenda.filter((item) => !item.calendar || !hidden.has(item.calendar))
  const connected = apps.some((a) => a.status === "connected")
  const needsConnect = connection !== "offline" && loaded.apps && stale.apps === undefined && !connected && confirms.length === 0 && feed.length === 0
  const { minutes, departure, until } = dayWindow(next.ready && calendar?.incomplete?.length === 0 ? next.left : [], travel, next.now)
  return { agenda: visible, needsConnect, needsEmail: loaded.apps && needsEmail(settings, apps), next, minutes, departure, until }
}

const HOUR_PX = 44
/** How tall the dot on the line at now is. */
const NOW_PX = 8
const HOUR = 3_600_000
/** An event's block taller than this says its time under its name. */
const TIME_PX = 34
/** The room the next event's two lines take over the hours. */
const NEXT_PX = 48
/** The least height of an event's block, however short it is. */
const LEAST_PX = 22
/** Today's events in columns. One that starts just before the hours end is drawn a little earlier to fit, so it takes its column from there. */
const blocksUntil = (timed: CalEvent[], hoursEnd: number) => dayColumns(timed, undefined, (e) => ({ start: Math.min(e.start, hoursEnd - LEAST_PX / HOUR_PX * HOUR), end: e.end }))
/** How long the hours stay where he scrolled them before they follow now again. */
const HELD = 15 * 60_000

/** Whether today's hours already say what this event is and when: long and wide enough for its name and time, and near enough to now to be in view. */
export function inHours(event: CalEvent | undefined, { calendar, agenda }: Pick<RemyState, "calendar" | "agenda">, now: number) {
  const from = new Date(now).setHours(0, 0, 0, 0), to = new Date(now).setHours(24, 0, 0, 0)
  if (!event || (Math.min(event.end, to) - Math.max(event.start, from)) / HOUR * HOUR_PX - 2 <= TIME_PX || event.start - now > 6 * HOUR) return false
  const timed = timelineEvents(calendar, agenda, from, to).filter((e) => !e.all_day).sort((a, b) => a.start - b.start)
  const blocks = blocksUntil(timed, from + timelineHours(timed, from, now).last * HOUR)
  return blocks.some((b) => b.kind === "event" && b.e.id === event.id && b.columns < 3)
}

/** The hours the day timeline spans: 7 AM to 11 PM, widened to the whole hour of now and of any event that starts earlier or ends later. A day the clocks change has 23 or 25 of them. */
export function timelineHours(timed: Pick<CalEvent, "start" | "end">[], dayStart: number, now?: number) {
  const length = (new Date(dayStart).setHours(24, 0, 0, 0) - dayStart) / HOUR
  const hour = (ms: number) => Math.min(length, Math.max(0, (ms - dayStart) / HOUR))
  const shown = now === undefined ? timed : [...timed, { start: now, end: now }]
  return {
    first: Math.min(7, ...shown.map((e) => Math.floor(hour(e.start)))),
    last: Math.max(23, ...shown.map((e) => Math.ceil(hour(e.end)))),
  }
}

/** Today's hours, midnight to midnight at most, with each event placed at its time and a line at now. An event that began before today or goes on after it is cut square there. Calendar keeps such an event in its all-day row instead. */
export function DayTimeline() {
  const { calendar, agenda, loaded, travel } = useRemyState()
  const scroller = useRef<HTMLDivElement>(null)
  const moved = useRef(-Infinity)
  const now = currentTime()
  const start = new Date(now); start.setHours(0, 0, 0, 0)
  const tomorrow = new Date(start); tomorrow.setDate(tomorrow.getDate() + 1)
  const end = tomorrow.getTime()
  const colors = new Map((calendar?.calendars ?? []).map((c) => [c.id, c.color]))
  const events = timelineEvents(calendar, agenda, start.getTime(), end)
  const allDay = events.filter((e) => e.all_day)
  const timed = events.filter((e) => !e.all_day).sort((a, b) => a.start - b.start)
  const needed = timelineHours(timed, start.getTime(), now)
  // Noon, not midnight, says how far the hours moved: a day the clocks change has an hour more or less before it.
  const noon = (new Date(start).setHours(12) - start.getTime()) / HOUR
  const drawn = useRef({ ...needed, noon })
  // While his place is held no hour goes away, so there is always room to keep it.
  const held = now - moved.current < HELD
  const first = held ? Math.min(needed.first, drawn.current.first) : needed.first
  const last = held ? Math.min((end - start.getTime()) / HOUR, Math.max(needed.last, drawn.current.last)) : needed.last
  const midnight = start.getTime()
  const interval = Math.floor(now / HELD)
  const y = useCallback((ms: number) => ((Math.min(end, Math.max(midnight, ms)) - midnight) / HOUR - first) * HOUR_PX, [end, midnight, first])
  const hoursPx = (last - first) * HOUR_PX
  /** Where a block goes. A short one just before midnight moves up to stay inside the day. */
  const place = (from: number, to: number) => {
    const top = Math.min(y(from), hoursPx - LEAST_PX)
    return { top, height: Math.max(LEAST_PX, y(to) - top - (to > end ? 0 : 2)) }
  }
  const blocks = blocksUntil(timed, start.getTime() + last * HOUR)
  const [more, setMore] = useState<string | null>(null)
  const col = (column: number, columns: number) => ({ left: `calc(44px + (100% - 48px) * ${column / columns})`, width: `calc((100% - 48px) / ${columns} - 2px)` })
  useLayoutEffect(() => {
    if (held && scroller.current) scroller.current.scrollTop += (noon - first - drawn.current.noon + drawn.current.first) * HOUR_PX
    drawn.current = { first, last, noon }
  }, [held, first, last, noon])
  useEffect(() => {
    const el = scroller.current
    if (!el) return
    const position = () => {
      if (currentTime() - moved.current < HELD) return
      // The hours start higher when the next event takes less room or none, so more of them shows above now and none of them moves.
      const next = el.closest(".day-column")?.querySelector(".day-next")
      const over = next ? el.getBoundingClientRect().top - next.getBoundingClientRect().top : NEXT_PX
      el.scrollTop = Math.max(0, y(currentTime()) - 19 - Math.max(0, NEXT_PX - over))
    }
    position()
    const resize = new ResizeObserver(position)
    resize.observe(el)
    const byHand = ["wheel", "touchmove", "pointerdown", "keydown"], mark = () => { moved.current = currentTime() }
    for (const name of byHand) el.addEventListener(name, mark, { passive: true })
    return () => { resize.disconnect(); for (const name of byHand) el.removeEventListener(name, mark) }
  }, [y, interval])
  return (
    <div className="day-grid flex min-h-0 flex-1 flex-col">
      {allDay.length > 0 && (
        <div className="mb-2 max-h-[88px] shrink-0 space-y-1 overflow-y-auto pl-11" aria-label="All day">
          {allDay.map((e) => (
            <PressRow key={e.id} label={e.title} detail={{ kind: "event", id: e.id }} className="px-2 py-1 text-small font-medium" style={{ background: `color-mix(in oklab, ${colors.get(e.calendar) ?? "#507EEC"} 14%, transparent)` }}><span className="min-w-0 flex-1 truncate" title={e.title}>{e.title}</span></PressRow>
          ))}
        </div>
      )}
      <div ref={scroller} className="relative min-h-0 flex-1 overflow-y-auto" role="region" aria-label="Today" tabIndex={0}>
        <div className="relative" style={{ height: hoursPx }}>
          {Array.from({ length: last - first }, (_, i) => (
            <div key={i} className="absolute inset-x-0 flex items-start" style={{ top: i * HOUR_PX }}>
              <span className="-mt-[7px] w-[44px] shrink-0 pr-1 text-right text-small whitespace-nowrap text-faint tabular">{i === 0 ? "" : new Date(start.getTime() + (first + i) * 3_600_000).toLocaleTimeString("en-US", { hour: "numeric" })}</span>
              <span className="h-px flex-1 bg-border/70" />
            </div>
          ))}
          {!loaded.node && !calendar?.events.length && <Skeleton className="absolute right-1 left-11 h-16 rounded-row" style={{ top: y(now) }} />}
          {blocks.map((block) => {
            if (block.kind === "more") {
              return (
                <Popover key={block.id} open={more === block.id} onOpenChange={(open) => setMore(open ? block.id : null)}>
                  <PopoverTrigger asChild>
                    <button data-live aria-label={`${block.events.length} more meetings`} className="absolute grid place-items-center rounded-[6px] border border-dashed bg-background/80 text-small font-medium text-muted-foreground tabular outline-none transition-colors hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring/50" style={{ ...place(block.start, block.end), ...col(block.column, block.columns) }}>
                      +{block.events.length}
                    </button>
                  </PopoverTrigger>
                  <PopoverContent data-live align="start" side="right" aria-label="More meetings" className="max-h-(--radix-popover-content-available-height) w-64 gap-0 overflow-y-auto p-1.5 motion-reduce:animate-none">
                    {block.events.map((e) => (
                      <PressRow key={e.id} label={`${e.title} at ${whenOf(e.start, now)}`} onPress={() => { setMore(null); openDetail({ kind: "event", id: e.id }) }} className="items-center gap-2 px-2 py-1.5">
                        <span className="size-2 shrink-0 rounded-full" style={{ background: colors.get(e.calendar) ?? "#507EEC" }} />
                        <span className="min-w-0 flex-1 truncate text-small" title={e.title}>{e.title}</span>
                        <span className="shrink-0 text-small text-muted-foreground tabular">{whenOf(e.start, now)}</span>
                      </PressRow>
                    ))}
                  </PopoverContent>
                </Popover>
              )
            }
            const { e } = block
            const color = colors.get(e.calendar) ?? "#507EEC"
            const { top, height } = place(e.start, e.end)
            const began = e.start < start.getTime(), goesOn = e.end > end
            const when = began || goesOn ? whenRange(e.start, e.end, now) : timeOf(e.start)
            const past = e.end < now
            const no = declined(e)
            const leave = no ? undefined : leaveFor(e, travel[e.id], now)
            return (
              <PressRow
                key={e.id}
                label={(began || goesOn ? `${e.title}, ${when}` : `${e.title} at ${when}`) + (no ? ", declined" : "")}
                detail={{ kind: "event", id: e.id }}
                className={cn("absolute flex-col gap-0 overflow-hidden px-2 py-1 hover:brightness-[0.98]", no ? "border border-dashed border-muted-foreground/50 text-muted-foreground" : "border-l-[3px]", past && "text-muted-foreground")}
                style={{ top, height, ...col(block.column, block.columns), borderRadius: `${began ? "0 0" : "6px 6px"} ${goesOn ? "0 0" : "6px 6px"}`, ...(no ? { background: "var(--background)" } : { background: `color-mix(in oklab, ${color} 13%, var(--background))`, borderLeftColor: color }) }}
              >
                <span className={cn("w-full truncate text-small font-medium", no && "line-through")} title={e.title}>{e.title}</span>
                {height > TIME_PX && <span className="w-full truncate text-small text-muted-foreground tabular">{when}{e.place ? ` · ${e.place}` : ""}</span>}
                {leave && height >= 54 && <span className="w-full truncate text-small tabular">Leave {timeOf(leave.at)}{leave.travel && ` · ${leave.travel}`}</span>}
              </PressRow>
            )
          })}
          <div className="pointer-events-none absolute right-0 left-9 flex items-center" style={{ top: Math.min(y(now), hoursPx - NOW_PX) }} aria-hidden>
            <span className="size-2 -translate-x-1 rounded-full bg-coral" />
            <span className="h-[1.5px] flex-1 bg-coral" />
          </div>
        </div>
      </div>
    </div>
  )
}

/** `dayRight` puts his day in a column on the right, under its date and weather, with what needs him first. */
export function Home({ go, preview, ask, clear, decisions, decided, working, done, todos, todoList, held, judged, dayRight }: { go: (view: View) => void; dayRight?: boolean; /** The space the core's rows keep until it is read. */ held?: Held | null; todos?: OwnToDo[]; todoList?: TodoList; preview?: ReactNode; ask?: ReactNode; /** Whether `decisions` has nothing in it. */ clear?: boolean; decisions?: ReactNode; decided?: number; working?: ReactNode; done?: ReactNode; judged?: boolean }) {
  const { needsConnect, needsEmail, agenda, next, minutes, departure, until } = useDay()
  const state = useRemyState()
  const compact = useMediaQuery("(max-height: 600px)")
  const reduce = useReducedMotionConfig()
  const at = new Date(next.now)
  const date = (
    <header className="day-strip">
      <button className="day-date" onClick={() => go("calendar")} aria-label={`Open Calendar, ${at.toLocaleDateString("en-US", { dateStyle: "full" })}`}>
        <span>{at.toLocaleDateString("en-US", { weekday: "long" })} · {timeOf(next.now)}</span>
        <span>{at.toLocaleDateString("en-US", { month: "long", day: "numeric" })} <ChevronRight size={16} /></span>
      </button>
      <div className="day-conditions">
        <WeatherChip agenda={agenda} departure={departure} now={next.now} small={dayRight} />
        {preview}
      </div>
    </header>
  )
  const day = (
    <aside aria-label="Your day" data-clear={dayRight || undefined} className="day-column">
      {dayRight && date}
      <WhoopDay />
      {!dayRight && <StaleLine parts={["calendar"]} />}
      <Fresh parts={["calendar"]}>
        <div className="day-next">
          <NextEvent next={next} hours={dayRight && inHours(next.event, state, next.now)} />
          {!dayRight && minutes !== undefined && minutes > 15 && (
            <div className="day-gap">
              <span>{reduce ? minutes : <Counter value={minutes} fontSize={13} fontWeight={550} tabular intro={false} duration={0.18} bounce={0} motionBlur={false} stagger={0} padding={0} gap={0} fade={0} />}<span className="truncate" title={until}>min until {until}</span></span>
              {next.event?.prep?.length ? (
                <Popover>
                  <PopoverTrigger asChild><button aria-label="Meeting prep" className="flex items-center gap-1 text-event-blue-strong underline-offset-2 hover:underline">Prep <ChevronRight size={13} /></button></PopoverTrigger>
                  <PopoverContent align="end" className="max-w-[calc(100vw-24px)] motion-reduce:animate-none" aria-label="Meeting prep">
                    <h2 className="font-medium wrap-anywhere">{next.event.title}</h2>
                    {next.event.prep.map((item, i) => <p key={i} className="text-body wrap-anywhere">{item.title}{item.meta && <span className="block text-small text-muted-foreground">{item.meta}</span>}</p>)}
                  </PopoverContent>
                </Popover>
              ) : null}
            </div>
          )}
        </div>
        <DayTimeline />
      </Fresh>
      {!dayRight && <StaleLine parts={["tasks"]} />}
      <Fresh parts={["tasks"]}><ToDo go={go} own={todos} held={held} todoList={todoList} limit={dayRight ? (compact ? 3 : 5) : undefined} /></Fresh>
    </aside>
  )
  const work = (
    <div ref={workList} data-above-notices className="group/home day-work">
      <div className="day-ask">
        {ask ?? <><Composer />
        <AnswerPeek go={go} />
        <Starters go={go} /></>}
      </div>
      <HomeStream needsConnect={needsConnect} needsEmail={needsEmail} go={go} limit={compact ? 1 : 2} clear={clear} decisions={decisions} decided={decided} working={working} done={done} held={held} judged={judged} />
    </div>
  )
  return <div ref={homeRoom} data-home data-day={dayRight ? "right" : undefined}>{dayRight ? <>{work}{day}</> : <>{date}{day}{work}</>}</div>
}

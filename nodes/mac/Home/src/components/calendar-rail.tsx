import { useState } from "react"
import { Car, Check, Layers, Search, Video } from "lucide-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Skeleton } from "@/components/ui/skeleton"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { atTime, clock as timeOf, leaveTime, until, whenOf } from "@/lib/format"
import { clock } from "@/lib/clock"
import { calendarAdd, focusGaps, href, todaySchedule } from "@/lib/calendar-adapt"
import { pickCalendar } from "@/lib/card-apply"
import { cn } from "@/lib/utils"
import { useClient, useRemyState } from "@/state"
import { PressRow, RowActions } from "./press-row"
import { SourceIcon } from "./source-icon"
import { InlineError } from "./inline-error"
import { useNextEvent } from "./next-up"
import type { OwnToDo } from "@/views/home"
import { useWords } from "@/hooks/use-words"

const MIN = 60_000
const span = (a: number, b: number) => {
  const m = Math.round((b - a) / MIN)
  return m >= 60 ? `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ""}` : `${m} min`
}

function Heading({ children, action }: { children: string; action?: React.ReactNode }) {
  return (
    <div className="flex h-7 items-center justify-between px-3">
      <h3 className="text-small font-medium text-muted-foreground">{children}</h3>
      {action}
    </div>
  )
}

type CalendarRailProps = { todos?: OwnToDo[]; todosLoading?: boolean; /** Asks in a chat of its own, and gives what opens it, or nothing when it didn't start. */ onFind?: (text: string) => Promise<(() => void) | undefined> }

function FindTime({ onFind }: Pick<CalendarRailProps, "onFind">) {
  const client = useClient()
  const { connection } = useRemyState()
  const [ask = "", setAsk] = useWords<string>("find-time")
  const [open, setOpen] = useState(false)
  const [finding, setFinding] = useState(false)
  const find = async () => {
    if (!ask.trim() || finding || connection !== "online") return
    const text = `Find a time for ${ask.trim()}`
    if (onFind) {
      setFinding(true)
      const show = await onFind(text)
      setFinding(false)
      if (!show) return
      setOpen(false)
      setAsk(undefined)
      return show()
    }
    client.ask(text)
    toast("Finding a time")
    setAsk(undefined)
  }
  return (
    <section aria-label="Find a time" className="px-3">
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <Button size="sm" variant="outline" className="w-full justify-start gap-2 rounded-full text-muted-foreground"><Search /> Find a time</Button>
        </PopoverTrigger>
        <PopoverContent align="start" className="w-72 p-3">
          <form className="flex gap-1.5" onSubmit={(e) => { e.preventDefault(); void find() }}>
            <Input autoFocus value={ask} readOnly={finding} onChange={(e) => setAsk(e.target.value || undefined)} placeholder="30 min with Jordan this week" className="h-8 text-body" />
            <Button variant="primary" type="submit" size="sm" className="rounded-full px-3" disabled={!ask.trim() || finding || connection !== "online"}>Find</Button>
          </form>
          {connection !== "online" && <p role="status" className="mt-2 text-small text-muted-foreground">Offline. Find needs a connection.</p>}
        </PopoverContent>
      </Popover>
    </section>
  )
}

export function CalendarRail({ todos, todosLoading, onFind }: CalendarRailProps) {
  const client = useClient()
  const { tasks, connection, loaded, errors, writing, settings } = useRemyState()
  const schedule = useNextEvent()
  const { ready, now, sources } = schedule
  const next = ready || connection === "offline" ? schedule.event : undefined
  const gaps = focusGaps(schedule)
  const calendar = pickCalendar(sources)
  const destination = calendar && (calendar.id !== "remy" || calendar.manual) && [calendar.name, calendar.account].filter(Boolean).join(" · ")
  const end = new Date(now); end.setHours(23, 59, 59, 999)
  const lists = new Map((tasks?.lists ?? []).map((l) => [l.id, l]))
  const due = [
    ...(tasks?.tasks ?? []).map((t) => ({ ...t, key: "task:" + t.id, source: lists.get(t.list)?.source ?? "remy", opens: { detail: { kind: "task" as const, id: t.id } }, complete: () => client.completeTask(t.id, true) })),
    ...(todos ?? []).map((t) => ({ ...t, key: "issue:" + t.id, source: "remy", opens: { onPress: t.onPress, morph: "issue-" + t.id }, complete: t.onToggle })),
  ].filter((t) => !t.done && t.due !== undefined && t.due <= end.getTime()).sort((a, b) => a.due! - b.due!)
  const late = due.filter((t) => t.due! < new Date(now).setHours(0, 0, 0, 0)).length
  const rows = todos ? [...due.slice(0, Math.min(late, Math.max(0, 5 - (due.length - late)))), ...due.slice(late)] : due.slice(0, 5)
  const offline = connection === "offline"
  const calendarError = errors["load-calendar"]
  const tasksError = errors["load-tasks"]
  const hold = async ({ start, end }: typeof gaps[number]) => {
    const current = todaySchedule(client.state, clock())
    const selected = pickCalendar(current.sources)
    if (!calendar || client.state.writing.hold || selected?.id !== calendar.id || (selected.id === "remy" && !selected.manual) ||
        !focusGaps(current).some(gap => gap.start === start && gap.end === end)) return
    const event = { calendar: calendar.id, title: "Focus", start, end }
    const result = await client.write(calendarAdd(event, settings?.epoch), "hold", "ok")
    if (settings?.epoch !== client.state.settings?.epoch) return
    if (result?.made?.verified === true && !result.made.existing) {
      toast.success(`Held ${timeOf(start)} for ${span(start, end)} · ${destination}`)
    } else if (result) {
      toast(result.made?.existing ? "A matching event already exists. Nothing added." : "Not confirmed. Check your calendar before trying again.")
    }
    client.refreshCalendar()
  }
  return (
    <div className="-mx-1 flex flex-col gap-5 pb-4">
      <section aria-label="Next">
        <Heading>Next</Heading>
        {next ? (
          <PressRow label={`${next.title} ${atTime(next.start, now)}`} detail={{ kind: "event", id: next.id }} className="flex-col gap-0.5">
            <p className="w-full truncate text-body font-medium">{next.title}</p>
            <p className="w-full truncate text-small text-muted-foreground tabular">{next.start <= now ? "Now" : until(next.start, now).replace(/^./, (c) => c.toUpperCase())} · {whenOf(next.start, now)}{next.place && !next.link ? ` · ${next.place}` : ""}</p>
            {next.leave_by && next.leave_by > now && <p className="mt-1 flex items-center gap-1.5 text-small text-blue"><Car className="size-3.5" />Leave by {leaveTime(next.leave_by, now)}{next.travel && <span className="text-muted-foreground">· {next.travel}</span>}</p>}
            {next.link && (
              <RowActions className="mt-1.5">
                <Button size="xs" className="rounded-full px-2.5" onClick={() => client.send({ type: "open", target: href(next.link!) })}><Video /> Join</Button>
              </RowActions>
            )}
          </PressRow>
        ) : offline ? (
          <p className="px-3 text-small text-muted-foreground">Offline</p>
        ) : !ready ? (
          !calendarError && <Skeleton className="mx-3 h-9 rounded-row" />
        ) : (
          <p className="px-3 text-small text-muted-foreground">{schedule.holdIssue ? "Couldn’t confirm what’s next" : "Nothing coming up"}</p>
        )}
        {!offline && <div className="px-3"><InlineError message={calendarError} onRetry={() => client.refreshCalendar()} /></div>}
      </section>

      <section aria-label="Free time">
        <Heading>Free time</Heading>
        {offline ? (
          <p className="px-3 text-small text-muted-foreground">Offline</p>
        ) : calendarError ? (
          <p className="px-3 text-small text-muted-foreground">Couldn’t check today</p>
        ) : !ready ? (
          <Skeleton className="mx-3 h-8 rounded-row" />
        ) : schedule.holdIssue ? (
          <div className="px-3 text-small text-muted-foreground">
            {schedule.holdIssue} <Button size="xs" variant="ghost" onClick={() => client.refreshCalendar()}>Refresh</Button>
          </div>
        ) : gaps.length === 0 ? (
          <p className="px-3 text-small text-muted-foreground">None before {timeOf(new Date(now).setHours(18, 0, 0, 0))}</p>
        ) : (
          <ul>
            {gaps.map((gap) => (
              <li key={gap.start} className="flex items-center gap-2 rounded-row px-3 py-1.5 text-body">
                <div className="min-w-0 flex-1 tabular">
                  <p className="line-clamp-2 break-words" title={gap.until}>{span(gap.start, gap.limit)} until {gap.until || timeOf(gap.limit)}</p>
                  {destination && <p className="truncate text-small text-muted-foreground">{timeOf(gap.start)} · {span(gap.start, gap.end)}</p>}
                </div>
                {destination && <Button size="xs" variant="secondary" disabled={writing.hold} title={`Adds Focus to ${destination}`} className="rounded-full px-2.5" aria-label={`Hold ${span(gap.start, gap.end)} at ${timeOf(gap.start)} in ${destination}`} onClick={() => hold(gap)}>Hold</Button>}
              </li>
            ))}
          </ul>
        )}
        <div className="px-3"><InlineError message={errors.hold} onDismiss={() => client.clearError("hold")} /></div>
      </section>

      <section aria-label="Due today">
        <Heading>Due today</Heading>
        {due.length === 0 && offline ? (
          <p className="px-3 text-small text-muted-foreground">Offline</p>
        ) : due.length === 0 && (!loaded.tasks || todosLoading) ? (
          !tasksError && <Skeleton className="mx-3 h-8 rounded-row" />
        ) : due.length === 0 ? (
          <p className="px-3 text-small text-muted-foreground">Nothing due</p>
        ) : (
          <ul>
            {rows.map((t) => (
              <li key={t.key}>
                <PressRow label={t.title} {...t.opens} className="items-center gap-2.5 py-1.5">
                  <RowActions>
                    <button aria-label={`Complete ${t.title}`} onClick={t.complete} className="grid size-4 place-items-center rounded-full border-[1.5px] border-faint transition-[border-color,transform] hover:border-lime-600 active:scale-90">
                      <Check className="size-2 text-transparent" strokeWidth={3} />
                    </button>
                  </RowActions>
                  <span className="min-w-0 flex-1 truncate text-body">{t.title}</span>
                  <SourceIcon source={t.source} mac="Reminders" className="size-3.5 opacity-70" />
                </PressRow>
              </li>
            ))}
          </ul>
        )}
        {!offline && <div className="px-3"><InlineError message={tasksError} onRetry={() => client.refreshTasks()} /></div>}
      </section>

      <FindTime onFind={onFind} />
    </div>
  )
}

const providers = [["googlecalendar", "Google Calendar"], ["outlook", "Outlook"]] as const

/** Which calendars show, and adding one: a small menu instead of a permanent list. */
export function CalendarFilter() {
  const client = useClient()
  const { calendar, calendarGrid, apps, features } = useRemyState()
  const calendars = (calendarGrid ?? calendar)?.calendars ?? []
  const accounts = [...new Set(calendars.map((c) => c.account ?? c.name))]
  const connected = new Set([...apps.map((a) => a.slug), ...calendars.map((c) => c.source)])
  const missing = providers.filter(([s]) => !connected.has(s))
  const hidden = calendars.filter((c) => !c.shown).length
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button size="sm" variant="ghost" className={cn("gap-1.5 rounded-full text-muted-foreground", hidden > 0 && "text-foreground")} aria-label="Calendars">
          <Layers /> <span className="max-[1000px]:hidden">Calendars</span>{hidden > 0 && <span className="text-small tabular">· {hidden} hidden</span>}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-64">
        {accounts.map((a, i) => (
          <div key={a}>
            {i > 0 && <DropdownMenuSeparator />}
            <DropdownMenuLabel className="text-meta font-normal text-muted-foreground">{a}</DropdownMenuLabel>
            {calendars.filter((c) => (c.account ?? c.name) === a).map((c) => (
              <DropdownMenuCheckboxItem key={c.id} checked={c.shown} onSelect={(e) => e.preventDefault()} onCheckedChange={(on) => client.send({ type: "calendar.show", calendar: c.id, shown: on }, "calendar")} className="gap-2">
                <span className="size-2.5 shrink-0 rounded-[3px]" style={{ background: c.color }} />
                <span className="truncate">{c.name}</span>
              </DropdownMenuCheckboxItem>
            ))}
          </div>
        ))}
        {features.includes("core.v1") && apps.some((a) => a.slug === "googlecalendar" && a.status === "connected") && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={() => client.connectApp("googlecalendar", true)} className="gap-2">
              <SourceIcon source="googlecalendar" mac="Calendar" className="size-3.5" /> Add another Google Calendar
            </DropdownMenuItem>
          </>
        )}
        {missing.length > 0 && (
          <>
            <DropdownMenuSeparator />
            {missing.map(([slug, name]) => (
              <DropdownMenuItem key={slug} onSelect={() => client.send({ type: "apps.connect", slug }, `connect-${slug}`)} className="gap-2">
                <SourceIcon source={slug} mac="Calendar" className="size-3.5" /> Add {name}
              </DropdownMenuItem>
            ))}
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

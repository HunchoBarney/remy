import { useState } from "react"
import { Car, Check, Layers, Search, Video } from "lucide-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Skeleton } from "@/components/ui/skeleton"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { clock as timeOf, until } from "@/lib/format"
import { clock } from "@/lib/clock"
import { href } from "@/lib/calendar-adapt"
import { cn } from "@/lib/utils"
import { useClient, useRemyState } from "@/state"
import { PressRow, RowActions } from "./press-row"
import { SourceIcon } from "./source-icon"
import { InlineError } from "./inline-error"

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

/** What the calendar sidebar is for: what's next, where today is still open, what's due, and finding a time. */
export function CalendarRail({ fallback }: { fallback: string }) {
  const client = useClient()
  const { calendar, tasks, connection, loaded, errors } = useRemyState()
  const [ask, setAsk] = useState("")
  const now = clock()
  const shown = new Set((calendar?.calendars ?? []).filter((c) => c.shown).map((c) => c.id))
  const events = (calendar?.events ?? []).filter((e) => shown.has(e.calendar) && !e.all_day).sort((a, b) => a.start - b.start)
  const next = events.find((e) => e.end > now)
  const dayEnd = new Date(now); dayEnd.setHours(18, 0, 0, 0)
  const dayStart = new Date(now); dayStart.setHours(9, 0, 0, 0)
  const free: [number, number][] = []
  let cursor = Math.max(now, dayStart.getTime())
  cursor = Math.ceil(cursor / (15 * MIN)) * 15 * MIN
  for (const e of events.filter((e) => e.end > cursor && e.start < dayEnd.getTime())) {
    if (e.start - cursor >= 30 * MIN) free.push([cursor, e.start])
    cursor = Math.max(cursor, Math.ceil(e.end / (15 * MIN)) * 15 * MIN)
  }
  if (dayEnd.getTime() - cursor >= 30 * MIN) free.push([cursor, dayEnd.getTime()])
  const end = new Date(now); end.setHours(23, 59, 59, 999)
  const lists = new Map((tasks?.lists ?? []).map((l) => [l.id, l]))
  const due = (tasks?.tasks ?? []).filter((t) => !t.done && t.due !== undefined && t.due <= end.getTime()).sort((a, b) => a.due! - b.due!)
  const offline = connection === "offline"
  const calendarLoading = calendar?.loading !== false
  const calendarError = errors["load-calendar"]
  const tasksError = errors["load-tasks"]
  const hold = ([a, b]: [number, number]) => {
    client.send({ type: "calendar.create", event: { calendar: fallback, title: "Focus", start: a, end: Math.min(b, a + 2 * 60 * MIN) } }, "calendar-edit")
    toast(`Held ${timeOf(a)} for focus`)
  }
  const find = () => {
    if (!ask.trim()) return
    client.ask(`Find a time for ${ask.trim()}`)
    toast("Finding a time")
    setAsk("")
  }
  return (
    <div className="-mx-1 flex flex-col gap-5 pb-4">
      <section aria-label="Next">
        <Heading>Next</Heading>
        {next ? (
          <PressRow label={`${next.title} at ${timeOf(next.start)}`} detail={{ kind: "event", id: next.id }} className="flex-col gap-0.5">
            <p className="w-full truncate text-body font-medium">{next.title}</p>
            <p className="w-full truncate text-small text-muted-foreground tabular">{next.start <= now ? "Now" : until(next.start, now).replace(/^./, (c) => c.toUpperCase())} · {timeOf(next.start)}{next.place && !next.link ? ` · ${next.place}` : ""}</p>
            {next.leave_by && next.leave_by > now && <p className="mt-1 flex items-center gap-1.5 text-small text-blue"><Car className="size-3.5" />Leave by {timeOf(next.leave_by)}{next.travel && <span className="text-muted-foreground">· {next.travel}</span>}</p>}
            {next.link && (
              <RowActions className="mt-1.5">
                <Button size="xs" className="rounded-full px-2.5" onClick={() => client.send({ type: "open", target: href(next.link!) })}><Video /> Join</Button>
              </RowActions>
            )}
          </PressRow>
        ) : offline ? (
          <p className="px-3 text-small text-muted-foreground">Offline</p>
        ) : calendarLoading ? (
          !calendarError && <Skeleton className="mx-3 h-9 rounded-row" />
        ) : (
          <p className="px-3 text-small text-muted-foreground">Nothing coming up</p>
        )}
        {!offline && <div className="px-3"><InlineError message={calendarError} onRetry={() => client.refreshCalendar()} /></div>}
      </section>

      <section aria-label="Open today">
        <Heading>Open today</Heading>
        {offline ? (
          <p className="px-3 text-small text-muted-foreground">Offline</p>
        ) : calendarError ? (
          <p className="px-3 text-small text-muted-foreground">Availability unknown</p>
        ) : calendarLoading ? (
          <Skeleton className="mx-3 h-8 rounded-row" />
        ) : free.length === 0 ? (
          <p className="px-3 text-small text-muted-foreground">No free time left today</p>
        ) : (
          <ul>
            {free.slice(0, 3).map((f) => (
              <li key={f[0]} className="group flex h-8 items-center gap-2 rounded-row px-3 text-body transition-colors duration-150 hover:bg-muted/70">
                <span className="flex-1 tabular">{timeOf(f[0])} – {timeOf(f[1])}</span>
                <span className="text-small text-muted-foreground tabular group-focus-within:hidden group-hover:hidden">{span(f[0], f[1])}</span>
                <Button size="xs" variant="secondary" className="sr-only rounded-full px-2.5 group-focus-within:not-sr-only group-hover:not-sr-only" onClick={() => hold(f)}>Hold</Button>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section aria-label="Due today">
        <Heading>Due today</Heading>
        {due.length === 0 && offline ? (
          <p className="px-3 text-small text-muted-foreground">Offline</p>
        ) : due.length === 0 && !loaded.tasks ? (
          !tasksError && <Skeleton className="mx-3 h-8 rounded-row" />
        ) : due.length === 0 ? (
          <p className="px-3 text-small text-muted-foreground">Nothing due</p>
        ) : (
          <ul>
            {due.slice(0, 5).map((t) => (
              <li key={t.id}>
                <PressRow label={t.title} detail={{ kind: "task", id: t.id }} className="items-center gap-2.5 py-1.5">
                  <RowActions>
                    <button aria-label={`Complete ${t.title}`} onClick={() => client.completeTask(t.id, true)} className="grid size-4 place-items-center rounded-full border-[1.5px] border-faint transition-[border-color,transform] duration-150 hover:border-lime-600 active:scale-90">
                      <Check className="size-2 text-transparent" strokeWidth={3} />
                    </button>
                  </RowActions>
                  <span className="min-w-0 flex-1 truncate text-body">{t.title}</span>
                  <SourceIcon source={lists.get(t.list)?.source ?? "remy"} mac="Reminders" className="size-3.5 opacity-70" />
                </PressRow>
              </li>
            ))}
          </ul>
        )}
        {!offline && <div className="px-3"><InlineError message={tasksError} onRetry={() => client.refreshTasks()} /></div>}
      </section>

      <section aria-label="Find a time" className="px-3">
        <Popover>
          <PopoverTrigger asChild>
            <Button size="sm" variant="outline" className="w-full justify-start gap-2 rounded-full text-muted-foreground"><Search /> Find a time</Button>
          </PopoverTrigger>
          <PopoverContent align="start" className="w-72 p-3">
            <form className="flex gap-1.5" onSubmit={(e) => { e.preventDefault(); find() }}>
              <Input autoFocus value={ask} onChange={(e) => setAsk(e.target.value)} placeholder="30 min with Jordan this week" className="h-8 text-body" />
              <Button type="submit" size="sm" className="rounded-full px-3" disabled={!ask.trim()}>Find</Button>
            </form>
          </PopoverContent>
        </Popover>
      </section>
    </div>
  )
}

const providers = [["googlecalendar", "Google Calendar"], ["outlook", "Outlook"]] as const

/** Which calendars show, and adding one: a small menu instead of a permanent list. */
export function CalendarFilter() {
  const client = useClient()
  const { calendar, apps } = useRemyState()
  const calendars = calendar?.calendars ?? []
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

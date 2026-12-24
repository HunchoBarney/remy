import { type Ref, useEffect, useMemo, useRef, useState } from "react"
import { addDays, differenceInCalendarDays, format, startOfDay } from "date-fns"
import { Plus } from "lucide-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogTitle, DialogTrigger } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { useCalendar } from "@/components/calendar-provider"
import { InlineError } from "@/components/inline-error"
import { clock } from "@/lib/clock"
import { cn } from "@/lib/utils"
import { pickCalendar } from "@/lib/card-apply"
import { calendarAdd, todaySchedule } from "@/lib/calendar-adapt"
import { getPeriodStart } from "@/lib/event-utils"
import { parseQuickEvent, repeatedHour } from "@/lib/quick-event"
import { useClient, useRemyState } from "@/state"
import type { CalendarSource, NewEvent } from "@/bridge/types"
import type { MailEventDraft } from "@/lib/mail"
import { useWords } from "@/hooks/use-words"
import { dialogFields, GuestRow, RepeatRow, selectStyle, tallDialog, TellRow } from "@/components/event-edit"
import type { Settles } from "@/components/mail/recipients"
import { daysLabel } from "@/lib/whole-days"
import { dayOf, type EventWords, follow, isDay, SAVE_WAIT_MS, startsOn, takesGuests } from "@/lib/event-edit"
import type { EventChange } from "../../../../../brain/src/event-contract"

const SOURCE: Record<string, string> = { mac: "On this Mac", googlecalendar: "Google Calendar", outlook: "Outlook", remy: "Remy" }

/** A label for each calendar that names it unambiguously, or nothing when two would still read the same. */
function calendarLabels(calendars: CalendarSource[]) {
  const base = (c: CalendarSource) => [c.name, c.account].filter(Boolean).join(" · ").trim()
  const seen = (label: (c: CalendarSource) => string) => {
    const counts = new Map<string, number>()
    for (const c of calendars) counts.set(label(c), (counts.get(label(c)) ?? 0) + 1)
    return (c: CalendarSource) => !!label(c) && counts.get(label(c)) === 1
  }
  const unique = seen(base)
  const qualified = (c: CalendarSource) => unique(c) ? base(c) : [base(c), SOURCE[c.source] ?? c.source].filter(Boolean).join(" · ")
  const distinct = seen(qualified)
  return new Map(calendars.map(c => [c.id, distinct(c) ? qualified(c) : undefined]))
}

export function QuickEvent() {
  const client = useClient()
  const { writing, settings, homeGeneration } = useRemyState()
  const [open, setOpen] = useState(false)
  const { view, goToDate, weekStartsOn, numberOfDays } = useCalendar()
  return (
    <Dialog open={open} onOpenChange={next => {
      if (next) client.clearError(`quick-event-${homeGeneration}`)
      setOpen(next)
    }}>
      <DialogTrigger asChild>
        <Button size="sm" aria-label="New event" disabled={writing[`quick-event-${homeGeneration}`]} className="shrink-0 rounded-full"><Plus /><span className="max-[560px]:sr-only">New event</span></Button>
      </DialogTrigger>
      {open && <EventDraft place="event:new" key={`${homeGeneration}:${settings?.epoch}`} close={() => setOpen(false)} onAdded={start => goToDate(getPeriodStart(new Date(start), view, weekStartsOn, numberOfDays))} />}
    </Dialog>
  )
}

type SharedWords = Pick<EventWords, "add" | "typing" | "repeat">
/** How often a new event repeats and who it invites. */
function SharedRows({ line, words, on, disabled, onChange }: { line: Ref<Settles>; words: SharedWords; on: string; disabled?: boolean; onChange: (part: SharedWords) => void }) {
  return <>
    <RepeatRow value={words.repeat ?? null} on={on} disabled={disabled} onChange={(repeat) => onChange({ repeat: repeat ?? undefined })} />
    <GuestRow line={line} guests={(words.add ?? []).map(({ email, name }) => ({ name: name ?? email, email }))} words={words} disabled={disabled} onChange={({ remove: _none, ...part }) => onChange("add" in part ? { ...part, add: part.add?.length ? part.add : undefined } : part)} />
  </>
}

/** The new event he types, the one Remy read in a message, or one drawn on the grid offline, to check and add. */
export function EventDraft({ place, close, onAdded, draft, drawn }: { place: string; close: () => void; onAdded?: (start: number) => void; draft?: MailEventDraft; drawn?: NewEvent }) {
  const client = useClient()
  const state = useRemyState()
  const active = useRef(true)
  useEffect(() => {
    active.current = true
    return () => { active.current = false }
  }, [])
  const { ready, sources } = todaySchedule(state, clock())
  const timed = draft?.start !== undefined && !draft.all_day ? { title: draft.title, start: draft.start, end: draft.end !== undefined && draft.end > draft.start ? draft.end : draft.start + 3_600_000 } : undefined
  const given = drawn ? drawn.title : draft ? draft.start === undefined ? draft.title : `${draft.title} ${format(draft.start, timed ? "MMMM d 'at' h:mm a" : "MMMM d")}` : ""
  const [mine, keep] = useWords<{ text?: string; date?: string; time?: string; duration?: number; target?: string } & Pick<EventWords, "add" | "typing" | "repeat" | "tell" | "press">>(place)
  const change = (part: typeof mine) => { const next = { ...client.words.get<typeof mine>(place), ...part }; keep(Object.values(next).some((value) => value !== undefined) ? next : undefined) }
  const line = useRef<Settles>(null)
  const { text = given, date, time, duration } = mine ?? {}
  const [first] = useState(() => drawn?.calendar || pickCalendar(sources)?.id)
  const target = mine?.target ?? first
  const typed = useMemo(() => parseQuickEvent(text, clock()), [text])
  // What he drew keeps its time unless the words he types here name another
  const atDrawn = drawn && text.trim() ? { title: text.trim(), start: drawn.start, end: drawn.end } : undefined
  const parsed = timed && text === given ? timed : drawn && text === given ? atDrawn : typed ?? atDrawn
  const base = parsed ?? drawn
  const allDay = drawn?.all_day
  const asked = date ?? (base ? format(base.start, "yyyy-MM-dd") : "")
  // It starts on the first day its repeat falls on, which the window shows before he adds it
  const { day, repeat } = mine?.repeat && asked ? startsOn(mine.repeat, asked) : { day: asked, repeat: mine?.repeat ?? null }
  const hour = time ?? (base ? format(base.start, "HH:mm") : "")
  const start = new Date(`${day}T${hour}`).getTime()
  const minutes = duration ?? (base ? (base.end - base.start) / 60_000 : 30)
  // It covers as many days as he drew, ending at the midnight after the last
  const end = allDay && Number.isFinite(start) ? addDays(start, differenceInCalendarDays(drawn.end, drawn.start)).getTime() : start + minutes * 60_000
  // A time he drew himself may be in the past, as on the grid
  const notPast = (at: number) => at === drawn?.start || (allDay ? at >= startOfDay(clock()).getTime() : at > clock())
  const validTime = Number.isFinite(start) && Number.isFinite(new Date(end).getTime()) && notPast(start) &&
    (allDay || Number.isInteger(minutes) && minutes > 0) && format(start, "yyyy-MM-dd'T'HH:mm") === `${day}T${hour}`
  const ambiguous = validTime && !allDay && (repeatedHour(start) || repeatedHour(end) || new Date(start).getTimezoneOffset() < new Date(end).getTimezoneOffset())
  const longTitle = parsed && parsed.title.length > 200
  const calendars = sources.filter(c => c.writable)
  const calendar = calendars.find(c => c.id === (target ?? pickCalendar(sources)?.id))
  const labels = calendarLabels(calendars)
  const name = calendar && labels.get(calendar.id)
  const overlap = [state.calendar, state.calendarGrid].flatMap(c => c?.events ?? [])
    .find(e => !e.all_day && e.start < end && e.end > start && sources.some(c => c.id === e.calendar))
  const epoch = state.settings?.epoch
  const isCurrent = () => epoch === client.state.settings?.epoch && state.homeGeneration === client.state.homeGeneration
  const supported = calendar && (calendar.id.startsWith("mac:") || calendar.manual === true)
  const writeTarget = `quick-event-${state.homeGeneration}`
  const saving = state.writing[writeTarget]
  const add = mine?.add ?? [], tell = mine?.tell ?? true
  const shared = add.length > 0 || repeat !== null || Boolean(mine?.typing)
  const guests = takesGuests(calendar, state.features)
  const endsEarly = repeat?.until !== undefined && repeat.until < day
  const canSave = !(shared && !guests) && !endsEarly && ready && parsed && calendar && name && supported && validTime && !ambiguous && !longTitle && !saving
  const more = drawn ?? draft
  const when = () => !allDay ? format(start, "EEE, MMM d · h:mm a") : daysLabel(start, end, start, at => format(at, "EEE, MMM d"))
  /** What ends either kind of add: the words are done with, and the window closes on the day it is on. */
  const done = () => {
    keep(undefined)
    if (!active.current) return
    close()
    onAdded?.(start)
  }
  const unsure = () => { if (!active.current) toast.error(client.state.errors[writeTarget] || "Not confirmed. Check your calendar.") }
  /** One with guests or that repeats goes the way an edit does, so trying again finds the first try. */
  const saveShared = async (now: NonNullable<typeof mine>, event: Omit<EventChange, "add" | "repeat">, calendar: string) => {
    keep(now)
    const { add, repeat, press, tell = true } = now
    const saved = await client.write({
      type: "event.save", calendar, press: press!, scope: "all", tell: tell && Boolean(add?.length), change: { ...event, ...(add?.length && { add }), ...(repeat && { repeat }) },
    }, writeTarget, "event.saved", SAVE_WAIT_MS)
    if (!isCurrent()) return
    client.refreshCalendar()
    if (!saved) return unsure()
    toast.success(saved.said)
    done()
  }
  const save = async () => {
    const current = todaySchedule(client.state, clock())
    if (!canSave || !current.ready || !notPast(start) || client.state.writing[writeTarget] ||
        !isCurrent() || !current.sources.some(c => c.writable && c.id === calendar.id && c.manual === calendar.manual)) return
    if (guests && !line.current?.settle()) return
    const now = client.words.get<typeof mine>(place)
    const words = { title: parsed.title, start, end, ...(allDay && { all_day: true }), ...(more?.place && { place: more.place }), ...(more?.notes && { notes: more.notes }) }
    if (now?.add?.length || now?.repeat) return saveShared({ ...now, repeat: repeat ?? undefined, press: now.press ?? crypto.randomUUID() }, words, calendar.id)
    const event = { ...words, calendar: calendar.id, ...(drawn?.link && { link: drawn.link }) }
    const result = await client.write(calendarAdd(event, epoch), writeTarget, "ok")
    if (!isCurrent()) return
    client.refreshCalendar()
    if (!result) return unsure()
    const made = result.made
    if (made?.existing) return void toast("Found a similar event. Nothing added. Check your calendar.")
    if (made?.verified !== true) return void toast.error("Not confirmed. Check your calendar before trying again.")
    const activity = made.activity
    const undo = async () => {
      if (!activity || !isCurrent() || client.state.connection !== "online") return void toast.error("Calendar changed. Check the event before removing it.")
      if (client.state.writing[`undo-${activity}`]) return
      const result = await client.write({ type: "activity.undo", activities: [activity] }, `undo-${activity}`, "undone")
      if (!isCurrent()) return
      client.refreshCalendar()
      if (result?.undone?.includes(activity)) toast.success("Event removed")
      else toast.error("Undo not confirmed. Check your calendar.")
    }
    done()
    const action = calendar.id === "remy" && made.undo && activity ? { label: "Undo", onClick: undo } : undefined
    const revoke = client.subscribe(() => {
      if (isCurrent()) return
      revoke()
      toast.dismiss("quick-event")
    })
    toast.success(`Added ${event.title}`, {
      id: "quick-event",
      onDismiss: () => { revoke() },
      onAutoClose: () => { revoke() },
      description: `${when()} · ${name}${action ? "" : " · Undo unavailable"}`,
      duration: 10_000,
      action,
    })
  }
  return (
    <DialogContent className={cn(tallDialog, !guests && !shared && "sm:max-w-md")}>
      <DialogTitle>New event</DialogTitle>
      <div className={dialogFields}>
        <Input aria-label="Event title and time" autoFocus placeholder={drawn ? "Title" : "Guitar lesson Friday at 3"} maxLength={240} value={text} disabled={saving}
          onChange={e => {
            const text = e.target.value === given ? undefined : e.target.value
            // An empty title starts over, and what he tried to add before is another event
            change(e.target.value.trim() ? { text } : { text, date: undefined, time: undefined, duration: undefined, ...(mine?.press && { press: undefined, add: undefined, typing: undefined, repeat: undefined, tell: undefined }) })
            client.clearError(writeTarget)
          }} />
        <DialogDescription aria-live="polite" className="wrap-anywhere">
          {!parsed ? drawn ? "Add a title." : "Include a title, day and time." : longTitle ? "Shorten the title to 200 characters." :
            ambiguous ? "Choose a time outside the repeated hour." : !validTime ? "Choose a future date and time." :
            allDay ? `${parsed.title} · ${when()} · All day` :
            `${parsed.title} · ${when()} – ${format(end, day === format(end, "yyyy-MM-dd") ? "h:mm a" : "EEE, MMM d · h:mm a")}`}
        </DialogDescription>
        {base && <div className="grid grid-cols-2 gap-2">
          <Input type="date" aria-label="Date" value={day} disabled={saving} onChange={e => change({ date: e.target.value, ...(repeat && e.target.value && { repeat: follow(repeat, day, e.target.value) }) })} />
          {!allDay && <><Input type="time" aria-label="Time" value={hour} disabled={saving} onChange={e => change({ time: e.target.value })} />
          <select aria-label="Duration" className={selectStyle} value={minutes} disabled={saving} onChange={e => change({ duration: Number(e.target.value) })}>
            {[...new Set([15, 30, 45, 60, 90, 120, minutes, (base.end - base.start) / 60_000])].sort((a, b) => a - b).map(m => <option key={m} value={m}>{m} min</option>)}
          </select></>}
          <select aria-label="Calendar" className={selectStyle} value={calendar?.id ?? ""} disabled={saving} onChange={e => change({ target: e.target.value })}>
            {!calendar && <option value="">Choose calendar</option>}
            {calendars.map(c => <option key={c.id} value={c.id} disabled={!labels.get(c.id)}>{labels.get(c.id) ?? `${c.name || "Unnamed calendar"} (same name as another)`}</option>)}
          </select>
        </div>}
        {base && (guests || shared) && <>
          <SharedRows line={line} words={{ ...mine, repeat: repeat ?? undefined }} on={isDay(day) ? day : dayOf(clock())} disabled={saving} onChange={change} />
          <InlineError message={!guests ? "Guests and repeats need the Google Calendar account Remy uses. Choose one of its calendars, or take them off." : endsEarly ? "It stops repeating before it starts." : undefined} />
        </>}
        {more?.place && <p className="truncate text-small">{more.place}</p>}
        {more?.notes && <p className="line-clamp-3 text-small whitespace-pre-wrap text-muted-foreground">{more.notes}</p>}
      </div>
      {base && (guests || shared) && <TellRow told={add.map(({ email, name }) => ({ name: name ?? email, email }))} tell={tell} disabled={saving} onChange={(tell) => change({ tell })} />}
      {base && <p className="wrap-anywhere text-small text-muted-foreground">{!ready ? state.connection === "offline" ? "Offline. Reconnect to add an event." : state.errors["load-calendar"] || "Waiting for current calendars" : !calendar ? "Choose a visible, writable calendar." : !name ? "Two calendars share this name. Rename one to add here." : !supported ? "Quick add isn’t available on this calendar yet." : `Add to ${name}${calendar.id === "remy" ? "" : " · Undo unavailable"}`}</p>}
      {validTime && overlap && <p className="truncate text-small text-coral">Overlaps {overlap.title}</p>}
      <InlineError message={state.errors[writeTarget]} />
      <DialogFooter>
        <DialogClose asChild><Button size="sm" variant="ghost" onClick={() => { if (!saving) keep(undefined) }}>{saving ? "Close" : "Cancel"}</Button></DialogClose>
        <Button size="sm" className="rounded-full" disabled={!canSave} onClick={save}>{saving ? "Adding…" : "Add event"}</Button>
      </DialogFooter>
    </DialogContent>
  )
}

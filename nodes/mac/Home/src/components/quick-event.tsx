import { type KeyboardEvent, Fragment, type ReactNode, type Ref, useEffect, useMemo, useRef, useState } from "react"
import { addDays, differenceInCalendarDays, format, isSameYear } from "date-fns"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { NewButton } from "@/components/new-button"
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogTitle, DialogTrigger } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Switch } from "@/components/ui/switch"
import { useCalendar } from "@/components/calendar-provider"
import { InlineError } from "@/components/inline-error"
import { clock } from "@/lib/clock"
import { cn } from "@/lib/utils"
import { pickCalendar } from "@/lib/card-apply"
import { calendarAdd, declined, todaySchedule } from "@/lib/calendar-adapt"
import { lineOf, notPast, sayKnown, sayWhen, seedOf, type When, whenAsks, whenOf, type WhenWords } from "@/lib/event-when"
import { lengthSaid } from "@/lib/quick-event"
import { useClient, useRemyState } from "@/state"
import type { CalendarSource, NewEvent } from "@/bridge/types"
import type { MailEventDraft } from "@/lib/mail"
import { useWords } from "@/hooks/use-words"
import { useAskedNew } from "@/lib/ask-new"
import { dialogFields, GuestRow, RepeatRow, selectStyle, tallDialog, TellRow } from "@/components/event-edit"
import type { Settles } from "@/components/mail/recipients"
import { dayOf, type EventWords, follow, isDay, SAVE_WAIT_MS, takesGuests } from "@/lib/event-edit"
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

/** The New event window over the calendar inside it, whose button is a NewEventButton. */
export function QuickEvent({ children }: { children: ReactNode }) {
  const client = useClient()
  const { settings, homeGeneration } = useRemyState()
  const [open, setOpen] = useState(false)
  const { goToPeriodOf } = useCalendar()
  const change = (next: boolean) => {
    if (next) client.clearError(`quick-event-${homeGeneration}`)
    setOpen(next)
  }
  useAskedNew("event", () => { if (!client.state.writing[`quick-event-${homeGeneration}`]) change(true) })
  return (
    <Dialog open={open} onOpenChange={change}>
      {children}
      {open && <EventDraft place="event:new" key={`${homeGeneration}:${settings?.epoch}`} close={() => setOpen(false)} onAdded={start => goToPeriodOf(new Date(start))} />}
    </Dialog>
  )
}

export function NewEventButton({ small, className }: { small?: boolean; className?: string }) {
  const { writing, homeGeneration } = useRemyState()
  return <DialogTrigger asChild><NewButton label="New event" small={small} disabled={writing[`quick-event-${homeGeneration}`]} className={className} /></DialogTrigger>
}

type SharedWords = Pick<EventWords, "add" | "typing" | "repeat">
/** How often a new event repeats and who it invites. */
function SharedRows({ line, words, on, disabled, onChange }: { line: Ref<Settles>; words: SharedWords; on: string; disabled?: boolean; onChange: (part: SharedWords) => void }) {
  return <>
    <RepeatRow value={words.repeat ?? null} on={on} disabled={disabled} onChange={(repeat) => onChange({ repeat: repeat ?? undefined })} />
    <GuestRow line={line} guests={(words.add ?? []).map(({ email, name }) => ({ name: name ?? email, email }))} words={words} disabled={disabled} onChange={({ remove: _none, ...part }) => onChange("add" in part ? { ...part, add: part.add?.length ? part.add : undefined } : part)} />
  </>
}

const LENGTHS = [15, 30, 45, 60, 90, 120, 180, 240, 360, 480]
const midnight = (day: string) => new Date(`${day}T00:00`)
/** The fields that say when and where a new event is, filled from his line for him to check or change. */
function WhenRows({ when, place, saving, onChange, onKeyDown, children }: { when: When; place: string; saving?: boolean; onChange: (part: WhenWords & SharedWords) => void; onKeyDown: (e: KeyboardEvent) => void; children: ReactNode }) {
  const { allDay, day, repeat, hour, said, minutes, further } = when
  const lengths = [...new Set([...LENGTHS, minutes, said])].filter((one) => one !== undefined).sort((a, b) => a - b)
  return <>
    <div className="grid grid-cols-2 gap-2">
      <Input type="date" aria-label="Date" value={day} disabled={saving} onKeyDown={onKeyDown} onChange={e => onChange({ date: e.target.value, ...(repeat && e.target.value && { repeat: follow(repeat, day, e.target.value) }) })} />
      {allDay ? <Input type="date" aria-label="Last day" min={day} value={day && further !== undefined ? dayOf(addDays(midnight(day), further).getTime()) : ""} disabled={saving || !day} onKeyDown={onKeyDown}
          onChange={e => onChange({ days: e.target.value ? differenceInCalendarDays(midnight(e.target.value), midnight(day)) : undefined })} />
        : <Input type="time" aria-label="Time" value={hour} disabled={saving} onKeyDown={onKeyDown} onChange={e => onChange({ time: e.target.value })} />}
      <label className="flex h-8 items-center gap-2.5"><Switch size="sm" aria-label="All day" checked={allDay} disabled={saving} onCheckedChange={whole => onChange({ whole })} />All day</label>
      {allDay ? <span /> : <select aria-label="Duration" className={selectStyle} value={minutes ?? ""} disabled={saving} onChange={e => onChange({ duration: Number(e.target.value) })}>
        {minutes === undefined && <option value="" disabled>How long?</option>}
        {lengths.map(m => <option key={m} value={m}>{lengthSaid(m)}</option>)}
      </select>}
      <Input aria-label="Place" placeholder="Place" maxLength={500} value={place} disabled={saving} onChange={e => onChange({ where: e.target.value })} />
      {children}
    </div>
  </>
}

const noCalendar = (calendar?: CalendarSource, name?: string) => !calendar ? "Choose a visible, writable calendar." : !name ? "Two calendars share this name. Rename one to add here." : "Quick add isn’t available on this calendar yet."

/** Enter pressed once, and not to pick a word. */
const onEnter = (act: () => void) => (e: KeyboardEvent) => {
  if (e.key !== "Enter" || e.repeat || e.nativeEvent.isComposing || e.keyCode === 229) return
  e.preventDefault()
  act()
}

/** The time field he still has to fill, if any. */
const fieldLacking = ({ allDay, day, hour, end }: When) => !day ? "Date" : !allDay && !hour ? "Time" : Number.isFinite(end) ? undefined : allDay ? "Last day" : "Duration"

/** His line as Remy understood it, in one line: the title, when it is, and where. What is left to settle goes under it, beside its `choices`, so the title keeps its room. */
function Understood({ known, ask, overlap, edit, choices }: { known: (string | undefined)[]; ask?: string; overlap?: string; edit: ReactNode; choices: ReactNode }) {
  const some = known.some(Boolean)
  return (
    <div className="min-h-[48px]">
      <div className="flex items-start gap-2">
        <DialogDescription aria-live="polite" className={cn("min-w-0 flex-1 pt-[3px]", some && "flex whitespace-pre text-foreground")}>
          {some ? known.map((part, i) => part && <Fragment key={i}>{known.slice(0, i).some(Boolean) && <span className="shrink-0"> · </span>}<span className={cn("truncate", i === 1 && "max-w-full shrink-0")}>{part}</span></Fragment>) : ask}
        </DialogDescription>
        {edit}
      </div>
      {some && <div className="flex items-start gap-2">
        <p aria-live="polite" className={cn("min-w-0 flex-1 pt-0.5 text-sm text-muted-foreground", ask ? "wrap-anywhere" : "truncate text-coral")}>{ask ?? (overlap !== undefined && `Overlaps ${overlap}`)}</p>
        {choices}
      </div>}
    </div>
  )
}

async function undoEvent(client: ReturnType<typeof useClient>, activity: string | undefined, isCurrent: () => boolean) {
  if (!activity || !isCurrent() || client.state.connection !== "online") return void toast.error("Calendar changed. Check the event before removing it.")
  if (client.state.writing[`undo-${activity}`]) return
  const result = await client.write({ type: "activity.undo", activities: [activity] }, `undo-${activity}`, "undone")
  if (!isCurrent()) return
  client.refreshCalendar()
  if (result?.undone?.includes(activity)) toast.success("Event removed")
  else toast.error("Undo not confirmed. Check your calendar.")
}

type DraftProps = { place: string; close: () => void; onAdded?: (start: number) => void; draft?: MailEventDraft; drawn?: NewEvent }

function useDraftFields({ place, draft, drawn }: DraftProps) {
  const client = useClient()
  const state = useRemyState()
  const { ready, sources } = todaySchedule(state, clock())
  const more = drawn ?? draft
  const seed = seedOf(more)
  const given = draft && seed && !seed.all_day ? `${draft.title} ${format(seed.start, isSameYear(seed.start, clock()) ? "MMMM d 'at' h:mm a" : "MMMM d, yyyy 'at' h:mm a")}` : more?.title ?? ""
  const [mine, keep] = useWords<{ text?: string; target?: string } & WhenWords & Pick<EventWords, "add" | "typing" | "repeat" | "tell" | "press">>(place)
  const change = (part: typeof mine) => { const next = { ...client.words.get<typeof mine>(place), ...part }; keep(Object.values(next).some((value) => value !== undefined) ? next : undefined) }
  const text = mine?.text ?? given
  const [first] = useState(() => drawn?.calendar || pickCalendar(sources)?.id)
  const target = mine?.target ?? first
  const read = useMemo(() => lineOf(text, given, seedOf(drawn ?? draft), clock(), Boolean(drawn)), [text, given, drawn, draft])
  const begun = Boolean(seed || text.trim())
  const when = whenOf(read, mine ?? {})
  const { allDay, start, end } = when
  const at = mine?.where ?? read.place ?? more?.place ?? ""
  const known = begun ? [read.title, sayKnown(when), at.trim()] : []
  const calendars = sources.filter(c => c.writable)
  const calendar = calendars.find(c => c.id === (target ?? pickCalendar(sources)?.id))
  const guests = takesGuests(calendar, state.features)
  const howOften = when.often ? guests ? "Choose how often it repeats." : "Repeats need Remy’s Google account." : undefined
  const ask = begun ? whenAsks(when, read.title, clock(), drawn?.start) ?? howOften : drawn ? "Add a title." : "Type what it is and when."
  const labels = calendarLabels(calendars)
  const name = calendar && labels.get(calendar.id)
  const overlap = allDay ? undefined : [state.calendar, state.calendarGrid].flatMap(c => c?.events ?? [])
    .find(e => !e.all_day && !declined(e) && e.start < end && e.end > start && sources.some(c => c.id === e.calendar))
  const supported = calendar && (calendar.id.startsWith("mac:") || calendar.manual === true)
  const writeTarget = `quick-event-${state.homeGeneration}`
  const changeTitle = (value: string) => {
    const text = value === given ? undefined : value
    // An empty title starts over, and what he tried to add before is another event
    change(value.trim() ? { text } : { text, date: undefined, time: undefined, flipped: undefined, once: undefined, whole: undefined, days: undefined, duration: undefined, where: undefined, ...(mine?.press && { press: undefined, add: undefined, typing: undefined, repeat: undefined, tell: undefined }) })
    client.clearError(writeTarget)
  }
  return {
    state, client, mine, keep, change, text, changeTitle, more, read, begun, when, at, known, overlap,
    ready, calendars, calendar, labels, name, supported, guests, howOften, ask, writeTarget,
  }
}

/** The new event he types, the one Remy read in a message, or one drawn on the grid offline, to check and add. */
export function EventDraft(props: DraftProps) {
  const { place, close, onAdded, drawn } = props
  const {
    state, client, mine, keep, change, text, changeTitle, more, read, begun, when, at, known, overlap,
    ready, calendars, calendar, labels, name, supported, guests, howOften, ask, writeTarget,
  } = useDraftFields(props)
  const active = useRef(true)
  useEffect(() => {
    active.current = true
    return () => { active.current = false }
  }, [])
  const line = useRef<Settles>(null)
  const [refused, refuse] = useState<string>()
  const { allDay, day, repeat, start, end } = when
  const epoch = state.settings?.epoch
  const isCurrent = () => epoch === client.state.settings?.epoch && state.homeGeneration === client.state.homeGeneration
  const saving = state.writing[writeTarget]
  const add = mine?.add ?? [], tell = mine?.tell ?? true
  const shared = add.length > 0 || repeat !== null || Boolean(mine?.typing)
  const endsEarly = repeat?.until !== undefined && repeat.until < day
  const canSave = !(shared && !guests) && !endsEarly && ready && begun && !ask && calendar && name && supported && !saving
  // One he drew, or Remy read, opens with its fields, and so does one he left with something chosen in them
  const [fields, setFields] = useState(() => Boolean(more) || Object.entries(mine ?? {}).some(([key, value]) => key !== "text" && value !== undefined))
  const [missing, setMissing] = useState<{ label: string }>()
  const body = useRef<HTMLDivElement>(null)
  useEffect(() => { if (missing) body.current?.querySelector<HTMLElement>(`[aria-label="${missing.label}"]`)?.focus() }, [missing])
  // The calendar's own field says which one it is
  const status = calendar && name && ready && supported ? [!fields && `Add to ${name}`, calendar.id !== "remy" && "Undo unavailable"].filter(Boolean).join(" · ")
    : !ready ? state.connection === "offline" ? "Offline. Reconnect to add an event." : state.errors["load-calendar"] || "Waiting for current calendars" : noCalendar(calendar, name)
  /** The field that would settle what stops it from being added, or nothing when only the title or a wait does. */
  const lacking = () => {
    if (!begun || !read.title || read.title.length > 200) return
    return fieldLacking(when) ?? (howOften ? guests ? "Repeat" : "Calendar" : ask ? "Date" : ready && !(calendar && name && supported) ? "Calendar" : undefined)
  }
  /** Enter adds what the window says, and goes to the field that is missing when it can't. */
  const enter = () => {
    if (canSave) return void save()
    const label = lacking()
    if (label) { setFields(true); setMissing({ label }) }
  }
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
    if (!canSave || !current.ready || !notPast(start, allDay, clock(), drawn?.start) || client.state.writing[writeTarget] ||
        !isCurrent() || !current.sources.some(c => c.writable && c.id === calendar.id && c.manual === calendar.manual)) return
    if (line.current && !line.current.settle()) return refuse(client.words.get<typeof mine>(place)?.typing)
    const now = client.words.get<typeof mine>(place)
    const words = { title: read.title, start, end, ...(allDay && { all_day: true }), ...(at.trim() && { place: at.trim() }), ...(more?.notes && { notes: more.notes }) }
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
    const undo = () => undoEvent(client, activity, isCurrent)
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
      description: `${sayWhen(when)} · ${name}${action ? "" : " · Undo unavailable"}`,
      duration: 10_000,
      action,
    })
  }
  return (
    <DialogContent className={cn(tallDialog, !(fields && (guests || shared)) && "sm:max-w-md")}>
      <DialogTitle>New event</DialogTitle>
      <div ref={body} className={dialogFields}>
        <Input aria-label="Event title and time" autoFocus placeholder={drawn ? "Title" : "Guitar lesson Friday at 3"} maxLength={240} value={text} disabled={saving}
          onChange={e => changeTitle(e.target.value)}
          onKeyDown={onEnter(enter)} />
        <Understood known={known} ask={ask} overlap={overlap?.title} choices={<>
          {when.either !== undefined && !when.often && <Button size="xs" variant="outline" className="shrink-0 rounded-full" disabled={saving} onClick={() => change({ flipped: when.either })}>Make it {format(new Date(2000, 0, 1, 0, when.either), "h:mm a")}</Button>}
          {when.often && <Button size="xs" variant="outline" className="shrink-0 rounded-full" disabled={saving} onClick={() => change({ once: when.often })}>Just once</Button>}
        </>} edit={begun && !fields && <Button size="xs" variant="ghost" className="shrink-0 rounded-full" disabled={saving} onClick={() => { setFields(true); setMissing({ label: lacking() ?? "Date" }) }}>Edit</Button>} />
        {fields && <WhenRows when={when} place={at} saving={saving} onChange={change} onKeyDown={onEnter(enter)}>
          <select aria-label="Calendar" className={selectStyle} value={calendar?.id ?? ""} disabled={saving} onChange={e => change({ target: e.target.value })}>
            {!calendar && <option value="">Choose calendar</option>}
            {calendars.map(c => <option key={c.id} value={c.id} disabled={!labels.get(c.id)}>{labels.get(c.id) ?? `${c.name || "Unnamed calendar"} (same name as another)`}</option>)}
          </select>
        </WhenRows>}
        {fields && (guests || shared) && <>
          <SharedRows line={line} words={{ ...mine, repeat: repeat ?? undefined }} on={isDay(day) ? day : dayOf(clock())} disabled={saving} onChange={change} />
          <InlineError message={!guests ? "Guests and repeats need the Google Calendar account Remy uses. Choose one of its calendars, or take them off." : endsEarly ? "It stops repeating before it starts." : refused && mine?.typing === refused ? `“${refused}” isn’t an email address.` : undefined} />
        </>}
        {more?.notes && <p className="line-clamp-3 text-small whitespace-pre-wrap text-muted-foreground">{more.notes}</p>}
      </div>
      {fields && (guests || shared) && <TellRow told={add.map(({ email, name }) => ({ name: name ?? email, email }))} tell={tell} disabled={saving} onChange={(tell) => change({ tell })} />}
      {status && <p className="wrap-anywhere text-small text-muted-foreground">{status}</p>}
      <InlineError message={state.errors[writeTarget]} />
      <DialogFooter>
        <DialogClose asChild><Button size="sm" variant="ghost" onClick={() => { if (!saving) keep(undefined) }}>{saving ? "Close" : "Cancel"}</Button></DialogClose>
        <Button variant="primary" size="sm" className="rounded-full" disabled={!canSave} onClick={save}>{saving ? "Adding…" : "Add event"}</Button>
      </DialogFooter>
    </DialogContent>
  )
}

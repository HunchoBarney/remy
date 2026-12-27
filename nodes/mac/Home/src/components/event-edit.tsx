import { type ReactNode, useCallback, useEffect, useRef, useState } from "react"
import { X } from "lucide-react"
import { toast } from "sonner"
import { deleteTarget } from "@/bridge/held-deletes"
import type { CalEvent } from "@/bridge/types"
import { useNamedGuests } from "@/components/contact-search"
import { InlineError } from "@/components/inline-error"
import { Recipients, type Settles } from "@/components/mail/recipients"
import { PersonAvatar } from "@/components/person"
import { Button } from "@/components/ui/button"
import { DialogClose, DialogContent, DialogDescription, DialogFooter, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Switch } from "@/components/ui/switch"
import { Textarea } from "@/components/ui/textarea"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import { useWords } from "@/hooks/use-words"
import { addDays, asDetails, dayOf, type EventDetails, type EventGuest, type EventPlan, type EventWords, namesOf, patternOf, planOf, type Repeat, SAVE_WAIT_MS, sayRepeat, type Scope, seenOf, startAt, switchDay, unsaid, usualRepeats, WEEK, type Weekday, weekdayOf, wordsPlace } from "@/lib/event-edit"
import { cn } from "@/lib/utils"
import { useClient, useRemyState } from "@/state"

export const selectStyle = "h-8 w-full min-w-0 truncate rounded-lg border border-input bg-transparent px-2 text-body text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/50 disabled:opacity-60"
/** A dialog's own background is close to a picked toggle's, so these say it louder. */
const picked = "text-muted-foreground data-[state=on]:bg-foreground/15 data-[state=on]:text-foreground"
/** The fields scroll on a short window, and what a Save will do stays in sight above its button. */
export const tallDialog = "flex max-h-[90dvh] flex-col overflow-hidden sm:max-w-lg"
export const dialogFields = "-mx-4 grid min-h-0 shrink grid-cols-1 gap-4 overflow-y-auto px-4 py-1"
const SCOPES: Record<Scope, string> = { one: "This event", following: "This and following", all: "All events" }
const ANSWERS = { yes: "Going", no: "Not going", maybe: "Maybe", pending: "No answer yet" }
const DAYS: Record<Weekday, string> = { MO: "Monday", TU: "Tuesday", WE: "Wednesday", TH: "Thursday", FR: "Friday", SA: "Saturday", SU: "Sunday" }
const said = (repeat: Repeat, on: string) => { const words = sayRepeat({ ...repeat, until: undefined, count: undefined }, on); return words[0].toUpperCase() + words.slice(1) }

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[72px_minmax(0,1fr)] items-start gap-x-3">
      <span className="pt-1.5 text-small text-muted-foreground" aria-hidden>{label}</span>
      <div className="flex min-w-0 flex-col gap-2">{children}</div>
    </div>
  )
}

/** Which dates of a repeating event a Save or a Delete is for. */
function ScopeRow({ scopes, value, onChange, disabled }: { scopes: Scope[]; value: Scope; onChange: (scope: Scope) => void; disabled?: boolean }) {
  if (!scopes.length) return null
  return (
    <Row label="Applies to">
      {scopes.length === 1 ? <p className="pt-1.5 text-body">{SCOPES[scopes[0]]}</p> : (
        <ToggleGroup type="single" size="sm" variant="outline" spacing={0} value={value} disabled={disabled} onValueChange={(next) => next && onChange(next as Scope)} aria-label="Applies to">
          {scopes.map((scope) => <ToggleGroupItem key={scope} value={scope} className={cn("px-3", picked)}>{SCOPES[scope]}</ToggleGroupItem>)}
        </ToggleGroup>
      )}
    </Row>
  )
}

/** How an event on `on` repeats, and when that ends. */
export function RepeatRow({ value, on, onChange, disabled }: { value: Repeat | null; on: string; onChange: (repeat: Repeat | null) => void; disabled?: boolean }) {
  const usual = usualRepeats(on)
  const at = value ? usual.findIndex((one) => patternOf(one, on) === patternOf(value, on)) : -1
  const [own, setOwn] = useState(false)
  const custom = Boolean(value) && (own || at < 0)
  const { until, count } = value ?? {}
  const ends = until !== undefined ? "until" : count !== undefined ? "count" : "never"
  const put = (part: Partial<Repeat>) => value && onChange(clean({ ...value, ...part }))
  const pick = (choice: string) => {
    setOwn(choice === "own")
    if (choice === "none") onChange(null)
    else if (choice === "own") onChange(value ?? { every: "week" })
    else onChange(clean({ ...usual[Number(choice)], until, count }))
  }
  const days = value?.days ?? [weekdayOf(on)]
  return (
    <Row label="Repeat">
      <select aria-label="Repeat" className={selectStyle} disabled={disabled} value={!value ? "none" : custom ? "own" : String(at)} onChange={(e) => pick(e.target.value)}>
        <option value="none">Doesn’t repeat</option>
        {usual.map((one, i) => <option key={i} value={i}>{said(one, on)}</option>)}
        <option value="own">Custom</option>
      </select>
      {value && custom && (
        <div className="flex flex-wrap items-center gap-2">
          <span>Every</span>
          <Input type="number" min={1} max={999} aria-label="How often" className="w-16" disabled={disabled} value={value.interval ?? 1} onChange={(e) => put({ interval: Math.min(999, Math.max(1, Math.floor(Number(e.target.value)) || 1)) })} />
          <select aria-label="Days, weeks, months or years" className={cn(selectStyle, "w-24")} disabled={disabled} value={value.every} onChange={(e) => onChange(clean({ every: e.target.value as Repeat["every"], interval: value.interval, until, count }))}>
            {(["day", "week", "month", "year"] as const).map((unit) => <option key={unit} value={unit}>{value.interval ? unit + "s" : unit}</option>)}
          </select>
          {value.every === "week" && (
            <ToggleGroup type="multiple" size="sm" variant="outline" spacing={1} value={days} disabled={disabled} aria-label="On these days" onValueChange={(next) => next.length && put({ days: WEEK.filter((day) => next.includes(day)) })}>
              {WEEK.map((day) => <ToggleGroupItem key={day} value={day} aria-label={DAYS[day]} className={cn("w-8 rounded-full px-0", picked)}>{DAYS[day][0]}</ToggleGroupItem>)}
            </ToggleGroup>
          )}
        </div>
      )}
      {value && (
        <div className="grid grid-cols-2 gap-2">
          <select aria-label="Ends" className={selectStyle} disabled={disabled} value={ends} onChange={(e) => put({ until: e.target.value === "until" ? addDays(on, 91) : undefined, count: e.target.value === "count" ? 10 : undefined })}>
            <option value="never">Never ends</option>
            <option value="until">Ends on a date</option>
            <option value="count">Ends after</option>
          </select>
          {until !== undefined && <Input type="date" aria-label="Last date" min={on} disabled={disabled} value={until} onChange={(e) => e.target.value && put({ until: e.target.value })} />}
          {count !== undefined && (
            <label className="flex items-center gap-2"><Input type="number" min={1} max={999} aria-label="How many times" className="w-20" disabled={disabled} value={count} onChange={(e) => put({ count: Math.min(999, Math.max(1, Math.floor(Number(e.target.value)) || 1)) })} />{count === 1 ? "time" : "times"}</label>
          )}
        </div>
      )}
    </Row>
  )
}
const clean = ({ every, interval, days, nth, until, count }: Repeat): Repeat =>
  ({ every, ...(interval && interval > 1 && { interval }), ...(days && { days }), ...(nth && { nth }), ...(until && { until }), ...(count && { count }) })

type Guesting = Pick<EventWords, "add" | "remove" | "typing">
/** Who is coming, each with their answer, and a line to add more. */
export function GuestRow({ guests, words, onChange, line, disabled, fixed }: { guests: EventGuest[]; words: Guesting; onChange: (part: Guesting) => void; line: React.Ref<Settles>; disabled?: boolean; /** He can add guests but not take any off. */ fixed?: boolean }) {
  const named = useNamedGuests(guests)
  const is = (email: string) => (one: string) => one.toLowerCase() === email.toLowerCase()
  const added = (email?: string) => Boolean(email && words.add?.some((one) => is(email)(one.email)))
  const drop = (email: string) => added(email)
    ? onChange({ add: words.add?.filter((one) => !is(email)(one.email)) })
    : onChange({ remove: [...(words.remove ?? []), email] })
  return (
    <Row label="Guests">
      {!disabled && (
        <Recipients ref={line} label="Add guests" value={[]} without={guests.flatMap(({ email }) => email ?? [])} text={words.typing} onText={(typing) => onChange({ typing })}
          onChange={(emails, known) => {
            if (!emails.length) return
            const back = (email: string) => words.remove?.some(is(email))
            onChange({
              remove: words.remove?.filter((email) => !emails.some(is(email))),
              add: [...(words.add ?? []), ...emails.filter((email) => !back(email) && !guests.some((one) => one.email && is(email)(one.email))).map((email) => ({ email, ...(known.get(email.toLowerCase())?.name && { name: known.get(email.toLowerCase())!.name }) }))],
            })
          }} />
      )}
      {named.length > 0 && (
        <ul aria-label="Guests" className="-my-0.5 max-h-44 overflow-y-auto">
          {named.map((one, i) => {
            const fresh = added(one.email), name = one.you ? "You" : one.name
            return (
              <li key={one.email ?? i} className="flex min-h-9 items-center gap-2.5 py-0.5">
                <PersonAvatar person={one} size="sm" />
                <span className="min-w-0 flex-1">
                  <span className="block truncate leading-4">{name}{one.organizer && <span className="text-muted-foreground"> · Organizer</span>}</span>
                  {one.email && one.email !== one.name && !one.you && <span className="block truncate text-small text-muted-foreground">{one.email}</span>}
                </span>
                <span className="shrink-0 text-small text-muted-foreground">{fresh ? "New" : ANSWERS[one.status ?? "pending"]}</span>
                {!disabled && one.email && !one.you && !one.organizer && (fresh || !fixed)
                  ? <button type="button" aria-label={"Remove " + name} onClick={() => drop(one.email!)} className="grid size-6 shrink-0 place-items-center rounded-full text-muted-foreground outline-none hover:bg-foreground/10 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60"><X className="size-3" /></button>
                  : <span className="size-6 shrink-0" />}
              </li>
            )
          })}
        </ul>
      )}
    </Row>
  )
}

/** Whether Google emails the guests, saying who. */
export function TellRow({ told, tell, onChange, disabled, unlisted }: { told: EventPlan["told"]; tell: boolean; onChange: (tell: boolean) => void; disabled?: boolean; /** Google left some guests off its list. */ unlisted?: boolean }) {
  const named = useNamedGuests(told)
  if (!told.length && !unlisted) return null
  return (
    <Row label="Email">
      <label className="flex items-start gap-2.5 pt-1.5">
        <Switch size="sm" className="mt-0.5" checked={tell} disabled={disabled} onCheckedChange={onChange} aria-label="Email the guests" />
        <span className="min-w-0 wrap-anywhere">{tell ? `Google Calendar emails ${namesOf(unlisted ? [...named, { name: "guests it didn’t list" }] : named)}.` : "Nobody gets an email about this."}</span>
      </label>
    </Row>
  )
}

/** Whether its window is still open: what comes of a Save after he closed it has to be said elsewhere. */
function useOpen() {
  const open = useRef(true)
  useEffect(() => { open.current = true; return () => { open.current = false } }, [])
  return open
}

/** An event as Google has it now. `again` reads it once more; what was read before stays until then. */
function useDetails(event: CalEvent) {
  const client = useClient()
  const { connection } = useRemyState()
  const [details, setDetails] = useState<EventDetails>()
  const target = `event-open-${event.id}`
  const { id, calendar } = event
  const again = useCallback(async () => {
    const opened = await client.write({ type: "event.open", calendar, event: id }, target, "event.opened", 30_000)
    if (opened) setDetails(opened.details)
    return opened?.details
  }, [client, id, calendar, target])
  useEffect(() => { if (connection === "online") void again() }, [again, connection])
  return { details, again, target }
}

/** One Google event with everything he can change about it, saved together. */
export function EventEditor({ event, close }: { event: CalEvent; close: () => void }) {
  const client = useClient()
  const { writing, errors, connection } = useRemyState()
  const { details, again, target: opening } = useDetails(event)
  const [kept, keep] = useWords<EventWords>(wordsPlace(event.id))
  const words = kept ?? {}
  const line = useRef<Settles>(null)
  const here = useOpen()
  const target = `event-save-${event.id}`
  const saving = Boolean(writing[target])
  const shown = details ?? asDetails(event)
  const [lastDuration, setLastDuration] = useState<number>()
  const plan = planOf(words, shown, lastDuration)
  const half = words.half !== undefined
  const change = (part: Partial<EventWords>) => {
    if (part.from || part.to) setLastDuration(plan.all_day || part.all_day ? undefined : plan.duration)
    client.clearError(target)
    const now = client.words.get<EventWords>(wordsPlace(event.id))
    const next = Object.fromEntries(Object.entries({ ...now, ...part }).filter(([, value]) => value !== undefined && !(Array.isArray(value) && !value.length))) as EventWords
    keep(Object.keys(next).length ? next : undefined)
  }
  const locked = !details || saving || half
  const mine = !locked && shown.can === "change"
  const invites = !locked && shown.can !== "nothing"
  const tell = words.tell ?? true
  const changed = Object.keys(plan.change).length > 0
  const save = async () => {
    if (!details || client.state.writing[target] || !line.current?.settle() && invites) return
    const now = client.words.get<EventWords>(wordsPlace(event.id)) ?? {}
    const { change: next, wrong, scope, told } = planOf(now, details, lastDuration)
    if (wrong || (!Object.keys(next).length && !now.half)) return
    const press = now.press ?? crypto.randomUUID()
    keep({ ...now, press })
    const apply = client.edits.saving(event)
    const saved = await client.write({ type: "event.save", calendar: event.calendar, event: event.id, press, scope, tell: told.length > 0 && (now.tell ?? true), was: seenOf(details), change: next }, target, "event.saved", SAVE_WAIT_MS)
    const { title, start, end, all_day, place, notes, repeat } = next
    // Only what he changed here: he may have moved it on the grid meanwhile
    if (saved && !saved.half && repeat === undefined) apply(Object.fromEntries(Object.entries({ title, start, end, all_day, place, notes }).filter(([, value]) => value !== undefined)))
    client.refreshCalendar()
    if (saved?.half) {
      if (!here.current) toast.error(saved.said)
      return keep({ ...now, press, half: saved.said })
    }
    if (saved) {
      keep(undefined)
      toast.success(saved.said)
      return close()
    }
    if (!here.current) return void toast.error(client.state.errors[target] || "Not confirmed. Check your calendar.")
    if (!now.half) void again()
  }
  return (
    <DialogContent className={tallDialog} onOpenAutoFocus={(e) => e.preventDefault()}>
      <DialogTitle>Edit event</DialogTitle>
      <DialogDescription className={cn(details && shown.can === "change" && "sr-only")}>
        {!details ? errors[opening] ? "Remy couldn’t open this event." : connection === "online" ? "Opening it from Google Calendar…" : "Offline. Changes need a connection." :
          shown.can === "invite" ? "Only its organizer can change this event. You can add guests." : shown.can === "nothing" ? "Only its organizer can change this event." : "Changes are saved together."}
      </DialogDescription>
      {!details && <InlineError message={errors[opening]} onRetry={() => void again()} />}
      <div className={dialogFields}>
        <Input aria-label="Title" placeholder="Title" maxLength={200} disabled={!mine} value={plan.title} onChange={(e) => change({ title: e.target.value })} />
        <Row label="When">
          <div className="grid grid-cols-2 gap-2">
            <Input type="date" aria-label="Start date" disabled={!mine} value={plan.from[0]} onChange={(e) => change(startAt(words, plan, [e.target.value, plan.from[1]]))} />
            {!plan.all_day && <Input type="time" aria-label="Start time" disabled={!mine} value={plan.from[1]} onChange={(e) => change(startAt(words, plan, [plan.from[0], e.target.value]))} />}
            <Input type="date" aria-label="End date" min={plan.from[0]} disabled={!mine} value={plan.to[0]} onChange={(e) => change({ to: [e.target.value, plan.to[1]] })} className={cn(plan.all_day && "col-start-2")} />
            {!plan.all_day && <Input type="time" aria-label="End time" disabled={!mine} value={plan.to[1]} onChange={(e) => change({ to: [plan.to[0], e.target.value] })} />}
          </div>
          <label className="flex w-fit items-center gap-2.5"><Switch size="sm" checked={plan.all_day} disabled={!mine} aria-label="All day" onCheckedChange={(all_day) => change(switchDay(plan, all_day, details?.all_day))} />All day</label>
        </Row>
        {shown.rule && !shown.repeat
          ? <Row label="Repeat"><p className="pt-1.5 text-body">{shown.says ? shown.says[0].toUpperCase() + shown.says.slice(1) : "On its own dates"}. <span className="text-muted-foreground">Change how it repeats in Google Calendar.</span></p></Row>
          : <RepeatRow value={plan.repeat} on={plan.on || dayOf(shown.start)} disabled={!mine} onChange={(repeat) => change({ repeat })} />}
        <GuestRow line={line} guests={plan.guests} words={words} disabled={!invites} fixed={shown.can === "invite"} onChange={change} />
        <Row label="Place"><Input aria-label="Place" disabled={!mine} value={plan.place} maxLength={500} onChange={(e) => change({ place: e.target.value })} /></Row>
        <Row label="Notes"><Textarea aria-label="Notes" disabled={!mine} value={plan.notes} maxLength={8192} onChange={(e) => change({ notes: e.target.value })} className="max-h-40 min-h-16 resize-none text-body [field-sizing:content]" /></Row>
      </div>
      {(changed || half) && <ScopeRow scopes={plan.scopes} value={plan.scope} disabled={locked} onChange={(scope) => change({ scope })} />}
      {(changed || half) && shown.odd && plan.scopes.length && !plan.scopes.includes("following") ? <p className="text-small text-muted-foreground">{shown.odd === 1 ? "One later date was" : `${shown.odd} later dates were`} changed separately, so this can’t apply to this and following.</p> : null}
      {plan.reset ? <p className="text-small text-coral">{plan.reset === 1 ? "One date that was" : `${plan.reset} dates that were`} changed or deleted separately may go back to how the rest are.</p> : null}
      {(changed || half) && <TellRow told={plan.told} tell={tell} disabled={locked} onChange={(tell) => change({ tell })} />}
      {plan.wrong && <p role="alert" className="text-small text-destructive">{plan.wrong}</p>}
      <InlineError message={half ? errors[target] ?? words.half : errors[target]} />
      <DialogFooter>
        <DialogClose asChild><Button size="sm" variant="ghost" onClick={() => { if (!saving && !half) { keep(undefined); client.clearError(target) } }}>{saving || half ? "Close" : "Cancel"}</Button></DialogClose>
        {shown.can !== "nothing" && <Button variant="primary" size="sm" className="rounded-full" disabled={!details || saving || connection !== "online" || Boolean(plan.wrong) || !(changed || half || words.typing)} onClick={() => void save()}>{saving ? "Saving…" : half ? "Save again" : "Save"}</Button>}
      </DialogFooter>
    </DialogContent>
  )
}

/** Deleting an event other people are on, or one date of many. */
export function EventDeleter({ event, close }: { event: CalEvent; close: () => void }) {
  const client = useClient()
  const { writing, errors, connection } = useRemyState()
  const { details, again, target: opening } = useDetails(event)
  const [press] = useState(() => crypto.randomUUID())
  const [wanted, setScope] = useState<Scope>()
  const [tell, setTell] = useState(true)
  const here = useOpen()
  const target = deleteTarget(event)
  const deleting = Boolean(writing[target])
  const scopes = details?.scopes?.delete ?? []
  const scope = wanted && scopes.includes(wanted) ? wanted : scopes[0] ?? "one"
  const his = !details?.theirs, unlisted = his && Boolean(details?.unlisted)
  const told = his && details ? (scope === "one" ? details.guests : details.everyone ?? details.guests).filter((one) => !one.you) : []
  const remove = async () => {
    if (!details || client.state.writing[target]) return
    const saved = await client.write({ type: "event.delete", calendar: event.calendar, event: event.id, press, scope, tell: (told.length > 0 || unlisted) && tell, was: seenOf(details) }, target, "event.saved", SAVE_WAIT_MS)
    client.refreshCalendar()
    if (!saved) return void (here.current ? again() : toast.error(client.state.errors[target] || "Not confirmed. Check your calendar."))
    client.words.set(wordsPlace(event.id), undefined)
    toast.success(saved.said)
    close()
  }
  return (
    <DialogContent className="grid-cols-1 sm:max-w-lg">
      <DialogTitle className="pr-8 wrap-anywhere">Delete “{details?.title ?? event.title}”?</DialogTitle>
      <DialogDescription>
        {!details ? errors[opening] ? "Remy couldn’t open this event." : connection === "online" ? "Opening it from Google Calendar…" : "Offline. Changes need a connection." :
          his ? "Remy can’t undo this." : "This only takes it off your calendar. Nobody is told."}
      </DialogDescription>
      {!details && <InlineError message={errors[opening]} onRetry={() => void again()} />}
      <ScopeRow scopes={scopes} value={scope} disabled={deleting} onChange={setScope} />
      <TellRow told={told} unlisted={unlisted} tell={tell} disabled={deleting} onChange={setTell} />
      <InlineError message={errors[target]} />
      <DialogFooter>
        <DialogClose asChild><Button size="sm" variant="ghost">{deleting ? "Close" : "Cancel"}</Button></DialogClose>
        <Button size="sm" variant="destructive" className="rounded-full" disabled={!details || deleting || connection !== "online"} onClick={() => void remove()}>{deleting ? "Deleting…" : "Delete"}</Button>
      </DialogFooter>
    </DialogContent>
  )
}

/** Deleting an event Google isn't asked about first, when others are on it or it repeats: an Outlook one, or the Mac's own. */
export function SharedDeleter({ event, close }: { event: CalEvent; close: () => void }) {
  const client = useClient()
  const { writing, connection } = useRemyState()
  const [wrong, setWrong] = useState<string>()
  const here = useOpen()
  const mac = event.id.startsWith("mac:")
  const teller = mac ? "Calendar" : event.id.startsWith("outlook:") && "Outlook"
  const people = event.guest_list ?? event.attendees ?? []
  const others = useNamedGuests(people.filter((one) => !one.you))
  const theirs = people.some((one) => one.organizer && !one.you)
  const deleting = Boolean(writing[deleteTarget(event)])
  const remove = async () => {
    setWrong(undefined)
    const wrong = await client.deletes.send(event, false)
    if (!here.current) return void (wrong && toast.error(`“${event.title}”: ${wrong}`))
    if (wrong) setWrong(wrong)
    else close()
  }
  return (
    <DialogContent className="grid-cols-1 sm:max-w-lg">
      <DialogTitle className="pr-8 wrap-anywhere">Delete “{event.title}”?</DialogTitle>
      <DialogDescription className="wrap-anywhere">
        {!mac && connection !== "online" ? "Offline. Changes need a connection." : [
          event.repeats && "This only deletes this date.",
          unsaid(event) && "If it repeats, this only deletes this date. If others are invited, Calendar may tell them it’s cancelled.",
          teller && others.length > 0 && !theirs && `${teller} may tell ${namesOf(others)} it’s cancelled.`,
          "Remy can’t undo this.",
        ].filter(Boolean).join(" ")}
      </DialogDescription>
      <InlineError message={wrong} />
      <DialogFooter>
        <DialogClose asChild><Button size="sm" variant="ghost">{deleting ? "Close" : "Cancel"}</Button></DialogClose>
        <Button size="sm" variant="destructive" className="rounded-full" disabled={deleting || (!mac && connection !== "online")} onClick={() => void remove()}>{deleting ? "Deleting…" : "Delete"}</Button>
      </DialogFooter>
    </DialogContent>
  )
}

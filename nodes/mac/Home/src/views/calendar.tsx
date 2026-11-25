import { useState } from "react"
import { Car, MapPin, Trash2, Video } from "lucide-react"
import { toast } from "sonner"
import { EventCalendar } from "@/components/event-calendar"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { SourceIcon } from "@/components/source-icon"
import { InlineError } from "@/components/inline-error"
import type { CalEvent, CalendarSource } from "@/bridge/types"
import { clock } from "@/lib/clock"
import { useClient, useRemyState } from "@/state"
import { useCalendarLib } from "@/lib/prototype"
import { CalendarCN } from "@/views/calendar-cn"
import { CalendarOrigin } from "@/views/calendar-origin"
import { CalendarIlamy } from "@/views/calendar-ilamy"

const time = (ms: number) => new Date(ms).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })
const pad = (n: number) => String(n).padStart(2, "0")
const dateInput = (ms: number) => { const d = new Date(ms); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` }
const timeInput = (ms: number) => { const d = new Date(ms); return `${pad(d.getHours())}:${pad(d.getMinutes())}` }
const join = (date: string, t: string) => new Date(`${date}T${t}`).getTime()

type Draft = { id?: string; calendar: string; title: string; date: string; start: string; end: string; place: string; all_day: boolean }

function Editor({ draft, calendars, onClose }: { draft: Draft; calendars: CalendarSource[]; onClose: () => void }) {
  const client = useClient()
  const [d, setD] = useState(draft)
  const save = () => {
    const event = { calendar: d.calendar, title: d.title.trim(), start: join(d.date, d.all_day ? "00:00" : d.start), end: d.all_day ? join(d.date, "00:00") + 86_400_000 : join(d.date, d.end), place: d.place.trim() || undefined, all_day: d.all_day || undefined }
    if (d.id) client.send({ type: "calendar.update", event: { ...event, id: d.id } }, "calendar-edit")
    else client.send({ type: "calendar.create", event }, "calendar-edit")
    toast(d.id ? "Event updated" : "Event added", { description: `${event.title} · ${calendars.find((c) => c.id === d.calendar)?.name}` })
    onClose()
  }
  const field = "h-8 rounded-md border bg-background px-2 text-[13px] outline-none focus-visible:border-ring/60"
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-[440px]">
        <DialogHeader>
          <DialogTitle>{d.id ? "Edit event" : "New event"}</DialogTitle>
          <DialogDescription>Or tell Remy: “Hey Remy, add lunch with Jordan on Friday at 1.”</DialogDescription>
        </DialogHeader>
        <div className="grid gap-2.5">
          <Input autoFocus value={d.title} onChange={(e) => setD({ ...d, title: e.target.value })} placeholder="Title" aria-label="Title" />
          <div className="flex flex-wrap items-center gap-2">
            <input type="date" value={d.date} onChange={(e) => setD({ ...d, date: e.target.value })} className={field} aria-label="Date" />
            {!d.all_day && <><input type="time" value={d.start} onChange={(e) => setD({ ...d, start: e.target.value })} className={field} aria-label="Starts" /><span className="text-muted-foreground">–</span><input type="time" value={d.end} onChange={(e) => setD({ ...d, end: e.target.value })} className={field} aria-label="Ends" /></>}
            <label className="flex items-center gap-1.5 text-[12.5px] text-muted-foreground"><input type="checkbox" checked={d.all_day} onChange={(e) => setD({ ...d, all_day: e.target.checked })} /> All day</label>
          </div>
          <Input value={d.place} onChange={(e) => setD({ ...d, place: e.target.value })} placeholder="Place or video link (optional)" aria-label="Place" />
          <select value={d.calendar} onChange={(e) => setD({ ...d, calendar: e.target.value })} className={field} aria-label="Calendar">
            {calendars.filter((c) => c.writable).map((c) => <option key={c.id} value={c.id}>{c.name} · {c.account}</option>)}
          </select>
        </div>
        <DialogFooter>
          <Button variant="ghost" className="rounded-full" onClick={onClose}>Cancel</Button>
          <Button className="rounded-full active:scale-[0.97]" disabled={!d.title.trim()} onClick={save}>{d.id ? "Save" : "Add event"}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function Details({ event, calendar, onEdit, onClose }: { event: CalEvent; calendar?: CalendarSource; onEdit: () => void; onClose: () => void }) {
  const client = useClient()
  const live = event.link && event.start - clock() < 15 * 60_000 && event.end > clock()
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-[400px]">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2"><span className="size-2.5 shrink-0 rounded-full" style={{ background: calendar?.color }} />{event.title}</DialogTitle>
          <DialogDescription className="tabular">{new Date(event.start).toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric" })}{event.all_day ? " · All day" : ` · ${time(event.start)} – ${time(event.end)}`}</DialogDescription>
        </DialogHeader>
        <div className="space-y-2 text-[13px]">
          {event.place && <p className="flex items-center gap-2 text-muted-foreground">{event.link ? <Video className="size-3.5" /> : <MapPin className="size-3.5" />}{event.place}</p>}
          {event.leave_by && <p className="flex items-center gap-2 rounded-lg bg-blue/8 px-2.5 py-1.5 text-blue dark:bg-blue/14"><Car className="size-3.5" />Leave by {time(event.leave_by)}{event.travel ? ` · ${event.travel}` : ""}</p>}
          {event.notes && <p className="text-muted-foreground">{event.notes}</p>}
          {calendar && <p className="flex items-center gap-1.5 text-[12px] text-muted-foreground"><SourceIcon source={calendar.source} mac="Calendar" className="size-3.5" />{calendar.name} · {calendar.account}</p>}
        </div>
        <DialogFooter className="sm:justify-between">
          {calendar?.writable ? (
            <Button variant="ghost" size="sm" className="rounded-full text-muted-foreground" onClick={() => { client.send({ type: "calendar.delete", event: event.id }, "calendar-edit"); toast("Event deleted", { description: event.title }); onClose() }}><Trash2 /> Delete</Button>
          ) : <span className="text-[12px] text-faint">Read-only calendar</span>}
          <span className="flex gap-1.5">
            {calendar?.writable && <Button variant="outline" size="sm" className="rounded-full" onClick={onEdit}>Edit</Button>}
            {event.link && <Button size="sm" variant={live ? "default" : "secondary"} className="rounded-full active:scale-[0.97]" onClick={() => client.send({ type: "open", target: event.link! })}><Video /> Join</Button>}
          </span>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export function CalendarView() {
  const client = useClient()
  const { calendar, apps, errors } = useRemyState()
  const [open, setOpen] = useState<CalEvent | null>(null)
  const [draft, setDraft] = useState<Draft | null>(null)
  const calendars = calendar?.calendars ?? []
  const byId = new Map(calendars.map((c) => [c.id, c]))
  const shown = new Set(calendars.filter((c) => c.shown).map((c) => c.id))
  const writable = calendars.filter((c) => c.writable)
  const fallback = writable.find((c) => c.source !== "remy")?.id ?? writable[0]?.id ?? "remy"
  const connected = new Set(apps.map((a) => a.slug))
  const missing = [["googlecalendar", "Google Calendar"], ["outlook", "Outlook"]].filter(([s]) => !connected.has(s))
  const accounts = [...new Set(calendars.map((c) => c.account ?? ""))]
  const blank = (start: number, end: number, all_day = false): Draft => ({ calendar: fallback, title: "", date: dateInput(start), start: timeInput(start), end: timeInput(end), place: "", all_day })
  const lib = useCalendarLib()
  const events = calendar?.events ?? []
  const addCalendar = missing.length > 0 && (
    <section className="px-1">
      <h2 className="mb-1.5 px-1 text-[11px] font-semibold text-muted-foreground">Add a calendar</h2>
      <div className="space-y-1">
        {missing.map(([slug, name]) => (
          <Button key={slug} size="sm" variant="outline" className="h-8 w-full justify-start gap-2 rounded-lg px-2 text-[12.5px] font-normal" onClick={() => client.send({ type: "apps.connect", slug }, `connect-${slug}`)}>
            <SourceIcon source={slug} mac="Calendar" />{name}
          </Button>
        ))}
      </div>
      <p className="mt-2 px-1 text-[11px] leading-[15px] text-faint">Your Mac's calendars show up on their own. No calendar? Remy keeps one for you.</p>
    </section>
  )
  const error = <InlineError message={errors["calendar-edit"] ?? errors.calendar} onDismiss={() => { client.clearError("calendar-edit"); client.clearError("calendar") }} />
  const dialogs = (
    <>
      {open && <Details event={open} calendar={byId.get(open.calendar)} onClose={() => setOpen(null)} onEdit={() => { setDraft({ id: open.id, calendar: open.calendar, title: open.title, date: dateInput(open.start), start: timeInput(open.start), end: timeInput(open.end), place: open.place ?? "", all_day: Boolean(open.all_day) }); setOpen(null) }} />}
      {draft && <Editor draft={draft} calendars={calendars} onClose={() => setDraft(null)} />}
    </>
  )
  if (lib === "calendarcn") {
    return (
      <div className="h-full min-h-0 px-6 pt-1 pb-6">
        <CalendarCN events={events} calendars={calendars} fallback={fallback} footer={<>{addCalendar}{error}</>} />
      </div>
    )
  }
  const shownEvents = events.filter((e) => shown.has(e.calendar))
  return (
    <div className="flex h-full min-h-0 gap-6 px-6 pt-1 pb-6">
      <aside className="w-[200px] shrink-0 space-y-5 overflow-y-auto pt-1 max-[900px]:hidden" aria-label="Calendars">
        {accounts.map((acc) => (
          <section key={acc}>
            <h2 className="mb-1 px-1 text-[11px] font-semibold text-muted-foreground">{acc}</h2>
            {calendars.filter((c) => (c.account ?? "") === acc).map((c) => (
              <label key={c.id} className="flex cursor-pointer items-center gap-2 rounded-md px-1 py-1 text-[13px] hover:bg-muted/60">
                <input type="checkbox" checked={c.shown} onChange={(e) => client.send({ type: "calendar.show", calendar: c.id, shown: e.target.checked }, "calendar")} className="size-3.5 rounded" style={{ accentColor: c.color }} />
                <span className="min-w-0 flex-1 truncate">{c.name}</span>
                <SourceIcon source={c.source} mac="Calendar" className="size-3.5 opacity-70" />
              </label>
            ))}
          </section>
        ))}
        {addCalendar}
        {error}
      </aside>
      <div className="min-w-0 flex-1">
        {lib === "origin" && <CalendarOrigin events={shownEvents} calendars={calendars} fallback={fallback} />}
        {lib === "ilamy" && <CalendarIlamy events={shownEvents} calendars={calendars} fallback={fallback} onOpen={setOpen} />}
        {lib === "fullcalendar" && (
          <EventCalendar
            className="h-full"
            height="100%"
            availableViews={["timeGridWeek", "timeGridDay", "dayGridMonth"]}
            nowIndicator
            navLinks
            selectable
            dayMaxEvents
            scrollTime="08:00:00"
            addButton={{ text: "New event", isPrimary: true, click: () => { const s = Math.ceil(clock() / 1_800_000) * 1_800_000; setDraft(blank(s, s + 3_600_000)) } }}
            datesSet={(info) => client.loadCalendar(info.start.getTime(), info.end.getTime())}
            select={(info) => setDraft(blank(info.start.getTime(), info.end.getTime(), info.allDay))}
            eventClick={(info) => { const e = events.find((x) => x.id === info.event.id); if (e) setOpen(e) }}
            events={shownEvents.map((e) => ({ id: e.id, title: e.title, start: new Date(e.start), end: new Date(e.end), allDay: e.all_day, color: byId.get(e.calendar)?.color }))}
          />
        )}
      </div>
      {dialogs}
    </div>
  )
}

import { useEffect, useState } from "react"
import { ArrowUpRight, Car, Check, Clock, MapPin, MoreHorizontal, PenLine, Video } from "lucide-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { Textarea } from "@/components/ui/textarea"
import { TextShimmer } from "@/components/ui/text-shimmer"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import type { FeedItem, Suggestion, Task } from "@/bridge/types"
import { ago, clock as timeOf, dayLabel } from "@/lib/format"
import { clock } from "@/lib/clock"
import { href } from "@/lib/calendar-adapt"
import { openDetail, useDetail } from "@/lib/detail"
import { cn } from "@/lib/utils"
import { useClient, useRemyState } from "@/state"
import type { View } from "@/shell"
import { AppLogo } from "./app-logo"
import { DetailSheet, Fact } from "./detail-sheet"
import { InlineError } from "./inline-error"
import { SourceIcon } from "./source-icon"

export const suggestionKinds = {
  nudge: { label: "Heads up", dot: "bg-blue" },
  follow_up: { label: "Follow-up", dot: "bg-coral" },
  offer: { label: "Offer", dot: "bg-lime-600 dark:bg-lime-400" },
  brief: { label: "Brief", dot: "bg-amber-500" },
} as const

const taskApps: Record<string, string> = { mac: "Reminders", remy: "Remy", linear: "Linear", todoist: "Todoist", asana: "Asana", notion: "Notion", googletasks: "Google Tasks", microsoft_todo: "Microsoft To Do", ticktick: "TickTick" }
const close = () => openDetail(null)

function Thread({ item, container, open }: { item: FeedItem; container: HTMLElement | null; open: boolean }) {
  const client = useClient()
  const { apps, errors } = useRemyState()
  const app = apps.find((a) => a.slug === item.app)
  const replyable = item.kind === "reply" || item.kind === "mention"
  const [text, setText] = useState(item.draft ?? "")
  const [drafting, setDrafting] = useState(false)
  useEffect(() => {
    if (item.draft && drafting) { setText(item.draft); setDrafting(false) }
  }, [item.draft, drafting])
  const target = `feed-${item.id}`
  const act = (action: "done" | "snooze" | "mute" | "rsvp", extra: { until?: number; answer?: "yes" | "no" | "maybe" } = {}) => { client.send({ type: "feed.act", item: item.id, action, ...extra }, target); close() }
  const tonight = new Date(clock()); tonight.setHours(18, 0, 0, 0)
  const tomorrow = new Date(clock()); tomorrow.setDate(tomorrow.getDate() + 1); tomorrow.setHours(9, 0, 0, 0)
  const name = app?.name ?? item.app
  const send = () => {
    client.send({ type: "feed.send", replies: [{ item: item.id, text: text.trim() }] }, "drafts")
    toast(`Sent to ${item.from?.name ?? name}`, { description: name })
    close()
  }
  return (
    <DetailSheet
      open={open}
      onOpenChange={(o) => !o && close()}
      container={container}
      eyebrow={<><AppLogo src={app?.logo} name={name} className="size-4" /><span className="truncate">{name}{item.from?.handle ? ` · ${item.from.handle}` : ""}</span><span className="text-faint">·</span><span className="shrink-0 tabular">{ago(item.at, clock())}</span></>}
      title={item.title}
      info={item.why}
      footer={
        <>
          {replyable ? (
            <Button size="sm" className="rounded-full px-3.5" disabled={!text.trim()} onClick={send}>Send reply</Button>
          ) : item.kind === "invite" ? (
            <Button size="sm" className="rounded-full px-3.5" onClick={() => act("rsvp", { answer: "yes" })}>Accept</Button>
          ) : null}
          <Button size="sm" variant="ghost" className="rounded-full px-3" onClick={() => client.send({ type: "open", target: item.url ?? item.app })}>Open in {name} <ArrowUpRight /></Button>
          <DropdownMenu>
            <DropdownMenuTrigger asChild><Button size="icon-sm" variant="ghost" aria-label="More" className="ml-auto rounded-full text-muted-foreground"><MoreHorizontal /></Button></DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-52">
              <DropdownMenuItem onSelect={() => { act("done"); toast("Marked done") }}>Mark done</DropdownMenuItem>
              <DropdownMenuItem onSelect={() => act("snooze", { until: tonight.getTime() })}>Snooze until 6 PM</DropdownMenuItem>
              <DropdownMenuItem onSelect={() => act("snooze", { until: tomorrow.getTime() })}>Snooze until tomorrow</DropdownMenuItem>
              {item.from && (
                <>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem onSelect={() => { act("mute"); toast(`Muted ${item.from!.name}`, { action: { label: "Undo", onClick: () => client.send({ type: "feed.unmute", app: item.app, sender: item.from!.id ?? item.from!.name }, target) } }) }}>Mute {item.from.name}</DropdownMenuItem>
                </>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        </>
      }
    >
      <div className="rounded-card bg-muted/60 px-3.5 py-3">
        {item.from && <p className="text-small font-medium">{item.from.name}</p>}
        <p className="mt-0.5 text-body text-pretty">{item.snippet ?? item.title}</p>
      </div>
      {replyable && (
        <div className="mt-5">
          <div className="mb-1.5 flex items-center justify-end">
            <Button size="xs" variant="ghost" className="rounded-full text-muted-foreground" disabled={drafting} onClick={() => { setDrafting(true); client.send({ type: "feed.draft", items: [item.id] }, "drafts") }}>
              <PenLine /> {text ? "Redraft" : "Draft with Remy"}
            </Button>
          </div>
          <div className="relative">
            <Textarea id="reply" aria-label="Reply" value={text} onChange={(e) => setText(e.target.value)} placeholder={drafting ? "" : `Reply to ${item.from?.name ?? name}`} className="min-h-28 rounded-card text-body" />
            {drafting && <TextShimmer as="span" duration={1.4} className="pointer-events-none absolute top-2.5 left-3 text-body">Drafting</TextShimmer>}
          </div>
        </div>
      )}
      <InlineError message={errors[target] ?? errors.drafts} onDismiss={() => { client.clearError(target); client.clearError("drafts") }} />
    </DetailSheet>
  )
}

function SuggestionDetail({ s, container, open }: { s: Suggestion; container: HTMLElement | null; open: boolean }) {
  const client = useClient()
  const { apps } = useRemyState()
  const k = suggestionKinds[s.kind]
  const act = (action: "accept" | "dismiss" | "snooze" | "never", until?: number) => { client.send({ type: "suggestion.act", suggestion: s.id, action, until }, `suggestion-${s.id}`); close() }
  const logo = new Map(apps.map((a) => [a.slug, a.logo]))
  return (
    <DetailSheet
      open={open}
      onOpenChange={(o) => !o && close()}
      container={container}
      eyebrow={<><span className={cn("size-1.5 rounded-full", k.dot)} />{k.label}{s.expires_at && <><span className="text-faint">·</span><span className="tabular">until {timeOf(s.expires_at)}</span></>}</>}
      title={s.title}
      info={s.why}
      footer={
        <>
          {s.offer && <Button size="sm" className="rounded-full px-3.5" onClick={() => { act("accept"); toast(s.offer!.label, { description: s.offer!.request }) }}>{s.offer.label}</Button>}
          {s.kind !== "brief" && <Button size="sm" variant="ghost" className="rounded-full px-3" onClick={() => act("snooze", clock() + 3_600_000)}>In an hour</Button>}
          <DropdownMenu>
            <DropdownMenuTrigger asChild><Button size="icon-sm" variant="ghost" aria-label="More" className="ml-auto rounded-full text-muted-foreground"><MoreHorizontal /></Button></DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-60">
              <DropdownMenuItem onSelect={() => act("dismiss")}>Dismiss</DropdownMenuItem>
              {s.rule && <DropdownMenuItem onSelect={() => { act("never"); toast(`Remy won't suggest ${s.rule!.label}`) }}>Stop suggesting {s.rule.label}</DropdownMenuItem>}
            </DropdownMenuContent>
          </DropdownMenu>
        </>
      }
    >
      {s.detail && <p className="text-body text-muted-foreground">{s.detail}</p>}
      {s.items && (
        <ul className="-mx-3 mt-3">
          {s.items.map((i) => (
            <li key={i.title}>
              <button onClick={() => client.send({ type: "open", target: i.url ?? i.app })} className="flex w-full items-start gap-3 rounded-row px-3 py-2 text-left transition-colors duration-150 hover:bg-muted/70 active:bg-muted">
                <AppLogo src={logo.get(i.app) ?? `https://logos.composio.dev/api/${i.app}`} name={i.app} className="mt-0.5 size-4 rounded" />
                <span className="min-w-0 flex-1">
                  <span className="block text-body">{i.title}</span>
                  <span className="block text-small text-muted-foreground">{i.why}</span>
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </DetailSheet>
  )
}

function TaskDetail({ task, container, open }: { task: Task; container: HTMLElement | null; open: boolean }) {
  const client = useClient()
  const { tasks } = useRemyState()
  const list = tasks?.lists.find((l) => l.id === task.list)
  const app = taskApps[list?.source ?? "remy"] ?? list?.source ?? "Tasks"
  const now = clock()
  const due = task.due === undefined ? "None" : `${dayLabel(task.due, now)}${task.due_all_day ? "" : `, ${timeOf(task.due)}`}`
  return (
    <DetailSheet
      open={open}
      onOpenChange={(o) => !o && close()}
      container={container}
      eyebrow={<><SourceIcon source={list?.source ?? "remy"} mac="Reminders" className="size-3.5" /><span className="truncate">{list?.source === "mac" || list?.source === "remy" ? list.name : `${app} · ${list?.name ?? ""}`}</span></>}
      title={<span className={cn(task.done && "text-muted-foreground line-through decoration-faint")}>{task.title}</span>}
      footer={
        <>
          <Button size="sm" className="rounded-full px-3.5" onClick={() => { client.completeTask(task.id, !task.done); if (!task.done) close() }}><Check /> {task.done ? "Mark not done" : "Complete"}</Button>
          {task.url && <Button size="sm" variant="ghost" className="rounded-full px-3" onClick={() => client.send({ type: "open", target: task.url! })}>Open in {app} <ArrowUpRight /></Button>}
        </>
      }
    >
      <Fact label="Due"><span className={cn("tabular", !task.done && task.due !== undefined && task.due < now && "text-coral")}>{due}</span></Fact>
      {task.priority && <Fact label="Priority"><span className="capitalize">{task.priority}</span></Fact>}
      {task.notes && <p className="mt-4 text-body whitespace-pre-wrap text-pretty">{task.notes}</p>}
    </DetailSheet>
  )
}

function EventDetail({ id, container, go, open }: { id: string; container: HTMLElement | null; go: (view: View) => void; open: boolean }) {
  const client = useClient()
  const { calendar, agenda } = useRemyState()
  const full = calendar?.events.find((e) => e.id === id)
  const brief = agenda.find((a) => a.id === id)
  const e = full ?? (brief && { id, calendar: "", title: brief.title, start: brief.at, end: brief.end ?? brief.at, place: brief.place, link: brief.link, notes: undefined, leave_by: undefined, travel: undefined, all_day: false })
  if (!e) return null
  const cal = calendar?.calendars.find((c) => c.id === e.calendar)
  const now = clock()
  const virtual = Boolean(e.link)
  return (
    <DetailSheet
      open={open}
      onOpenChange={(o) => !o && close()}
      container={container}
      eyebrow={cal ? <><span className="size-2 rounded-full" style={{ background: cal.color }} /><span className="truncate">{cal.name}</span></> : <span>{dayLabel(e.start, now)}</span>}
      title={e.title}
      footer={
        <>
          {e.link && <Button size="sm" className="rounded-full px-3.5" onClick={() => { client.send({ type: "open", target: href(e.link!) }); close() }}><Video /> Join</Button>}
          {!virtual && e.place && <Button size="sm" variant={e.link ? "ghost" : "default"} className="rounded-full px-3.5" onClick={() => client.send({ type: "open", target: `https://maps.apple.com/?daddr=${encodeURIComponent(e.place!)}` })}><MapPin /> Directions</Button>}
          <Button size="sm" variant="ghost" className="rounded-full px-3" onClick={() => { close(); go("calendar") }}>Open in Calendar</Button>
        </>
      }
    >
      <Fact label="When"><span className="tabular">{e.all_day ? dayLabel(e.start, now) : `${dayLabel(e.start, now)}, ${timeOf(e.start)} – ${timeOf(e.end)}`}</span></Fact>
      {e.place && <Fact label={virtual ? "Call" : "Where"}>{e.place}</Fact>}
      {e.leave_by && (
        <div className="mt-3 flex items-center gap-2.5 rounded-card bg-event-blue-bg px-3 py-2.5 text-body text-event-blue-strong" role="note">
          <Car className="size-4 shrink-0" />
          <span className="flex-1">Leave by <span className="font-medium tabular">{timeOf(e.leave_by)}</span>{e.travel && <> · {e.travel}</>}</span>
          {e.leave_by > now && <span className="flex items-center gap-1 text-small tabular opacity-80"><Clock className="size-3" />{Math.max(1, Math.round((e.leave_by - now) / 60_000))} min</span>}
        </div>
      )}
      {e.notes && <p className="mt-4 text-body whitespace-pre-wrap text-pretty">{e.notes}</p>}
    </DetailSheet>
  )
}

export function DetailHost({ container, go }: { container: HTMLElement | null; go: (view: View) => void }) {
  const current = useDetail()
  const { feed, suggestions, tasks } = useRemyState()
  const [last, setLast] = useState(current)
  useEffect(() => {
    if (current) return setLast(current)
    const timer = setTimeout(() => setLast(null), 220)
    return () => clearTimeout(timer)
  }, [current])
  const detail = current ?? last
  const open = current !== null
  if (!detail) return null
  if (detail.kind === "feed") {
    const item = feed.find((f) => f.id === detail.id)
    return item ? <Thread key={item.id} item={item} container={container} open={open} /> : null
  }
  if (detail.kind === "suggestion") {
    const s = suggestions.find((x) => x.id === detail.id)
    return s ? <SuggestionDetail key={s.id} s={s} container={container} open={open} /> : null
  }
  if (detail.kind === "task") {
    const t = tasks?.tasks.find((x) => x.id === detail.id)
    return t ? <TaskDetail key={t.id} task={t} container={container} open={open} /> : null
  }
  return <EventDetail key={detail.id} id={detail.id} container={container} go={go} open={open} />
}

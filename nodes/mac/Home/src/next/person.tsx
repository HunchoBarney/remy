import type { ReactNode } from "react"
import { CalendarDays, CircleDot, Lightbulb } from "lucide-react"
import { useDirectory } from "@/components/contact-search"
import type { Contact } from "@/lib/contacts"
import { openDetail } from "@/lib/detail"
import { ago, clock as timeOf, dayLabel } from "@/lib/format"
import { useRemyState } from "@/state"
import { ContactsView } from "@/views/contacts"
import { closed } from "@/work/model"
import { useWork } from "@/work/store"
import { agentOf, AppMark, Dot, Face, IssueGlyph, useMinute } from "./bits"
import { DidRow } from "./did"
import { issuePlace, threadPlace, type Route } from "./route"

function Part({ title, children }: { title: string; children: ReactNode[] }) {
  if (!children.length) return null
  return <section aria-label={title} className="mt-5"><h3 className="mb-1 text-meta font-medium text-muted-foreground">{title}</h3><div className="-mx-2">{children}</div></section>
}
function Line({ lead, title, note, end, onClick }: { lead: ReactNode; title: string; note?: ReactNode; end?: ReactNode; onClick?: () => void }) {
  const body = <><span className="grid w-5 shrink-0 place-items-center">{lead}</span><span className="min-w-0 flex-1"><span dir="auto" className="block truncate font-medium">{title}</span>{note && <span dir="auto" className="block truncate text-small text-muted-foreground">{note}</span>}</span>{end && <span className="shrink-0 text-small text-faint tabular">{end}</span>}</>
  const line = "flex w-full items-center gap-2.5 rounded-row px-2 py-1.5 text-left text-body"
  return onClick ? <button onClick={onClick} className={line + " outline-none hover:bg-muted/70 focus-visible:ring-2 focus-visible:ring-ring/50"}>{body}</button> : <div className={line}>{body}</div>
}

/** Whether words are about this person: his full name, or his first name when nobody else here has it. */
export function namesPerson(person: Pick<Contact, "id" | "name">, everyone: Pick<Contact, "id" | "name">[]) {
  const first = (name: string) => name.trim().split(/\s+/)[0].toLowerCase()
  const shared = everyone.some((p) => p.id !== person.id && first(p.name) === first(person.name))
  const name = shared ? person.name.trim().toLowerCase() : first(person.name)
  const pattern = name.length > 2 && new RegExp("(?<![\\p{L}\\p{N}])" + name.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&") + "(?![\\p{L}\\p{N}])", "u")
  return (text?: string) => Boolean(pattern && text && pattern.test(text.toLowerCase()))
}

export const People = ({ route }: { route: Route }) => <ContactsView more={(person) => <PersonMore person={person} route={route} />} />

/** What the rest of the app knows about someone: what waits, when he sees them next, and what Remy did. */
function PersonMore({ person, route }: { person: Contact; route: Route }) {
  const work = useWork()
  const { feed, calendar, facts, apps } = useRemyState()
  const { people } = useDirectory()
  const now = useMinute()
  const named = namesPerson(person, people)
  const emails = new Set(person.emails.map((e) => e.toLowerCase()))
  const them = (p?: { name: string; email?: string; handle?: string }) => Boolean(p && ([p.email, p.handle].some((e) => e && emails.has(e.toLowerCase())) || p.name === person.name))
  const waiting = feed.filter((f) => them(f.from) && f.kind !== "waiting").slice(0, 4)
  const events = (calendar?.events ?? []).filter((e) => e.end > now && (e.attendees?.some(them) || named(e.title))).sort((a, b) => a.start - b.start).slice(0, 4)
  const threads = work.threads.filter((t) => named(t.title) || named(t.about?.label)).slice(0, 4)
  const todos = work.issues.filter((i) => !closed(i) && named(i.title)).slice(0, 4)
  const known = facts.filter((f) => named(f.text)).slice(0, 4)
  const did = work.did.filter((d) => named(d.text) || named(d.about)).slice(0, 4)
  return (
    <div>
      <Part title="Needs you">{waiting.map((f) => { const app = apps.find((a) => a.slug === f.app); return <Line key={f.id} lead={<AppMark slug={f.app} className="size-4" />} title={f.title} note={f.ask ?? f.snippet ?? app?.name} end={ago(f.at, now)} onClick={() => openDetail({ kind: "feed", id: f.id })} /> })}</Part>
      <Part title="Coming up">{events.map((e) => <Line key={e.id} lead={<CalendarDays className="size-4 text-muted-foreground" />} title={e.title} note={e.place} end={dayLabel(e.start, now) + (e.all_day ? "" : ", " + timeOf(e.start))} onClick={() => openDetail({ kind: "event", id: e.id })} />)}</Part>
      <Part title="To-dos">{todos.map((i) => <Line key={i.id} lead={i.source ? <CircleDot className="size-4 text-muted-foreground" /> : <IssueGlyph state={i.state} />} title={i.title} end={i.due && dayLabel(i.due, now)} onClick={() => route.go(issuePlace(i))} />)}</Part>
      <Part title="With Remy">{[
        ...threads.map((t) => <Line key={t.id} lead={<Face agent={agentOf(work, t.agent)} size={20} />} title={t.title} note={t.step} end={t.state && t.state !== "done" ? <Dot state={t.state} /> : ago(t.at, now)} onClick={() => route.go(threadPlace(t))} />),
        ...did.map((d) => <DidRow key={d.id} did={d} route={route} />),
      ]}</Part>
      <Part title="Remembered">{known.map((f) => <Line key={f.id} lead={<Lightbulb className="size-4 text-muted-foreground" />} title={f.text} onClick={() => route.go({ area: "notes", page: "fact", id: f.id })} />)}</Part>
    </div>
  )
}

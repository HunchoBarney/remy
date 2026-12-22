import { CalendarDays, CircleDot, Lightbulb } from "lucide-react"
import { useDirectory } from "@/components/contact-search"
import type { CalEvent } from "@/bridge/types"
import type { Contact } from "@/lib/contacts"
import { openDetail } from "@/lib/detail"
import { ago, clock as timeOf, dayLabel } from "@/lib/format"
import { useRemyState } from "@/state"
import { ContactsView } from "@/views/contacts"
import { closed } from "@/work/model"
import { useWork } from "@/work/store"
import { agentOf, Dot, Face, IssueGlyph, useMinute } from "./bits"
import { DidRow } from "./did"
import { FeedLine, Line, Part } from "./lines"
import { issuePlace, threadPlace, type Route } from "./route"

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
  const { feed, calendar, facts } = useRemyState()
  const { people } = useDirectory()
  const now = useMinute()
  const named = namesPerson(person, people)
  const emails = new Set(person.emails.map((e) => e.toLowerCase()))
  const them = (p?: { name: string; email?: string; handle?: string }) => Boolean(p && ([p.email, p.handle].some((e) => e && emails.has(e.toLowerCase())) || p.name === person.name))
  const theirs = feed.filter((f) => them(f.from))
  const promised = theirs.filter((f) => f.kind === "promised").slice(0, 4), waiting = theirs.filter((f) => f.kind === "waiting").slice(0, 4)
  const needs = theirs.filter((f) => f.kind !== "promised" && f.kind !== "waiting").slice(0, 4)
  const events = (calendar?.events ?? []).filter((e) => e.attendees?.some(them) || named(e.title)).sort((a, b) => a.start - b.start)
  const coming = events.filter((e) => e.end > now).slice(0, 4), met = events.filter((e) => e.end <= now).reverse().slice(0, 3)
  const first = person.name.trim().split(/\s+/)[0]
  const threads = work.threads.filter((t) => named(t.title) || named(t.about?.label)).slice(0, 4)
  const todos = work.issues.filter((i) => !closed(i) && named(i.title)).slice(0, 4)
  const known = facts.filter((f) => named(f.text)).slice(0, 4)
  const did = work.did.filter((d) => named(d.text) || named(d.about)).slice(0, 4)
  const event = (e: CalEvent) => <Line key={e.id} lead={<CalendarDays className="size-4 text-muted-foreground" />} title={e.title} note={e.place} end={dayLabel(e.start, now) + (e.all_day ? "" : ", " + timeOf(e.start))} onClick={() => openDetail({ kind: "event", id: e.id })} />
  if (![theirs, events, threads, todos, known, did].some((list) => list.length)) return <p className="mt-5 text-body text-muted-foreground">Nothing open</p>
  return (
    <div>
      <Part title="Needs you">{needs.map((f) => <FeedLine key={f.id} item={f} now={now} />)}</Part>
      <Part title="You promised">{promised.map((f) => <FeedLine key={f.id} item={f} now={now} />)}</Part>
      <Part title={"Waiting on " + first}>{waiting.map((f) => <FeedLine key={f.id} item={f} now={now} />)}</Part>
      <Part title="Coming up">{coming.map(event)}</Part>
      <Part title="To-dos">{todos.map((i) => <Line key={i.id} lead={i.source ? <CircleDot className="size-4 text-muted-foreground" /> : <IssueGlyph state={i.state} />} title={i.title} end={i.due && dayLabel(i.due, now)} onClick={() => route.go(issuePlace(i))} />)}</Part>
      <Part title="With Remy">{[
        ...threads.map((t) => <Line key={t.id} lead={<Face agent={agentOf(work, t.agent)} size={20} />} title={t.title} note={t.step} end={t.state && t.state !== "done" ? <Dot state={t.state} /> : ago(t.at, now)} onClick={() => route.go(threadPlace(t))} />),
        ...did.map((d) => <DidRow key={d.id} did={d} route={route} />),
      ]}</Part>
      <Part title="Met lately">{met.map(event)}</Part>
      <Part title="Remembered">{known.map((f) => <Line key={f.id} lead={<Lightbulb className="size-4 text-muted-foreground" />} title={f.text} onClick={() => route.go({ area: "notes", page: "fact", id: f.id })} />)}</Part>
    </div>
  )
}

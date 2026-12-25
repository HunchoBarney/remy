import { CircleDot } from "lucide-react"
import { useDirectory } from "@/components/contact-search"
import { Button } from "@/components/ui/button"
import { openCard } from "@/lib/call"
import type { Contact } from "@/lib/contacts"
import { ago, dayLabel } from "@/lib/format"
import { useClient } from "@/state"
import { ContactsView } from "@/views/contacts"
import { closed, live } from "@/work/model"
import { useWork } from "@/work/store"
import { agentOf, Dot, Face, IssueGlyph, statusOf, useMinute } from "./bits"
import { newContact } from "./contact-edit"
import { ContactForm } from "./contact-form"
import { DidRow } from "./did"
import { Line, Part } from "./lines"
import { issuePlace, threadPlace, type Route } from "./route"

/** Whether words are about this person: his full name, or his first name when nobody else here has it. */
export function namesPerson(person: Pick<Contact, "id" | "name">, everyone: Pick<Contact, "id" | "name">[]) {
  const first = (name: string) => name.trim().split(/\s+/)[0].toLowerCase()
  const shared = everyone.some((p) => p.id !== person.id && first(p.name) === first(person.name))
  const name = shared ? person.name.trim().toLowerCase() : first(person.name)
  const pattern = name.length > 2 && new RegExp("(?<![\\p{L}\\p{N}])" + name.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&") + "(?![\\p{L}\\p{N}])", "u")
  return (text?: string) => Boolean(pattern && text && pattern.test(text.toLowerCase()))
}

export function People({ route, container }: { route: Route; container?: HTMLElement | null }) {
  const work = useWork()
  return <>
    <ContactsView keeps more={(person) => <PersonMore person={person} route={route} />} tools={(person) => <PersonTools person={person} route={route} />} make={work.contacts && (() => route.go(newContact))} />
    <ContactForm route={route} container={container ?? null} />
  </>
}

/** Changes who he saved here, opens a Mac card in the Contacts app, and saves anyone known only from elsewhere. */
function PersonTools({ person, route }: { person: Contact; route: Route }) {
  const client = useClient()
  const { contacts } = useWork()
  const pill = "rounded-full px-3"
  if (person.mac) return <Button variant="pill" size="sm" className={pill} onClick={() => openCard(client, person.ids[0].slice(4))}>Edit in Contacts</Button>
  if (!contacts) return null
  if (person.saved) return <Button variant="pill" size="sm" className={pill} data-morph="contact-edit" onClick={() => route.go({ area: "contacts", page: "edit", id: person.saved!.id })}>Edit</Button>
  return <Button variant="pill" size="sm" className={pill} data-morph="contact-add" onClick={() => route.go({ ...newContact, id: person.id })}>Add to contacts</Button>
}

/** What the shared work says about someone: his to-dos about them, and what Remy did and is doing. */
function PersonMore({ person, route }: { person: Contact; route: Route }) {
  const work = useWork()
  const { people } = useDirectory()
  const now = useMinute()
  const named = namesPerson(person, people)
  const threads = work.threads.filter((t) => named(t.title) || named(t.about?.label)).slice(0, 4)
  const todos = work.issues.filter((i) => !closed(i) && named(i.title)).slice(0, 4)
  const did = work.did.filter((d) => named(d.text) || named(d.about)).slice(0, 4)
  if (!threads.length && !todos.length && !did.length) return null
  return (
    <div className="px-2.5 [&>section:first-child]:mt-0">
      <Part title="To-dos">{todos.map((i) => <Line key={i.id} lead={i.source ? <CircleDot className="size-4 text-muted-foreground" /> : <IssueGlyph state={i.state} />} title={i.title} end={i.due && dayLabel(i.due, now)} onClick={() => route.go(issuePlace(i))} />)}</Part>
      <Part title="With Remy">{[
        ...threads.map((t) => <Line key={t.id} lead={<Face agent={agentOf(work, t.agent)} size={20} />} title={t.title} note={live(t.state) ? statusOf(t) : t.step} end={t.state && t.state !== "done" ? <Dot state={t.state} /> : ago(t.at, now)} onClick={() => route.go(threadPlace(t))} />),
        ...did.map((d) => <DidRow key={d.id} did={d} route={route} />),
      ]}</Part>
    </div>
  )
}

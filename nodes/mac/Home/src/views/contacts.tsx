import { useMemo, useState, useSyncExternalStore, type ReactNode } from "react"
import { BookUser, CalendarDays, GitPullRequest, Mail, MessageCircle, Pin, RotateCw, Search, X } from "lucide-react"
import { PersonAvatar } from "@/components/person"
import { Button } from "@/components/ui/button"
import { useDirectory } from "@/components/contact-search"
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from "@/components/ui/input-group"
import { findContacts, type Contact } from "@/lib/contacts"
import { openDetail } from "@/lib/detail"
import { dayLabel, clock } from "@/lib/format"
import { cn } from "@/lib/utils"
import { useClient, useRemyState } from "@/state"

export { ContactSearch } from "@/components/contact-search"

function ContactDetail({ person, pinned, more }: { person: Contact; pinned: boolean; more?: ReactNode }) {
  const { contacts } = useClient()
  const { feed, apps } = useRemyState()
  const sources = new Map(apps.map(app => [app.slug, app.name]))
  const recent = new Map(feed.map(item => [item.id, item]))
  const fields = [
    ...person.emails.map(value => ["Email", value]),
    ...person.phones.map(value => ["Phone", value]),
    ...[...new Map(person.work.filter(row => !["gmail", "outlook", "googlecalendar"].includes(row.app))
      .map(row => [row.app, row.handle]))].map(([app, value]) => [sources.get(app) ?? app, value]),
  ]
  const from = [...new Set([...(person.mac ? ["Mac Contacts"] : []), ...person.work.map(row => sources.get(row.app) ?? row.app)])]
  return (
    <section aria-label="Contact details" tabIndex={0} className="min-h-0 overflow-y-auto px-2 pt-1 pb-6 outline-offset-[-2px]">
      <div className="flex items-center gap-4">
        <PersonAvatar person={person} className="size-14 @[680px]/contacts:size-20 [&_[data-slot=avatar-fallback]]:text-lg" />
        <div className="min-w-0 flex-1 wrap-anywhere">
          <h2 dir="auto" className="text-xl leading-tight font-semibold tracking-tight @[680px]/contacts:text-2xl">{person.name}</h2>
          {person.organization && person.organization !== person.name && <p dir="auto" className="mt-1 text-muted-foreground">{person.organization}</p>}
          <p className="mt-1 text-meta text-muted-foreground">{from.join(" · ")}</p>
        </div>
        <Button variant="ghost" size="icon" title={pinned ? "Unpin contact" : "Pin for this window"} aria-label={pinned ? "Unpin contact" : "Pin contact"} aria-pressed={pinned} onClick={() => contacts.pin(person.id)}>
          <Pin className={pinned ? "fill-current" : undefined} />
        </Button>
      </div>
      <div className={cn(more && "@[1000px]/contacts:grid @[1000px]/contacts:grid-cols-[minmax(0,1fr)_minmax(0,1fr)] @[1000px]/contacts:gap-x-10")}>
      <div>
      <dl className="mt-5 divide-y divide-border/60">
        {fields.map(([label, value]) => (
          <div key={`${label}:${value}`} className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-0.5 py-3">
            <dt className="text-meta text-muted-foreground">{label}</dt>
            <dd dir="auto" className="min-w-0 wrap-anywhere select-text">{value}</dd>
          </div>
        ))}
      </dl>
      {person.work.length > 0 && (
        <>
          <h3 className="mt-6 text-meta font-medium text-muted-foreground">Recent</h3>
          <ul>
            {person.work.map(row => {
              const item = recent.get(row.id)
              const snippet = item?.at === row.at && item.app === row.app ? item.snippet : null
              const Icon = row.app === "googlecalendar" ? CalendarDays : row.app === "slack" ? MessageCircle : row.app === "github" ? GitPullRequest : Mail
              return (
                <li key={row.id} className="flex items-start gap-3 py-3">
                  <Icon aria-hidden className="mt-0.5 size-5 shrink-0 text-muted-foreground" />
                  <div className="min-w-0 wrap-anywhere select-text">
                    {item ? <button onClick={() => openDetail({ kind: "feed", id: row.id })} dir="auto" className="rounded text-left font-medium outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/50">{row.title || "(No subject)"}</button> : <p dir="auto" className="font-medium">{row.title || "(No subject)"}</p>}
                    {snippet && snippet !== row.title && <p dir="auto" className="mt-0.5 text-muted-foreground">{snippet}</p>}
                    <p className="mt-1 text-meta text-muted-foreground">{sources.get(row.app)} · {dayLabel(row.at)}, {clock(row.at)}</p>
                  </div>
                </li>
              )
            })}
          </ul>
        </>
      )}
      </div>
      {more}
      </div>
    </section>
  )
}

const pageSize = 80

function Directory({ initialId, more }: { initialId?: string; more?: (person: Contact) => ReactNode }) {
  const { people, contacts, pinned, status, work, mac } = useDirectory()
  const { connection, paused, errors, partial, loaded } = useRemyState()
  const [selected, select] = useState(initialId)
  const [query, setQuery] = useState("")
  const [limit, setLimit] = useState(pageSize)
  const results = useMemo(() => findContacts(people, query), [people, query])
  const ordered = useMemo(() => {
    const pins = new Set(pinned)
    return [...results.filter(p => pins.has(p.id)), ...results.filter(p => !pins.has(p.id))]
  }, [results, pinned])
  const chosen = ordered.find(p => p.id === selected) ?? ordered[0]
  const shown = ordered.slice(0, limit)
  if (chosen && !shown.includes(chosen)) shown.unshift(chosen)
  const failure = errors["load-feed"] || errors["load-apps"] || work === null
  const note = connection === "offline" || paused ? "Connected apps offline" : failure ? "App contacts unavailable"
    : !loaded.apps || !work ? "Loading app contacts…" : partial.length ? "Some apps unavailable" : ""
  const group = (p: Contact) => pinned.includes(p.id) ? "Pinned" : p.work.length ? "Recent" : "Mac Contacts"
  const input = (value: string) => { setQuery(value); setLimit(pageSize) }
  return (
    <div className={"mx-auto grid h-full min-h-0 grid-rows-[minmax(0,45%)_minmax(0,1fr)] gap-4 px-4 pt-2 @[470px]/contacts:grid-rows-1 @[680px]/contacts:gap-10 @[680px]/contacts:px-9 " + (more ? "max-w-[1360px] @[470px]/contacts:grid-cols-[clamp(178px,24%,300px)_minmax(0,1fr)]" : "max-w-[1100px] @[470px]/contacts:grid-cols-[minmax(178px,28%)_minmax(0,1fr)]")}>
      <section aria-label="Contact directory" className="flex min-h-0 min-w-0 flex-col gap-2">
        <InputGroup className="h-10 shrink-0 rounded-xl bg-background/75">
          <InputGroupAddon><Search aria-hidden /></InputGroupAddon>
          <InputGroupInput aria-label="Find a contact" placeholder="Find a contact" autoComplete="off" spellCheck={false}
            value={query} onChange={e => input(e.target.value)} onKeyDown={e => { if (e.key === "Escape") input("") }} />
          {query && <InputGroupAddon align="inline-end" className="has-[>button]:mr-0"><InputGroupButton size="icon-xs" aria-label="Clear search" onClick={() => input("")}><X /></InputGroupButton></InputGroupAddon>}
        </InputGroup>
        <div aria-live="polite" className="shrink-0 text-meta text-muted-foreground">
          <Button variant="ghost" size="sm" className="text-foreground" disabled={status === "reading"} onClick={() => contacts.readMac()}>
            {status === "ready" ? <RotateCw /> : <BookUser />}
            {status === "ready" ? "Refresh Mac Contacts" : status === "reading" ? "Reading contacts…" : "Show Mac Contacts"}
          </Button>
          {status === "denied" && <p className="px-2">Contacts access is off in System Settings.</p>}
          {status === "unavailable" && <p className="px-2">Couldn’t read Mac Contacts.</p>}
          {status === "ready" && !mac.length && <p className="px-2">No Mac contacts</p>}
          {note && <p className="px-2">{note}</p>}
        </div>
        <div key={query} className="min-h-0 flex-1 overflow-y-auto pb-3">
          {shown.map((person, i) => (
            <div key={person.id}>
              {(!i || group(person) !== group(shown[i - 1])) && <h3 className="px-2.5 pt-3 pb-1.5 text-meta font-medium text-muted-foreground">{group(person)}</h3>}
              <button type="button" aria-label={`${person.name}, ${person.subtitle}`} aria-current={person === chosen ? "true" : undefined}
                className={cn("flex w-full items-center gap-3 rounded-xl px-2.5 py-2 text-left focus-visible:outline-2 focus-visible:-outline-offset-2", person === chosen ? "bg-foreground/[0.08]" : "hover:bg-foreground/[0.04]")}
                onClick={() => select(person.id)}>
                <PersonAvatar person={person} className="size-10" />
                <span className="min-w-0 flex-1">
                  <span dir="auto" className="block truncate font-medium">{person.name}</span>
                  <span dir="auto" className="block truncate text-meta text-muted-foreground">{person.subtitle}</span>
                </span>
                {pinned.includes(person.id) && <Pin aria-hidden className="size-3.5 shrink-0" />}
              </button>
            </div>
          ))}
          {shown.length < ordered.length && <Button variant="ghost" onClick={() => setLimit(limit + pageSize)}>Show more</Button>}
          {!shown.length && (people.length > 0 || !note) && <p role="status" className="px-2 pt-4 text-muted-foreground">{query.trim() ? "No matching contacts" : "No contacts yet"}</p>}
        </div>
      </section>
      {chosen && <ContactDetail key={chosen.id} person={chosen} more={more?.(chosen)} pinned={pinned.includes(chosen.id)} />}
    </div>
  )
}

/** `more` adds what else the app knows about the person he opened. */
export function ContactsView({ more }: { more?: (person: Contact) => ReactNode }) {
  const { contacts } = useClient()
  const { focus } = useSyncExternalStore(contacts.subscribe, contacts.snapshot, contacts.snapshot)
  return <div className="@container/contacts h-full"><Directory key={focus?.revision} initialId={focus?.id} more={more} /></div>
}

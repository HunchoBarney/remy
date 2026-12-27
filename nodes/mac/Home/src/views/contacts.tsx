import { useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent, type ReactNode } from "react"
import { BookUser, Plus, RotateCw, Search, X } from "lucide-react"
import { Button } from "@/components/ui/button"
import { NewButton } from "@/components/new-button"
import { ContactList, type ListItem } from "@/components/contact-list"
import { ContactPage } from "@/components/contact-person"
import { useContactReads, useDirectory } from "@/components/contact-search"
import { ContactSidebar, groupsOf, inScope, ScopeMenu, type Scope } from "@/components/contact-sidebar"
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from "@/components/ui/input-group"
import { Skeleton } from "@/components/ui/skeleton"
import { mark } from "@/bridge/contacts"
import { savedPeople, type Shown } from "@/bridge/saved-people"
import { openContactsSettings } from "@/lib/call"
import { clock as currentTime } from "@/lib/clock"
import { findContacts, fold, type Contact } from "@/lib/contacts"
import { letterOf, peopleIn, type People } from "@/lib/person"
import { dayLabel } from "@/lib/format"
import { room } from "@/lib/room"
import { cn } from "@/lib/utils"
import { useClient, useRemyState } from "@/state"

export { ContactSearch } from "@/components/contact-search"

/** What the new app adds: `keeps` opens it with who was here last, `more` is what else it knows about the person he opened, `tools` what he can do to them, and `make` starts a new contact. */
interface Extras { keeps?: boolean; more?: (person: Contact) => ReactNode; tools?: (person: Contact) => ReactNode; make?: () => void }

const DAY = 86_400_000
const PAGE = 10
/** Fewer people than this fit on a screen or two, where letters would only spread them out. */
const LETTERS = 40

const nothing = () => {}
const unsaved = { subscribe: () => nothing, snapshot: (): Shown | undefined => undefined, look: () => nothing, settle: nothing }

/** Everyone to show: with `keeps`, also whoever was here last and hasn't been read again yet. */
function useShown(live: Contact[], keeps?: boolean) {
  const client = useClient()
  const saved = keeps ? savedPeople(client) : unsaved
  const shown = useSyncExternalStore<Shown | undefined>(saved.subscribe, saved.snapshot, saved.snapshot)
  const people = useMemo(() => shown ? { ...peopleIn(shown.people), recent: shown.recent, ...(shown.byName && { byName: shown.byName }) } : peopleIn(live), [shown, live])
  useLayoutEffect(() => saved.look(), [saved])
  return { people, pending: shown?.pending, held: Boolean(shown?.held), settle: saved.settle }
}

/** The list under its headings: letters by name, or how long ago for the ones in order of when they last spoke. `flat` leaves those out. */
function listed(people: People, scope: Scope, query: string, pinned: Set<Contact>, flat: boolean, showWork: boolean): ListItem[] {
  if (query.trim()) return findContacts(people.all, query).map(person => ({ person }))
  const cards = scope === "app:mac" || scope === "app:remy"
  const app = scope.startsWith("app:") && !cards ? scope.slice(4) : undefined
  const items: ListItem[] = []
  let head = ""
  const under = (next: string, item: ListItem) => {
    if (next !== head) items.push({ head: next })
    head = next
    items.push(item)
  }
  if (scope === "recent" && flat) return people.recent.map(person => ({ person, note: person.last?.title || person.subtitle, at: person.last?.at }))
  if (scope === "recent" || app) {
    const today = new Date(currentTime()).setHours(0, 0, 0, 0)
    const rows = (app ? people.all : people.recent).flatMap(person => {
      const last = app ? person.work.find(row => row.app === app) : person.last
      return last ? [{ person, last }] : []
    })
    if (app) rows.sort((a, b) => b.last.at - a.last.at)
    for (const { person, last } of rows) {
      const day = dayLabel(last.at)
      under(last.at >= today + DAY ? "Coming up" : day === "Today" || day === "Yesterday" ? day : last.at > today - 7 * DAY ? "This week" : "Earlier", { person, note: last.title || person.subtitle, at: last.at })
    }
    return items
  }
  const rows = people.byName.filter(person => inScope(scope, person, one => pinned.has(one)))
  if (flat || (scope !== "all" && !cards)) return rows.map(person => ({ person }))
  const pins = rows.filter(person => pinned.has(person))
  const item = (person: Contact) => ({ person, note: showWork && !person.saved && person.last?.title ? [person.subtitle, person.last.title].filter(Boolean).join(" · ") : undefined })
  for (const person of pins) under("Pinned", item(person))
  for (const person of rows) if (!pinned.has(person)) under(rows.length > LETTERS ? letterOf(person) : pins.length ? "Everyone" : "", item(person))
  return items
}

function useMacNotice(data: ReturnType<typeof useDirectory>) {
  const { settings } = useRemyState()
  if (data.status === "denied") {
    if (settings?.contacts_access === "restricted") return { text: "Mac Contacts access is restricted" }
    if (settings?.contacts_access === "unavailable") return { text: "Mac Contacts unavailable" }
    return { text: "Mac Contacts access is off", repair: true }
  }
  return { text: data.status === "unavailable" ? "Couldn’t read Mac Contacts" : data.status === "ready" && !data.mac.length ? "No Mac contacts" : "" }
}

/** `expected`: his Mac contacts are on their way, so nothing asks for them. `below`: under the list, where it pushes no row down. */
function Notice({ data, waiting, expected, below }: { data: ReturnType<typeof useDirectory>; waiting: boolean; expected: boolean; below: boolean }) {
  const client = useClient()
  const { connection, paused, errors, partial } = useRemyState()
  const { status, contacts, mac, work } = data
  const apps = connection === "offline" || paused ? "Connected apps offline" : errors["load-feed"] || errors["load-apps"] || (work === null && !waiting) ? "App contacts unavailable" : partial.length ? "Some apps unavailable" : ""
  const { text, repair } = useMacNotice(data)
  return (
    <div aria-live="polite" className={cn("shrink-0 text-small text-muted-foreground empty:hidden", below && "order-last")}>
      {(status === "unavailable" || (!expected && (status === "off" || (status === "reading" && !mac.length)))) && (
        <Button variant="pill" size="sm" className="my-1 w-full rounded-full" disabled={status === "reading"} onClick={() => contacts.readMac()}>
          <BookUser />{status === "reading" ? "Reading contacts…" : "Show Mac Contacts"}
        </Button>
      )}
      {text && <p className="flex min-h-6 flex-wrap items-center gap-1 px-2.5">{text}{repair && <Button size="xs" variant="ghost" className="ml-auto rounded-full text-foreground" onClick={() => openContactsSettings(client)}>System Settings</Button>}</p>}
      {apps && <p className="flex min-h-6 items-center px-2.5">{apps}</p>}
    </div>
  )
}

function Nobody({ data, make }: { data: ReturnType<typeof useDirectory>; make?: () => void }) {
  const client = useClient()
  const { connection, apps, connectingApps } = useRemyState()
  const { status, contacts } = data
  const { text, repair } = useMacNotice(data)
  const phase = connectingApps.gmail?.phase
  const gmail = apps.some(app => app.slug === "gmail" && app.status === "connected")
  return (
    <section aria-label="Contact directory" className="col-span-2 grid min-h-0 place-items-center pb-[12vh]">
      <div role="status" className="flex max-w-80 flex-col items-center text-center">
        <BookUser aria-hidden className="size-8 text-muted-foreground" strokeWidth={1.5} />
        <h2 className="mt-3 text-lead font-semibold">{connection === "online" ? "No contacts yet" : "Connected apps offline"}</h2>
        {text && <p className="mt-1 text-body text-muted-foreground">{text}</p>}
        <div className="mt-4 flex flex-wrap justify-center gap-2">
          {repair ? <Button className="rounded-full px-3.5" onClick={() => openContactsSettings(client)}>Open System Settings</Button>
            : status !== "ready" && status !== "denied" && <Button className="rounded-full px-3.5" disabled={status === "reading"} onClick={() => contacts.readMac()}>Show Mac Contacts</Button>}
          {!gmail && connection === "online" && <Button variant="pill" className="rounded-full px-3.5" disabled={phase === "opening" || phase === "browser"} onClick={() => client.connectApp("gmail")}>Connect Gmail</Button>}
          {make && <Button variant="pill" data-morph="contact-new" className="rounded-full px-3.5 group-data-[room~=800]/contacts:hidden" onClick={make}><Plus />New contact</Button>}
        </div>
      </div>
    </section>
  )
}

const Rows = ({ count }: { count: number }) => (
  <div aria-hidden className="animate-in space-y-3 px-2.5 pt-3 duration-200 fill-mode-backwards fade-in-0 delay-150">
    {Array.from({ length: count }, (_, i) => <div key={i} className="flex items-center gap-2.5"><Skeleton className="size-8 rounded-full" /><Skeleton className="h-3.5 rounded-full" style={{ width: `${40 + (i * 17) % 35}%` }} /></div>)}
  </div>
)

function useDirectoryKeys(rows: Contact[], chosen: Contact | undefined, choose: (person: Contact) => void) {
  const search = useRef<HTMLInputElement>(null)
  useLayoutEffect(() => {
    const slash = (e: globalThis.KeyboardEvent) => {
      const at = e.target as HTMLElement | null
      if (e.key !== "/" || e.metaKey || e.ctrlKey || e.altKey || e.defaultPrevented || at?.closest?.("input,textarea,[contenteditable],[role=dialog],[role=menu]")) return
      e.preventDefault()
      search.current?.focus()
      search.current?.select()
    }
    window.addEventListener("keydown", slash)
    return () => window.removeEventListener("keydown", slash)
  }, [])

  const move = (e: KeyboardEvent) => {
    if (e.nativeEvent.isComposing || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return
    const typing = e.target === search.current
    const steps: Record<string, number> = { ArrowDown: 1, ArrowUp: -1, ...(!typing && { PageDown: PAGE, PageUp: -PAGE, Home: -Infinity, End: Infinity }) }
    const step = steps[e.key]
    if (step === undefined || !rows.length) return
    e.preventDefault()
    choose(rows[Math.max(0, Math.min(rows.length - 1, (chosen ? rows.indexOf(chosen) : -1) + step))])
  }

  return { search, move }
}

function Directory({ focusId, keeps, more, tools, make }: { focusId?: string } & Extras) {
  const data = useDirectory()
  const { contacts, pinned: marks, status, work, mac, photos } = data
  const { people, pending, held, settle } = useShown(data.named, keeps)
  const { place } = contacts
  const { apps, connection, paused, errors, loaded, reading, settings } = useRemyState()
  const box = useRef<HTMLDivElement>(null)

  const waiting = work === undefined && connection !== "offline" && !paused && !errors["load-feed"]
  const best: Scope = people.recent.length || (waiting && !mac.length && !pending?.size) ? "recent" : "all"
  const [picked, setPicked] = useState<Scope | undefined>(focusId ? undefined : place.scope)
  const [seen, setSeen] = useState<Scope>()
  if (!picked && !seen && people.all.length > 0) setSeen(best)
  // Each app brings its own people, so nobody is known to be missing until all of them have answered
  const finding = waiting || (connection === "online" && ((reading.length > 0 && !errors["load-feed"]) || data.meetings?.state === "loading" || data.sent?.state === "loading"))
  if (keeps && seen === "recent" && !finding && people.all.length > 0 && !people.recent.length) setSeen("all")
  const [query, setQuery] = useState(focusId ? "" : place.query)
  const [selected, setSelected] = useState(focusId ?? place.id)
  const [hit, setHit] = useState<string>()

  const pinned = useMemo(() => {
    const set = new Set(marks)
    return new Set(set.size ? people.all.filter(person => person.ids.some(id => set.has(mark(id)))) : [])
  }, [people, marks])
  const groups = useMemo(() => groupsOf(people.all, pinned.size, people.recent.length, apps), [people, pinned, apps])
  const wanted = picked ?? seen ?? best
  const known = [...groups.main, ...groups.companies, ...groups.sources].some(group => group.scope === wanted) ? wanted : best
  const sought = !query && selected ? people.byId.get(selected) : undefined
  const outside = Boolean(focusId && !picked && sought && !(known === "recent" ? people.recent.includes(sought) : inScope(known, sought, one => pinned.has(one))))
  const scope: Scope = outside ? "all" : known
  const items = useMemo(() => listed(people, scope, query, pinned, held, status === "denied"), [people, scope, query, pinned, held, status])
  const rows = useMemo(() => items.flatMap(item => item.person ?? []), [items])
  const at = useRef(0)
  const chosen = useMemo(() => {
    const person = people.byId.get((query ? hit : selected) ?? "")
    if (person && rows.includes(person)) return person
    if (status === "denied" || (!query && selected?.startsWith("mac:") && !person)) return undefined
    // Whoever took the place of someone who is gone.
    return rows[!query && selected && !person ? Math.min(at.current, rows.length - 1) : 0]
  }, [people, rows, query, hit, selected, status])
  useEffect(() => { if (!query && chosen) at.current = rows.indexOf(chosen) }, [query, rows, chosen])
  // The person on screen stays there when the list takes its order.
  if (held && !selected && !query && chosen) setSelected(chosen.mac ? chosen.ids[0] : chosen.id)
  // The list he was shown someone in stays when they go.
  useEffect(() => { if (outside) setPicked("all") }, [outside])
  // Both at once, so nobody who is still waiting can be acted on in between.
  const waits = Boolean(chosen && pending?.has(chosen))
  const current = useMemo(() => ({ shown: chosen, unread: waits }), [chosen, waits])
  const deferred = useDeferredValue(current)
  const { shown, unread } = status === "denied" ? current : deferred
  const own = shown && (peopleIn(data.people).byId.get(shown.id) ?? shown)

  const go = (next: Scope) => {
    setPicked(next)
    settle()
    setQuery("")
    Object.assign(place, { scope: next, query: "", list: 0 })
    box.current?.querySelector("[data-contact-list]")?.scrollTo(0, 0)
  }
  const type = (value: string) => {
    setQuery(value)
    setHit(undefined)
    place.query = value
    if (!value && hit) place.list = undefined
    if (value) box.current?.querySelector("[data-contact-list]")?.scrollTo(0, 0)
  }
  const choose = (person: Contact) => {
    const id = person.mac ? person.ids[0] : person.id
    setSelected(id)
    setHit(id)
    place.id = id
  }
  const openPerson = (id: string) => {
    const person = people.byId.get(id)
    if (!person) return
    if (query || !rows.includes(person)) go("all")
    choose(person)
  }
  const openPage = () => box.current?.querySelector<HTMLElement>("[aria-label='Contact details']")?.focus()

  useContactReads(true)
  useEffect(() => {
    if (status !== "denied" || settings?.contacts_access) return
    const again = () => contacts.readMac(false)
    window.addEventListener("focus", again)
    return () => window.removeEventListener("focus", again)
  }, [contacts, status, settings?.contacts_access])
  const online = connection === "online"

  const { search, move } = useDirectoryKeys(rows, chosen, choose)

  const nobody = !people.all.length
  const loading = nobody ? finding || (online && !loaded.apps && !errors["load-apps"]) || status === "reading" : finding && !query && scope === "recent" && !rows.length
  return (
    <div ref={box} className="grid h-full min-h-0 grid-cols-[minmax(208px,34%)_minmax(0,1fr)] gap-x-3 pr-2 pl-3 group-data-[room~=660]/contacts:grid-cols-[264px_minmax(0,1fr)] group-data-[room~=660]/contacts:gap-x-6 group-data-[room~=800]/contacts:grid-cols-[168px_236px_minmax(0,1fr)] group-data-[room~=800]/contacts:gap-x-3 group-data-[room~=1000]/contacts:grid-cols-[180px_288px_minmax(0,1fr)]! group-data-[room~=1000]/contacts:gap-x-6!">
      <div className="hidden min-h-0 flex-col pt-1 group-data-[room~=800]/contacts:flex"><ContactSidebar groups={groups} scope={query ? "all" : scope} go={go} make={make} /></div>
      {nobody && !loading ? <Nobody data={data} make={make} /> : <><section aria-label="Contact directory" onKeyDown={move} className="flex min-h-0 min-w-0 flex-col gap-1">
        <div className="flex shrink-0 items-center gap-1 group-data-[room~=800]/contacts:hidden">
          <ScopeMenu groups={groups} scope={query ? "all" : scope} go={go} />
          {make && <NewButton small label="New contact" data-morph="contact-new" className="ml-auto" onClick={make} />}
        </div>
        <div className="flex shrink-0 items-center gap-1 pb-1">
          <InputGroup className="h-8 rounded-full bg-background/75">
            <InputGroupAddon><Search aria-hidden /></InputGroupAddon>
            <InputGroupInput ref={search} aria-label="Find a contact" placeholder="Find a contact" autoComplete="off" spellCheck={false} value={query} onChange={e => type(e.target.value)}
              onKeyDown={e => {
                if (e.nativeEvent.isComposing) return
                if (e.key === "Escape" && query) { e.stopPropagation(); type("") }
                else if (e.key === "Escape") e.currentTarget.blur()
                else if (e.key === "Enter" && chosen) { e.preventDefault(); openPage() }
              }} />
            {query && <InputGroupAddon align="inline-end" className="has-[>button]:mr-0"><InputGroupButton size="icon-xs" className="rounded-full" aria-label="Clear search" onClick={() => { type(""); search.current?.focus() }}><X /></InputGroupButton></InputGroupAddon>}
          </InputGroup>
          {(status === "ready" || (status === "reading" && mac.length > 0)) && <Button variant="ghost" size="icon-sm" title="Refresh Mac Contacts" aria-label="Refresh Mac Contacts" disabled={status === "reading"} className="shrink-0 rounded-full text-muted-foreground" onClick={() => contacts.readMac()}><RotateCw /></Button>}
        </div>
        <Notice data={data} waiting={waiting} below={held} expected={connection !== "offline" && settings?.contacts !== false && people.all.some(person => pending?.has(person) && person.id.startsWith("mac:"))} />
        {loading ? <Rows count={8} />
          : rows.length ? <ContactList key={query ? "found" : scope} items={items} chosen={chosen} choose={choose} open={openPage} isPinned={person => pinned.has(person)} photos={photos} scroll={query ? 0 : focusId && !picked ? undefined : place.list} onScroll={top => { if (!query) place.list = top }} />
            : <p role="status" className="px-2.5 pt-3 text-body text-muted-foreground">{query.trim() ? "No matching contacts" : scope === "pinned" ? "No pinned contacts" : "No contacts yet"}</p>}
      </section>
      {shown ? <ContactPage key={shown.ids[0]} person={own!} label={shown} pending={unread} people={people} data={data} more={more?.(own!)} tools={unread ? undefined : tools?.(own!)} pinned={pinned.has(shown)} scroll={place.pages.get(shown.ids[0]) ?? 0}
        onScroll={top => place.pages.set(shown.ids[0], top)} openPerson={openPerson} openCompany={organization => go(`org:${fold(organization)}`)} />
        : rows.length ? <p className="self-center text-center text-body text-muted-foreground">Choose a contact</p>
        : loading ? <div aria-hidden className="mx-auto w-full max-w-[560px] animate-in space-y-6 px-2.5 pt-1 duration-200 fill-mode-backwards fade-in-0 delay-150"><div className="flex items-center gap-4"><Skeleton className="size-16 rounded-full" /><Skeleton className="h-6 w-44 rounded-full" /></div><Skeleton className="h-40 rounded-[14px]" /></div> : null}</>}
    </div>
  )
}

const contactsRoom = room(660, 800, 1000)

export function ContactsView(extras: Extras) {
  const { contacts } = useClient()
  const { focus } = useSyncExternalStore(contacts.subscribe, contacts.snapshot, contacts.snapshot)
  const [first] = useState(() => contacts.place.focused)
  const fresh = focus && focus.revision !== first ? focus : undefined
  useEffect(() => { if (focus) contacts.place.focused = focus.revision }, [contacts, focus])
  return <div ref={contactsRoom} className="group/contacts h-full"><Directory key={fresh?.revision} focusId={fresh?.id} {...extras} /></div>
}

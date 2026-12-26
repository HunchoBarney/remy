import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react"
import { Brain, CalendarDays, Circle, Mail, NotebookText, Paperclip, Pin, Reply, type LucideIcon } from "lucide-react"
import { ContactActions, ContactFields } from "@/components/contact-actions"
import { ContactAvatar } from "@/components/contact-list"
import { ShowMore } from "@/components/cards"
import { SourceIcon } from "@/components/source-icon"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { sourcesOf } from "@/bridge/contact-sources"
import { photoKey } from "@/bridge/contacts"
import { useNotebook } from "@/bridge/notes"
import type { CalEvent } from "@/bridge/types"
import { messagePerson } from "@/lib/call"
import { clock as currentTime } from "@/lib/clock"
import { mailFinder } from "@/lib/contact-mail"
import { fold, type Contact } from "@/lib/contacts"
import { morphId, openDetail, type Detail } from "@/lib/detail"
import { ago, clock, dayLabel, until } from "@/lib/format"
import { openMail } from "@/lib/mail"
import { inMail, isTheirs, mailLines, mailQuery, meetingsWith, mentions, notesAbout, owedBetween, peopleIn, type Owed, type People } from "@/lib/person"
import { room } from "@/lib/room"
import { cn } from "@/lib/utils"
import { useClient, useRemyState } from "@/state"
import { useNamedGuests, type useDirectory } from "@/components/contact-search"

/** How long he stays on someone before the sources that have to be asked are asked, so arrowing past people asks nothing. */
const SETTLE_MS = 120
const DAY = 86_400_000
const none: never[] = []

const when = (at: number) => {
  const day = dayLabel(at)
  if (day === "Today") return clock(at)
  return new Date(at).getFullYear() === new Date(currentTime()).getFullYear() || Math.abs(currentTime() - at) < 180 * DAY ? day : new Date(at).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })
}

function Section<T>({ title, rows, first = 4, failed, retry, loading, children }: { title: string; rows: T[]; first?: number; failed?: boolean; retry?: () => void; loading?: boolean; children: (row: T) => ReactNode }) {
  const [open, setOpen] = useState(false)
  if (!rows.length && !failed && !loading) return null
  return (
    <section aria-label={title} aria-busy={loading || undefined}>
      <h3 className="mb-1 flex h-6 items-center gap-2 px-2.5 text-small font-medium text-muted-foreground">
        {title}
        {failed && <span role="status" className="ml-auto flex items-center gap-1 font-normal">Couldn’t load{retry && <Button size="xs" variant="ghost" className="rounded-full" onClick={retry}>Retry</Button>}</span>}
      </h3>
      {!rows.length && loading && <div className="animate-in space-y-2 px-2.5 py-1 duration-200 fill-mode-backwards fade-in-0 delay-200">{[0, 1].map(i => <Skeleton key={i} className="h-9 rounded-[10px]" />)}</div>}
      <ul>{(open ? rows : rows.slice(0, first)).map(children)}</ul>
      <ShowMore hidden={rows.length - first} open={open} onToggle={() => setOpen(!open)} className="mt-0.5 ml-1" />
    </section>
  )
}

function Line({ icon: Icon, app, title, text, at, strong, mark, late, lines = 1, detail, press }: { icon?: LucideIcon; app?: string; title: ReactNode; text?: ReactNode; at?: string; strong?: boolean; mark?: ReactNode; late?: boolean; lines?: 1 | 2; detail?: NonNullable<Detail>; press?: () => void }) {
  const go = detail ? () => openDetail(detail) : press
  const Row = go ? "button" : "div"
  return (
    <li>
      <Row {...(go && { type: "button" as const, onClick: go })} data-morph={detail && morphId(detail)}
        className={cn("flex w-full items-start gap-2.5 rounded-[10px] px-2.5 py-1.5 text-left outline-none", go && "hover:bg-foreground/[0.04] focus-visible:ring-2 focus-visible:ring-ring/60")}>
        {app && <SourceIcon source={app} mac="Reminders" className="mt-0.5 size-4" />}
        {Icon && <Icon aria-hidden className="mt-0.5 size-4 shrink-0 text-muted-foreground" strokeWidth={1.75} />}
        <span className="min-w-0 flex-1">
          <span className="flex items-baseline gap-2">
            <span dir="auto" className={cn("min-w-0 flex-1 truncate text-body", strong ? "font-semibold" : "font-medium")}>{title}</span>
            {mark}
            {at && <span className={cn("shrink-0 text-small tabular", late ? "text-coral" : "text-muted-foreground")}>{at}</span>}
          </span>
          {text && <span dir="auto" className={cn("block text-small wrap-anywhere text-muted-foreground", lines === 2 ? "line-clamp-2" : "truncate")}>{text}</span>}
        </span>
      </Row>
    </li>
  )
}

function comingDay(at: number, now: number) {
  const day = dayLabel(at, now)
  return /\d/.test(day) ? new Date(at).toLocaleDateString("en-US", { weekday: "short" }) + ", " + day : day
}

const answers: Partial<Record<string, string>> = { no: "Declined", maybe: "Maybe", pending: "No answer" }

function Meeting({ event, person, now }: { event: CalEvent; person: Contact; now: number }) {
  const others = useNamedGuests((event.attendees ?? []).filter(p => !p.you && !isTheirs(person, p.email, p.name)))
  const answer = answers[(event.attendees ?? []).find(p => isTheirs(person, p.email, p.name))?.status ?? ""]
  const ahead = event.end > now
  const time = event.all_day ? "" : ahead ? `${clock(event.start)} – ${clock(event.end)}` : clock(event.start)
  const soon = ahead && !event.all_day && event.start - now < DAY / 4
  return (
    <Line icon={CalendarDays} detail={{ kind: "event", id: event.id }} title={event.title}
      mark={soon && <span className="shrink-0 text-small text-blue tabular">{event.start <= now ? "Now" : until(event.start, now)}</span>}
      text={[ahead ? comingDay(event.start, now) : when(event.start), time, event.place, ahead && answer, others.length > 0 && `with ${others[0].name}${others.length > 1 ? ` +${others.length - 1}` : ""}`].filter(Boolean).join(" · ")} lines={2} />
  )
}

const owedLine = (row: Owed) => <Line key={row.key} app={row.app} icon={row.app ? undefined : Circle} detail={row.detail} title={row.title} text={row.note} at={row.at} late={row.late} />

function useContactMail(person: Contact, data: ReturnType<typeof useDirectory>, gmail: boolean, query: string, { apps, feed }: ReturnType<typeof useRemyState>) {
  const { contacts } = useClient()
  const read = data.mail[query]
  const found = useMemo(() => read && (read.rows.length || read.state === "ready") ? contacts.liveMail(read.rows, apps) : undefined, [contacts, read, apps])
  const sent = useMemo(() => contacts.liveMail(data.sent?.rows ?? none, apps), [contacts, data.sent, apps])
  const mail = useMemo(() => mailLines(person, found, sent, feed), [person, found, sent, feed])
  /** An email Remy had seen, pressed before Gmail's search said which conversation it's in. */
  const [pressed, setPressed] = useState<string>()
  useEffect(() => {
    if (!pressed || (gmail && query && (!read || read.state === "loading"))) return
    const message = pressed.split(":").at(-1)!
    const row = found?.find(row => row.id === message || row.messages.includes(message))
    setPressed(undefined)
    if (row) openMail({ account: row.account, thread: row.id })
    else openDetail({ kind: "feed", id: pressed })
  }, [pressed, gmail, query, read, found])
  return { read, found, sent, mail, setPressed }
}

function contactHandles(person: Contact, apps: ReturnType<typeof useRemyState>["apps"]) {
  const appWork = [...new Set(person.apps)].filter(app => !["mac", "remy", "gmail", "outlook", "googlecalendar"].includes(app))
  const names = new Map(apps.map(app => [app.slug, app.name]))
  const accounts = person.saved?.accounts?.map(account => ({ app: account.slice(0, account.indexOf(":")), handle: account.slice(account.indexOf(":") + 1) })) ?? []
  const handles = [...new Map([...accounts, ...person.work.filter(row => appWork.includes(row.app))].map(row => [`${row.app}:${row.handle}`, [names.get(row.app) ?? row.app, row.handle] as [string, string]])).values()]
  return { appWork, names, handles }
}

const personRoom = room(700)

/**
 * `more` is what the new app's shared work says about them, in place of his to-dos from other apps, which that has too.
 * `label` is `person` as People shows them. Mail, meetings, to-dos and notes go by `person`, so a shown name joins nobody.
 */
export function ContactPage({ person, label, pending, people, data, more, tools, pinned, scroll, onScroll, openPerson, openCompany }: {
  person: Contact
  label: Contact
  /** Only what was saved of them is here yet, so they can be read and nothing else. */
  pending: boolean
  people: People
  data: ReturnType<typeof useDirectory>
  more?: ReactNode
  tools?: ReactNode
  pinned: boolean
  scroll: number
  onScroll: (top: number) => void
  openPerson: (id: string) => void
  openCompany: (organization: string) => void
}) {
  const client = useClient()
  const state = useRemyState()
  const { contacts } = client
  const sources = sourcesOf(contacts)
  const { apps, feed, tasks, facts, calendar, features, connection } = state
  const { notes } = useNotebook()
  const now = currentTime()
  const box = useRef<HTMLElement>(null)
  const boxed = useCallback((el: HTMLElement | null) => { box.current = el; return personRoom(el) }, [])
  const initialScroll = useRef(scroll)
  useLayoutEffect(() => { box.current!.scrollTop = initialScroll.current }, [])

  const card = person.mac ? person.ids[0].slice(4) : undefined
  const handle = card ? undefined : person.phones[0] ?? person.emails[0]
  const query = mailQuery(person.emails)
  const gmail = connection === "online" && features.includes("mail.v1") && apps.some(app => app.slug === "gmail" && app.status === "connected")
  useEffect(() => {
    if (pending) return
    const timer = setTimeout(() => {
      if (card) sources.loadPhoto(card)
      if (card) sources.loadChat({ contact: card })
      else if (handle) sources.loadChat({ handle })
    }, SETTLE_MS)
    return () => clearTimeout(timer)
  }, [sources, card, handle, pending, data.status])
  useEffect(() => {
    const timer = setTimeout(() => contacts.loadPicture(person), SETTLE_MS)
    return () => clearTimeout(timer)
  }, [contacts, person])
  useEffect(() => {
    const find = gmail && query && mailFinder(client)
    if (!find) return
    const timer = setTimeout(() => sources.loadMail(query, find), SETTLE_MS)
    return () => clearTimeout(timer)
  }, [client, sources, query, gmail])

  const { read, found, sent, mail, setPressed } = useContactMail(person, data, gmail, query, state)
  const events = useMemo(() => {
    const near = calendar?.events ?? []
    const ids = new Set(near.map(event => event.id))
    return [...near, ...data.events.filter(event => !ids.has(event.id))]
  }, [calendar, data.events])
  const about = useMemo(() => mentions(person, peopleIn(data.people).firsts), [person, data.people])
  const { next, past } = useMemo(() => meetingsWith(person, events, about, now), [person, events, about, now])
  const owed = useMemo(() => owedBetween(person, { feed, tasks }, about, currentTime()), [person, feed, tasks, about])
  const open = new Set([...owed.needs, ...owed.promised, ...owed.waiting].map(row => row.key))
  const written = useMemo(() => notesAbout(notes, facts, about), [notes, facts, about])
  const chat = data.chats[card ?? handle ?? ""] ?? none
  const colleagues = useMemo(() => person.company ? people.byName.filter(other => !other.company && fold(other.organization) === fold(person.organization)) : none, [person, people])
  const { appWork, names, handles } = contactHandles(person, apps)
  const items = new Map(feed.map(item => [item.id, item]))
  const calendars = apps.some(app => (app.slug === "googlecalendar" || app.slug === "outlook") && app.status === "connected")
  const lost = calendars && person.emails.length > 0 && data.meetings?.state === "failed"
  const first = label.name.split(/\s+/)[0]
  const goNote = (detail: { id: string } | { fact: string }) => window.dispatchEvent(new CustomEvent("remy:find-note", { detail, cancelable: true }))

  return (
    <section ref={boxed} aria-label="Contact details" tabIndex={-1} onScroll={e => onScroll(e.currentTarget.scrollTop)} className="group/person h-full min-h-0 overflow-y-auto pb-10 outline-none [scrollbar-width:thin]">
      <div className="mx-auto max-w-[560px] group-data-[room~=700]/person:max-w-[900px]">
        <header className="flex items-start gap-4 px-2.5 pt-1">
          <ContactAvatar person={label} photo={data.photos[photoKey(person) ?? ""]} className="size-16" />
          <div className="min-w-0 flex-1 self-center wrap-anywhere">
            <h2 dir="auto" className="text-display font-semibold text-balance">{label.name}</h2>
            {(person.title || (person.organization && !person.company)) && (
              <p dir="auto" className="text-body text-foreground/70">
                {person.title}{person.title && person.organization && !person.company && ", "}
                {person.organization && !person.company && <button type="button" onClick={() => openCompany(person.organization)} className="rounded-md outline-none hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring/60">{person.organization}</button>}
              </p>
            )}
          </div>
          {tools}
          <Button variant="ghost" size="icon-sm" aria-label={pinned ? "Unpin contact" : "Pin contact"} aria-pressed={pinned} className="rounded-full" disabled={pending} onClick={() => contacts.pin(person)}><Pin className={pinned ? "fill-current" : undefined} /></Button>
        </header>
        <div className="mt-4 px-2.5"><ContactActions person={person} pending={pending} mail={found ?? sent.filter(row => inMail(person, row))} chat={chat} /></div>
        <div className="mt-4 px-2.5"><ContactFields person={person} pending={pending} handles={handles} openPerson={openPerson} /></div>
        {pending && (connection === "offline" || state.paused) && <p role="status" className="mt-2 px-2.5 text-small text-muted-foreground">{state.paused ? "The rest shows once Remy is running again" : "The rest shows once you’re back online"}</p>}

        <div className="mt-6 grid gap-x-8 gap-y-5 group-data-[room~=700]/person:grid-cols-[minmax(0,1.45fr)_minmax(0,1fr)]">
          <div className="min-w-0 space-y-5">
            <Section title="Needs you" rows={owed.needs}>{owedLine}</Section>
            <Section title="You promised" rows={owed.promised}>{owedLine}</Section>
            <Section title={`Waiting on ${first}`} rows={owed.waiting}>{owedLine}</Section>
            <Section title="Coming up" rows={next} first={2} failed={lost && !past.length && !next.length} retry={() => sources.loadMeetings(true)}>{event => <Meeting key={event.id} event={event} person={person} now={now} />}</Section>
            {more ?? <Section title="To-dos" rows={owed.todos}>{owedLine}</Section>}
            {colleagues.length > 0 && <Section title="People" rows={colleagues} first={6}>{other => (
              <li key={other.ids[0]}><button type="button" onClick={() => openPerson(other.id)} className="flex w-full items-center gap-2.5 rounded-[10px] px-2.5 py-1.5 text-left outline-none hover:bg-foreground/[0.04] focus-visible:ring-2 focus-visible:ring-ring/60">
                <ContactAvatar person={other} className="size-7" /><span className="min-w-0 flex-1 truncate text-body font-medium">{other.name}</span><span className="min-w-0 truncate text-small text-muted-foreground">{other.title}</span>
              </button></li>
            )}</Section>}
            <Section title="Mail" rows={mail} first={5} loading={read?.state === "loading"} failed={read?.state === "failed"} retry={() => { const find = mailFinder(client); if (find) sources.loadMail(query, find, true) }}>{line => (
              <Line key={line.key} icon={Mail} title={line.title || "(No subject)"} strong={line.unread} text={line.draft ? <><span className="text-coral">Draft</span> {line.snippet}</> : line.snippet !== line.title && line.snippet} at={when(line.at)}
                mark={<>{line.reply && <Reply aria-label="Wants a reply" className="size-3.5 shrink-0 self-center text-blue" />}{line.files && <Paperclip aria-label="Has files" className="size-3 shrink-0 self-center text-muted-foreground" />}{line.unread && <span role="img" aria-label="Unread" className="size-1.5 shrink-0 self-center rounded-full bg-blue" />}</>}
                detail={line.feed && !(gmail && line.feed.startsWith("gmail:")) ? { kind: "feed", id: line.feed } : undefined}
                press={line.thread ? () => openMail(line.thread!) : line.feed ? () => setPressed(line.feed) : undefined} />
            )}</Section>
            <Section title="Messages" rows={chat} first={5}>{text => <Line key={text.id} title={<span className="font-normal"><span className={cn("font-medium", text.you && "text-muted-foreground")}>{text.you ? "You" : first}</span> {text.text}</span>} at={when(text.at)} press={() => messagePerson(client, text.handle)} />}</Section>
            {appWork.map(app => <Section key={app} title={names.get(app) ?? app} rows={person.work.filter(row => row.app === app && !open.has(row.id))}>{row => <Line key={row.id} title={row.title || "(No subject)"} text={items.get(row.id)?.snippet !== row.title && items.get(row.id)?.snippet} at={when(row.at)} detail={items.has(row.id) ? { kind: "feed", id: row.id } : undefined} />}</Section>)}
          </div>
          <div className="min-w-0 space-y-5">
            <Section title="Met lately" rows={past} failed={lost && (past.length > 0 || next.length > 0)} retry={() => sources.loadMeetings(true)}>{event => <Meeting key={event.id} event={event} person={person} now={now} />}</Section>
            <Section title="Notes" rows={written}>{row => <Line key={row.key} icon={row.fact ? Brain : NotebookText} title={row.fact ? <span className="font-normal whitespace-normal">{row.title}</span> : row.title} text={row.text} lines={2} at={row.fact ? undefined : ago(row.at)} press={() => goNote(row.fact ? { fact: row.fact } : { id: row.note! })} />}</Section>
          </div>
        </div>
      </div>
    </section>
  )
}

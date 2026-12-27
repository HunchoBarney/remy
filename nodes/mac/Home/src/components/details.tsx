import { useEffect, useEffectEvent, useRef, useState } from "react"
import { addDays } from "date-fns"
import { ArrowUpRight, Car, CarTaxiFront, Check, Circle, Mail, MapPinned, MoreHorizontal, PenLine, TriangleAlert, Video } from "lucide-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { TextShimmer } from "@/components/ui/text-shimmer"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import type { CalEvent, Errand, FeedItem, Pin, Suggestion, Task, TaskRef } from "@/bridge/types"
import { isNative } from "@/bridge/native"
import { feedDetailTarget } from "@/bridge/client"
import { among, calendarKeys } from "@/bridge/connections"
import { clock as timeOf, dayLabel, until } from "@/lib/format"
import { clock } from "@/lib/clock"
import { daysLabel } from "@/lib/whole-days"
import { declined, href } from "@/lib/calendar-adapt"
import { closeDetail, morphId, openDetail, useDetail } from "@/lib/detail"
import { useKnown } from "@/lib/known"
import { mailSourceLinks } from "@/lib/mail-sources"
import { answerable, reviewMail } from "@/lib/inbox"
import { remysWords, replyOf, withNewer } from "@/lib/reply"
import { acceptInvite, eventInvite, feedInvite, inviteWhen, oldRsvp } from "@/lib/invite"
import { suggestionKinds } from "@/lib/suggestions"
import { cn } from "@/lib/utils"
import { GmailCheck, useGmailReview } from "./gmail-check"
import { useClient, useRemyState } from "@/state"
import { StaleLine } from "./stale"
import type { View } from "@/shell"
import { AppLogo } from "./app-logo"
import { DetailCard, Fact, Group } from "./detail-card"
import { appName, Attendees, Conversation, DraftBox, FileTile, guestSummary, MapTile, PinMap, RelatedList } from "./evidence"
import { CatchUp } from "./catchup"
import { InlineError } from "./inline-error"
import { InviteAnswer } from "./invite-answer"
import { PlanSheet } from "./plan-sheet"
import { logoOf, PersonAvatar } from "./person"
import { later } from "./later"
import { SavedReply } from "./saved-reply"
import { SourceChips } from "./source-chips"
import { SourceIcon } from "./source-icon"
import { TaskDate } from "./task-date"
import { teachable, teachMail } from "./teach-mail"
import { TVSetup } from "./tv-setup"
import { WhoopCard } from "./whoop"
import { useWords } from "@/hooks/use-words"

const CallDetail = later(() => import("./call-detail").then((m) => m.CallDetail))

const taskApps: Record<string, string> = { mac: "Reminders", remy: "Remy", linear: "Linear", todoist: "Todoist", asana: "Asana", notion: "Notion", googletasks: "Google Tasks", microsoft_todo: "Microsoft To Do", ticktick: "TickTick" }
const unavailableFeedCopy = {
  missing: "This email is no longer available",
  outdated: "This Gmail card is out of date",
  disconnected: "This Gmail mailbox is no longer connected",
}
const close = () => openDetail(null)
const onOpenChange = (o: boolean) => !o && close()
type CardProps = { container: HTMLElement | null; open: boolean }

function More({ children }: { children: React.ReactNode }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild><Button size="icon-sm" variant="ghost" aria-label="More" className="ml-auto rounded-full text-muted-foreground"><MoreHorizontal /></Button></DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-56">{children}</DropdownMenuContent>
    </DropdownMenu>
  )
}

const overlaps = (e: CalEvent, events: CalEvent[]) => events.filter((o, i) => events.findIndex((same) => same.id === o.id) === i && o.id !== e.id && !declined(o) && !o.all_day && !e.all_day && o.start < e.end && o.end > e.start)

/** When, where, who and what clashes, for one event. Shared by the event card and a suggestion about an event. */
function EventFacts({ e, compact }: { e: CalEvent; compact?: boolean }) {
  const { calendar, calendarGrid } = useRemyState()
  const now = clock()
  const clashes = declined(e) ? [] : overlaps(e, [calendarGrid, calendar].flatMap((c) => c?.events ?? []))
  return (
    <div className="space-y-3">
      <div className="flex items-baseline gap-2">
        <p className={cn("tabular", compact ? "text-body" : "text-lead font-medium")}>{e.all_day ? daysLabel(e.start, e.end, now) : `${dayLabel(e.start, now)}, ${timeOf(e.start)} – ${timeOf(e.end)}`}</p>
        {!e.all_day && e.start > now && e.start - now < 12 * 3_600_000 && <span className="text-small text-blue tabular">{until(e.start, now)}</span>}
      </div>
      {e.leave_by && e.leave_by > now && (
        <div className="flex items-center gap-2.5 rounded-card bg-event-blue-bg px-3 py-2 text-body text-event-blue-strong" role="note">
          <Car className="size-4 shrink-0" />
          <span className="flex-1">Leave by <span className="font-medium tabular">{timeOf(e.leave_by)}</span>{e.travel && <> · {e.travel}</>}</span>
        </div>
      )}
      {clashes.map((c) => (
        <div key={c.id} className="flex items-center gap-2.5 rounded-card bg-coral/10 px-3 py-2 text-body text-coral" role="note">
          <TriangleAlert className="size-4 shrink-0" />
          <span className="flex-1 truncate">Overlaps {c.title} · <span className="tabular">{timeOf(c.start)} – {timeOf(c.end)}</span></span>
        </div>
      ))}
    </div>
  )
}

function SnoozeOptions({ snooze }: { snooze: (until: number, said: string) => void }) {
  const [now, setNow] = useState(clock)
  const evening = new Date(now).setHours(18, 0, 0, 0)
  useEffect(() => {
    const refresh = () => setNow(clock())
    const next = evening > now ? evening : new Date(now).setHours(24, 0, 0, 0)
    const timer = setTimeout(refresh, next - clock())
    window.addEventListener("focus", refresh)
    document.addEventListener("visibilitychange", refresh)
    return () => {
      clearTimeout(timer)
      window.removeEventListener("focus", refresh)
      document.removeEventListener("visibilitychange", refresh)
    }
  }, [now, evening])
  return (
    <>
      {evening > now && <DropdownMenuItem onSelect={event => {
        if (evening > clock()) return snooze(evening, "Snoozed until 6 PM")
        event.preventDefault()
        setNow(clock())
      }}>Snooze until 6 PM</DropdownMenuItem>}
      <DropdownMenuItem onSelect={() => snooze(addDays(clock(), 1).setHours(9, 0, 0, 0), "Snoozed until tomorrow 9 AM")}>Snooze until tomorrow</DropdownMenuItem>
    </>
  )
}

function useThreadDetail(latest: FeedItem, open: boolean, { unavailableFeedDetails, features, stale, connection }: ReturnType<typeof useRemyState>) {
  const client = useClient()
  const unavailable = unavailableFeedDetails[latest.id]?.reason
  /** A refreshed list brings back only the first lines, so what was read stays on screen while it is read again. */
  const [read, setRead] = useState(latest)
  if (latest.thread && latest !== read) setRead(latest)
  const item = latest.thread || !read.thread || unavailable ? latest : { ...latest, thread: read.thread, files: read.files, history: read.history }
  const hasThread = Boolean(latest.thread)
  const canLoadDetail = stale.feed === undefined && features.includes("feed.detail")
  useEffect(() => {
    // The Mac drops a read it can't pass on, and one left waiting would block the next
    if (open && canLoadDetail && !unavailable && connection === "online") client.loadFeedDetail(item.id)
  }, [client, open, canLoadDetail, unavailable, item.id, hasThread, connection])
  return { item, unavailable, canLoadDetail }
}

function ThreadAside({ item, from, name }: { item: FeedItem; from: FeedItem["from"]; name: string }) {
  return (
    <>
      {from && (
        <div className="flex items-center gap-2.5">
          <PersonAvatar person={from} size="lg" />
          <div className="min-w-0">
            <p className="truncate text-body font-medium">{from.name}</p>
            <p className="truncate text-small text-muted-foreground">{from.email ?? from.handle ?? name}</p>
          </div>
        </div>
      )}
      {item.files?.length ? <Group title="Attachments"><div className="space-y-2">{item.files.map((f) => <FileTile key={f.name} file={f} />)}</div></Group> : null}
      {item.history?.length ? <Group title={from ? `Recent with ${from.name.split(" ")[0]}` : "Recent"}><RelatedList items={item.history} /></Group> : null}
    </>
  )
}

function Thread({ item: latest, container, open, caret }: { item: FeedItem; caret?: number } & CardProps) {
  const client = useClient()
  const detail = useDetail()
  const state = useRemyState()
  const { apps, errors, features, foundMail, writing, replyEdits, newerMail, stale, mail, connection } = state
  const { item, unavailable, canLoadDetail } = useThreadDetail(latest, open, state)
  const from = useKnown()(item.from)
  const app = apps.find((a) => a.slug === item.app)
  const listed = mail?.find((row) => row.id === item.id)
  /** Older mail that only a search found is never listed on Home, so there is nothing to teach about it. */
  const searched = !listed && foundMail.some((row) => row.id === item.id)
  const replyable = (item.kind === "reply" && (answerable(item) || !reviewMail(item) || replyEdits[item.id] !== undefined)) || item.kind === "mention" || item.kind === "waiting" || item.kind === "promised"
  const replyExpected = item.reply_expected !== false
  const [held, setHeld] = useState<string>()
  if (!open && held !== undefined) setHeld(undefined)
  const answered = replyExpected || item.saved_reply ? item : { ...item, draft: undefined }
  const { text, base, behind } = replyOf(answered, state, held)
  const target = `feed-${item.id}`
  const invite = feedInvite(item, features)
  const draftTarget = `draft-${item.id}`
  const detailError = errors[feedDetailTarget(item.id)]
  const sending = writing[target]
  const drafting = replyExpected && writing[draftTarget]
  const offline = connection !== "online"
  const act = async (action: "done" | "mute") => {
    const result = await client.write({ type: "feed.act", item: item.id, action }, target, "feed")
    if (result) closeDetail(detail)
    return result
  }
  const snooze = (until: number, said: string) => {
    if (client.snooze(item.id, until, said)) closeDetail(detail)
  }
  const name = app?.name ?? appName(item.app)
  const reply = { item: item.id, text: text.trim(), ...base }
  const needsReview = open && replyable && item.app === "gmail" && !!reply.text && !behind && !drafting && !unavailable
  const check = useGmailReview(needsReview ? [{ ...reply, seen: newerMail[item.id]?.seen ?? [] }] : [],
    JSON.stringify([state.homeGeneration, connection, features.includes("gmail.review.v1"), item.maybe_sent]),
    (value) => client.reviewReply(value), (ticket) => client.send({ type: "feed.review.cancel", ticket }))
  const send = async () => {
    const result = await client.sendReplies([reply], target, check.take())
    if (result?.sent?.includes(item.id)) closeDetail(detail)
  }
  const draft = async () => {
    setHeld(undefined)
    if (item.draft) {
      if (replyEdits[item.id] !== undefined) client.setReplyDraft(item.id, item.draft)
      return
    }
    const written = await client.write({ type: "feed.draft", items: [item.id], explicit: true }, draftTarget, "feed")
    if (written && foundMail.some((row) => row.id === item.id)) client.loadFeedDetail(item.id, true)
  }
  const messages = withNewer(item.thread ?? (item.from ? [{ from: item.from, at: item.at, text: item.snippet ?? item.title, app: item.app }] : []), newerMail[item.id])
  const openApp = () => client.send({ type: "open", target: item.url ?? item.app })
  return (
    <DetailCard
      open={open}
      onOpenChange={onOpenChange}
      container={container}
      layoutId={morphId({ kind: "feed", id: item.id })}
      eyebrow={<><AppLogo src={app?.logo ?? logoOf(item.app)} name={name} className="size-4" /><span className="truncate">{name}{item.from?.handle ? ` · ${item.from.handle}` : ""}</span>{item.due_at && <><span className="text-faint">·</span><span className="shrink-0 text-coral tabular">{item.kind === "invite" ? inviteWhen(item) : `due ${dayLabel(item.due_at, clock())}`}</span></>}</>}
      title={item.title}
      info={item.why}
      footer={stale.feed !== undefined ? <StaleLine parts={["feed"]} /> : !unavailable && (
        <>
          {replyable && item.maybe_sent ? (
            <>
              <Button size="sm" className="rounded-full px-3.5" onClick={openApp}>Check in {name} <ArrowUpRight /></Button>
              <Button size="sm" variant="ghost" className="rounded-full px-3" disabled={!check.ready || !text.trim() || behind || sending} onClick={send}>{sending ? "Sending…" : "Send anyway"}</Button>
            </>
          ) : replyable ? (
            <Button variant="primary" size="sm" className="rounded-full px-3.5" disabled={!check.ready || !text.trim() || behind || drafting || sending} onClick={send}>{sending ? "Sending…" : "Send"}</Button>
          ) : invite ? <InviteAnswer invite={invite} leaves onSent={() => closeDetail(detail)} />
          : item.kind === "invite" ? (
            <Button variant="primary" size="sm" className="rounded-full px-3.5" disabled={sending} onClick={async () => { if (await acceptInvite(client, item)) closeDetail(detail) }}>{sending ? "Accepting…" : "Accept"}</Button>
          ) : null}
          {!item.maybe_sent && <Button size="sm" variant="ghost" className="rounded-full px-3" onClick={openApp}>Open in {name} <ArrowUpRight /></Button>}
          <More>
            <DropdownMenuItem onSelect={async () => { if (await act("done")) toast("Cleared from Inbox") }}>Mark done</DropdownMenuItem>
            <SnoozeOptions snooze={snooze} />
            {features.includes("mail.teach") && teachable(item) && !searched && (
              <>
                <DropdownMenuSeparator />
                {!listed?.needed && <DropdownMenuItem onSelect={() => { void teachMail(client, item, true); closeDetail(detail) }}>This needs me</DropdownMenuItem>}
                <DropdownMenuItem onSelect={() => { void teachMail(client, item, false); closeDetail(detail) }}>Doesn't need me</DropdownMenuItem>
              </>
            )}
            {from && (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuItem onSelect={async () => {
                  if (await act("mute")) toast(`Muted ${from.name}`, { action: { label: "Undo", onClick: () => client.send({ type: "feed.unmute", app: item.app, sender: item.from!.id ?? item.from!.name }, target) } })
                }}>Mute {from.name}</DropdownMenuItem>
              </>
            )}
          </More>
        </>
      )}
      aside={(item.files?.length || item.history?.length || item.from) && <ThreadAside item={item} from={from} name={name} />}
    >
      <InlineError
        message={unavailable ? unavailableFeedCopy[unavailable] : detailError ? (item.app === "gmail" ? "Gmail couldn’t load this email" : "Couldn’t load these details") : undefined}
        onRetry={!unavailable && canLoadDetail && detailError ? () => client.loadFeedDetail(item.id) : undefined}
      />
      {!check.reviews && <Conversation messages={messages} />}
      {needsReview && <GmailCheck review={check.reviews?.[0]} error={check.error} refresh={check.refresh} unsure={item.maybe_sent} />}
      {offline && !item.thread && (item.app === "gmail" || item.app === "outlook") && <p role="status" className="mt-2 text-small text-muted-foreground">Offline. The rest of this email needs a connection.</p>}
      {replyable && (
        <div className="relative mt-5">
          {drafting ? (
            <div className="grid min-h-28 place-items-start rounded-card border px-3 py-2.5"><TextShimmer as="span" duration={1.4} className="text-body">Drafting</TextShimmer></div>
          ) : (
            <DraftBox draft={{ app: item.app, to: from ? [from] : [], text }} text={text} onText={(next) => client.setReplyDraft(item.id, next)} onFocus={() => setHeld((was) => was ?? remysWords(answered, state))} maybeSent={item.maybe_sent} placeholder="Reply" caret={caret} />
          )}
          {stale.feed === undefined && !unavailable && replyExpected && !drafting && !text && !item.saved_reply && (item.draft || replyEdits[item.id] === undefined) && !item.maybe_sent && (
            <Button size="xs" variant="ghost" className="absolute top-1.5 right-1.5 rounded-full text-muted-foreground" disabled={sending} onClick={draft}>
              <PenLine /> Draft
            </Button>
          )}
          <SavedReply item={item} disabled={sending || stale.feed !== undefined} onLeave={() => closeDetail(detail)} />
        </div>
      )}
      <InlineError message={errors[target] ?? (replyExpected ? errors[draftTarget] : undefined)} onDismiss={() => { client.clearError(target); client.clearError(draftTarget) }} />
    </DetailCard>
  )
}

function SuggestionDetail({ s, container, open, go }: { s: Suggestion; go: (view: View) => void } & CardProps) {
  const client = useClient()
  const detail = useDetail()
  const { apps, calendar, errors, writing, stale, homeGeneration } = useRemyState()
  const k = suggestionKinds[s.kind]
  const [typed, setTyped] = useWords<string>("suggestion:" + s.id)
  const text = typed ?? s.draft?.text ?? ""
  const target = `suggestion-${s.id}`
  const mail = s.mail_actions !== undefined
  const sendOffer = !mail && s.offer?.label === "Send" && Boolean(s.draft)
  const accept = async () => {
    if (!s.offer || client.state.homeGeneration !== homeGeneration || client.state.writing[target]) return
    const reply = await client.write({ type: "suggestion.act", suggestion: s.id, action: "accept", draft: s.draft ? text.trim() : undefined }, target, "suggestions", 120_000)
    if (!reply || client.state.homeGeneration !== homeGeneration) return
    setTyped(undefined)
    closeDetail(detail)
    toast(sendOffer ? "Send requested" : s.offer.label)
  }
  const act = (action: "dismiss" | "snooze" | "never", until?: number) => { client.actOnSuggestion(s.id, action, { until }); close() }
  const logo = new Map(apps.map((a) => [a.slug, a.logo]))
  const event = s.event ? calendar?.events.find((e) => e.id === s.event) : undefined
  const evidence = Boolean(s.source?.length || s.draft || event)
  return (
    <DetailCard
      open={open}
      onOpenChange={onOpenChange}
      container={container}
      layoutId={morphId({ kind: "suggestion", id: s.id })}
      eyebrow={<>{mail ? <><Mail className="size-4 shrink-0" aria-hidden />{appName(s.source?.at(-1)?.app ?? "gmail")}</> : <><span className={cn("size-1.5 rounded-full", k.dot)} />{k.label}</>}{s.expires_at && <><span className="text-faint">·</span><span className="tabular">until {timeOf(s.expires_at)}</span></>}</>}
      title={s.title}
      info={s.why}
      footer={stale.suggestions !== undefined ? <StaleLine parts={["suggestions"]} /> :
        <>
          {s.mail_actions?.map(({ kind, label }) => (
            <Button key={kind} size="sm" variant="pill" className="h-auto min-h-7 max-w-full rounded-full px-3.5 py-1 wrap-anywhere whitespace-normal aria-disabled:opacity-50" aria-disabled={Boolean(writing[target])} onClick={async () => {
              if (writing[target]) return
              if (await client.acceptMailAction(s.id, kind)) {
                closeDetail(detail)
                if (kind === "travel_profile") go("chat")
              }
            }}>{label}</Button>
          ))}
          {!mail && s.offer && <Button variant="primary" size="sm" className="rounded-full px-3.5" disabled={writing[target] || (Boolean(s.draft) && !text.trim())} onClick={accept}>{s.offer.label}</Button>}
          {event && <Button size="sm" variant="ghost" className="rounded-full px-3" onClick={() => openDetail({ kind: "event", id: event.id })}>{event.title} <ArrowUpRight /></Button>}
          {s.kind !== "brief" && !event && <Button size="sm" variant="ghost" className="rounded-full px-3" disabled={writing[target]} onClick={() => act("snooze", clock() + 3_600_000)}>In an hour</Button>}
          {!writing[target] && <More>
            {s.kind !== "brief" && event && <DropdownMenuItem onSelect={() => act("snooze", clock() + 3_600_000)}>Remind me in an hour</DropdownMenuItem>}
            <DropdownMenuItem onSelect={() => act("dismiss")}>Dismiss</DropdownMenuItem>
            {s.rule && <DropdownMenuItem onSelect={() => { act("never"); toast(`Remy won't suggest ${s.rule!.label}`, { action: { label: "Settings", onClick: () => go("settings") } }) }}>Stop suggesting {s.rule.label}</DropdownMenuItem>}
          </More>}
        </>
      }
      aside={
        (s.files?.length || s.related?.length || event?.attendees?.length || s.place) && (
          <>
            {s.files?.length ? <Group title={s.files.length === 1 ? "File" : "Files"}><div className="space-y-2">{s.files.map((f) => <FileTile key={f.name} file={f} />)}</div></Group> : null}
            {event?.attendees?.length ? <Group title="People"><Attendees people={event.attendees} /></Group> : null}
            {s.place && <MapTile lat={s.place.lat} lon={s.place.lon} name={s.place.name} />}
            {s.related?.length ? <Group title={s.related.every((r) => r.kind === "pr") ? "Changes" : "Related"}><RelatedList items={s.related} /></Group> : null}
          </>
        )
      }
    >
      {s.catchup && stale.suggestions === undefined && <CatchUp s={s} />}
      {(mail || !evidence) && !s.catchup && s.detail && <p className={cn("text-body text-muted-foreground", mail && "mb-3 wrap-anywhere text-pretty")}>{s.detail}</p>}
      {!evidence && s.detail && <SourceChips sources={s.detail_sources} className="mt-2" />}
      {event && <EventFacts e={event} />}
      {mail && Boolean(s.mail_facts?.length) && (
        <Group title="Next steps">
          <ul className="divide-y overflow-hidden rounded-card border bg-card px-3">
            {s.mail_facts?.map((fact, i) => {
              const links = mailSourceLinks(fact.sources)
              return (
                <li key={i} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5 py-2.5">
                  <p className="min-w-[min(100%,14rem)] flex-1 wrap-anywhere text-body text-pretty">{fact.text}</p>
                  {links.length ? (
                    <div className="flex min-w-0 max-w-full flex-wrap items-center gap-1.5">
                      {links.map(({ href, hostname }) => (
                        <a key={href} href={href} target={isNative() ? undefined : "_blank"} rel="noopener noreferrer" referrerPolicy="no-referrer" className="inline-flex min-h-6 min-w-0 max-w-full items-center gap-1 rounded-full border bg-muted/55 px-2 py-0.5 text-small font-medium text-foreground hover:bg-muted hover:underline focus-visible:outline-2 focus-visible:outline-ring">
                          <span className="wrap-anywhere">{hostname}</span><ArrowUpRight className="size-3 shrink-0 text-muted-foreground" aria-hidden />
                        </a>
                      ))}
                    </div>
                  ) : <span className="text-small text-muted-foreground">No source linked</span>}
                </li>
              )
            })}
          </ul>
        </Group>
      )}
      {s.source?.length && !s.catchup ? (mail ? (
        <div className={cn("wrap-anywhere", Boolean(s.mail_facts?.length) && "mt-4")}>
          <Group title="Original email"><Conversation messages={s.source} /></Group>
        </div>
      ) : <div className={cn(event && "mt-5")}><Conversation messages={s.source} /></div>) : null}
      {mail && s.mail_facts === undefined && Boolean(s.mail_checklist?.length) && (
        <div className="mt-4">
          <Group title="Travel checklist">
            <ul className="list-disc space-y-1 pl-4 text-body text-pretty marker:text-faint">
              {s.mail_checklist?.map((line, i) => <li key={i}>{line}</li>)}
            </ul>
          </Group>
        </div>
      )}
      {!mail && s.draft && <fieldset disabled={writing[target]} className="mt-5"><DraftBox draft={s.draft} text={text} onText={(next) => setTyped(next === s.draft?.text ? undefined : next)} /></fieldset>}
      <InlineError message={sendOffer && errors[target] ? `Send not confirmed. ${errors[target]}` : errors[target]} onDismiss={() => client.clearError(target)} />
      {s.items && (
        <ul className="-mx-3 mt-1">
          {s.items.map((i) => (
            <li key={i.title}>
              <button onClick={() => client.send({ type: "open", target: i.url ?? i.app })} className="flex w-full items-start gap-3 rounded-row px-3 py-2 text-left transition-colors hover:bg-muted/70 active:bg-muted">
                <AppLogo src={logo.get(i.app) ?? logoOf(i.app)} name={i.app} className="mt-0.5 size-4 rounded" />
                <span className="min-w-0 flex-1">
                  <span className="block text-body">{i.title}</span>
                  <span className="block text-small text-muted-foreground">{i.why}</span>
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </DetailCard>
  )
}

function TaskDetail({ task, container, open, go }: { task: Task; go: (view: View) => void } & CardProps) {
  const client = useClient()
  const { tasks, features, errands, errors, stale, macFresh } = useRemyState()
  const list = tasks?.lists.find((l) => l.id === task.list)
  const saved = stale.tasks !== undefined && !(macFresh.tasks && list?.source === "mac")
  const app = list ? taskApps[list.source] ?? list.source : "the original app"
  const now = clock()
  const subtasks = task.subtasks ?? []
  const ref: TaskRef = { id: task.id, title: task.title, notes: task.notes, due: task.due, due_all_day: task.due_all_day }
  const target = `errand-${task.id}`
  const helping = `task-help-${task.id}`
  const looks = !saved && !task.done && features.includes("task.errand")
  const kept = looks ? errands[task.id] : undefined
  const found = kept && now - kept.checked_at < ERRAND_KEEP ? kept : undefined
  const answered = Boolean(found && (found.facts.length || found.options.length))
  const lookUp = () => client.send({ type: "task.errand", task: ref }, target)
  const [started, setStarted] = useState(false)
  const hasResult = Boolean(found)
  const lookupMissing = useEffectEvent(lookUp)
  useEffect(() => {
    if (looks && !hasResult) lookupMissing()
  }, [task.id, looks, hasResult])
  const helpError = errors[helping]
  useEffect(() => {
    if (helpError) setStarted(false)
  }, [helpError])
  const next = answered ? found?.next?.label : undefined
  const more = Boolean(task.notes || subtasks.length || task.source)
  return (
    <DetailCard
      open={open}
      onOpenChange={onOpenChange}
      container={container}
      layoutId={morphId({ kind: "task", id: task.id })}
      eyebrow={<><SourceIcon source={list?.source ?? "remy"} mac="Reminders" className="size-3.5" /><span className="truncate">{!list ? "Tasks" : list.source === "mac" || list.source === "remy" ? list.name : `${app} · ${list.name}`}</span></>}
      title={<span className={cn(task.done && "text-muted-foreground line-through decoration-faint")}>{task.title}</span>}
      footer={saved ? <StaleLine parts={["tasks"]} /> :
        <>
          {next && <Button size="sm" className="rounded-full px-3.5" disabled={started} onClick={() => { client.send({ type: "task.help", task: ref, step: true }, helping); setStarted(true) }}>{started ? "On it" : next}</Button>}
          <Button size="sm" variant={next ? "outline" : "default"} className="rounded-full px-3.5" onClick={() => { client.completeTask(task.id, !task.done); if (!task.done) close() }}><Check /> {task.done ? "Mark not done" : "Complete"}</Button>
          {!task.done && features.includes("task.help") && <Button size="sm" variant="ghost" className="rounded-full px-3" onClick={() => { client.send({ type: "task.help", task: ref }); close(); go("chat") }}>Ask Remy about this</Button>}
          {task.url && <Button size="sm" variant="ghost" className="rounded-full px-3" onClick={() => client.send({ type: "open", target: task.url! })}>Open in {app} <ArrowUpRight /></Button>}
        </>
      }
      aside={
        <>
          <Group title="Due"><TaskDate task={task} list={list} now={now} /></Group>
          {task.priority && <Fact label="Priority"><span className="capitalize">{task.priority}</span></Fact>}
          {task.links?.length ? <Group title="Links"><RelatedList items={task.links.map((l) => ({ kind: "thread", app: l.app, title: l.title, url: l.url, meta: new URL(l.url).hostname.replace(/^www\./, "") }))} /></Group> : null}
        </>
      }
    >
      {errors[helping] && <div className="mb-4"><InlineError message={errors[helping]} onDismiss={() => client.clearError(helping)} /></div>}
      {looks && !found && (
        <div className={cn(more && "mb-5")}>
          {errors[target] ? <InlineError message={errors[target]} onRetry={lookUp} /> : <TextShimmer as="p" duration={1.6} className="text-body">Looking this up…</TextShimmer>}
        </div>
      )}
      {found && answered && <ErrandAnswer found={found} started={started} className={cn(more && "mb-5")} />}
      {task.notes && <p className="text-body whitespace-pre-wrap text-pretty">{task.notes}</p>}
      {subtasks.length > 0 && (
        <div className={cn(task.notes && "mt-4")}>
          <p className="mb-1 text-small text-muted-foreground tabular">{subtasks.filter((t) => t.done).length} of {subtasks.length}</p>
          <ul>
            {subtasks.map((t) => (
              <li key={t.title} className="flex items-center gap-2.5 py-1 text-body">
                {t.done ? <span className="grid size-4 place-items-center rounded-full bg-blue"><Check className="size-2.5 text-white" strokeWidth={3} /></span> : <Circle className="size-4 text-faint" />}
                <span className={cn(t.done && "text-muted-foreground line-through decoration-faint")}>{t.title}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {task.source && <div className={cn((task.notes || subtasks.length > 0) && "mt-5")}><Conversation messages={[task.source]} /></div>}
      {!more && task.due === undefined && !(looks && !found) && !answered && <p className="text-small text-muted-foreground">No details</p>}
    </DetailCard>
  )
}

/** The brain keeps a lookup this long; after it, opening the task looks again. */
const ERRAND_KEEP = 12 * 60 * 60 * 1000

/** What one lookup found for an errand, in place: each fact beside the page that states it, or at most three options to open. */
function ErrandAnswer({ found, started, className }: { found: Errand; started: boolean; className?: string }) {
  const client = useClient()
  const day = dayLabel(found.checked_at)
  return (
    <div className={className}>
      {found.facts.length > 0 && (
        <dl className="divide-y">
          {found.facts.map((fact) => (
            <div key={fact.label} className="grid grid-cols-[6.5rem_minmax(0,1fr)] gap-3 py-2.5 first:pt-0">
              <dt className="pt-px text-small text-muted-foreground">{fact.label}</dt>
              <dd className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1">
                <p className="text-body text-pretty">{fact.text}</p>
                <SourceChips sources={[fact.source]} checked={false} />
              </dd>
            </div>
          ))}
        </dl>
      )}
      {found.options.length > 0 && (
        <ol className="divide-y">
          {found.options.map((option) => (
            <li key={option.source.url + option.name} className="flex items-center gap-3 py-2.5 first:pt-0">
              <div className="min-w-0 flex-1">
                <p className="truncate text-body font-medium" title={option.name}>{option.name}</p>
                <p className="text-small text-muted-foreground text-pretty">{option.why}</p>
                <SourceChips sources={[option.source]} checked={false} className="mt-1.5" />
              </div>
              <span className="shrink-0 text-body tabular">{option.price}</span>
              <Button size="sm" variant="outline" className="shrink-0 rounded-full px-3" onClick={() => client.send({ type: "open", target: option.source.url })}>Open <ArrowUpRight /></Button>
            </li>
          ))}
        </ol>
      )}
      <p className="mt-2 text-small text-faint tabular">{started ? "Remy is on it, and stops before anything you pay for or submit." : `Checked ${day === "Today" ? timeOf(found.checked_at) : day}`}</p>
    </div>
  )
}

/** Uber's own rider link, with only the drop-off point in it. */
const uberTo = ({ lat, lon }: Pin) => `https://m.uber.com/looking?${encodeURIComponent("drop[0]")}=${encodeURIComponent(JSON.stringify({ latitude: lat, longitude: lon }))}`

function EventDetail({ id, searched, container, go, open, uber, prep }: { id: string; searched?: { account?: string; found?: boolean }; go: (view: View) => void; uber?: boolean; prep?: boolean } & CardProps) {
  const client = useClient()
  const state = useRemyState()
  const { calendar, agenda, features, stale, foundEvents } = state
  const hit = foundEvents.find((e) => e.id === id)
  const held = calendar?.events.find((e) => e.id === id) ?? client.contacts.meeting(id)
  // What he picked is what shows: a row the search found, not an older copy held for today or People, and the other way round.
  const full = searched?.found ? hit ?? held : held ?? hit
  const brief = agenda.find((a) => a.id === id)
  const e: CalEvent | undefined = full ?? (brief && { id, calendar: "", title: brief.title, start: brief.at, end: brief.end ?? brief.at, place: brief.place, link: brief.link })
  const left = Boolean(searched?.account && !(among(calendarKeys(state), searched.account) && among(state.eventAccounts, searched.account)))
  useEffect(() => { if (left) close() }, [left])
  const [ride, setRide] = useState<{ to: string; map?: boolean; moved?: Pin } | null>(null)
  useEffect(() => { if (!open) setRide(null) }, [open])
  if (!e || left) return null
  const cal = (calendar?.calendars ?? []).concat(client.contacts.snapshot().calendars).find((c) => c.id === e.calendar)
    ?? (e === hit ? { name: hit.calendar_name, color: hit.color } : undefined)
  const virtual = Boolean(e.link)
  const guests = (searched ? e.guest_list ?? e.attendees : e.attendees) ?? []
  const pending = !searched && e !== hit && oldRsvp(e, features)
  const invite = eventInvite(e, features)
  const rsvp = (answer: "yes" | "no" | "maybe") => client.send({ type: "event.rsvp", event: e.id, answer }, `rsvp-${e.id}`)
  const dropOff = uber && !virtual && e.place && e.end > clock() ? e.pin : undefined
  const to = JSON.stringify([e.id, e.calendar, e.place, dropOff?.lat, dropOff?.lon])
  if (ride && ride.to !== to) setRide(null)
  else if (ride && dropOff) {
    const pin = ride.moved ?? dropOff
    return (
      <DetailCard
        open={open}
        onOpenChange={onOpenChange}
        container={container}
        layoutId={morphId({ kind: "event", id })}
        size="sm"
        eyebrow={<span className="truncate">{e.title}</span>}
        title="Uber"
        footer={
          <>
            <Button size="sm" className="rounded-full px-3.5" onClick={() => { if (e.end <= clock()) return setRide(null); client.send({ type: "open", target: uberTo(pin) }); close() }}>Open Uber <ArrowUpRight /></Button>
            <Button size="sm" variant="ghost" className="rounded-full px-3" onClick={() => setRide(null)}>Back</Button>
            {ride.moved && <Button size="sm" variant="ghost" className="ml-auto rounded-full px-3" onClick={() => setRide({ to, map: true })}>Reset</Button>}
          </>
        }
      >
        <div className="flex items-start gap-3">
          <div className="min-w-0 flex-1"><Fact label="Drop-off"><span aria-live="polite" className="wrap-anywhere">{ride.moved ? <>Dropped pin<span className="sr-only">{` ${pin.lat.toFixed(5)}, ${pin.lon.toFixed(5)}`}</span></> : e.place}</span></Fact></div>
          {!ride.map && <Button size="sm" variant="ghost" className="mt-0.5 -mr-2 rounded-full px-3" onClick={() => setRide({ to, map: true })}><MapPinned /> Move</Button>}
        </div>
        {ride.map && <PinMap pin={pin} onMove={(moved) => setRide({ to, map: true, moved })} className="mt-2" />}
      </DetailCard>
    )
  }
  return (
    <DetailCard
      open={open}
      onOpenChange={onOpenChange}
      container={container}
      layoutId={morphId({ kind: "event", id })}
      eyebrow={cal ? <><span className="size-2 rounded-full" style={{ background: cal.color }} /><span className="truncate">{cal.name}</span></> : <span>{dayLabel(e.start, clock())}</span>}
      title={e.title}
      footer={
        <>
          {pending && (stale.calendar !== undefined ? <StaleLine parts={["calendar"]} /> :
            <>
              <Button size="sm" className="rounded-full px-3.5" onClick={() => rsvp("yes")}>Going</Button>
              <Button size="sm" variant="outline" className="rounded-full px-3" onClick={() => rsvp("maybe")}>Maybe</Button>
              <Button size="sm" variant="ghost" className="rounded-full px-3" onClick={() => rsvp("no")}>Decline</Button>
            </>
          )}
          {e.link && !pending && <Button size="sm" className="rounded-full px-3.5" onClick={() => { client.send({ type: "open", target: href(e.link!) }); close() }}><Video /> Join</Button>}
          {!virtual && e.place && <Button size="sm" variant={e.link ? "ghost" : "default"} className="rounded-full px-3.5" onClick={() => client.send({ type: "open", target: `https://maps.apple.com/?daddr=${encodeURIComponent(e.place!)}` })}><Car /> Directions</Button>}
          {dropOff && <Button size="sm" variant="ghost" className="rounded-full px-3" onClick={() => setRide({ to })}><CarTaxiFront /> Uber</Button>}
          <Button size="sm" variant="ghost" className="rounded-full px-3" onClick={() => { close(); go("calendar") }}>Open in Calendar</Button>
        </>
      }
      aside={
        (guests.length > 0 || (e.place && !virtual)) && (
          <>
            {guests.length > 0 && (
              <Group title={guestSummary(guests)}>
                <Attendees people={guests} />
              </Group>
            )}
            {e.place && !virtual && (
              <Group title="Where">
                <p className="text-body">{e.place}</p>
                {e.lat !== undefined && e.lon !== undefined && <MapTile lat={e.lat} lon={e.lon} name={e.place} className="mt-2" />}
              </Group>
            )}
          </>
        )
      }
    >
      <EventFacts e={e} />
      {invite && <InviteAnswer invite={invite} status={e.answer?.status} className="mt-3" />}
      {e.notes && <p className="mt-4 text-body whitespace-pre-wrap text-pretty">{e.notes}</p>}
      {prep && e.prep?.length ? <Group title="Related"><RelatedList items={e.prep} /></Group> : null}
    </DetailCard>
  )
}

function TvCard({ container, open }: CardProps) {
  return (
    <DetailCard open={open} onOpenChange={onOpenChange} container={container} layoutId={morphId({ kind: "tv", id: "setup" })} title="TV" size="sm">
      <TVSetup onDone={close} />
    </DetailCard>
  )
}

/** `uber` offers a ride to an upcoming event's pinned place, and `prep` lists what to look at before it; only the new app asks for them. */
export function DetailHost({ container, go, uber, prep }: { container: HTMLElement | null; go: (view: View) => void; uber?: boolean; prep?: boolean }) {
  const current = useDetail()
  const { feed, mail, foundMail, suggestions, tasks, unavailableFeedDetails } = useRemyState()
  const [last, setLast] = useState(current)
  useEffect(() => { if (current) setLast(current) }, [current])
  const detail = current ?? last
  const found = !detail ? undefined
    : detail.kind === "feed" ? feed.find((f) => f.id === detail.id) ?? mail?.find((f) => f.id === detail.id) ?? foundMail.find((f) => f.id === detail.id) ?? unavailableFeedDetails[detail.id]?.item
    : detail.kind === "suggestion" ? suggestions.find((x) => x.id === detail.id)
    : detail.kind === "task" ? tasks?.tasks.find((x) => x.id === detail.id)
    : undefined
  /** The item as last seen, so a card whose item leaves the list closes like any other card instead of vanishing. */
  const kept = useRef<{ detail: typeof detail; item?: FeedItem | Suggestion | Task }>({ detail: null })
  if (kept.current.detail?.kind !== detail?.kind || kept.current.detail?.id !== detail?.id) kept.current = { detail }
  if (found) kept.current.item = found
  const item = found ?? kept.current.item
  const gone = current !== null && !found && item !== undefined
  useEffect(() => { if (gone) closeDetail(current) }, [gone, current])
  const open = current !== null && !gone
  if (!detail) return null
  if (detail.kind === "tv") return <TvCard container={container} open={open} />
  if (detail.kind === "whoop") return <WhoopCard container={container} open={open} />
  if (detail.kind === "call") return <CallDetail key={detail.id} id={detail.id} container={container} open={open} />
  if (detail.kind === "feed") return item ? <Thread key={detail.id} item={item as FeedItem} container={container} open={open} caret={detail.caret} /> : null
  if (detail.kind === "suggestion") return item ? <SuggestionDetail key={detail.id} s={item as Suggestion} container={container} open={open} go={go} /> : null
  if (detail.kind === "plan") return <PlanSheet key="plan" paused={detail.id === "paused"} container={container} open={open} />
  if (detail.kind === "task") return item ? <TaskDetail key={detail.id} task={item as Task} container={container} open={open} go={go} /> : null
  return <EventDetail key={detail.id} id={detail.id} searched={detail.searched} container={container} go={go} open={open} uber={uber} prep={prep} />
}

import { lazy, Suspense, useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type ReactNode } from "react"
import { Archive, CalendarPlus, ChevronDown, ChevronLeft, ChevronUp, CornerUpLeft, Ellipsis, ExternalLink, Forward, Inbox, ListPlus, Mail, PenLine, ReplyAll, ShieldAlert, Star, Tag, TextQuote, Trash2, X } from "lucide-react"
import { AddToDo } from "@/components/add-todo"
import { InlineError } from "@/components/inline-error"
import { Button } from "@/components/ui/button"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuShortcut, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { Skeleton } from "@/components/ui/skeleton"
import { Spinner } from "@/components/ui/spinner"
import { clock } from "@/lib/clock"
import { morphId, openDetail } from "@/lib/detail"
import type { MailEventDraft, MailHandOff, MailHelp, MailMessage, MailOut, MailRow, MailTaskDraft, MailThread } from "@/lib/mail"
import { useKnown } from "@/lib/known"
import { lastWritten, replyPeople } from "@/lib/mail-compose"
import { mailText } from "@/lib/mail-html"
import { conversationOf, mailInbox } from "@/lib/mail-inbox"
import { inLabel, mailKey } from "@/lib/mail-rows"
import { dayAndTime, leaf, nameOf, when, who } from "@/lib/mail-words"
import { cn } from "@/lib/utils"
import { useRemyState } from "@/state"
import { Act } from "./act"
import { change, putAway, star, step, unread } from "./actions"
import { openInGmail } from "./open-link"
import { Message } from "./message"
import { StuckActions, whyStuck } from "./stuck"
import { useDesk, useMail } from "./use-mail"
import { Writer } from "./writer"

const EventCard = lazy(() => import("./event-card"))

type Asked = "summary" | "event" | "task"
interface Answers { key?: string; busy?: Asked; trouble?: { kind: Asked; text: string }; event?: MailEventDraft; task?: MailTaskDraft }

/** What he asked Remy of the conversation on screen, and what came back. An event found after he moved on doesn't open over the next one. */
function useAsks(thread?: MailThread) {
  const desk = useDesk()
  const key = thread && mailKey(thread)
  const last = thread && lastWritten(thread)
  const kept = key === undefined ? undefined : desk.summaries.get(key)
  const [answers, setAnswers] = useState<Answers>({})
  const here = useRef<string>(undefined)
  useEffect(() => { here.current = key; return () => { here.current = undefined } }, [key])
  const ask = async (kind: Asked) => {
    if (!thread) return
    setAnswers({ ...(answers.key === key && answers), key, busy: kind, trouble: undefined })
    const change: Answers = {}
    try {
      const help: MailHelp = await desk.help(thread.account, thread.id, kind)
      if (help.kind === "summary") desk.summaries.set(key!, { at: last?.at ?? 0, help })
      else if (help.kind === "task") change.task = help.task
      else if (help.kind === "event" && help.event) change.event = help.event
      else change.trouble = { kind, text: NO_EVENT }
    } catch (error) {
      change.trouble = { kind, text: (error as Error).message }
    }
    setAnswers((now) => now.key === key ? { ...now, busy: undefined, ...(here.current === key && change) } : now)
  }
  return {
    ...(answers.key === key && answers), key, last, ask, drop: (what: "trouble" | "event" | "task") => setAnswers((now) => ({ ...now, [what]: undefined })),
    summary: kept && kept.at === (last?.at ?? 0) ? kept.help : undefined,
  }
}
type Asks = ReturnType<typeof useAsks>
const NO_EVENT = "No event in this one"

/** Everything he can do with the conversation, on one line. What he does less often is in its menu. */
function Bar({ row, thread, asks, narrow, onLabel, Hand }: { row?: MailRow; thread?: MailThread; asks: Asks; narrow: boolean; onLabel: () => void } & MailHandOff) {
  const desk = useDesk()
  const known = useKnown()
  const list = useMail((state) => state.list)
  const aside = useMail((state) => state.aside)
  const picked = useRef<() => void>(undefined)
  const rows = row ? [row] : []
  const at = row && !aside ? list.rows.findIndex((one) => mailKey(one) === mailKey(row)) : -1
  const { label } = list.view
  const back = row && (inLabel(row, "TRASH") || inLabel(row, "SPAM"))
  const spam = label !== "SPAM" && label !== "DRAFT"
  const { last } = asks
  const hand = Hand && thread && last !== undefined
  const Ask = ({ kind, icon, children }: { kind: Asked; icon: ReactNode; children: string }) => <Button size="xs" variant="ghost" aria-label={children} title={children} className="rounded-full text-muted-foreground" disabled={asks.busy !== undefined} aria-busy={asks.busy === kind} onClick={() => void asks.ask(kind)}>{asks.busy === kind ? <Spinner /> : icon}<span className="@max-[500px]:hidden">{children}</span></Button>
  return (
    <div role="toolbar" aria-label="Conversation" className="flex h-9 shrink-0 items-center gap-0.5 pr-3 pl-4">
      {narrow && <Act label="Back" hint="Esc" onClick={() => desk.go(undefined)}><ChevronLeft /></Act>}
      {label !== "DRAFT" && <Act label={back ? "Move to Inbox" : row && !inLabel(row, "INBOX") ? "Move to Inbox" : "Archive"} hint="E" disabled={!row} onClick={() => putAway(desk, rows)}>{row && inLabel(row, "INBOX") && !back ? <Archive /> : <Inbox />}</Act>}
      {label !== "TRASH" && <Act label="Trash" hint="#" disabled={!row} onClick={() => change(desk, "trash", rows)}><Trash2 /></Act>}
      <Act label="Mark unread" hint="⇧U" disabled={!row} onClick={() => unread(desk, rows)}><Mail /></Act>
      <Act label={row?.starred ? "Remove star" : "Star"} hint="S" pressed={row?.starred} disabled={!row} onClick={() => star(desk, rows)}><Star className={row?.starred ? "fill-[#F4B242] text-[#F4B242]" : undefined} /></Act>
      <Act label="Label" hint="L" disabled={!row} onClick={onLabel}><Tag /></Act>
      <span className="flex-1" />
      {last && <>
        {!asks.summary && <Ask kind="summary" icon={<TextQuote />}>Summarize</Ask>}
        <Ask kind="event" icon={<CalendarPlus />}>Event</Ask>
        <Ask kind="task" icon={<ListPlus />}>To-do</Ask>
      </>}
      {at >= 0 && (
        <>
          <Act label="Previous" hint="K" disabled={at === 0} onClick={() => step(desk, -1)}><ChevronUp /></Act>
          <Act label="Next" hint="J" disabled={at === list.rows.length - 1} onClick={() => step(desk, 1)}><ChevronDown /></Act>
        </>
      )}
      {(hand || spam || !narrow) && <DropdownMenu>
        <DropdownMenuTrigger asChild><Button size="icon-sm" variant="ghost" aria-label="More for this conversation" className="rounded-full text-muted-foreground"><Ellipsis /></Button></DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-48" onCloseAutoFocus={(e) => { const run = picked.current; picked.current = undefined; if (run) { e.preventDefault(); run() } }}>
          {hand && <><Hand mail={{ account: thread.account, thread: thread.id, title: thread.subject || "(No subject)", from: `${last.from.you ? "Me" : nameOf(known(last.from))}, ${dayAndTime(last.at, clock())}` }} onPick={(run) => { picked.current = run }} /><DropdownMenuSeparator /></>}
          {spam && <DropdownMenuItem disabled={!row} onSelect={() => change(desk, "spam", rows)}><ShieldAlert /> Spam<DropdownMenuShortcut>!</DropdownMenuShortcut></DropdownMenuItem>}
          {!narrow && <DropdownMenuItem onSelect={() => { picked.current = () => desk.go(undefined) }}><X /> Close<DropdownMenuShortcut>Esc</DropdownMenuShortcut></DropdownMenuItem>}
        </DropdownMenuContent>
      </DropdownMenu>}
    </div>
  )
}

/** What came back from Remy, over the messages. */
function Remy({ asks }: { asks: Asks }) {
  const { key, last, trouble, task, event, summary, ask, drop } = asks
  return (
    <div className="space-y-2 px-6 empty:hidden">
      {trouble && <InlineError message={trouble.text} onRetry={trouble.text !== NO_EVENT ? () => void ask(trouble.kind) : undefined} onDismiss={() => drop("trouble")} />}
      {task && (
        <div className="flex items-center gap-2 rounded-xl bg-foreground/[0.045] py-1.5 pr-1.5 pl-3">
          <span className="min-w-0 flex-1 truncate">{task.title}</span>
          <AddToDo key={task.title} item={{ id: "mail:" + key, app: "gmail", kind: "due", title: task.title, at: last?.at ?? clock(), due_at: task.due, ...(last && !last.from.you && { from: { name: nameOf(last.from) } }) }} />
          <Button size="icon-xs" variant="ghost" aria-label="Close" className="rounded-full text-muted-foreground" onClick={() => drop("task")}><X /></Button>
        </div>
      )}
      {summary && (
        <section aria-label="Summary" className="rounded-[14px] bg-foreground/[0.045] px-4 py-3 select-text">
          <p className="text-lead tracking-normal text-pretty">{summary.summary}</p>
          {summary.points.length > 0 && <ul className="mt-2 space-y-1">{summary.points.map((point) => <li key={point} className="flex gap-2"><span aria-hidden className="mt-[7px] size-1 shrink-0 rounded-full bg-muted-foreground" />{point}</li>)}</ul>}
          {summary.asks.length > 0 && <ul aria-label="Asked of you" className="mt-2 space-y-1 font-medium">{summary.asks.map((one) => <li key={one} className="flex gap-1.5"><CornerUpLeft aria-hidden className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />{one}</li>)}</ul>}
        </section>
      )}
      {event && <Suspense><EventCard place={"event:mail:" + key} event={event} onClose={() => drop("event")} /></Suspense>}
    </div>
  )
}

/** A reply he's just sent, in its place in the conversation until Gmail has it. */
function Going({ out }: { out: MailOut }) {
  const stuck = out.state === "failed" || out.state === "unsure"
  return (
    <div className="mx-3 my-1 rounded-[14px] border border-dashed px-4 py-3">
      {out.compose && <p dir="auto" className="line-clamp-4 text-lead tracking-normal whitespace-pre-wrap text-muted-foreground">{out.compose.text}</p>}
      <p role="status" className="mt-1.5 flex flex-wrap items-center gap-x-2 text-small">
        <span className={cn("min-w-0 flex-1 basis-40 truncate", stuck ? "text-coral" : "text-muted-foreground")}>{stuck ? whyStuck(out) : "Sending"}</span>
        {stuck && <StuckActions out={out} />}
      </p>
    </div>
  )
}

const shownAtFirst = (messages: MailMessage[]) => new Set(messages.filter((message, i) => i === messages.length - 1 || message.labels.includes("UNREAD")).map((message) => message.id))

function Conversation({ thread, row, drafting, asks }: { thread: MailThread; row?: MailRow; drafting?: true; asks: Asks }) {
  const desk = useDesk()
  const { offers } = mailInbox(useRemyState())
  const accounts = useMail((state) => state.accounts) ?? []
  const composer = useMail((_, desk) => desk.replyIn(thread))
  const outbox = useMail((state) => state.outbox)
  const inDrafts = useMail((state) => state.list.view.label === "DRAFT")
  const key = mailKey(thread)
  const mine = accounts.flatMap((account) => account.address?.toLowerCase() ?? [])
  const messages = thread.messages.filter((message) => message.draft === undefined)
  const drafts = thread.messages.filter((message) => message.draft !== undefined && message.draft !== composer?.draft && !outbox.some((out) => out.compose?.draft === message.draft))
  const [open, setOpen] = useState(() => shownAtFirst(messages))
  const [all, setAll] = useState(false)
  const newest = messages.at(-1)?.id
  const was = useRef(newest)
  useEffect(() => {
    if (newest === undefined || was.current === newest) return
    was.current = newest
    setOpen((now) => new Set([...now, newest]))
  }, [newest])
  const resume = async (message: MailMessage) => {
    const whole = message.more ? await desk.body(thread.account, message.id).catch(() => undefined) : message
    if (whole) desk.resume(thread, { ...whole, draft: message.draft }, whole.text ?? (whole.html ? mailText(whole.html) : ""))
  }
  const resumed = useRef(false)
  const resumeDraft = useEffectEvent(() => {
    if (resumed.current || composer || !drafts.length || (messages.length && !inDrafts && !drafting)) return
    resumed.current = true
    void resume(drafts.at(-1)!)
  })
  useEffect(() => { resumeDraft() }, [composer, drafts.length, inDrafts, drafting])

  const flip = (id: string) => setOpen((now) => { const next = new Set(now); next.has(id) ? next.delete(id) : next.add(id); return next })
  const closed = messages.filter((message) => !open.has(message.id))
  const tucked = all || closed.length < 4 ? new Set<string>() : new Set(closed.slice(0, -1).map((message) => message.id))
  const firstTucked = messages.find((message) => tucked.has(message.id))?.id
  const account = accounts.find((one) => one.key === thread.account)
  const labels = (row?.labels ?? thread.labels).flatMap((id) => account?.labels.find((label) => label.id === id && label.kind === "user") ?? [])
  const offered = offers.filter((offer) => { const of = conversationOf(desk, offer); return of && mailKey(of) === key })
  const suggestions = messages.length > 0 && offered.length > 0 && (
    <div className={cn("mt-2 flex flex-wrap gap-1.5", composer && "px-6")}>
      {offered.map((offer) => <Button key={offer.id} data-morph={morphId({ kind: "suggestion", id: offer.id })} size="xs" variant="pill" className="rounded-full px-2.5" title={offer.title} onClick={() => openDetail({ kind: "suggestion", id: offer.id })}>{offer.mail_actions?.[0]?.label ?? offer.offer?.label ?? offer.title}</Button>)}
    </div>
  )
  const close = () => {
    if (composer) desk.close(composer.key)
    if (!messages.length) desk.go(undefined)
    document.querySelector<HTMLElement>("[data-mail-scroll]")?.focus({ preventScroll: true })
  }
  return (
    <div className="w-full max-w-[860px] pb-6">
      <div className="px-6 pt-3 pb-2">
        <Subject>{thread.subject}</Subject>
        {(labels.length > 0 || accounts.length > 1) && (
          <p className="mt-0.5 flex flex-wrap items-center text-small text-muted-foreground">
            {accounts.length > 1 && <span>{account?.address}</span>}
            {labels.map((label, i) => (
              <span key={label.id} title={label.name} className="group/label relative flex items-center">{(i > 0 || accounts.length > 1) && <span aria-hidden className="mx-1">·</span>}{leaf(label.name)}
                {row && <button type="button" aria-label={"Remove " + label.name} onClick={() => change(desk, { label: label.id, on: false }, [row])} className="absolute -right-2 grid size-4 place-items-center rounded-full bg-secondary opacity-0 outline-none group-hover/label:opacity-100 hover:text-foreground focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring/60"><X className="size-3" /></button>}
              </span>
            ))}
          </p>
        )}
        {!composer && suggestions}
      </div>
      {messages.length > 0 && <Remy asks={asks} />}
      <div className="mt-1 px-3">
        {thread.older && <button type="button" onClick={() => openInGmail(thread.id, account?.address)} className="mx-3 my-1 flex h-7 items-center gap-1.5 rounded-full bg-foreground/[0.05] px-3 text-small text-muted-foreground outline-none hover:bg-foreground/[0.08] focus-visible:ring-2 focus-visible:ring-ring/60">{thread.older} older in Gmail<ExternalLink className="size-3" /></button>}
        {messages.map((message) => {
          if (tucked.has(message.id)) return message.id === firstTucked && <button key="tucked" type="button" onClick={() => setAll(true)} className="mx-3 my-1 flex h-7 items-center rounded-full bg-foreground/[0.05] px-3 text-small text-muted-foreground outline-none hover:bg-foreground/[0.08] focus-visible:ring-2 focus-visible:ring-ring/60">{tucked.size} earlier</button>
          return <Message key={message.id} thread={thread} message={message} mine={mine} many={messages.length > 1} open={open.has(message.id)} onToggle={() => flip(message.id)} />
        })}
        {outbox.filter((out) => out.thread === thread.id && out.account === thread.account && out.state !== "sent").map((out) => <Going key={out.key} out={out} />)}
        {messages.length > 0 && drafts.map((message) => (
          <button key={message.id} type="button" onClick={() => void resume(message)} className="flex w-full items-center gap-3 rounded-xl px-3 py-2 text-left outline-none hover:bg-foreground/[0.04] focus-visible:ring-2 focus-visible:ring-ring/50">
            <span className="grid size-7 shrink-0 place-items-center text-coral"><PenLine className="size-4" /></span><span className="font-medium text-coral">Draft</span><span className="min-w-0 flex-1 truncate text-muted-foreground">{message.snippet}</span>
          </button>
        ))}
      </div>
      {composer && <div className="mt-3 px-5"><Writer key={composer.key} composer={composer} thread={thread} onClose={close} /></div>}
      {composer && suggestions}
    </div>
  )
}

/** Under the conversation, whatever part of it he is reading: an answer to whoever wrote last, and only to them unless he says everyone. */
function ReplyBar({ thread }: { thread: MailThread }) {
  const desk = useDesk()
  const known = useKnown()
  const accounts = useMail((state) => state.accounts) ?? []
  const composer = useMail((_, desk) => desk.replyIn(thread))
  const last = lastWritten(thread)
  if (composer || !last) return null
  const mine = accounts.flatMap((account) => account.address?.toLowerCase() ?? [])
  const { to } = replyPeople(last, false, mine)
  const person = [last.from, ...last.to, ...last.reply_to ?? []].find((one) => one.email.toLowerCase() === to[0]?.toLowerCase())
  const name = person ? nameOf(known(person)) : to[0]
  const many = last.hidden || replyPeople(last, true, mine).cc.length > 0
  const draft = () => { const reply = desk.answer(thread, "reply"); if (reply) void desk.draftReply(reply) }
  return (
    <div data-clear className="shrink-0 px-5 pt-2 pb-4">
      <div className="flex h-11 w-full max-w-[820px] items-center gap-0.5 rounded-[14px] border border-[var(--border-strong)] pr-1.5 focus-within:border-ring/50">
        <button type="button" aria-label="Reply" className="h-full min-w-0 flex-1 truncate rounded-[14px] pl-4 text-left text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60" onClick={() => desk.answer(thread, "reply")}>Reply to {name}{to.length > 1 && " and " + (to.length - 1) + " more"}</button>
        {many && <Button size="sm" variant="ghost" aria-label="Reply all" title="Reply all" className="rounded-full text-muted-foreground" onClick={() => desk.answer(thread, "all")}><ReplyAll /><span className="@max-[440px]:hidden">Reply all</span></Button>}
        <Button size="sm" variant="ghost" aria-label="Forward" title="Forward" className="rounded-full text-muted-foreground" onClick={() => desk.forward(thread)}><Forward /><span className="@max-[440px]:hidden">Forward</span></Button>
        <Button size="sm" variant="pill" className="ml-1 rounded-full px-3" onClick={draft}><PenLine /> Draft reply</Button>
      </div>
    </div>
  )
}

const Subject = ({ children }: { children?: string }) => <h2 dir="auto" className="text-display font-semibold text-pretty wrap-anywhere select-text">{children || "(No subject)"}</h2>

/** A conversation that was never opened, as far as the list has it. */
function Listed({ row }: { row: MailRow }) {
  return (
    <div className="max-w-[860px] px-6 pt-3">
      <Subject>{row.subject}</Subject>
      <p className="mt-3 text-small text-muted-foreground">{who({ ...row, people: row.people.map(useKnown()) }).text} · {when(row.at, clock())}</p>
      <p dir="auto" className="mt-2 text-lead tracking-normal wrap-anywhere select-text">{row.snippet}</p>
      <p role="status" className="mt-4 text-small text-muted-foreground">Offline. The rest of this conversation needs a connection.</p>
    </div>
  )
}

export default function Reader({ narrow, onLabel, ...handOff }: { narrow: boolean; onLabel: () => void } & MailHandOff) {
  const desk = useDesk()
  const place = useMail((state) => state.open)!
  const key = mailKey(place)
  const held = useMail((_, desk) => desk.threadOf(place))
  const row = useMail((_, desk) => desk.peek(key))
  const { thread } = held
  const scroller = useRef<HTMLDivElement>(null)
  const spot = "read:" + key

  /** Reading it marks it read, a moment after it's on screen, so passing by on the way to another doesn't. */
  const reading = useMail((_, desk) => desk.readyToRead(key))
  const newest = reading && lastWritten(reading)?.id
  const read = useRef<string>(undefined)
  useEffect(() => {
    if (!reading || !newest || read.current === key + newest) return
    let timer: ReturnType<typeof setTimeout> | undefined
    const watch = () => {
      clearTimeout(timer)
      if (document.visibilityState !== "visible" || read.current === key + newest) return
      timer = setTimeout(() => {
        if (document.visibilityState !== "visible") return
        if (desk.markViewed(reading)) read.current = key + newest
      }, 300)
    }
    watch()
    document.addEventListener("visibilitychange", watch)
    return () => {
      clearTimeout(timer)
      document.removeEventListener("visibilitychange", watch)
    }
  }, [desk, key, newest, reading])

  /** A press in a message goes to its own frame, which only shows here as the window losing the keys to it. */
  const section = useRef<HTMLElement>(null)
  useEffect(() => {
    if (!place.auto) return
    const left = () => setTimeout(() => { if (document.activeElement?.tagName === "IFRAME" && section.current?.contains(document.activeElement)) desk.touch() })
    window.addEventListener("blur", left)
    return () => window.removeEventListener("blur", left)
  }, [desk, place.auto])

  const asks = useAsks(thread)
  const messages = row?.messages.join()
  const { connection } = useRemyState()
  const offline = connection !== "online"
  useEffect(() => { void desk.thread(place.account, place.id) }, [desk, place.account, place.id, messages, offline])

  const next = useMail((state) => { const at = state.list.rows.findIndex((one) => mailKey(one) === key); return at < 0 ? undefined : state.list.rows[at + 1] })
  useEffect(() => { if (thread) desk.prefetch(next) }, [desk, thread, next])

  const loaded = thread !== undefined
  useLayoutEffect(() => {
    const el = scroller.current
    if (!el) return
    // One that opens by itself starts at its top: going back to where he was scrolls it, and scrolling is reading.
    if (desk.snapshot().open?.auto) desk.scroll.delete(spot)
    const top = desk.scroll.get(spot) ?? 0
    el.scrollTop = top
    if (!top || !loaded) return
    const again = setTimeout(() => { if (el.scrollTop < top) el.scrollTop = top }, 220)
    return () => clearTimeout(again)
  }, [desk, spot, loaded])

  return (
    <section data-mail-reader aria-label={thread?.subject || row?.subject || "Conversation"} ref={section} onPointerDownCapture={() => desk.touch()} onKeyDownCapture={() => desk.touch()} className="@container flex min-h-0 min-w-0 flex-1 flex-col">
      <Bar row={row} thread={thread} asks={asks} narrow={narrow} onLabel={onLabel} {...handOff} />
      <div ref={scroller} data-mail-scroll tabIndex={-1} onScroll={(e) => { if (!thread) return; const { scrollTop } = e.currentTarget; if (scrollTop !== (desk.scroll.get(spot) ?? 0)) desk.touch(); desk.scroll.set(spot, scrollTop) }} className="min-h-0 flex-1 overflow-y-auto overscroll-contain outline-none">
        {thread ? (
          <>
            <Conversation key={key} thread={thread} row={row} drafting={place.draft} asks={asks} />
            {held.error && <div className="max-w-[860px] px-6"><InlineError message={held.error} onRetry={() => void desk.thread(place.account, place.id, true)} /></div>}
          </>
        ) : held.error && row && offline ? (
          <Listed row={row} />
        ) : held.error ? (
          <div role="status" className="flex flex-col items-center gap-2 pt-[18vh] text-muted-foreground"><p>{held.error}</p><Button size="sm" variant="outline" className="rounded-full" onClick={() => void desk.thread(place.account, place.id, true)}>Retry</Button></div>
        ) : (
          <div role="status" aria-label="Loading conversation" className="max-w-[860px] px-6 pt-3">
            {row ? <Subject>{row.subject}</Subject> : <Skeleton className="h-5 w-3/5" />}
            <div className="mt-8 flex gap-3"><Skeleton className="size-8 rounded-full" /><div className="flex-1 space-y-2.5 pt-1"><Skeleton className="h-3 w-1/3" /><Skeleton className="mt-5 h-3 w-11/12" /><Skeleton className="h-3 w-4/5" /><Skeleton className="h-3 w-2/3" /></div></div>
          </div>
        )}
      </div>
      {thread && <ReplyBar thread={thread} />}
    </section>
  )
}

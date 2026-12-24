import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState } from "react"
import { Archive, CalendarPlus, ChevronDown, ChevronLeft, ChevronUp, CircleDot, CornerUpLeft, ExternalLink, Forward, Inbox, ListPlus, Mail, PenLine, ReplyAll, ShieldAlert, Star, Tag, TextQuote, Trash2, UserRoundPlus, X } from "lucide-react"
import { AddToDo } from "@/components/add-todo"
import { InlineError } from "@/components/inline-error"
import { RemyMark } from "@/components/remy-mark"
import { Button } from "@/components/ui/button"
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
import { labelColor, leaf, mailboxColor, nameOf, when, who } from "@/lib/mail-words"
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

function Bar({ row, narrow, onLabel }: { row?: MailRow; narrow: boolean; onLabel: () => void }) {
  const desk = useDesk()
  const list = useMail((state) => state.list)
  const rows = row ? [row] : []
  const at = row ? list.rows.findIndex((one) => mailKey(one) === mailKey(row)) : -1
  const { label } = list.view
  const back = row && (inLabel(row, "TRASH") || inLabel(row, "SPAM"))
  return (
    <div role="toolbar" aria-label="Conversation" className="flex h-9 shrink-0 items-center gap-0.5 px-2">
      <Act label={narrow ? "Back" : "Close"} hint="Esc" onClick={() => desk.go(undefined)}>{narrow ? <ChevronLeft /> : <X />}</Act>
      {label !== "DRAFT" && <Act label={back ? "Move to Inbox" : row && !inLabel(row, "INBOX") ? "Move to Inbox" : "Archive"} hint="E" disabled={!row} onClick={() => putAway(desk, rows)}>{row && inLabel(row, "INBOX") && !back ? <Archive /> : <Inbox />}</Act>}
      {label !== "TRASH" && <Act label="Trash" hint="#" disabled={!row} onClick={() => change(desk, "trash", rows)}><Trash2 /></Act>}
      {label !== "SPAM" && label !== "DRAFT" && <Act label="Spam" hint="!" disabled={!row} onClick={() => change(desk, "spam", rows)}><ShieldAlert /></Act>}
      <Act label="Mark unread" hint="⇧U" disabled={!row} onClick={() => unread(desk, rows)}><Mail /></Act>
      <Act label={row?.starred ? "Remove star" : "Star"} hint="S" pressed={row?.starred} disabled={!row} onClick={() => star(desk, rows)}><Star className={row?.starred ? "fill-[#F4B242] text-[#F4B242]" : undefined} /></Act>
      <Act label="Label" hint="L" disabled={!row} onClick={onLabel}><Tag /></Act>
      <span className="flex-1" />
      {at >= 0 && (
        <>
          <Act label="Previous" hint="K" disabled={at === 0} onClick={() => step(desk, -1)}><ChevronUp /></Act>
          <Act label="Next" hint="J" disabled={at === list.rows.length - 1} onClick={() => step(desk, 1)}><ChevronDown /></Act>
        </>
      )}
    </div>
  )
}

type Asked = "summary" | "event" | "task"

/** What Remy can do with the conversation on screen, a press each. */
function Remy({ thread, onIssue, onGive }: { thread: MailThread } & MailHandOff) {
  const desk = useDesk()
  const key = mailKey(thread)
  const last = lastWritten(thread)
  const kept = desk.summaries.get(key)
  const summary = kept && kept.at === (last?.at ?? 0) ? kept.help : undefined
  const [busy, setBusy] = useState<Asked>()
  const [trouble, setTrouble] = useState<{ kind: Asked; text: string }>()
  const [event, setEvent] = useState<MailEventDraft>()
  const [task, setTask] = useState<MailTaskDraft>()
  const live = useRef(true)
  useEffect(() => { live.current = true; return () => { live.current = false } }, [])
  const ask = async (kind: Asked) => {
    setBusy(kind)
    setTrouble(undefined)
    try {
      const help: MailHelp = await desk.help(thread.account, thread.id, kind)
      if (help.kind === "summary") desk.summaries.set(key, { at: last?.at ?? 0, help })
      if (!live.current) return
      if (help.kind === "event") help.event ? setEvent(help.event) : setTrouble({ kind, text: "No event in this one" })
      else if (help.kind === "task") setTask(help.task)
    } catch (error) {
      if (live.current) setTrouble({ kind, text: (error as Error).message })
    } finally {
      if (live.current) setBusy(undefined)
    }
  }
  const home = useRemyState()
  const offers = mailInbox(home).offers.filter((offer) => { const row = conversationOf(desk, offer); return row && mailKey(row) === key })
  const work = { account: thread.account, thread: thread.id, title: thread.subject }
  const draft = () => { const reply = desk.replyIn(thread)?.key ?? desk.answer(thread, "reply"); if (reply) void desk.draftReply(reply) }
  const Press = ({ kind, icon, children }: { kind: Asked; icon: React.ReactNode; children: string }) => <Button size="xs" variant="ghost" className="rounded-full text-muted-foreground" disabled={busy !== undefined} aria-busy={busy === kind} onClick={() => void ask(kind)}>{busy === kind ? <Spinner /> : icon}{children}</Button>
  return (
    <div className="px-3">
      <div className="flex flex-wrap items-center gap-0.5">
        <RemyMark size={18} blink={busy !== undefined} className="mr-1 shrink-0" />
        {!summary && <Press kind="summary" icon={<TextQuote />}>Summarize</Press>}
        {last && <Button size="xs" variant="ghost" className="rounded-full text-muted-foreground" onClick={draft}><PenLine />Draft reply</Button>}
        <Press kind="event" icon={<CalendarPlus />}>Event</Press>
        <Press kind="task" icon={<ListPlus />}>To-do</Press>
        {offers.map((offer) => <Button key={offer.id} data-morph={morphId({ kind: "suggestion", id: offer.id })} size="xs" variant="pill" className="ml-1 rounded-full" title={offer.title} onClick={() => openDetail({ kind: "suggestion", id: offer.id })}>{offer.mail_actions?.[0]?.label ?? offer.offer?.label ?? offer.title}</Button>)}
        {onIssue && <Button size="xs" variant="ghost" className="rounded-full text-muted-foreground" onClick={() => onIssue(work)}><CircleDot />Make issue</Button>}
        {onGive && <Button size="xs" variant="ghost" className="rounded-full text-muted-foreground" onClick={() => onGive(work)}><UserRoundPlus />Give to…</Button>}
      </div>
      <InlineError message={trouble?.text} onRetry={trouble && trouble.text !== "No event in this one" ? () => void ask(trouble.kind) : undefined} onDismiss={() => setTrouble(undefined)} />
      {task && (
        <div className="mt-2 flex items-center gap-2 rounded-xl bg-foreground/[0.045] py-1.5 pr-1.5 pl-3">
          <span className="min-w-0 flex-1 truncate">{task.title}</span>
          <AddToDo key={task.title} item={{ id: "mail:" + key, app: "gmail", kind: "due", title: task.title, at: last?.at ?? clock(), due_at: task.due, ...(last && !last.from.you && { from: { name: nameOf(last.from) } }) }} />
          <Button size="icon-xs" variant="ghost" aria-label="Close" className="rounded-full text-muted-foreground" onClick={() => setTask(undefined)}><X /></Button>
        </div>
      )}
      {summary && (
        <section aria-label="Summary" className="mt-2 rounded-2xl bg-foreground/[0.045] px-4 py-3 select-text">
          <p className="text-[14px] leading-[1.5] text-pretty">{summary.summary}</p>
          {summary.points.length > 0 && <ul className="mt-2 space-y-1">{summary.points.map((point) => <li key={point} className="flex gap-2"><span aria-hidden className="mt-[7px] size-1 shrink-0 rounded-full bg-muted-foreground" />{point}</li>)}</ul>}
          {summary.asks.length > 0 && <ul aria-label="Asked of you" className="mt-2 space-y-1 font-medium">{summary.asks.map((one) => <li key={one} className="flex gap-1.5"><CornerUpLeft aria-hidden className="mt-0.5 size-3.5 shrink-0 text-[#2F5BD3] dark:text-[#9DB8FF]" />{one}</li>)}</ul>}
        </section>
      )}
      {event && <Suspense><EventCard place={"event:mail:" + key} event={event} onClose={() => setEvent(undefined)} /></Suspense>}
    </div>
  )
}

/** A reply he's just sent, in its place in the conversation until Gmail has it. */
function Going({ out }: { out: MailOut }) {
  const stuck = out.state === "failed" || out.state === "unsure"
  return (
    <div className="mx-3 my-1 rounded-2xl border border-dashed px-4 py-3">
      {out.compose && <p dir="auto" className="line-clamp-4 text-[14px] leading-[1.55] whitespace-pre-wrap text-muted-foreground">{out.compose.text}</p>}
      <p role="status" className="mt-1.5 flex flex-wrap items-center gap-x-2 text-small">
        <span className={cn("min-w-0 flex-1 basis-40 truncate", stuck ? "text-coral" : "text-muted-foreground")}>{stuck ? whyStuck(out) : "Sending"}</span>
        {stuck && <StuckActions out={out} />}
      </p>
    </div>
  )
}

const shownAtFirst = (messages: MailMessage[]) => new Set(messages.filter((message, i) => i === messages.length - 1 || message.labels.includes("UNREAD")).map((message) => message.id))

function Conversation({ thread, row, drafting, ...handOff }: { thread: MailThread; row?: MailRow; drafting?: true } & MailHandOff) {
  const desk = useDesk()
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
  useEffect(() => {
    if (resumed.current || composer || !drafts.length || (messages.length && !inDrafts && !drafting)) return
    resumed.current = true
    void resume(drafts.at(-1)!)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [composer, drafts.length, inDrafts, drafting])

  const flip = (id: string) => setOpen((now) => { const next = new Set(now); next.has(id) ? next.delete(id) : next.add(id); return next })
  const closed = messages.filter((message) => !open.has(message.id))
  const tucked = all || closed.length < 4 ? new Set<string>() : new Set(closed.slice(0, -1).map((message) => message.id))
  const firstTucked = messages.find((message) => tucked.has(message.id))?.id
  const account = accounts.find((one) => one.key === thread.account)
  const labels = (row?.labels ?? thread.labels).flatMap((id) => account?.labels.find((label) => label.id === id && label.kind === "user") ?? [])
  const last = lastWritten(thread)
  const many = last && (last.hidden || replyPeople(last, true, mine).cc.length > 0)
  const close = () => {
    if (composer) desk.close(composer.key)
    if (!messages.length) desk.go(undefined)
    document.querySelector<HTMLElement>("[data-mail-reader]")?.focus({ preventScroll: true })
  }
  return (
    <div className="mx-auto w-full max-w-[760px] pb-10">
      <div className="px-3 pt-1 pb-2">
        <h2 dir="auto" className="text-[19px] leading-[25px] font-semibold tracking-[-0.01em] text-pretty wrap-anywhere select-text">{thread.subject || "(No subject)"}</h2>
        {(labels.length > 0 || accounts.length > 1) && (
          <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-small text-muted-foreground">
            {accounts.length > 1 && <span className="flex items-center gap-1.5"><span aria-hidden className="size-1.5 rounded-full" style={{ background: mailboxColor(accounts, thread.account) }} />{account?.address}</span>}
            {labels.map((label) => (
              <span key={label.id} title={label.name} className="group/label flex items-center gap-1.5"><span aria-hidden className="size-1.5 rounded-[2px]" style={{ background: labelColor(label.name) }} />{leaf(label.name)}
                {row && <button type="button" aria-label={"Remove " + label.name} onClick={() => change(desk, { label: label.id, on: false }, [row])} className="-ml-0.5 grid size-3.5 place-items-center rounded-full opacity-0 outline-none group-hover/label:opacity-100 hover:bg-foreground/10 focus-visible:opacity-100"><X className="size-2.5" /></button>}
              </span>
            ))}
          </div>
        )}
      </div>
      {messages.length > 0 && <Remy key={key} thread={thread} {...handOff} />}
      <div className="mt-2">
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
      {composer ? <div className="mt-3 px-3"><Writer key={composer.key} composer={composer} onClose={close} /></div> : last && (
        <div className="mt-3 flex flex-wrap gap-2 px-3">
          <Button size="sm" variant="pill" className="rounded-full px-3.5" onClick={() => desk.answer(thread, "reply")}><CornerUpLeft /> Reply</Button>
          {many && <Button size="sm" variant="pill" className="rounded-full px-3.5" onClick={() => desk.answer(thread, "all")}><ReplyAll /> Reply all</Button>}
          <Button size="sm" variant="pill" className="rounded-full px-3.5" onClick={() => desk.forward(thread)}><Forward /> Forward</Button>
        </div>
      )}
    </div>
  )
}

/** A conversation that was never opened, as far as the list has it. */
function Listed({ row }: { row: MailRow }) {
  return (
    <div className="mx-auto max-w-[760px] px-3 pt-1">
      <h2 dir="auto" className="text-[19px] leading-[25px] font-semibold tracking-[-0.01em] text-pretty wrap-anywhere select-text">{row.subject || "(No subject)"}</h2>
      <p className="mt-3 text-small text-muted-foreground">{who({ ...row, people: row.people.map(useKnown()) }).text} · {when(row.at, clock())}</p>
      <p dir="auto" className="mt-2 text-body wrap-anywhere select-text">{row.snippet}</p>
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
  const newest = thread?.messages.at(-1)?.id
  const read = useRef<string>(undefined)
  useEffect(() => {
    if (!newest || read.current === key + newest) return
    const timer = setTimeout(() => {
      read.current = key + newest
      const now = desk.row(key)
      if (now?.unread) void desk.change([now], "read", { undo: false, quiet: true })
    }, 300)
    return () => clearTimeout(timer)
  }, [desk, key, newest])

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
    const top = desk.scroll.get(spot) ?? 0
    el.scrollTop = top
    if (!top || !loaded) return
    const again = setTimeout(() => { if (el.scrollTop < top) el.scrollTop = top }, 220)
    return () => clearTimeout(again)
  }, [desk, spot, loaded])

  return (
    <section aria-label={thread?.subject || row?.subject || "Conversation"} className="flex min-h-0 min-w-0 flex-1 flex-col gap-1.5">
      <Bar row={row} narrow={narrow} onLabel={onLabel} />
      <div ref={scroller} data-mail-reader tabIndex={-1} onScroll={(e) => { if (thread) desk.scroll.set(spot, e.currentTarget.scrollTop) }} className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-2 outline-none">
        {thread ? (
          <>
            <Conversation key={key} thread={thread} row={row} drafting={place.draft} {...handOff} />
            {held.error && <div className="mx-auto max-w-[760px] px-3"><InlineError message={held.error} onRetry={() => void desk.thread(place.account, place.id, true)} /></div>}
          </>
        ) : held.error && row && offline ? (
          <Listed row={row} />
        ) : held.error ? (
          <div role="status" className="flex flex-col items-center gap-2 pt-[18vh] text-muted-foreground"><p>{held.error}</p><Button size="sm" variant="outline" className="rounded-full" onClick={() => void desk.thread(place.account, place.id, true)}>Retry</Button></div>
        ) : (
          <div role="status" aria-label="Loading conversation" className="mx-auto max-w-[760px] px-3 pt-1">
            {row ? <h2 dir="auto" className="text-[19px] leading-[25px] font-semibold tracking-[-0.01em] wrap-anywhere">{row.subject || "(No subject)"}</h2> : <Skeleton className="h-5 w-3/5" />}
            <div className="mt-14 flex gap-3"><Skeleton className="size-9 rounded-full" /><div className="flex-1 space-y-2.5 pt-1"><Skeleton className="h-3 w-1/3" /><Skeleton className="mt-5 h-3 w-11/12" /><Skeleton className="h-3 w-4/5" /><Skeleton className="h-3 w-2/3" /></div></div>
          </div>
        )}
      </div>
    </section>
  )
}

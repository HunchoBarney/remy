import { useEffect, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode } from "react"
import { motion, useIsPresent } from "motion/react"
import { AnimatePresence } from "@/components/in-place"
import { MovingRow } from "@/components/moving-row"
import { ArrowUpRight, Check, ListPlus, Phone, TriangleAlert } from "lucide-react"
import type { PhoneCall, PhoneQuestion, PhoneRequest } from "@/bridge/types"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Input } from "@/components/ui/input"
import { useShown } from "@/hooks/use-awake"
import { usePhone, useSecond } from "@/hooks/use-phone"
import { cardRef } from "@/lib/card-apply"
import { morphId, openDetail } from "@/lib/detail"
import { countdown } from "@/lib/format"
import { duration, onLine, openCalls, outcomeText, over, phoneNeeds, says, showNumber, sourceSite, talked } from "@/lib/phone"
import { cn } from "@/lib/utils"
import { useClient, useRemyState } from "@/state"
import { toDoList } from "./add-todo"
import { reveal } from "./connection-notice"
import { InlineError } from "./inline-error"
import { useNewRows } from "./row"
import { useWords } from "@/hooks/use-words"

const pill = "rounded-full px-3.5 active:scale-[0.97]"

/** One card's frame. When a press replaces the button it was on, focus stays on the card instead of falling to the page. */
function Frame({ label, step, status, children }: { label: string; step: string; status: string; children: ReactNode }) {
  const present = useIsPresent()
  const card = useRef<HTMLDivElement>(null)
  const held = useRef(false)
  useLayoutEffect(() => {
    if (held.current && document.activeElement === document.body) card.current?.focus({ preventScroll: true })
  }, [step])
  return (
    <div
      ref={card}
      data-live
      data-clear
      role="group"
      aria-label={label}
      tabIndex={-1}
      inert={!present}
      onFocus={() => { held.current = true }}
      onBlur={(event) => { if (event.relatedTarget ? !event.currentTarget.contains(event.relatedTarget) : event.target.isConnected && !event.target.matches(":disabled")) held.current = false }}
      className="rounded-[14px] border bg-card p-3 outline-none"
    >
      <span role="status" className="sr-only">{status}</span>
      {children}
    </div>
  )
}

function Eyebrow({ dot, children, end, late }: { dot: string; children: ReactNode; end?: ReactNode; late?: boolean }) {
  return (
    <div className="flex items-center gap-2 text-[11.5px] text-muted-foreground">
      <span className={cn("size-1.5 shrink-0 rounded-full", dot)} />
      <span className="min-w-0 truncate">{children}</span>
      {end && <span role="timer" className={cn("ml-auto shrink-0 tabular", late && "text-coral")}>{end}</span>}
    </div>
  )
}

/** Who a call is with, the number, and where the number was found. */
export function CallParty({ call }: { call: PhoneCall }) {
  const client = useClient()
  const site = sourceSite(call.source_url)
  return (
    <p className="mt-0.5 flex min-w-0 flex-wrap items-center gap-x-1.5 text-small text-muted-foreground">
      <span className="tabular select-text wrap-anywhere">{showNumber(call.number)}</span>
      {site && (
        <>
          <span className="text-faint">·</span>
          <button type="button" onClick={() => client.send({ type: "open", target: call.source_url! })} aria-label={`Open ${site}, where the number is from`} className="inline-flex min-w-0 items-center gap-0.5 rounded outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50">
            <span className="truncate">from {site}</span><ArrowUpRight className="size-3 shrink-0" />
          </button>
        </>
      )}
    </p>
  )
}

/** One thing left to do after a call, added to his to-dos with one press. */
function FollowUp({ call, text }: { call: PhoneCall; text: string }) {
  const client = useClient()
  const { tasks, settings, stale } = useRemyState()
  const [state, setState] = useState<{ busy?: boolean; added?: boolean; error?: string }>({})
  const adding = useRef(false)
  const title = text.trim().slice(0, 300)
  const list = toDoList(tasks?.lists)
  const added = state.added || tasks?.tasks.some((t) => !t.done && t.title === title)
  const add = async () => {
    if (adding.current || added || !list) return
    adding.current = true
    setState({ busy: true })
    const answer = await client.cardWrite({ type: "tasks.create", dedupe: true, key: `phone:${call.id}:${cardRef(title)}`, ...(settings?.epoch ? { epoch: settings.epoch } : {}), task: { list: list.id, title, notes: `From Remy's call with ${call.who}` } })
    adding.current = false
    setState(!answer ? { error: "Not confirmed. Check your to-dos before adding it again." } : answer.type === "error" ? { error: answer.error } : { added: true })
  }
  return (
    <li className="py-1.5">
      <div className="flex items-start gap-3">
        <span className="min-w-0 flex-1 pt-[3px] text-body wrap-anywhere">{text}</span>
        <Button size="xs" variant="pill" className="rounded-full px-2.5 disabled:opacity-100" aria-label={added ? `In your to-dos: ${title}` : `Add to to-dos: ${title}`} disabled={added || state.busy || !list || stale.tasks !== undefined} onClick={add}>
          {added ? <><Check /> Added</> : state.busy ? "Adding…" : <><ListPlus /> To-do</>}
        </Button>
      </div>
      <InlineError message={state.error} onDismiss={() => setState({})} />
    </li>
  )
}

export function FollowUps({ call }: { call: PhoneCall }) {
  if (!call.follow_ups?.length) return null
  return <ul aria-label="Follow-ups" className="divide-y">{call.follow_ups.map((text, i) => <FollowUp key={i + text} call={call} text={text} />)}</ul>
}

/** What the other side asked, with a box to answer it before the time runs out. */
function Question({ call, question, now }: { call: PhoneCall; question: PhoneQuestion; now: number }) {
  const { line, busy, errors, ready } = usePhone()
  const [text = "", setText] = useWords<string>("answer:" + question.id)
  const [sent, setSent] = useState("")
  const target = `reply-${question.id}`
  const answer = question.answer ?? sent
  const open = !answer && question.expires_at > now
  const send = async (event: FormEvent) => {
    event.preventDefault()
    const reply = text.trim()
    if (reply && open && ready && await line.reply(call.id, question.id, reply)) (setSent(reply), setText(undefined))
  }
  return (
    <div className="mt-2.5 rounded-[10px] bg-muted/60 px-3 py-2.5">
      <div className="flex items-start gap-3">
        <p className={cn("min-w-0 flex-1 text-body wrap-anywhere", open && "font-medium")}><bdi>{question.text}</bdi></p>
        {open && <span role="timer" className={cn("shrink-0 text-small text-muted-foreground tabular", question.expires_at - now < 15_000 && "text-coral")}>{countdown(question.expires_at, now)} left</span>}
      </div>
      {answer ? <p className="mt-1 text-small text-muted-foreground wrap-anywhere">You said: {answer}</p>
        : !open ? <p className="mt-1 text-small text-muted-foreground">Not answered in time</p>
        : (
          <form onSubmit={send} className="mt-2 flex gap-2">
            <Input value={text} onChange={(event) => setText(event.target.value || undefined)} maxLength={300} aria-label={`Answer: ${question.text}`} placeholder="Answer" autoComplete="off" className="h-[26px] bg-background text-[13px]" />
            <Button variant="primary" type="submit" size="sm" className={pill} disabled={!text.trim() || !ready || busy[target]}>{busy[target] ? "Sending…" : "Send"}</Button>
          </form>
        )}
      <InlineError message={answer ? undefined : errors[target]} onDismiss={() => line.clearError(target)} />
    </div>
  )
}

const dots = { asking: "bg-coral", starting: "bg-coral", dialing: "bg-amber-500", live: "bg-lime-600 dark:bg-lime-400", done: "bg-lime-600 dark:bg-lime-400", failed: "bg-faint", cancelled: "bg-faint" }

export const callWho = (call: PhoneCall) => (call.kind === "you" ? "You" : call.who)

/** What Remy may ask and tell them, so his yes covers the whole call. */
export function CallPlan({ call }: { call: PhoneCall }) {
  const plan = [["To find out", call.find_out], ["May tell them", call.may_share]].filter(([, text]) => text)
  if (!plan.length) return null
  return (
    <dl className="mt-1.5 space-y-1 text-small text-muted-foreground">
      {plan.map(([label, text]) => <div key={label}><dt className="inline font-medium">{label}: </dt><dd className="inline whitespace-pre-line wrap-anywhere"><bdi>{text}</bdi></dd></div>)}
    </dl>
  )
}

/** What he can do about a call that isn't over: answer its question, say yes, cancel or hang up. It sits under the call's own details, so it also tells Remy when he can see them. */
export function CallActions({ call, now }: { call: PhoneCall; now: number }) {
  const { line, busy, errors, ready, paused } = usePhone()
  const [pressed, setPressed] = useState<"yes" | "no" | "stop">()
  const shown = `${call.id}:${call.action ?? ""}`
  const [ticked, setTicked] = useState<string>()
  const target = `call-${call.id}`
  const working = busy[target]
  const waiting = call.state === "asking" || call.state === "starting"
  const consent = waiting && call.consent === "needed"
  const visible = useShown()
  const unseen = visible && ready && !paused && call.state === "starting" && !call.starts_at
  const buttons = useRef<HTMLDivElement>(null)
  // Something else on the page may hide the card, and then he hasn't seen it.
  useEffect(() => { if (unseen && buttons.current?.checkVisibility?.() !== false) void line.shown(call.id) }, [unseen, line, call.id])
  const answer = (yes: boolean) => {
    setPressed(yes ? "yes" : "no")
    void line.answer(call, yes, consent && ticked === shown)
  }
  const stop = () => {
    setPressed("stop")
    void line.stop(call.id)
  }
  return (
    <>
      {call.state === "live" && call.questions?.slice(-3).map((q) => <Question key={q.id} call={call} question={q} now={now} />)}
      {waiting && call.warning && (
        <p role="note" className="mt-2.5 flex items-start gap-2 rounded-[10px] bg-coral/10 px-3 py-2 text-body text-coral"><TriangleAlert className="mt-px size-4 shrink-0" /><span className="min-w-0 wrap-anywhere">{call.warning}</span></p>
      )}
      {consent && (
        <label className="mt-2.5 flex cursor-pointer items-start gap-2 text-body">
          <Checkbox className="mt-px" checked={ticked === shown} disabled={working} onCheckedChange={(on) => setTicked(on === true ? shown : undefined)} />
          <span className="min-w-0 wrap-anywhere"><bdi>{call.who}</bdi> said yes to a call from my AI assistant</span>
        </label>
      )}
      <div ref={buttons} className="mt-2.5 flex flex-wrap gap-2">
        {waiting ? (
          <>
            <Button key={`yes-${shown}`} size="sm" className={pill} disabled={!ready || paused || working || (consent && ticked !== shown)} onClick={() => answer(true)}>{working && pressed === "yes" ? "Calling…" : call.state === "starting" ? "Call now" : "Call"}</Button>
            <Button key={`no-${shown}`} size="sm" variant={call.state === "starting" ? "pill" : "ghost"} className={pill} disabled={!ready || working} onClick={() => answer(false)}>{working && pressed === "no" ? "Cancelling…" : "Cancel"}</Button>
          </>
        ) : (
          <Button key="stop" size="sm" variant="destructive" className={pill} disabled={!ready || working} onClick={stop}>{working ? "Hanging up…" : "Hang up"}</Button>
        )}
      </div>
      <InlineError message={errors[target]} onDismiss={() => line.clearError(target)} />
    </>
  )
}

/** One call, from the yes it waits for to its result. The same card stays in place as the call moves on. */
export function CallCard({ call, now }: { call: PhoneCall; now: number }) {
  const { line } = usePhone()
  const left = call.state === "starting" && call.starts_at ? call.starts_at - now : undefined
  const who = callWho(call)
  const status = call.state === "live" ? "On the phone" : call.state === "dialing" ? "Calling" : call.state === "starting" ? (left !== undefined && left <= 0 ? "Calling now" : "Calling soon") : call.state === "asking" ? "Call? Needs your yes" : outcomeText(call)
  const elapsed = talked(call)
  return (
    <Frame label={`Phone call: ${who}`} step={`${call.state}:${call.questions?.filter((q) => q.answer).length ?? 0}`} status={`${status}: ${who}`}>
      <Eyebrow
        dot={dots[call.state]}
        late={left !== undefined}
        end={left !== undefined && left > 0 ? `Calling in ${countdown(call.starts_at!, now)}` : call.state === "live" && call.answered_at ? countdown(now, call.answered_at) : over(call) && elapsed ? duration(elapsed) : undefined}
      >
        <span className="font-medium text-foreground/90">{call.state === "cancelled" ? "Call not made" : over(call) ? "Call finished" : call.state === "starting" && !(left !== undefined && left <= 0) ? "Phone call" : call.state === "asking" ? "Needs your yes" : status}</span>{call.state === "asking" && " · Phone call"}
      </Eyebrow>
      <p className="mt-2 text-[14px] leading-[19px] font-semibold wrap-anywhere"><bdi>{who}</bdi></p>
      {!over(call) && <CallParty call={call} />}
      {over(call) ? (
        <p className="mt-0.5 text-[13.5px] leading-[19px] whitespace-pre-line text-pretty wrap-anywhere">{call.outcome === "declined" ? outcomeText(call) : call.summary || outcomeText(call)}</p>
      ) : call.purpose && <p className="mt-1.5 text-[13.5px] leading-[19px] whitespace-pre-line text-pretty wrap-anywhere"><bdi>{says(call)}</bdi></p>}
      {!over(call) && <CallPlan call={call} />}
      {over(call) && call.follow_ups?.length ? <div className="mt-1.5 border-t"><FollowUps call={call} /></div> : null}
      {over(call) ? (
        <div className="mt-2.5 flex flex-wrap gap-2">
          <Button size="sm" variant="pill" className={pill} onClick={() => openDetail({ kind: "call", id: call.id })}>Details</Button>
          <Button size="sm" variant="ghost" className={pill} onClick={() => line.dismiss(call.id)}>Done</Button>
        </div>
      ) : <CallActions call={call} now={now} />}
    </Frame>
  )
}

/** Something Remy asked for during a phone call: exactly what it would do, and how long it waits. */
export function RequestCard({ request, now }: { request: PhoneRequest; now: number }) {
  const { line, busy, errors, ready, paused } = usePhone()
  const [yes, setYes] = useState(false)
  const target = `request-${request.id}`
  const working = busy[target]
  const decide = (approve: boolean) => {
    setYes(approve)
    void line.decide(request, approve)
  }
  return (
    <Frame label="Remy asks from a phone call" step={request.id} status={`Needs your yes: ${request.prompt}`}>
      <Eyebrow dot="bg-coral" late={request.expires_at - now < 60_000} end={`Expires in ${countdown(request.expires_at, now)}`}>
        <span className="font-medium text-foreground/90">Needs your yes</span> · From a phone call{request.app && ` · ${request.app}`}
      </Eyebrow>
      <p className="mt-2 text-[13.5px] leading-[19px] whitespace-pre-line wrap-anywhere"><bdi>{request.prompt}</bdi></p>
      <div className="mt-2.5 flex gap-2">
        <Button size="sm" variant={request.kind === "delete" ? "destructive" : "default"} className={pill} disabled={!ready || paused || working} onClick={() => decide(true)}>{working && yes ? "Approving…" : "Approve"}</Button>
        <Button size="sm" variant="ghost" className={pill} disabled={!ready || working} onClick={() => decide(false)}>{working && !yes ? "Declining…" : "Decline"}</Button>
      </div>
      <InlineError message={errors[target]} onDismiss={() => line.clearError(target)} />
    </Frame>
  )
}

/** Home's phone cards, in Needs you: requests first since they expire, then calls. `onGone` once the last one has left. */
export function PhoneCards({ onGone }: { onGone?: () => void }) {
  const { phone, dismissed } = usePhone()
  const ticking = Boolean(phone?.requests.length || phone?.calls.some((c) => c.state === "starting" || c.state === "live"))
  const now = useSecond(ticking)
  const { requests, calls } = phoneNeeds(phone, dismissed, now)
  const place = useNewRows() ? "shared-row [&>*]:rounded-none [&>*]:border-0 [&>*]:bg-transparent [&>*]:px-3.5 [&>*]:shadow-none" : "px-3 pb-2"
  return (
    <AnimatePresence initial={false} onExitComplete={onGone}>
      {requests.map((r) => <MovingRow key={r.id}><div className={place}><RequestCard request={r} now={now} /></div></MovingRow>)}
      {calls.map((c) => <MovingRow key={c.id}><div className={place}><CallCard call={c} now={now} /></div></MovingRow>)}
    </AnimatePresence>
  )
}

/** The calls in a conversation: any not over yet, and in Chat the result of one that ended while he watched. In a thread Remy says it. */
export function ChatCalls({ results = true }: { results?: boolean }) {
  const { phone, dismissed } = usePhone()
  const now = useSecond(Boolean(phone?.calls.some((c) => c.state === "starting" || c.state === "live")))
  const watched = useRef(new Set<string>())
  const { calls } = phoneNeeds(phone, dismissed, now)
  for (const c of calls) if (!over(c)) watched.current.add(c.id)
  return (
    <AnimatePresence initial={false}>
      {calls.filter((c) => watched.current.has(c.id) && (results || !over(c))).map((c) => <MovingRow key={c.id}><div className="pb-2"><CallCard call={c} now={now} /></div></MovingRow>)}
    </AnimatePresence>
  )
}

/** A call on the pages without its card: who, the number, where it's up to and the way to stop it. Pressing the line opens the call. */
function CallLine({ call, now }: { call: PhoneCall; now: number }) {
  const { line, busy, errors, ready } = usePhone()
  const target = `call-${call.id}`
  const waiting = !onLine(call)
  const asked = call.state === "live" ? call.questions?.find((q) => !q.answer && q.expires_at > now) : undefined
  const left = call.state === "starting" && call.starts_at && call.starts_at > now ? countdown(call.starts_at, now) : undefined
  const status = asked ? "Needs your answer" : call.state === "asking" ? "Needs your yes" : call.state === "live" ? "On the call" : left || (waiting && !call.starts_at) ? "Calling soon" : "Calling"
  const time = asked ? countdown(asked.expires_at, now) : call.state === "live" && call.answered_at ? countdown(now, call.answered_at) : undefined
  const who = callWho(call)
  return (
    <div className="px-3.5 py-2">
      <span role="status" className="sr-only">{`${status}: ${who}`}</span>
      <div className="flex items-center gap-3">
        <button type="button" data-morph={morphId({ kind: "call", id: call.id })} aria-label={`Phone call: ${who}. ${status}`} onClick={() => openDetail({ kind: "call", id: call.id })} className="flex min-w-0 flex-1 items-center gap-1.5 rounded-md text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/50">
          <Phone className="mr-1 size-4 shrink-0 text-muted-foreground" />
          <span className="min-w-0 truncate font-medium"><bdi>{who}</bdi></span>
          <span className="shrink-0 text-muted-foreground tabular">{showNumber(call.number)}</span>
          <span className={cn("shrink-0 tabular", asked || waiting ? "text-coral" : "text-muted-foreground")}>· {left ? `Calling in ${left}` : status}{time && ` · ${time}`}</span>
        </button>
        <Button key={waiting ? "cancel" : "stop"} size="xs" variant={waiting ? "outline" : "destructive"} className="shrink-0 rounded-full px-2.5" disabled={!ready || busy[target]} aria-label={`${waiting ? "Cancel the call to" : "Hang up on"} ${who}`} onClick={() => void (waiting ? line.answer(call, false) : line.stop(call.id))}>
          {busy[target] ? (waiting ? "Cancelling…" : "Hanging up…") : waiting ? "Cancel" : "Hang up"}
        </Button>
      </div>
      <InlineError message={errors[target]} onDismiss={() => line.clearError(target)} />
    </div>
  )
}

export function CallNotice() {
  const { phone } = usePhone()
  const calls = openCalls(phone)
  const now = useSecond(calls.some((c) => c.state === "starting" || c.state === "live"))
  return (
    <AnimatePresence initial={false}>
      {calls.length > 0 && (
        <motion.div key="calls" {...reveal}>
          <section aria-label="Phone calls" className="mx-5 mb-2 max-h-32 divide-y overflow-y-auto rounded-xl bg-muted text-[12.5px]">
            {calls.map((c) => <CallLine key={c.id} call={c} now={now} />)}
          </section>
        </motion.div>
      )}
    </AnimatePresence>
  )
}

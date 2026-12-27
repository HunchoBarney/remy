import { useState, type ReactNode } from "react"
import { toast } from "sonner"
import { BadgeCheck, BedDouble, CalendarCheck, CalendarClock, Car, CircleAlert, Mail, Plane, Receipt, RefreshCw, Ticket, Undo2 } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Input } from "@/components/ui/input"
import { Spinner } from "@/components/ui/spinner"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import type { CardType, Suggestion, TypedCard } from "@/bridge/types"
import { afterUndo, applyCard, cardRef, cardTargets, destinations, hasExact, loadApplied, loadExact, pickCalendar, pickList, saveApplied, saveExact, stepWrites, undoCard, UNDO_MS, type Applied } from "@/lib/card-apply"
import { openDetail } from "@/lib/detail"
import { isoDay } from "@/lib/format"
import { cn } from "@/lib/utils"
import { useClient, useRemyState } from "@/state"
import { appName } from "./evidence"
import { PressRow, RowActions } from "./press-row"

export const TYPES: Record<CardType, { label: string; Icon: typeof Plane }> = {
  trip: { label: "Trip", Icon: Plane }, flight: { label: "Flight", Icon: Plane }, car: { label: "Rental car", Icon: Car },
  hotel: { label: "Hotel", Icon: BedDouble }, event: { label: "Tickets", Icon: Ticket }, appointment: { label: "Appointment", Icon: CalendarClock },
  bill: { label: "Bill", Icon: Receipt }, renewal: { label: "Renewal", Icon: RefreshCw },
}

const plural = (n: number, one: string) => n + " " + one + (n === 1 ? "" : "s")

/** What the yes did, in one line: how many were added and checked, and anything that was already there or didn't go through. */
export function appliedLine(applied: Applied): string {
  const made = applied.steps.flatMap((s) => s.made)
  const added = made.filter((m) => !m.existing && !m.removed).length
  const removed = made.filter((m) => m.removed).length
  const there = made.filter((m) => m.existing).length
  const failed = applied.steps.filter((s) => s.error && !s.unconfirmed).length
  const unsure = made.filter((m) => !m.existing && m.verified === false).length + applied.steps.filter((step) => step.unconfirmed || (!step.error && !step.made.length)).length
  return [added ? "Added " + plural(added, "item") : "", removed ? removed + " removed" : "", there ? there + " already there" : "", unsure ? unsure + " not confirmed" : "", failed ? plural(failed, "step") + " didn't go through" : ""]
    .filter(Boolean).join(" · ") || "Nothing was added"
}

function Facts({ card, suggestion }: { card: TypedCard; suggestion: string }) {
  return (
    <dl className="mt-1.5 grid grid-cols-[auto_minmax(0,1fr)] gap-x-2.5 gap-y-0.5 text-small">
      {card.facts.slice(0, 6).map((fact, n) => (
        <div key={n} className="contents">
          <dt className="text-faint">{fact.label}</dt>
          <dd className="min-w-0 wrap-anywhere text-pretty">
            {fact.quote ? (
              <Tooltip>
                <TooltipTrigger className="relative z-[2] text-left underline decoration-dotted decoration-[var(--border-strong)] underline-offset-2" onClick={() => openDetail({ kind: "suggestion", id: suggestion })}>{fact.value}</TooltipTrigger>
                <TooltipContent className="max-w-72 text-pretty">From the email: “{fact.quote}”</TooltipContent>
              </Tooltip>
            ) : fact.url ? (
              <a href={fact.url} target="_blank" rel="noreferrer" className="underline decoration-[var(--border-strong)] underline-offset-2 hover:decoration-current" onClick={(e) => e.stopPropagation()}>{fact.value}</a>
            ) : fact.value}
          </dd>
        </div>
      ))}
    </dl>
  )
}

export function TicketDate({ s, feedback }: { s: Suggestion; feedback: ReactNode }) {
  const { settings } = useRemyState()
  return <TicketPicker key={JSON.stringify([settings?.epoch, settings?.account_key, s.at])} s={s} feedback={feedback} />
}

const fullDay = new Intl.DateTimeFormat("en-US", { dateStyle: "full" })

function TicketPicker({ s, feedback }: { s: Suggestion; feedback: ReactNode }) {
  const [date, setDate] = useState("")
  const day = new Date(date + "T00:00")
  const today = new Date(new Date(Date.now()).setHours(0, 0, 0, 0))
  const valid = day >= today && isoDay(day) === date
  const end = valid ? new Date(day).setDate(day.getDate() + 1) : 0
  const card: TypedCard = {
    version: 1, type: "event", title: s.title, subtitle: s.detail, facts: [], sources: [], ends_at: end,
    steps: valid ? [{
      id: "ticket-day", kind: "event", label: "Add to calendar", detail: `All day · ${fullDay.format(day)}`, checked: true,
      events: [{ title: "Ticketed event", start: day.getTime(), end, all_day: true, notes: cardRef(s.id) }],
    }] : [],
  }
  return <TypedCardView s={s} card={card} feedback={feedback} dateField={
    <label className="flex flex-wrap items-center gap-2 text-small">
      Visit date
      <Input className="w-auto max-w-full" type="date" min={isoDay(today)} value={date} onChange={(e) => setDate(e.target.value)} />
      {date && !valid && <span role="alert">Choose today or a future date.</span>}
    </label>
  } />
}

function AppliedSteps({ applied }: { applied: Applied }) {
  return (
    <ul className="grid gap-1 group-data-[room~=640]/home:grid-cols-2" aria-label="What Remy added">
      {applied.steps.map((step) => {
        const ok = !step.error && step.made.length > 0 && step.made.every((m) => m.verified !== false)
        const StatusIcon = ok ? BadgeCheck : CircleAlert
        return (
          <li key={step.step} className="flex min-w-0 items-start gap-2 text-small">
            <StatusIcon className={cn("mt-px size-4 shrink-0", ok ? "text-lime-600 dark:text-lime-400" : "text-coral")} aria-hidden />
            <span className="min-w-0">
              <span className="block">{step.label}</span>
              <span className="block text-small text-muted-foreground">{step.error ?? (!step.made.length ? "Not confirmed. Check before adding again." : step.made.every((m) => m.existing) ? "Already there" : step.made.some((m) => m.verified === false) ? "Added, not confirmed" : "Added")}</span>
            </span>
          </li>
        )
      })}
    </ul>
  )
}

function StepChoices({ card, chosen, toggle, busy, writing }: {
  card: TypedCard; chosen: Set<string>; toggle: (id: string, on: boolean) => void; busy: boolean; writing: boolean
}) {
  return (
    <ul className="grid gap-1 group-data-[room~=640]/home:grid-cols-2" aria-label="What one yes adds">
      {card.steps.map((step) => (
        <li key={step.id}>
          <label className="flex min-w-0 cursor-pointer items-start gap-2 rounded-md py-0.5 text-small">
            <Checkbox className="mt-px" checked={chosen.has(step.id)} onCheckedChange={(on) => toggle(step.id, on === true)} disabled={busy} />
            <span className="min-w-0">
              <span className="block">{step.label}</span>
              {step.detail && <span className="block line-clamp-2 text-small text-muted-foreground wrap-anywhere">{step.detail}</span>}
              {chosen.has(step.id) && stepWrites(step, writing).map((entry, i) => (
                <span key={i} data-writes="" className="block text-small text-faint wrap-anywhere">{"“" + entry.title + "”" + (entry.place ? " at " + entry.place : "")}</span>
              ))}
            </span>
          </label>
        </li>
      ))}
    </ul>
  )
}

/** A typed card in From Remy: the facts for its kind, a preselected checklist, and one yes that adds the checked items, with Undo for a day. */
export function TypedCardView({ s, card, feedback, dateField, inline }: { s: Suggestion; card: TypedCard; feedback: ReactNode; dateField?: ReactNode; inline?: boolean }) {
  const client = useClient()
  const { calendar, tasks, settings, stale, connection, homeGeneration } = useRemyState()
  const account = settings?.epoch
  const current = () => client.state.homeGeneration === homeGeneration && client.state.settings?.epoch === account
  const [chosen, setChosen] = useState(() => new Set(dateField ? ["ticket-day"] : card.steps.filter((step) => step.checked).map((step) => step.id)))
  const [applied, setApplied] = useState<Applied | undefined>(() => {
    const saved = loadApplied()[s.id]
    return !dateField || saved?.account === account ? saved : undefined
  })
  const [busy, setBusy] = useState<"adding" | "undoing">()
  const owner = settings?.account_key || undefined
  const [choice, setExact] = useState<{ owner?: string; epoch?: string; on: boolean }>()
  const exact = choice && choice.owner === owner && choice.epoch === account ? choice.on : loadExact(owner)
  const { label, Icon } = TYPES[card.type]
  const app = s.source?.[0]?.app ?? "gmail"
  const where = { calendars: calendar?.calendars ?? [], lists: tasks?.lists ?? [], tasks: tasks?.tasks ?? [] }
  const { steps, needsCalendar, needsList, calendar: target, list } = cardTargets(card, chosen, where)
  const count = steps.length
  const writing = exact && hasExact(card, chosen)
  const places = destinations(card, chosen, where)
  const waitingForCalendar = needsCalendar && (stale.calendar !== undefined || !target)
  const waitingForList = needsList && (stale.tasks !== undefined || !list)
  const waitingForDestination = waitingForCalendar || waitingForList
  const waitingFor = [waitingForCalendar && "a calendar", waitingForList && "a reminders list"].filter(Boolean).join(" and ")
  const undoNotice = target && (target.source === "googlecalendar" || target.source === "outlook") ? "Undo unavailable for this calendar" : "Undo for 24 hours"
  const expired = () => s.expires_at !== undefined && s.expires_at <= Date.now()
  const unavailable = dateField && (!account || connection !== "online" || stale.suggestions !== undefined || !target || expired())
  const notice = dateField && expired() ? "This offer expired"
    : unavailable && count ? "Waiting for a connected, writable calendar"
    : waitingForDestination ? "Waiting for " + waitingFor + " Remy can add to"
    : [places.length ? "To " + places.join(" and ") : "", undoNotice].filter(Boolean).join(" · ")
  const canUndo = applied && Date.now() - applied.at < UNDO_MS && (applied.account === undefined || applied.account === account) && applied.steps.some((step) => step.made.some((m) => m.undo))
  const toggle = (id: string, on: boolean) => setChosen((was) => { const next = new Set(was); if (on) next.add(id); else next.delete(id); return next })
  const add = async () => {
    if (waitingForDestination || unavailable) return
    if (busy || !count) return
    if (dateField && (card.steps[0]?.events?.[0]?.start ?? 0) < new Date(Date.now()).setHours(0, 0, 0, 0)) return
    const state = client.state
    if (dateField) {
      if (expired() || state.connection !== "online" || state.proactive?.on === false || !state.suggestions.includes(s)
        || state.stale.suggestions !== undefined) {
        toast.error("Check the ticket and calendar again before adding.")
        return
      }
    }
    if ((needsCalendar && (state.stale.calendar !== undefined || pickCalendar(state.calendar?.calendars ?? []) !== target))
      || (needsList && (state.stale.tasks !== undefined || pickList(state.tasks?.lists ?? []) !== list))) {
      toast.error("Check where these items will go, then add again.")
      return
    }
    const live = state.settings
    if (!current() || (live?.account_key || undefined) !== owner) {
      toast.error("Remy's Home changed", { description: "Check this card again, then add." })
      return
    }
    setBusy("adding")
    const done = await applyCard(client, s.id, card, chosen, where, Date.now(),
      { account, alive: current, progress: (receipt) => { if (current()) saveApplied(receipt) }, exact: writing })
    if (!current()) return
    setBusy(undefined)
    setApplied(done)
    saveApplied(done)
    const failed = done.steps.some((step) => step.error && !step.unconfirmed)
    toast[failed ? "error" : done.steps.some((step) => step.unconfirmed) ? "warning" : "success"](appliedLine(done), { description: card.title, ...(done.steps.some((step) => step.made.some((m) => m.undo)) ? { action: { label: "Undo", onClick: () => void undo(loadApplied()[s.id]) } } : {}) })
  }
  const undo = async (what = applied) => {
    if (!current() || !what || busy) return
    setBusy("undoing")
    const { undone, failed, removed } = await undoCard(client, what, Date.now(), client.state.settings?.epoch)
    if (!current()) return
    setBusy(undefined)
    const next = afterUndo(what, removed)
    if (failed) toast.error(plural(failed, "item") + " couldn't be removed", { description: "Remove it from Calendar or Reminders." })
    else toast("Removed " + plural(undone, "item"), { description: card.title })
    if (!failed) { setApplied(undefined); saveApplied({ suggestion: s.id, remove: true }) } else { setApplied(next); saveApplied(next) }
  }
  return (
    <PressRow label={label + ": " + card.title} detail={inline ? undefined : { kind: "suggestion", id: s.id }} className="h-full gap-3 border bg-card p-2.5 shadow-[0_1px_2px_rgb(0_0_0/0.04)] hover:border-[var(--border-strong)] hover:bg-card">
      {feedback}
      <div className="flex min-w-0 flex-1 flex-col self-stretch">
        <p className="flex items-center gap-1.5 text-small text-muted-foreground"><Icon className="size-3.5 shrink-0" aria-hidden />{label}<span className="text-faint">·</span><Mail className="size-3 shrink-0" aria-hidden />{appName(app)}</p>
        <p className="mt-1.5 pr-14 text-body font-medium wrap-anywhere text-pretty">{card.title}</p>
        {card.subtitle && <p className="mt-0.5 text-small text-muted-foreground wrap-anywhere text-pretty">{card.subtitle}</p>}
        <Facts card={card} suggestion={s.id} />
        <RowActions className="mt-2.5 flex-col items-stretch gap-0 cursor-default">
          {!applied && dateField && <fieldset disabled={Boolean(busy)} className="mb-1.5 min-w-0">{dateField}</fieldset>}
          {applied ? (
            <AppliedSteps applied={applied} />
          ) : (
            <StepChoices card={card} chosen={chosen} toggle={toggle} busy={Boolean(busy)} writing={writing} />
          )}
          {!applied && hasExact(card, chosen) && (
            <label className="mt-1.5 flex min-w-0 cursor-pointer items-start gap-2 rounded-md py-0.5 text-small">
              <Checkbox className="mt-px" checked={exact} onCheckedChange={(on) => { setExact({ owner, epoch: account, on: on === true }); saveExact(owner, on === true) }} disabled={Boolean(busy)} />
              <span className="min-w-0">
                <span className="block">Include amounts and email links</span>
                <span className="block text-small text-muted-foreground wrap-anywhere">Anyone who shares {places.length ? places.join(" or ") : "that calendar or list"} will see them</span>
              </span>
            </label>
          )}
          {!applied && !hasExact(card, chosen) && places.length > 0 && (
            <p className="mt-1.5 text-small text-muted-foreground wrap-anywhere">Anyone who shares {places.join(" or ")} will see these entries</p>
          )}
          {(applied || card.steps.length > 0) && <div className="mt-2.5 flex flex-wrap items-center gap-2">
            {applied ? (
              <>
                <p className="flex min-w-0 flex-1 items-center gap-1.5 text-small text-muted-foreground"><CalendarCheck className="size-3.5 shrink-0" aria-hidden />{appliedLine(applied)}</p>
                {canUndo && <Button size="xs" variant="ghost" className="rounded-full" disabled={Boolean(busy)} onClick={() => void undo()}>{busy === "undoing" ? <Spinner /> : <Undo2 />}Undo</Button>}
              </>
            ) : (
              <>
                <Button key={waitingForDestination ? "saved" : "live"} size="xs" variant="pill" className="rounded-full px-3" disabled={!count || Boolean(busy) || waitingForDestination || Boolean(unavailable)} onClick={() => void add()}>
                  {busy === "adding" && <Spinner />}{busy === "adding" ? "Adding…" : count ? "Add " + plural(count, "item") : "Nothing checked"}
                </Button>
                <span className="min-w-0 text-small text-faint wrap-anywhere">{notice}</span>
              </>
            )}
          </div>}
        </RowActions>
      </div>
    </PressRow>
  )
}

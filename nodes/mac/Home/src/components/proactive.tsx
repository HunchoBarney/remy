import { useState, type ReactNode } from "react"
import { motion } from "motion/react"
import { AnimatePresence } from "@/components/in-place"
import { MovingRow } from "@/components/moving-row"
import { toast } from "sonner"
import { Ellipsis, Mail, ThumbsDown, X } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { TextShimmer } from "@/components/ui/text-shimmer"
import type { ScanFrame, Suggestion } from "@/bridge/types"
import { openDetail } from "@/lib/detail"
import { logoOf, PersonAvatar } from "./person"
import { AppLogo } from "./app-logo"
import { appName } from "./evidence"
import { clock as timeOf } from "@/lib/format"
import { clock } from "@/lib/clock"
import { inboxItems } from "@/lib/inbox"
import { useKnown } from "@/lib/known"
import { suggestionKinds } from "@/lib/suggestions"
import { cn } from "@/lib/utils"
import { spring, useClient, useRemyState } from "@/state"
import { Section, ShowMore } from "./cards"
import { InlineError } from "./inline-error"
import { PressRow, RowActions } from "./press-row"
import { MoreRow, Row as SharedRow, RowButton, useNewRows } from "./row"
import { TicketDate, TypedCardView } from "./typed-card"

/** What the offer came from, as one line: the newest message the brain cites as its source, then where and when. */
function originOf(s: Suggestion) {
  /** A calendar offer's source is only its own title again, so its line about the day says more. */
  const m = s.rule?.id === "calendar.connect" ? undefined : s.source?.at(-1)
  return m && { from: m.from, text: m.text, app: m.app, at: m.at }
}

function Origin({ s, className }: { s: Suggestion; className?: string }) {
  const known = useKnown()
  const o = originOf(s)
  if (!o) return null
  const day = (ms: number) => new Date(ms).toDateString()
  const yesterday = clock() - 86_400_000
  const at = day(o.at) === day(clock()) ? timeOf(o.at) : day(o.at) === day(yesterday) ? "yesterday" : new Date(o.at).toLocaleDateString("en-US", { weekday: "long" })
  return (
    <p className={cn("flex min-w-0 items-start gap-1.5 text-small text-muted-foreground", className)}>
      <AppLogo src={logoOf(o.app)} name={appName(o.app)} className="mt-px size-3.5 shrink-0 rounded-[3px]" />
      <span className="min-w-0">
        <span className="line-clamp-2 text-pretty">{o.from.you ? "You" : known(o.from).name.split(" ")[0]}: “{o.text}”</span>
        <span className="block truncate tabular text-faint">{appName(o.app).replace(/^./, (c) => c.toUpperCase())}, {at}</span>
      </span>
    </p>
  )
}

/** A catch-up's header: who needs him, as faces, then the app and the newest message's time. */
function People({ s }: { s: Suggestion }) {
  const known = useKnown()
  const people = [...new Map((s.source ?? []).filter((m) => !m.from.you).map((m) => known(m.from)).map((from) => [from.name, from])).values()].slice(0, 3)
  const newest = s.source?.at(-1)
  return (
    <p className="flex min-w-0 items-center gap-2 text-small text-muted-foreground">
      <span className="flex shrink-0 -space-x-1.5">{people.map((p) => <PersonAvatar key={p.name} person={p} size="sm" className="size-5 ring-2 ring-card" />)}</span>
      <span className="truncate">{appName(newest?.app ?? "slack").replace(/^./, (c) => c.toUpperCase())}{newest && <span className="tabular text-faint">, {timeOf(newest.at)}</span>}</span>
    </p>
  )
}

function useAccept(s: Suggestion) {
  const client = useClient()
  const { homeGeneration } = useRemyState()
  return async () => {
    if (client.state.homeGeneration !== homeGeneration) return
    if (s.draft) return openDetail({ kind: "suggestion", id: s.id })
    const target = `suggestion-${s.id}`
    if (!s.offer || client.state.writing[target]) return
    const reply = await client.write({ type: "suggestion.act", suggestion: s.id, action: "accept" }, target, "suggestions", 120_000)
    if (client.state.homeGeneration !== homeGeneration) return
    if (reply) toast(s.offer.label)
    else if (client.state.errors[target]) toast.error(client.state.errors[target])
  }
}

function MailActions({ s, className, onChat }: { s: Suggestion; className?: string; onChat: () => void }) {
  const client = useClient()
  const { writing } = useRemyState()
  const target = `suggestion-${s.id}`
  const primary = s.mail_actions?.[0]
  if (!primary) return null
  return (
    <RowActions className={cn("min-w-0 gap-0.5", className)}>
      <Button size="xs" variant="pill" className="h-auto min-h-6 min-w-0 shrink rounded-full px-2.5 py-0.5 text-left wrap-anywhere whitespace-normal aria-disabled:opacity-50" aria-disabled={Boolean(writing[target])} onClick={async () => {
        if (writing[target]) return
        if (await client.acceptMailAction(s.id, primary.kind)) {
          if (primary.kind === "travel_profile") onChat()
        } else if (client.state.errors[target]) toast.error(client.state.errors[target])
      }}>{primary.label}</Button>
      {s.mail_actions && s.mail_actions.length > 1 && (
        <Tooltip>
          <TooltipTrigger asChild>
            <Button size="icon-xs" variant="ghost" aria-label="More actions" aria-haspopup="dialog" className="rounded-full text-muted-foreground" onClick={() => openDetail({ kind: "suggestion", id: s.id })}><Ellipsis /></Button>
          </TooltipTrigger>
          <TooltipContent>More actions</TooltipContent>
        </Tooltip>
      )}
    </RowActions>
  )
}

/** `bare` in a shared row, which has its own place for these. */
export function Feedback({ s, bare }: { s: Suggestion; bare?: boolean }) {
  const client = useClient()
  const { features } = useRemyState()
  const less = () => {
    client.send({ type: "suggestion.feedback", suggestion: s.id, less: s.rule ? "rule" : "kind" }, `suggestion-${s.id}`)
    toast("Fewer like this", { description: s.rule?.label ?? suggestionKinds[s.kind].label, action: { label: "Undo", onClick: () => client.send({ type: "suggestion.feedback", suggestion: s.id, less: null }, `suggestion-${s.id}`) } })
  }
  const buttons = [
    ...(features.includes("suggestion.feedback") ? [{ label: "Less like this", Icon: ThumbsDown, run: less }] : []),
    { label: "Dismiss", Icon: X, run: () => client.actOnSuggestion(s.id, "dismiss") },
  ]
  const both = buttons.map(({ label, Icon, run }) => (
    <Tooltip key={label}>
      <TooltipTrigger asChild><Button size="icon-xs" variant="ghost" aria-label={label} className="rounded-full text-muted-foreground" onClick={run}><Icon /></Button></TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  ))
  if (bare) return both
  return <RowActions className="absolute top-1.5 right-1.5 gap-0.5 rounded-full bg-card opacity-0 shadow-[0_0_0_4px_var(--card)] transition-opacity group-hover:opacity-100 group-focus-within:opacity-100">{both}</RowActions>
}

/** Home's From Remy: a card per suggestion, led by the person or file it's about. */
function Card({ s, onChat }: { s: Suggestion; onChat: () => void }) {
  const known = useKnown()
  const accept = useAccept(s)
  if (s.card) return <TypedCardView s={s} card={s.card} feedback={<Feedback s={s} />} />
  if (s.ticket_needs_date) return <TicketDate s={s} feedback={<Feedback s={s} />} />
  const k = suggestionKinds[s.kind]
  const mail = s.mail_actions !== undefined
  const face = s.source?.find((m) => !m.from.you) ?? s.source?.[0]
  const thumb = s.files?.find((f) => f.preview)
  const app = face?.app ?? "gmail"
  return (
    <PressRow label={`${mail ? appName(app) : k.label}: ${s.title}`} detail={{ kind: "suggestion", id: s.id }} className="h-full gap-3 border bg-card p-2.5 shadow-[0_1px_2px_rgb(0_0_0/0.04)] hover:border-[var(--border-strong)] hover:bg-card">
      <Feedback s={s} />
      <div className="flex min-w-0 flex-1 flex-col self-stretch">
        {mail ? <p className="flex items-center gap-1.5 text-small text-muted-foreground"><Mail className="size-3.5 shrink-0" aria-hidden />{appName(app)}</p> : s.catchup ? <People s={s} /> : originOf(s) ? <Origin s={s} /> : <p className="flex items-center gap-1.5 text-small text-muted-foreground">{face ? <PersonAvatar person={known(face.from)} size="sm" className="-my-1 mr-0.5 size-5" /> : <span className={cn("size-1.5 rounded-full", k.dot)} aria-hidden />}{k.label}</p>}
        <p className="mt-1.5 line-clamp-2 text-body font-medium wrap-anywhere text-pretty">{s.title}</p>
        {mail ? (
          <>
            {s.detail && <p className="mt-0.5 line-clamp-2 text-small text-muted-foreground wrap-anywhere text-pretty">{s.detail}</p>}
            <MailActions s={s} className="mt-auto self-start pt-1.5" onChat={onChat} />
          </>
        ) : (
          <div className="mt-auto flex items-center gap-2 pt-1.5">
            {s.detail && (s.catchup || !originOf(s)) && <p className="min-w-0 flex-1 truncate text-small text-muted-foreground">{s.detail}</p>}
            {s.offer && s.kind !== "brief" && (
              <RowActions className="ml-auto">
                <Button size="xs" variant="pill" className="rounded-full px-2.5" onClick={accept}>{s.offer.label}</Button>
              </RowActions>
            )}
          </div>
        )}
      </div>
      {thumb && <img src={thumb.preview} alt="" className="h-[54px] w-[44px] shrink-0 self-end rounded-[6px] border bg-white object-cover" draggable={false} />}
    </PressRow>
  )
}

function Row({ s, onChat }: { s: Suggestion; onChat: () => void }) {
  const known = useKnown()
  const accept = useAccept(s)
  const rows = useNewRows()
  if (s.card || s.ticket_needs_date) {
    const card = s.card ? <TypedCardView s={s} card={s.card} feedback={<Feedback s={s} />} /> : <TicketDate s={s} feedback={<Feedback s={s} />} />
    return rows ? <div className="shared-row [&>[data-press-row]]:rounded-none [&>[data-press-row]]:border-0 [&>[data-press-row]]:bg-transparent [&>[data-press-row]]:px-3.5 [&>[data-press-row]]:shadow-none">{card}</div> : card
  }
  const k = suggestionKinds[s.kind]
  const mail = s.mail_actions !== undefined
  const face = s.source?.find((m) => !m.from.you) ?? s.source?.[0]
  if (rows) return (
    <SharedRow label={`${mail ? appName(face?.app ?? "gmail") : k.label}: ${s.title}`} detail={{ kind: "suggestion", id: s.id }} title={s.title}
      lead={face ? <PersonAvatar person={known(face.from)} app={face.app} /> : <span className={cn("mt-1.5 size-1.5 rounded-full", k.dot)} aria-hidden />}
      about={!mail && originOf(s) ? <Origin s={s} /> : undefined} words={(mail || !originOf(s)) && s.detail || undefined}
      more={<Feedback s={s} bare />}
      actions={mail ? <MailActions s={s} className="max-w-60" onChat={onChat} /> : s.offer && s.kind !== "brief" && <RowButton onClick={accept}>{s.offer.label}</RowButton>} />
  )
  return (
    <PressRow label={`${mail ? appName(face?.app ?? "gmail") : k.label}: ${s.title}`} detail={{ kind: "suggestion", id: s.id }} className="items-center">
      <Feedback s={s} />
      {face ? <PersonAvatar person={known(face.from)} app={face.app} size="sm" /> : <span className="grid size-6 shrink-0 place-items-center"><span className={cn("size-1.5 rounded-full", k.dot)} aria-hidden /></span>}
      <div className="min-w-0 flex-1">
        <p className="truncate text-body font-medium">{s.title}</p>
        {!mail && originOf(s) ? <Origin s={s} className="mt-0.5" /> : s.detail && <p className="truncate text-small text-muted-foreground">{s.detail}</p>}
      </div>
      {mail && <MailActions s={s} className="mr-12 max-w-[42%]" onChat={onChat} />}
      {!mail && s.offer && s.kind !== "brief" && (
        <RowActions className="opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100">
          <Button size="xs" variant="pill" className="rounded-full px-2.5" onClick={accept}>{s.offer.label}</Button>
        </RowActions>
      )}
    </PressRow>
  )
}

const SCAN_SHOWN_MS = 24 * 3_600_000

/** A connection scan worth a line on Home: one still running, or a recent one that found nothing or didn't finish. Offers it found show as the cards themselves. */
export function scanShown(scan: ScanFrame | null, now: number): scan is ScanFrame {
  if (!scan) return false
  if (scan.state === "running") return true
  if (now - scan.started_at > SCAN_SHOWN_MS) return false
  return scan.state !== "done" || scan.found === 0
}

/** What the scan line says, in his words: what was looked through, and what came of it, never "nothing" above mail `waiting` on him. */
export function scanCopy(scan: ScanFrame, waiting = false): { title: string; detail: string } {
  const calendar = scan.source === "googlecalendar"
  const span = calendar ? `your next ${scan.window_days} days of calendar` : `your last ${scan.window_days} days of ${scan.source === "outlook" ? "Outlook" : "email"}`
  const read = `${scan.read} ${calendar ? (scan.read === 1 ? "event" : "events") : (scan.read === 1 ? "email" : "emails")}`
  const found = scan.found ? `, ${scan.found} worth a look` : ""
  switch (scan.state) {
    case "running": return { title: `Looking through ${span}…`, detail: scan.read ? `${read} read${found}` : "Starting with the newest" }
    case "done": return { title: waiting ? `Looked through ${span}` : `Nothing needs you from ${span} yet`, detail: `Read ${read}. Remy keeps watching for new ones.` }
    case "partial": return { title: `Only part of ${span} was checked`, detail: scan.retry || calendar ? `Stopped after ${read}${found}.` : `Read ${read}, as many as Remy reads at once${found}.` }
    case "failed": return { title: `Couldn't look through ${span}`, detail: "Nothing was changed in your accounts." }
  }
}

/** Where the connection scan stands, at the top of Home right after an app connects, with a retry when it can run again. */
export function ScanStatus() {
  const client = useClient()
  const { errors, scan, proactive, apps, feed, mail } = useRemyState()
  const rows = useNewRows()
  if ((proactive && !proactive.on) || !scanShown(scan, clock())) return null
  const app = apps.find((one) => one.slug === scan.source)
  if (((scan.connection_key && app?.accounts?.find((one) => one.key === scan.connection_key)) || app)?.status === "needs_auth") return null
  const waiting = scan.source !== "googlecalendar" && (feed.some((item) => item.kind === "reply") || (mail ?? []).some((row) => row.matters && !row.answered))
  const { title, detail } = scanCopy(scan, waiting)
  return (
    <div className={rows ? undefined : "px-3"}>
      <div role="status" aria-live="polite" className={cn("flex items-center gap-2.5 text-small", rows ? "rounded-[14px] bg-card px-3.5 py-2.5" : "rounded-lg bg-muted/60 px-2.5 py-2")}>
        <AppLogo src={logoOf(scan.source)} name={appName(scan.source)} className="size-4 shrink-0" />
        <span className="min-w-0 flex-1">
          {scan.state === "running"
            ? <TextShimmer as="span" duration={1.6} className="block font-medium">{title}</TextShimmer>
            : <span className="block font-medium text-foreground">{title}</span>}
          <span className="block text-muted-foreground tabular">{detail}</span>
        </span>
        {scan.retry && scan.state !== "running" && <Button size="xs" variant="outline" className="shrink-0 rounded-full px-2.5" onClick={() => client.retryScan()}>Try again</Button>}
      </div>
      <InlineError message={errors.scan} onRetry={scan.retry ? () => client.retryScan() : undefined} onDismiss={() => client.clearError("scan")} />
    </div>
  )
}

/** What Remy noticed or offers; each row or card opens its evidence. Every offer is reachable: the header counts them and Show more opens the rest. */
export function Proactive({ limit = 3, cards, onChat, ready, skip = () => false }: { limit?: number; cards?: boolean; onChat: () => void; ready?: ReactNode; skip?: (s: Suggestion) => boolean }) {
  const sourced = inboxItems(useRemyState()).suggestions.filter((s) => !skip(s))
  const [all, setAll] = useState(false)
  const rows = useNewRows()
  if (!sourced.length && !ready) return null
  const shown = all ? sourced : sourced.slice(0, limit)
  return (
    <Section
      title={ready === undefined ? "From Remy" : "Ready"}
      className={!sourced.length ? "day-optional" : undefined}
      action={ready === undefined && sourced.length > 0 ? <span className="text-small text-muted-foreground tabular" aria-label={`${sourced.length} from Remy`}>{sourced.length}</span> : undefined}
    >
      {ready && <div data-live className="day-slot">{ready}</div>}
      <ul className={cn(cards && "grid grid-cols-1 gap-2 px-3 group-data-[room~=480]/home:grid-cols-3")}>
        <AnimatePresence initial={false}>
          {shown.map((s) => cards ? (
            <motion.li key={s.id} className={cn((s.card || s.ticket_needs_date) && "group-data-[room~=480]/home:col-span-3")} layout layoutDependency={shown.map((x) => x.id).join()} initial={{ opacity: 0, scale: 0.98 }} animate={{ opacity: 1, scale: 1 }} exit={{ opacity: 0, scale: 0.98 }} transition={spring}>
              <Card s={s} onChat={onChat} />
            </motion.li>
          ) : (
            <MovingRow as="li" key={s.id}>
              <Row s={s} onChat={onChat} />
            </MovingRow>
          ))}
        </AnimatePresence>
      </ul>
      {rows ? <MoreRow hidden={sourced.length - limit} open={all} onToggle={() => setAll(!all)} /> : <ShowMore allowWhileStale className="mt-1 ml-1.5" hidden={sourced.length - limit} open={all} onToggle={() => setAll(!all)} />}
    </Section>
  )
}

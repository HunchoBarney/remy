import { useState } from "react"
import { AnimatePresence } from "@/components/in-place"
import { MovingRow } from "@/components/moving-row"
import type { MailRow } from "@/bridge/types"
import { Skeleton } from "@/components/ui/skeleton"
import { clock } from "@/lib/clock"
import { useMailFallback } from "@/lib/mail-fallback"
import { clock as timeOf, dayLabel } from "@/lib/format"
import { useKnown } from "@/lib/known"
import { cn } from "@/lib/utils"
import { useRemyState } from "@/state"
import { Empty, Section, ShowMore } from "./cards"
import { topNeeds } from "./needs-you"
import { PersonAvatar } from "./person"
import { PressRow, RowActions } from "./press-row"
import { All, MoreRow, Row as SharedRow, SlimWords, useNewRows } from "./row"
import { TeachMail } from "./teach-mail"

const SHOWN = 8, NEW_SHOWN = 5
const mailApps = new Set(["gmail", "outlook"])
const labels: Record<string, string> = { travel: "Trip", event: "Tickets", appointment: "Appointment", bill: "Bill", renewal: "Renewal", delivery: "Delivery", invite: "Invite", account: "Account" }
const rest: Record<string, string> = { newsletter: "newsletters", promotion: "promotions", notification: "notifications", outreach: "sales" }

const when = (at: number) => {
  const now = clock()
  if (dayLabel(at, now) === "Today") return timeOf(at)
  return now - at < 6 * 86_400_000 ? new Date(at).toLocaleDateString("en-US", { weekday: "short" }) : new Date(at).toLocaleDateString("en-US", { month: "short", day: "numeric" })
}

/** A mail's first words a sentence at a time, so what fits on a line ends where a sentence does. */
const sentences = (text = "") => text.split(/(?<=[.!?…])\s+/).filter(Boolean)

function Row({ row }: { row: MailRow }) {
  const person = useKnown()(row.from)
  const from = person?.name ?? row.app
  const tag = row.answered ? "Replied" : labels[row.mail_kind]
  if (useNewRows()) return (
    <SharedRow slim label={`${row.unread ? "Unread, " : ""}${from}: ${row.title}`} detail={{ kind: "feed", id: row.id }}
      lead={<PersonAvatar person={person ?? { name: from }} app={row.app === "gmail" ? undefined : row.app} size="sm" />}
      title={<SlimWords column strong={row.unread} name={from} rest={[<span className={cn(row.unread && "font-medium")}>{row.title}</span>, ...sentences(row.snippet).map((words) => <span className="text-muted-foreground">{words}</span>)]} />}
      end={[tag, when(row.at)].filter(Boolean).join(" · ")} more={!row.answered && !row.needed && <TeachMail item={row} needs />} />
  )
  return (
    <PressRow label={`${row.unread ? "Unread, " : ""}${from}: ${row.title}`} detail={{ kind: "feed", id: row.id }} className="items-center gap-2.5 py-1.5">
      <span aria-hidden className={cn("-mr-1 size-1.5 shrink-0 rounded-full", row.unread && "bg-blue")} />
      <PersonAvatar person={person ?? { name: from }} app={row.app} size="sm" />
      <span className={cn("w-[24%] max-w-40 shrink-0 truncate text-body", row.unread ? "font-semibold" : "text-muted-foreground")}>{from}</span>
      <span className="min-w-0 flex-1 truncate text-body">
        <span className={cn(row.unread && "font-medium")}>{row.title}</span>
        {row.snippet && <span className="text-muted-foreground"> {row.snippet}</span>}
      </span>
      {tag && <span className="shrink-0 text-small text-muted-foreground">{tag}</span>}
      {!row.answered && !row.needed && (
        <RowActions className="-my-1 w-0 overflow-hidden opacity-0 transition-opacity group-hover:w-auto group-hover:opacity-100 group-focus-within:w-auto group-focus-within:opacity-100"><TeachMail item={row} needs /></RowActions>
      )}
      <span className="min-w-[52px] shrink-0 text-right text-small whitespace-nowrap text-muted-foreground tabular">{when(row.at)}</span>
    </PressRow>
  )
}

/** His newest mail: what matters first, the rest one press away with what it is, and nothing left out. */
export function HomeMail({ needs, judged, onOpen }: { needs: number; judged?: boolean; /** Opens his mail. */ onOpen?: () => void }) {
  const rows = useNewRows()
  const state = useRemyState()
  useMailFallback()
  const { mail, mailMore, reading, apps, checks, connection, partial, errors, loaded } = state
  const [open, setOpen] = useState(false)
  if (!apps.some((app) => mailApps.has(app.slug) && app.status === "connected")) return null
  const shownAbove = new Set(topNeeds(state, needs, judged).map(({ id }) => id))
  const all = (mail ?? []).filter((row) => !shownAbove.has(row.id))
  const first = [...all.filter((row) => row.matters), ...all.filter((row) => !row.matters)].slice(0, rows ? NEW_SHOWN : SHOWN)
  const lead = new Set(first)
  const folded = all.filter((row) => !lead.has(row))
  const counts = Object.entries(rest).flatMap(([kind, name]) => {
    const n = folded.filter((row) => row.mail_kind === kind).length
    return n ? [`${n} ${name}`] : []
  })
  const unread = (mail ?? []).filter((row) => row.unread).length
  const failed = errors["load-feed"] || partial.some((app) => mailApps.has(app)) || checks.some((c) => mailApps.has(c.slug) && c.status !== "ok")
  const answered = checks.some((c) => mailApps.has(c.slug) && c.channel === "feed")
  const loading = connection !== "offline" && !mail?.length && !errors["load-feed"] && (reading.some((app) => mailApps.has(app)) || !loaded.feed || mail !== null && !answered && !failed)
  if (!loading && (!mail || (mail.length ? !all.length : failed))) return null
  const news = unread > 0 && <span className="text-small text-muted-foreground tabular">{unread}{mailMore && "+"} unread</span>
  return (
    <Section title="Mail" action={rows ? <span className="flex items-center gap-2">{news}{onOpen && <All onClick={onOpen}>Open Mail</All>}</span> : news}>
      {loading ? (
        <div role="status" aria-label="Reading mail" className={cn("space-y-1 px-3", rows && "py-3")}>{[0, 1, 2, 3, 4].map((i) => <Skeleton key={i} className="h-8 rounded-row" />)}</div>
      ) : !mail?.length ? <Empty>{connection === "offline" ? "Offline" : "Inbox empty"}</Empty> : (
        <>
          <ul>
            <AnimatePresence initial={false}>
              {(open ? all : first).map((row) => (
                <MovingRow as="li" key={row.id} data-item={row.id}><Row row={row} /></MovingRow>
              ))}
            </AnimatePresence>
          </ul>
          {rows ? <MoreRow hidden={folded.length} open={open} onToggle={() => setOpen(!open)} about={counts.join(", ")} /> : folded.length > 0 && (
            <div className="ml-1.5 flex flex-wrap items-center gap-x-1">
              <ShowMore allowWhileStale hidden={folded.length} open={open} onToggle={() => setOpen(!open)} />
              {!open && counts.length > 0 && <span className="text-small text-muted-foreground tabular">{counts.join(", ")}</span>}
            </div>
          )}
        </>
      )}
    </Section>
  )
}

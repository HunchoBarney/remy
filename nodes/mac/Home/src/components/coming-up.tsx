import { useState } from "react"
import { AnimatePresence } from "@/components/in-place"
import { MovingRow } from "@/components/moving-row"
import { ChevronRight } from "lucide-react"
import type { Suggestion, TypedCard } from "@/bridge/types"
import { clock } from "@/lib/clock"
import { inboxItems } from "@/lib/inbox"
import { cn } from "@/lib/utils"
import { useRemyState } from "@/state"
import { Section, ShowMore } from "./cards"
import { MoreRow, SlimWords, useNewRows } from "./row"
import { Feedback } from "./proactive"
import { TYPES, TypedCardView } from "./typed-card"

const SHOWN = 4
const DATED = /, (?:due )?(?:(?:Sun|Mon|Tue|Wed|Thu|Fri|Sat)\b|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d).*$/

/** When a card's thing happens: the day it is due, or its first event. */
const startOf = (card: TypedCard) => card.type === "bill" || card.type === "renewal" ? card.ends_at
  : Math.min(card.ends_at, ...card.steps.flatMap((step) => step.events ?? []).map((event) => event.start))

/** The day as it is where the thing happens, which is what its card says too. */
const dayOf = (at: number, now: number, timeZone?: string) => {
  const date = (ms: number) => Date.parse(new Date(ms).toLocaleDateString("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }))
  const days = Math.round((date(at) - date(now)) / 86_400_000)
  return days === 0 ? "Today" : days === 1 ? "Tomorrow" : new Date(at).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", timeZone })
}

/** One line for a card: what it is without its date, and the detail worth knowing before opening it. */
export function comingUp(s: Suggestion & { card: TypedCard }) {
  const { card } = s
  const fact = (label: string) => card.facts.find((one) => one.label === label)?.value
  const title = (card.type === "trip" && card.subtitle?.split(" · ")[0]) || card.title.replace(DATED, "")
  const detail = card.type === "bill" || card.type === "renewal" ? [fact("Amount"), fact("Autopay") === "On" && "Autopay on"].filter(Boolean).join(", ") : s.source?.[0]?.from.name
  return { title, detail: detail && !title.includes(detail) ? detail : undefined, at: startOf(card) }
}

export const dated = (s: Suggestion): s is Suggestion & { card: TypedCard } => Boolean(s.card)

/** Trips, appointments, bills and renewals found in his mail, soonest first. A row opens to what the email says and what one yes adds; closing it only hides the card, so his choices and a write in progress stay. */
export function ComingUp() {
  const now = clock()
  const surface = useNewRows()
  const [all, setAll] = useState(false)
  const [open, setOpen] = useState<string>()
  const [opened, setOpened] = useState<ReadonlySet<string>>(new Set())
  /** The row he is in stays on screen when sooner ones push it past the fold. */
  const [held, setHeld] = useState<string>()
  const toggle = (id: string) => { setHeld(id); setOpen(open === id ? undefined : id); setOpened(new Set(opened).add(id)) }
  const rows = inboxItems(useRemyState()).suggestions.filter(dated).filter((s) => s.card.ends_at > now)
    .map((s) => ({ s, ...comingUp(s) })).sort((a, b) => a.at - b.at)
  const more = { hidden: rows.length - SHOWN - Number(!all && rows.findIndex(({ s }) => s.id === held) >= SHOWN), open: all, onToggle: () => { setAll(!all); setHeld(undefined) } }
  if (!rows.length) return null
  return (
    <Section title="Coming up">
      <ul>
        <AnimatePresence initial={false}>
          {rows.map(({ s, title, detail, at }, n) => {
            const folded = !all && n >= SHOWN && held !== s.id
            if (folded && !opened.has(s.id)) return null
            const { label, Icon } = TYPES[s.card.type]
            const shown = open === s.id
            return (
              <MovingRow as="li" key={s.id} hidden={folded} onFocus={() => setHeld(s.id)}>
                <button data-live aria-expanded={shown} onClick={() => toggle(s.id)} className={cn("flex w-full items-center text-left text-body outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/50", surface ? "shared-row min-h-[38px] gap-3 px-3.5 py-1.5 hover:bg-(--row) focus-visible:ring-inset" : "gap-2.5 rounded-row px-3 py-1.5 hover:bg-muted/60")}>
                  <Icon className={cn("size-4 shrink-0 text-muted-foreground", surface && "mx-2")} aria-label={label} />
                  {surface ? <span className="min-w-0 flex-1"><SlimWords name={title} strong rest={[detail && <span className="text-muted-foreground">{detail}</span>]} /></span>
                    : <span className="min-w-0 flex-1 truncate"><span className="font-medium">{title}</span>{detail && <span className="text-muted-foreground"> {detail}</span>}</span>}
                  <span className="shrink-0 text-small text-muted-foreground tabular">{at <= now ? "Now" : dayOf(at, now, s.card.zone)}</span>
                  <ChevronRight className={cn("size-3.5 shrink-0 text-faint transition-transform", shown && "rotate-90")} aria-hidden />
                </button>
                {opened.has(s.id) && <div hidden={!shown} className={surface ? "pr-3.5 pb-3 pl-[3.625rem]" : "px-3 py-1"}><TypedCardView s={s} card={s.card} feedback={<Feedback s={s} />} inline /></div>}
              </MovingRow>
            )
          })}
        </AnimatePresence>
      </ul>
      {surface ? <MoreRow {...more} /> : <ShowMore allowWhileStale className="mt-1 ml-1.5" {...more} />}
    </Section>
  )
}

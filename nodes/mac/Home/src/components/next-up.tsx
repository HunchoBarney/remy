import { useEffect, useState } from "react"
import { AnimatePresence, motion } from "motion/react"
import NumberFlow from "@number-flow/react"
import { Car, Video } from "lucide-react"
import { Button } from "@/components/ui/button"
import { HoverCard, HoverCardContent, HoverCardTrigger } from "@/components/ui/hover-card"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import type { CalEvent } from "@/bridge/types"
import { clock as timeOf } from "@/lib/format"
import { clock } from "@/lib/clock"
import { href } from "@/lib/calendar-adapt"
import { useClient, useRemyState } from "@/state"
import { AppLogo } from "./app-logo"
import { Attendees } from "./evidence"
import { logoOf, People } from "./person"
import { PressRow, RowActions } from "./press-row"

/** The event that matters next: the one in progress, else the first one still to start today. */
export function useNextEvent() {
  const { calendar } = useRemyState()
  const [now, setNow] = useState(clock())
  useEffect(() => {
    const timer = setInterval(() => setNow(clock()), 15_000)
    return () => clearInterval(timer)
  }, [])
  const midnight = new Date(now); midnight.setHours(24, 0, 0, 0)
  const shown = new Set((calendar?.calendars ?? []).filter((c) => c.shown).map((c) => c.id))
  const left = (calendar?.events ?? []).filter((e) => !e.all_day && shown.has(e.calendar) && e.end > now && e.start < midnight.getTime()).sort((a, b) => a.start - b.start)
  const event = left.find((e) => e.start >= now - 10 * 60_000) ?? left[0]
  const color = (calendar?.calendars ?? []).find((c) => c.id === event?.calendar)?.color ?? "#507EEC"
  return { event, now, color }
}

function Starts({ e, now }: { e: CalEvent; now: number }) {
  const minutes = Math.ceil((e.start - now) / 60_000)
  if (minutes <= 0) return <span className="text-coral">Now</span>
  if (minutes >= 60) return <span>{timeOf(e.start)}</span>
  return <span className="text-blue">in <NumberFlow value={minutes} /> min</span>
}

/** Home's next event: when, who, what to read first, and the one action it needs. */
export function NextUp() {
  const client = useClient()
  const { features } = useRemyState()
  const { event: e, now, color } = useNextEvent()
  const you = e?.attendees?.find((p) => p.you)
  const others = e?.attendees?.filter((p) => !p.you) ?? []
  const soon = e && e.start - now <= 15 * 60_000
  return (
    <AnimatePresence initial={false} mode="popLayout">
      {e && !soon && (
        <motion.div key={`next-${e.id}`} layout initial={{ opacity: 0, y: 4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -4 }} transition={{ type: "spring", duration: 0.4, bounce: 0 }} className="mb-1">
          <PressRow label={`Next: ${e.title} at ${timeOf(e.start)}`} detail={{ kind: "event", id: e.id }} className="items-center gap-2 px-2 py-1 text-small">
            <span className="shrink-0 text-muted-foreground">Next</span>
            <span className="h-3 w-[3px] shrink-0 rounded-full" style={{ background: color }} aria-hidden />
            <span className="min-w-0 truncate font-medium">{e.title}</span>
            <span className="ml-auto shrink-0 text-muted-foreground tabular">{timeOf(e.start)}</span>
          </PressRow>
        </motion.div>
      )}
      {e && soon && (
        <motion.div key={e.id} layout initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -8 }} transition={{ type: "spring", duration: 0.4, bounce: 0 }} className="mb-3">
          <PressRow label={`${e.title} at ${timeOf(e.start)}`} detail={{ kind: "event", id: e.id }} className="flex-col gap-0 border bg-card p-3 shadow-[0_1px_2px_rgb(0_0_0/0.04)] hover:border-[var(--border-strong)] hover:bg-card">
            <p className="flex w-full items-center gap-1.5 text-small font-medium tabular">
              <Starts e={e} now={now} />
              <span className="font-normal text-faint">·</span>
              <span className="font-normal text-muted-foreground">{timeOf(e.start)} – {timeOf(e.end)}</span>
            </p>
            <p className="mt-1 flex w-full items-center gap-2 text-body font-medium"><span className="h-3.5 w-[3px] shrink-0 rounded-full" style={{ background: color }} aria-hidden /><span className="truncate">{e.title}</span></p>
            {e.leave_by && e.leave_by > now && (
              <p className="mt-1.5 flex w-full items-center gap-1.5 text-small text-event-blue-strong"><Car className="size-3.5 shrink-0" /><span className="truncate">Leave by <span className="font-medium tabular">{timeOf(e.leave_by)}</span>{e.travel && <span className="text-muted-foreground"> · {e.travel}</span>}</span></p>
            )}
            {e.prep?.length ? (
              <ul className="mt-2 w-full space-y-0.5">
                {e.prep.slice(0, 2).map((r) => (
                  <li key={r.title}>
                    <RowActions>
                      <button onClick={() => client.send({ type: "open", target: r.url ?? r.app })} className="-mx-1 flex w-[calc(100%+8px)] min-w-0 items-center gap-2 rounded-md px-1 py-0.5 text-left text-small text-muted-foreground transition-colors duration-150 hover:bg-muted hover:text-foreground">
                        <AppLogo src={logoOf(r.app)} name={r.app} className="size-3.5 rounded-[3px]" />
                        <span className="truncate">{r.title}</span>
                      </button>
                    </RowActions>
                  </li>
                ))}
              </ul>
            ) : null}
            <div className="mt-2.5 flex w-full items-center gap-2">
              {others.length > 0 && (
                <RowActions>
                  <HoverCard openDelay={250} closeDelay={80}>
                    <HoverCardTrigger asChild><button aria-label={`${others.length} people`} className="rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring/50"><People people={others} max={4} /></button></HoverCardTrigger>
                    <HoverCardContent align="start" className="w-64 p-3"><Attendees people={e.attendees!} /></HoverCardContent>
                  </HoverCard>
                </RowActions>
              )}
              <RowActions className="ml-auto">
                {you?.status === "pending" && features.includes("event.rsvp") && !e.id.startsWith("mac:") ? (
                  <ToggleGroup type="single" size="sm" variant="outline" spacing={0} value="" onValueChange={(v) => v && client.send({ type: "event.rsvp", event: e.id, answer: v as "yes" | "no" | "maybe" }, `rsvp-${e.id}`)} aria-label="Going?">
                    {(["yes", "maybe", "no"] as const).map((a) => <ToggleGroupItem key={a} value={a} className="h-7 px-2.5 text-[12px] capitalize">{a}</ToggleGroupItem>)}
                  </ToggleGroup>
                ) : e.link ? (
                  <Button size="xs" variant="pill" className="rounded-full px-3 active:scale-[0.97]" onClick={() => client.send({ type: "open", target: href(e.link!) })}><Video /> Join</Button>
                ) : e.place && e.leave_by ? (
                  <Button size="xs" variant="secondary" className="rounded-full px-3 active:scale-[0.97]" onClick={() => client.send({ type: "open", target: `https://maps.apple.com/?daddr=${encodeURIComponent(e.place!)}` })}><Car /> Directions</Button>
                ) : null}
              </RowActions>
            </div>
          </PressRow>
        </motion.div>
      )}
    </AnimatePresence>
  )
}

/** A still of the native menu-bar item: the next event in the bar, today's list beneath it. Rendered for review only. */
export function MenuBarStill() {
  const client = useClient()
  const { calendar } = useRemyState()
  const { event: e, now } = useNextEvent()
  const today = (calendar?.events ?? []).filter((x) => !x.all_day && x.end > now && new Date(x.start).toDateString() === new Date(now).toDateString()).sort((a, b) => a.start - b.start)
  const minutes = e ? Math.ceil((e.start - now) / 60_000) : 0
  const bar = e ? `${e.title.length > 22 ? e.title.slice(0, 21) + "…" : e.title} · ${minutes <= 0 ? "now" : minutes < 60 ? `in ${minutes} m` : timeOf(e.start)}` : ""
  return (
    <div className="min-h-dvh bg-[linear-gradient(160deg,#9db4d6,#cdb9d9_55%,#e7c9b8)] p-0 font-sans">
      <div className="flex h-7 items-center gap-4 bg-white/45 px-4 text-[13px] font-medium text-black/85 backdrop-blur-2xl">
        <span className="font-semibold">Remy</span><span className="font-normal">File</span><span className="font-normal">Edit</span><span className="font-normal">View</span>
        <span className="ml-auto flex items-center gap-4 font-normal">
          {e && <span className="flex items-center gap-1.5 rounded-[5px] bg-black/12 px-2 py-px tabular"><span className="size-1.5 rounded-full bg-[#507EEC]" />{bar}</span>}
          <span>{new Date(now).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" })}</span><span className="tabular">{new Date(now).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })}</span>
        </span>
      </div>
      <div className="flex justify-end pr-[150px]">
        <div className="mt-1.5 w-[300px] rounded-[12px] border border-black/10 bg-white/80 p-1.5 text-[13px] text-black/85 shadow-[0_12px_40px_rgb(0_0_0/0.22)] backdrop-blur-2xl dark:text-black/85">
          {e && (
            <div className="rounded-[8px] px-2.5 py-2">
              <p className="text-[12px] text-black/50 tabular">{minutes <= 0 ? "Now" : minutes < 60 ? `In ${minutes} min` : timeOf(e.start)} · {timeOf(e.start)} – {timeOf(e.end)}</p>
              <p className="mt-0.5 font-semibold">{e.title}</p>
              {e.link && <button onClick={() => client.send({ type: "open", target: e.link! })} className="mt-2 flex h-7 w-full items-center justify-center gap-1.5 rounded-[7px] bg-[#507EEC] text-[12.5px] font-medium text-white"><Video className="size-3.5" />Join<span className="ml-1 rounded bg-white/20 px-1 text-[11px]">↩</span></button>}
            </div>
          )}
          <div className="my-1 h-px bg-black/10" />
          <ul>
            {today.slice(e ? 1 : 0, 6).map((x) => (
              <li key={x.id} className="flex items-center gap-2 rounded-[6px] px-2.5 py-1 hover:bg-black/5">
                <span className="w-[62px] shrink-0 text-[12px] text-black/50 tabular">{timeOf(x.start)}</span>
                <span className="truncate">{x.title}</span>
              </li>
            ))}
          </ul>
          <div className="my-1 h-px bg-black/10" />
          <p className="px-2.5 py-1 text-black/60">Open Remy</p>
        </div>
      </div>
    </div>
  )
}

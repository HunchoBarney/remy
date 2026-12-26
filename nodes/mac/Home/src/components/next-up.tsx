import { useEffect, useEffectEvent, useRef, useState } from "react"
import { motion } from "motion/react"
import { AnimatePresence } from "@/components/in-place"
import { Car, MapPin, Video } from "lucide-react"
import { Rolling } from "@/components/number"
import { Button } from "@/components/ui/button"
import { HoverCard, HoverCardContent, HoverCardTrigger } from "@/components/ui/hover-card"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import type { CalEvent } from "@/bridge/types"
import { drivable, leaveFor } from "@/lib/day-strip"
import { ago, atTime, clock as timeOf, leaveTime, whenOf, whenRange } from "@/lib/format"
import { clock } from "@/lib/clock"
import { href, NEXT_LOOKAHEAD, todaySchedule } from "@/lib/calendar-adapt"
import { cn } from "@/lib/utils"
import { useClient, useRemyState } from "@/state"
import { AppLogo } from "./app-logo"
import { useNamedGuests } from "./contact-search"
import { Attendees } from "./evidence"
import { eventInvite, oldRsvp } from "@/lib/invite"
import { InviteAnswer } from "./invite-answer"
import { logoOf, People } from "./person"
import { PressRow, RowActions } from "./press-row"

export { drivable, leaveFor }

/** The event that matters next: the one in progress, else the first one still to start today. */
export function useNextEvent() {
  const client = useClient()
  const state = useRemyState()
  const [now, setNow] = useState(clock())
  useEffect(() => {
    const tick = () => {
      const time = clock()
      setNow(time)
      const { calendar, connection } = client.state
      if (calendar && calendar.from !== new Date(time).setHours(0, 0, 0, 0)) client.refreshCalendar()
      else if (calendar && connection === "online" && document.visibilityState === "visible") client.loadCalendar(calendar.from, calendar.to, true, false, true)
    }
    tick()
    const timer = setInterval(tick, 15_000)
    window.addEventListener("focus", tick)
    return () => { clearInterval(timer); window.removeEventListener("focus", tick) }
  }, [client])
  return todaySchedule(state, now)
}

const MIN = 60_000
/** How long before an event (or before leaving for it) Next up opens into its card. */
const SOON = 15 * MIN
/** How long after its last check an event still counts as checked with the link lost. */
const CHECKED_FOR = 5 * MIN
/** Travel is asked for an event starting within this long, then again every 5 minutes for traffic. */
const TRAVEL_AHEAD = NEXT_LOOKAHEAD
const TRAVEL_EVERY = 5 * MIN

/** When to leave for the event, from the Mac's drive time; a calendar's own leave-by stands in until it answers. */
export function useLeave(e: CalEvent | undefined, now: number) {
  const client = useClient()
  const { travel, stale } = useRemyState()
  const ask = stale.calendar === undefined && e && !e.all_day && drivable(e.place) && e.start > now && e.start - now < TRAVEL_AHEAD ? e : undefined
  const refresh = useEffectEvent(() => { if (ask) client.loadTravel(ask) })
  const eligible = Boolean(ask)
  useEffect(() => {
    if (!eligible) return
    refresh()
    const timer = setInterval(() => refresh(), TRAVEL_EVERY)
    return () => clearInterval(timer)
  }, [client, eligible, ask?.id, ask?.place, ask?.start])
  return e ? leaveFor(e, travel[e.id], now) : undefined
}

function Starts({ e, now, leave }: { e: CalEvent; now: number; leave?: number }) {
  if (leave !== undefined && e.start > now) {
    const go = Math.ceil((leave - now) / MIN)
    if (go <= 0) return <span className="text-coral">Leave now</span>
    if (go < 60) return <span className="text-blue">Leave in <Rolling value={go} /> min</span>
  }
  const minutes = Math.ceil((e.start - now) / MIN)
  if (minutes <= 0) return <span className="text-coral">Now</span>
  if (minutes >= 60) return <span>{whenOf(e.start, now)}</span>
  return <span className="text-blue">in <Rolling value={minutes} /> min</span>
}

/** A guest's first name; a calendar that knows only an address gives "Priya" for priya.shah@example.com. */
const firstName = (name: string) => {
  if (!name.includes("@")) return name.split(/\s+/)[0] || name
  return /^[a-z]{2,}(?=[._@-])/i.exec(name)?.[0].replace(/^./, (c) => c.toUpperCase()) ?? name
}

/** "Priya, Sam and 3 others": the people on the invite besides him, by first name. */
export function withWhom(people: { name: string }[]) {
  const first = people.map((p) => firstName(p.name))
  if (first.length <= 2) return first.join(" and ")
  const rest = first.length - 2
  return `${first[0]}, ${first[1]} and ${rest} ${rest === 1 ? "other" : "others"}`
}

/** Home's next event: when to leave or join, who's in it, the last thread with them, and the one action it needs. */
export function NextUp() {
  const next = useNextEvent()
  return <NextEvent next={next} />
}

/** With `hours`, the hours right below already say what and when, so it is named here only when there is a time to leave. */
export function NextEvent({ next, hours }: { next: ReturnType<typeof useNextEvent>; hours?: boolean }) {
  const client = useClient()
  const { calendar, connection, features, paused, stale, errors, travel: drives } = useRemyState()
  const { event: e, now, color } = next
  // What was checked since Remy opened stands while a refresh runs, and for five minutes after the link is lost, so its card doesn't fold away and back.
  const key = e && `${e.id} ${e.start} ${e.place ?? ""}`
  const checked = useRef<string>(undefined)
  const lapsed = connection !== "online" && now - (calendar?.checkedAt ?? 0) >= CHECKED_FOR
  useEffect(() => { if (next.ready) checked.current = key; else if (lapsed) checked.current = undefined }, [next.ready, key, lapsed])
  const ready = next.ready || (key !== undefined && checked.current === key && stale.calendar === undefined && !errors["load-calendar"] && !lapsed)
  const travel = useLeave(e, now)
  const leave = ready ? travel : undefined
  const invite = e && eventInvite(e, features)
  const others = useNamedGuests(e?.attendees?.filter((p) => !p.you) ?? [])
  // The card has its full height before the check, with what isn't sure yet left out or resting, so the hours below never move for it.
  const soon = e && (e.start - now <= SOON || (travel !== undefined && travel.at - now <= SOON))
  const place = e && drivable(e.place) ? e.place!.trim() : undefined
  const below = hours && !travel
  const answer = e && drives[e.id], answered = answer && answer.place === e.place && answer.start === e.start
  const drive = place && e && e.start > now && !leave
    ? paused ? "Drive time can't load while Remy is paused" : connection === "offline" ? "Drive time can't load while offline"
    : errors["load-calendar"] || (ready && answered) ? "Couldn't work out the drive" : "Checking the drive" : undefined
  const unchecked = ready ? "" : ", not checked yet"
  const leaveLine = e && leave ? `Leave by ${leaveTime(leave.at, now)} for ${e.title}${leave.minutes ? ` (${leave.minutes} min)` : ""}` : undefined
  return (
    <AnimatePresence initial={false} mode="popLayout">
      {e && !soon && !below && (
        <motion.div key={`next-${e.id}`} initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ type: "spring", duration: 0.4, bounce: 0 }} className="mb-1">
          <PressRow label={leaveLine ? `${leaveLine}, ${atTime(e.start, now)}` : `Next: ${e.title} ${atTime(e.start, now)}${place ? `, ${place}` : ""}`} detail={{ kind: "event", id: e.id }} className="flex-col items-stretch gap-0 px-2 py-1 text-small">
            <span className="flex w-full items-center gap-2">
              <span className="shrink-0 text-muted-foreground">Next</span>
              <span className="h-3 w-[3px] shrink-0 rounded-full" style={{ background: color }} aria-hidden />
              <span className="min-w-0 truncate font-medium">{e.title}</span>
              <span className="ml-auto shrink-0 text-muted-foreground tabular">{whenOf(e.start, now)}</span>
            </span>
            {leave ? (
              <span className="flex w-full min-w-0 items-center gap-1 pl-[42px] text-small text-event-blue-strong"><Car className="size-3 shrink-0" aria-hidden /><span className="truncate">Leave by <span className="font-medium tabular">{whenOf(leave.at, now)}</span>{leave.travel && <span className="text-muted-foreground"> · {leave.travel}</span>}</span></span>
            ) : place && (
              <span className="flex w-full min-w-0 items-center gap-1 pl-[42px] text-small text-muted-foreground"><MapPin className="size-3 shrink-0" aria-hidden /><span className="truncate">{place}</span></span>
            )}
          </PressRow>
        </motion.div>
      )}
      {e && soon && (
        <motion.div key={e.id} initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ type: "spring", duration: 0.4, bounce: 0 }} className="mb-3">
          <PressRow label={leaveLine ? `${leaveLine}, ${atTime(e.start, now)}` : `${e.title} ${atTime(e.start, now)}${unchecked}`} detail={{ kind: "event", id: e.id }} className="flex-col gap-0 border bg-card p-3 shadow-[0_1px_2px_rgb(0_0_0/0.04)] hover:border-[var(--border-strong)] hover:bg-card">
            <p className="flex h-lh w-full items-center gap-1.5 text-small font-medium tabular">
              {ready ? <Starts e={e} now={now} leave={leave?.at} /> : e.start > now && <span className="font-normal text-muted-foreground">Next</span>}
              {(ready || e.start > now) && <span className="font-normal text-faint">·</span>}
              <span className="font-normal text-muted-foreground">{whenRange(e.start, e.end, now)}</span>
            </p>
            <p className="mt-1 flex w-full items-center gap-2 text-body font-medium"><span className="h-3.5 w-[3px] shrink-0 rounded-full" style={{ background: color }} aria-hidden /><span className="truncate">{e.title}</span></p>
            {leave && (
              <p className="mt-1.5 flex w-full items-center gap-1.5 text-small text-event-blue-strong"><Car className="size-3.5 shrink-0" aria-hidden /><span className="truncate">Leave by <span className="font-medium tabular">{whenOf(leave.at, now)}</span>{leave.travel && <span className="text-muted-foreground"> · {leave.travel}</span>}</span></p>
            )}
            {drive && <p className="mt-1.5 flex w-full items-center gap-1.5 text-small text-muted-foreground"><Car className="size-3.5 shrink-0" aria-hidden /><span className="truncate">{drive}</span></p>}
            {place && (
              <p className={cn("flex w-full min-w-0 items-center gap-1.5 text-small text-muted-foreground", leave || drive ? "mt-0.5" : "mt-1.5")}><MapPin className="size-3.5 shrink-0" aria-hidden /><span className="truncate">{place}</span></p>
            )}
            {e.prep?.length ? (
              <ul className="mt-2 w-full space-y-0.5" aria-label="Last threads with them">
                {e.prep.slice(0, 2).map((r) => (
                  <li key={r.title}>
                    <RowActions>
                      <button onClick={() => client.send({ type: "open", target: r.url ?? r.app })} className="-mx-1 flex w-[calc(100%+8px)] min-w-0 items-center gap-2 rounded-md px-1 py-0.5 text-left text-small text-muted-foreground transition-colors hover:bg-muted hover:text-foreground">
                        <AppLogo src={logoOf(r.app)} name={r.app} className="size-3.5 rounded-[3px]" />
                        <span className="min-w-0 truncate">{r.title}</span>
                        {r.at ? <span className="ml-auto shrink-0 text-small text-faint tabular">{ago(r.at, now)}</span> : null}
                      </button>
                    </RowActions>
                  </li>
                ))}
              </ul>
            ) : null}
            {invite && <div inert={!ready} className={cn("w-full transition-opacity", !ready && "opacity-50")}><RowActions className="mt-2.5 w-full"><InviteAnswer invite={invite} status={e.answer?.status} /></RowActions></div>}
            <div inert={!ready} className={cn("mt-2.5 flex w-full min-w-0 items-center gap-2 transition-opacity", !ready && "opacity-50")}>
              {others.length > 0 && (
                <RowActions className="min-w-0 shrink">
                  <HoverCard openDelay={250} closeDelay={80}>
                    <HoverCardTrigger asChild>
                      <button aria-label={`With ${withWhom(others)}`} className="flex min-w-0 items-center gap-1.5 rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring/50">
                        <People people={others} max={3} />
                        <span className="min-w-0 truncate text-small text-muted-foreground">{withWhom(others)}</span>
                      </button>
                    </HoverCardTrigger>
                    <HoverCardContent align="start" className="w-64 p-3"><Attendees people={e.attendees!} /></HoverCardContent>
                  </HoverCard>
                </RowActions>
              )}
              <RowActions className="ml-auto shrink-0">
                {oldRsvp(e, features) ? (
                  <ToggleGroup type="single" size="sm" variant="outline" spacing={0} value="" onValueChange={(v) => v && client.send({ type: "event.rsvp", event: e.id, answer: v as "yes" | "no" | "maybe" }, `rsvp-${e.id}`)} aria-label="Going?">
                    {(["yes", "maybe", "no"] as const).map((a) => <ToggleGroupItem key={a} value={a} className="px-2.5 capitalize">{a}</ToggleGroupItem>)}
                  </ToggleGroup>
                ) : e.link ? (
                  <Button size="xs" className="rounded-full px-3" onClick={() => client.send({ type: "open", target: href(e.link!) })}><Video /> Join</Button>
                ) : place ? (
                  <Button size="xs" variant="secondary" className="rounded-full px-3" onClick={() => client.send({ type: "open", target: `https://maps.apple.com/?daddr=${encodeURIComponent(place)}` })}><Car /> Directions</Button>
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
  const bar = e ? `${e.title.length > 22 ? e.title.slice(0, 21) + "…" : e.title} · ${minutes <= 0 ? "now" : minutes < 60 ? `in ${minutes} m` : whenOf(e.start, now)}` : ""
  return (
    <div className="min-h-dvh bg-[linear-gradient(160deg,#9db4d6,#cdb9d9_55%,#e7c9b8)] p-0 font-sans">
      <div className="flex h-7 items-center gap-4 bg-white/45 px-4 text-body font-medium text-black/85 backdrop-blur-2xl">
        <span className="font-semibold">Remy</span><span className="font-normal">File</span><span className="font-normal">Edit</span><span className="font-normal">View</span>
        <span className="ml-auto flex items-center gap-4 font-normal">
          {e && <span className="flex items-center gap-1.5 rounded-[5px] bg-black/12 px-2 py-px tabular"><span className="size-1.5 rounded-full bg-[#507EEC]" />{bar}</span>}
          <span>{new Date(now).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" })}</span><span className="tabular">{new Date(now).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })}</span>
        </span>
      </div>
      <div className="flex justify-end pr-[150px]">
        <div className="mt-1.5 w-[300px] rounded-[12px] border border-black/10 bg-white/80 p-1.5 text-body text-black/85 shadow-[0_12px_40px_rgb(0_0_0/0.22)] backdrop-blur-2xl dark:text-black/85">
          {e && (
            <div className="rounded-[8px] px-2.5 py-2">
              <p className="text-small text-black/50 tabular">{minutes <= 0 ? "Now" : minutes < 60 ? `In ${minutes} min` : whenOf(e.start, now)} · {whenRange(e.start, e.end, now)}</p>
              <p className="mt-0.5 font-semibold">{e.title}</p>
              {e.link && <button onClick={() => client.send({ type: "open", target: e.link! })} className="mt-2 flex h-7 w-full items-center justify-center gap-1.5 rounded-[7px] bg-[#507EEC] text-small font-medium text-white"><Video className="size-3.5" />Join<span className="ml-1 rounded bg-white/20 px-1 text-small">↩</span></button>}
            </div>
          )}
          <div className="my-1 h-px bg-black/10" />
          <ul>
            {today.filter((x) => x.id !== e?.id).slice(0, 6).map((x) => (
              <li key={x.id} className="flex items-center gap-2 rounded-[6px] px-2.5 py-1 hover:bg-black/5">
                <span className="w-[62px] shrink-0 text-small text-black/50 tabular">{timeOf(x.start)}</span>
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

import { Fragment, useLayoutEffect, useRef, useState, type Ref } from "react"
import { ArrowUpRight, CircleDot, Mail, MessageCircle, SquarePen, X, type LucideIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"
import type { About, Thread, Work } from "@/work/model"
import { useClient } from "@/state"
import { useEntries, useRun, useWork } from "@/work/store"
import { Ask, typed, useBoxWords } from "./ask"
import { agentOf, Face, useToday } from "./bits"
import { areaInfo } from "./nav"
import { threadPlace, usePlace, type Place, type Route } from "./route"
import { useStopThread } from "./stop"
import { useBeside } from "./talk"
import { Line, Moment, onlyRemy, shown, Working } from "./thread"

const icons: Record<About["kind"], LucideIcon> = { mail: Mail, thread: MessageCircle, issue: CircleDot, agent: MessageCircle, event: MessageCircle, area: MessageCircle }
const offers: Record<About["kind"], string[]> = {
  mail: ["Draft a reply", "Put the date in my calendar", "Make it a to-do"],
  thread: ["Catch me up on this", "What’s left?"],
  issue: ["Split it up", "Start on it"],
  agent: ["What did you get done today?", "Only on weekdays"],
  event: ["Move it to tomorrow", "What should I read first?"],
  area: ["Catch me up", "What’s left today?", "Plan tomorrow"],
}

/** What is on screen, so "this" has a meaning. Mail hands its own in. */
export function onScreen(place: Place, work: Work, mail?: Omit<About, "kind">): About | undefined {
  if (place.area === "mail" && mail) return { kind: "mail", ...mail }
  if ((place.page === "chat" || place.page === "changes" || place.page === "pull") && place.id) { const t = work.threads.find((x) => x.id === place.id); return t && { kind: "thread", id: t.id, label: t.title } }
  if ((place.page === "issues" || place.page === "todos") && place.id) { const i = work.issues.find((x) => x.id === place.id); return i && { kind: "issue", id: i.id, label: i.title } }
  if (place.area === "bots" && place.id) { const a = work.agents.find((x) => x.id === place.id); return a && { kind: "agent", id: a.id, label: a.name } }
  return undefined
}

/** `auto`: it opened by itself. */
export type OpenMail = Omit<About, "kind"> & { auto?: boolean }

/** The email Remy is asked about. One that opens by itself while the panel is there doesn't take his words or his chat away, until he turns to it. */
export function useAsked(mail: OpenMail | undefined, panel: boolean): Omit<About, "kind"> | undefined {
  const [asked, setAsked] = useState(mail?.id)
  if (!panel && asked !== mail?.id) setAsked(mail?.id)
  if (!mail || (panel && mail.auto && asked !== mail.id)) return
  const { auto: _, ...about } = mail
  return about
}

/** His latest chat with Remy, the one "Ask Remy" goes on with. A bot's chats stay under Bots, and a helper's are its own. */
export const latestChat = (work: Work) => work.threads.reduce<Thread | undefined>((last, t) => (t.agent === "remy" && !t.project && !t.parent && (!last || t.at > last.at) ? t : last), undefined)

function Talk({ thread, route }: { thread: string; route: Route }) {
  const work = useWork()
  const all = useEntries(thread), entries = shown(all, work)
  const state = work.threads.find((t) => t.id === thread)
  const today = useToday()
  const log = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => { if (log.current) log.current.scrollTop = log.current.scrollHeight }, [all, state?.state])
  return (
    <div ref={log} role="log" aria-label="Remy" className={cn("min-h-0 flex-1 space-y-3 overflow-y-auto px-4 py-2", onlyRemy(state, entries) && "talk-remy")}>
      {entries?.map((e, i) => <Fragment key={e.id}><Moment before={entries[i - 1]?.at} at={e.at} today={today} /><Line entry={e} route={route} lead={i === 0 || entries[i - 1].kind === "you"} /></Fragment>)}
      {(state?.state === "running" || state?.state === "queued") && <Working thread={state} lead={entries?.at(-1)?.kind === "you"} />}
    </div>
  )
}

/** Remy, beside whatever he is looking at, able to act on it. `to` is a bot he picked for it instead, who starts nothing until he has written. */
export function Dock({ ref, route, about, to, close }: { ref?: Ref<HTMLElement>; route: Route; about?: About; to?: string; close: () => void }) {
  const work = useWork()
  const run = useRun()
  const client = useClient()
  const stop = useStopThread()
  const place = usePlace(route)
  const key = (about ? about.kind + ":" + about.id : "area") + (to ? "@" + to : "")
  // Beside something open it is the chat about that, so "this" keeps its meaning; anywhere else, his latest.
  const latest = about ? work.threads.find((t) => t.about?.kind === about.kind && t.about.id === about.id && (!to || t.agent === to))?.id : latestChat(work)?.id
  // The chat it opened on stays, so another one getting a message doesn't swap it under him. Null is a new one, and words he hasn't sent in one bring it back.
  const [held, setHeld] = useState<Record<string, string | null | undefined>>({})
  const chat = held[key] !== undefined ? held[key] : typed(client, "dock:" + key) ? null : latest
  const take = (id: string | null | undefined) => setHeld((h) => ({ ...h, [key]: id }))
  if (held[key] === undefined && chat !== undefined) take(chat)
  const thread = chat ?? undefined
  const shown = work.threads.find((t) => t.id === thread)
  // One of his latest that is handed to a bot is no longer his to go on with here.
  if (!about && shown && shown.agent !== "remy") take(undefined)
  const agent = to ?? "remy"
  const name = agentOf(work, shown?.agent ?? agent)?.name ?? "Remy"
  const Icon = about ? icons[about.kind] : areaInfo(place.area).icon
  useBeside(thread, about, take)
  const box = thread ? "thread:" + thread : "dock:" + key
  const [asking] = useBoxWords(box)
  return (
    <aside ref={ref} aria-label={name} className="mr-3 mb-[calc(var(--notice-room,0px)+12px)] flex w-[332px] shrink-0 flex-col overflow-hidden rounded-card border bg-card/95 shadow-[0_8px_30px_-12px_rgb(0_0_0/0.18)]">
      <header className="flex h-11 shrink-0 items-center gap-2 pr-1.5 pl-3">
        <span className="min-w-0 flex-1 truncate text-body font-semibold">{name}</span>
        {shown && <Button size="icon-xs" variant="ghost" aria-label="Open the conversation" title="Open the conversation" onClick={() => route.go(threadPlace(shown))}><ArrowUpRight /></Button>}
        {thread && <Button size="icon-xs" variant="ghost" aria-label="New chat" title="New chat" onClick={() => take(null)}><SquarePen /></Button>}
        <Button size="icon-xs" variant="ghost" aria-label="Close" onClick={close}><X /></Button>
      </header>
      <p className="mx-3 mb-1 flex h-7 items-center gap-2 rounded-lg bg-muted/70 px-2 text-small text-muted-foreground">
        {about?.kind === "agent" ? <Face agent={agentOf(work, about.id)} size={16} /> : <Icon className="size-3.5 shrink-0" />}<span className="truncate">{about?.label ?? areaInfo(place.area).label}</span>
      </p>
      {thread ? <Talk key={thread} thread={thread} route={route} /> : (
        <div className="flex min-h-0 flex-1 flex-col items-start justify-end gap-1 overflow-y-auto px-3 pb-2">
          {!to && !asking.trim() && offers[about?.kind ?? "area"].map((o) => <Button key={o} size="sm" variant="ghost" className="h-auto min-h-7 max-w-full rounded-full py-1 text-left font-normal whitespace-normal" onClick={async () => { const a = await run({ type: "thread.start", text: o, agent: "remy", about }); if (a?.id) take(a.id) }}>{o}</Button>)}
        </div>
      )}
      <div className="shrink-0 p-2.5 pt-1"><Ask key={box} place={box} thread={thread} agent={agent} silent={Boolean(to && !thread)} running={shown?.state === "running" || shown?.state === "queued"} onStop={() => { if (thread) void stop(thread) }} about={about ?? { kind: "area", id: place.area, label: areaInfo(place.area).label }} autoFocus placeholder={to && !thread ? "What should " + name + " do with this?" : about ? "Ask or change this" : "Ask Remy"} onStarted={(t) => take(t.id)} /></div>
    </aside>
  )
}

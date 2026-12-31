import { useState } from "react"
import { useWords } from "@/hooks/use-words"
import { CalendarClock, CalendarDays, Code, Folder, Mail, MonitorSmartphone, Pause, Play, Plus, Search, Sparkles, Square, X, Zap } from "lucide-react"
import { DetailCard } from "@/components/detail-card"
import { Button } from "@/components/ui/button"
import { NewButton } from "@/components/new-button"
import { TextShimmer } from "@/components/ui/text-shimmer"
import { sendDraft, type Draft } from "@/lib/draft"
import { ago, clock as timeOf, dayLabel, whenOf } from "@/lib/format"
import { dayWords, every, nextAt, scheduleWords, weekdays } from "@/lib/schedule"
import { room } from "@/lib/room"
import { cn } from "@/lib/utils"
import { useClient, useRemyState } from "@/state"
import { Confirm } from "@/views/settings"
import { roleOf } from "@/work/agents"
import { botMac } from "@/work/from-core"
import { ConnectPlan } from "./subscription"
import { atWork, childrenOf, closed, live, type Access, type Agent, type AgentKind, type Did, type NewAgent, type Schedule, type ScheduledRun, type Thread, type Work } from "@/work/model"
import { useRun, useWork } from "@/work/store"
import { Ask, useBoxWords } from "./ask"
import { agentOf, AppMark, Dot, Face, Since, Pick, stateWords, statusOf, useMinute } from "./bits"
import { draftBot, isMail, mentionsSchedule } from "./bot-draft"
import { Lately } from "./bots-lately"
import { Words } from "./code/issue-card"
import { DidRow } from "./did"
import { PullIcon } from "./pane"
import { useRequestRows } from "./request-row"
import { addDevice, issuePlace, useAreaPlace, type Place, type Route } from "./route"
import { Older, Side, SideItem } from "./side"
import { useStopThread } from "./stop"
import { ThreadView } from "./thread"
import { UsersRound } from "lucide-react"
import { Unsaved } from "@/components/unsaved"

const wide = room(720, 820)

/** What an agent is on right now: the thread that is live, or nothing. */
export function nowOf(work: Work, agent: Agent) {
  const threads = work.threads.filter((t) => t.agent === agent.id && live(t.state)).sort((a, b) => Number(b.state === "needs_you") - Number(a.state === "needs_you") || b.at - a.at)
  return { thread: threads[0], more: threads.length - 1 }
}
/** Whether bots start at their times at all. Where they don't, no time is promised. */
const useSchedules = () => useRemyState().features.includes("bots.schedule")
const botBlock = (work: Work, agent: Agent) => work.subscription && (work.subscription.problem ?? (agent.kind !== "code" || !agent.runner_id ? "Create a coding bot with a project on your connected Mac. Server bots aren’t supported."
    : !work.subscription.macs.includes(agent.runner_id) ? "Reconnect ChatGPT on this bot’s Mac."
    : !botMac(work, agent.project, agent) ? "Open this project’s folder in Create on this bot’s Mac." : undefined))
const scheduledAt = (agent: Agent, now: number, on: boolean, blocked?: string) =>
  on && !agent.paused && agent.schedule && !blocked ? nextAt(agent.schedule, now) : undefined

function idleLine(work: Work, agent: Agent, now: number, on: boolean) {
  if (agent.paused) return "Paused"
  const next = scheduledAt(agent, now, on, botBlock(work, agent))
  return next ? "Scheduled " + (dayLabel(next, now) === "Today" ? "at " : dayLabel(next, now).toLowerCase() + " at ") + timeOf(next) : "Idle"
}

/** In a conversation, the bot it is with. */
const botHere = (work: Work, place: Place) => (place.page === "chat" ? work.threads.find((t) => t.id === place.id)?.agent : place.id)
/** New bot's card, over the bot he was on. */
export const newBot = (work: Work, route: Route): Place => ({ area: "bots", page: "new", id: botHere(work, route.last("bots")) })

export function BotsSide({ route }: { route: Route }) {
  const work = useWork()
  const now = useMinute()
  const on = useSchedules()
  const place = useAreaPlace(route, "bots")
  const here = botHere(work, place)
  return (
    <Side label="Bots">
      {!work.subscription?.problem && <NewButton label="New bot" className="mb-2" onClick={() => route.go(newBot(work, route))} />}
      <SideItem icon={UsersRound} label="Everyone" current={!here} onClick={() => route.go({ area: "bots" })} />
      <ul className="mt-2 space-y-px">
        {work.agents.map((a) => {
          const { thread } = nowOf(work, a)
          return (
            <li key={a.id}>
              <button onClick={() => route.go({ area: "bots", id: a.id })} aria-current={here === a.id ? "page" : undefined} className="relative flex w-full items-center gap-2.5 rounded-xl px-2.5 py-1.5 text-left outline-none transition-colors hover:bg-sidebar-accent/60 focus-visible:ring-2 focus-visible:ring-ring/60">
                {here === a.id && <span className="nav-pill absolute inset-0 rounded-xl bg-sidebar-accent" />}
                <Face agent={a} size={32} state={thread?.state} className="relative" />
                <span className="relative min-w-0 flex-1"><span className="block truncate text-body font-medium">{a.name}</span><span className="block truncate text-small text-sidebar-foreground/60">{thread ? thread.step ?? thread.title : idleLine(work, a, now, on)}</span></span>
              </button>
            </li>
          )
        })}
      </ul>
    </Side>
  )
}

function Everyone({ route }: { route: Route }) {
  const work = useWork()
  const now = useMinute()
  const on = useSchedules()
  const coming = work.agents.flatMap((agent) => { const at = scheduledAt(agent, now, on, botBlock(work, agent)); return at ? [{ agent, at }] : [] }).sort((a, b) => a.at - b.at)
  const finished = work.threads.filter((t) => t.state && !live(t.state)).sort((a, b) => b.at - a.at).slice(0, 6)
  return (
    <div ref={wide} className="group/wide h-full overflow-y-auto px-6 pb-10">
      <div className="mx-auto grid max-w-[1080px] gap-x-8 gap-y-8 group-data-[room~=820]/wide:grid-cols-[minmax(0,1fr)_320px]">
        <div className="min-w-0"><ul aria-label="Everyone">
          {work.agents.map((a) => {
            const { thread, more } = nowOf(work, a)
            const kids = thread ? childrenOf(work, thread.id).filter((c) => live(c.state)) : []
            return (
              <li key={a.id} className="group flex items-start gap-4 border-b py-4 first:pt-1 last:border-0">
                <button onClick={() => route.go({ area: "bots", id: a.id })} aria-label={a.name} className="rounded-2xl outline-none transition-transform hover:-translate-y-0.5 focus-visible:ring-2 focus-visible:ring-ring/50"><Face agent={a} size={56} className={thread && atWork(work, thread) ? "face-work" : undefined} /></button>
                <div className="min-w-0 flex-1">
                  <div className="flex items-baseline gap-2">
                    <button onClick={() => route.go({ area: "bots", id: a.id })} className="rounded text-lead font-semibold underline-offset-2 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/50">{a.name}</button>
                    <span className="min-w-0 truncate text-small text-muted-foreground">{a.role}</span>
                  </div>
                  {thread ? (
                    <button onClick={() => route.open(thread)} className="mt-1 -ml-2 flex w-[calc(100%+8px)] items-center gap-2 rounded-lg px-2 py-1 text-left outline-none hover:bg-muted/70 focus-visible:ring-2 focus-visible:ring-ring/50">
                      <Dot state={thread.state!} /><span className="min-w-0 truncate text-body font-medium">{thread.title}</span>
                      <span className="min-w-0 flex-1 truncate text-small text-muted-foreground">{statusOf(thread)}</span>
                      {kids.length > 0 && <span className="flex -space-x-1.5">{kids.map((k) => <Face key={k.id} agent={agentOf(work, k.agent)} size={18} />)}</span>}
                      {thread.started_at && <Since from={thread.started_at} step={thread.step} />}
                    </button>
                  ) : <p className="mt-1 text-body text-muted-foreground">{idleLine(work, a, now, on)}</p>}
                  {more > 0 && <p className="mt-0.5 text-small text-muted-foreground">and {more} more</p>}
                </div>
              </li>
            )
          })}
        </ul>
        {finished.length > 0 && <section aria-label="Finished" className="mt-6">
          <h3 className="mb-1 text-small font-semibold">Finished</h3>
          {finished.map((t) => (
            <button key={t.id} onClick={() => route.open(t)} className="-mx-2 flex h-9 w-[calc(100%+16px)] items-center gap-2.5 rounded-row px-2 text-left text-body outline-none hover:bg-muted/70 focus-visible:ring-2 focus-visible:ring-ring/50">
              <Face agent={agentOf(work, t.agent)} size={22} />
              <span className="min-w-0 truncate font-medium">{t.title}</span>
              <span className="min-w-0 flex-1 truncate text-small text-muted-foreground">{t.state === "done" ? cameOf(t, []) : statusOf(t)}</span>
              {t.pull && <span className="flex shrink-0 items-center gap-1 text-small text-muted-foreground tabular"><PullIcon pull={t.pull} />#{t.pull.number}</span>}
              {t.state !== "done" && <Dot state={t.state!} />}
              <span className="shrink-0 text-small text-faint tabular">{ago(t.at, now)}</span>
            </button>
          ))}
        </section>}</div>
        <div className="space-y-6">
        {coming.length > 0 && <section aria-label="On the schedule">
          <h3 className="mb-1 px-2 text-small font-semibold">On the schedule</h3>
          {coming.map(({ agent, at }) => {
            const day = dayLabel(at, now)
            return (
              <button key={agent.id} onClick={() => route.go({ area: "bots", id: agent.id })} className="flex h-9 w-full items-center gap-2.5 rounded-row px-2 text-left text-body outline-none hover:bg-muted/70 focus-visible:ring-2 focus-visible:ring-ring/50">
                <Face agent={agent} size={22} />
                <span className="min-w-0 flex-1 truncate">
                  <span className="font-medium">{agent.name}</span>
                  {agent.asks && <span className="text-small text-muted-foreground"> Asks before running</span>}
                </span>
                <time dateTime={new Date(at).toISOString()} className="shrink-0 text-right text-small leading-4 text-faint tabular">
                  {day === "Today" ? timeOf(at) : day}
                  {day !== "Today" && <span className="block">{timeOf(at)}</span>}
                </time>
              </button>
            )
          })}
        </section>}
        <Lately did={work.did} route={route} />
        </div>
      </div>
    </div>
  )
}

const accessChoices = [{ value: "act", label: "Read and act" }, { value: "read", label: "Read only" }, { value: "", label: "No access" }]
function Accounts({ agent }: { agent: Agent }) {
  const work = useWork()
  const run = useRun()
  const mine = work.connections.filter((c) => c.allowed[agent.id])
  const others = work.connections.filter((c) => !c.allowed[agent.id])
  return (
    <section aria-label="App accounts">
      <h3 className="mb-1 flex h-6 items-center justify-between text-small font-semibold">App accounts
        {others.length > 0 && <Pick label="Let it use" align="end" choices={others.map((c) => ({ value: c.id, label: c.app, icon: <AppMark slug={c.slug} />, hint: c.account }))} onPick={(id) => void run({ type: "connection.allow", connection: id, agent: agent.id, access: "read" })}><Button size="icon-xs" variant="ghost" aria-label="Add an account"><Plus /></Button></Pick>}
      </h3>
      {mine.map((c) => (
        <div key={c.id} className="flex h-10 items-center gap-2.5">
          <AppMark slug={c.slug} className="size-[18px]" />
          <span className="min-w-0 flex-1 leading-4"><span className="block truncate text-body">{c.app}</span><span className="block truncate text-small text-muted-foreground">{c.account}</span></span>
          <Pick label="Access" align="end" value={c.allowed[agent.id]} choices={accessChoices} onPick={(v) => void run({ type: "connection.allow", connection: c.id, agent: agent.id, access: (v || undefined) as Access | undefined })}><Button size="xs" variant="ghost" className="text-muted-foreground">{c.allowed[agent.id] === "act" ? "Read and act" : "Read only"}</Button></Pick>
        </div>
      ))}
      {!mine.length && <p className="text-body text-muted-foreground">No apps added</p>}
    </section>
  )
}

const asking = [{ value: "always", label: "Every run" }, { value: "scheduled", label: "Scheduled runs" }, { value: "", label: "Never" }]
const changing = [{ value: "", label: "Allowed" }, { value: "no", label: "Never" }]
const seeing = [{ value: "all", label: "Everything" }, { value: "titles", label: "Titles and times" }]
function Limits({ agent }: { agent: Agent }) {
  const run = useRun()
  const set = (patch: Partial<Omit<Agent, "id">>) => void run({ type: "agent.update", agent: agent.id, patch })
  const rows = [
    { label: "Ask before it runs", value: agent.asks ?? "", choices: asking.filter((c) => c.value !== "scheduled" || agent.schedule || agent.asks === "scheduled"), pick: (v: string) => set({ asks: (v || undefined) as Agent["asks"] }) },
    { label: "Changes", value: agent.read_only ? "no" : "", choices: changing, pick: (v: string) => set({ read_only: v === "no" }) },
    ...(agent.sees ? [{ label: "To-dos and events", value: agent.sees as string, choices: seeing, pick: (v: string) => set({ sees: v as Agent["sees"] }) }] : []),
  ]
  return (
    <section aria-label="Limits">
      <h3 className="mb-1 text-small font-semibold">Limits</h3>
      {rows.map(({ label, value, choices, pick }) => (
        <div key={label} className="flex h-8 items-center gap-2.5">
          <span className="min-w-0 flex-1 truncate text-body">{label}</span>
          <Pick label={label} align="end" value={value} choices={choices} onPick={pick}><Button size="xs" variant="ghost" className="text-muted-foreground">{choices.find((c) => c.value === value)?.label}</Button></Pick>
        </div>
      ))}
    </section>
  )
}

/** What he typed and what he started from, until it is saved. One that changed elsewhere meanwhile is shown to him before his can replace it. */
function useTyped(place: string, value: string, save: (text: string, was: string) => Promise<boolean>) {
  const { words } = useClient()
  const [edit, setEdit] = useWords<Draft>(place)
  const saving = Boolean(edit?.sending)
  const [writing, setWriting] = useState(false)
  // While it is on its way `value` is already his.
  const changed = Boolean(edit) && !saving && value !== edit!.was && value !== edit!.text.trim()
  return {
    text: edit?.text ?? value,
    changed,
    saving,
    /** Left here from before, and the bot doesn't have it. */
    left: Boolean(edit) && !saving && !changed && !writing && edit!.text.trim() !== value,
    focus: () => setWriting(true),
    blur: () => setWriting(false),
    type: (text: string) => setEdit({ text, was: edit?.was ?? value }),
    drop: () => setEdit(undefined),
    save: (replace = false) => {
      if (!edit || saving || changed && !replace) return
      const text = edit.text.trim()
      if (!text || text === value || text === edit.was) return setEdit(undefined)
      const was = replace ? value : edit.was
      sendDraft(words, place, { text: edit.text, was }, save(text, was))
    },
  }
}
function Elsewhere({ now, onReplace, onDrop }: { now: string; onReplace: () => void; onDrop: () => void }) {
  return (
    <div className="space-y-1.5 text-small">
      <p role="status" className="text-muted-foreground wrap-anywhere">Changed somewhere else. It now says: “{now}”</p>
      <span className="flex gap-1.5"><Button size="xs" className="rounded-full px-3" onClick={onReplace}>Replace it</Button><Button size="xs" variant="ghost" className="rounded-full px-3" onClick={onDrop}>Keep that</Button></span>
    </div>
  )
}

function Instructions({ agent }: { agent: Agent }) {
  const run = useRun()
  const typed = useTyped("bot:" + agent.id + ":instructions", agent.instructions, async (instructions, was) => Boolean(await run({ type: "agent.update", agent: agent.id, patch: { instructions }, was: { instructions: was } })))
  return (
    <>
      <textarea aria-label="Instructions" value={typed.text} readOnly={typed.saving} rows={5} onChange={(e) => typed.type(e.target.value)} onFocus={typed.focus} onBlur={() => { typed.blur(); void typed.save() }} onKeyDown={(e) => { if (e.key === "Enter" && e.metaKey) e.currentTarget.blur() }} className="-mx-2 field-sizing-content w-[calc(100%+16px)] resize-none rounded-lg bg-transparent px-2 py-1.5 text-body leading-[19px] outline-none hover:bg-muted/50 focus:bg-muted/70" />
      {typed.changed && <Elsewhere now={agent.instructions} onReplace={() => void typed.save(true)} onDrop={typed.drop} />}
      {typed.left && <Unsaved onSave={() => void typed.save()} onDrop={typed.drop} />}
    </>
  )
}

const clockText = (minute: number) => String(Math.floor(minute / 60)).padStart(2, "0") + ":" + String(minute % 60).padStart(2, "0")
const dayChoices = [undefined, weekdays, [0, 6], [1], [2], [3], [4], [5], [6], [0]]
const outcome: Record<ScheduledRun["state"], string> = { done: "Finished", failed: "Failed", stopped: "Stopped" }

function When({ agent, blocked, last }: { agent: Agent; blocked?: string; last?: ScheduledRun }) {
  const run = useRun()
  const now = useMinute()
  const on = useSchedules()
  const { schedule } = agent
  const set = async (next: Agent["schedule"], was?: Agent["schedule"]) => Boolean(await run({ type: "agent.update", agent: agent.id, patch: { schedule: next }, ...(was && { was: { schedule: was } }) }))
  const time = useTyped("bot:" + agent.id + ":time", schedule ? clockText(schedule.minute) : "", async (text) => {
    const [hour, minute] = text.split(":").map(Number)
    // The time is read by the clock where the schedule was made, so that stays.
    return set({ ...schedule!, minute: hour * 60 + minute }, schedule)
  })
  const days = (value?: number[]) => value?.join() ?? "daily"
  const choices = [
    { value: "", label: "Only when you ask" },
    ...(schedule && !dayChoices.some((d) => days(d) === days(schedule.days)) ? [schedule.days, ...dayChoices] : dayChoices).map((d) => ({ value: days(d), label: dayWords(d) })),
  ]
  const value = schedule ? days(schedule.days) : ""
  const pick = (next: string) => {
    if (next === value) return
    const picked = next === "daily" ? undefined : next.split(",").map(Number)
    void set(!next ? undefined : schedule ? { minute: schedule.minute, time_zone: schedule.time_zone, ...(picked && { days: picked }) } : every(9 * 60, picked))
  }
  const next = scheduledAt(agent, now, on, blocked)
  const day = next && dayLabel(next, now)
  const status = agent.paused ? "Paused, so it won’t run until you resume it."
    : !on ? (schedule && !blocked ? "Bot schedules are off, so it only runs when you ask." : "Bot schedules are off.")
    : !schedule ? undefined
    : blocked ? "Can’t run automatically right now."
    : next && "Next on the schedule: " + (day === "Today" || day === "Tomorrow" ? day.toLowerCase() : "on " + day) + " at " + timeOf(next) + "."
  return (
    <section aria-label="Runs">
      <h3 className="mb-1 text-small font-semibold">Runs</h3>
      <div className="flex h-8 items-center gap-2.5">
        <CalendarClock className="size-4 text-muted-foreground" />
        <span className="min-w-0 flex-1 truncate text-body">When</span>
        {on && <Pick label="When it runs" align="end" value={value} choices={choices} onPick={pick}><Button size="xs" variant="ghost" className="text-muted-foreground">{choices.find((c) => c.value === value)?.label}</Button></Pick>}
        {on && schedule && <input type="time" aria-label="Time" value={time.text} readOnly={time.saving} onChange={(e) => time.type(e.target.value)} onFocus={time.focus} onBlur={() => { time.blur(); void time.save() }} onKeyDown={(e) => { if (e.key === "Enter") e.currentTarget.blur() }} className="rounded-md bg-transparent px-1 text-small text-muted-foreground tabular outline-none hover:bg-muted/60 focus:bg-muted/70" />}
      </div>
      {status && <p className="text-small text-muted-foreground">{status}</p>}
      {(last || schedule) && <div className="mt-2 border-t pt-2 text-small">
        <p>Last recorded scheduled run</p>
        <p className="text-muted-foreground">{last ? <>{outcome[last.state]} · <time dateTime={new Date(last.at).toISOString()}>{whenOf(last.at, now)}</time></> : "No past run to show."}</p>
        {on && schedule && <p className="mt-1 text-muted-foreground">A missed time can catch up for up to one hour. Skipped times don’t appear as runs here.</p>}
      </div>}
      {on && time.changed && schedule && <Elsewhere now={scheduleWords(schedule)} onReplace={() => void time.save(true)} onDrop={time.drop} />}
      {on && time.left && schedule && <Unsaved onSave={() => void time.save()} onDrop={time.drop} />}
    </section>
  )
}

/** What a task is doing or came to, unless its title or what is listed below already says so. */
const cameOf = (t: Thread, did: Did[]) => {
  const said = t.state === "failed" ? t.step ?? stateWords.failed : live(t.state) ? statusOf(t) : t.result ?? t.step
  return said === t.title || did.some((d) => d.thread === t.id && [d.text, d.about, d.why].includes(said)) ? undefined : said
}

function Room({ agent, route }: { agent: Agent; route: Route }) {
  const work = useWork()
  const run = useRun()
  const stop = useStopThread()
  const now = useMinute()
  const { thread } = nowOf(work, agent)
  const cards = useRequestRows(work.requests.filter((r) => r.agent === agent.id), route)
  const threads = work.threads.filter((t) => t.agent === agent.id && t !== thread).sort((a, b) => b.at - a.at)
  const issues = work.issues.filter((i) => i.assignee === agent.id && !closed(i))
  const ran = (d: Did) => Boolean(d.thread) && d.item?.kind === "agent" && d.item.id === agent.id
  // The last run of a task listed here is that task's own line, so it isn't said again below.
  const did = work.did.filter((d, _, all) => d.agent === agent.id && !(ran(d) && threads.some((t) => t.id === d.thread) && all.find((o) => ran(o) && o.thread === d.thread) === d))
  const project = work.projects.find((p) => p.id === agent.project)
  const busy = thread?.state === "running" || thread?.state === "queued"
  const working = thread && atWork(work, thread)
  const bot = agent.kind !== "lead"
  const [starting, setStarting] = useState(false)
  /** What he is writing to it, which a run now would leave behind. */
  const [asking] = useBoxWords("bot:" + agent.id)
  const blocked = botBlock(work, agent)
  const first = blocked ?? (agent.paused ? "Resume it first" : asking.trim() ? "Send or clear what you’re writing first" : undefined)
  const runNow = async () => { setStarting(true); await run({ type: "agent.run", agent: agent.id }); setStarting(false) }
  const remove = async () => { if (await run({ type: "agent.delete", agent: agent.id })) route.go({ area: "bots" }) }
  return (
    <div ref={wide} className="group/wide h-full overflow-y-auto px-6 pb-10">
      <div className="mx-auto max-w-[1000px]">
        <header className="flex items-center gap-4 pb-4">
          <Face agent={agent} size={76} className={working ? "face-work" : undefined} />
          <div className="min-w-0 flex-1">
            <h2 className="text-display font-semibold">{bot ? <Words place={"bot:" + agent.id + ":name"} label="name" value={agent.name} onSave={async (name, was) => Boolean(await run({ type: "agent.update", agent: agent.id, patch: { name }, was: { name: was } }))} /> : agent.name}</h2>
            <p className="text-body text-muted-foreground">{agent.role}{work.subscription && bot && !blocked && <> · <span title="This shows Codex access, not plan coverage or charges.">Codex available on its Mac</span></>}</p>
          </div>
          {bot && <>
            <Button size="sm" className="rounded-full" disabled={Boolean(first) || starting} title={first} onClick={() => void runNow()}><Zap className="fill-current" /> Run now</Button>
            <Button variant="pill" size="sm" className="rounded-full" disabled={agent.paused && Boolean(blocked)} onClick={() => void run({ type: "agent.update", agent: agent.id, patch: { paused: !agent.paused } })}>{agent.paused ? <><Play className="fill-current" /> Resume</> : <><Pause className="fill-current" /> Pause</>}</Button>
          </>}
        </header>
        {thread && (
          <div className="mb-3 flex items-center gap-3 rounded-card border bg-card px-3.5 py-2.5">
            <Dot state={thread.state!} />
            <button onClick={() => route.open(thread)} className="min-w-0 flex-1 rounded text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/50">
              <span className="block truncate text-body font-medium">{thread.title}</span>
              {working ? <TextShimmer as="span" duration={2} className="block truncate text-small">{statusOf(thread)!}</TextShimmer> : <span className="block truncate text-small text-muted-foreground">{statusOf(thread)}</span>}
            </button>
            {thread.started_at && <Since from={thread.started_at} step={thread.step} />}
            {busy && <Button size="xs" variant="ghost" onClick={() => void stop(thread.id)}><Square className="size-2.5! fill-current" /> Stop</Button>}
          </div>
        )}
        {work.subscription?.problem ? <ConnectPlan problem={work.subscription.problem} /> : blocked && bot ? <>
          <p role="status" className="text-body text-muted-foreground">{blocked}</p>
          {agent.runner_id && !work.subscription?.macs.includes(agent.runner_id) && <ConnectPlan />}
        </>
          : <Ask key={agent.id} place={"bot:" + agent.id} agent={agent.id} quiet placeholder={"Ask " + agent.name} onStarted={route.open} onAddDevice={() => route.go(addDevice)} />}
        <div className="mt-6 grid gap-x-10 gap-y-7 group-data-[room~=720]/wide:grid-cols-[minmax(0,1fr)_280px]">
          <div className="space-y-7">
            {cards && <section aria-label="Needs you" className="-mb-2"><h3 className="mb-2 text-small font-semibold">Needs you</h3>{cards}</section>}
            {issues.length > 0 && <section aria-label="Issues"><h3 className="mb-1 text-small font-semibold">On its list</h3>{issues.map((i) => <button key={i.id} onClick={() => route.go(issuePlace(i))} className="-mx-2 flex h-8 w-[calc(100%+16px)] items-center gap-2.5 rounded-lg px-2 text-left text-body outline-none hover:bg-muted/70 focus-visible:ring-2 focus-visible:ring-ring/50"><Dot state={i.state === "doing" ? "running" : i.state === "review" ? "needs_you" : "queued"} /><span className="text-small text-muted-foreground tabular">{i.key}</span><span className="min-w-0 flex-1 truncate">{i.title}</span></button>)}</section>}
            <section aria-label="Work">
              <h3 className="mb-1 text-small font-semibold">Past work</h3>
              {threads.map((t) => <button key={t.id} onClick={() => route.open(t)} className="-mx-2 flex w-[calc(100%+16px)] items-center gap-2.5 rounded-lg px-2 py-1.5 text-left text-body outline-none hover:bg-muted/70 focus-visible:ring-2 focus-visible:ring-ring/50">{t.state && <Dot state={t.state} />}<span className="min-w-0 flex-1"><span className="block truncate">{t.title}</span>{cameOf(t, did) && <span className="block truncate text-small text-muted-foreground" title={cameOf(t, did)}>{cameOf(t, did)}</span>}</span>{t.pull && <span className="text-small text-muted-foreground tabular">#{t.pull.number}</span>}<span className="text-small text-faint tabular">{ago(t.at, now)}</span></button>)}
              {!threads.length && !did.length && <p className="text-body text-muted-foreground">Nothing yet</p>}
              <Older />
              {did.length > 0 && <div className="mt-2 -mx-2">{did.map((d) => <DidRow key={d.id} did={d} route={route} />)}</div>}
            </section>
          </div>
          <div className="space-y-6">
            <Accounts agent={agent} />
            {bot && <When agent={agent} blocked={blocked} last={work.lastScheduledRuns?.[agent.id]} />}
            {(project || agent.runner) && <section aria-label="Setup" className="space-y-1.5 text-body">
              {project && <p className="flex items-center gap-2.5"><Folder className="size-4 text-muted-foreground" /> {project.name}</p>}
              {agent.runner && <p className="flex items-center gap-2.5"><MonitorSmartphone className="size-4 text-muted-foreground" /> {agent.runner}</p>}
            </section>}
            {bot && <Limits agent={agent} />}
            {bot && <section aria-label="Instructions"><h3 className="text-small font-semibold">Instructions</h3><Instructions agent={agent} /></section>}
            {bot && <Confirm label="Delete bot" title={"Delete " + agent.name + "?"} text="Anything it is doing now stops, and whatever waits for your yes is withdrawn. Its past chats stay, with its name." action="Delete" onConfirm={() => void remove()} />}
          </div>
        </div>
      </div>
    </div>
  )
}

/** Said while a mail bot has no mail account, with the way to get one when he has none. */
function NoMail({ name }: { name: string }) {
  const client = useClient()
  const { connection, connectingApps } = useRemyState()
  const some = useWork().connections.some((c) => isMail(c) && c.status === "connected")
  const phase = connectingApps.gmail?.phase
  return (
    <div role="status" className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-small text-muted-foreground">
      <span className="min-w-0 wrap-anywhere">{name.trim() || "It"} can’t read your mail until it has a mail account.</span>
      {!some && connection === "online" && <Button size="xs" variant="pill" className="rounded-full" disabled={phase === "opening" || phase === "browser"} onClick={() => client.connectApp("gmail")}><AppMark slug="gmail" /> Connect Gmail</Button>}
    </div>
  )
}

const usual = [every(8 * 60), every(9 * 60, weekdays), every(21 * 60), every(9 * 60, [1])]
const examples = [["A coding bot that fixes failing tests in remy", " every night"], ["A mail bot that files receipts and tells me about anything due", ""], ["Watch flight prices to Vancouver", " every morning"]]
/** What he changed of the draft. An account he took away is null in `access`, so one he connects later still joins. `added` are the ones he gave it himself, which stay whatever its kind. `connections` is every account of a draft kept from before there was `access`. */
type Edits = Omit<Partial<NewAgent>, "schedule"> & { schedule?: Schedule | null; access?: Record<string, Access | null>; added?: string[] }
const kindIcons = { mail: <Mail />, code: <Code />, plan: <CalendarDays />, research: <Search />, general: <Sparkles /> }
const kindChoices = Object.entries(kindIcons).map(([kind, icon]) => ({ value: kind, label: roleOf(kind as AgentKind), icon }))
function NewBot({ route, container, open }: { route: Route; container: HTMLElement | null; open: boolean }) {
  const work = useWork()
  const { loaded } = useRemyState()
  const on = useSchedules()
  const run = useRun()
  /** `key` is that of a press that didn't go, kept until he changes something, so trying again never makes two. */
  const [{ text, edits, key } = { text: "", edits: {} }, setTyped] = useWords<{ text: string; edits: Edits; key?: string }>("new bot")
  const write = (text: string) => setTyped(text ? { text, edits: { ...edits, schedule: edits.schedule === null ? null : undefined } } : undefined)
  const [busy, setBusy] = useState(false)
  const draft = text.trim().length > 3 ? draftBot(text, work, edits.kind) : undefined
  const { access: allowed = {}, added: own, schedule: chosenSchedule, ...changes } = edits
  const suggested = on ? draft?.schedule : undefined
  const chooseTime = on && !!draft && chosenSchedule === undefined && (!!suggested || mentionsSchedule(text))
  const times = [...new Map([...(suggested ? [suggested] : []), ...usual].map((s) => [scheduleWords(s), s])).values()]
  const guessed = changes.connections ?? draft?.connections ?? {}
  const added = own ?? Object.keys(allowed).filter((id) => !(id in guessed))
  const access = Object.entries({ ...guessed, ...Object.fromEntries(Object.entries(allowed).filter(([id]) => id in guessed || added.includes(id))) })
  const bot = draft && { ...draft, ...changes, ...(draft.kind !== "code" && { project: undefined }), schedule: on ? chosenSchedule ?? undefined : undefined, connections: Object.fromEntries(access.filter((c): c is [string, Access] => c[1] !== null && work.connections.some(({ id }) => id === c[0]))) }
  const place = useAreaPlace(route, "bots")
  const close = () => route.go({ area: "bots", id: place.id })
  const blocked = work.subscription && bot && (bot.kind !== "code" || !botMac(work, bot.project))
  const create = async () => {
    if (!bot || !bot.name.trim() || busy || blocked || chooseTime) return
    setBusy(true)
    const press = key ?? crypto.randomUUID()
    setTyped({ text, edits, key: press })
    const answer = await run({ type: "agent.create", agent: bot, key: press })
    setBusy(false)
    if (answer?.id) { setTyped(undefined); route.go({ area: "bots", id: answer.id }) }
  }
  const change = (patch: Edits) => setTyped({ text, edits: { ...edits, ...patch } })
  const allow = (id: string, access: Access | null) => change({ access: { ...allowed, [id]: access }, added })
  const become = (kind: string) => {
    const old = changes.connections, now = draft!.connections
    change({ kind: kind as AgentKind, added, ...(old && {
      connections: undefined, added: [...added, ...Object.keys(old).filter((id) => !(id in now))],
      access: { ...Object.fromEntries(Object.keys(now).map((id) => [id, null])), ...old, ...allowed },
    }) })
  }
  return (
    <DetailCard open={open} onOpenChange={(o) => !o && close()} container={container} layoutId="new-bot" title="New bot" footer={bot && <Button variant="primary" className="ml-auto rounded-full px-4" disabled={busy || !bot.name.trim() || blocked || chooseTime} onClick={() => void create()}>Create {bot.name}</Button>}>
      {work.subscription && <p role="status" className="mb-3 text-small text-muted-foreground">Choose a coding bot and a project open on your Mac. Open the project folder in Create first. Server bots aren’t supported.</p>}
      <textarea autoFocus aria-label="What should it do?" placeholder="What should it do?" rows={2} value={text} readOnly={busy} onChange={(e) => write(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void create() } }} className="field-sizing-content min-h-16 w-full resize-none rounded-card border bg-card px-3.5 py-2.5 text-lead leading-5 outline-none focus-visible:ring-2 focus-visible:ring-ring/40" />
      {!bot ? <div className="mt-3 flex flex-col items-start gap-1">{examples.map(([job, when]) => job + (on ? when : "")).map((e) => <Button key={e} size="sm" variant="ghost" className="max-w-full rounded-full font-normal text-muted-foreground" onClick={() => write(e)}><span className="truncate">{e}</span></Button>)}</div> : (
        <div className="mt-5 flex gap-5">
          <button aria-label="Another face" title="Another face" onClick={() => change({ face: (bot.face + 1) % 6 })} className="size-[84px] shrink-0 rounded-2xl outline-none transition-transform hover:-translate-y-0.5 active:scale-95 focus-visible:ring-2 focus-visible:ring-ring/50"><Face agent={bot} size={84} /></button>
          <div className="min-w-0 flex-1 space-y-3">
            <div><input aria-label="Name" value={bot.name} maxLength={24} onChange={(e) => change({ name: e.target.value })} className="-ml-1.5 w-full rounded-md bg-transparent px-1.5 text-[19px] font-semibold tracking-[-0.01em] outline-none hover:bg-muted/60 focus:bg-muted/70" /></div>
            <div className="flex flex-wrap gap-1.5 text-small">
              <Pick label="What it does" value={bot.kind} choices={kindChoices} onPick={become}><Button size="xs" variant="pill" className="rounded-full">{bot.kind !== "lead" && kindIcons[bot.kind]} {roleOf(bot.kind)}</Button></Pick>
              {bot.kind === "code" && <Pick label="Project" value={bot.project} choices={work.projects.map((p) => ({ value: p.id, label: p.name }))} onPick={(project) => change({ project })}><Button size="xs" variant="pill" className="rounded-full"><Folder /> {work.projects.find((p) => p.id === bot.project)?.name ?? "Project"}</Button></Pick>}
              {on ? <Pick label="Starts" value={bot.schedule ? scheduleWords(bot.schedule) : chooseTime ? undefined : ""} choices={[{ value: "", label: "When you ask" }, ...times.map((s) => ({ value: scheduleWords(s), label: scheduleWords(s) }))]} onPick={(words) => change({ schedule: times.find((s) => scheduleWords(s) === words) ?? null })}><Button size="xs" variant="pill" className="rounded-full"><CalendarClock /> {bot.schedule ? scheduleWords(bot.schedule) : chooseTime ? suggested ? "Review: " + scheduleWords(suggested) : "Choose when it runs" : "When you ask"}</Button></Pick> : (draft?.schedule || mentionsSchedule(text)) && <span className="flex h-6 items-center text-muted-foreground">Bot schedules are off</span>}
              {Object.entries(bot.connections).map(([id, access]) => { const c = work.connections.find((x) => x.id === id)!; return <span key={id} className="btn-pill flex h-6 items-center gap-1.5 rounded-full pr-1 pl-2"><AppMark slug={c.slug} className="size-3.5" /> {c.account}<button className="text-muted-foreground outline-none hover:text-foreground" onClick={() => allow(id, access === "act" ? "read" : "act")}>· {access === "act" ? "Read and act" : "Read only"}</button><button aria-label={"Remove " + c.account} className="grid size-4 place-items-center rounded-full outline-none hover:bg-muted" onClick={() => allow(id, null)}><X className="size-3" /></button></span> })}
              <Pick label="Let it use" choices={work.connections.filter((c) => !bot.connections[c.id]).map((c) => ({ value: c.id, label: c.app, icon: <AppMark slug={c.slug} />, hint: c.account }))} onPick={(id) => change({ access: { ...allowed, [id]: "read" }, added: [...added.filter((a) => a !== id), id] })}><Button size="xs" variant="ghost" className={cn("rounded-full text-muted-foreground")}><Plus /> Account</Button></Pick>
            </div>
            {chooseTime && <p className="text-small text-muted-foreground">{suggested ? "Confirm a schedule to start at the next matching time, or choose “When you ask”." : "No repeating schedule was set. Choose “When you ask” or a schedule that starts at the next matching time."}</p>}
            {bot.kind === "mail" && loaded.apps && !work.loading && !work.connections.some((c) => isMail(c) && c.status === "connected" && bot.connections[c.id]) && <NoMail name={bot.name} />}
          </div>
        </div>
      )}
    </DetailCard>
  )
}

export function Bots({ route, container }: { route: Route; container: HTMLElement | null }) {
  const work = useWork()
  const place = useAreaPlace(route, "bots")
  const agent = work.agents.find((a) => a.id === place.id)
  if (place.page === "chat" && place.id) return <ThreadView key={place.id} id={place.id} route={route} />
  if (work.subscription?.problem && !agent) return <div className="overflow-y-auto px-6 pt-[14vh]"><ConnectPlan problem={work.subscription.problem} /></div>
  return <>{agent ? <Room key={agent.id} agent={agent} route={route} /> : <Everyone route={route} />}{!work.subscription?.problem && <NewBot route={route} container={container} open={place.page === "new"} />}</>
}

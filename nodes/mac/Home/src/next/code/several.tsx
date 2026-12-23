import { ArrowUp, Check, CircleAlert, Clock, X } from "lucide-react"
import { useLayoutEffect, useRef, type ReactNode } from "react"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { useWords } from "@/hooks/use-words"
import { cn } from "@/lib/utils"
import { useClient } from "@/state"
import { live, MAX_TOLD, type Command, type Thread, type Told, type Work } from "@/work/model"
import { useRun, useStore, useWork } from "@/work/store"
import { agentOf, Face, stateWords } from "../bits"
import type { Route } from "../route"

type Tell = Extract<Command, { type: "tell" }>
/** The work he picked, not just its conversation: what starts there later is never told. */
interface Picked { thread: string; run: string; title: string; agent: string; project: string }
interface Kept {
  on: boolean
  picked: Picked[]
  text: string
  sending?: boolean
  /** A press on its way, or one the brain didn't answer, kept until he changes something, so sending it again is the same press. */
  sent?: Tell
  /** What he sent last, until he closes it. */
  told?: string
}
const none: Kept = { on: false, picked: [], text: "" }

/** Why this task can't be told anything with others now. */
export const unable = (t?: Thread) =>
  !t ? "No longer here" : !live(t.state) ? stateWords[t.state ?? "done"] : t.stopping ? "Stopping" : t.state === "needs_you" ? "Waiting for your answer" : t.run ? undefined : t.state === "queued" ? "Hasn’t started yet" : "Can’t take messages"
const now = (work: Work, picked: Picked) => {
  const t = work.threads.find((one) => one.id === picked.thread)
  return t?.run && t.run !== picked.run ? "On to other work now" : unable(t)
}

/** Whether two tasks of one project could be told the same thing. */
export function canTellSeveral(work: Work, threads: Thread[]) {
  const able = threads.filter((t) => !unable(t))
  return Boolean(work.tells) && able.some((t) => able.some((other) => other !== t && other.project === t.project))
}

/** `view` is the project on screen, so what he picked in one never goes out from another. */
export function useSeveral(view: string) {
  const work = useWork()
  const store = useStore()
  const run = useRun()
  const { words } = useClient()
  const place = "several:" + view
  const [kept] = useWords<Kept>(place)
  const it = kept ?? none
  const set = (patch: Partial<Kept>) => {
    const now = { ...(words.get<Kept>(place) ?? none), ...patch }
    const { sending: _, told: __, ...next } = now
    words.set(place, now, next.text || next.picked.length ? next : undefined)
  }
  const edit = (patch: Partial<Kept>) => set({ sent: undefined, ...patch })
  const project = it.picked[0]?.project
  const able = it.sent ? it.picked.filter((p) => it.sent!.runs.includes(p.run)) : it.picked.filter((p) => !now(work, p))
  return {
    ...it, project, able,
    start: () => edit({ on: true, told: undefined }),
    cancel: () => edit({ on: false, picked: [] }),
    close: () => set({ told: undefined }),
    write: (text: string) => edit({ text }),
    has: (t: Thread) => it.picked.some((p) => p.run === t.run),
    /** Why he can't pick this one. */
    barred: (t: Thread) => unable(t) ?? (project && t.project !== project ? "In another project" : it.picked.length >= MAX_TOLD && !it.picked.some((p) => p.thread === t.id) ? `${MAX_TOLD} at most` : undefined),
    pick: (t: Thread, on: boolean) => {
      const others = it.picked.filter((p) => p.thread !== t.id)
      edit({ picked: on ? [...others, { thread: t.id, run: t.run!, title: t.title, agent: t.agent, project: t.project! }] : others })
    },
    drop: (thread: string) => edit({ picked: it.picked.filter((p) => p.thread !== thread) }),
    send: async () => {
      const text = it.text.trim()
      if (!text || !able.length || it.sending || work.offline || !work.tells) return
      const command: Tell = it.sent ?? { type: "tell", project: project!, runs: able.map((p) => p.run), text, key: crypto.randomUUID() }
      set({ sending: true, sent: command })
      const answer = await run(command)
      if (answer) return set({ ...none, sending: false, sent: undefined, told: answer.id })
      const failure = store.failure(command)
      set({ sending: false, sent: failure === "refused" ? undefined : failure === "unsent" ? it.sent : command })
    },
  }
}
export type Several = ReturnType<typeof useSeveral>

export function PickTask({ thread, several }: { thread: Thread; several: Several }) {
  const picked = several.has(thread)
  const barred = picked ? undefined : several.barred(thread)
  return (
    <label className={cn("mt-2 flex items-center gap-2 text-small font-medium", barred && "text-muted-foreground")}>
      <Checkbox checked={picked} disabled={Boolean(barred) || several.sending} aria-label={"Send to " + thread.title} onCheckedChange={(on) => several.pick(thread, on === true)} />
      {barred ?? "Send to this task"}
    </label>
  )
}

const Row = ({ face, title, open, note, tone, children }: { face: ReactNode; title: string; open?: () => void; note: ReactNode; tone?: string; children?: ReactNode }) => (
  <li className="flex min-h-8 items-center gap-2 px-3 py-1">
    {face}
    <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3">
      {open ? <button className="min-w-0 max-w-full truncate rounded text-left text-body font-medium outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring" onClick={open}>{title}</button> : <span className="min-w-0 max-w-full truncate text-body font-medium">{title}</span>}
      <span className={cn("flex items-center gap-1 text-small text-muted-foreground", tone)}>{note}</span>
    </span>
    {children}
  </li>
)
export const warn = "text-[color:light-dark(#b54a20,#ffab82)]"

/** Writes one message to every task he picked, listing each and whether it can still take it. */
export function TellSeveral({ several }: { several: Several }) {
  const work = useWork()
  const area = useRef<HTMLTextAreaElement>(null)
  const { able, picked, sent, sending, text } = several
  useLayoutEffect(() => {
    const el = area.current
    if (!el) return
    el.style.height = "auto"
    el.style.height = Math.min(el.scrollHeight, 180) + "px"
  }, [text])
  const count = `${able.length} ${able.length === 1 ? "task" : "tasks"}`
  const place = work.projects.find((p) => p.id === several.project)?.name
  return (
    <section aria-label="Message several tasks" className="overflow-hidden rounded-[20px] border bg-card">
      <div className="flex items-center gap-2 px-3 pt-2">
        <h4 aria-live="polite" className="min-w-0 flex-1 truncate text-small font-semibold">{picked.length ? `To ${count}${place ? ` in ${place}` : ""}` : "Pick the tasks to message"}</h4>
        <Button size="xs" variant="ghost" disabled={sending} onClick={several.cancel}>Cancel</Button>
      </div>
      {picked.length > 0 && <ul aria-label="Goes to" className="max-h-52 overflow-y-auto py-1">
        {picked.map((p) => {
          const why = sent ? (able.includes(p) ? undefined : "Left out") : now(work, p)
          return (
            <Row key={p.thread} face={<Face agent={agentOf(work, p.agent)} size={18} />} title={p.title} tone={why && warn} note={why && <>{why} · won’t get it</>}>
              <Button size="icon-xs" variant="ghost" disabled={sending} aria-label={"Remove " + p.title} onClick={() => several.drop(p.thread)}><X /></Button>
            </Row>
          )
        })}
      </ul>}
      <div className="flex items-end gap-1.5 border-t py-1.5 pr-1.5 pl-4">
        <textarea
          ref={area} rows={1} value={text} disabled={sending} aria-label="Message to the picked tasks" placeholder="What should they all know or do?"
          onChange={(e) => several.write(e.target.value)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.keyCode === 229 || e.key !== "Enter" || e.shiftKey) return
            e.preventDefault()
            if (!e.repeat) void several.send()
          }}
          className="block min-h-8 w-full flex-1 resize-none bg-transparent py-1.5 text-[14px] leading-[20px] outline-none placeholder:text-faint"
        />
        <Button size="sm" className="mb-0.5 rounded-full" disabled={!text.trim() || !able.length || sending || work.offline || !work.tells} onClick={() => void several.send()}><ArrowUp />{sending ? "Sending…" : sent ? "Send again" : able.length ? `Send to ${count}` : "Send"}</Button>
      </div>
      {sent && !sending && <p role="status" className="px-4 pb-2 text-small text-muted-foreground">Remy didn’t confirm this. {work.tells ? "Send again won’t reach a task twice." : "Remy can’t message several tasks right now."}</p>}
    </section>
  )
}

/** Which tasks have what he told them, and why the others don't. */
export function ToldSeveral({ told, route, close }: { told: Told; route: Route; close: () => void }) {
  const work = useWork()
  const has = told.targets.filter((t) => t.state === "taken").length
  return (
    <section aria-label="Sent to several tasks" className="overflow-hidden rounded-[20px] border bg-card pb-1">
      <div className="flex items-center gap-2 px-3 pt-2">
        <h4 aria-live="polite" className="shrink-0 text-small font-semibold">{has} of {told.targets.length} got it</h4>
        <span className="min-w-0 flex-1 truncate text-small text-muted-foreground" title={told.text}>“{told.text}”</span>
        <Button size="icon-xs" variant="ghost" aria-label="Close" onClick={close}><X /></Button>
      </div>
      <ul aria-label="Who got it" className="max-h-64 overflow-y-auto py-1">
        {told.targets.map((target) => {
          const t = work.threads.find((one) => one.id === target.thread)
          const away = work.coders.find((c) => c.id === t?.runner_id && !c.online)
          return (
            <Row key={target.run} face={<Face agent={agentOf(work, t?.agent)} size={18} />} title={target.title || "A deleted task"} open={t && (() => route.open(t))} tone={target.state === "missed" || target.state === "unconfirmed" ? warn : undefined} note={
              target.state === "taken" ? <><Check className="size-3 text-event-green" />Got it</>
                : target.state === "waiting" ? <><Clock className="size-3" />{t?.run !== target.run ? "Not confirmed yet" : away ? `Goes when ${away.name} is back online` : "On its way"}</>
                : target.state === "unconfirmed" ? <><CircleAlert className="size-3 shrink-0" />Can’t tell if it got this. {target.reason}</>
                  : <><CircleAlert className="size-3 shrink-0" />Didn’t get it. {target.reason}</>
            } />
          )
        })}
      </ul>
    </section>
  )
}

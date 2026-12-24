import type { toast } from "sonner"
import type { CodeClient, CodeSnapshot, CodeThread, LocalCode } from "@/bridge/code"
import type { RemyClient } from "@/bridge/client"
import { live, type Thread, type Work } from "@/work/model"
import type { WorkSource } from "@/work/store"

/** How long a stopped request may take to end before he is told it hasn't. */
const STOP_MS = 5_000
/** The requests running now, by name, that haven't ended in time. The Mac's answer to a Stop says only that it passed it on. */
function stillRunning(client: RemyClient) {
  const running = () => client.state.runs.filter((run) => run.state === "running")
  const asked = new Set(running().map((run) => run.id))
  const left = () => running().filter((run) => asked.has(run.id)).map((run) => `“${run.title}”`)
  return new Promise<string[]>((done) => {
    const end = () => { clearTimeout(timer); off(); done(left()) }
    const off = client.subscribe(() => { if (!left().length) end() })
    const timer = setTimeout(end, STOP_MS)
    if (!left().length) end()
  })
}

const active = ({ status }: CodeThread) => ["starting", "running", "waiting", "stopping"].includes(status)
/** Stop everything ends a task's tests too, which can go on after its turn. */
const atWork = (task: CodeThread) => active(task) || task.tests?.state === "running"
const quoted = (title: string) => `“${title}”`
const list = (names: string[]) => new Intl.ListFormat("en").format(names)
const unreached = (what: string) => `Couldn’t ${what}, because Remy isn’t connected. Try again once it is.`
/** The servers can be reached, but were slow to answer a Stop. It may still get there. */
const late = (names: string[]) => `Remy didn’t answer in time, so ${list(names)} may still be running. Check before you try again.`
/** A conversation he can't reach, and the computer it is on once it was sent to one. */
const away = (thread: Thread) => quoted(thread.title) + (thread.runner && !waits(thread) ? " on " + thread.runner : "")
/** Remy's servers still hold it, so no computer has it yet. */
const waits = (thread: Thread) => thread.state === "queued" && !thread.run && !thread.stopping

/** Which of these conversations this Mac has as a task, and which only Remy's servers can stop. */
async function split(threads: Thread[], code: CodeClient) {
  await code.send({ type: "refresh" }).catch(() => {})
  const here: { thread: Thread; task: CodeThread }[] = [], elsewhere: Thread[] = []
  for (const thread of threads) {
    const tasks = code.getSnapshot().threads.filter((task) => task.core === thread.id), task = tasks.find(active) ?? tasks[0]
    if (task && (active(task) || !waits(thread))) here.push({ thread, task })
    else elsewhere.push(thread)
  }
  return { here, elsewhere }
}

/** These conversations and what they started, as far as it is still going. */
function family(work: Work, ids: string[]) {
  const all = new Set(ids)
  for (const id of all) for (const child of work.threads) if (child.parent === id && !child.detached) all.add(child.id)
  return work.threads.filter((thread) => all.has(thread.id) && live(thread.state))
}

/** What this window saw a Stop end on this Mac, by task and turn. A task that only shows as interrupted may be one a crash cut off, which can go on. */
const seen = new WeakMap<CodeClient, Set<string>>()
const turn = ({ id, turnId }: CodeThread) => id + ":" + turnId

/** Remy's servers can't be reached: stops what runs on this Mac by the Mac's own Stop, and says what stopped and what couldn't be. `before` is what the tasks were when he pressed. */
export async function stopHere(say: typeof toast, work: Work, code: CodeClient, ids: string[], source: WorkSource, before: CodeThread[]) {
  const saw = seen.get(code) ?? new Set()
  seen.set(code, saw)
  const confirm = source.stopping?.()
  const { here, elsewhere } = await split(family(work, ids), code)
  const ends = await Promise.all(here.map(async ({ thread, task }) => {
    // Between turns it may still wait for his answer or publish, and only a task at work can be stopped here.
    if (!active(task)) {
      const ended = saw.has(turn(task)) || before.some((was) => was.id === task.id && active(was))
      return { thread, end: ended && task.status === "interrupted" && !task.error && thread.state !== "queued" ? "stopped" : "idle" }
    }
    await code.send({ type: "stop", threadId: task.id }).catch(() => {})
    const now = code.getSnapshot().threads.find(({ id }) => id === task.id)
    const stopped = now?.status === "interrupted" && !now.error
    if (stopped) saw.add(turn(now))
    return { thread, end: !now || active(now) ? "unsure" : stopped ? "stopped" : "idle" }
  }))
  confirm?.(ends.flatMap(({ thread, end }) => (end === "stopped" ? [thread.id] : [])))
  const names = (end: string) => ends.flatMap((one) => (one.end === end ? [quoted(one.thread.title)] : []))
  const [stopped, idle, unsure] = [names("stopped"), names("idle"), names("unsure")]
  const bad = unsure.length + idle.length + elsewhere.length > 0
  const said = [
    stopped.length && `Stopped ${stopped.length > 3 ? stopped.length + " tasks" : list(stopped)}${bad ? " on this Mac" : ""}.`,
    unsure.length && `Couldn’t confirm ${list(unsure)} stopped on this Mac. Try again.`,
    ...(work.offline
      ? [idle.length && unreached(`confirm that ${list(idle)} ended`), elsewhere.length && unreached(`stop ${list(elsewhere.map(away))}`)]
      : [idle.length + elsewhere.length && late([...idle, ...elsewhere.map(away)])]),
  ].filter(Boolean).join(" ")
  if (bad) say.error(said)
  else if (said) say(said)
}

/** What Stop everything couldn't stop of the work the servers know. */
export type Left = { /** Didn't confirm in time. */ unsure: string[]; /** The servers didn't stop it. */ away: string[]; /** They can be reached, but were slow to answer. */ late?: boolean; /** What they know never got to this page. */ unknown?: boolean; /** Nothing that this Mac knows of was running when he pressed. */ idle?: boolean }
/** What this Mac had when he pressed: its coding tasks, and what Remy was doing in Chat. */
export interface Pressed { code: CodeSnapshot; runs: RemyClient["state"]["runs"] }
/** The rest, once this Mac's own tasks were asked to stop. `confirm` hears which conversations that ended, if it did. */
export async function leftElsewhere(work: Work, code: LocalCode, pressed: Pressed, confirm?: (threads: string[]) => void): Promise<Left> {
  const { here, elsewhere } = await split(work.threads.filter((thread) => live(thread.state)), code)
  const before = pressed.code.threads, listed = pressed.code.revision >= 0 || !code.connected()
  const idle = listed && !elsewhere.length && ![...before, ...here.map(({ task }) => task)].some(atWork) && !pressed.runs.some((run) => run.state === "running")
  // One the servers call queued may not have got here yet, and then it still begins.
  const had = ({ thread, task }: (typeof here)[number]) => thread.state !== "queued" || before.some((was) => was.id === task.id && active(was))
  confirm?.(here.flatMap((one) => (!active(one.task) && had(one) ? [one.thread.id] : [])))
  return { unsure: [], away: elsewhere.map(away), late: !work.offline, unknown: work.loading, idle }
}

/**
 * Says everything stopped only when Remy's own work and every coding task confirmed it. Loaded when it's first needed,
 * and handed what it uses, so none of it is in what Home loads to open. `shared` is what is left of the conversations,
 * or undefined when he was already told that none of them could be stopped.
 */
export async function sayStopped(say: typeof toast, client: RemyClient, code: LocalCode, stopped: Promise<PromiseSettledResult<unknown>[]>, shared?: Promise<Left | undefined>) {
  // A paused Remy has already stopped its own work and closed its connection.
  const reachable = client.state.paused || client.state.connection === "online"
  const ending = stillRunning(client)
  const [runs, tasks] = await stopped
  const going: Left | undefined = shared ? await shared : { unsure: [], away: [] }
  const passed = runs.status === "fulfilled" && runs.value && (reachable || shared)
  const still = passed ? await ending : []
  const names = [...(reachable ? still : []), ...(going?.unsure ?? [])], slow = going?.late ? going.away : [], far = [...(reachable ? [] : still), ...(going?.late ? [] : going?.away ?? [])]
  const left: string[] = names.length ? [`Couldn’t confirm ${names.join(", ")} stopped.`] : []
  if (far.length) left.push(unreached(`stop ${list(far)}`))
  if (slow.length) left.push(late(slow))
  if (runs.status === "rejected" || !runs.value) left.push("Remy didn’t confirm its own work stopped. Try again.")
  else if (going?.unknown && going.late) left.push("Remy is still loading, so it can’t confirm everything stopped. Try again in a moment.")
  else if (going?.unknown || (!reachable && !shared)) left.push("Remy is offline, so it can’t confirm its own work stopped. Try again once it’s back.")
  // Where Code isn't on this Mac there are no coding tasks to stop.
  if (tasks.status === "rejected" && code.connected()) {
    const running = code.getSnapshot().threads.filter(active)
    left.push(`${running.length === 1 ? `The coding task “${running[0].title}”` : running.length ? `${running.length} coding tasks` : "A coding task"} may still be running. Open Code to check.`)
  }
  if (left.length) say.error(left.join(" "))
  // Another computer may be at work on something this Mac hasn't heard of.
  else if (going) say(going.idle ? "Nothing is running on this Mac" : "Stopped everything Remy was doing")
}

import type { toast } from "sonner"
import type { LocalCode } from "@/bridge/code"
import type { RemyClient } from "@/bridge/client"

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

/**
 * Says everything stopped only when Remy's own work and every coding task confirmed it. Loaded when it's first needed,
 * and handed what it uses, so none of it is in what Home loads to open. `shared` names the conversations that didn't
 * confirm, or is undefined when he was already told that none of them could be stopped.
 */
export async function sayStopped(say: typeof toast, client: RemyClient, code: LocalCode, stopped: Promise<PromiseSettledResult<unknown>[]>, shared?: Promise<string[] | undefined>) {
  // A paused Remy has already stopped its own work and closed its connection.
  const reachable = client.state.paused || client.state.connection === "online"
  const ending = stillRunning(client)
  const [runs, tasks] = await stopped
  const going = shared ? await shared : []
  const passed = runs.status === "fulfilled" && runs.value && reachable
  const names = [...(passed ? await ending : []), ...(going ?? [])]
  const left: string[] = names.length ? [`Couldn’t confirm ${names.join(", ")} stopped.`] : []
  if (runs.status === "rejected" || !runs.value) left.push("Remy didn’t confirm its own work stopped. Try again.")
  else if (!reachable) left.push("Remy is offline, so it can’t confirm its own work stopped. Try again once it’s back.")
  // Where Code isn't on this Mac there are no coding tasks to stop.
  if (tasks.status === "rejected" && code.connected()) {
    const running = code.getSnapshot().threads.filter(({ status }) => ["starting", "running", "waiting", "stopping"].includes(status))
    left.push(`${running.length === 1 ? `The coding task “${running[0].title}”` : running.length ? `${running.length} coding tasks` : "A coding task"} may still be running. Open Code to check.`)
  }
  if (left.length) say.error(left.join(" "))
  else if (going) say("Stopped everything Remy was doing")
}

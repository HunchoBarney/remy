import type { toast } from "sonner"
import type { LocalCode } from "@/bridge/code"
import type { RemyClient } from "@/bridge/client"

/**
 * Says everything stopped only when Remy's own work and every coding task confirmed it. Loaded when it's first needed,
 * and handed what it uses, so none of it is in what Home loads to open. `shared` names the conversations that didn't
 * confirm, or is undefined when he was already told that none of them could be stopped.
 */
export async function sayStopped(say: typeof toast, client: RemyClient, code: LocalCode, stopped: Promise<PromiseSettledResult<unknown>[]>, shared?: Promise<string[] | undefined>) {
  // A paused Remy has already stopped its own work and closed its connection.
  const reachable = client.state.paused || client.state.connection === "online"
  const [runs, tasks] = await stopped
  const going = shared ? await shared : []
  const left: string[] = going?.length ? [`Couldn’t confirm ${going.join(", ")} stopped.`] : []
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

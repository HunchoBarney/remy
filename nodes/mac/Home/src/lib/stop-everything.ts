import { toast } from "sonner"
import { codeClient, type LocalCode } from "@/bridge/code"
import type { RemyClient } from "@/bridge/client"

/** Stops Remy's own work and every coding task, and says it stopped everything only when both confirmed. */
export async function stopEverything(client: RemyClient, code: Pick<LocalCode, "stopAll" | "getSnapshot"> = codeClient) {
  // A paused Remy has already stopped its own work and closed its connection.
  const reachable = client.state.paused || client.state.connection === "online"
  const [runs, tasks] = await Promise.all([client.stopRun(), code.stopAll()])
  const left: string[] = []
  if (!runs) left.push("Remy didn’t confirm its own work stopped. Try again.")
  else if (!reachable) left.push("Remy is offline, so it can’t confirm its own work stopped. Try again once it’s back.")
  if (!tasks) {
    const running = code.getSnapshot().threads.filter(({ status }) => ["starting", "running", "waiting", "stopping"].includes(status))
    left.push(`${running.length === 1 ? `The coding task “${running[0].title}”` : running.length ? `${running.length} coding tasks` : "A coding task"} may still be running. Open Code to check.`)
  }
  if (left.length) toast.error(left.join(" "))
  else toast("Stopped everything Remy was doing")
}

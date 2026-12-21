import { useEffect } from "react"
import { Square } from "lucide-react"
import { Button } from "@/components/ui/button"
import type { BotRun } from "@/bridge/types"
import { useClient, useRemyState } from "@/state"

const avatars = import.meta.glob<string>("../assets/bots/*.svg", { eager: true, import: "default", query: "?url" })
export const botAvatar = (n: number) => avatars[`../assets/bots/${n}.svg`]
export const active = (run: BotRun) => run.state === "running" || run.state === "waiting"
export const requestedBot = new WeakMap<ReturnType<typeof useClient>, string>()

export function useBotWork(visit = false) {
  const client = useClient()
  const { connection, features, bots, paused } = useRemyState()
  const online = connection === "online" && features.includes("bots.v1")
  const running = bots?.history.some((r) => r.state === "running")
  useEffect(() => {
    if (online) void client.bots(visit && !paused ? { op: "visit" } : undefined)
  }, [client, online, visit, paused])
  useEffect(() => {
    if (!online || !running) return
    const handle = setInterval(() => void client.bots(), 2500)
    return () => clearInterval(handle)
  }, [client, online, running])
  return online
}

export function BotWork({ openBots }: { openBots: () => void }) {
  const online = useBotWork()
  const client = useClient()
  const { bots, writing, errors } = useRemyState()
  const runs = bots?.history.filter(active)
  if (!runs?.length) return null
  return <>
    {runs.map((run) => {
      const bot = bots?.bots.find((b) => b.id === run.bot)
      if (!bot) return null
      return <div key={run.id} className="flex items-center gap-2 py-1.5">
        <img src={botAvatar(bot.avatar)} className="size-7" alt="" />
        <button className="min-w-0 flex-1 text-left text-body" onClick={() => { requestedBot.set(client, bot.id); openBots() }}>
          <span className="block truncate font-medium">{bot.name} · {run.state === "waiting" ? "Review access" : "Working"}</span>
          <span className="block truncate text-small text-muted-foreground">{run.request}</span>
        </button>
        <Button variant="ghost" size="xs" disabled={!online || writing[`bot-stop-${run.id}`]} onClick={() => client.bots({ op: "stop", run: run.id })}><Square className="size-2.5 fill-current" /> Stop</Button>
        {errors[`bot-stop-${run.id}`] && <p role="alert">{errors[`bot-stop-${run.id}`]}</p>}
      </div>
    })}
    {errors["bots-change"] && <p role="alert" className="text-small text-destructive">{errors["bots-change"]}</p>}
  </>
}

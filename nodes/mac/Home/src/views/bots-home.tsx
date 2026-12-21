import { useEffect, useRef, type RefObject } from "react"
import { Square } from "lucide-react"
import { Button } from "@/components/ui/button"
import { PressRow, RowActions } from "@/components/press-row"
import { isNative } from "@/bridge/native"
import type { BotRun } from "@/bridge/types"
import { useClient, useRemyState } from "@/state"
import { useShown } from "@/hooks/use-awake"

const avatars = import.meta.glob<string>("../assets/bots/*.svg", { eager: true, import: "default", query: "?url" })
export const botAvatar = (n: number) => avatars[`../assets/bots/${n}.svg`]
export const active = (run: BotRun) => run.state === "running" || run.state === "waiting"
type Client = ReturnType<typeof useClient>
const requested = new WeakMap<Client, { generation: number; bot: string }>()
export const requestedBot = {
  set: (client: Client, bot: string) => requested.set(client, { generation: client.state.homeGeneration, bot }),
  take: (client: Client) => {
    const entry = requested.get(client)
    requested.delete(client)
    return entry?.generation === client.state.homeGeneration ? entry.bot : undefined
  },
}
const resetWhileOpen = new WeakMap<Client, number>()

export function useBotWork(view?: RefObject<HTMLElement | null>) {
  const client = useClient()
  const { connection, features, bots } = useRemyState()
  const online = connection === "online" && features.includes("bots.v1")
  const running = bots?.history.some((r) => r.state === "running" || r.usage === "pending")
  const shown = useShown()
  const entered = useRef(false)
  const reopened = useRef<boolean>(undefined)
  const missed = useRef(false)
  useEffect(() => {
    if (!view) return
    const generation = client.state.homeGeneration
    return () => {
      if (client.state.homeGeneration === generation) return
      resetWhileOpen.set(client, client.state.homeGeneration)
      queueMicrotask(() => resetWhileOpen.delete(client))
    }
  }, [client, view])
  useEffect(() => {
    if (reopened.current === undefined && view) {
      reopened.current = resetWhileOpen.get(client) === client.state.homeGeneration
      resetWhileOpen.delete(client)
    }
    const entry = !entered.current && !reopened.current && view?.current
    entered.current = true
    if (!online) return
    const signedIn = client.state.settings?.account_key ?? !isNative()
    const visit = entry && entry.isConnected && signedIn && !client.state.paused && !document.hidden && document.hasFocus()
      && !entry.closest("[hidden], [inert], [aria-hidden=true]") && entry.checkVisibility?.({ visibilityProperty: true, opacityProperty: true }) !== false
    void client.bots(visit ? { op: "visit" } : undefined)
  }, [client, online, view])
  useEffect(() => {
    if (!online || !running) return
    if (!shown) return void (missed.current = true)
    if (missed.current) void client.bots()
    missed.current = false
    const handle = setInterval(() => void client.bots(), 2500)
    return () => clearInterval(handle)
  }, [client, online, running, shown])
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
      const stopping = writing[`bot-stop-${run.id}`]
      return <PressRow key={run.id} label={`${bot.name}: ${run.request}`} className="items-center" onPress={() => { requestedBot.set(client, bot.id); openBots() }}>
        <img src={botAvatar(bot.avatar)} className="size-6 shrink-0" alt="" />
        <div className="min-w-0 flex-1 text-body">
          <p className="truncate font-medium">{bot.name} · {run.state === "waiting" ? "Review access" : "Working"}</p>
          <p className="truncate text-small text-muted-foreground">{run.request}</p>
          {errors[`bot-stop-${run.id}`] && <p role="alert" className="text-small text-destructive">{errors[`bot-stop-${run.id}`]}</p>}
        </div>
        <RowActions>
          <Button variant="ghost" size="xs" aria-label={`Stop ${bot.name}`} disabled={!online || stopping} onClick={() => client.bots({ op: "stop", run: run.id })}><Square className="size-2.5 fill-current" /> Stop</Button>
        </RowActions>
      </PressRow>
    })}
    {errors["bots-change"] && <p role="alert" className="text-small text-destructive">{errors["bots-change"]}</p>}
  </>
}

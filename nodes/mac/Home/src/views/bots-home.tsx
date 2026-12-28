import { useEffect, useRef, type RefObject } from "react"
import { Square } from "lucide-react"
import { Button } from "@/components/ui/button"
import { PressRow, RowActions } from "@/components/press-row"
import { isNative } from "@/bridge/native"
import type { BotRun } from "@/bridge/types"
import { useClient, useRemyState } from "@/state"
import { BotAccessSummary } from "./bot-access"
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
  const runs = bots?.history.filter((run) => run.state === "running")
  const waiting = bots?.history.some((run) => run.state === "waiting")
  if (!runs?.length && (waiting || !errors["bots-change"])) return null
  return <>
    {runs?.map((run) => {
      const bot = bots?.bots.find((b) => b.id === run.bot)
      if (!bot) return null
      const stopping = writing[`bot-stop-${run.id}`]
      return <PressRow key={run.id} label={`${bot.name}: ${run.request}`} className="items-center" onPress={() => { requestedBot.set(client, bot.id); openBots() }}>
        <img src={botAvatar(bot.avatar)} className="size-6 shrink-0" alt="" />
        <div className="min-w-0 flex-1 text-body">
          <p className="truncate font-medium">{bot.name} · Working</p>
          <p className="truncate text-small text-muted-foreground">{run.request}</p>
          {errors[`bot-stop-${run.id}`] && <p role="alert" className="text-small text-destructive">{errors[`bot-stop-${run.id}`]}</p>}
        </div>
        <RowActions>
          <Button variant="ghost" size="xs" aria-label={`Stop ${bot.name}`} disabled={!online || stopping} onClick={() => client.bots({ op: "stop", run: run.id })}><Square className="size-2.5 fill-current" /> Stop</Button>
        </RowActions>
      </PressRow>
    })}
    {!waiting && errors["bots-change"] && <p role="alert" className="px-3 text-small text-destructive">{errors["bots-change"]}</p>}
  </>
}

/** Bots waiting for a yes this Mac can give, in Needs you: what each will read, and the same Allow once and Decline as its own page. */
export function BotApprovals({ openBots }: { openBots: () => void }) {
  const client = useClient()
  const { bots, writing, errors, paused, connection, features } = useRemyState()
  const online = connection === "online" && features.includes("bots.v1")
  const runs = bots?.history.flatMap((run) => {
    const bot = run.state === "waiting" && !run.elsewhere && bots.bots.find((b) => b.id === run.bot)
    return bot ? [{ run, bot }] : []
  })
  if (!runs?.length) return null
  return <>
    {runs.map(({ run, bot }) => {
      const stopping = writing[`bot-stop-${run.id}`]
      return <div key={run.id} role="group" aria-label={`${bot.name} needs your yes`} className="rounded-[14px] border bg-card p-3 wrap-anywhere">
        <div className="flex items-center gap-2 text-small text-muted-foreground">
          <img src={botAvatar(bot.avatar)} className="size-5 shrink-0" alt="" />
          <span className="min-w-0 flex-1"><span className="font-medium text-foreground">{bot.name}</span> · Needs your yes to run</span>
          <Button variant="ghost" size="xs" aria-label={`Open ${bot.name}`} onClick={() => { requestedBot.set(client, bot.id); openBots() }}>Open</Button>
        </div>
        <p className="mt-1.5 line-clamp-4 text-body font-medium whitespace-pre-wrap">{run.request}</p>
        {run.request !== bot.instructions && <p className="mt-1 line-clamp-3 text-small whitespace-pre-wrap text-muted-foreground">Instructions · {bot.instructions}</p>}
        <div className="mt-1.5 text-muted-foreground"><BotAccessSummary bot={bot} /></div>
        <div className="mt-2.5 flex gap-2">
          {!features.includes("bots.device-only") && <Button size="sm" className="rounded-full px-3.5" aria-label={`Allow ${bot.name} once`} disabled={!online || paused || stopping || writing["bots-change"]} onClick={() => client.bots({ op: "approve", run: run.id })}>Allow once</Button>}
          <Button size="sm" variant="ghost" className="rounded-full" aria-label={`Decline ${bot.name}`} disabled={!online || stopping} onClick={() => client.bots({ op: "stop", run: run.id })}>Decline</Button>
        </div>
        {errors[`bot-stop-${run.id}`] && <p role="alert" className="mt-1.5 text-small text-destructive">{errors[`bot-stop-${run.id}`]}</p>}
      </div>
    })}
    {errors["bots-change"] && <p role="alert" className="px-3 text-small text-destructive">{errors["bots-change"]}</p>}
  </>
}

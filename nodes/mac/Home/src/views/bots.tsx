import { lazy, Suspense, useEffect, useRef, useState, type ComponentType } from "react"
import { ArrowLeft, ArrowUp, Check, Code2, History, Mail, Pause, Play, Plus, RotateCw, Search, Settings2, Square } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { RemyMark } from "@/components/remy-mark"
import { Composer } from "@/components/composer"
import { ConfirmCard } from "@/components/cards"
import type { Bot, BotRun } from "@/bridge/types"
import { useClient, useRemyState } from "@/state"
import { cn } from "@/lib/utils"
import { BotAccessSummary } from "./bot-access"
import { BotEditor, routine } from "./bot-editor"
import { active, botAvatar, requestedBot, useBotWork } from "./bots-home"

type OpenCode = { openCode: () => void }
const code = Object.values(import.meta.glob<{ CodeWork: ComponentType<OpenCode> }>("./code-home.tsx")).at(0)
const CodeWork = code && lazy(async () => ({ default: (await code()).CodeWork }))
const heading = "mb-2 text-small font-medium text-muted-foreground"
const time = (at: number) => new Date(at).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })

function RemyWork({ openChat }: { openChat?: () => void }) {
  const client = useClient()
  const { runs, confirms, writing, errors } = useRemyState()
  return <>
    {confirms.map((confirm) => <ConfirmCard key={confirm.id} confirm={confirm} />)}
    <h3 className={heading}>Recent work</h3>
    {!runs.length && <p className="text-muted-foreground">No recent work</p>}
    {runs.map((run) => <div key={run.id} className="flex items-start gap-2 py-2.5">
      <div className="min-w-0 flex-1 wrap-anywhere">
        <p className="font-medium">{run.title}</p>
        <p className="text-small text-muted-foreground">{[run.state, run.app, run.step].filter(Boolean).join(" · ")}</p>
        {errors[`run-${run.id}`] && <p role="alert">{errors[`run-${run.id}`]}</p>}
      </div>
      {(run.state === "running" || run.state === "waiting") && <Button size="xs" variant="ghost" disabled={writing[`run-${run.id}`]} onClick={() => client.stopRun(run.id)}><Square className="fill-current" />Stop</Button>}
    </div>)}
    {openChat && <Button variant="pill" size="sm" onClick={openChat}>Open Chat</Button>}
  </>
}

function Followups({ disabled }: { disabled: boolean }) {
  const client = useClient()
  const { waitingOn, bots, feed, loaded, stale, errors } = useRemyState()
  const mail = feed.filter((item) => ["gmail", "outlook"].includes(item.app) && ["reply", "waiting"].includes(item.kind) && !waitingOn?.some((thread) => thread.item === item.id))
  if (!bots?.tracking) return <p className="text-muted-foreground">Tracking off</p>
  return <>
    <div className="mb-1 flex items-center justify-between">
      <h3 className="text-small font-medium text-muted-foreground">Watching {waitingOn?.length}</h3>
      <Button size="icon-sm" variant="ghost" disabled={disabled} aria-label="Refresh email" onClick={() => client.refreshFeed()}><RotateCw /></Button>
    </div>
    {errors["load-feed"] && <p role="alert">{errors["load-feed"]}</p>}
    {waitingOn?.map((thread) => <div key={thread.id} className="flex items-start gap-3 py-3">
      <Mail className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
      <div className="min-w-0 flex-1 wrap-anywhere">
        <p className="font-medium">{thread.title}</p>
        <p className="mt-0.5 text-muted-foreground">{thread.detail}</p>
        <p className="mt-1 text-small text-muted-foreground">{thread.item?.startsWith("outlook:") ? "Outlook" : "Gmail"} · {time(thread.at)}</p>
      </div>
      <Button size="xs" variant="pill" disabled={disabled || stale.feed !== undefined} onClick={() => client.bots({ op: "resolve", thread: thread.id })}><Check />Resolve</Button>
    </div>)}
    {!waitingOn?.length && !errors["load-feed"] && <p className="py-3 text-muted-foreground">{!loaded.feed || waitingOn === undefined ? "Checking mail…" : "No tracked threads"}</p>}
    {mail.length > 0 && <><h3 className={cn(heading, "mt-6")}>From your inbox</h3>
      {mail.map((item) => <div key={item.id} className="flex items-center gap-3 py-2">
        <div className="min-w-0 flex-1 wrap-anywhere"><p>{item.from?.name}</p><p className="text-small text-muted-foreground">{item.title}</p></div>
        <Button variant="ghost" size="xs" disabled={disabled || stale.feed !== undefined} onClick={() => client.bots({ op: "track", item: item.id })}><Plus />Track</Button>
      </div>)}
    </>}
  </>
}

function RunRow({ bot, run, disabled }: { bot: Bot; run: BotRun; disabled: boolean }) {
  const client = useClient()
  const { paused, connection, writing, errors, features } = useRemyState()
  const stopping = writing[`bot-stop-${run.id}`]
  return <div className="space-y-1.5 py-3 wrap-anywhere">
    <p className="text-small text-muted-foreground">{time(run.at)} · {run.state === "waiting" ? "Needs you" : run.state === "running" ? "Working" : run.state}</p>
    {run.usage && !active(run) && <p className="text-small text-muted-foreground">{run.usage === "pending"
      ? "Usage pending · The answer was dropped. The hosted request may still count."
      : run.usage === "unknown" ? "Usage unconfirmed · Check your plan before trying again." : "Usage recorded"}</p>}
    {run.state === "waiting" && run.request !== bot.instructions && <p className="whitespace-pre-wrap">Instructions · {bot.instructions}</p>}
    <p className="font-medium whitespace-pre-wrap">{run.state === "waiting" && (run.request === bot.instructions ? "Instructions and request · " : "Request · ")}{run.request}</p>
    {run.result && <p className="leading-relaxed whitespace-pre-wrap select-text">{run.result}</p>}
    {run.state === "waiting" && <BotAccessSummary bot={bot} />}
    {run.elsewhere && <p className="text-small text-muted-foreground">Asked on your other Mac. Allow it there, or decline it here.</p>}
    {active(run) && <div className="flex gap-2">
      {run.state === "waiting" && !run.elsewhere && !features.includes("bots.device-only") && <Button size="sm" disabled={disabled || paused || stopping} onClick={() => client.bots({ op: "approve", run: run.id })}>Allow once</Button>}
      <Button size="sm" variant="ghost" disabled={connection !== "online" || stopping} onClick={() => client.bots({ op: "stop", run: run.id })}>{run.state === "waiting" ? "Decline" : <><Square className="fill-current" /> Stop</>}</Button>
    </div>}
    {active(run) && errors[`bot-stop-${run.id}`] && <p role="alert">{errors[`bot-stop-${run.id}`]}</p>}
  </div>
}

type Draft = { text: string }
type Drafts = Record<string, Draft | undefined>
type KeptDrafts = { generation: number; drafts: Drafts; show?: (drafts: Drafts) => void }
const keptDrafts = new WeakMap<ReturnType<typeof useClient>, KeptDrafts>()

function Specialist({ bot, disabled, edit, recent, draft, update }: {
  bot: Bot; disabled: boolean; edit: () => void; recent?: string
  draft?: Draft; update: (next?: Draft) => void
}) {
  const client = useClient()
  const { bots, paused, writing, errors, connection, features } = useRemyState()
  const readOnly = features.includes("bots.device-only")
  const request = draft?.text ?? ""
  const runs = bots?.history.filter((r) => r.bot === bot.id) ?? []
  const selected = runs.find((r) => r.id === recent)
  const busy = runs.some(r => active(r) || r.usage === "pending")
  const blocked = readOnly || connection !== "online" || writing[`bot-run-${bot.id}`] || paused || bot.paused || busy
  const run = async (message?: string) => {
    if (blocked || (message !== undefined && !message.trim())) return
    const reply = await client.bots({ op: "run", bot: bot.id, version: bot.version, request: message?.trim() })
    if (reply && message) update()
  }
  return <>
    <Tabs defaultValue={selected ? "history" : "work"} className="min-h-0 flex-1">
      <TabsList className="rounded-full bg-muted/80" aria-label="Bot details">
        {["Work", "History", "Access"].map((tab) => <TabsTrigger className="rounded-full px-3 text-small" key={tab} value={tab.toLowerCase()}>{tab}</TabsTrigger>)}
      </TabsList>
      <TabsContent value="work" className="min-h-0 overflow-y-auto">
        {runs[0] && <RunRow bot={bot} run={runs[0]} disabled={disabled} />}
        {runs[0]?.state !== "waiting" && <div className="mt-5 space-y-2">
          <h3 className={heading}>Routine · {routine(bot)}</h3>
          <p className="wrap-anywhere whitespace-pre-wrap">{bot.instructions}</p>
          <BotAccessSummary bot={bot} />
          <Button variant="pill" size="sm" disabled={blocked} onClick={() => run()}><Play />Run now</Button>
        </div>}
      </TabsContent>
      <TabsContent value="history" className="min-h-0 overflow-y-auto">
        {!runs.length && <p className="py-4 text-muted-foreground">No runs yet</p>}
        {(selected ? [selected, ...runs.filter((r) => r !== selected)] : runs).map((r) => <RunRow key={r.id} run={r} bot={bot} disabled={disabled} />)}
      </TabsContent>
      <TabsContent value="access" className="min-h-0 space-y-3 overflow-y-auto py-3">
        <BotAccessSummary bot={bot} />
        <Button size="sm" variant="pill" onClick={edit} disabled={disabled || readOnly || paused || busy}>Edit bot</Button>
      </TabsContent>
    </Tabs>
    {errors[`bot-run-${bot.id}`] && <p role="alert" className="text-small text-destructive">{errors[`bot-run-${bot.id}`]}</p>}
    <form className="mt-3 flex items-center gap-2 rounded-full border bg-card p-1 pl-4 shadow-xs focus-within:ring-2 focus-within:ring-ring/40" onSubmit={(e) => { e.preventDefault(); void run(request) }}>
      <input readOnly={readOnly} maxLength={2000} aria-label={`Ask ${bot.name}`} placeholder={`Ask ${bot.name}`} className="min-w-0 flex-1 outline-none" value={request} onChange={(e) => update({ text: e.target.value })} />
      <Button variant="primary" size="icon-sm" className="rounded-full" disabled={blocked || !request.trim()} aria-label="Send to bot"><ArrowUp /></Button>
    </form>
  </>
}

export function BotsView({ openCode, openChat }: { openCode?: () => void; openChat?: () => void }) {
  const client = useClient()
  const view = useRef<HTMLDivElement>(null)
  const online = useBotWork(view)
  const { bots, waitingOn, writing, errors, paused, connection, features } = useRemyState()
  const [query, setQuery] = useState("")
  const [id, setId] = useState(() => requestedBot.take(client) ?? "followups")
  const [detail, setDetail] = useState(false)
  const [recent, setRecent] = useState<string>()
  const [editor, setEditor] = useState<Bot | "new">()
  const [generation] = useState(() => client.state.homeGeneration)
  const [drafts, setDrafts] = useState<Drafts>(() => {
    const kept = keptDrafts.get(client)
    return kept?.generation === generation ? kept.drafts : {}
  })
  useEffect(() => {
    const kept: KeptDrafts = { generation, drafts, show: setDrafts }
    keptDrafts.set(client, kept)
    return () => { kept.show = undefined }
  }, [client, generation, drafts])
  const update = (next?: Draft) => {
    if (next) return setDrafts(current => ({ ...current, [id]: next }))
    const kept = keptDrafts.get(client)
    if (kept?.generation !== generation || kept.drafts[id] !== drafts[id]) return
    kept.drafts = { ...kept.drafts, [id]: undefined }
    kept.show?.(kept.drafts)
  }
  useEffect(() => {
    if (!bots) {
      setDrafts({})
      setEditor(undefined)
      setQuery("")
    }
  }, [bots])
  const disabled = !online || writing["bots-change"]
  const readOnly = features.includes("bots.device-only")
  const members = [
    { id: "remy", name: "Remy", subtitle: "Personal assistant", avatar: -1 },
    { id: "followups", name: "Follow-ups", subtitle: bots?.tracking ? `Watching ${waitingOn?.length ?? 0} threads` : "Tracking off", avatar: 0 },
    ...(bots?.bots ?? []).map((bot) => {
      const latest = bots?.history.find((r) => r.bot === bot.id)
      return { ...bot, subtitle: bot.paused ? "Paused" : latest?.state === "waiting" ? "Needs you" : latest?.state === "running" ? "Working" : routine(bot) }
    }),
    ...(CodeWork && openCode ? [{ id: "code", name: "Code", subtitle: "Local sessions", avatar: -2 }] : []),
  ]
  const filtered = members.filter((m) => m.name.toLowerCase().includes(query.trim().toLowerCase()))
  const selected = members.find((m) => m.id === id) ?? members[0]
  const bot = bots?.bots.find((b) => b.id === id)
  const choose = (next: string, run?: string) => { setId(next); setRecent(run); setDetail(true) }
  const edit = (value: Bot | "new") => { client.clearError("bots-change"); setEditor(value) }
  const avatar = (n: number, size: number) => n === -1 ? <RemyMark size={size} /> : n === -2 ? <Code2 size={size} /> : <img className="shrink-0" width={size} height={size} alt="" src={botAvatar(n)} />
  const notice = errors["bots-change"] || errors["bots-load"]
  return <div ref={view} className="flex h-full min-w-0 gap-7 px-5 pb-5 text-body group-data-[room~=800]/view:gap-11">
    <div className={cn("w-full shrink-0 overflow-y-auto px-0.5 pb-3 group-data-[room~=580]/view:block group-data-[room~=580]/view:w-[28%]", detail && "hidden")}>
      <div className="sticky top-0 z-10 mb-3 bg-transparent py-1.5">
        <label className="flex h-9 items-center gap-2 rounded-xl border bg-card/85 px-3 shadow-xs backdrop-blur-xl focus-within:ring-2 focus-within:ring-ring/50">
          <Search className="size-4 shrink-0 text-muted-foreground" />
          <input type="search" aria-label="Find a bot" placeholder="Find a bot" value={query} onChange={(e) => setQuery(e.target.value)} onKeyDown={(e) => {
            if (e.key === "Enter" && filtered.length) choose(filtered[0].id)
            if (e.key === "Escape") setQuery("")
          }} className="min-w-0 flex-1 outline-none" />
        </label>
      </div>
      {!filtered.length && <p className="p-2 text-muted-foreground">No bots found</p>}
      {filtered.map((m) => <div key={m.id}>
        {m.id === "followups" && !query && <h2 className={cn(heading, "mt-5 px-2")}>My bots</h2>}
        <button aria-pressed={m.id === id} onClick={() => choose(m.id)} className={cn("flex w-full items-center gap-2.5 rounded-xl px-2 py-2.5 text-left hover:bg-muted/70", m.id === id && "bg-card/75 shadow-xs")}>
          {avatar(m.avatar, 36)}
          <span className="min-w-0"><span className="block truncate font-medium" title={m.name}>{m.name}</span><span className="block truncate text-small text-muted-foreground">{m.subtitle}</span></span>
        </button>
      </div>)}
      {readOnly ? <p role="status" className="mt-3 px-2 text-small text-muted-foreground">Server bots can’t use a subscription. In the latest Mac app, open Create and connect ChatGPT to run coding tasks.</p>
        : <Button variant="pill" size="sm" className="mt-3 w-full rounded-full" onClick={() => edit("new")} disabled={disabled || !bots || paused}><Plus /> New bot</Button>}
      {!query && !!bots?.history.length && <>
        <h2 className={cn(heading, "mt-6 px-2")}>Recent work</h2>
        {bots.history.slice(0, 4).map((run) => <button key={run.id} onClick={() => choose(run.bot, run.id)} className="flex w-full items-center gap-3 rounded-lg p-2 text-left hover:bg-muted/70">
          <History className="size-4 shrink-0" />
          <span className="min-w-0"><span className="block truncate">{run.request}</span><span className="block truncate text-small text-muted-foreground">{members.find((m) => m.id === run.bot)?.name} · {run.state}</span></span>
        </button>)}
      </>}
    </div>
    <section className={cn("min-w-0 flex-1 flex-col pt-3 pr-1 group-data-[room~=580]/view:flex", detail ? "flex" : "hidden")}>
      <button className="mb-2 flex items-center gap-1 self-start group-data-[room~=580]/view:hidden" onClick={() => setDetail(false)}><ArrowLeft className="size-4" /> All bots</button>
      <header className="mb-5 flex shrink-0 flex-wrap items-center gap-3">
        {avatar(selected.avatar, 52)}
        <div className="min-w-0 flex-1 basis-28 wrap-anywhere">
          <h2 className="text-display font-semibold">{selected.name}</h2>
          <p className="mt-0.5 text-small text-muted-foreground">{id === "followups" ? "Gmail and Outlook · Read only" : bot ? `${bot.paused ? "Paused · " : ""}Read only` : selected.subtitle}</p>
        </div>
        {id === "followups" && bots && <Button size="sm" variant="pill" disabled={disabled || paused} onClick={() => client.bots({ op: "tracking", enabled: !bots.tracking, revision: bots.revision })}>{bots.tracking ? <><Pause />Pause</> : <><Play />Track email</>}</Button>}
        {bot && <>
          <Button variant="pill" size="sm" disabled={disabled || paused || (readOnly && bot.paused)} onClick={() => client.bots({ op: "pause", bot: bot.id, paused: !bot.paused, version: bot.version })}>{bot.paused ? <><Play />Resume</> : <><Pause />Pause</>}</Button>
          <Button size="icon-sm" variant="ghost" aria-label="Edit bot settings" disabled={disabled || readOnly || paused || bots?.history.some((r) => r.bot === id && (active(r) || r.usage === "pending"))} onClick={() => edit(bot)}><Settings2 /></Button>
        </>}
      </header>
      {notice && <div role="alert" className="mb-2 flex items-center gap-3 text-small text-destructive">{notice}<Button size="xs" variant="ghost" disabled={!online} onClick={() => { client.clearError("bots-change"); void client.bots() }}>Refresh</Button></div>}
      {id === "remy" ? <><div className="min-h-0 flex-1 overflow-y-auto"><RemyWork openChat={openChat} /></div><Composer /></> :
        id === "code" && CodeWork && openCode ? <div className="min-h-0 flex-1 overflow-y-auto"><Suspense><CodeWork openCode={openCode} /></Suspense><Button variant="pill" size="sm" onClick={openCode}>Open Code</Button></div> :
        !online && !bots ? <p>{connection === "offline" || paused ? "Offline" : connection !== "online" ? "Connecting…" : !features.includes("bots.v1") ? "Bots unavailable on this connection" : "Connecting…"}</p> :
        !bots ? <p role="status">{notice ? "Couldn’t load bots" : "Loading bots…"}</p> :
        id === "followups" ? <div className="min-h-0 flex-1 overflow-y-auto"><Followups disabled={disabled || paused} /></div> :
        bot && <Specialist key={recent ?? bot.id} recent={recent} bot={bot} disabled={disabled} edit={() => edit(bot)} draft={drafts[id]} update={update} />}
    </section>
    {editor && bots && <BotEditor existing={editor === "new" ? undefined : editor} close={(next) => {
      setEditor(undefined)
      if (next) { setQuery(""); choose(next) }
    }} />}
  </div>
}

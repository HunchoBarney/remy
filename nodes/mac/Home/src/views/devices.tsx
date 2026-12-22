import { useEffect, useEffectEvent, useState, type CSSProperties, type ReactNode } from "react"
import { AnimatePresence, motion } from "motion/react"
import { ChevronLeft, ChevronRight, Minus, Pause, Play, Plus, SkipBack, SkipForward, Square, Volume1, Volume2, VolumeX } from "lucide-react"
import { Slider } from "radix-ui"
import { QRCodeSVG } from "qrcode.react"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { AppLogo } from "@/components/app-logo"
import { StuckRunActions } from "@/components/cards"
import { CuaCursor } from "@/components/cua-cursor"
import { InlineError } from "@/components/inline-error"
import { DeviceShape } from "@/components/device-shape"
import { ShimmerText } from "@/vendor/boardui/agent-log"
import type { Device, DeviceAction, DeviceLinkError, DeviceState, Run, TvSettings } from "@/bridge/types"
import { acts, kindOf, useDevices, type DeviceKind, type Seen } from "@/lib/devices"
import { morphId, openDetail } from "@/lib/detail"
import { ago, clock as timeOf } from "@/lib/format"
import { clock } from "@/lib/clock"
import { cn } from "@/lib/utils"
import { agentColors, useClient, useRemyState } from "@/state"
import { Confirm, Group, Row } from "@/views/settings"

const tvSetup = { kind: "tv", id: "setup" } as const
const swap = { initial: { opacity: 0, scale: 0.6, filter: "blur(2px)" }, animate: { opacity: 1, scale: 1, filter: "blur(0px)" }, exit: { opacity: 0, scale: 0.6, filter: "blur(2px)" }, transition: { duration: 0.16, ease: [0.23, 1, 0.32, 1] } } as const
const logos: Record<string, string> = { YouTube: "youtube", Spotify: "spotify", Netflix: "netflix", "Prime Video": "amazon_prime_video" }
const logo = (app: string) => (logos[app] ? "https://logos.composio.dev/api/" + logos[app] : undefined)
const linkErrors: Record<DeviceLinkError, string> = {
  rate_limited: "Too many codes for now. Try again in a few minutes.",
  no_account: "Sign in first, then add your devices.",
  unavailable: "Codes aren't available right now. Try again later.",
}

/** One entry in the list: the TV is the Mac's paired TV from settings, a computer that only does work brings its own detail, and the rest are installs. */
type Entry = { id: string; kind: DeviceKind; name: string; status: string; dim: boolean; stuck: boolean; runs: Run[]; s?: Seen; codes?: Coder }
/** A computer that does coding work. `part`: it is shown as part of a device that has Remy too. */
export interface Coder { id: string; name: string; /** Not a rented machine. */ pc: boolean; status: string; online: boolean; detail: (part: boolean) => ReactNode; leave?: (device?: string) => ReactNode; remove?: () => Promise<boolean> }
/** The computers that code, and how one is added. `ready`: the list is current. `show` opens the one that was added. */
export interface Computers { list: Coder[]; ready: boolean; add: (show: (id: string) => void) => ReactNode }

/** Which device each coding computer is, by what Windows calls both. A PC whose app was set up again is listed twice for a while, so the one in use counts. */
function pairs(devices: Seen[], coders: Coder[]): Map<string, Coder> {
  const found = new Map<string, Coder>()
  for (const coder of [...coders].reverse().sort((a, b) => Number(b.online) - Number(a.online))) {
    if (!coder.pc) continue
    const [same] = devices.filter(({ d }) => d.kind === "windows" && d.computer?.toLowerCase() === coder.name.toLowerCase() && !found.has(d.id))
      .sort((a, b) => Number(b.online) - Number(a.online) || (b.d.linked_at ?? 0) - (a.d.linked_at ?? 0))
    if (same) found.set(same.d.id, coder)
  }
  return found
}

function useControl(id: string) {
  const client = useClient()
  return (action: DeviceAction, level?: number) => client.send({ type: "device.control", device_id: id, action, ...(level !== undefined ? { level } : {}) }, "device-" + id)
}

/** What's on the screen: the agent's frame, the app that's playing, or dark glass. */
function Screen({ e, state, big }: { e: Entry; state?: DeviceState; big?: boolean }) {
  const frame = e.runs.find((r) => r.frame)?.frame
  const app = e.runs[0]?.app ?? (state?.power !== false ? state?.playing?.app : undefined)
  if (e.dim) return null
  if (frame) return <img src={frame} alt="" draggable={false} className="size-full object-cover object-top" />
  if (!app) return null
  return <div className="grid size-full place-items-center"><AppLogo src={logo(app)} name={app} className={cn("bg-white/10 text-white/80", big ? "size-8 rounded-[8px]" : "size-3.5 rounded-[3px]")} /></div>
}

function Cursors({ runs }: { runs: Run[] }) {
  const all = useRemyState().runs
  if (!runs.length) return null
  return <span className="flex shrink-0 -space-x-1" aria-label={runs.length + " working"}>{runs.slice(0, 3).map((r) => <CuaCursor key={r.id} color={agentColors[(r.slot ?? all.indexOf(r)) % agentColors.length]} size={13} />)}</span>
}

function Item({ e, active, onSelect }: { e: Entry; active: boolean; onSelect: () => void }) {
  const { deviceStates } = useRemyState()
  return (
    <button onClick={onSelect} aria-current={active ? "true" : undefined} className={cn("flex w-full items-center gap-3 rounded-[12px] px-2.5 py-2 text-left outline-none transition-[background-color,box-shadow] duration-150 focus-visible:ring-2 focus-visible:ring-ring/50", active ? "bg-card shadow-[0_1px_2px_rgb(0_0_0/0.06),0_0_0_1px_var(--border)]" : "hover:bg-card/60")}>
      <span className="grid w-11 shrink-0 place-items-center"><DeviceShape kind={e.kind} width={e.kind === "ios" ? 16 : e.kind === "tv" ? 42 : 36} dim={e.dim}><Screen e={e} state={deviceStates[e.id]} /></DeviceShape></span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[13.5px] font-medium">{e.name}</span>
        <span className={cn("block truncate text-small", e.stuck ? "text-coral" : "text-muted-foreground")}>{e.status}</span>
      </span>
      <Cursors runs={e.runs} />
    </button>
  )
}

function PlayPause({ id, paused, title }: { id: string; paused: boolean; title: string }) {
  const send = useControl(id)
  return (
    <Button size="icon-sm" variant="ghost" aria-label={(paused ? "Play " : "Pause ") + title} onClick={() => send(paused ? "play" : "pause")} className="relative rounded-full active:scale-[0.92]">
      <AnimatePresence initial={false} mode="popLayout">
        <motion.span key={paused ? "play" : "pause"} {...swap} className="grid place-items-center">{paused ? <Play className="fill-current" /> : <Pause className="fill-current" />}</motion.span>
      </AnimatePresence>
    </Button>
  )
}

/** Volume the way the device allows it: a slider for a level it reports, steps for one it only nudges. The slider follows the pointer and sends once on release. */
function Volume({ id, state, name }: { id: string; state: DeviceState; name: string }) {
  const send = useControl(id)
  const v = state.volume ?? {}
  const max = v.max ?? 100
  const [level, setLevel] = useState(v.level ?? 0)
  useEffect(() => { if (v.level !== undefined) setLevel(v.level) }, [v.level])
  const muted = state.can?.mute === "state" && Boolean(v.muted)
  const Icon = muted || (state.can?.volume === "level" && level === 0) ? VolumeX : state.can?.volume === "level" && level < max * 0.4 ? Volume1 : Volume2
  const mute = state.can?.mute === "state" ? (muted ? "unmute" : "mute") : state.can?.mute === "toggle" ? "mute_toggle" : null
  return (
    <div className="flex items-center gap-3 px-3.5 py-2.5">
      {mute ? <Button size="icon-xs" variant="ghost" aria-label={muted ? "Unmute " + name : "Mute " + name} aria-pressed={state.can?.mute === "state" ? muted : undefined} onClick={() => send(mute)} className="rounded-full text-muted-foreground active:scale-[0.92]"><Icon /></Button> : <Icon className="size-3.5 text-muted-foreground" aria-hidden />}
      {state.can?.volume === "level" ? (
        <>
          <Slider.Root value={[muted ? 0 : level]} max={max} step={1} onValueChange={([x]) => setLevel(x)} onValueCommit={([x]) => send("volume", x)} aria-label={name + " volume"} className="relative flex h-5 flex-1 touch-none items-center select-none">
            <Slider.Track className="relative h-[5px] grow overflow-hidden rounded-full bg-foreground/10"><Slider.Range className="absolute h-full rounded-full bg-foreground/70" /></Slider.Track>
            <Slider.Thumb className="block size-4 rounded-full bg-white shadow-[0_0_0_0.5px_rgb(0_0_0/0.12),0_1px_3px_rgb(0_0_0/0.2)] outline-none transition-transform duration-150 focus-visible:ring-2 focus-visible:ring-ring/50 active:scale-110" />
          </Slider.Root>
          <span className="w-8 text-right text-meta text-muted-foreground tabular">{muted ? "Muted" : level}</span>
        </>
      ) : (
        <div className="flex flex-1 items-center gap-1.5">
          <span className="flex-1 text-small text-muted-foreground">Volume</span>
          <Button size="icon-xs" variant="outline" aria-label={name + " volume down"} onClick={() => send("volume_down")} className="rounded-full active:scale-[0.92]"><Minus /></Button>
          <Button size="icon-xs" variant="outline" aria-label={name + " volume up"} onClick={() => send("volume_up")} className="rounded-full active:scale-[0.92]"><Plus /></Button>
        </div>
      )}
    </div>
  )
}

/** What the device is playing and the controls it has. Controls show only once the brain advertises device.control. */
function Playing({ e }: { e: Entry }) {
  const { deviceStates, features, errors } = useRemyState()
  const client = useClient()
  const state = deviceStates[e.id]
  const send = useControl(e.id)
  if (!state || e.dim || state.power === false) return null
  const on = features.includes("device.control")
  const p = state.playing
  if (!p && !(on && state.can?.volume)) return null
  return (
    <Group title="Playing">
      {p && (
        <div className="flex items-center gap-3 px-3.5 py-3">
          <AppLogo src={logo(p.app)} name={p.app} className="size-9 rounded-[9px]" />
          <div className="min-w-0 flex-1">
            <p className="line-clamp-2 text-[13.5px] font-medium">{p.title}</p>
            <p className="text-small text-muted-foreground">{p.app}{p.paused ? " · Paused" : ""}</p>
          </div>
          {on && state.can?.skip && <Button size="icon-sm" variant="ghost" aria-label="Previous" onClick={() => send("previous")} className="rounded-full active:scale-[0.92]"><SkipBack className="fill-current" /></Button>}
          {on && state.can?.playback && <PlayPause id={e.id} paused={Boolean(p.paused)} title={p.title} />}
          {on && state.can?.skip && <Button size="icon-sm" variant="ghost" aria-label="Next" onClick={() => send("next")} className="rounded-full active:scale-[0.92]"><SkipForward className="fill-current" /></Button>}
        </div>
      )}
      {on && state.can?.volume && <Volume id={e.id} state={state} name={e.name} />}
      {errors["device-" + e.id] && <div className="px-3.5 pb-2.5"><InlineError message={errors["device-" + e.id]} onDismiss={() => client.clearError("device-" + e.id)} /></div>}
    </Group>
  )
}

export function RunLine({ run }: { run: Run }) {
  const client = useClient()
  const { runs, errors, writing } = useRemyState()
  const color = agentColors[(run.slot ?? runs.indexOf(run)) % agentColors.length]
  const target = "run-" + run.id
  const reason = run.stuck ?? (run.state === "waiting" ? run.step : undefined)
  return (
    <div className="px-3.5 py-2.5">
      <div className="flex min-w-0 items-center gap-2.5">
        <CuaCursor color={color} size={14} className="-mt-1 shrink-0" />
        <span className="min-w-0 shrink truncate text-[13px] font-medium" title={run.title}>{run.title}</span>
        <span className="min-w-0 flex-1 truncate text-small text-muted-foreground" title={reason ? undefined : run.step}>{!reason && run.step ? <ShimmerText>{run.step}</ShimmerText> : null}</span>
        {!run.stuck && <Button size="xs" variant="ghost" disabled={writing[target]} onClick={() => client.stopRun(run.id)} className="shrink-0 rounded-full text-muted-foreground active:scale-[0.97]"><Square className="size-2.5 fill-current" /> Stop</Button>}
      </div>
      {reason && <p className="mt-1 ml-6 line-clamp-3 text-small text-coral wrap-anywhere text-pretty" title={reason}>{reason}</p>}
      {run.stuck && <StuckRunActions run={run} className="ml-6" />}
      <InlineError message={errors[target]} onDismiss={() => client.clearError(target)} />
    </div>
  )
}

function Recent({ e }: { e: Entry }) {
  const { turns } = useRemyState()
  const list = turns.flatMap((t) => (t.actions ?? []).map((a, i) => ({ ...a, at: t.at, key: t.id + ":" + i }))).filter((a) => (e.s ? acts(a, e.s.d) : a.tool?.startsWith("tv"))).reverse().slice(0, 6)
  if (!list.length) return null
  return (
    <Group title="Recently">
      {list.map((a) => (
        <div key={a.key} className="flex items-center gap-3 px-3.5 py-2.5">
          <AppLogo src={a.app ? logo(a.app) : undefined} name={a.app ?? "Remy"} className="size-5 rounded-[5px]" />
          <span className="min-w-0 flex-1 truncate text-[13px]">{a.summary}</span>
          <span className="shrink-0 text-meta text-muted-foreground tabular">{ago(a.at)}</span>
        </div>
      ))}
    </Group>
  )
}

/** Removing asks once, in place. A PC that codes as well stops that first, so nothing of it stays behind. */
function Remove({ s, name, codes }: { s: Seen; name: string; codes?: Coder }) {
  const client = useClient()
  const [ask, setAsk] = useState(false)
  const [removing, setRemoving] = useState(false)
  const remove = async () => {
    setRemoving(true)
    if (!codes || (await codes.remove?.())) client.send({ type: "device.remove", device: s.d.id }, "devices")
    setRemoving(false)
  }
  return (
    <Row label={ask ? "Remove " + name + "?" : s.d.linked_at ? "Added " + new Date(s.d.linked_at).toLocaleDateString("en-US", { month: "long", day: "numeric" }) : "Added"} hint={ask && codes ? "It stops coding too." : undefined}>
      {ask ? (
        <div className="flex gap-1.5">
          <Button size="xs" variant="ghost" disabled={removing} className="rounded-full px-2.5" onClick={() => setAsk(false)}>Cancel</Button>
          <Button size="xs" variant="destructive" disabled={removing} className="rounded-full px-3 active:scale-[0.97]" onClick={() => void remove()}>Remove</Button>
        </div>
      ) : <Button size="xs" variant="ghost" className="rounded-full px-2.5 text-muted-foreground" onClick={() => setAsk(true)}>Remove…</Button>}
    </Row>
  )
}

function TvActions({ tv }: { tv: TvSettings }) {
  const client = useClient()
  const { writing, errors } = useRemyState()
  const busy = writing["tv-control"]
  const revision = tv.revision
  return (
    <>
      {tv.tv && <p className="mt-1 text-small text-muted-foreground">{tv.on ? "Turning control off keeps this TV paired." : "This TV is still paired."}</p>}
      <div className="mt-3 flex flex-wrap items-center gap-2" onClickCapture={(event) => { if (event.detail > 1) event.stopPropagation() }}>
        {tv.on && <Button data-morph={morphId(tvSetup)} disabled={busy} size="sm" variant={tv.tv ? "outline" : "default"} className="rounded-full px-3.5 active:scale-[0.97]" onClick={() => openDetail(tvSetup)}>{tv.tv ? "Change…" : "Set up…"}</Button>}
        <Button key={String(tv.on)} disabled={busy} size="sm" variant={tv.on ? "ghost" : "default"} className="rounded-full px-3 active:scale-[0.97]" onClick={() => client.changeTv(!tv.on)}>
          {tv.on ? "Turn off TV control" : "Turn on TV control"}
        </Button>
        {tv.tv && revision && !busy && <Confirm key={revision} label="Forget TV…" title={`Forget ${tv.tv.name}?`} text="This removes the saved pairing from this Mac. If control is on, Remy may find the TV again." action="Forget TV" onConfirm={() => client.changeTv({ forget: revision })} />}
      </div>
      {busy && <p role="status" className="mt-2 text-small text-muted-foreground">Updating TV settings…</p>}
      <InlineError message={errors["tv-control"]} onDismiss={() => client.clearError("tv-control")} />
    </>
  )
}

function Detail({ e, more, settled }: { e: Entry; more?: ReactNode; /** Whether it is known if this PC codes. */ settled: boolean }) {
  const { deviceStates, settings, errors } = useRemyState()
  const client = useClient()
  const state = deviceStates[e.id]
  const tv = e.kind === "tv" && !e.s ? settings?.tv : undefined
  const unset = Boolean(tv && !tv.tv)
  const leave = e.codes?.leave?.(e.s && e.name)
  const removable = e.s && !e.s.d.this && e.s.known && (settled || e.kind !== "windows") ? e.s : undefined
  const width = e.kind === "ios" ? 78 : e.kind === "tv" ? 236 : 208
  return (
    <div className="space-y-0">
      <header className="mb-6 flex flex-col items-start gap-4 pt-3 @[460px]/detail:flex-row @[460px]/detail:items-end @[460px]/detail:gap-6">
        <DeviceShape kind={e.kind} width={width} dim={e.dim || unset} className="max-w-full"><Screen e={e} state={state} big /></DeviceShape>
        <div className="w-full min-w-0 flex-1 pb-1">
          <h2 className="line-clamp-2 text-[22px] leading-[1.2] font-semibold tracking-[-0.015em] text-balance break-words">{e.name}</h2>
          <p className={cn("mt-1 line-clamp-2 text-[13.5px]", e.stuck ? "text-coral" : "text-muted-foreground")}>{e.kind === "tv" && !e.dim && state?.playing ? (state.playing.paused ? "Paused" : "Playing") : e.status}</p>
          {tv && <TvActions tv={tv} />}
        </div>
      </header>
      {!(e.codes && !e.s) && <>
        <InlineError message={errors.devices} onDismiss={() => client.clearError("devices")} />
        <Playing e={e} />
        {e.runs.length > 0 && <Group title="Working on">{e.runs.map((r) => <RunLine key={r.id} run={r} />)}</Group>}
        {more}
      </>}
      {e.codes?.detail(Boolean(e.s))}
      {(e.s || !e.codes) && <Recent e={e} />}
      {(leave || removable) && <Group title="This home">{leave}{removable && <Remove key={e.id + e.codes?.id} s={removable} name={e.name} codes={e.codes} />}</Group>}
    </div>
  )
}

/** Adding a device. Each way has its own code, so where there are two ways he says first which one it is. */
function AddPanel({ onDone, pc }: { onDone: () => void; pc?: ReactNode }) {
  const [picked, setPicked] = useState<"remy" | "pc">()
  const way = pc ? picked : "remy"
  // Where he had a choice and one way is gone, the other isn't what he asked for, unless he had picked it.
  const [chose] = useState(pc !== undefined)
  const over = chose && !pc && picked !== "remy"
  const done = useEffectEvent(onDone)
  useEffect(() => { if (over) done() }, [over])
  if (over) return null
  return (
    <div className="pt-3">
      <div className="mb-5 flex items-center gap-1.5">
        {pc && way && <Button autoFocus size="icon-sm" variant="ghost" aria-label="Choose again" className="-ml-2 rounded-full text-muted-foreground" onClick={() => setPicked(undefined)}><ChevronLeft /></Button>}
        <h2 className="flex-1 text-[22px] font-semibold tracking-[-0.015em]">Add a device</h2>
        <Button size="xs" variant="ghost" className="rounded-full px-2.5 text-muted-foreground" onClick={onDone}>Done</Button>
      </div>
      {!way ? (
        <Group title="What are you adding?">
          <Way title="A phone, Mac or PC with Remy" text="Open the Remy app on it and use a short code." onPick={() => setPicked("remy")} />
          <Way title="A PC that only codes" text="It works on your coding tasks. It can be a PC that has Remy, too." onPick={() => setPicked("pc")} />
        </Group>
      ) : way === "pc" ? pc : <LinkCode />}
    </div>
  )
}

function Way({ title, text, onPick }: { title: string; text: string; onPick: () => void }) {
  return (
    <button onClick={onPick} className="flex w-full items-center gap-3 px-3.5 py-3 text-left outline-none hover:bg-muted/50 focus-visible:bg-muted first:rounded-t-[16px] last:rounded-b-[16px]">
      <span className="min-w-0 flex-1"><span className="block text-[13px] font-medium">{title}</span><span className="block text-small text-muted-foreground">{text}</span></span>
      <ChevronRight className="size-3.5 shrink-0 text-faint" />
    </button>
  )
}

/** A code for a device with Remy: the iPhone scans it, a PC or another Mac types it. It renews itself before it runs out. */
function LinkCode() {
  const client = useClient()
  const { deviceCode, errors, connection } = useRemyState()
  useEffect(() => { if (connection === "online") client.linkDevice() }, [client, connection])
  useEffect(() => {
    if (!deviceCode || !("code" in deviceCode)) return
    const renew = setTimeout(() => client.linkDevice(), Math.max(deviceCode.expires_at - clock() - 15_000, 5_000))
    return () => clearTimeout(renew)
  }, [deviceCode, client])
  return (
    <Group title="Code">
      <div className="flex flex-col items-start gap-4 px-3.5 py-3 @[400px]/detail:flex-row">
        {deviceCode && "code" in deviceCode ? (
          <>
            <div className="shrink-0 rounded-lg bg-white p-1.5"><QRCodeSVG value={deviceCode.url} size={112} level="M" aria-label="Code for your iPhone" /></div>
            <div className="min-w-0 flex-1">
              <p className="text-[12.5px] leading-[17px] text-muted-foreground">On an iPhone, point the camera at the code. On a PC or another Mac, open Remy and type this where it asks for a code.</p>
              <p className="mt-2 font-mono text-[20px] font-semibold tracking-[0.12em] select-all">{deviceCode.code.slice(0, 3)}-{deviceCode.code.slice(3)}</p>
              <p className="text-[11px] text-muted-foreground">Good for 10 minutes.</p>
            </div>
          </>
        ) : <div className="flex-1 py-1 text-[12.5px] text-muted-foreground" role="status">{deviceCode && "error" in deviceCode ? linkErrors[deviceCode.error] : errors["device-link"] ?? <Skeleton className="h-4 w-40" />}</div>}
      </div>
    </Group>
  )
}

function tvEntry(tv: TvSettings, state: DeviceState | undefined, offline: boolean): Entry {
  const status = !tv.on ? "TV control is off" : !tv.tv ? "Not set up" : offline ? "Can't check" : state?.power === false ? "Off" : state?.playing ? (state.playing.paused ? "Paused · " : "") + state.playing.title : "TV control is on"
  return { id: "tv", kind: "tv", name: tv.tv?.name ?? "TV", status, dim: offline || !tv.on || !tv.tv || state?.power === false, stuck: false, runs: [] }
}

/** Devices: every device in the home on the left, with what it's doing; the chosen one on the right with its controls, its agents and what Remy did there. */
export function DevicesView({ more, computers, adding: given }: { more?: (device: Device) => ReactNode; computers?: Computers; /** Kept by the new app, so another screen can open it. */ adding?: { on: boolean; set: (on: boolean) => void } }) {
  const seen = useDevices()
  const client = useClient()
  const { settings, deviceStates, features, connection, errors } = useRemyState()
  const [chosen, setChosen] = useState<string | null>(null)
  const own = useState(false)
  const [adding, setAdding] = given ? [given.on, given.set] : own
  const offline = connection === "offline"
  const coders = computers?.list ?? []
  const both = pairs(seen ?? [], coders)
  const all: Entry[] = [
    ...(seen ?? []).map((s): Entry => {
      const codes = both.get(s.d.id)
      const twice = s.d.computer && seen!.some(({ d }) => d.id !== s.d.id && d.name === s.d.name)
      return { id: s.d.id, kind: kindOf(s.d), name: s.d.this ? "This Mac" : s.d.name + (twice ? ` (${s.d.computer})` : ""), status: codes?.online && !s.runs.length ? codes.status : s.status, dim: !s.online && !codes?.online, stuck: s.stuck, runs: s.runs, s, codes }
    }),
    ...coders.filter((c) => ![...both.values()].includes(c)).map((c): Entry => ({ id: c.id, kind: "windows", name: c.name, status: c.status, dim: !c.online, stuck: false, runs: [], codes: c })),
  ]
  const entries = settings?.tv ? [...all, tvEntry(settings.tv, deviceStates.tv, offline)] : all
  const current = entries.find((e) => e.id === chosen || e.codes?.id === chosen) ?? entries[0]
  // A coding PC he had open can turn out to be one with Remy. It stays open under that one's id.
  const opened = current?.codes && current.codes.id === chosen ? current.id : undefined
  useEffect(() => { if (opened) setChosen(opened) }, [opened])
  const online = all.filter((e) => !e.dim).length
  const links = features.includes("devices.link")
  const canAdd = links && connection === "online"
  // A PC can use its code while this Mac's connection is away for a moment.
  const keepsAdding = canAdd || (links && computers !== undefined)
  const listError = errors["load-devices"]
  const close = useEffectEvent(() => { if (adding) setAdding(false) })
  useEffect(() => { if (!keepsAdding) close() }, [keepsAdding])
  const show = (id: string) => { setAdding(false); setChosen(id) }
  return (
    <div className="grid h-full min-h-0 grid-cols-[232px_minmax(0,1fr)] @[760px]/view:grid-cols-[292px_minmax(0,1fr)]">
      <aside className="flex min-h-0 flex-col px-3 pt-1 pb-4">
        <p className="mb-2 h-5 px-2 text-small text-muted-foreground tabular">{offline ? "Offline" : !seen || listError ? "" : online + " of " + all.length + " online"}</p>
        <nav aria-label="Your devices" className="min-h-0 flex-1 space-y-0.5 overflow-y-auto">
          {!offline && listError && <div className="mb-2 rounded-lg bg-card wrap-anywhere"><InlineError message={listError} onRetry={() => client.loadDevices()} /></div>}
          {!seen && [0, 1, 2].map((i) => <Skeleton key={i} className="h-[52px] rounded-[12px]" />)}
          {entries.map((e) => <Item key={e.id} e={e} active={!adding && e.id === current?.id} onSelect={() => show(e.id)} />)}
        </nav>
        {canAdd && (
          <button onClick={() => setAdding(true)} disabled={adding} aria-pressed={adding} className={cn("mt-2 flex h-10 items-center gap-2 rounded-[12px] px-3 text-small text-muted-foreground outline-none transition-colors duration-150 hover:bg-card/60 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 active:scale-[0.99]", adding && "bg-card text-foreground shadow-[0_0_0_1px_var(--border)]")}>
            <Plus className="size-4" /> Add a device
          </button>
        )}
      </aside>
      <div className="@container/detail min-h-0 overflow-y-auto px-5 pt-1 pb-12 @[760px]/view:px-8">
        <div className="mx-auto max-w-[620px]">
          {!seen && !current && !adding ? <div className="space-y-3 pt-3"><Skeleton className="h-[140px] w-[260px] max-w-full rounded-[12px]" /><Skeleton className="h-24 rounded-[14px]" /></div> : (
            <AnimatePresence mode="popLayout" initial={false}>
              <motion.div key={adding ? "add" : current?.id} initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, transition: { duration: 0.1 } }} transition={{ duration: 0.22, ease: [0.23, 1, 0.32, 1] }} style={{ willChange: "transform" } as CSSProperties}>
                {adding ? <AddPanel onDone={() => setAdding(false)} pc={computers?.add(show)} /> : current && <Detail e={current} settled={!computers || computers.ready} more={current.s && more?.(current.s.d)} />}
              </motion.div>
            </AnimatePresence>
          )}
        </div>
      </div>
    </div>
  )
}

export { timeOf }

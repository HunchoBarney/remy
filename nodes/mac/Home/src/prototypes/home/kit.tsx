import { useEffect, useState, type CSSProperties } from "react"
import { AnimatePresence, motion } from "motion/react"
import { ChevronDown, ChevronLeft, ChevronRight, Pause, Play, Plus, Square, Volume1, Volume2, VolumeX } from "lucide-react"
import { Slider } from "radix-ui"
import { Button } from "@/components/ui/button"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { Skeleton } from "@/components/ui/skeleton"
import { AppLogo } from "@/components/app-logo"
import { CuaCursor } from "@/components/cua-cursor"
import { ConfirmCard, Section } from "@/components/cards"
import { InlineError } from "@/components/inline-error"
import { Proactive } from "@/components/proactive"
import { PressRow } from "@/components/press-row"
import { ShimmerText } from "@/vendor/boardui/agent-log"
import type { DeviceAction, Run } from "@/bridge/types"
import { morphId, openDetail } from "@/lib/detail"
import { clock as timeOf } from "@/lib/format"
import { cn } from "@/lib/utils"
import { agentColors, useClient, useRemyState } from "@/state"
import type { View } from "@/shell"
import { kindOf, type Seen } from "./data"
import { DeviceShape, Screen } from "./shapes"
import { addDevice } from "./parts"

const swap = { initial: { opacity: 0, scale: 0.6, filter: "blur(2px)" }, animate: { opacity: 1, scale: 1, filter: "blur(0px)" }, exit: { opacity: 0, scale: 0.6, filter: "blur(2px)" }, transition: { duration: 0.16, ease: [0.23, 1, 0.32, 1] } } as const

const kindName = { mac: "Mac", windows: "PC", ios: "iPhone", tv: "TV" } as const
/** The kind alone when it's the only one of its kind, so a strip reads Mac, PC, iPhone, TV. */
export const shortName = (s: Seen, all: Seen[] = []) => (all.filter((x) => kindOf(x.d) === kindOf(s.d)).length > 1 ? (s.d.this ? "This Mac" : s.d.name) : kindName[kindOf(s.d)])

function useControl(id: string) {
  const client = useClient()
  return (action: DeviceAction, level?: number) => client.send({ type: "device.control", device_id: id, action, ...(level !== undefined ? { level } : {}) }, "device-" + id)
}

/** A device drawn small as itself, showing what's on its screen: the TV shows what it's playing. */
export function Glyph({ s, size = 24 }: { s: Seen; size?: number }) {
  const { deviceStates } = useRemyState()
  const art = s.online ? deviceStates[s.d.id]?.playing?.art : undefined
  const k = kindOf(s.d)
  return (
    <DeviceShape kind={k} width={k === "ios" ? Math.round(size * 0.42) : k === "tv" ? Math.round(size * 1.15) : size} className={cn(!s.online && "opacity-70")}>
      {art ? <img src={art} alt="" draggable={false} className="size-full object-cover" /> : <Screen s={s} small />}
    </DeviceShape>
  )
}

/** Play or pause what a device is playing; the icon swaps in place. */
export function PlayPause({ s, className }: { s: Seen; className?: string }) {
  const { deviceStates } = useRemyState()
  const send = useControl(s.d.id)
  const playing = deviceStates[s.d.id]?.playing
  if (!playing || !s.online) return null
  const paused = Boolean(playing.paused)
  return (
    <Button size="icon-xs" variant="ghost" aria-label={(paused ? "Play " : "Pause ") + playing.title} onClick={() => send(paused ? "play" : "pause")} className={cn("relative shrink-0 rounded-full text-foreground active:scale-[0.92]", className)}>
      <AnimatePresence initial={false} mode="popLayout">
        <motion.span key={paused ? "play" : "pause"} {...swap} className="grid place-items-center">{paused ? <Play className="fill-current" /> : <Pause className="fill-current" />}</motion.span>
      </AnimatePresence>
    </Button>
  )
}

/** The device's volume as a slider that follows the finger and sends once on release. */
export function VolumeSlider({ s, className }: { s: Seen; className?: string }) {
  const { deviceStates } = useRemyState()
  const send = useControl(s.d.id)
  const state = deviceStates[s.d.id]
  const [value, setValue] = useState(state?.volume ?? 0)
  useEffect(() => { if (state?.volume !== undefined) setValue(state.volume) }, [state?.volume])
  if (state?.volume === undefined || !s.online) return null
  const muted = Boolean(state.muted)
  const Icon = muted || value === 0 ? VolumeX : value < 40 ? Volume1 : Volume2
  return (
    <div className={cn("flex items-center gap-1.5", className)}>
      <button aria-label={muted ? "Unmute" : "Mute"} onClick={() => send(muted ? "unmute" : "mute")} className="grid size-6 shrink-0 place-items-center rounded-full text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 active:scale-[0.92]"><Icon className="size-3.5" /></button>
      <Slider.Root value={[muted ? 0 : value]} max={100} step={1} onValueChange={([v]) => setValue(v)} onValueCommit={([v]) => send("volume", v)} aria-label={s.d.name + " volume"} className="relative flex h-5 w-full min-w-16 touch-none items-center select-none">
        <Slider.Track className="relative h-[5px] grow overflow-hidden rounded-full bg-foreground/10"><Slider.Range className="absolute h-full rounded-full bg-foreground/70" /></Slider.Track>
        <Slider.Thumb className="block size-3.5 rounded-full bg-white shadow-[0_0_0_0.5px_rgb(0_0_0/0.12),0_1px_3px_rgb(0_0_0/0.2)] outline-none transition-transform duration-150 focus-visible:ring-2 focus-visible:ring-ring/50 active:scale-110" />
      </Slider.Root>
    </div>
  )
}

/** Volume behind a speaker button, for places too narrow for the slider. */
export function VolumeButton({ s }: { s: Seen }) {
  const { deviceStates } = useRemyState()
  const state = deviceStates[s.d.id]
  if (state?.volume === undefined || !s.online) return null
  const Icon = state.muted ? VolumeX : state.volume < 40 ? Volume1 : Volume2
  return (
    <Popover>
      <PopoverTrigger asChild><Button size="icon-xs" variant="ghost" aria-label={s.d.name + " volume"} className="shrink-0 rounded-full text-muted-foreground data-[state=open]:bg-muted"><Icon /></Button></PopoverTrigger>
      <PopoverContent side="bottom" align="center" className="w-[200px] rounded-full px-3 py-1.5"><VolumeSlider s={s} /></PopoverContent>
    </Popover>
  )
}

export function StopRun({ run }: { run: Run }) {
  const client = useClient()
  return <Button size="icon-xs" variant="ghost" aria-label={"Stop " + (run.label ?? run.title)} onClick={() => client.send({ type: "stop", run: run.id }, "run-" + run.id)} className="shrink-0 rounded-full text-faint hover:text-foreground active:scale-[0.92]"><Square className="size-2.5 fill-current" /></Button>
}

/** One agent on one line: its cursor, the task, the step it's on, where it runs, Stop. A stuck agent says why and offers a way out. */
export function RunRow({ run, where, className }: { run: Run; where?: string; className?: string }) {
  const client = useClient()
  const { runs, errors } = useRemyState()
  const color = agentColors[(run.slot ?? runs.indexOf(run)) % agentColors.length]
  const target = "run-" + run.id
  return (
    <div className={cn("py-2", className)}>
      <div className="flex min-w-0 items-center gap-2.5">
        <CuaCursor color={color} size={14} className="-mt-1 shrink-0" />
        <span className="min-w-0 shrink truncate text-[13.5px] font-medium">{run.title}</span>
        <span className={cn("min-w-0 flex-1 truncate text-small", run.stuck ? "text-coral" : "text-muted-foreground")}>{run.stuck ? run.stuck : run.step ? <ShimmerText>{run.step}</ShimmerText> : null}</span>
        {where && <span className="shrink-0 text-meta text-faint">{where}</span>}
        {!run.stuck && <StopRun run={run} />}
      </div>
      {run.stuck && (
        <div className="mt-2 ml-6 flex flex-wrap gap-1.5">
          <Button size="xs" className="rounded-full px-3 active:scale-[0.97]" onClick={() => client.send({ type: "open", target: run.app }, target)}>Take over in {run.app}</Button>
          <Button size="xs" variant="ghost" className="rounded-full px-3 active:scale-[0.97]" onClick={() => client.ask("Try another way: " + run.title)}>Try another way</Button>
          <Button size="xs" variant="ghost" className="rounded-full text-muted-foreground active:scale-[0.97]" onClick={() => client.send({ type: "stop", run: run.id }, target)}>Stop</Button>
        </div>
      )}
      <InlineError message={errors[target]} onDismiss={() => client.clearError(target)} />
    </div>
  )
}

export function AddDevice({ label, className }: { label?: string; className?: string }) {
  return (
    <button data-morph={morphId(addDevice)} onClick={() => openDetail(addDevice)} aria-label="Add a device" className={cn("flex shrink-0 items-center justify-center gap-1.5 rounded-full text-small text-muted-foreground outline-none transition-colors duration-150 hover:bg-muted/70 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 active:scale-[0.97]", label ? "h-8 px-3" : "size-8", className)}>
      <Plus className="size-3.5" />{label}
    </button>
  )
}

/** What needs him, one item at a time: a yes Remy is waiting on first, then the top of the feed. The arrows step through; All opens the inbox. */
export function NeedsOne({ go }: { go: (view: View) => void }) {
  const { feed, confirms, apps, loaded, connection } = useRemyState()
  const [i, setI] = useState(0)
  const items = feed.filter((f) => f.kind !== "due" && f.kind !== "invite" && !f.sent_at && !f.bundle).sort((a, b) => (a.rank ?? 50) - (b.rank ?? 50) || b.at - a.at)
  const total = confirms.length + items.length
  const at = Math.min(i, Math.max(0, total - 1))
  if (!loaded.feed) return connection === "offline" ? null : <Section title="Needs you"><div className="px-3"><Skeleton className="h-[104px] rounded-[14px]" /></div></Section>
  if (!total) return <Section title="Needs you"><p className="px-3 text-small text-muted-foreground">Nothing right now</p></Section>
  const confirm = confirms[at]
  const item = confirm ? undefined : items[at - confirms.length]
  const app = item && apps.find((a) => a.slug === item.app)
  const step = (d: number) => setI((at + d + total) % total)
  const nav = (
    <div className="flex items-center gap-0.5">
      <span className="mr-1 text-meta text-faint tabular">{at + 1} of {total}</span>
      <Button size="icon-xs" variant="ghost" aria-label="Previous" className="rounded-full text-muted-foreground" onClick={() => step(-1)} disabled={total < 2}><ChevronLeft /></Button>
      <Button size="icon-xs" variant="ghost" aria-label="Next" className="rounded-full text-muted-foreground" onClick={() => step(1)} disabled={total < 2}><ChevronRight /></Button>
      <Button size="xs" variant="ghost" className="rounded-full text-muted-foreground" onClick={() => go("inbox")}>All</Button>
    </div>
  )
  return (
    <Section title="Needs you" action={nav}>
      <div className="px-3">
        <AnimatePresence mode="popLayout" initial={false}>
          <motion.div key={confirm?.id ?? item?.id} initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -4, transition: { duration: 0.12 } }} transition={{ duration: 0.22, ease: [0.23, 1, 0.32, 1] }}>
            {confirm ? <ConfirmCard confirm={confirm} /> : item && (
              <PressRow label={item.title} detail={{ kind: "feed", id: item.id }} className="flex-col items-stretch gap-1 rounded-[14px] border bg-card px-3.5 py-3">
                <span className="flex items-center gap-2 text-small">
                  <AppLogo src={app?.logo} name={app?.name ?? item.app} className="size-4 rounded-[4px]" />
                  <span className="min-w-0 truncate font-medium">{item.from?.name ?? app?.name ?? item.app}</span>
                  <span className="min-w-0 flex-1 truncate text-right text-meta text-muted-foreground tabular">{item.chip ?? (item.due_at ? "due " + timeOf(item.due_at) : "")}</span>
                </span>
                <span className="truncate text-[15px] font-medium tracking-[-0.01em]">{item.title}</span>
                {item.snippet && <span className="line-clamp-2 text-small text-muted-foreground">{item.snippet}</span>}
              </PressRow>
            )}
          </motion.div>
        </AnimatePresence>
      </div>
    </Section>
  )
}

/** Remy's own suggestions, folded to one line until asked for. */
export function FromRemyFold() {
  const { suggestions, proactive } = useRemyState()
  const [open, setOpen] = useState(false)
  const n = suggestions.filter((s) => s.kind === "brief" || Boolean(s.source?.length)).length
  if ((proactive && !proactive.on) || !n) return null
  return (
    <div>
      <button onClick={() => setOpen(!open)} aria-expanded={open} className="flex h-7 w-full items-center gap-1.5 rounded-full px-3 text-small font-medium text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50">
        From Remy <span className="font-normal text-faint tabular">{n}</span>
        <ChevronDown className={cn("size-3.5 transition-transform duration-200", open && "rotate-180")} />
      </button>
      <AnimatePresence initial={false}>
        {open && <motion.div initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: "auto" }} exit={{ opacity: 0, height: 0 }} transition={{ duration: 0.24, ease: [0.23, 1, 0.32, 1] }} className="overflow-hidden [&_section>div:first-child]:hidden"><Proactive limit={3} /></motion.div>}
      </AnimatePresence>
    </div>
  )
}

export const frost = "rounded-[14px] border bg-card/85 backdrop-blur-xl"
export const tint = (color: string) => ({ "--c": color }) as CSSProperties

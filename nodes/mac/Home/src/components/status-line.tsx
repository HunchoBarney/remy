import { AnimatePresence, motion } from "motion/react"
import { Pause, Play, SkipForward } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { RemyCharacter, type CharacterState } from "@/components/remy-character"
import { AppLogo } from "@/components/app-logo"
import { StatusDot } from "@/vendor/boardui/status-dot"
import { useClient, useRemyState } from "@/state"
import { cn } from "@/lib/utils"

export function useCharacterState(): CharacterState {
  const { voice, runs, confirms, paused } = useRemyState()
  if (paused) return "idle"
  if (voice.state === "listening") return "listening"
  if (voice.state === "thinking") return "thinking"
  if (voice.state === "speaking") return "speaking"
  if (confirms.length) return "confirm"
  if (runs.some((r) => r.state === "running")) return "acting"
  return "idle"
}

export function StatusLine({ onApps }: { onApps: () => void }) {
  const client = useClient()
  const { voice, connection, paused, apps, nowPlaying } = useRemyState()
  const state = useCharacterState()
  const connected = apps
  const broken = apps.filter((a) => a.status !== "connected")
  const label = connection === "connecting" ? "Connecting…" : paused ? "Paused" : voice.state === "listening" ? "Listening" : voice.state === "thinking" ? "Thinking" : voice.state === "speaking" ? "Speaking" : state === "acting" ? "Working" : "Listening for you"
  return (
    <div className="rounded-xl px-2 py-1.5">
      <div className="flex items-center gap-2">
        <RemyCharacter state={state} level={voice.level} size={24} className={cn("shrink-0 transition-opacity duration-200", paused && "opacity-50")} label={label} />
        <div className="min-w-0 flex-1">
          <AnimatePresence mode="wait" initial={false}>
            <motion.p key={label} initial={{ opacity: 0, y: 2 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -2 }} transition={{ duration: 0.14 }} className="truncate text-[12px] font-medium" aria-live="polite">{label}</motion.p>
          </AnimatePresence>
          <p className="truncate text-[11px] text-muted-foreground">MacBook Pro</p>
        </div>
        <Button size="icon-xs" variant="ghost" aria-label={paused ? "Resume listening" : "Pause listening"} aria-pressed={paused} title={paused ? "Resume" : "Pause"} onClick={() => client.send({ type: "pause", on: !paused }, "pause")} className="shrink-0 rounded-full text-muted-foreground active:scale-[0.94]">
          {paused ? <Play className="fill-current" /> : <Pause className="fill-current" />}
        </Button>
      </div>
      <AnimatePresence initial={false}>
        {nowPlaying && (
          <motion.div key="playing" initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: "auto" }} exit={{ opacity: 0, height: 0 }} transition={{ duration: 0.2, ease: [0.23, 1, 0.32, 1] }} className="overflow-hidden">
            <div className="mt-1.5 flex items-center gap-2 pl-1" aria-label={`${nowPlaying.playing ? "Playing" : "Paused"}: ${nowPlaying.title}${nowPlaying.artist ? ` by ${nowPlaying.artist}` : ""}`} role="group">
              <AppLogo src={nowPlaying.artwork ?? `https://logos.composio.dev/api/${nowPlaying.app.toLowerCase()}`} name={nowPlaying.app} className={cn("size-[22px] rounded-[5px] transition-opacity duration-200 dark:bg-white dark:p-[2px]", !nowPlaying.playing && "opacity-50")} />
              <AnimatePresence mode="wait" initial={false}>
                <motion.div key={nowPlaying.title} initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.12 }} className="min-w-0 flex-1 leading-tight">
                  <p className="truncate text-[11.5px] font-medium">{nowPlaying.title}</p>
                  {nowPlaying.artist && <p className="truncate text-[11px] text-muted-foreground">{nowPlaying.artist}</p>}
                </motion.div>
              </AnimatePresence>
              <Button size="icon-xs" variant="ghost" aria-label={nowPlaying.playing ? "Pause music" : "Play music"} onClick={() => client.send({ type: "media", action: "toggle" }, "media")} className="shrink-0 rounded-full text-muted-foreground active:scale-[0.94]">
                {nowPlaying.playing ? <Pause className="size-3 fill-current" /> : <Play className="size-3 fill-current" />}
              </Button>
              <Button size="icon-xs" variant="ghost" aria-label="Next track" onClick={() => client.send({ type: "media", action: "next" }, "media")} className="-ml-1 shrink-0 rounded-full text-muted-foreground active:scale-[0.94]">
                <SkipForward className="size-3 fill-current" />
              </Button>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
      {connected.length > 0 && (
        <Popover>
          <PopoverTrigger asChild>
            <button className="mt-1.5 flex w-full items-center gap-1.5 rounded-lg px-1 py-1 text-left text-[11px] text-muted-foreground outline-none hover:bg-sidebar-accent/60 focus-visible:ring-2 focus-visible:ring-ring/60">
              <StatusDot color={broken.length ? "yellow" : "green"} />
              <span className="min-w-0 flex-1 truncate">{broken.length ? `${broken[0].name} needs you` : `${connected.length} apps healthy`}</span>
            </button>
          </PopoverTrigger>
          <PopoverContent side="top" align="start" className="w-60 p-1.5">
            <p className="px-2 pt-1 pb-1.5 text-[11.5px] font-semibold text-muted-foreground">Connected apps</p>
            <ul>
              {connected.map((a) => (
                <li key={a.slug} className="flex items-center gap-2 rounded-md px-2 py-1.5">
                  <AppLogo src={a.logo} name={a.name} className="size-4 rounded" />
                  <span className="min-w-0 flex-1 truncate text-[12.5px]">{a.name}</span>
                  <StatusDot color={a.status === "connected" ? "green" : "yellow"} />
                  <span className="text-[11px] text-muted-foreground">{a.status === "connected" ? "OK" : "Sign in again"}</span>
                </li>
              ))}
            </ul>
            <Button size="xs" variant="ghost" className="mt-1 w-full justify-start text-muted-foreground" onClick={onApps}>Manage apps</Button>
          </PopoverContent>
        </Popover>
      )}
    </div>
  )
}

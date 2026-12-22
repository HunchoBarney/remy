import { MicOff, Pause, Play } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { RemyCharacter, type CharacterState } from "@/components/remy-character"
import { AppLogo } from "@/components/app-logo"
import { StatusDot } from "@/vendor/boardui/status-dot"
import { useClient, useRemyState } from "@/state"
import { cn } from "@/lib/utils"
import { accountRows } from "@/bridge/connections"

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

function useStatusLabel(state: CharacterState) {
  const { connection, paused, settings, appOnly, voice } = useRemyState()
  if (paused) return "Paused"
  if (appOnly && voice.state !== "standby") return { listening: "Listening", thinking: "Thinking", speaking: "Speaking" }[voice.state]
  if (connection === "connecting") return "Connecting…"
  if (appOnly && connection === "offline") return "Offline"
  if (state === "thinking") return "Thinking"
  if (state === "acting") return "Working"
  if (state === "listening") return "Listening"
  if (state === "speaking") return "Speaking"
  if (appOnly) return settings?.talk && settings.wake?.listening ? "Listening for you" : "Online"
  return settings?.wake?.on === false ? "Not listening" : "Listening for you"
}

/** Whether the window's microphone is open (`settings.talk`): shown on every view, connected or not. */
export function useTalking() {
  const { voice, settings, appOnly, paused } = useRemyState()
  return appOnly && settings?.talk === true && !paused && voice.state !== "standby"
}

export function CloseMicrophone() {
  const client = useClient()
  if (!useTalking()) return null
  return (
    <Button size="icon-xs" variant="ghost" aria-label="Close microphone" title="Close microphone" onClick={() => client.send({ type: "voice.stop" }, "composer")} className="shrink-0 rounded-full bg-coral/12 text-coral hover:bg-coral/16 active:scale-[0.94]">
      <MicOff />
    </Button>
  )
}

function PauseButton() {
  const client = useClient()
  const { paused } = useRemyState()
  return (
    <Button size="icon-xs" variant="ghost" aria-label={paused ? "Resume Remy" : "Pause Remy"} aria-pressed={paused} title={paused ? "Resume Remy" : "Pause Remy"} onClick={() => client.send({ type: "pause", on: !paused }, "pause")} className="shrink-0 rounded-full text-muted-foreground active:scale-[0.94]">
      {paused ? <Play className="fill-current" /> : <Pause className="fill-current" />}
    </Button>
  )
}

/** The collapsed sidebar's status: Remy's mark, with what it's doing on hover, and its pause. */
export function StatusMark() {
  const { voice, paused } = useRemyState()
  const state = useCharacterState()
  const label = useStatusLabel(state)
  return (
    <div className="flex flex-col items-center gap-1 py-1">
      <Tooltip>
        <TooltipTrigger asChild>
          <span tabIndex={0} className="rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring/60"><RemyCharacter state={state} level={voice.level} size={24} className={cn("transition-opacity duration-200", paused && "opacity-50")} label={label} /></span>
        </TooltipTrigger>
        <TooltipContent side="right" sideOffset={10}>{label}</TooltipContent>
      </Tooltip>
      <CloseMicrophone />
      <PauseButton />
    </div>
  )
}

export function StatusLine({ onApps }: { onApps: () => void }) {
  const home = useRemyState()
  const { voice, paused } = home
  const state = useCharacterState()
  const connected = accountRows(home)
  const broken = connected.find(row => !row.healthy && (row.account.status !== "connected" || row.check && row.check.status !== "ok") && !home.hiddenNotices.includes(row.account.key ?? ""))
  const healthy = connected.every(row => row.healthy)
  const count = `${connected.length} ${connected.length === 1 ? "account" : "accounts"}`
  const label = useStatusLabel(state)
  return (
    <div className="rounded-xl px-2 py-1.5">
      <div className="flex items-center gap-2">
        <RemyCharacter state={state} level={voice.level} size={24} className={cn("shrink-0 transition-opacity duration-200", paused && "opacity-50")} label={label} />
        <div className="min-w-0 flex-1">
          <p className="truncate text-[12px] font-medium" aria-live="polite">{label}</p>
          <p className="truncate text-[11px] text-muted-foreground">MacBook Pro</p>
        </div>
        <CloseMicrophone />
        <PauseButton />
      </div>
      {connected.length > 0 && (
        <Popover>
          <PopoverTrigger asChild>
            <button className="mt-1.5 flex w-full items-center gap-1.5 rounded-lg px-1 py-1 text-left text-[11px] text-muted-foreground outline-none hover:bg-sidebar-accent/60 focus-visible:ring-2 focus-visible:ring-ring/60">
              <StatusDot color={healthy ? "green" : "yellow"} />
              <span className="min-w-0 flex-1 truncate">{broken ? `${broken.label} · ${broken.account.status === "connected" ? "Not checked" : "Signed out"}` : healthy ? `${count} healthy` : count}</span>
            </button>
          </PopoverTrigger>
          <PopoverContent side="top" align="start" className="w-60 p-1.5">
            <p className="px-2 pt-1 pb-1.5 text-[11.5px] font-semibold text-muted-foreground">Connected apps</p>
            <ul className="max-h-[50vh] overflow-auto">
              {connected.map(({ app, account, label, healthy, check }) => (
                <li key={account.key ?? app.slug} className="flex items-center gap-2 rounded-md px-2 py-1.5">
                  <AppLogo src={app.logo} name={app.name} className="size-4 rounded" />
                  <span className="min-w-0 flex-1 text-[12.5px] [overflow-wrap:anywhere]">{label}</span>
                  <StatusDot color={healthy ? "green" : "yellow"} />
                  <span className="text-[11px] text-muted-foreground">{account.status !== "connected" ? "Signed out" : healthy ? "Checked" : check?.status === "partial" ? "Incomplete" : check?.status === "failed" ? "Failed" : "Not checked"}</span>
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

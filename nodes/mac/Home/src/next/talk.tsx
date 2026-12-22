import { useEffect } from "react"
import { Mic, X } from "lucide-react"
import { toast } from "sonner"
import { useTalking } from "@/components/status-line"
import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"
import { useClient, useRemyState } from "@/state"

const doing = { listening: "Listening", thinking: "Thinking", speaking: "Speaking" }
/** The end of what he is saying, since the newest words are the ones to check. */
const newest = (words: string) => (words.length > 44 ? "…" + words.slice(-43).trimStart() : words)

/** Opens and closes the microphone, where the Mac and the brain both take speech. */
export function TalkButton() {
  const client = useClient()
  const { appOnly, settings, paused } = useRemyState()
  const talking = useTalking()
  if (!appOnly || !settings?.talk) return null
  const label = talking ? "Stop talking" : "Talk to Remy"
  return (
    <Button variant="ghost" size="icon-sm" aria-label={label} title={label} aria-pressed={talking} disabled={paused} onClick={() => client.send({ type: talking ? "voice.stop" : "voice.start" }, "composer")} className={cn("rounded-full", talking && "bg-coral text-white hover:bg-coral/85 hover:text-white dark:hover:bg-coral/85")}>
      <Mic />
    </Button>
  )
}

/** The open microphone, first in the bar on every area: what it is doing, his words as he says them, and the way to close it. */
export function OpenMicrophone() {
  const client = useClient()
  const { voice, errors } = useRemyState()
  const talking = useTalking()
  useEffect(() => {
    if (!errors.composer) return
    toast.error(errors.composer)
    client.clearError("composer")
  }, [client, errors.composer])
  if (!talking || voice.state === "standby") return null
  return (
    <div role="group" aria-label="Microphone open" className="flex h-7 shrink-0 items-center gap-1.5 rounded-full bg-coral pr-0.5 pl-2 text-small font-medium text-white">
      <Mic aria-hidden className="size-3.5 shrink-0" strokeWidth={2.25} />
      <span aria-live="polite" className="max-w-64 truncate max-[1000px]:sr-only">{newest(voice.partial.trim()) || doing[voice.state]}</span>
      <Button size="icon-xs" variant="ghost" aria-label="Close microphone" title="Close microphone" onClick={() => client.send({ type: "voice.stop" }, "composer")} className="rounded-full text-white hover:bg-white/20 hover:text-white"><X strokeWidth={2.5} /></Button>
    </div>
  )
}

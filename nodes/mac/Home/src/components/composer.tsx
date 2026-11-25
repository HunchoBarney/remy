import { useEffect, useRef, useState } from "react"
import { AnimatePresence, motion } from "motion/react"
import { ArrowUp, Mic } from "lucide-react"
import { VoiceBeam } from "voice-glow"
import { useTheme } from "next-themes"
import { Button } from "@/components/ui/button"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { Kbd } from "@/components/ui/kbd"
import { useClient, useRemyState } from "@/state"
import { cn } from "@/lib/utils"
import { InlineError } from "./inline-error"

const brand = ["#E85262", "#B8DC36", "#507EEC", "#F784AA"]

export function Composer({ autoFocus, className }: { autoFocus?: boolean; className?: string }) {
  const client = useClient()
  const { voice, errors, connection } = useRemyState()
  const { resolvedTheme } = useTheme()
  const [text, setText] = useState("")
  const [lastSent, setLastSent] = useState("")
  const area = useRef<HTMLTextAreaElement>(null)
  const level = useRef(0)
  level.current = voice.level
  const listening = voice.state === "listening"

  useEffect(() => {
    const el = area.current
    if (!el) return
    el.style.height = "auto"
    el.style.height = `${Math.min(el.scrollHeight, 120)}px`
  }, [text])

  const send = (value = text) => {
    const trimmed = value.trim()
    if (!trimmed) return
    client.ask(trimmed)
    setLastSent(trimmed)
    setText("")
  }

  return (
    <div className={className}>
      <VoiceBeam
        active={listening || voice.state === "thinking"}
        level={() => (listening ? level.current : 0.15)}
        colors={brand}
        theme={resolvedTheme === "dark" ? "dark" : "light"}
        className="rounded-2xl"
      >
        <div
          className={cn(
            "relative rounded-2xl border bg-card shadow-[0_1px_2px_rgb(0_0_0/0.04),0_4px_16px_-6px_rgb(0_0_0/0.08)] transition-[border-color,box-shadow] duration-200 ease-out",
            "focus-within:border-ring/50 focus-within:shadow-[0_0_0_3px_rgb(80_126_236/0.14)]"
          )}
        >
          <label htmlFor="ask" className="sr-only">Ask Remy</label>
          <textarea
            id="ask"
            ref={area}
            autoFocus={autoFocus}
            rows={1}
            value={listening ? voice.partial : text}
            readOnly={listening}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault()
                send()
              }
            }}
            placeholder={listening ? "Listening…" : "Ask Remy anything"}
            className="block w-full resize-none bg-transparent px-4 pt-3.5 pb-1 text-[14px] leading-[20px] outline-none placeholder:text-faint"
          />
          <div className="flex items-center gap-2 px-2.5 pb-2.5">
            <span className="min-w-0 flex-1 truncate pl-1.5 text-[11.5px] text-muted-foreground">
              <AnimatePresence mode="wait" initial={false}>
                <motion.span
                  key={voice.state}
                  initial={{ opacity: 0, y: 3 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: -3 }}
                  transition={{ duration: 0.16, ease: "easeOut" }}
                  className="inline-block"
                >
                  {listening ? "Listening. Typed and spoken turns land in one chat." : voice.state === "thinking" ? "Remy is thinking…" : connection === "offline" ? "Offline. Remy will send this when it's back." : (
                    <>Or say <span className="text-foreground/80">“Hey Remy”</span> anywhere</>
                  )}
                </motion.span>
              </AnimatePresence>
            </span>
            <Tooltip>
              <TooltipTrigger asChild>
                <Button variant="ghost" size="icon-sm" aria-label="Talk to Remy" aria-pressed={listening} onClick={() => client.send({ type: "voice.start" }, "composer")} className={cn("rounded-full", listening && "bg-coral/12 text-coral hover:bg-coral/16")}>
                  <Mic />
                </Button>
              </TooltipTrigger>
              <TooltipContent>Talk <Kbd>⌃⌥Space</Kbd></TooltipContent>
            </Tooltip>
            <Button size="icon-sm" aria-label="Send" disabled={!text.trim() || listening} onClick={() => send()} className="rounded-full transition-[opacity,transform] duration-150 active:scale-[0.96]">
              <ArrowUp />
            </Button>
          </div>
        </div>
      </VoiceBeam>
      <InlineError message={errors.composer} onRetry={lastSent ? () => send(lastSent) : undefined} onDismiss={() => client.clearError("composer")} />
    </div>
  )
}

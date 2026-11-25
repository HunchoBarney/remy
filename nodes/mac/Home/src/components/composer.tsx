import { useEffect, useRef, useState } from "react"
import { ArrowUp, Mic } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { Kbd } from "@/components/ui/kbd"
import { useClient, useRemyState } from "@/state"
import { cn } from "@/lib/utils"
import { InlineError } from "./inline-error"

export function Composer({ autoFocus, className }: { autoFocus?: boolean; className?: string }) {
  const client = useClient()
  const { voice, errors } = useRemyState()
  const [text, setText] = useState("")
  const [lastSent, setLastSent] = useState("")
  const area = useRef<HTMLTextAreaElement>(null)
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
      <div>
        <div
          className={cn(
            "relative rounded-[22px] border bg-card shadow-[0_1px_2px_rgb(0_0_0/0.04)] transition-[border-color,box-shadow] duration-200 ease-out",
            "focus-within:border-ring/50 focus-within:shadow-[0_0_0_3px_rgb(80_126_236/0.14)]"
          )}
        >
          <div className="flex items-end gap-1.5 py-1.5 pr-1.5 pl-4">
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
            placeholder={listening ? "Listening…" : "Ask Remy"}
            className="block min-h-8 w-full flex-1 resize-none bg-transparent py-1.5 text-[14px] leading-[20px] outline-none placeholder:text-faint"
          />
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
      </div>
      <InlineError message={errors.composer} onRetry={lastSent ? () => send(lastSent) : undefined} onDismiss={() => client.clearError("composer")} />
    </div>
  )
}

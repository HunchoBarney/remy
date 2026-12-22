import { useEffect, useRef } from "react"
import { ArrowUp, History, Mic, PenLine, Reply, Square, Video, type LucideIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem, DropdownMenuLabel, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { reviewMail } from "@/lib/inbox"
import { DRAFT_BATCH } from "@/bridge/client"
import { clock } from "@/lib/clock"
import { useNextEvent } from "./next-up"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { useClient, useRemyState } from "@/state"
import { cn } from "@/lib/utils"
import { InlineError } from "./inline-error"
import { RemyCharacter } from "./remy-character"

export function Composer({ autoFocus, className, onSend }: { autoFocus?: boolean; className?: string; onSend?: () => void }) {
  const client = useClient()
  const { appOnly, voice, errors, turns, feed, settings, paused, writing, composerDraft: text } = useRemyState()
  const { event } = useNextEvent()
  const area = useRef<HTMLTextAreaElement>(null)
  const composing = useRef(false)
  const picked = useRef(false)
  const talk = appOnly && settings?.talk === true
  const talking = talk && !paused && voice.state !== "standby"
  const listening = !appOnly && !paused && voice.state === "listening"

  useEffect(() => {
    const el = area.current
    if (!el) return
    el.style.height = "auto"
    el.style.height = `${Math.min(el.scrollHeight, 120)}px`
  }, [text])

  const eligible = feed.filter((f) => (f.kind === "reply" || f.kind === "mention") && !f.maybe_sent && f.reply_expected !== false)
  const replies = eligible.filter((f) => f.from && (f.reply_expected === undefined || !reviewMail(f))).sort((a, b) => (a.rank ?? 50) - (b.rank ?? 50))
  const drafts = eligible.filter((f) => (f.app === "gmail" || f.app === "slack") && !reviewMail(f))
  const ready: { label: string; Icon: LucideIcon }[] = []
  if (replies[0]) ready.push({ label: `Reply to ${replies[0].from!.name.split(" ")[0]}`, Icon: Reply })
  if (event?.link && event.start - clock() < 2 * 3_600_000) ready.push({ label: `Join ${event.title}`, Icon: Video })
  if (!autoFocus && drafts.length > 1) ready.push({ label: `Draft ${Math.min(DRAFT_BATCH, drafts.length)} replies`, Icon: PenLine })
  const recents = [...new Set(turns.filter((t) => t.who === "you" && t.text.trim()).map((t) => t.text).reverse())].slice(0, 4)
  const starts = appOnly || ready.length || recents.length ? [] : ["Tidy my windows", "Start a 25-minute focus timer", "Play focus music"]
  const groups = [
    { title: "Ready", items: ready },
    { title: "Recent", items: recents.map((label) => ({ label, Icon: History })) },
    { title: "On this Mac", items: starts.map((label) => ({ label, Icon: null })) },
  ].filter(({ items }) => items.length > 0)

  const canSend = !paused && !listening && !writing["composer-request"] && !!text.trim()
  const send = () => {
    if (!canSend || composing.current) return
    void client.submitDraft()
    onSend?.()
  }

  return (
    <div className={cn("flex flex-col p-1", className)}>
      <div
        className={cn(
          "relative rounded-[22px] border bg-card shadow-[0_1px_2px_rgb(0_0_0/0.04)] transition-[border-color,box-shadow] duration-200 ease-out",
          "focus-within:border-ring/50 focus-within:shadow-[0_0_0_3px_rgb(80_126_236/0.14)]"
        )}
      >
        {talking && (
          <div className="flex items-center gap-2 px-3 pt-2.5">
            <RemyCharacter state={voice.state as Exclude<typeof voice.state, "standby">} size={22} className="shrink-0" />
            <p aria-live="polite" className={cn("line-clamp-2 min-w-0 flex-1 text-[13px] leading-[18px]", !voice.partial && "text-muted-foreground")}>
              {voice.partial || { listening: "Listening", thinking: "Thinking", speaking: "Speaking", standby: "" }[voice.state]}
            </p>
          </div>
        )}
        <div className="flex items-end gap-1.5 py-1.5 pr-1.5 pl-4">
          <label htmlFor="ask" className="sr-only">Ask Remy</label>
          <textarea
            id="ask"
            ref={area}
            autoFocus={autoFocus}
            rows={1}
            value={listening ? voice.partial : text}
            readOnly={listening}
            onChange={(e) => client.setComposerDraft(e.target.value)}
            onCompositionStart={() => { composing.current = true; client.beginComposerDraftEdit() }}
            onCompositionEnd={() => { composing.current = false }}
            onKeyDown={(e) => {
              if (e.key !== "Enter" || e.shiftKey || e.metaKey || composing.current || e.nativeEvent.isComposing || e.keyCode === 229) return
              e.preventDefault()
              if (!e.repeat) send()
            }}
            placeholder={paused ? "Resume Remy to ask" : listening ? "Listening…" : "Ask Remy"}
            className="block min-h-8 w-full flex-1 resize-none bg-transparent py-1.5 text-[14px] leading-[20px] outline-none placeholder:text-faint"
          />
          {groups.length > 0 && <DropdownMenu modal={false}>
            <DropdownMenuTrigger asChild>
              <Button variant="ghost" size="icon-sm" aria-label="Suggestions" title="Suggestions" disabled={paused || listening || !!text} className="rounded-full">
                <History />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="end" loop className="w-72 animate-none!"
              onCloseAutoFocus={(e) => {
                if (!picked.current) return
                picked.current = false
                e.preventDefault()
                area.current?.focus()
              }}
            >
              {groups.map(({ title, items }) => (
                <DropdownMenuGroup key={title}>
                  <DropdownMenuLabel className="text-xs text-muted-foreground">{title}</DropdownMenuLabel>
                  {items.map(({ label, Icon }) => (
                    <DropdownMenuItem key={label} disabled={paused || listening || !!text} onSelect={() => {
                      picked.current = true
                      client.setComposerDraft(label)
                    }}>
                      {Icon && <Icon />}<span className="truncate">{label}</span>
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuGroup>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>}
          {!appOnly && <Tooltip>
            <TooltipTrigger asChild>
              <Button variant="ghost" size="icon-sm" aria-label="Talk to Remy" aria-pressed={listening} disabled={paused || settings?.wake?.on === false} onClick={() => client.send({ type: "voice.start" }, "composer")} className={cn("rounded-full", listening && "bg-coral/12 text-coral hover:bg-coral/16")}>
                <Mic />
              </Button>
            </TooltipTrigger>
            <TooltipContent>Talk to Remy</TooltipContent>
          </Tooltip>}
          {talk && <Tooltip>
            <TooltipTrigger asChild>
              <Button variant="ghost" size="icon-sm" aria-label={talking ? "Stop talking" : "Talk to Remy"} aria-pressed={talking} disabled={paused} onClick={() => client.send({ type: talking ? "voice.stop" : "voice.start" }, "composer")} className={cn("rounded-full", talking && "bg-coral/12 text-coral hover:bg-coral/16")}>
                {talking ? <Square className="size-3! fill-current" /> : <Mic />}
              </Button>
            </TooltipTrigger>
            <TooltipContent>{talking ? "Stop talking" : "Talk to Remy"}</TooltipContent>
          </Tooltip>}
          <Button size="icon-sm" aria-label="Send" disabled={!canSend} onClick={send} className="rounded-full transition-[opacity,transform] duration-150 active:scale-[0.96]">
            <ArrowUp />
          </Button>
        </div>
      </div>
      <InlineError message={errors.composer} onDismiss={() => client.clearError("composer")} />
      <InlineError message={errors["composer-request"]} onDismiss={() => client.clearError("composer-request")} />
    </div>
  )
}

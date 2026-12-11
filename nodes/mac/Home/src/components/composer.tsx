import { useEffect, useRef, useState } from "react"
import { ArrowUp, History, Mic, PenLine, Reply, Video, type LucideIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Command, CommandGroup, CommandItem, CommandList } from "@/components/ui/command"
import { Popover, PopoverAnchor, PopoverContent } from "@/components/ui/popover"
import { openDetail } from "@/lib/detail"
import { DRAFT_BATCH } from "@/bridge/client"
import { clock } from "@/lib/clock"
import { useNextEvent } from "./next-up"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { useClient, useRemyState } from "@/state"
import { cn } from "@/lib/utils"
import { InlineError } from "./inline-error"

export function Composer({ autoFocus, className }: { autoFocus?: boolean; className?: string }) {
  const client = useClient()
  const { voice, errors, turns, feed, settings, paused, writing, composerDraft: text } = useRemyState()
  const { event } = useNextEvent()
  const [open, setOpen] = useState(false)
  const field = useRef<HTMLDivElement>(null)
  const area = useRef<HTMLTextAreaElement>(null)
  const composing = useRef(false)
  /** Chat focuses the field on open; only a person's own focus opens the suggestions over the transcript. */
  const autoFocused = useRef(Boolean(autoFocus))
  const listening = !paused && voice.state === "listening"

  useEffect(() => {
    const el = area.current
    if (!el) return
    el.style.height = "auto"
    el.style.height = `${Math.min(el.scrollHeight, 120)}px`
  }, [text])

  const replies = feed.filter((f) => (f.kind === "reply" || f.kind === "mention") && f.from).sort((a, b) => (a.rank ?? 50) - (b.rank ?? 50))
  const drafts = feed.filter((f) => (f.kind === "reply" || f.kind === "mention") && (f.app === "gmail" || f.app === "slack") && !f.maybe_sent)
  const held = ([
    replies[0] && { id: "reply", label: `Reply to ${replies[0].from!.name.split(" ")[0]}`, Icon: Reply, run: () => openDetail({ kind: "feed", id: replies[0].id }) },
    event?.link && event.start - clock() < 2 * 3_600_000 && { id: "join", label: `Join ${event.title}`, Icon: Video, run: () => client.send({ type: "open", target: event.link! }) },
    !autoFocus && drafts.length > 1 && { id: "drafts", label: `Draft ${Math.min(DRAFT_BATCH, drafts.length)} replies`, Icon: PenLine, run: () => window.dispatchEvent(new Event("remy:draft-all")) },
  ].filter(Boolean) as { id: string; label: string; Icon: LucideIcon; run: () => void }[])
  const recents = [...new Set(turns.filter((t) => t.who === "you").map((t) => t.text).reverse())].slice(0, 4)
  const starts = held.length || recents.length ? [] : ["Tidy my windows", "Start a 25-minute focus timer", "Play focus music"]
  const show = open && !paused && !text && !listening && held.length + recents.length + starts.length > 0
  const pick = (run: () => void) => { setOpen(false); run() }

  const sending = writing["composer-request"]
  const send = (prompt?: string) => {
    if (!paused) void client.submitDraft(prompt ?? (composing.current ? text : undefined))
  }

  return (
    <Command loop shouldFilter={false} className={cn("h-auto overflow-visible rounded-none bg-transparent text-foreground", className)}>
      <Popover open={show} onOpenChange={(o) => !o && setOpen(false)}>
      <PopoverAnchor asChild>
        <div
          ref={field}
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
            onChange={(e) => client.setComposerDraft(e.target.value)}
            onCompositionStart={() => { composing.current = true; client.beginComposerDraftEdit() }}
            onCompositionEnd={() => { composing.current = false }}
            onFocus={() => { if (autoFocused.current) autoFocused.current = false; else setOpen(true) }}
            onClick={() => setOpen(true)}
            onKeyDown={(e) => {
              if (!show && !e.metaKey) e.stopPropagation()
              else if (e.key === "Enter" || e.key === "ArrowDown" || e.key === "ArrowUp") return
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault()
                send()
              }
            }}
            placeholder={paused ? "Resume Remy to ask" : listening ? "Listening…" : "Ask Remy"}
            className="block min-h-8 w-full flex-1 resize-none bg-transparent py-1.5 text-[14px] leading-[20px] outline-none placeholder:text-faint"
          />
            <Tooltip>
              <TooltipTrigger asChild>
                <Button variant="ghost" size="icon-sm" aria-label="Talk to Remy" aria-pressed={listening} disabled={paused || settings?.wake?.on === false} onClick={() => client.send({ type: "voice.start" }, "composer")} className={cn("rounded-full", listening && "bg-coral/12 text-coral hover:bg-coral/16")}>
                  <Mic />
                </Button>
              </TooltipTrigger>
              <TooltipContent>Talk to Remy</TooltipContent>
            </Tooltip>
            <Button size="icon-sm" aria-label="Send" disabled={paused || !text.trim() || listening || sending} onClick={() => send()} className="rounded-full transition-[opacity,transform] duration-150 active:scale-[0.96]">
              <ArrowUp />
            </Button>
          </div>
        </div>
      </PopoverAnchor>
      <PopoverContent align="start" sideOffset={6} onOpenAutoFocus={(e) => e.preventDefault()} onCloseAutoFocus={(e) => e.preventDefault()} onInteractOutside={(e) => field.current?.contains(e.target as Node) && e.preventDefault()} className="w-[var(--radix-popover-trigger-width)] p-1">
        <CommandList className="max-h-[320px]">
          {held.length > 0 && (
            <CommandGroup heading="Ready">
              {held.map(({ id, label, Icon, run }) => <CommandItem key={id} value={id} onSelect={() => pick(run)}><Icon />{label}</CommandItem>)}
            </CommandGroup>
          )}
          {recents.length > 0 && (
            <CommandGroup heading="Recent">
              {recents.map((r) => <CommandItem key={r} value={`recent:${r}`} onSelect={() => pick(() => send(r))}><History /><span className="truncate">{r}</span></CommandItem>)}
            </CommandGroup>
          )}
          {starts.length > 0 && (
            <CommandGroup heading="On this Mac">
              {starts.map((r) => <CommandItem key={r} value={`start:${r}`} onSelect={() => pick(() => send(r))}>{r}</CommandItem>)}
            </CommandGroup>
          )}
        </CommandList>
      </PopoverContent>
      </Popover>
      <InlineError message={errors.composer} onDismiss={() => client.clearError("composer")} />
      <InlineError message={errors["composer-request"]} onDismiss={() => client.clearError("composer-request")} />
    </Command>
  )
}

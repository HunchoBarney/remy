import { useEffect, useLayoutEffect, useRef, useState } from "react"
import { ChevronRight } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { useShown } from "@/hooks/use-awake"
import { outOfView } from "@/lib/out-of-view"
import { cn } from "@/lib/utils"
import type { Entry, Step } from "@/work/model"
import { whyNot } from "@/work/refused"
import { useStore } from "@/work/store"
import { lasted, Since } from "./bits"

/** How often what a command prints is read while he looks at it. */
export const EACH_MS = 1_000
type Shown = { text?: string; error?: string; gone?: true }
type Steps = Extract<Entry, { kind: "steps" }>

/** A thin ring going round while something works. */
export const Works = () => <svg ref={outOfView} viewBox="0 0 12 12" className="step-works size-3 text-blue" role="img" aria-label="Working" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round"><circle cx="6" cy="6" r="4.4" opacity="0.28" /><path d="M6 1.6 A4.4 4.4 0 0 1 10.4 6" /></svg>

/** For what may be there the next time. */
export const TryAgain = ({ onClick }: { onClick: () => void }) => <Button size="xs" className="rounded-full" onClick={onClick}>Try again</Button>

/** How a command ended, in words. */
export function endOf({ going, failed, exit, ms }: Step): string | undefined {
  if (going !== undefined || (exit === undefined && ms === undefined && !failed)) return undefined
  const how = exit ? "Ended with exit code " + exit : exit === undefined && failed ? "Didn’t finish" : "Finished"
  return ms === undefined ? how : how + (how === "Finished" ? " in " : " after ") + (ms < 1000 ? "less than a second" : lasted(0, ms))
}

/** What a step printed so far or changed. It is read from the computer that did it, each second while the step goes on and once more when it ends. */
function useOutput({ id, going }: Step): [Shown, () => void] {
  const { source } = useStore()
  const [now, setNow] = useState<Shown>({})
  const [again, setAgain] = useState(0)
  const ended = going === undefined, live = useShown() && !ended
  const { run, step } = id!
  useEffect(() => {
    let gone = false, timer: ReturnType<typeof setTimeout> | undefined
    const read = async () => {
      const next: Shown = await source.output!({ run, step }).then((text) => ({ text }), whyNot)
      if (gone) return
      setNow((was) => (next.error === undefined ? next : { ...next, text: was.text }))
      if (live) timer = setTimeout(() => void read(), EACH_MS)
    }
    void read()
    return () => { gone = true; clearTimeout(timer) }
  }, [source, run, step, live, ended, again])
  return [now, () => { setNow({}); setAgain((n) => n + 1) }]
}

/** Lines that were added and taken out, in their colours. */
const Changed = ({ text }: { text: string }) => text.split("\n").map((line, i) => <span key={i} className={/^\+(?!\+\+)/.test(line) ? "text-event-green" : /^-(?!--)/.test(line) ? "text-event-red" : undefined}>{line + "\n"}</span>)

function Output({ step }: { step: Step }) {
  const [{ text, error, gone }, again] = useOutput(step)
  const box = useRef<HTMLPreElement>(null)
  const end = useRef(Boolean(step.command))
  useLayoutEffect(() => { if (end.current && box.current) box.current.scrollTop = box.current.scrollHeight }, [text])
  return <>
    {text ? <pre ref={box} tabIndex={0} aria-label={step.command ? "What it printed" : "What it did"} onScroll={({ currentTarget: b }) => { if (step.command) end.current = b.scrollHeight - b.scrollTop - b.clientHeight < 24 }} className="max-h-72 overflow-auto whitespace-pre-wrap outline-none wrap-anywhere focus-visible:ring-2 focus-visible:ring-ring/60">{step.command ? text : <Changed text={text} />}</pre>
      : text === undefined ? !error && <Skeleton className="my-1 h-3.5 w-40" /> : <p className="font-sans text-small">{step.going !== undefined ? "Nothing printed yet" : step.command ? "It printed nothing" : "Nothing more to show"}</p>}
    {error && <p role="status" className="font-sans text-small text-pretty">{error}{!gone && <> <TryAgain onClick={again} /></>}</p>}
  </>
}

/** Counts of lines added and removed keep their colours. */
const tinted = (text: string) => text.split(" ").map((word, n) => <span key={n} className={/^\+\d+$/.test(word) ? "text-event-green" : /^[−-]\d+$/.test(word) ? "text-event-red" : undefined}>{n > 0 && " "}{word}</span>)

/** One thing it did. It opens to what a command printed, or to what else there is of it. */
export function StepLine({ step, opened }: { step: Step; opened?: () => void }) {
  const { source } = useStore()
  const [open, setOpen] = useState(false)
  const { text, output, failed, command, more, going, exit, ms } = step
  const reads = Boolean(more && source.output)
  const opens = reads || command || (output !== undefined && (output.length >= 32 || output.includes("\n")))
  const side = "ml-auto shrink-0 font-sans text-small"
  // Open, the line shows all of its words, so what is below it says neither the command nor the end a second time.
  const told = command && output !== undefined && text.endsWith(output)
  const line = <>
    {going !== undefined && <span className="-mr-1.5 grid shrink-0 place-items-center"><Works /></span>}
    <span className={cn("min-w-0", open ? "wrap-anywhere" : "truncate", failed && "text-destructive")} title={open ? undefined : text}>{text}</span>
    {going !== undefined ? <span className={side}><Since from={going} /></span>
      : open ? null
      : exit ? <span className={side}>Exit {exit}</span>
      : command ? ms !== undefined && ms >= 1000 && <span className={cn(side, "tabular")}>{lasted(0, ms)}</span>
      : output && !opens && <span className={cn(side, failed && "text-destructive")}>{tinted(output)}</span>}
  </>
  if (!opens) return <p className="flex min-w-0 gap-3 font-mono text-small leading-[19px] text-foreground/60">{line}</p>
  const end = command && endOf(step)
  return (
    <details open={open} onToggle={({ currentTarget }) => { setOpen(currentTarget.open); if (currentTarget.open) opened?.() }} className="group/step font-mono text-small leading-[19px] text-foreground/60">
      <summary className="flex min-w-0 cursor-default list-none gap-3 rounded outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60">{line}<ChevronRight className={cn("size-3 shrink-0 self-center transition-transform group-open/step:rotate-90", going === undefined && (open || !exit && !(command && ms !== undefined && ms >= 1000)) && "ml-auto")} /></summary>
      {open && <div className="my-1 space-y-1 rounded-lg bg-foreground/[0.045] px-2.5 py-1.5 text-small">
        {output && !told && (command || !reads) && <pre className={cn("overflow-auto whitespace-pre-wrap wrap-anywhere", command ? "max-h-28 text-foreground/85" : "max-h-56")}>{command && "$ "}{output}</pre>}
        {reads ? <Output step={step} /> : command && <p className="font-sans text-small">What this printed wasn’t kept</p>}
        {end && <p className="font-sans text-small">{end}</p>}
      </div>}
    </details>
  )
}

/** Whether the last thing in a conversation is a step that goes on, which then says itself what is happening. */
export const goesOn = (entries?: readonly { kind: string }[]) => { const last = entries?.at(-1) as Entry | undefined; return last?.kind === "steps" && last.items.at(-1)?.going !== undefined }

export function Steps({ entry, open }: { entry: Steps; /** They show without a press. */ open?: boolean }) {
  // One he opened while it was the only one stays in front of him when more come.
  const [kept, setKept] = useState(false)
  const alone = entry.items.length === 1
  const steps = <div className="space-y-0.5">{entry.items.map((step, i) => <StepLine key={step.id ? step.id.run + step.id.step : i} step={step} opened={alone ? () => setKept(true) : undefined} />)}</div>
  if (open || alone || kept) return steps
  return (
    <details className="group/steps text-small text-muted-foreground">
      <summary className="flex w-fit cursor-default list-none items-center gap-1 rounded-md outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60">{entry.label}<ChevronRight className="size-3.5 transition-transform group-open/steps:rotate-90" /></summary>
      <div className="mt-1 border-l pl-3">{steps}</div>
    </details>
  )
}

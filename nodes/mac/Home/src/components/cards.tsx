import { clock as currentTime } from "@/lib/clock"
import { useEffect, useState, type CSSProperties, type ReactNode } from "react"
import { useReducedMotionConfig } from "motion/react"
import { useTheme } from "next-themes"
import { BadgeCheck, CircleAlert, Square, Undo2 } from "lucide-react"
import { toast } from "sonner"
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"
import { ShimmerText } from "@/vendor/boardui/agent-log"
import { RemyCharacter } from "./remy-character"
import type { ActivityItem, Confirm, Run } from "@/bridge/types"
import { clock, countdown } from "@/lib/format"
import { cn } from "@/lib/utils"
import { useClient, useRemyState } from "@/state"
import { AppIcon } from "./app-icon"
import { CuaCursor } from "./cua-cursor"
import { InlineError } from "./inline-error"
import { Heading, ROW_CARD, Rows, useNewRows } from "./row"
import { later } from "./later"
import { useAwake, useShown } from "@/hooks/use-awake"

const LAPS = 2
const BorderBeam = later(() => import("border-beam").then((m) => m.BorderBeam))

/** In the new app its rows sit on one surface, unless they are `plain`. */
export function Section({ title, action, children, className, plain }: { title: string; action?: ReactNode; children: ReactNode; className?: string; plain?: boolean }) {
  if (useNewRows()) return (
    <section className={className} aria-label={title}>
      <Heading title={title} action={action} />
      {plain ? children : <Rows>{children}</Rows>}
    </section>
  )
  return (
    <section className={className} aria-label={title}>
      <div className="mb-1 flex h-7 items-center justify-between gap-2 px-3">
        <h2 className="text-small font-medium text-muted-foreground">{title}</h2>
        {action}
      </div>
      {children}
    </section>
  )
}

/** The count a list keeps folded, and the way to see it: nothing is hidden without saying how much. */
export function ShowMore({ hidden, open, onToggle, className, allowWhileStale }: { hidden: number; open: boolean; onToggle: () => void; className?: string; allowWhileStale?: boolean }) {
  if (hidden <= 0) return null
  return (
    <Button data-live={allowWhileStale || undefined} size="xs" variant="ghost" className={cn("rounded-full text-muted-foreground", className)} aria-expanded={open} onClick={onToggle}>
      {open ? "Show fewer" : `Show ${hidden} more`}
    </Button>
  )
}

export function Empty({ children }: { children: ReactNode }) {
  const rows = useNewRows()
  return <p className={cn("px-3 py-2 text-small text-muted-foreground", rows && "px-3.5 py-3")}>{children}</p>
}

const verbs = { send: "Send", delete: "Delete", pay: "Pay", other: "Allow" } as const

export function ConfirmCard({ confirm, row: rows }: { confirm: Confirm; /** Among other rows, on their surface. */ row?: boolean }) {
  const client = useClient()
  const { errors, writing } = useRemyState()
  const { resolvedTheme } = useTheme()
  const awake = useAwake()
  const shown = useShown()
  const reduce = Boolean(useReducedMotionConfig())
  const [now, setNow] = useState(currentTime())
  const [seen, setSeen] = useState<number>()
  useEffect(() => {
    if (!shown) return
    setNow(currentTime())
    const timer = setInterval(() => setNow(currentTime()), 1000)
    return () => clearInterval(timer)
  }, [shown])
  useEffect(() => {
    if (awake && seen === undefined) setSeen(currentTime())
  }, [awake, seen])
  const target = `confirm-${confirm.id}`
  const answer = (yes: boolean) => client.answerConfirm(confirm.id, yes)
  const answering = Boolean(writing[target])
  const late = confirm.expires_at - now < 60_000
  const beam = !rows && awake && !reduce && (late || seen === undefined || now - seen < LAPS * 3200)
  return (
    <div className="relative">
      <div data-live data-clear className={rows ? undefined : "rounded-[14px] border bg-card p-3"}>
        <div className="flex items-center gap-2 text-small text-muted-foreground">
          <span className="size-1.5 rounded-full bg-coral" />
          <span className="font-medium text-foreground/90">Needs your yes</span>
          {confirm.app && <span>· {confirm.app}</span>}
          <span className={cn("ml-auto tabular transition-colors", late && "text-coral")}>Cancels in {countdown(confirm.expires_at, now)}</span>
        </div>
        <p className={cn("text-body text-pretty wrap-anywhere", rows ? "mt-1" : "mt-2")}>{confirm.prompt}</p>
        {confirm.breakdown?.length ? (
          <ul aria-label="Biggest senders" className="mt-2 divide-y divide-border/60 rounded-[10px] border text-small">
            {confirm.breakdown.map((row, i) => (
              <li key={i} className="flex items-baseline gap-3 px-2.5 py-1.5">
                <span className="min-w-0 flex-1 truncate" title={row.label}>{row.label}</span>
                <span className="shrink-0 tabular text-muted-foreground">{row.count.toLocaleString("en-US")}</span>
              </li>
            ))}
          </ul>
        ) : null}
        <div className="mt-2.5 flex gap-2">
          <Button size="sm" variant={confirm.kind === "delete" ? "destructive" : "default"} disabled={answering} onClick={() => answer(true)} className="rounded-full px-3.5">
            {verbs[confirm.kind]}
          </Button>
          <Button size="sm" variant="ghost" disabled={answering} onClick={() => answer(false)} className="rounded-full px-3">Not now</Button>
        </div>
        <InlineError message={errors[target]} onDismiss={() => client.clearError(target)} />
      </div>
      {!rows && <div className="pointer-events-none absolute inset-0" aria-hidden>
        <BorderBeam size="md" colorVariant="sunset" theme={resolvedTheme === "dark" ? "dark" : "light"} strength={0.55} duration={3.2} borderRadius={14} className={cn("size-full", !beam && "beam-rest")}>{null}</BorderBeam>
      </div>}
    </div>
  )
}

export function StuckRunActions({ run, className }: { run: Run; className: string }) {
  const client = useClient()
  const { writing, errors } = useRemyState()
  const target = `run-${run.id}`
  const retry = `retry-run-${run.id}`
  return (
    <>
      <div className={cn("mt-2 flex flex-wrap gap-1.5", className)}>
        <Button size="xs" className="rounded-full px-3" onClick={() => client.send({ type: "open", target: run.app }, target)}>Take over in {run.app}</Button>
        <Button size="xs" variant="outline" className="rounded-full px-3" disabled={writing[retry]} onClick={(event) => {
          if (event.detail > 1) return
          void client.write({ type: "request", via: "typed", text: `Try another way: ${run.title}`, receipt: true }, retry, "ok")
        }}>Try another way</Button>
        <Button size="xs" variant="ghost" className="rounded-full text-muted-foreground" disabled={writing[target]} onClick={() => client.stopRun(run.id)}>Stop</Button>
      </div>
      <InlineError message={errors[retry]} onDismiss={() => client.clearError(retry)} />
    </>
  )
}

/** A live run, edged in its cursor's colour so the card and the cursor on the Mac read as one. Dense when four or more run at once: one line, a smaller thumbnail. */
export function RunCard({ run, color, dense }: { run: Run; color: string; dense?: boolean }) {
  const client = useClient()
  const { errors, writing } = useRemyState()
  const reduce = useReducedMotionConfig()
  const target = `run-${run.id}`
  const running = run.state === "running"
  const finished = run.state === "done" || run.state === "stopped" || run.state === "failed"
  const stuck = running && run.stuck
  const reason = stuck ? run.stuck : run.state === "waiting" ? run.step : undefined
  const minutes = run.started_at ? Math.max(1, Math.round((currentTime() - run.started_at) / 60_000)) : undefined
  const [big, setBig] = useState(false)
  return (
    <div className={cn("flex gap-3", useNewRows() ? "shared-row px-3.5 py-2" : cn("rounded-xl border bg-card px-3", dense ? "py-1.5" : "py-2", run.frame && !finished && "pl-2"))}>
      {run.frame && !finished && (
        <>
          <button onClick={() => setBig(true)} aria-label={`Watch ${run.app}`} className={cn("relative shrink-0 overflow-hidden rounded-[7px] border bg-muted outline-none", "transition-transform active:scale-[0.97] focus-visible:ring-2 focus-visible:ring-ring/50", dense ? "h-[28px] w-[44px] self-center" : "h-[44px] w-[70px]")}>
            <img src={run.frame} alt="" className="size-full object-cover object-top" draggable={false} />
            {running && <span className="absolute top-1 left-1 size-1.5 rounded-full bg-coral shadow-[0_0_0_2px_rgb(255_255_255/0.8)]" aria-hidden />}
          </button>
          <Dialog open={big} onOpenChange={setBig}>
            <DialogContent aria-describedby={undefined} className="gap-2 p-2 sm:max-w-[760px]">
              <DialogTitle className="px-1.5 pt-1 text-small font-medium">{run.title} <span className="font-normal text-muted-foreground">· {run.app}{run.stage ? ` · ${run.stage.n} of ${run.stage.of}` : ""}</span></DialogTitle>
              <img src={run.frame} alt={`${run.app}, ${run.step ?? ""}`} className="w-full rounded-[8px] border" />
            </DialogContent>
          </Dialog>
        </>
      )}
      <div className="@container min-w-0 flex-1 self-center">
      <div className="flex items-center gap-2.5">
        <RemyCharacter state={finished ? (run.state === "done" ? "done" : "idle") : stuck ? "error" : running ? "acting" : "confirm"} size={20} className="shrink-0" label={stuck ? "Stuck" : running ? "Working" : run.state} />
        <div className="flex min-w-0 flex-1 items-baseline gap-2">
          <span className="flex shrink-0 items-center gap-1 self-center">
            <CuaCursor color={color} size={14} className="-mt-1.5" />
            {run.label && <span className="agent-tag" style={{ "--c": color } as CSSProperties}>{run.label}</span>}
          </span>
          <p className="max-w-[55%] min-w-[5rem] truncate text-body font-medium" title={run.title}>{run.title}</p>
          <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden text-small text-muted-foreground">
            {run.app && <><span className="shrink-0 @max-[460px]:hidden">{run.app}</span>{!reason && <span className="shrink-0 text-faint @max-[460px]:hidden">·</span>}</>}
            {reason ? null : running && run.step ? (
              <span className="min-w-0 flex-1 truncate" title={run.step}><ShimmerText>{run.step}</ShimmerText></span>
            ) : (
              <span className="min-w-0 flex-1 truncate" title={run.step}>{run.step}</span>
            )}
            {running && run.stage ? <span className="shrink-0 tabular text-faint">· {run.stage.n} of {run.stage.of}</span> : running && minutes !== undefined && <span className="shrink-0 tabular text-faint">· {minutes} min</span>}
          </div>
        </div>
        {!finished && !stuck && (
          <Button size="xs" variant="ghost" disabled={writing[target]} onClick={() => client.stopRun(run.id)} className="rounded-full text-muted-foreground">
            <Square className="size-2.5 fill-current" /> Stop
          </Button>
        )}
      </div>
      {reason && <p className="mt-1 ml-[30px] line-clamp-3 text-small text-coral wrap-anywhere text-pretty" title={reason}>{reason}</p>}
      {stuck && <StuckRunActions run={run} className="ml-[30px]" />}
      {running && !stuck && run.progress !== undefined && (
        <div className="mt-1.5 ml-[30px] h-[2px] overflow-hidden rounded-full bg-muted">
          <div className={cn("h-full origin-left rounded-full motion-reduce:transition-none", !reduce && "transition-transform duration-600 ease-[cubic-bezier(0.23,1,0.32,1)]")} style={{ background: color, transform: `scaleX(${run.progress})` }} />
        </div>
      )}
      <InlineError message={errors[target]} onRetry={() => client.stopRun(run.id)} onDismiss={() => client.clearError(target)} />
      </div>
    </div>
  )
}

/** A finished run that changed something: what changed, then keep it or undo all of it. */
export function ReviewCard({ run }: { run: Run }) {
  const client = useClient()
  const { writing, errors } = useRemyState()
  const changes = run.changes ?? []
  const target = `review-${run.id}`
  const review = async (keep: boolean) => {
    if (keep) {
      if (await client.write({ type: "run.review", run: run.id, keep }, target, "ok")) client.finishReview(run.id)
      return
    }
    const result = await client.write({ type: "run.review", run: run.id, keep, receipt: true }, target, "run.reviewed", 60_000)
    if (!result) return
    if (result.undone.length) toast.success(`Undid ${result.undone.length} ${result.undone.length === 1 ? "change" : "changes"}`)
  }
  return (
    <div className={useNewRows() ? ROW_CARD : "rounded-xl border bg-card px-3 py-2.5"}>
      <div className="flex items-center gap-2.5">
        <RemyCharacter state="done" size={20} className="shrink-0" label="Done" />
        <p className="min-w-0 flex-1 truncate text-body font-medium" title={run.title}>{run.title}</p>
        {run.started_at && <span className="shrink-0 text-small text-faint tabular">{Math.max(1, Math.round((currentTime() - run.started_at) / 60_000))} min</span>}
      </div>
      <ul className="mt-2 ml-[30px] space-y-1">
        {changes.map((c, i) => (
          <li key={`${i}:${c.activity ?? c.text}`} className="flex items-center gap-2 text-small">
            <AppIcon app={c.app} className="size-4" />
            <span className="min-w-0 flex-1 truncate" title={c.text}>{c.text}</span>
          </li>
        ))}
      </ul>
      <div className="mt-2.5 ml-[30px] flex gap-1.5">
        <Button size="xs" className="rounded-full px-3" disabled={writing[target]} onClick={() => review(true)}>Keep</Button>
        <Button size="xs" variant="ghost" className="rounded-full px-3 text-muted-foreground" disabled={run.undoRetryable === false || writing[target]} onClick={() => review(false)}><Undo2 /> Undo</Button>
      </div>
      <InlineError message={errors[target]} />
    </div>
  )
}

export function ActivityRow({ item, onUndo }: { item: ActivityItem; onUndo: (item: ActivityItem) => void }) {
  const client = useClient()
  const { errors, writing } = useRemyState()
  return (
    <div className="group flex min-h-11 items-center gap-3 rounded-lg px-2 py-1.5 transition-colors hover:bg-muted/60">
      <AppIcon app={item.app} />
      <div className="min-w-0 flex-1">
        <p className={cn("truncate text-[13px] transition-colors", item.undone && "text-muted-foreground line-through decoration-faint")} title={item.text}>{item.text}</p>
        {errors[`undo-${item.id}`] ? (
          <p className="text-[11.5px] text-destructive">{errors[`undo-${item.id}`]}</p>
        ) : item.verified !== undefined && !item.undone ? (
          <p className="flex min-w-0 items-center gap-1 text-[11.5px] text-muted-foreground">
            {item.verified ? <BadgeCheck className="size-3 shrink-0 text-lime-600 dark:text-lime-400" /> : <CircleAlert className="size-3 shrink-0 text-coral" />}
            <span className="truncate">{item.verified ? "Checked it landed" : "Couldn't check it landed"}{item.afterYes ? " · after your yes" : ""}</span>
            {item.proof && <><span className="text-faint">·</span><button onClick={() => client.send({ type: "open", target: item.proof!.url })} className="shrink-0 text-foreground/80 underline decoration-faint underline-offset-2 hover:decoration-current">{item.proof.label}</button></>}
          </p>
        ) : null}
      </div>
      <span className="w-[58px] shrink-0 text-right text-[11.5px] text-muted-foreground tabular">{clock(item.at)}</span>
      <span className="w-[60px] shrink-0 text-right">
        {item.undone ? (
          <span className="text-[11.5px] text-muted-foreground">Undone</span>
        ) : item.undoable ? (
          <Button size="xs" variant="ghost" disabled={writing[`undo-${item.id}`]} onClick={() => onUndo(item)} className="rounded-full text-muted-foreground">
            <Undo2 /> Undo
          </Button>
        ) : null}
      </span>
    </div>
  )
}

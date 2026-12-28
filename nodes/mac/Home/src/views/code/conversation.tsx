import { memo, useLayoutEffect, useMemo, useRef, useState } from "react"
import { ArrowDown, ChevronRight, CircleAlert, CircleStop, Clock3, Eye, RefreshCw, Terminal } from "lucide-react"
import type { CodeClient, CodeStep, CodeThread } from "@/bridge/code"
import { Button } from "@/components/ui/button"
import { TextShimmer } from "@/components/ui/text-shimmer"
import { StatusDot } from "@/vendor/boardui/status-dot"
import { count, isActive, taskState, useActions, useCode, useOffline, useRequest, useThread, type TaskState } from "./parts"
import "./harness.css"

const SHOWN = 150

export function TaskStatus({ state, compact }: { state: TaskState; compact?: boolean }) {
  const { tone, label, why } = state
  return (
    <span className="inline-flex min-w-0 items-center gap-1 text-small text-muted-foreground" title={why ?? label}>
      {tone === "failed" ? <CircleAlert className="size-3.5 shrink-0 text-destructive" /> :
        tone === "stopped" ? <CircleStop className="size-3.5 shrink-0" /> :
        tone === "queued" ? <Clock3 className="size-3.5 shrink-0" /> :
        tone === "read" ? <Eye className="size-3.5 shrink-0" /> :
        <StatusDot color={tone === "needsYou" ? "yellow" : tone === "done" ? "green" : "indigo"} />}
      <span className={compact ? "sr-only" : "truncate"}>{label}{why && ` · ${why}`}</span>
    </span>
  )
}

/** Plain text with code set apart. Nothing in it becomes a link or a control. */
export const Prose = memo(function Prose({ text }: { text: string }) {
  return text.split(/^(```[^\n]*\n[\s\S]*?(?:^```[ \t]*$|$(?![\s\S])))/m).map((part, i) => {
    if (i % 2) return <pre key={i} tabIndex={0} className="code-block">{part.replace(/^```[^\n]*\n/, "").replace(/\n?```[ \t]*$/, "")}</pre>
    if (!part.trim()) return null
    return (
      <p key={i} className="text-[14px] leading-[21px] wrap-anywhere whitespace-pre-wrap">
        {part.replace(/^\n+|\n+$/g, "").split(/(`[^`\n]+`|\*\*[^*\n]+\*\*)/).map((bit, j) =>
          j % 2 === 0 ? bit : bit[0] === "`" ? <code key={j} className="code-word">{bit.slice(1, -1)}</code> : <strong key={j}>{bit.slice(2, -2)}</strong>)}
      </p>
    )
  })
})

const Command = memo(function Command({ step }: { step: CodeStep }) {
  const [open, setOpen] = useState(false)
  const at = step.text.indexOf("\n")
  const title = at < 0 ? step.text : step.text.slice(0, at)
  const label = <><Terminal className="size-4 shrink-0" /><span className="min-w-0 truncate group-open:wrap-anywhere group-open:whitespace-normal">{title}</span></>
  if (at < 0) return <p className="flex items-center gap-2 py-1 font-mono text-small text-muted-foreground">{label}</p>
  return (
    <details className="group text-small text-muted-foreground" onToggle={e => setOpen(e.currentTarget.open)}>
      <summary className="flex list-none items-center gap-2 rounded-md py-1 font-mono outline-ring">
        {label}<ChevronRight className="size-4 shrink-0 group-open:rotate-90" />
      </summary>
      {open && <pre tabIndex={0} className="mt-1 mb-2 max-h-64 overflow-auto pl-6 wrap-anywhere whitespace-pre-wrap">{step.text.slice(at + 1)}</pre>}
    </details>
  )
})

const Commands = memo(function Commands({ steps, live }: { steps: CodeStep[]; live: boolean }) {
  const [open, setOpen] = useState(false)
  if (steps.length < 4) return <div className="my-2">{steps.map((step, i) => <Command key={step.id ?? i} step={step} />)}</div>
  const last = steps.at(-1)!.text.split("\n", 1)[0]
  return (
    <details className="group/all my-2 text-small text-muted-foreground" onToggle={e => setOpen(e.currentTarget.open)}>
      <summary className="flex list-none items-center gap-2 rounded-md py-1 outline-ring">
        <Terminal className="size-4 shrink-0" />
        <span className="shrink-0 font-medium">{count(steps.length, "step")}</span>
        {live && !open && <span className="min-w-0 truncate font-mono">{last}</span>}
        <ChevronRight className="size-4 shrink-0 group-open/all:rotate-90" />
      </summary>
      {open && <div className="border-l pl-3">{steps.map((step, i) => <Command key={step.id ?? i} step={step} />)}</div>}
    </details>
  )
})

const Message = memo(function Message({ step }: { step: CodeStep }) {
  if (step.kind === "notice") return <p className="my-3 text-small wrap-anywhere whitespace-pre-wrap text-muted-foreground">{step.text}</p>
  return (
    <div className="mb-5">
      <h3 className="mb-1 text-small font-semibold text-muted-foreground">{step.kind === "user" ? "You" : "Codex"}</h3>
      <Prose text={step.text} />
      {step.kind === "assistant" && step.reportedModel && <p className="mt-1 text-small wrap-anywhere text-muted-foreground">Model reported by Codex: {step.reportedModel}</p>}
    </div>
  )
})

type Block = { steps: CodeStep[]; commands: boolean }
/** Runs of commands fold into one line. */
function blocksOf(steps: CodeStep[]) {
  const blocks: Block[] = []
  for (const step of steps) {
    const last = blocks.at(-1)
    if (step.kind === "tool" && last?.commands) last.steps.push(step)
    else blocks.push({ steps: [step], commands: step.kind === "tool" })
  }
  return blocks
}

/** Keeps each finished run of commands the same array between pushes, so it isn't drawn again. */
function useBlocks(steps: CodeStep[]) {
  const last = useRef<Block[]>([])
  const blocks = useMemo(() => {
    const kept = new Map(last.current.map(block => [block.steps[0], block]))
    return blocksOf(steps).map(block => {
      const before = kept.get(block.steps[0])
      return before && before.steps.length === block.steps.length && before.steps.every((step, i) => step === block.steps[i]) ? before : block
    })
  }, [steps])
  useLayoutEffect(() => { last.current = blocks }, [blocks])
  return blocks
}

const stages = { worktree: "Making its own copy of the project", uncommitted: "Bringing in uncommitted work", install: "Installing" }
function Preparing({ setup }: { setup: NonNullable<CodeThread["setup"]> }) {
  return (
    <ul className="my-3 space-y-1 text-small text-muted-foreground" aria-label="Getting ready">
      {setup.filter(s => s.status !== "skipped").map(({ stage, status, detail }) => (
        <li key={stage}>
          {status === "running" ? <TextShimmer as="span">{stages[stage]}</TextShimmer> :
            status === "failed" ? <details open={stage !== "install"}><summary className="text-destructive outline-ring">{stages[stage]} failed</summary>
              {detail && <pre tabIndex={0} className="mt-1 max-h-48 overflow-auto wrap-anywhere whitespace-pre-wrap">{detail}</pre>}</details> :
            <span>{stages[stage]} · Done</span>}
        </li>
      ))}
    </ul>
  )
}

/** The agents a task started, each opening its own conversation. */
export function Children({ client, threadId, openThread }: { client: CodeClient; threadId: string; openThread: (threadId: string) => void }) {
  const threads = useCode(client, s => s.threads)
  const children = threads.filter(thread => thread.parentId === threadId)
  if (!children.length) return null
  return (
    <ul className="my-3 space-y-0.5" aria-label="Agents">
      {children.map(child => (
        <li key={child.id}>
          <Button variant="ghost" className="h-8 w-full justify-start gap-2 px-2 text-small font-normal" onClick={() => openThread(child.id)}>
            <TaskStatus compact state={taskState(child)} />
            <span className="truncate">{child.title}</span>
            <span className="ml-auto text-muted-foreground" aria-hidden>{taskState(child).label}</span>
          </Button>
        </li>
      ))}
    </ul>
  )
}

/** One task's messages, commands and agents, following the newest while he is at the bottom. */
export function Conversation({ client, threadId, openThread }: {
  client: CodeClient; threadId: string; openThread?: (threadId: string) => void
}) {
  const thread = useThread(client, threadId)
  const offline = useOffline(client)
  const actions = useActions(client)
  const log = useRef<HTMLDivElement>(null)
  const following = useRef(true)
  const [below, setBelow] = useState(false)
  const [from, setFrom] = useState(0)
  const older = `${threadId}:older`, reading = `${threadId}:open`
  const missing = !!thread && !thread.loaded
  useRequest(client, reading, { type: "open", threadId }, { needed: missing, have: !missing })
  const steps = thread?.steps
  const blocks = useBlocks(steps ?? [])
  const first = steps?.[0]
  const read = !!thread && taskState(thread).tone === "read"
  const top = useRef<{ first?: CodeStep; from: number; height: number }>({ from, height: 0 })
  if (from > blocks.length) setFrom(Math.max(0, blocks.length - SHOWN))
  else if (blocks.length - from > SHOWN * 2 && following.current) setFrom(blocks.length - SHOWN)

  useLayoutEffect(() => {
    const node = log.current
    if (!node?.clientHeight) return
    const grewAbove = !following.current && (top.current.first !== first || top.current.from !== from)
    if (grewAbove) node.scrollTop += node.scrollHeight - top.current.height
    else if (following.current) node.scrollTop = node.scrollHeight
    else setBelow(true)
    top.current = { first, from, height: node.scrollHeight }
  }, [steps, first, from, read])

  if (!thread) return <p role="status" className="flex-1 px-1 pt-2 text-muted-foreground">This task isn’t on this Mac.</p>
  const active = isActive(thread)
  const shown = from ? blocks.slice(from) : blocks
  const error = actions.error(reading) ?? actions.error(older)
  const earlier = () => {
    following.current = false
    if (from) setFrom(Math.max(0, from - SHOWN))
    else void actions.run(older, { type: "older", threadId })
  }
  const latest = () => {
    log.current!.scrollTop = log.current!.scrollHeight
    following.current = true
    setBelow(false)
  }
  return (
    <div className="relative min-h-0 flex-1">
      <div ref={log} role="log" aria-label="Conversation" aria-busy={active} tabIndex={0}
        onScroll={e => {
          const node = e.currentTarget
          following.current = node.scrollHeight - node.scrollTop - node.clientHeight < 24
          if (following.current) setBelow(false)
        }}
        className="h-full overflow-y-auto overscroll-contain px-1 pt-2 pb-4 outline-ring">
        {(from > 0 || thread.more) &&
          <Button size="sm" variant="ghost" className="mb-3 text-muted-foreground" disabled={actions.pending(older) || (!from && offline)} onClick={earlier}>
            {actions.pending(older) ? "Loading…" : "Earlier messages"}
          </Button>}
        {missing && !steps?.length && actions.pending(reading) && <TextShimmer className="text-small">Loading…</TextShimmer>}
        {shown.map((block, i) => {
          const key = block.steps[0].id ?? from + i
          return block.commands ? <Commands key={key} steps={block.steps} live={active && i === shown.length - 1} /> : <Message key={key} step={block.steps[0]} />
        })}
        {!!thread.setup?.length && (active || thread.setup.some(s => s.status === "failed")) && <Preparing setup={thread.setup} />}
        {openThread && <Children client={client} threadId={threadId} openThread={openThread} />}
        {thread.status === "running" && <TextShimmer className="text-small">Working…</TextShimmer>}
        {read && <p className="my-3 text-small text-muted-foreground">
          Codex could only read this time, so it changed no files.{!thread.parentId && " To have it make changes, start a new task and choose Edit & run local checks."}</p>}
        {thread.error && <p role="alert" className="wrap-anywhere text-destructive">{thread.error}</p>}
        {error && <div role="alert" className="mt-2 flex flex-wrap items-center gap-2 text-destructive">
          <span className="wrap-anywhere">{error}</span>
          <Button size="sm" variant="ghost" disabled={offline} onClick={() => void actions.run(missing ? reading : older, { type: missing ? "open" : "older", threadId })}>
            <RefreshCw /> Try again
          </Button>
        </div>}
      </div>
      {below && <Button variant="pill" className="absolute right-2 bottom-1" onClick={latest}><ArrowDown /> Latest</Button>}
    </div>
  )
}

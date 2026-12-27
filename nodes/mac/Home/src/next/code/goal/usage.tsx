import { useState } from "react"
import { ChartNoAxesColumn } from "lucide-react"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import type { Attempt, Plan, Spent, Thread } from "@/work/model"
import { stateWords } from "../../bits"
import { short, spentOn } from "./goals"

const number = (n?: number) => n == null ? "Not reported" : n.toLocaleString()
const count = (n: number, partial: boolean) => `${short(n)}${partial ? "+" : ""} ${n === 1 && !partial ? "token" : "tokens"}`
const coverage = ({ runs, reported }: Spent) => `${number(reported)} of ${number(runs)} ${runs === 1 ? "run" : "runs"} reported`

function Report({ attempt, only }: { attempt: Attempt; only: boolean }) {
  const { report } = attempt
  if (!report) return <p className="text-muted-foreground">{attempt.unscoped ? "Unavailable · Conversation unknown" : "Not reported"}</p>
  const { input, output, cached, conversation, counted } = report
  const tokens = input + output
  return <>
    {only ? <p>{conversation ? "Conversation total, not per attempt" : "This attempt only"}</p> : <>
      <p>{conversation ? `Conversation ${number(conversation)} total` : "This attempt"} · {number(tokens)} {tokens === 1 ? "token" : "tokens"}</p>
      <p className="text-muted-foreground">{number(input)} in · {number(output)} out · {cached != null && cached <= input ? `${number(cached)} cached` : "Cache unknown"}</p>
      {conversation && <p className="text-muted-foreground">{counted ? "Counted once" : "Not added again"}</p>}
    </>}
  </>
}

function status({ stopping, lost, state, source }: Attempt) {
  const action = stopping ? "Stopping" : lost ? "Offline" : stateWords[state]
  return [action, stopping && lost ? "Computer offline" : source].filter(Boolean).join(" · ")
}

function Attempts({ attempts }: { attempts: Attempt[] }) {
  const [limit, setLimit] = useState(4)
  const rows = [...attempts].sort((a, b) => a.at - b.at).reverse()
  return <div className="mt-2 border-t">
    <ol className="divide-y divide-border" aria-label="Attempts">
      {rows.slice(0, limit).map((attempt, i) => (
        <li key={rows.length - i} className="py-1.5">
          <p className="font-medium">{attempt.helper ? "Helper · " : ""}Attempt {number(rows.length - i)} · {status(attempt)}</p>
          <Report attempt={attempt} only={rows.length === 1} />
          {attempt.cents != null && attempt.cents > 0 && <p>Estimated cost: {attempt.cents < 0.001 ? "<0.001" : number(attempt.cents)}¢</p>}
        </li>
      ))}
    </ol>
    {rows.length > limit && <button type="button" className="rounded-sm py-1 font-medium underline underline-offset-2 focus-visible:ring-2 focus-visible:ring-ring/60" onClick={() => setLimit(limit + 10)}>Show earlier attempts</button>}
  </div>
}

function Breakdown({ spent, attempts, total = false }: { spent?: Spent; attempts?: Attempt[]; total?: boolean }) {
  if (!spent) return <p>Counting tokens…</p>
  if (!spent.runs) return <p>No runs started.</p>
  const { breakdown } = spent
  return (
    <>
      <p className="text-muted-foreground">{coverage(spent)}</p>
      {spent.reported ? <dl className="mt-1 grid grid-cols-[1fr_auto] gap-x-3 gap-y-1 [&_dd]:text-right">
        <dt>Input</dt><dd>{number(breakdown?.input)}</dd>
        <dt className="pl-3 text-muted-foreground">Cached input (included)</dt><dd className="text-muted-foreground">{number(breakdown?.cached)}</dd>
        <dt>Output</dt><dd>{number(breakdown?.output)}</dd>
        {total && <><dt>Reported tokens</dt><dd>{number(spent.tokens)}</dd></>}
      </dl> : <p>No token count reported.</p>}
      {!!attempts?.length && <Attempts attempts={attempts} />}
    </>
  )
}

function Tasks({ threads }: { threads: Thread[] }) {
  return <div className="divide-y divide-border">
    {threads.map(({ id, title, spent, attempts }) => (
      <details key={id} className="py-1.5">
        <summary className="cursor-pointer rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring/60">
          <bdi>{title || "Untitled task"}</bdi>
          <span className="ml-2 text-muted-foreground">{!spent ? "Counting…" : spent.reported ? count(spent.tokens, spent.reported < spent.runs) : spent.runs ? "Not reported" : "Not started"}</span>
        </summary>
        <div className="mt-1 pl-4"><Breakdown spent={spent} attempts={attempts} total /></div>
      </details>
    ))}
  </div>
}

export function Usage({ threads, plan }: { threads: Thread[]; plan?: Plan }) {
  const sum = spentOn(threads, plan)
  if (!threads.length && !sum.missing) return null
  const label = sum.reported ? count(sum.tokens, sum.more) : sum.missing ? "Partial usage" : "Usage"
  return (
    <Popover>
      <PopoverTrigger className="ml-auto flex h-6 shrink-0 items-center gap-1 rounded-md px-1 tabular hover:bg-foreground/[0.06] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60 focus-visible:ring-inset" aria-label={sum.reported ? `Token usage: ${label}` : sum.missing ? "Partial token usage" : "Token usage"} title="Token usage">
        <ChartNoAxesColumn aria-hidden className="size-3.5" />
        <span className="@max-[190px]/facts:hidden">{label}</span>
      </PopoverTrigger>
      <PopoverContent aria-label="Token usage" align="end" collisionPadding={8} className="max-h-[var(--radix-popover-content-available-height)] w-80 max-w-[calc(100vw-1rem)] overflow-y-auto p-3 tabular [overflow-wrap:anywhere]">
        <h2 className="flex flex-wrap justify-between gap-x-2 font-medium">{sum.more && sum.reported ? "Partial token count" : "Reported tokens"}{sum.reported > 0 && <span>{number(sum.tokens)}</span>}</h2>
        {threads.length === 1 && !sum.missing ? <>
          <bdi>{threads[0].title || "Untitled task"}</bdi>
          <Breakdown spent={threads[0].spent} attempts={threads[0].attempts} />
        </> : <>
          <p className="text-muted-foreground">{sum.missing
            ? `Partial usage: ${number(sum.missing)} ${sum.missing === 1 ? "task isn’t" : "tasks aren’t"} loaded.`
            : sum.counting ? "Still counting some tasks…" : coverage(sum)}</p>
          <Tasks threads={threads} />
        </>}
        <div className="space-y-1 border-t pt-2 text-muted-foreground">
          {sum.more && !sum.missing && sum.reported > 0 && <p>+ means the count is partial.</p>}
          <p>Only the highest total for each conversation counts. It can include earlier attempts and helpers.</p>
          <p>Reports don’t identify the model or say whether a subscription covered the work or it was billed separately. Estimates aren’t bills.</p>
        </div>
      </PopoverContent>
    </Popover>
  )
}

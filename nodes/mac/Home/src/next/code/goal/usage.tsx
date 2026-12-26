import { ChartNoAxesColumn } from "lucide-react"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import type { Plan, Spent, Thread } from "@/work/model"
import { short, spentOn } from "./goals"

const number = (n?: number) => n == null ? "Not reported" : n.toLocaleString()
const count = (n: number, partial: boolean) => `${short(n)}${partial ? "+" : ""} ${n === 1 && !partial ? "token" : "tokens"}`
const coverage = ({ runs, reported }: Spent) => `${number(reported)} of ${number(runs)} ${runs === 1 ? "run" : "runs"} reported`

function Breakdown({ spent, total = false }: { spent?: Spent; total?: boolean }) {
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
    </>
  )
}

function Tasks({ threads }: { threads: Thread[] }) {
  return <div className="divide-y divide-border">
    {threads.map(({ id, title, spent }) => (
      <details key={id} className="py-1.5">
        <summary className="cursor-pointer rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring/60">
          <bdi>{title || "Untitled task"}</bdi>
          <span className="ml-2 text-muted-foreground">{!spent ? "Counting…" : spent.reported ? count(spent.tokens, spent.reported < spent.runs) : spent.runs ? "Not reported" : "Not started"}</span>
        </summary>
        <div className="mt-1 pl-4"><Breakdown spent={spent} total /></div>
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
        <h2 className="flex flex-wrap justify-between gap-x-2 font-medium">Reported tokens{sum.reported > 0 && <span>{number(sum.tokens)}</span>}</h2>
        {threads.length === 1 && !sum.missing ? <Breakdown spent={threads[0].spent} /> : <>
          <p className="text-muted-foreground">{sum.missing
            ? `Partial usage: ${number(sum.missing)} ${sum.missing === 1 ? "task isn’t" : "tasks aren’t"} loaded.`
            : sum.counting ? "Still counting some tasks…" : coverage(sum)}</p>
          <Tasks threads={threads} />
        </>}
        <div className="space-y-1 border-t pt-2 text-muted-foreground">
          {sum.more && !sum.missing && sum.reported > 0 && <p>+ means the count is partial.</p>}
          <p>A conversation’s running total counts once, even across retries. Reports can change as work continues.</p>
          <p>These counts don’t tell us whether a subscription covered the work or it was billed separately.</p>
        </div>
      </PopoverContent>
    </Popover>
  )
}

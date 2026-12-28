import { ChevronRight } from "lucide-react"
import type { Entry } from "@/work/model"

type Usage = NonNullable<Extract<Entry, { kind: "say" }>["hostedUsage"]>

const tokens = new Intl.NumberFormat()
const dollars = new Intl.NumberFormat(undefined, { style: "currency", currency: "USD", currencyDisplay: "code" })
const recorded = (n: number | undefined): n is number => n !== undefined && Number.isFinite(n) && n >= 0
const count = (n: number | undefined) => recorded(n) ? tokens.format(n) : "Unavailable"
const estimate = (cents: number | undefined) => !recorded(cents) ? "Unavailable" :
  cents > 0 && cents < 1 ? "Less than " + dollars.format(0.01) : dollars.format(cents / 100)

export function HostedUsage({ usage }: { usage: Usage }) {
  const rows = [
    ["Estimated cost", estimate(usage.cents)],
    ["Input tokens", count(usage.input)],
    ["Of which cached", count(usage.cached)],
    ["Output tokens", count(usage.output)],
  ]
  return (
    <details className="group/usage mt-1.5 max-w-sm text-small text-muted-foreground">
      <summary className="flex min-h-6 w-fit max-w-full cursor-default list-none items-center gap-1 rounded outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60">
        <ChevronRight aria-hidden="true" className="size-3.5 shrink-0 transition-transform group-open/usage:rotate-90" />
        Hosted chat usage
      </summary>
      <div className="mt-1 space-y-2 rounded-lg bg-foreground/[0.045] px-2.5 py-2">
        <dl className="space-y-0.5">
          {rows.map(([label, value]) => <div key={label} className="flex flex-wrap justify-between gap-x-3"><dt>{label}</dt><dd className="text-foreground tabular wrap-anywhere">{value}</dd></div>)}
        </dl>
        <p>What Remy recorded for this chat run, not just this message. Some usage may be missing, and zero doesn’t mean it was free. This isn’t a bill or a measure of your coding subscription.</p>
      </div>
    </details>
  )
}

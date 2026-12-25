import { ArrowUpRight } from "lucide-react"
import type { Source } from "@/bridge/types"
import { isNative } from "@/bridge/native"
import { clock, dayLabel } from "@/lib/format"
import { cn } from "@/lib/utils"

/** https pages only, each with the name to show: the brain's site, else the page's own host. */
export function sourceLinks(sources: Source[] | undefined): { href: string; site: string; checked_at?: number }[] {
  return (sources ?? []).flatMap((source) => {
    try {
      const url = new URL(source.url)
      if (url.protocol !== "https:") return []
      return [{ href: url.toString(), site: source.site || url.hostname.replace(/^www\./, ""), checked_at: source.checked_at }]
    } catch {
      return []
    }
  })
}

/** Where an answer's web facts came from: one chip per page, and when Remy read them. */
export function SourceChips({ sources, className, checked: showChecked = true }: { sources: Source[] | undefined; className?: string; checked?: boolean }) {
  const links = sourceLinks(sources)
  if (!links.length) return null
  const checked = links.map((link) => link.checked_at).filter((at): at is number => typeof at === "number")
  const at = checked.length ? Math.min(...checked) : undefined
  const day = at === undefined ? undefined : dayLabel(at)
  return (
    <div className={cn("flex min-w-0 max-w-full flex-wrap items-center gap-1.5", className)} aria-label="Sources">
      {links.map(({ href, site }) => (
        <a key={href} href={href} title={href} target={isNative() ? undefined : "_blank"} rel="noopener noreferrer" referrerPolicy="no-referrer" className="inline-flex min-h-6 min-w-0 max-w-full items-center gap-1 rounded-full border bg-muted/55 px-2 py-0.5 text-small font-medium text-foreground hover:bg-muted hover:underline focus-visible:outline-2 focus-visible:outline-ring">
          <span className="truncate">{site}</span><ArrowUpRight className="size-3 shrink-0 text-muted-foreground" aria-hidden />
        </a>
      ))}
      {showChecked && at !== undefined && <span className="text-small text-faint tabular">Checked {day === "Today" ? clock(at) : day}</span>}
    </div>
  )
}

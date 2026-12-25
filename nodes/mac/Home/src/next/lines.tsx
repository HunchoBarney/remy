import { useRef, useState, type ReactNode } from "react"
import { flushSync } from "react-dom"
import type { FeedItem } from "@/bridge/types"
import { openDetail } from "@/lib/detail"
import { Button } from "@/components/ui/button"
import { ago, dayLabel } from "@/lib/format"
import { useKnown } from "@/lib/known"
import { AppMark } from "./bits"

/** One short list under its name. Past `max` lines it says how many more there are, and shows them when he asks. */
export function Part({ title, children, max = Infinity }: { title: string; children: ReactNode[]; max?: number }) {
  const [all, setAll] = useState(false)
  const lines = useRef<HTMLDivElement>(null)
  if (!children.length) return null
  const more = all ? 0 : Math.max(children.length - max, 0)
  return (
    <section aria-label={title} className="mt-5">
      <h3 className="mb-1 text-small font-medium text-muted-foreground">{title}</h3>
      <div ref={lines} className="-mx-2">
        {more ? children.slice(0, max) : children}
        {more > 0 && <Button size="xs" variant="ghost" className="ml-[30px] text-muted-foreground" onClick={(e) => { flushSync(() => setAll(true)); if (!e.detail) (lines.current?.children[max] as HTMLElement | undefined)?.focus() }}><span className="tabular">{more}</span> more</Button>}
      </div>
    </section>
  )
}
export function Line({ lead, title, note, end, onClick }: { lead: ReactNode; title: string; note?: ReactNode; end?: ReactNode; onClick?: () => void }) {
  const body = <><span className="grid w-5 shrink-0 place-items-center">{lead}</span><span className="min-w-0 flex-1"><span dir="auto" className="line-clamp-2 font-medium">{title}</span>{note && <span dir="auto" className="block truncate text-small text-muted-foreground">{note}</span>}</span>{end && <span className="shrink-0 text-small text-faint tabular">{end}</span>}</>
  const line = "flex w-full items-center gap-2.5 rounded-row px-2 py-1.5 text-left text-body"
  return onClick ? <button onClick={onClick} className={line + " outline-none hover:bg-muted/70 focus-visible:ring-2 focus-visible:ring-ring/50"}>{body}</button> : <div className={line}>{body}</div>
}

/** Something open with a person: what he owes them, or what they owe him. */
export const FeedLine = ({ item, now, who }: { item: FeedItem; now: number; who?: boolean }) => {
  const from = useKnown()(item.from)
  return <Line lead={<AppMark slug={item.app} className="size-4" />} title={item.title} note={(who && from?.name) || item.ask || item.snippet} end={item.chip ?? (item.due_at ? dayLabel(item.due_at, now) : ago(item.at, now))} onClick={() => openDetail({ kind: "feed", id: item.id })} />
}

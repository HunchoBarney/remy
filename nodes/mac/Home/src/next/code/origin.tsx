import { ArrowUpRight } from "lucide-react"
import { useWork } from "@/work/store"
import { agentOf, Face, IssueGlyph } from "../bits"
import { threadPlace, type Route } from "../route"

/** Who a task on this Mac was given to in Create, and its issue. It opens the conversation it belongs to. */
export function Origin({ core, route }: { core: string; route: Route }) {
  const work = useWork()
  const thread = work.threads.find((t) => t.id === core)
  if (!thread) return null
  const agent = agentOf(work, thread.agent), issue = work.issues.find((i) => i.id === thread.issue)
  return (
    <button aria-label={["Open in Create", agent?.name, issue?.key].filter(Boolean).join(", ")} title="Open in Create" onClick={() => route.go(threadPlace(thread))} className="-mx-1.5 flex h-6 min-w-0 items-center gap-1.5 rounded-full px-1.5 outline-none hover:bg-muted/70 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50">
      {agent?.id !== "remy" && <Face agent={agent} size={16} />} <span className="truncate">{agent?.name}</span>
      {issue && <><IssueGlyph state={issue.state} size={13} /> <span className="tabular">{issue.key || "To-do"}</span></>}
      <ArrowUpRight className="size-3.5 shrink-0" />
    </button>
  )
}

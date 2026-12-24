import { checksState, type Thread } from "@/work/model"
import { useWork } from "@/work/store"
import { agentOf } from "../bits"
import { useProject } from "../nav"
import { CheckMark, PullIcon } from "../pane"
import type { Route } from "../route"
import { Heading, Row } from "./goal/bits"
import { ProjectPick } from "./project"

const groups: { label: string; has: (t: Thread) => boolean }[] = [
  { label: "Open", has: (t) => t.pull!.state === "open" }, { label: "Drafts", has: (t) => t.pull!.state === "draft" },
  { label: "Merged", has: (t) => t.pull!.state === "merged" }, { label: "Closed", has: (t) => t.pull!.state === "closed" },
]
/** Every pull request his agents opened, the ones still open first. */
export function Pulls({ route }: { route: Route }) {
  const work = useWork()
  const project = useProject()
  const all = work.threads.filter((t) => t.pull && t.project && (!project || t.project === project.id)).sort((a, b) => b.at - a.at)
  const says = (t: Thread) => [work.projects.find((p) => p.id === t.project)?.name + "#" + t.pull!.number, agentOf(work, t.agent)?.name, t.pull!.comments?.length && t.pull!.comments.length + " to answer"].filter(Boolean).join(" · ")
  return (
    <div className="flex h-full flex-col">
      <div className="flex h-9 shrink-0 items-center justify-end px-3"><ProjectPick /></div>
      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-8">
        {groups.map(({ label, has }) => {
          const some = all.filter(has)
          return some.length > 0 && <section key={label} aria-label={label} className="mb-2">
            <Heading count={some.length}>{label}</Heading>
            <div className="goal-lines">{some.map((t) => (
              <div key={t.id} data-row=""><Row mark={<PullIcon pull={t.pull!} className="shrink-0" />} name={t.pull!.title} says={says(t)} since={t.pull!.at ?? t.at} onClick={() => route.go({ area: "code", page: "pull", id: t.id })} end={<>
                {t.added !== undefined && <span className="shrink-0 text-small tabular"><span className="text-event-green">+{t.added}</span> <span className="text-event-red">−{t.removed}</span></span>}
                {t.pull!.state !== "merged" && t.pull!.checks.length > 0 && <span className="flex w-14 shrink-0 items-center gap-1 text-small text-muted-foreground tabular"><CheckMark state={checksState(t.pull!)!} className="size-3" /> {t.pull!.checks.filter((c) => c.state === "pass").length}/{t.pull!.checks.length}</span>}
              </>} /></div>
            ))}</div>
          </section>
        })}
        {!all.length && <p className="px-3 py-2 text-body text-muted-foreground">No pull requests</p>}
      </div>
    </div>
  )
}

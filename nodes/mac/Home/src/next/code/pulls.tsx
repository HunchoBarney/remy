import { Group, Mark, Row } from "@/components/row"
import { checksState, type Thread } from "@/work/model"
import { useWork } from "@/work/store"
import { agentOf, Since } from "../bits"
import { useProject } from "../nav"
import { CheckMark, PullIcon } from "../pane"
import type { Route } from "../route"
import { Count } from "./goal/bits"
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
  const facts = (t: Thread) => [work.projects.find((p) => p.id === t.project)?.name + "#" + t.pull!.number, agentOf(work, t.agent)?.name, t.pull!.comments?.length && t.pull!.comments.length + " to answer"].filter((fact) => fact)
  return (
    <div className="flex h-full flex-col">
      <div className="flex h-9 shrink-0 items-center justify-end px-3"><ProjectPick /></div>
      <div className="min-h-0 flex-1 overflow-y-auto px-4 pt-2 pb-8">
        {groups.map(({ label, has }) => {
          const some = all.filter(has)
          return some.length > 0 && <Group key={label} title={label} action={<Count of={some.length} />} className="mb-5">{some.map((t) => (
            <Row key={t.id} lead={<Mark><PullIcon pull={t.pull!} /></Mark>} title={t.pull!.title} label={[t.pull!.title, ...facts(t)].join(", ")} onPress={() => route.go({ area: "code", page: "pull", id: t.id })}
              about={[...facts(t), t.added !== undefined && <><span className="text-event-green">+{t.added}</span> <span className="text-event-red">−{t.removed}</span></>]}
              end={<span className="flex items-center gap-3">
                {t.pull!.state !== "merged" && t.pull!.checks.length > 0 && <span className="flex items-center gap-1"><CheckMark state={checksState(t.pull!)!} className="size-3" /> {t.pull!.checks.filter((c) => c.state === "pass").length}/{t.pull!.checks.length}</span>}
                <span className="min-w-7 text-right"><Since from={t.pull!.at ?? t.at} /></span>
              </span>} />
          ))}</Group>
        })}
        {!all.length && !work.loading && <p className="px-3.5 py-2 text-body text-muted-foreground">No pull requests</p>}
      </div>
    </div>
  )
}

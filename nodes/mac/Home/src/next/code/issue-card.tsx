import { useEffect, useState } from "react"
import { ChevronRight, Folder, Play, Plus } from "lucide-react"
import { DetailCard, Group } from "@/components/detail-card"
import { Button } from "@/components/ui/button"
import { ago, dayLabel } from "@/lib/format"
import { cn } from "@/lib/utils"
import type { IssueState } from "@/work/model"
import { closed, live } from "@/work/model"
import { useRun, useStore, useWork } from "@/work/store"
import { taker } from "../ask"
import { agentChoices, agentOf, Dot, Face, IssueGlyph, issueStates, nameOf, Pick, priorities, Priority, stateLabel, stateWords, useMinute } from "../bits"
import { PullIcon } from "../pane"
import { issuePlace, threadPlace, type Route } from "../route"

const field = "-mx-1.5 flex h-7 w-[calc(100%+12px)] items-center gap-2 rounded-md px-1.5 text-left text-body outline-none hover:bg-foreground/[0.06] focus-visible:ring-2 focus-visible:ring-ring/50"

export function IssueCard({ id, route, container }: { id?: string; route: Route; container: HTMLElement | null }) {
  const work = useWork()
  const run = useRun()
  const now = useMinute()
  const [text, setText] = useState("")
  const [sub, setSub] = useState("")
  const { source } = useStore()
  useEffect(() => (id ? source.open(id) : undefined), [source, id])
  const issue = work.issues.find((i) => i.id === id)
  const close = () => { const { id: _, ...page } = route.read(); route.go(page) }
  if (!issue) return <DetailCard open={false} onOpenChange={() => {}} container={container} layoutId="issue-none" title="" />
  const set = (patch: Parameters<typeof run>[0] extends infer C ? C extends { type: "issue.update"; patch: infer P } ? P : never : never) => void run({ type: "issue.update", issue: issue.id, patch })
  const threads = work.threads.filter((t) => t.issue === issue.id || issue.threads.includes(t.id))
  const children = work.issues.filter((i) => i.parent === issue.id)
  const blockers = work.issues.filter((i) => issue.blocked_by?.includes(i.id))
  const agent = agentOf(work, issue.assignee)
  const bot = agent && agent.id !== "remy" ? agent : taker(work, issue.project)
  const idle = !closed(issue) && !threads.some((t) => live(t.state))
  const project = work.projects.find((p) => p.id === issue.project)
  return (
    <DetailCard open onOpenChange={(o) => !o && close()} container={container} layoutId={"issue-" + issue.id} eyebrow={<>{issue.key || "To-do"}{project && <> · {project.name}</>}</>} title={issue.title}
      aside={<>
        <Group title="Status"><Pick label="Move to" value={issue.state} choices={issueStates.map((s) => ({ value: s.state, label: s.label, icon: <IssueGlyph state={s.state} /> }))} onPick={(s) => set({ state: s as IssueState })}><button className={field}><IssueGlyph state={issue.state} /> {stateLabel(issue.state)}</button></Pick></Group>
        <Group title="With"><Pick label="Give it to" value={issue.assignee} choices={agentChoices(work, true)} onPick={(assignee) => set({ assignee, ...(assignee !== "me" && { state: "doing" as const }) })}><button className={field}>{issue.assignee === "me" ? "You" : agent ? <><Face agent={agent} size={18} /> {agent.name}</> : <span className="text-muted-foreground">Nobody</span>}</button></Pick></Group>
        <Group title="Priority"><Pick label="Priority" value={String(issue.priority)} choices={[4, 3, 2, 1, 0].map((p) => ({ value: String(p), label: priorities[p], icon: <Priority level={p} /> }))} onPick={(p) => set({ priority: Number(p) })}><button className={field}><Priority level={issue.priority} /> {priorities[issue.priority]}</button></Pick></Group>
        {project && <Group title="Project"><span className="flex h-7 items-center gap-2 text-body"><Folder className="size-3.5" /> {project.name}</span></Group>}
        {issue.due && <Group title="Due"><span className="text-body">{dayLabel(issue.due, now)}</span></Group>}
        {blockers.length > 0 && <Group title="Blocked by">{blockers.map((b) => <button key={b.id} className={field} onClick={() => route.go(issuePlace(b))}><IssueGlyph state={b.state} /> <span className="truncate">{b.title}</span></button>)}</Group>}
        {issue.labels.length > 0 && <Group title="Labels"><span className="flex flex-wrap gap-1">{issue.labels.map((l) => <span key={l} className="rounded-full border px-2 text-small text-muted-foreground">{l}</span>)}</span></Group>}
      </>}>
      <p className={cn("text-body leading-5 text-pretty", !issue.body && "text-muted-foreground")}>{issue.body ?? "No description"}</p>
      {idle && bot && issue.source === undefined && <Button size="sm" className="mt-3 rounded-full px-3.5" onClick={() => set({ assignee: bot.id, state: "doing" })}><Play className="size-3! fill-current" /> Start with {bot.name}</Button>}
      {threads.length > 0 && <section aria-label="Work" className="mt-5">
        <div className="overflow-hidden rounded-card border bg-card [&>*+*]:border-t">
          {threads.map((t) => (
            <button key={t.id} onClick={() => route.go(threadPlace(t))} className="flex w-full items-center gap-2.5 px-3 py-2 text-left outline-none hover:bg-muted/60 focus-visible:bg-muted">
              <Face agent={agentOf(work, t.agent)} size={22} />
              <span className="min-w-0 flex-1"><span className="block truncate text-body font-medium">{t.title}</span><span className="flex items-center gap-1.5 text-small text-muted-foreground">{t.state && <><Dot state={t.state} /> <span className="truncate">{t.step ?? stateWords[t.state]}</span></>}</span></span>
              {t.pull && <span className="flex items-center gap-1 text-small text-muted-foreground tabular"><PullIcon pull={t.pull} />#{t.pull.number}</span>}
              <ChevronRight className="size-3.5 text-faint" />
            </button>
          ))}
        </div>
      </section>}
      <section aria-label="Smaller issues" className="mt-5">
        {children.map((c) => <button key={c.id} onClick={() => route.go(issuePlace(c))} className="-mx-2 flex h-8 w-[calc(100%+16px)] items-center gap-2.5 rounded-lg px-2 text-left text-body outline-none hover:bg-muted/70 focus-visible:ring-2 focus-visible:ring-ring/50"><IssueGlyph state={c.state} /><span className="text-small text-muted-foreground tabular">{c.key}</span><span className="min-w-0 flex-1 truncate">{c.title}</span><Face agent={agentOf(work, c.assignee)} size={18} /></button>)}
        {issue.project && <form className="flex h-8 items-center gap-2.5" onSubmit={(e) => { e.preventDefault(); if (!sub.trim()) return; void run({ type: "issue.create", title: sub.trim(), patch: { parent: issue.id, project: issue.project } }); setSub("") }}>
          <Plus className="size-4 text-faint" /><input aria-label="Add a smaller issue" placeholder="Add a smaller issue" value={sub} onChange={(e) => setSub(e.target.value)} className="min-w-0 flex-1 bg-transparent text-body outline-none placeholder:text-faint" />
        </form>}
      </section>
      <section aria-label="Comments" className="mt-5 border-t pt-4">
        {issue.comments?.map((c) => <div key={c.id} className="mb-3 flex gap-2.5"><span className="mt-px">{c.by === "me" ? <span className="grid size-5 place-items-center rounded-full bg-foreground/80 text-[9px] font-semibold text-background">You</span> : <Face agent={agentOf(work, c.by)} size={20} />}</span><div className="min-w-0 flex-1"><p className="text-small text-muted-foreground"><span className="font-medium text-foreground">{c.name ?? nameOf(work, c.by)}</span> · {ago(c.at, now)}</p><p className="text-body text-pretty wrap-anywhere">{c.text}</p></div></div>)}
        <form onSubmit={(e) => { e.preventDefault(); if (!text.trim()) return; void run({ type: "issue.comment", issue: issue.id, text: text.trim() }); setText("") }}>
          <input aria-label="Comment" placeholder="Comment" value={text} onChange={(e) => setText(e.target.value)} className="h-9 w-full rounded-full border bg-card px-3.5 text-body outline-none focus-visible:ring-2 focus-visible:ring-ring/40" />
        </form>
      </section>
    </DetailCard>
  )
}

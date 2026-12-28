import { useEffect, useMemo, useRef, useState } from "react"
import { Bell, Calendar, Columns3, List, Plus } from "lucide-react"
import { Heading } from "@/components/row"
import { Button } from "@/components/ui/button"
import { afterPress } from "@/lib/after-press"
import { cn } from "@/lib/utils"
import { dayLabel, whenOf } from "@/lib/format"
import { quickTodo } from "@/lib/quick-todo"
import { isTask } from "@/work/from-core"
import { blocked, closed, live, issueThread, type Issue, type IssuePatch, type IssueState } from "@/work/model"
import { useRun, useWork } from "@/work/store"
import { taker } from "../ask"
import { agentOf, AppMark, Dot, Face, IssueGlyph, issueStates, movesOf, Pick, priorities, Priority, statusOf, useLine, useMinute, You } from "../bits"
import { keptChoice, projectChoice, useProject } from "../nav"
import { PullIcon } from "../pane"
import { useAreaPlace, type Route } from "../route"
import { IssueCard, issueChoices, issueSetup, openSetup } from "./issue-card"
import { Count, Tabs } from "./goal/bits"
import { ProjectPick } from "./project"
import { TodosSide } from "./todos-side"

type Show = "all" | "mine" | "bots" | "done"
const shows: { show: Show; label: string }[] = [{ show: "all", label: "Open" }, { show: "mine", label: "Yours" }, { show: "bots", label: "With bots" }, { show: "done", label: "Done" }]
const todoShows = shows.filter((s) => s.show === "mine" || s.show === "done")
const showChoice = keptChoice<Show>("remy.issues.show", "all", (v): v is Show => shows.some((s) => s.show === v))
const boardChoice = keptChoice<boolean>("remy.issues.board", false, (v): v is boolean => typeof v === "boolean")
/** Room at the end of a list to scroll its last row clear of three notices, which cover the bottom of the window. */
const CLEAR = "pb-[340px]"
/** The arrow keys bring a row clear of them too. A row under his pointer is already in view, and stays put. */
const REACH = "[body:has([data-sonner-toast])_&:not(:hover)]:scroll-mb-[340px]"
/** As high as a row below. */
const ROW = 38
const order: IssueState[] = ["review", "doing", "todo", "backlog", "done", "canceled"]

/** His to-dos are everything on his own plate; Code's issues are the ones that belong to a project. */
export function matching(issues: Issue[], show: Show, project?: string, todos?: boolean) {
  return issues.filter((i) => {
    if (todos ? i.project && i.assignee !== "me" : !i.project || (project && i.project !== project)) return false
    if (closed(i)) return show === "done"
    if (show === "done") return false
    return show === "mine" ? i.assignee === "me" : show === "bots" ? Boolean(i.assignee) && i.assignee !== "me" : true
  }).sort((a, b) => (todos ? (a.due ?? Infinity) - (b.due ?? Infinity) || 0 : 0) || order.indexOf(a.state) - order.indexOf(b.state) || b.priority - a.priority || b.at - a.at)
}

type Menu = "state" | "assignee" | "priority"
function Live({ issue }: { issue: Issue }) {
  const work = useWork()
  const thread = issueThread(work, issue)
  if (!thread) return null
  const active = live(thread.state)
  return <>
    {active && thread.state && <span className="flex min-w-0 max-w-52 items-center gap-1.5 text-small text-muted-foreground"><Dot state={thread.state} /><span className="truncate">{statusOf(thread)}</span></span>}
    {thread.pull && <span className="flex shrink-0 items-center gap-1 text-small text-muted-foreground tabular"><PullIcon pull={thread.pull} />{thread.pull.number}</span>}
  </>
}
const Due = ({ at, now }: { at: number; now: number }) => <span className={cn("flex shrink-0 items-center gap-1 text-small tabular", at < now ? "text-coral" : "text-muted-foreground")}><Calendar className="size-3" />{dayLabel(at, now)}</span>

const Label = ({ name, className }: { name: string; className?: string }) => <span className={cn("max-w-40 truncate rounded-full border px-1.5 text-small text-muted-foreground", className)}>{name}</span>

function Assignee({ issue, set, open, onOpenChange }: { issue: Issue; set: (patch: IssuePatch) => void; open?: boolean; onOpenChange?: (open: boolean) => void }) {
  const work = useWork()
  const agent = agentOf(work, issue.assignee)
  const face = issue.assignee === "me" ? <You /> : <Face agent={agent} size={20} />
  if (isTask(issue)) return <span className="grid size-7 shrink-0 place-items-center">{face}</span>
  return (
    <Pick label="Give it to" align="end" value={issue.assignee} open={open} onOpenChange={onOpenChange} choices={issueChoices(work, issue.project)} onPick={(assignee) => set({ assignee, ...(assignee !== "me" && issue.state !== "done" && { state: "doing" as const }) })}>
      <button aria-label={issue.assignee ? "With " + (agent?.name ?? "you") : "Give it to someone"} onClick={(e) => e.stopPropagation()} className="grid size-7 shrink-0 place-items-center rounded-full outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring/50">
        {face}
      </button>
    </Pick>
  )
}

/** On the shared row's measures, with its own marks to press and its line starting at the key. */
function Row({ issue, route, on, first, last: end, menu, setMenu, open, hover }: { issue: Issue; route: Route; on: boolean; first: boolean; last: boolean; menu?: Menu; setMenu: (menu?: Menu) => void; open: () => void; hover: () => void }) {
  const run = useRun()
  const now = useMinute()
  const work = useWork()
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => { if (on) ref.current?.scrollIntoView({ block: "nearest" }) }, [on])
  const [saving, setSaving] = useState(0)
  const set = (patch: IssuePatch) => {
    setSaving((n) => n + 1)
    void run({ type: "issue.update", issue: issue.id, patch }).finally(() => setSaving((n) => n - 1))
  }
  const held = blocked(work, issue)
  const bot = agentOf(work, issue.assignee) ?? taker(work, issue.project)
  const last = issueThread(work, issue)?.state
  /** With a bot whose work was stopped, failed or never began. */
  const halted = issue.state === "doing" && agentOf(work, issue.assignee) && (last ? last !== "done" : !issue.threads.length)
  const starts = issue.project && (issue.state === "todo" || halted) && !held && !saving && bot && !live(last)
  const setup = starts && issueSetup(work, issue.project, bot)
  return (
    <div ref={ref} role="option" aria-selected={on} data-morph={"issue-" + issue.id} onClick={open} onMouseMove={on ? undefined : hover} style={{ height: ROW }} className={cn("shared-row group flex items-center gap-2.5 px-3.5 text-body before:left-18.5", REACH, first && "rounded-t-[14px] before:hidden", end && "rounded-b-[14px]", on && "bg-(--row)")}>
      {isTask(issue) ? <span className="grid size-5 place-items-center"><Priority level={issue.priority} /></span> : <Pick label="Priority" value={String(issue.priority)} open={menu === "priority"} onOpenChange={(o) => setMenu(o ? "priority" : undefined)} choices={[4, 3, 2, 1, 0].map((p) => ({ value: String(p), label: priorities[p], icon: <Priority level={p} /> }))} onPick={(p) => set({ priority: Number(p) })}>
        <button aria-label={priorities[issue.priority]} onClick={(e) => e.stopPropagation()} className="relative grid size-5 place-items-center rounded outline-none after:absolute after:-inset-1 hover:bg-foreground/10 focus-visible:ring-2 focus-visible:ring-ring/50"><Priority level={issue.priority} /></button>
      </Pick>}
      <Pick label="Move to" value={issue.state} open={menu === "state"} onOpenChange={(o) => setMenu(o ? "state" : undefined)} choices={movesOf(issue)} onPick={(s) => set({ state: s as IssueState })}>
        <button aria-label="Move" onClick={(e) => e.stopPropagation()} className="relative grid size-5 place-items-center rounded outline-none after:absolute after:-inset-1 hover:bg-foreground/10 focus-visible:ring-2 focus-visible:ring-ring/50"><IssueGlyph state={issue.state} /></button>
      </Pick>
      <span className="w-[62px] shrink-0 truncate text-small text-muted-foreground tabular">{issue.key || (issue.source && <span className="flex items-center gap-1.5">{issue.source !== "remy" && <AppMark slug={issue.source} className="size-3.5" />} To-do</span>)}</span>
      <span className={cn("min-w-0 shrink truncate font-medium", issue.state === "done" && "font-normal text-muted-foreground")}>{issue.title}</span>
      {held && <span className="shrink-0 text-small text-muted-foreground">Blocked</span>}
      <span className="flex-1" />
      <Live issue={issue} />
      {starts && <Button size="xs" variant="pill" title={setup || "Start with " + bot.name} onClick={(e) => { e.stopPropagation(); if (setup) openSetup(route, work, issue.project); else set({ assignee: bot.id, state: "doing" }) }} className="rounded-full px-2.5 opacity-0 group-hover:opacity-100 group-aria-selected:opacity-100 focus-visible:opacity-100">{setup || "Start"}</Button>}
      {issue.labels.map((l) => <Label key={l} name={l} className="shrink-0 @max-[760px]/issues:hidden" />)}
      {issue.remind_at && !closed(issue) && <span role="img" aria-label={"Reminder " + whenOf(issue.remind_at, now)} className={cn("flex shrink-0 items-center gap-1 text-small tabular", issue.remind_at <= now ? "text-coral" : "text-muted-foreground")}><Bell className="size-3" />{whenOf(issue.remind_at, now)}</span>}
      {issue.due && <Due at={issue.due} now={now} />}
      <Assignee issue={issue} set={set} open={menu === "assignee"} onOpenChange={(o) => setMenu(o ? "assignee" : undefined)} />
    </div>
  )
}

function Board({ issues, open }: { issues: Issue[]; open: (id: string) => void }) {
  const run = useRun()
  const now = useMinute()
  const [over, setOver] = useState<IssueState>()
  return (
    <div className="flex h-full gap-3 overflow-x-auto px-4 pb-4">
      {issueStates.filter((s) => s.state !== "canceled").map(({ state, label }) => {
        const cards = issues.filter((i) => i.state === state)
        return (
          <section key={state} aria-label={label} onDragOver={(e) => { e.preventDefault(); if (over !== state) setOver(state) }} onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node)) setOver(undefined) }}
            onDrop={(e) => { setOver(undefined); const id = e.dataTransfer.getData("text/issue"); if (id) void run({ type: "issue.update", issue: id, patch: { state } }) }}
            className={cn("flex w-[236px] min-w-[200px] flex-1 shrink-0 flex-col rounded-card transition-colors", over === state && "bg-muted/70")}>
            <h3 className="flex h-8 shrink-0 items-center gap-2 px-2 text-small font-semibold"><IssueGlyph state={state} /> {label} <span className="font-normal text-muted-foreground tabular">{cards.length}</span></h3>
            <div className={cn("min-h-0 flex-1 space-y-2 overflow-y-auto p-1", CLEAR)}>
              {cards.map((i) => (
                <div key={i.id} draggable role="button" tabIndex={0} data-morph={"issue-" + i.id} onDragStart={(e) => e.dataTransfer.setData("text/issue", i.id)} onClick={() => open(i.id)} onKeyDown={(e) => { if (e.key === "Enter" && e.target === e.currentTarget) open(i.id) }} className="rounded-card border bg-card p-2.5 text-body shadow-[0_1px_2px_rgb(0_0_0/0.04)] outline-none transition-shadow hover:shadow-[0_2px_8px_rgb(0_0_0/0.08)] focus-visible:ring-2 focus-visible:ring-ring/50">
                  <div className="flex items-center gap-1.5 text-small text-muted-foreground"><Priority level={i.priority} />{i.key || (i.source && i.source !== "remy" && <AppMark slug={i.source} className="size-3.5" />)}<span className="flex-1" /><Assignee issue={i} set={(patch) => void run({ type: "issue.update", issue: i.id, patch })} /></div>
                  <p className="mt-0.5 line-clamp-3 font-medium text-pretty">{i.title}</p>
                  <div className="mt-1.5 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 empty:hidden"><Live issue={i} />{i.labels.map((l) => <Label key={l} name={l} />)}{i.due && <Due at={i.due} now={now} />}</div>
                </div>
              ))}
            </div>
          </section>
        )
      })}
    </div>
  )
}

export function Issues({ route, container, todos }: { route: Route; container: HTMLElement | null; todos?: boolean }) {
  const work = useWork()
  const run = useRun()
  const area = todos ? "home" : "code", page = todos ? "todos" : "issues"
  const place = useAreaPlace(route, area)
  const chosen = useProject()
  const project = todos ? undefined : chosen
  const kept = showChoice.use()
  const [mine, setMine] = useState<Show>("mine")
  const show = todos ? mine : kept
  const board = boardChoice.use()
  const [cursor, setCursor] = useState<string>()
  const [menu, setMenu] = useState<Menu>()
  const into = project?.id ?? work.projects[0]?.id
  const [title, setTitle, sendTitle] = useLine(todos ? "new to-do" : "new issue:" + into)
  const [adding, setAdding] = useState(Boolean(title.trim()))
  const box = useRef<HTMLInputElement>(null)
  const issues = useMemo(() => matching(work.issues, show, project?.id, todos), [work.issues, show, project, todos])
  const at = Math.max(0, issues.findIndex((i) => i.id === cursor))
  const current = issues[at]
  const own = current && !isTask(current)
  const open = (id: string) => { setCursor(id); route.go({ area, page, id }) }
  const create = () => sendTitle(async (text, key) => {
    const { title, due } = todos ? quickTodo(text, Date.now()) : { title: text }
    const answer = await run({ type: "issue.create", key, title, patch: todos ? { assignee: "me", ...(due && { due }) } : { ...(show === "mine" && { assignee: "me" }), project: into } })
    if (answer?.id) setCursor(answer.id)
    return answer
  })
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement
      if (route.read().page !== page || route.read().id || e.metaKey || e.ctrlKey || e.altKey || e.defaultPrevented || target.closest("input, textarea, [contenteditable], [role=dialog], [cmdk-root]")) return
      const step = (by: number) => { const next = issues[Math.min(issues.length - 1, Math.max(0, at + by))]; if (next) setCursor(next.id) }
      const act: Record<string, () => void> = {
        j: () => step(1), ArrowDown: () => step(1), k: () => step(-1), ArrowUp: () => step(-1),
        Enter: () => current && open(current.id), s: () => setMenu("state"), a: () => own && setMenu("assignee"), p: () => own && setMenu("priority"),
        c: () => setAdding(true), b: () => boardChoice.set(!board),
      }
      if (!act[e.key] || (e.key === "Enter" && target.closest("button"))) return
      e.preventDefault()
      act[e.key]()
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  })
  const groups = issues.reduce<Issue[][]>((all, i) => { if (all.at(-1)?.[0].state === i.state) all.at(-1)!.push(i); else all.push([i]); return all }, [])
  return (
    <div className="@container/issues flex h-full flex-col">
      <div className="flex h-9 shrink-0 items-center gap-1 pr-3 pl-2">
        <Tabs label="Show" on={show} pick={(next) => (todos ? setMine : showChoice.set)(next)} tabs={(todos ? todoShows : shows).map((s) => ({ tab: s.show, label: todos && s.show === "mine" ? "Open" : s.label, count: matching(work.issues, s.show, project?.id, todos).length }))} />
        <span className="flex-1" />
        {!todos && <ProjectPick />}
        <Button size="icon-sm" variant="ghost" aria-label={board ? "List" : "Board"} title={(board ? "List" : "Board") + " (B)"} onClick={() => boardChoice.set(!board)}>{board ? <List /> : <Columns3 />}</Button>
        <Button size="sm" variant="pill" className="rounded-full" title={(todos ? "New to-do" : "New issue") + " (C)"} onClick={() => { setAdding(true); box.current?.focus() }}><Plus /> {todos ? "New to-do" : "New issue"}</Button>
      </div>
      {(adding || title.trim()) && (todos || !work.loading) && (
        <form className="mx-4 mb-2 flex h-10 shrink-0 items-center gap-2.5 rounded-card border bg-card px-3 focus-within:ring-2 focus-within:ring-ring/40" onSubmit={(e) => { e.preventDefault(); void create() }}>
          <IssueGlyph state="todo" />
          <input ref={box} autoFocus aria-label={todos ? "New to-do" : "New issue"} placeholder={todos ? "New to-do" : "New issue in " + (project ?? work.projects[0])?.name} value={title} onChange={(e) => setTitle(e.target.value)} onKeyDown={(e) => { if (e.key === "Escape") { e.preventDefault(); setTitle(""); setAdding(false) } }} onBlur={(e) => { if (!title.trim()) afterPress(e.currentTarget, () => setAdding(false)) }} className="min-w-0 flex-1 bg-transparent text-body outline-none" />
          <Button variant="primary" size="xs" disabled={!title.trim()} className="rounded-full px-3">Add</Button>
        </form>
      )}
      <div className="flex min-h-0 flex-1">
        <div className="min-w-0 flex-1">
        {board ? <Board issues={show === "done" ? issues : [...issues, ...matching(work.issues, "done", project?.id, todos).filter((i) => show !== "mine" || todos || i.assignee === "me")]} open={open} /> : (
          <div role="listbox" aria-label={todos ? "To-dos" : "Issues"} className={cn("h-full overflow-y-auto px-4 pt-2", CLEAR)}>
            {/* One list and not a list for each state, so a row that moves keeps its open menu and its focus. The first of a state draws the surface they all lie on. */}
            {groups.flatMap((some) => some.map((i, n) => (
              <div key={i.id} className={n === some.length - 1 ? "mb-5" : undefined}>
                {!n && <><Heading title={issueStates.find((s) => s.state === i.state)!.label} action={<Count of={some.length} />} /><div className="relative"><div data-rows className="absolute inset-x-0 rounded-[14px] bg-card" style={{ height: some.length * ROW }} /></div></>}
                <Row issue={i} route={route} on={current?.id === i.id} first={!n} last={n === some.length - 1} menu={current?.id === i.id ? menu : undefined} setMenu={(m) => { setCursor(i.id); setMenu(m) }} open={() => open(i.id)} hover={() => !menu && setCursor(i.id)} />
              </div>
            )))}
            {!issues.length && !work.loading && <p className="px-3.5 py-2 text-body text-muted-foreground">{show === "done" ? "Nothing done yet" : todos ? "Nothing on your list" : "No issues"}{project && <Button size="xs" variant="ghost" className="ml-2" onClick={() => projectChoice.set("")}>All projects</Button>}</p>}
          </div>
        )}
        </div>
        {todos && !board && <TodosSide done={show === "done" ? [] : matching(work.issues, "done", undefined, true)} route={route} />}
      </div>
      <IssueCard id={place.page === page ? place.id : undefined} route={route} container={container} />
    </div>
  )
}

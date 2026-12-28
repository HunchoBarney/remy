import { useEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent } from "react"
import { ArrowUpRight, Folder, Play, Plus, Trash2 } from "lucide-react"
import { toast } from "sonner"
import { DetailCard, Group } from "@/components/detail-card"
import { TaskDate } from "@/components/task-date"
import { Row, Rows } from "@/components/row"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { useWords } from "@/hooks/use-words"
import { lineAt } from "@/lib/line"
import { sendDraft, type Draft } from "@/lib/draft"
import { ago, dueAt, hasTime, isoDay, taskDeadline } from "@/lib/format"
import { appTitle } from "@/lib/tool-words"
import { cn } from "@/lib/utils"
import { useClient, useRemyState } from "@/state"
import type { Agent, Issue, IssueState, Thread, Work } from "@/work/model"
import { blocked as held, cantCode, closed, live } from "@/work/model"
import { botMac, isTask, TASK } from "@/work/from-core"
import { useRun, useStore, useWork } from "@/work/store"
import { taker } from "../ask"
import { agentChoices, agentOf, AppMark, Dot, Face, IssueGlyph, movesOf, nameOf, Pick, priorities, Priority, stateLabel, stateWords, useLine, useMinute, You } from "../bits"
import { projectChoice } from "../nav"
import { PullIcon } from "../pane"
import { issuePlace, threadPlace, type Route } from "../route"
import { takenBack } from "../undo"

const field = "-mx-1.5 flex h-7 w-[calc(100%+12px)] items-center gap-2 rounded-md px-1.5 text-left text-body outline-none hover:bg-foreground/[0.06] focus-visible:ring-2 focus-visible:ring-ring/50"

export function issueSetup(work: Work, project?: string, agent?: Agent) {
  if (!work.subscription) return
  if (work.subscription.problem) return "Set up ChatGPT"
  if (agent?.runner_id && !work.subscription.macs.includes(agent.runner_id)) return "Check bot’s Mac"
  if (!botMac(work, project, agent)) {
    const at = work.projects.find((p) => p.id === project)
    if (at && !at.repos.length && !at.folders?.length) return "Add a repository"
    return "Open project folder"
  }
}

export function issueChoices(work: Work, project?: string) {
  const choices = agentChoices(work, true, project)
  const at = work.projects.find((p) => p.id === project)
  return choices.filter((c) => {
    const agent = work.agents.find((a) => a.id === c.value)
    return c.value === "me" || !issueSetup(work, project, cantCode(at, agent) ? undefined : agent)
  })
}

export function openSetup(route: Route, work: Work, project?: string) {
  if (project && !work.subscription?.problem) projectChoice.set(project)
  route.go({ area: "code" })
}

type CardProps = { id?: string; route: Route; container: HTMLElement | null; onClose?: () => void }
type CommentDraft = { was: string; text: string | null; saving?: boolean }
type Comment = NonNullable<Issue["comments"]>[number]
const dirty = (draft: CommentDraft) => draft.text !== null && draft.text.trim() !== draft.was

export function IssueCard(props: CardProps) {
  const { source, subscribe } = useStore()
  const home = useSyncExternalStore(subscribe, () => source.generation)
  return <IssueDetails key={JSON.stringify([home, props.id])} {...props} />
}

function IssueDetails({ id, route, container, onClose }: CardProps) {
  const work = useWork()
  const run = useRun()
  const client = useClient()
  const { tasks } = useRemyState()
  const now = useMinute()
  const { source } = useStore()
  const target = id ? source.commentTarget?.(id) : undefined
  const comment = lineAt(client.words, "comment:" + id, target)
  useSyncExternalStore(client.words.subscribe, comment.snapshot)
  const text = comment.read()
  const composer = useRef<HTMLInputElement>(null)
  const [drafts, setDrafts] = useState(new Map<string, CommentDraft>())
  const dirtyComments = [...drafts].filter(([, draft]) => dirty(draft)).map(([key]) => key)
  const blocked = dirtyComments.length > 0 || comment.conflict(true)
  const beforeStart = comment.conflict(true) ? "Check your comment draft before starting work." : "Save or cancel your comment changes before starting work."
  const [sub, setSub, sendSub] = useLine("smaller:" + id)
  useEffect(() => (id ? source.open(id) : undefined), [source, id])
  const issue = work.issues.find((i) => i.id === id)
  const close = onClose ?? (() => { const { id: _, ...page } = route.read(); route.go(page) })
  const row = (key: string, comment?: Comment) => {
    const setDraft = (draft?: CommentDraft) => setDrafts(current => {
      const next = new Map(current)
      if (draft) next.set(key, draft)
      else next.delete(key)
      return next
    })
    return <IssueComment key={key} issue={id!} comment={comment} loading={!issue?.comments} now={now}
      draft={drafts.get(key)} setDraft={setDraft} onRemoved={() => composer.current?.focus()} />
  }
  const unsent = comment.snapshot().all.filter((line, i) => line.text.trim() && (!issue || (i > 0 && comment.misplaced(line))))
  const recovery = unsent.map((line, i) => <div key={i} className="mb-3 flex flex-wrap items-center gap-2 text-small">
    <p role="status">This comment wasn’t sent. Copy what you need before clearing it.</p>
    <textarea aria-label="Unsent comment" readOnly rows={3} value={line.text} className="w-full rounded-md border bg-card px-2 py-1 text-body" />
    <Button size="xs" variant="ghost" onClick={() => comment.discard(line)}>Clear draft</Button>
  </div>)
  if (!issue) return <DetailCard open={blocked || unsent.length > 0} onOpenChange={(o) => !o && close()} container={container} layoutId={"issue-" + id} title="Unsaved comment changes">
    {dirtyComments.map(key => row(key))}
    {recovery}
  </DetailCard>
  const set = (patch: Parameters<typeof run>[0] extends infer C ? C extends { type: "issue.update"; patch: infer P } ? P : never : never) => {
    if (blocked && patch.assignee && patch.assignee !== "me") return void toast.error(beforeStart)
    void run({ type: "issue.update", issue: issue.id, patch })
  }
  const worked = (t: Thread) => Number(live(t.state)) * 2 + Number(t.issue === issue.id)
  const threads = work.threads.filter((t) => t.issue === issue.id || issue.threads.includes(t.id)).sort((a, b) => worked(b) - worked(a) || b.at - a.at)
  const children = work.issues.filter((i) => i.parent === issue.id)
  const parent = work.issues.find((i) => i.id === issue.parent)
  const blockers = work.issues.filter((i) => issue.blocked_by?.includes(i.id))
  const agent = agentOf(work, issue.assignee)
  const project = work.projects.find((p) => p.id === issue.project)
  const bot = agent && agent.id !== "remy" && !cantCode(project, agent) ? agent : taker(work, issue.project)
  const running = threads.some((t) => live(t.state))
  const idle = !closed(issue) && !running
  const own = !isTask(issue)
  const task = !own && tasks?.tasks.find((t) => TASK + t.id === issue.id)
  const noun = issue.key ? "issue" : "to-do"
  const from = issue.source === "remy" ? undefined : issue.source
  const rewrite = async (field: "title" | "body", text: string, was: string) => Boolean(await run({ type: "issue.update", issue: issue.id, patch: { [field]: text }, was: { [field]: was } }))
  const comments = new Map(issue.comments?.map(c => [issue.id + ":" + (c.by === "me" ? "me:" : "other:") + c.id, c]))
  const rows = new Set([...comments.keys(), ...dirtyComments])
  const remove = () => {
    if (running) return void toast.error(`Stop the work on this ${noun} before removing it.`)
    const undone = takenBack("Removing " + (issue.key || issue.title))
    close()
    void run({ type: "issue.delete", issue: issue.id, undone })
  }
  /** Finished with no pull request to follow, so what came of it is his to look at. */
  const ready = (t: Thread) => issue.state === "review" && t.state === "done" && t.pull?.state !== "open" && t.pull?.state !== "draft"
  /** A task since moved to another issue has that one's work now. */
  const mine = threads.filter((t) => !t.issue || t.issue === issue.id)
  /** Finished work while the issue waits on him, also when a later try failed. */
  const result = issue.state === "review" && !mine.some((t) => live(t.state)) ? mine.find((t) => t.state === "done") : undefined
  const startable = idle && bot && issue.source === undefined && !held(work, issue) ? bot : undefined
  const setup = startable && issueSetup(work, issue.project, startable)
  const line = (t: Thread, first: boolean) => {
    const said = t.step ?? (t.state && stateWords[t.state])
    if (!first) return ["Earlier", ago(t.at, now), said].filter(Boolean).join(" · ")
    return ready(t) ? "Ready for you" + (t.step ? " · " + t.step : "") : said
  }
  return (
    <DetailCard open onOpenChange={(o) => !o && close()} container={container} layoutId={"issue-" + issue.id} eyebrow={<>{issue.key || "To-do"}{project && <> · {project.name}</>}</>}
      title={own ? <Words key={issue.id} label="title" value={issue.title} place={"issue:" + issue.id + ":title"} onSave={(text, was) => rewrite("title", text, was)} /> : issue.title}
      aside={<>
        <Group title="Status"><Pick label="Move to" value={issue.state} choices={movesOf(issue)} onPick={(s) => set({ state: s as IssueState })}><button className={field}><IssueGlyph state={issue.state} /> {stateLabel(issue.state)}</button></Pick></Group>
        {own && <Group title="With"><Pick label="Give it to" value={issue.assignee} choices={issueChoices(work, issue.project)} onPick={(assignee) => set({ assignee, ...(assignee !== "me" && { state: "doing" as const }) })}><button className={field}>{issue.assignee === "me" ? "You" : agent ? <><Face agent={agent} size={18} /> {agent.name}</> : <span className="text-muted-foreground">Nobody</span>}</button></Pick></Group>}
        {own ? <Group title="Priority"><Pick label="Priority" value={String(issue.priority)} choices={[4, 3, 2, 1, 0].map((p) => ({ value: String(p), label: priorities[p], icon: <Priority level={p} /> }))} onPick={(p) => set({ priority: Number(p) })}><button className={field}><Priority level={issue.priority} /> {priorities[issue.priority]}</button></Pick></Group>
          : issue.priority > 0 && <Group title="Priority"><span className="flex h-7 items-center gap-2 text-body"><Priority level={issue.priority} /> {priorities[issue.priority]}</span></Group>}
        {project && <Group title="Project"><span className="flex h-7 items-center gap-2 text-body"><Folder className="size-3.5" /> {project.name}</span></Group>}
        {own ? <Group title="Due"><DueDate key={issue.id} place={"issue:" + issue.id + ":due"} due={issue.due} now={now} onSave={async (due) => Boolean(await run({ type: "issue.update", issue: issue.id, patch: { due } }))} /></Group>
          : task ? <Group title="Due"><TaskDate key={task.id} task={task} list={tasks?.lists.find((l) => l.id === task.list)} now={now} /></Group>
          : issue.due && <Group title="Due"><span className="text-body">{taskDeadline(issue.due, !hasTime(issue.due), now)!.label}</span></Group>}
        {own && work.reminds && !closed(issue) && <Group title="Reminder"><DueDate key={issue.id} place={"issue:" + issue.id + ":remind"} remind due={issue.remind_at} from={issue.due} now={now} onSave={async (at) => Boolean(await run({ type: "issue.remind", issue: issue.id, at }))} />{issue.remind_at !== undefined && <NotificationsOff />}</Group>}
        {from && <Group title="From">{issue.url?.startsWith("https://")
          ? <button className={field} onClick={() => client.send({ type: "open", target: issue.url! })}><AppMark slug={from} className="size-3.5" /> <span className="truncate">Open in {appTitle(from)}</span> <ArrowUpRight className="size-3.5 shrink-0 text-faint" /></button>
          : <span className="flex h-7 items-center gap-2 text-body"><AppMark slug={from} className="size-3.5" /> {appTitle(from)}</span>}</Group>}
        {parent && <Group title="Part of"><button className={field} title={parent.title} onClick={() => route.go(issuePlace(parent))}><IssueGlyph state={parent.state} /> <span className="truncate">{parent.title}</span></button></Group>}
        {blockers.length > 0 && <Group title="Blocked by">{blockers.map((b) => <button key={b.id} className={field} onClick={() => route.go(issuePlace(b))}><IssueGlyph state={b.state} /> <span className="truncate">{b.title}</span></button>)}</Group>}
        {issue.labels.length > 0 && <Group title="Labels"><span className="flex flex-wrap gap-1">{issue.labels.map((l) => <span key={l} className="rounded-full border px-2 text-small text-muted-foreground">{l}</span>)}</span></Group>}
        {own && <button className={cn(field, "text-muted-foreground")} onClick={remove}><Trash2 className="size-3.5" /> Remove {noun}</button>}
      </>}>
      {own
        ? <Words key={issue.id} label="description" long value={issue.body ?? ""} disabled={issue.partial} place={"issue:" + issue.id + ":body"} onSave={(text, was) => rewrite("body", text, was)} />
        : <p className={cn("text-body leading-5 whitespace-pre-wrap text-pretty", !issue.body && "text-muted-foreground")}>{issue.body ?? "No description"}</p>}
      {(result || startable) && <div className="mt-3 flex flex-wrap gap-2">
        {result && <Button size="sm" className="rounded-full px-3.5" onClick={() => route.go(threadPlace(result))}>See the result</Button>}
        {setup ? <Button size="sm" disabled={blocked} variant={result ? "outline" : "default"} className="rounded-full px-3.5" onClick={() => openSetup(route, work, issue.project)}>{setup}</Button>
          : startable && <Button size="sm" disabled={blocked} variant={result ? "outline" : "default"} className="rounded-full px-3.5" onClick={() => set({ assignee: startable.id, state: "doing" })}><Play className="size-3! fill-current" /> Start {result && "again "}with {startable.name}</Button>}
        {startable && dirtyComments.length > 0 && <p role="status" className="self-center text-small text-muted-foreground">{beforeStart}</p>}
      </div>}
      {threads.length > 0 && <section aria-label="Work" className="mt-5">
        <Rows>
          {threads.map((t, i) => (
            <Row key={t.id} onPress={() => route.go(threadPlace(t))} label="" lead={<Face agent={agentOf(work, t.agent)} size={26} />}
              title={i ? <span className="font-normal text-muted-foreground">{t.title}</span> : t.title}
              about={t.state && <span className={cn("flex items-center gap-1.5", !i && ready(t) && "text-foreground")}><Dot state={t.state} /> <span className="truncate">{line(t, !i)}</span></span>}
              end={t.pull && <span className="flex items-center gap-1"><PullIcon pull={t.pull} />#{t.pull.number}</span>} />
          ))}
        </Rows>
      </section>}
      <section aria-label="Smaller issues" className="mt-5">
        {children.map((c) => <button key={c.id} onClick={() => route.go(issuePlace(c))} className="-mx-2 flex h-8 w-[calc(100%+16px)] items-center gap-2.5 rounded-lg px-2 text-left text-body outline-none hover:bg-muted/70 focus-visible:ring-2 focus-visible:ring-ring/50"><IssueGlyph state={c.state} /><span className="text-small text-muted-foreground tabular">{c.key}</span><span className="min-w-0 flex-1 truncate">{c.title}</span><Face agent={agentOf(work, c.assignee)} size={18} /></button>)}
        {issue.project && <form className="flex h-8 items-center gap-2.5" onSubmit={(e) => { e.preventDefault(); void sendSub((title, key) => run({ type: "issue.create", key, title, patch: { parent: issue.id, project: issue.project } })) }}>
          <Plus className="size-4 text-faint" /><input aria-label="Add a smaller issue" placeholder="Add a smaller issue" value={sub} onChange={(e) => setSub(e.target.value)} className="min-w-0 flex-1 bg-transparent text-body outline-none placeholder:text-faint" />
        </form>}
      </section>
      {own && <section aria-label="Comments" className="mt-5 border-t pt-4">
        {[...rows].map(key => row(key, comments.get(key)))}
        {recovery}
        {comment.conflict() && <p role="status" className="mb-2 text-small text-muted-foreground">A draft may be for another discussion. Copy what you need before clearing it. <button type="button" className="underline" onClick={() => comment.write("")}>Clear draft</button></p>}
        <form onSubmit={(e) => { e.preventDefault(); if (target === source.commentTarget?.(issue.id)) void comment.send((text, key) => run({ type: "issue.comment", key, issue: issue.id, text })) }}>
          <input ref={composer} aria-label="Comment" placeholder="Comment" readOnly={comment.conflict()} value={text} onChange={(e) => comment.write(e.target.value)} className="h-9 w-full rounded-full border bg-card px-3.5 text-body outline-none focus-visible:ring-2 focus-visible:ring-ring/40" />
        </form>
      </section>}
    </DetailCard>
  )
}

function IssueComment({ issue, comment, loading, now, draft, setDraft, onRemoved }: {
  issue: string; comment?: Comment; loading: boolean; now: number; draft?: CommentDraft; setDraft: (draft?: CommentDraft) => void; onRemoved: () => void
}) {
  const work = useWork()
  const run = useRun()
  const { source } = useStore()
  const saving = draft?.saving
  const action = useRef<HTMLButtonElement>(null)
  const removing = draft?.text === null
  const cancel = () => {
    setDraft(undefined)
    requestAnimationFrame(() => action.current?.focus())
  }
  if (!comment) return !draft || !dirty(draft) ? null : (
    <div className="mb-3 flex flex-wrap items-center gap-2 text-small">
      <p role="status">{loading ? "Waiting for comments. Your changes aren’t saved yet." : "The comment you edited is no longer here. Your changes weren’t saved."}</p>
      <textarea aria-label="Unsaved changes" readOnly rows={3} value={draft.text ?? ""} className="w-full rounded-md border bg-card px-2 py-1 text-body" />
      {loading && source.reload && <Button size="xs" variant="outline" onClick={source.reload}>Refresh comments</Button>}
      <Button size="xs" variant="ghost" disabled={saving} onClick={cancel}>{loading ? "Cancel" : "Discard changes"}</Button>
    </div>
  )
  const { by, name, at, text, seq } = comment
  const changed = draft && draft.was !== text
  const save = async () => {
    if (!draft || saving || changed || seq === undefined) return
    const next = draft.text === null ? null : draft.text.trim()
    if (next === "" || next === text) return
    setDraft({ ...draft, saving: true })
    if (await run({ type: "issue.comment.update", issue, seq, comment: comment.id, was: draft.was, text: next })) {
      if (removing) { setDraft(); onRemoved() }
      else cancel()
    } else setDraft(draft)
  }
  return (
    <div className="mb-3 flex gap-2.5">
      <span className="mt-px shrink-0">{by === "me" ? <You /> : <Face agent={agentOf(work, by)} size={20} />}</span>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-x-2 text-small text-muted-foreground">
          <p className="min-w-0 wrap-anywhere"><span className="font-medium text-foreground">{name ?? nameOf(work, by)}</span> · {ago(at, now)}</p>
          {by === "me" && seq !== undefined && !draft && <>
            <button ref={action} type="button" aria-label="Edit comment" className="rounded-sm hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50" onClick={() => setDraft({ was: text, text })}>Edit</button>
            <button type="button" aria-label="Remove comment" className="rounded-sm hover:text-destructive focus-visible:ring-2 focus-visible:ring-ring/50" onClick={() => setDraft({ was: text, text: null })}>Remove</button>
          </>}
        </div>
        {(!draft || removing) && <p className="text-body whitespace-pre-wrap wrap-anywhere">{text}</p>}
        {draft && <form data-keeps-escape data-clear className="mt-1 space-y-1.5" onSubmit={(e) => { e.preventDefault(); void save() }} onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || e.keyCode === 229) return
          if (e.key === "Escape" && !saving) cancel()
          if (!removing && e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); void save() }
        }}>
          {draft.text === null ? <p className="text-small">Remove this comment? Other comments will stay.</p>
            : <textarea aria-label="Edit comment" autoFocus rows={3} maxLength={32000} value={draft.text} readOnly={saving}
                onChange={(e) => setDraft({ ...draft, text: e.target.value })}
                className="w-full rounded-md border bg-card px-2 py-1 text-body outline-none focus-visible:ring-2 focus-visible:ring-ring/40" />}
          {seq === undefined && <p role="status" className="text-small text-muted-foreground">This version of Remy can’t change comments. Cancel or reconnect to an updated version.</p>}
          {changed && !saving && <p role="status" className="text-small text-muted-foreground wrap-anywhere">Changed somewhere else.{!removing && ` It now says: “${text}”`}</p>}
          <div className="flex flex-wrap gap-1.5">
            <Button type="button" size="xs" variant="ghost" className="rounded-full px-3" autoFocus={removing} disabled={saving} onClick={cancel}>Cancel</Button>
            <Button type="submit" size="xs" variant={removing ? "destructive" : "primary"} className="rounded-full px-3"
              disabled={saving || seq === undefined || changed || (!removing && (!draft.text?.trim() || draft.text.trim() === text))}>{removing ? "Remove comment" : "Save"}</Button>
          </div>
        </form>}
      </div>
    </div>
  )
}

/** Why a reminder would only show on Home, and the way to change it. */
function NotificationsOff() {
  const client = useClient()
  if (!useRemyState().settings?.notifications_off) return null
  return <p className="text-small text-pretty text-muted-foreground">Notifications are off for Remy. <button type="button" className="rounded-sm font-medium text-foreground outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/50" onClick={() => client.send({ type: "permission.request", app: "Notifications" }, "settings")}>Turn on…</button></p>
}

/** His to-do's day, and a time if he gives it one. With `remind` it is when to remind him, which has a time and is still to come, and starts from `from`. Nothing is written unless he changes a field and saves. */
function DueDate({ place, due, now, remind, from, onSave }: { place: string; due?: number; now: number; remind?: boolean; from?: number; onSave: (due: number | undefined) => Promise<boolean> }) {
  const [edit, setEdit] = useWords<{ date: string; time: string; was: { date: string; time: string } }>(place)
  const [saving, setSaving] = useState(false)
  const said = due === undefined ? undefined : taskDeadline(due, !hasTime(due), now)!.label
  const words = remind ? { add: "Remind me", change: "Change reminder, ", date: "Reminder date", time: "Reminder time", remove: "Remove reminder" } : { add: "Add a date", change: "Change due date, ", date: "Due date", time: "Due time, optional", remove: "Remove date" }
  const open = () => {
    const fields = (at: number) => ({ date: isoDay(new Date(at)), time: hasTime(at) ? new Date(at).toTimeString().slice(0, 5) : "" })
    const was = due === undefined ? { date: "", time: "" } : fields(due)
    const start = from === undefined ? undefined : { ...fields(from), time: fields(from).time || "09:00" }
    // WebKit draws an empty date as today's, so the field starts with today in it.
    const first = !remind ? { date: isoDay(new Date(now)), time: "" } : start && dueAt(start.date, start.time) > now ? start : fields(new Date(now).setMinutes(60, 0, 0))
    setEdit({ ...(due === undefined ? first : was), was })
  }
  if (!edit) return <button type="button" aria-label={said ? words.change + said : words.add} className={cn(field, !said && "text-muted-foreground")} onClick={open}>{said ?? words.add}</button>
  // What he typed stays here until it is taken.
  const save = async (next: number | undefined) => {
    if (saving) return
    setSaving(true)
    if (await onSave(next)) setEdit(undefined)
    setSaving(false)
  }
  const past = remind && Boolean(edit.date && edit.time) && dueAt(edit.date, edit.time) <= now
  const submit = () => {
    if (past) return
    if (edit.date === edit.was.date && edit.time === edit.was.time) setEdit(undefined)
    else if (edit.date) void save(dueAt(edit.date, edit.time))
  }
  return (
    <form data-keeps-escape className="space-y-1.5" onKeyDown={(e) => { if (e.key === "Escape") setEdit(undefined) }} onSubmit={(e) => { e.preventDefault(); submit() }}>
      <Input type="date" aria-label={words.date} autoFocus required min="1970-01-02" max="9999-12-31" readOnly={saving} value={edit.date} onChange={(e) => setEdit({ ...edit, date: e.target.value })} />
      <Input type="time" aria-label={words.time} className={cn(!edit.time && "[&::-webkit-datetime-edit]:opacity-45")} required={remind} readOnly={saving} value={edit.time} onChange={(e) => setEdit({ ...edit, time: e.target.value })} />
      {past && <p role="status" className="text-small text-muted-foreground">That time has passed.</p>}
      <span className="flex flex-wrap gap-1.5">
        <Button type="submit" size="xs" variant="primary" disabled={saving || past} className="rounded-full px-3">Save</Button>
        {due !== undefined && <Button type="button" size="xs" variant="ghost" disabled={saving} className="rounded-full px-3" onClick={() => void save(undefined)}>{words.remove}</Button>}
        <Button type="button" size="xs" variant="ghost" className="rounded-full px-3" onClick={() => setEdit(undefined)}>Cancel</Button>
      </span>
    </form>
  )
}

/** Words he presses to change, an issue's or a bot's name. One that changed elsewhere meanwhile is shown to him before his can replace it. What he typed and didn't save is still at `place` when the field comes back. */
export function Words({ place, label, value, long, disabled, onSave }: { place: string; label: string; value: string; long?: boolean; disabled?: boolean; onSave: (text: string, was: string) => Promise<boolean> }) {
  const { words } = useClient()
  const [kept, setEdit] = useWords<Draft>(place)
  const [found] = useState(kept)
  /** Only a field he just opened takes the typing. */
  const [pressed, setPressed] = useState(false)
  // As the field comes back, a draft that says nothing new is dropped.
  const same = Boolean(kept) && kept === found && !kept!.sending && (disabled ? [kept!.was] : [kept!.was, value]).some((words) => words.trim() === kept!.text.trim())
  useEffect(() => { if (same) setEdit(undefined) }, [same, setEdit])
  const edit = same ? undefined : kept
  const sending = edit?.sending
  if (!edit) return (
    <button type="button" aria-label={"Edit " + label} disabled={disabled} onClick={() => { setPressed(true); setEdit({ text: value, was: value }) }}
      className={cn("-mx-1.5 block w-[calc(100%+12px)] rounded-md px-1.5 text-left whitespace-pre-wrap wrap-anywhere outline-none enabled:hover:bg-foreground/[0.06] focus-visible:ring-2 focus-visible:ring-ring/50", long && "py-0.5 text-body leading-5", long && !value && "text-muted-foreground")}>
      {value || "Add a description"}
    </button>
  )
  // While it is on its way `value` is already his, and his words stay here until they are taken.
  const saving = Boolean(sending)
  const changed = !saving && !disabled && value !== edit.was
  const save = () => {
    if (saving || disabled) return
    const text = edit.text.trim()
    if (text === value || (!long && !text)) return setEdit(undefined)
    const over = changed ? value : edit.was
    sendDraft(words, place, { text: edit.text, was: over }, onSave(text, over))
  }
  const props = {
    "aria-label": long ? "Description" : label.charAt(0).toUpperCase() + label.slice(1), autoFocus: pressed, value: edit.text, readOnly: saving,
    onChange: (e: { target: { value: string } }) => setEdit({ ...edit, text: e.target.value }),
    onKeyDown: (e: KeyboardEvent) => {
      if (e.nativeEvent.isComposing || e.keyCode === 229) return
      if (e.key === "Escape") { if (!saving) setEdit(undefined) }
      else if (e.key === "Enter" && (!long || e.metaKey || e.ctrlKey)) { e.preventDefault(); if (!changed) save() }
    },
    className: "w-full rounded-md border bg-card px-2 py-1 text-body font-normal tracking-normal outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
  }
  return (
    <form data-keeps-escape className="space-y-1.5 text-small font-normal tracking-normal" onSubmit={(e) => { e.preventDefault(); save() }}>
      {long ? <textarea {...props} rows={5} /> : <input {...props} />}
      {changed && <p role="status" className="text-muted-foreground wrap-anywhere">Changed somewhere else. It now says: “{value}”</p>}
      <span className="flex gap-1.5">
        <Button type="submit" size="xs" variant="primary" disabled={saving || disabled} className="rounded-full px-3">{changed ? "Replace it" : "Save"}</Button>
        <Button type="button" size="xs" variant="ghost" disabled={saving} className="rounded-full px-3" onClick={() => setEdit(undefined)}>Cancel</Button>
      </span>
    </form>
  )
}

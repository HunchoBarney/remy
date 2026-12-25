import { Ellipsis } from "lucide-react"
import { useId, useRef, useState } from "react"
import { toast } from "sonner"
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { Input } from "@/components/ui/input"
import { live, withHelpers, withPlan, type Plan, type Project, type Thread, type Work } from "@/work/model"
import { useRun, useStore, useWork } from "@/work/store"
import { projectChoice } from "./nav"
import { threadPlace, type Place, type Route } from "./route"
import { useStopThread } from "./stop"
import { takenBack } from "./undo"

/** A chat, then what its agents started for it, not what he went on with himself. */
const withOwn = (threads: Thread[], id: string): string[] => [id, ...threads.filter((t) => t.parent === id && !t.detached).flatMap((t) => withOwn(threads, t.id))]

/** The rarer things to do with a chat or a project, always in view. */
function Menu({ noun, working, asks, pinned, onPin, onRename, onArchive, onDelete }: { noun: string; working: boolean; asks: boolean; pinned?: boolean; onPin?: () => void; onRename: () => void; onArchive?: () => void; onDelete?: () => void }) {
  const { offline } = useWork()
  const picked = useRef<() => void>(undefined)
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild><Button size="icon-xs" variant="ghost" aria-label={noun + " options"} title={noun + " options"} className="shrink-0 text-muted-foreground"><Ellipsis /></Button></DropdownMenuTrigger>
      {/* What he picks opens once the menu has handed focus back, or that would take the first letters he types. */}
      <DropdownMenuContent align="start" className="w-44" onCloseAutoFocus={() => { picked.current?.(); picked.current = undefined }}>
        <DropdownMenuItem disabled={offline} onSelect={() => { picked.current = onRename }}>Rename</DropdownMenuItem>
        {onPin && <DropdownMenuItem disabled={offline} onSelect={onPin}>{pinned ? "Unpin" : "Pin"}</DropdownMenuItem>}
        {onArchive && <DropdownMenuItem disabled={offline || working} onSelect={() => { picked.current = onArchive }}>Archive</DropdownMenuItem>}
        {onDelete && <DropdownMenuItem variant="destructive" disabled={offline} onSelect={() => { picked.current = onDelete }}>{working ? "Stop and delete…" : asks ? "Delete…" : "Delete"}</DropdownMenuItem>}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/** A new name. It stays open with what he typed until it is taken, and shows him one given somewhere else before his replaces it. */
function Rename({ noun, name, max, close, save }: { noun: string; name: string; max: number; close: () => void; save: (name: string, was: string) => Promise<unknown> }) {
  const [text, setText] = useState(name)
  const [was] = useState(name)
  const [saving, setSaving] = useState(false)
  const changed = useId()
  const words = text.trim()
  // While it is on its way the name is already his.
  const elsewhere = !saving && name !== was && name !== words
  const submit = async () => {
    if (saving || !words) return
    if (words === name) return close()
    setSaving(true)
    if (await save(words, name)) close()
    else setSaving(false)
  }
  return (
    <Dialog open onOpenChange={(open) => { if (!open && !saving) close() }}>
      <DialogContent showCloseButton={false} aria-describedby={elsewhere ? changed : undefined}>
        <DialogTitle>Rename {noun}</DialogTitle>
        <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); void submit() }}>
          <Input aria-label="Name" autoFocus maxLength={max} readOnly={saving} value={text} onChange={(e) => setText(e.target.value)} onFocus={(e) => e.target.select()} />
          {elsewhere && <p id={changed} role="status" className="text-small text-muted-foreground wrap-anywhere">Changed on another device: <span className="text-foreground">{name}</span></p>}
          <div className="flex justify-end gap-2">
            <Button type="button" variant="ghost" className="rounded-full px-3.5" disabled={saving} onClick={close}>Cancel</Button>
            <Button variant="primary" type="submit" className="rounded-full px-3.5" disabled={saving || !words}>{elsewhere ? "Replace it" : "Save"}</Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  )
}

function Ask({ title, text, action, close, onYes }: { title: string; text: string; action: string; close: () => void; onYes: () => void }) {
  return (
    <AlertDialog open onOpenChange={(open) => !open && close()}>
      <AlertDialogContent size="sm">
        <AlertDialogHeader>
          <AlertDialogTitle className="line-clamp-3 wrap-anywhere">{title}</AlertDialogTitle>
          <AlertDialogDescription>{text}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction variant="destructive" onClick={onYes}>{action}</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

/** Stops what is going of the chats `name` has, and resolves true once all of it stopped, so only then is anything deleted. */
function useEnd(name: string) {
  const stop = useStopThread()
  const store = useStore()
  return async (its: (work: Work) => Thread[]) => {
    const asked = new Set<string>()
    // A plan's next task may start while the one before it is being stopped.
    for (;;) {
      const going = its(store.read()).filter((t) => live(t.state) && !asked.has(t.id))
      if (!going.length) return true
      for (const { id } of going) asked.add(id)
      // Stopping one stops what it started, but not a chat he went on with himself.
      if (await stop(...going.filter((t) => t.detached || !going.some((above) => above.id === t.parent)).map((t) => t.id))) continue
      if (store.read().offline) toast.error(`“${name}” wasn’t deleted, because Remy isn’t connected.`)
      return false
    }
  }
}

/** Renames and deletes a chat or a goal. `its` finds its chats, `also` is what goes with it, `loses` is what others lose by it, and `up` is where he is once it went. */
function Kept({ noun, name, its, also, loses, up, open: opened, route, rename, remove, lead, archives }: { /** The chat a goal is pinned by. */ lead?: Thread; /** Whether it can be put away: a goal with a plan can't. */ archives?: boolean; noun: "Chat" | "Goal"; name: string; its: (work: Work) => Thread[]; also?: string; loses?: string; up: (at: Place) => Place; /** Whether he is looking at it, or at something that goes with it. */ open: (at: Place) => boolean; route: Route; rename: (title: string, was: string) => Promise<unknown>; remove: (undone: Promise<boolean>) => Promise<unknown> }) {
  const work = useWork()
  const store = useStore()
  const end = useEnd(name)
  const [open, setOpen] = useState<"rename" | "delete">()
  const close = () => setOpen(undefined)
  const goes = its(work)
  const working = goes.some((t) => live(t.state))
  // Create lists these as goals of their own, so he is told before they go.
  const [own, ...more] = goes.filter((t) => t.detached && goes.some((above) => above.id === t.parent))
  const asks = working || Boolean(own || loses)
  const lost = [
    also && also[0].toUpperCase() + also.slice(1) + " are deleted too.",
    own && `That includes “${own.title}”${more.length ? ` and ${more.length} more` : ""}, which you went on with yourself.`,
    loses,
    working && "What isn’t finished is lost.",
  ].filter(Boolean).join(" ")
  const run = useRun()
  const pin = lead && (() => void run({ type: "thread.set", thread: lead.id, pinned: !lead.pinned }))
  const archive = async () => {
    // Old helpers may not be here yet, and would be left behind as goals of their own.
    try { await store.source.helpers?.(lead!.id) } catch { return void toast.error(`“${name}” wasn’t archived. Try again.`) }
    const at = route.read(), here = opened(at), threads = withOwn(store.read().threads, lead!.id)
    if (here) route.go(up(at))
    if (!await run({ type: "thread.archive", threads, away: true })) { if (here) route.go(at); return }
    toast(<span className="line-clamp-2 wrap-anywhere">Archived “{name}”</span>, { action: { label: "Undo", onClick: () => void run({ type: "thread.archive", threads, away: false }) } })
  }
  const go = async () => {
    // Stopping takes a while, and he may have gone on to something else.
    const at = route.read(), here = opened(at)
    const undone = takenBack(`Deleting “${name}”${also ? " and " + also : ""}`)
    if (here) route.go(up(at))
    void remove(undone)
    if (!await undone || !here) return
    // Its project may have been deleted since.
    const { plans = [], threads } = store.source.read()
    if ([...plans, ...threads].some(({ id }) => id === at.id)) route.go(at)
  }
  return <>
    <Menu noun={noun} working={working} asks={asks} pinned={lead?.pinned} onPin={pin} onArchive={lead && archives ? () => void archive() : undefined} onRename={() => setOpen("rename")} onDelete={work.deletes ? () => (asks ? setOpen("delete") : void go()) : undefined} />
    {open === "rename" && <Rename noun={noun.toLowerCase()} name={name} max={200} close={close} save={rename} />}
    {open === "delete" && <Ask title={working ? `Stop “${name}” and delete it?` : `Delete “${name}”?`} text={lost} action={working ? "Stop and delete" : "Delete"} close={close} onYes={() => void end(its).then((stopped) => { if (stopped) void go() })} />}
  </>
}

/** Renames and deletes a chat, with the chats its agents started. */
export function ThreadMenu({ thread, noun = "Chat", up, route }: { thread: Thread; noun?: "Chat" | "Goal"; up?: Place; route: Route }) {
  const work = useWork()
  const run = useRun()
  const its = (work: Work) => withHelpers(work.threads, thread.id)
  const goes = its(work)
  const plan = work.plans?.find((p) => p.pieces.some((piece) => piece.thread === thread.id))
  const done = plan?.pieces.find((piece) => piece.thread === thread.id && piece.state === "done")
  const awaited = done && plan!.pieces.some((piece) => piece.after.includes(done.id) && (piece.state === "waiting" || piece.state === "blocked"))
  const parent = work.threads.find((t) => t.id === thread.parent)
  return <Kept noun={noun} lead={noun === "Goal" ? thread : undefined} archives name={thread.title} its={its} also={goes.length > 1 ? "the chats it started" : undefined} loses={awaited ? "The tasks waiting for it won’t be told what it did." : undefined} route={route}
    up={({ area }) => up ?? (parent ? threadPlace(parent) : area === "bots" ? { area, id: thread.agent } : { area })} open={(at) => goes.some((t) => t.id === at.id)}
    rename={(title, was) => run({ type: "thread.rename", thread: thread.id, title, was })} remove={(undone) => run({ type: "thread.delete", thread: thread.id, undone })} />
}

/** Renames and deletes a goal that has a plan, with the chats of its team. */
export function PlanMenu({ plan, route }: { plan: Plan; route: Route }) {
  const work = useWork()
  const run = useRun()
  const its = (work: Work) => withPlan(work.threads, work.plans?.find((p) => p.id === plan.id) ?? plan)
  const goes = its(work)
  return <Kept noun="Goal" lead={work.threads.find((t) => t.id === plan.thread)} name={plan.title} its={its} also={goes.some((t) => t.id !== plan.thread) ? "its agents’ chats" : undefined} route={route}
    up={() => ({ area: "code" })} open={(at) => at.id === plan.id || goes.some((t) => t.id === at.id)}
    rename={(title, was) => run({ type: "plan.rename", plan: plan.id, title, was })} remove={(undone) => run({ type: "plan.delete", plan: plan.id, everything: true, undone })} />
}

/** Renames and deletes a project. It needs no page of its own, so it goes wherever the project's name is. */
export function ProjectMenu({ project, route }: { project: Project; route: Route }) {
  const work = useWork()
  const run = useRun()
  const store = useStore()
  const end = useEnd(project.name)
  const [open, setOpen] = useState<"rename" | "delete">()
  const close = () => setOpen(undefined)
  const its = ({ threads, issues }: Work) => threads.filter((t) => t.project === project.id || issues.some((i) => i.id === t.issue && i.project === project.id))
  const working = its(work).some((t) => live(t.state))
  const bots = work.agents.some((a) => a.project === project.id)
  const remove = async () => {
    if (!await end(its)) return
    const { plans = [], issues, ...was } = store.read()
    if (!await run({ type: "project.delete", project: project.id })) return
    const { area, id } = route.read()
    if (area === "code" && id && [...its({ issues, ...was }), ...[...plans, ...issues].filter((it) => it.project === project.id)].some((it) => it.id === id)) route.go({ area })
    if (projectChoice.read() === project.id) projectChoice.set("")
    toast(<span className="line-clamp-2 wrap-anywhere">Deleted “{project.name}”</span>)
  }
  return <>
    <Menu noun="Project" working={working} asks onRename={() => setOpen("rename")} onDelete={work.deletes ? () => setOpen("delete") : undefined} />
    {open === "rename" && <Rename noun="project" name={project.name} max={80} close={close} save={(name, was) => run({ type: "project.rename", project: project.id, name, was })} />}
    {open === "delete" && <Ask title={working ? `Stop the work in “${project.name}” and delete it?` : `Delete “${project.name}”?`} text={`Its chats, issues and plans are deleted for good.${bots ? " Its bots stay, paused." : ""} Your own folders and GitHub aren’t touched.`} action={working ? "Stop and delete" : "Delete"} close={close} onYes={() => void remove()} />}
  </>
}

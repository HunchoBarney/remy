import { Ellipsis } from "lucide-react"
import { useId, useRef, useState } from "react"
import { toast } from "sonner"
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { Input } from "@/components/ui/input"
import { live, withHelpers, withPlan, type Plan, type Project, type Thread } from "@/work/model"
import { useRun, useStore, useWork } from "@/work/store"
import { projectChoice } from "./nav"
import { threadPlace, type Place, type Route } from "./route"
import { useStopThread } from "./stop"
import { takenBack } from "./undo"

/** The rarer things to do with a chat or a project, always in view. */
function Menu({ noun, working, onRename, onDelete }: { noun: string; working: boolean; onRename: () => void; onDelete?: () => void }) {
  const { offline } = useWork()
  const picked = useRef<() => void>(undefined)
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild><Button size="icon-xs" variant="ghost" aria-label={noun + " options"} title={noun + " options"} className="shrink-0 text-muted-foreground"><Ellipsis /></Button></DropdownMenuTrigger>
      {/* What he picks opens once the menu has handed focus back, or that would take the first letters he types. */}
      <DropdownMenuContent align="start" className="w-44" onCloseAutoFocus={() => { picked.current?.(); picked.current = undefined }}>
        <DropdownMenuItem disabled={offline} onSelect={() => { picked.current = onRename }}>Rename</DropdownMenuItem>
        {onDelete && <DropdownMenuItem variant="destructive" disabled={offline} onSelect={() => { picked.current = onDelete }}>{working ? "Stop and delete…" : noun === "Project" ? "Delete…" : "Delete"}</DropdownMenuItem>}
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
            <Button type="submit" className="rounded-full px-3.5" disabled={saving || !words}>{elsewhere ? "Replace it" : "Save"}</Button>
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

/** Stops the work `name` still has, and resolves true once all of it stopped, so only then is anything deleted. */
function useEnd(name: string) {
  const stop = useStopThread()
  const store = useStore()
  return async (threads: Thread[]) => {
    const going = threads.filter((t) => live(t.state))
    // Stopping one stops what it started, but not a chat he went on with himself.
    const stopped = await stop(...going.filter((t) => t.detached || !going.some((above) => above.id === t.parent)).map((t) => t.id))
    if (!stopped && store.read().offline) toast.error(`“${name}” wasn’t deleted, because Remy isn’t connected.`)
    return stopped
  }
}

/** Renames and deletes a chat or a goal. `also` is what goes with it, and `up` is where he is once it went. */
function Kept({ noun, name, goes, also, up, open: opened, route, rename, remove }: { noun: "Chat" | "Goal"; name: string; goes: Thread[]; also?: string; up: (at: Place) => Place; /** Whether he is looking at it, or at something that goes with it. */ open: (at: Place) => boolean; route: Route; rename: (title: string, was: string) => Promise<unknown>; remove: (undone: Promise<boolean>) => Promise<unknown> }) {
  const work = useWork()
  const end = useEnd(name)
  const [open, setOpen] = useState<"rename" | "delete">()
  const close = () => setOpen(undefined)
  const working = goes.some((t) => live(t.state))
  const go = async () => {
    // Stopping takes a while, and he may have gone on to something else.
    const at = route.read(), here = opened(at)
    const undone = takenBack(`Deleting “${name}”${also ? " and " + also : ""}`)
    if (here) route.go(up(at))
    void remove(undone)
    if (await undone && here) route.go(at)
  }
  return <>
    <Menu noun={noun} working={working} onRename={() => setOpen("rename")} onDelete={work.deletes ? () => (working ? setOpen("delete") : void go()) : undefined} />
    {open === "rename" && <Rename noun={noun.toLowerCase()} name={name} max={200} close={close} save={rename} />}
    {open === "delete" && <Ask title={`Stop “${name}” and delete it?`} text={(also ? also[0].toUpperCase() + also.slice(1) + " are deleted too. " : "") + "What isn’t finished is lost."} action="Stop and delete" close={close} onYes={() => void end(goes).then((stopped) => { if (stopped) void go() })} />}
  </>
}

/** Renames and deletes a chat, with the chats its agents started. */
export function ThreadMenu({ thread, noun = "Chat", up, route }: { thread: Thread; noun?: "Chat" | "Goal"; up?: Place; route: Route }) {
  const work = useWork()
  const run = useRun()
  const goes = withHelpers(work.threads, thread.id)
  const parent = work.threads.find((t) => t.id === thread.parent)
  return <Kept noun={noun} name={thread.title} goes={goes} also={goes.length > 1 ? "the chats it started" : undefined} route={route}
    up={({ area }) => up ?? (parent ? threadPlace(parent) : area === "bots" ? { area, id: thread.agent } : { area })} open={(at) => goes.some((t) => t.id === at.id)}
    rename={(title, was) => run({ type: "thread.rename", thread: thread.id, title, was })} remove={(undone) => run({ type: "thread.delete", thread: thread.id, undone })} />
}

/** Renames and deletes a goal that has a plan, with the chats of its team. */
export function PlanMenu({ plan, route }: { plan: Plan; route: Route }) {
  const work = useWork()
  const run = useRun()
  const goes = withPlan(work.threads, plan)
  return <Kept noun="Goal" name={plan.title} goes={goes} also={goes.some((t) => t.id !== plan.thread) ? "its agents’ chats" : undefined} route={route}
    up={() => ({ area: "code" })} open={(at) => at.id === plan.id || goes.some((t) => t.id === at.id)}
    rename={(title, was) => run({ type: "plan.rename", plan: plan.id, title, was })} remove={(undone) => run({ type: "plan.delete", plan: plan.id, everything: true, undone })} />
}

/** Renames and deletes a project. It needs no page of its own, so it goes wherever the project's name is. */
export function ProjectMenu({ project }: { project: Project }) {
  const work = useWork()
  const run = useRun()
  const end = useEnd(project.name)
  const [open, setOpen] = useState<"rename" | "delete">()
  const close = () => setOpen(undefined)
  const going = work.threads.filter((t) => live(t.state) && (t.project === project.id || work.issues.some((i) => i.id === t.issue && i.project === project.id)))
  const bots = work.agents.some((a) => a.project === project.id)
  const remove = async () => {
    if (!await end(going) || !await run({ type: "project.delete", project: project.id })) return
    if (projectChoice.read() === project.id) projectChoice.set("")
    toast(<span className="line-clamp-2 wrap-anywhere">Deleted “{project.name}”</span>)
  }
  return <>
    <Menu noun="Project" working={going.length > 0} onRename={() => setOpen("rename")} onDelete={work.deletes ? () => setOpen("delete") : undefined} />
    {open === "rename" && <Rename noun="project" name={project.name} max={80} close={close} save={(name, was) => run({ type: "project.rename", project: project.id, name, was })} />}
    {open === "delete" && <Ask title={going.length ? `Stop the work in “${project.name}” and delete it?` : `Delete “${project.name}”?`} text={`Its chats, issues and plans are deleted for good.${bots ? " Its bots stay, paused." : ""} Your own folders and GitHub aren’t touched.`} action={going.length ? "Stop and delete" : "Delete"} close={close} onYes={() => void remove()} />}
  </>
}

import { Ellipsis } from "lucide-react"
import { useId, useRef, useState } from "react"
import { toast } from "sonner"
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { Input } from "@/components/ui/input"
import { live, withHelpers, type Project, type Thread } from "@/work/model"
import { useRun, useWork } from "@/work/store"
import { projectChoice } from "./nav"
import { threadPlace, type Route } from "./route"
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
        {onDelete && <DropdownMenuItem variant="destructive" disabled={offline} onSelect={() => { picked.current = onDelete }}>{working ? "Stop and delete…" : noun === "Chat" ? "Delete" : "Delete…"}</DropdownMenuItem>}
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

/** Renames and deletes a chat, with the chats its agents started. */
export function ThreadMenu({ thread, route }: { thread: Thread; route: Route }) {
  const work = useWork()
  const run = useRun()
  const stop = useStopThread()
  const [open, setOpen] = useState<"rename" | "delete">()
  const close = () => setOpen(undefined)
  const going = withHelpers(work.threads, thread.id)
  const working = going.some((t) => live(t.state))
  const helped = going.length > 1
  const remove = async () => {
    const parent = work.threads.find((t) => t.id === thread.parent)
    const at = route.read()
    // Stopping takes a while, and he may have gone on to something else.
    const here = at.page === "chat" && going.some((t) => t.id === at.id)
    const undone = takenBack(`Deleting “${thread.title}”${helped ? " and the chats it started" : ""}`)
    if (here) route.go(parent ? threadPlace(parent) : at.area === "bots" ? { area: at.area, id: thread.agent } : { area: at.area })
    void run({ type: "thread.delete", thread: thread.id, undone })
    if (await undone && here) route.go(at)
  }
  return <>
    <Menu noun="Chat" working={working} onRename={() => setOpen("rename")} onDelete={work.deletes ? () => (working ? setOpen("delete") : void remove()) : undefined} />
    {open === "rename" && <Rename noun="chat" name={thread.title} max={200} close={close} save={(title, was) => run({ type: "thread.rename", thread: thread.id, title, was })} />}
    {open === "delete" && <Ask title={`Stop “${thread.title}” and delete it?`} text={(helped ? "The chats it started are deleted too. " : "") + "What isn’t finished is lost."} action="Stop and delete" close={close} onYes={() => void stop(thread.id).then((stopped) => { if (stopped) void remove() })} />}
  </>
}

/** Renames and deletes a project. It needs no page of its own, so it goes wherever the project's name is. */
export function ProjectMenu({ project }: { project: Project }) {
  const work = useWork()
  const run = useRun()
  const stop = useStopThread()
  const [open, setOpen] = useState<"rename" | "delete">()
  const close = () => setOpen(undefined)
  const going = work.threads.filter((t) => live(t.state) && (t.project === project.id || work.issues.some((i) => i.id === t.issue && i.project === project.id)))
  const bots = work.agents.some((a) => a.project === project.id)
  const remove = async () => {
    // Stopping one stops what it started.
    const tops = going.filter((t) => !going.some((above) => above.id === t.parent))
    if ((await Promise.all(tops.map((t) => stop(t.id)))).includes(false)) return
    if (!await run({ type: "project.delete", project: project.id })) return
    if (projectChoice.read() === project.id) projectChoice.set("")
    toast(<span className="line-clamp-2 wrap-anywhere">Deleted “{project.name}”</span>)
  }
  return <>
    <Menu noun="Project" working={going.length > 0} onRename={() => setOpen("rename")} onDelete={work.deletes ? () => setOpen("delete") : undefined} />
    {open === "rename" && <Rename noun="project" name={project.name} max={80} close={close} save={(name, was) => run({ type: "project.rename", project: project.id, name, was })} />}
    {open === "delete" && <Ask title={going.length ? `Stop the work in “${project.name}” and delete it?` : `Delete “${project.name}”?`} text={`Its chats, issues and plans are deleted for good.${bots ? " Its bots stay, paused." : ""} Your own folders and GitHub aren’t touched.`} action={going.length ? "Stop and delete" : "Delete"} close={close} onYes={() => void remove()} />}
  </>
}

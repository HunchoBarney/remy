import { useEffect, useRef, useState } from "react"
import { Square } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog"
import type { Project, Worker, Work } from "@/work/model"
import { useStore, useWork } from "@/work/store"

const offline = (work: Work) => work.offline || work.syncing || work.loading || !work.workers
const affected = (workers: Worker[], picked: string[]) => workers.filter((one) => picked.includes(one.id) || one.parents.some((id) => picked.includes(id)))
const available = (worker: Worker) => !worker.queued && !worker.blocked

export function StopPicked({ project }: { project: Project }) {
  const work = useWork()
  const [open, setOpen] = useState(false)
  const enough = work.workers?.filter((one) => one.project === project.id && available(one)).length ?? 0
  if (!open && enough < 2) return null
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button type="button" variant="ghost" size="sm" className="w-full justify-start gap-2.5 px-2.5 font-normal text-sidebar-foreground/70"><Square />Stop several</Button>
      </DialogTrigger>
      {open && <Choose project={project} />}
    </Dialog>
  )
}

function Choose({ project }: { project: Project }) {
  const work = useWork()
  const store = useStore()
  const [before] = useState(work.workers ?? [])
  const [picked, setPicked] = useState<string[]>([])
  const [review, setReview] = useState(false)
  const [armed, setArmed] = useState(false)
  useEffect(() => {
    if (!review) return
    const timer = setTimeout(() => setArmed(true), 600)
    return () => clearTimeout(timer)
  }, [review])
  const [sent, setSent] = useState<"pending" | { left: string[]; reason?: string }>()
  const once = useRef(false)
  const cancel = useRef<HTMLButtonElement>(null)
  const own = before.filter((one) => one.project === project.id)
  const scope = affected(before, picked)
  const helpers = scope.length - picked.length
  const problem = (now: Work) => {
    if (offline(now)) return "Reconnect to choose workers. Nothing was sent."
    if (scope.some((one) => one.project !== project.id)) return "A helper is outside this project. Choose different workers."
    if (scope.some((one) => one.blocked)) return "A helper is unavailable. Choose different workers."
    if (scope.length > 24) return "Choose up to 24 workers, including helpers."
    const current = affected(now.workers!, picked)
    if (scope.length !== current.length || scope.some((one) => !current.some((next) => next.id === one.id && next.revision === one.revision && next.project === project.id && next.title === one.title && !next.blocked))) {
      return "The work changed. Close this and choose again."
    }
  }
  const [interrupted, setInterrupted] = useState(false)
  if (!sent && !interrupted && offline(work)) setInterrupted(true)
  const why = interrupted ? "Connection interrupted. Close this and choose again." : problem(work)
  const toggle = (id: string) => setPicked((old) => old.includes(id) ? old.filter((one) => one !== id) : [...old, id])
  const stop = async () => {
    if (once.current || !armed || why || problem(store.read())) return
    once.current = true
    setSent("pending")
    let reason: string | undefined
    const answer = await store.run({
      type: "stop.picked", project: project.id,
      scope: scope.map(({ id, revision }) => ({ id, revision, ...(picked.includes(id) && { picked: true as const }) })),
    }, (message) => { reason = message })
    const left = answer?.unconfirmed ?? scope.map((one) => one.id)
    setSent({ left, reason })
  }
  const rows = review ? scope : own.filter((one) => !one.queued || scope.includes(one))
  const status = sent === "pending" ? "Waiting for confirmation…" : sent ? sent.reason ?? (sent.left.length ? "Some stops aren’t confirmed. Check the tasks before trying again." : "All confirmed.")
    : why ?? (picked.length + " selected" + (helpers ? " + " + helpers + (helpers === 1 ? " helper" : " helpers") : ""))
  return (
    <DialogContent showCloseButton={false} className="max-h-[90vh] grid-rows-[auto_minmax(0,1fr)_auto_auto] wrap-anywhere">
      <DialogHeader className="max-h-[25vh] min-w-0 overflow-y-auto">
        <DialogTitle>{sent ? "Stop results" : review ? "Stop " + scope.length + " workers?" : "Choose workers to stop"}</DialogTitle>
        <DialogDescription>{project.name} · {sent ? "Only the runs you reviewed." : "Includes their helpers, even queued ones. Separate queued messages may start next."}</DialogDescription>
      </DialogHeader>
      <ul className="min-h-0 min-w-0 overflow-y-auto" aria-label={review ? "Workers to stop" : "Workers"}>
        {rows.map((one) => {
          const helper = scope.includes(one) && !picked.includes(one.id)
          const label = own.some((other) => other.id !== one.id && other.title === one.title) ? one.title + " · " + one.id.slice(-6) : one.title
          const detail = sent && sent !== "pending" ? sent.left.includes(one.id) ? "Not confirmed" : "Stopped"
            : one.blocked ?? (one.queued ? "Queued helper" : helper ? "Included helper" : undefined)
          return (
            <li key={one.id}>
              <label className="flex items-start gap-2 rounded-lg px-1 py-2 focus-within:bg-muted">
                {!review && !one.queued && <input type="checkbox" className="mt-0.5 shrink-0 accent-foreground" checked={picked.includes(one.id)} disabled={!available(one) || interrupted} onChange={() => toggle(one.id)} />}
                <span className="min-w-0">{label}{detail && <span className="block text-muted-foreground">{detail}</span>}</span>
              </label>
            </li>
          )
        })}
      </ul>
      <p role="status" className="text-muted-foreground">{status}</p>
      <DialogFooter>
        <DialogClose asChild><Button type="button" ref={cancel} variant="ghost">{sent ? "Close" : "Cancel"}</Button></DialogClose>
        {!sent && (review
          ? <Button type="button" variant="destructive" disabled={!armed || !!why} onClick={stop}>Stop {scope.length} workers</Button>
          : <Button type="button" disabled={picked.length < 2 || !!why} onClick={() => { cancel.current?.focus(); setReview(true) }}>Review selection</Button>)}
      </DialogFooter>
    </DialogContent>
  )
}

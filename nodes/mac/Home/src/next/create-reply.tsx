import { useState } from "react"
import { Button } from "@/components/ui/button"
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog"
import { available, takes } from "@/work/from-core"
import { childrenOf, live, type Project, type Thread, type Work } from "@/work/model"
import { Pick } from "./bits"

export function idleChat(work: Work, chat: Thread) {
  return !chat.id.startsWith("thr_call_") && chat.agent === "remy" && !chat.runner && !chat.project && !chat.runner_id && !chat.about && !chat.parent && !chat.issue &&
    !live(chat.state) && !chat.run && !chat.started_at && !chat.stopping && !chat.cut && !chat.lost && !chat.held?.length &&
    !work.requests.some((r) => r.thread === chat.id) && !childrenOf(work, chat.id).some((t) => live(t.state)) &&
    !work.offline && !work.loading && !work.syncing && !work.subscription?.problem && Boolean(work.subscription?.macs.length)
}

export function CreateReply({ work, text, start }: {
  work: Work; text: string; start: (project: Project, runner: string) => void
}) {
  const [review, show] = useState<string>()
  const open = review === text
  const macs = available(work).filter((c) => c.kind === "mac" && c.online)
  const projects = work.projects.filter((p) => macs.some((c) => takes(c, p)))
  if (review && (!open || !projects.length)) show(undefined)
  if (!projects.length) return null
  return <Dialog open={open} onOpenChange={(next) => show(next ? text : undefined)}>
    <DialogTrigger asChild>
      <Button variant="ghost" size="xs" className="rounded-full font-normal text-muted-foreground">Start in Create…</Button>
    </DialogTrigger>
    {open && <DialogContent showCloseButton={false} className="max-h-[90vh] overflow-y-auto sm:max-w-md">
      <DialogHeader>
        <DialogTitle>New read-only coding task</DialogTitle>
        <DialogDescription>Only this request goes to Create, without the chat history. Remy stores the task. Codex uses your ChatGPT plan, which may have limits or charges. Chat uses hosted AI.</DialogDescription>
      </DialogHeader>
      <p dir="auto" className="min-w-0 max-h-[30vh] overflow-y-auto rounded-lg bg-muted p-3 text-body whitespace-pre-wrap wrap-anywhere">{text}</p>
      <Destination key={JSON.stringify([projects, macs])} projects={projects} macs={macs} start={start} />
    </DialogContent>}
  </Dialog>
}

function Destination({ projects, macs, start }: {
  projects: Project[]; macs: Work["coders"]; start: (project: Project, runner: string) => void
}) {
  const [projectId, pick] = useState("")
  const [runner, choose] = useState("")
  const project = projects.find((p) => p.id === projectId)
  const devices = macs.filter((c) => takes(c, project))
  const mac = devices.find((c) => c.id === runner)
  return <>
    <div className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] items-center gap-2">
      Project
      <Pick label="Project" value={projectId} choices={projects.map((p) => ({ value: p.id, label: p.name, hint: p.key }))}
        onPick={(id) => { pick(id); choose("") }}>
        <Button variant="outline" className="min-w-0 justify-start"><span className="truncate">{project ? project.name + " · " + project.key : "Choose project"}</span></Button>
      </Pick>
      Mac
      <Pick label="Mac" value={runner} choices={devices.map((c) => ({ value: c.id, label: c.name }))} onPick={choose}>
        <Button variant="outline" disabled={!project} className="min-w-0 justify-start"><span className="truncate">{mac?.name ?? "Choose Mac"}</span></Button>
      </Pick>
    </div>
    <DialogFooter>
      <DialogClose asChild><Button>Cancel</Button></DialogClose>
      <Button variant="primary" disabled={!project || !mac} onClick={() => { if (project && mac) start(project, mac.id) }}>Start</Button>
    </DialogFooter>
  </>
}

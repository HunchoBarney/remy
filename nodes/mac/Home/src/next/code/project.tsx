import { useState } from "react"
import { ChevronDown, Folder, Layers } from "lucide-react"
import { Button } from "@/components/ui/button"
import { useWords } from "@/hooks/use-words"
import { useRun, useWork } from "@/work/store"
import { Pick } from "../bits"
import { projectChoice, useProject } from "../nav"

export function NewProject({ cancel: close }: { cancel?: () => void }) {
  const work = useWork()
  const run = useRun()
  const [{ name, key } = { name: "" }, setTyped] = useWords<{ name: string; key?: string }>("new project")
  const [saving, setSaving] = useState(false)
  const cancel = close && (() => { setTyped(undefined); close() })
  const create = async () => {
    if (!name.trim() || saving || work.offline) return
    setSaving(true)
    const press = key ?? crypto.randomUUID()
    setTyped({ name, key: press })
    const answer = await run({ type: "project.create", name: name.trim(), key: press })
    setSaving(false)
    if (answer?.id) {
      setTyped(undefined)
      projectChoice.set(answer.id)
      close?.()
    }
  }
  return (
    <form className="flex flex-wrap items-center gap-2 rounded-[20px] border bg-card py-2 pr-2 pl-4 shadow-[0_1px_2px_rgb(0_0_0/0.04)]" onSubmit={(e) => { e.preventDefault(); void create() }}>
      <Folder className="size-4 text-muted-foreground" />
      <input autoFocus aria-label="Project name" placeholder="Name your project" maxLength={80} disabled={saving} value={name} onChange={(e) => setTyped(e.target.value ? { name: e.target.value } : undefined)} onKeyDown={(e) => { if (e.key === "Escape" && !saving) cancel?.() }} className="min-w-24 flex-1 bg-transparent py-1 text-[14px] leading-[20px] outline-none placeholder:text-faint" />
      {cancel && <Button type="button" size="sm" variant="ghost" className="rounded-full" disabled={saving} onClick={cancel}>Cancel</Button>}
      <Button size="sm" variant="primary" className="rounded-full px-3.5" disabled={saving || work.offline || !name.trim()}>{saving ? "Creating…" : "Create project"}</Button>
    </form>
  )
}

/** Which project a list shows. */
export function ProjectPick() {
  const work = useWork()
  const project = useProject()
  if (work.projects.length < 2 && !project) return null
  return (
    <Pick label="Project" align="end" value={project?.id ?? ""} onPick={projectChoice.set} choices={[{ value: "", label: "All projects", icon: <Layers className="size-3.5" /> }, ...work.projects.map((p) => ({ value: p.id, label: p.name, icon: <Folder className="size-3.5" /> }))]}>
      <Button variant="ghost" size="sm" className="max-w-52 rounded-full font-normal text-foreground/70"><span className="truncate">{project?.name ?? "All projects"}</span><ChevronDown className="size-3.5" /></Button>
    </Pick>
  )
}

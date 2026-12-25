import { FolderGit2, Plus, X } from "lucide-react"
import { useRef, useState } from "react"
import { Button } from "@/components/ui/button"
import { afterPress } from "@/lib/after-press"
import { useWords } from "@/hooks/use-words"
import { withRepo, type Project } from "@/work/model"
import { useRun, useWork } from "@/work/store"

/** The owner/name in what he typed or pasted, which can be the address of its page or of its clone. Only one a computer can work in. */
export const repoName = (typed: string) =>
  /^(?:(?:https?:\/\/)?(?:www\.)?github\.com\/|git@github\.com:)?([a-z\d][a-z\d-]{0,38}\/[\w-][\w.-]{0,99}?)(?<!\.git)(?:\.git)?\/?$/i.exec(typed.trim())?.[1]

/** Every repository of a project. A task starts in the first. */
export function Repositories({ project }: { project: Project }) {
  const run = useRun()
  const { offline } = useWork()
  const [typed = "", setTyped] = useWords<string>("repo:" + project.id)
  const [opening, setAdding] = useState(false)
  const adding = opening || Boolean(typed)
  const [wrong, setWrong] = useState("")
  const [asked, setAsked] = useState("")
  const opened = useRef(0)
  const open = () => { opened.current++; setAdding(true) }
  const close = (next?: string) => { setAdding(false); setTyped(undefined, next); setWrong("") }
  const add = async () => {
    const repo = repoName(typed)
    if (!repo) return setWrong(/^[^\s/]+\/[^\s/]+$/.test(typed.trim()) ? "Remy can’t use that name. Check it on GitHub." : "Write it as owner/name.")
    if (withRepo(project.repos, repo) === project.repos) return setWrong(repo + " is already here.")
    close(typed)
    const at = opened.current
    const taken = await run({ type: "project.repo", project: project.id, repo })
    // His words come back, unless he has opened this for something else since.
    if (at !== opened.current) return
    if (!taken) setAdding(true)
    setTyped(taken ? undefined : typed)
  }
  return (
    <section aria-label="Repositories">
      <div className="flex h-7 items-center justify-between pr-1 pl-3 text-small font-medium text-foreground/70"><h3>Repositories</h3>{!adding && <Button size="xs" variant="ghost" className="text-muted-foreground" aria-label="Add a repository" disabled={offline} onClick={open}><Plus /> Add</Button>}</div>
      {(project.repos.length > 0 || adding) && <div>
        {project.repos.map(({ repo }, i) => (
          <div key={repo} className="group flex h-10 items-center gap-2.5 px-3">
            <FolderGit2 className="size-4 shrink-0 text-muted-foreground" />
            <span className="min-w-0 flex-1 truncate text-body" title={repo}>{asked === repo ? `Remove ${repo}?` : repo}</span>
            {asked === repo ? <>
              <Button autoFocus size="xs" variant="ghost" className="rounded-full px-2.5" onClick={() => setAsked("")}>Cancel</Button>
              <Button size="xs" variant="destructive" className="rounded-full px-3" onClick={() => { setAsked(""); void run({ type: "project.repo", project: project.id, repo, remove: true }) }}>Remove</Button>
            </> : <>
              {i === 0 && project.repos.length > 1 && <span className="text-small text-muted-foreground">Default</span>}
              <Button size="icon-xs" variant="ghost" className="text-muted-foreground" aria-label={"Remove " + repo} title="Remove" disabled={offline} onClick={() => setAsked(repo)}><X /></Button>
            </>}
          </div>
        ))}
        {adding && (
          <form className="px-3" onSubmit={(e) => { e.preventDefault(); void add() }}>
            <div className="flex h-10 items-center gap-2.5">
              <Plus className="size-4 shrink-0 text-faint" />
              <input autoFocus aria-label="Repository" aria-invalid={Boolean(wrong)} aria-describedby={wrong ? "repo-wrong" : undefined} placeholder="owner/name" autoCapitalize="off" autoCorrect="off" spellCheck={false} value={typed} onChange={(e) => { setAdding(true); setTyped(e.target.value); setWrong("") }} onKeyDown={(e) => { if (e.key === "Escape") { e.preventDefault(); close() } }} onBlur={(e) => { if (!typed.trim()) afterPress(e.currentTarget, close) }} className="min-w-0 flex-1 bg-transparent text-body outline-none" />
              <Button variant="primary" size="xs" disabled={!typed.trim() || offline} className="rounded-full px-3">Add</Button>
            </div>
            {wrong && <p id="repo-wrong" role="alert" className="pb-2.5 pl-[26px] text-small text-destructive">{wrong}</p>}
          </form>
        )}
      </div>}
      {!project.repos.length && !adding && <p className="px-3 py-1.5 text-body text-muted-foreground">No repositories</p>}
    </section>
  )
}

import { useRef } from "react"
import { FileDiff, FlaskConical, GitPullRequest, SquareTerminal } from "lucide-react"
import type { CodeClient } from "@/bridge/code"
import { Button } from "@/components/ui/button"
import { Counts } from "./changes-pane"
import { count, isActive, nextStep, useActions, useCode, useFolder, useKeepFocus, useOffline, useRequest, useThread, type Pane } from "./parts"
import { MergeButton } from "./pull-request-pane"
import { useCleanUp } from "./task-menu"
import { partlyPassed, testWords } from "./tests-pane"
import "./harness.css"

const busyWords: Record<string, string> = {
  commit: "Committing…", push: "Pushing…", openPullRequest: "Opening pull request…", merge: "Merging…",
  removeWorkspace: "Cleaning up…", restoreWorkspace: "Restoring…",
}
const checkWords = { none: "", pending: " · Checks running", passing: " · Checks passed", failing: " · Checks failed" }

/** Icons are enough where the bar is narrow, such as beside an open pane. The words stay for VoiceOver. */
const narrow = "@max-[580px]:sr-only"

/** Where the work stands, and the one obvious thing to do next. */
export function NextStepBar({ client, threadId, pane, show }: {
  client: CodeClient; threadId: string; pane?: Pane; show: (pane: Pane, opener: HTMLElement) => void
}) {
  const thread = useThread(client, threadId)
  const folder = useFolder(client, thread?.folderId)
  const github = useCode(client, s => s.github)
  const offline = useOffline(client)
  const actions = useActions(client)
  const cleanUp = useCleanUp(client, threadId)
  const bar = useRef<HTMLDivElement>(null)
  useKeepFocus(bar, "[data-next]:not(:disabled), [data-pane]")
  const key = `${threadId}:work`
  const active = !!thread && isActive(thread)
  useRequest(client, `${threadId}:changes`, { type: "changes", threadId }, {
    needed: !!thread && !active && !thread.workspaceMissing && !thread.readOnly && !thread.parentId, have: Boolean(thread?.changes), about: `${thread?.turnId}:${thread?.status}`,
  })
  if (!thread || thread.parentId) return null
  const { changes, tests, pullRequest: pr } = thread
  const files = changes?.files ?? []
  const size = thread.size ?? (changes && {
    files: files.length, additions: files.reduce((n, f) => n + (f.additions ?? 0), 0), deletions: files.reduce((n, f) => n + (f.deletions ?? 0), 0),
  })
  const step = thread.readOnly ? undefined : nextStep(thread, folder, github)
  const busy = actions.pending(key) || Boolean(thread.busy)
  // Those panes say it themselves.
  const error = (pane === "Changes" || pane === "Pull request" ? undefined : actions.error(key)) ?? actions.error(`${threadId}:watch`) ?? actions.error("github")
  const act = (opener: HTMLElement) => {
    if (step?.kind === "show") show(step.pane, opener)
    else if (step?.kind === "push") void actions.run(key, { type: "push", threadId })
    else if (step?.kind === "restore") void actions.run(key, { type: "restoreWorkspace", threadId })
    else if (step?.kind === "connectGitHub") void actions.run("github", { type: "connectGitHub" })
    else if (step?.kind === "fix") void actions.run(`${threadId}:watch`, { type: "watch", threadId, autoFix: true })
    else if (step?.kind === "cleanUp") void cleanUp.remove()
  }
  // A failure keeps its words.
  const chip = (name: Pane, icon: React.ReactNode, title: string, label: React.ReactNode, bad?: boolean) => (
    <Button size="sm" variant="ghost" data-pane={name} aria-pressed={pane === name} title={title} className={`gap-1.5 px-2 font-normal aria-pressed:bg-accent ${bad ? "text-destructive" : ""}`}
      onClick={e => show(name, e.currentTarget)}>{icon}<span className={`flex items-center gap-1.5 ${bad ? "" : narrow}`}>{label}</span></Button>
  )
  const changed = size?.files ? count(size.files, "file") : undefined
  const tested = tests && `${testWords[tests.state]}${partlyPassed(tests) ? " · What changed" : ""}`
  const pulled = pr && `#${pr.number}${pr.state === "merged" ? " · Merged" : pr.state === "closed" ? " · Closed" : checkWords[pr.checks.state]}`
  const checksFailed = pr?.checks.state === "failing" && pr.state === "open"
  return (
    <div ref={bar} className="@container mb-1" role="group" aria-label="Results">
      {error && <p role="alert" className="mb-1 px-1 text-small wrap-anywhere text-destructive">{error}</p>}
      <div className="flex min-h-8 flex-wrap items-center gap-x-0.5 gap-y-1">
        {chip("Changes", <FileDiff />, changed ? `Changes · ${changed}` : "Changes", changed && size ? <>{changed} <Counts {...size} /></> : "Changes")}
        {!thread.readOnly && <>
          {chip("Tests", <FlaskConical />, tested ?? "Tests", tested ?? "Tests", tests?.state === "failed")}
          {chip("Pull request", <GitPullRequest />, pulled ? `Pull request ${pulled}` : "Pull request", checksFailed ? <span><span className={narrow}>#{pr.number} · </span>Checks failed</span> : pulled ?? "Pull request", checksFailed)}
          {chip("Terminal", <SquareTerminal />, "Terminal", "Terminal")}
        </>}
        <span className="ml-auto flex items-center gap-1">
          {step?.kind === "restore" && !busy && <span className="px-1 text-small text-muted-foreground">Folder is gone</span>}
          {busy ? <span role="status" className="px-1 text-small text-muted-foreground">{busyWords[thread.busy ?? ""] ?? "Working…"}</span> :
            step?.kind === "merge" ? <MergeButton primary client={client} threadId={threadId} /> :
            step && !(step.kind === "show" && step.pane === pane) &&
              <Button size="sm" data-next disabled={offline || actions.pending(`${threadId}:watch`) || actions.pending("github")} onClick={e => { if (e.detail < 2) act(e.currentTarget) }}>{step.label}</Button>}
        </span>
      </div>
      {cleanUp.dialog}
    </div>
  )
}

import { useRef, useState } from "react"
import { Check, CircleAlert, CircleDashed, ExternalLink, GitMerge, Minus } from "lucide-react"
import type { CodeClient, CodeComment, CodePullRequest, CodeThread } from "@/bridge/code"
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Switch } from "@/components/ui/switch"
import { ago } from "@/lib/format"
import { Prose } from "./conversation"
import { count, isActive, shortCommit, useActions, useCode, useDraft, useFolder, useKeepFocus, useOffline, useRequest, useThread, webLink } from "./parts"
import { WorkError } from "./work-error"
import "./harness.css"

const states = { open: "Open", draft: "Draft", merged: "Merged", closed: "Closed" }
const checkWords = { none: "No checks", pending: "Checks running", passing: "Checks passed", failing: "Checks failed" }

function CheckMark({ state }: { state: string }) {
  if (/fail|error|cancel|timed/i.test(state)) return <CircleAlert className="size-4 shrink-0 text-destructive" aria-label="Failed" />
  if (/pass|success/i.test(state)) return <Check className="size-4 shrink-0 text-event-green" aria-label="Passed" />
  if (/skip|neutral/i.test(state)) return <Minus className="size-4 shrink-0 text-muted-foreground" aria-label="Skipped" />
  return <CircleDashed className="size-4 shrink-0 text-muted-foreground" aria-label="Running" />
}

const sameToMerge = (a: CodePullRequest, b?: CodePullRequest) => a.number === b?.number && a.url === b.url && a.base === b.base && a.headCommit === b.headCommit

/** The page's one confirm: it names the pull request, where it goes and the commit, and merges only that. */
export function MergeButton({ client, threadId, primary }: { client: CodeClient; threadId: string; primary?: boolean }) {
  const pr = useThread(client, threadId)?.pullRequest
  const offline = useOffline(client)
  const actions = useActions(client)
  const [asking, setAsking] = useState<CodePullRequest>()
  const key = `${threadId}:work`
  if (!pr?.headCommit || pr.state !== "open") return null
  const moved = asking && !sameToMerge(asking, pr)
  return <>
    <Button variant={primary ? "default" : "outline"} disabled={offline || pr.mergeable !== "yes" || actions.pending(key)} onClick={() => setAsking(pr)}><GitMerge /> Merge</Button>
    <AlertDialog open={!!asking} onOpenChange={open => { if (!open) setAsking(undefined) }}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Merge #{asking?.number} into {asking?.base}?</AlertDialogTitle>
          <AlertDialogDescription className="wrap-anywhere">
            {moved ? "The pull request changed while this was open. Look at it again first." :
              <>{asking?.title} · commit <span className="font-mono">{shortCommit(asking?.headCommit ?? "")}</span>
                {asking && asking.checks.state !== "passing" && asking.checks.state !== "none" && ` · ${checkWords[asking.checks.state]}`}</>}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction disabled={moved || offline} onClick={e => {
            const now = client.getSnapshot().threads.find(t => t.id === threadId)?.pullRequest
            if (!asking?.headCommit || !sameToMerge(asking, now)) return e.preventDefault()
            void actions.run(key, { type: "merge", threadId, number: asking.number, url: asking.url, base: asking.base, expectedHead: asking.headCommit })
          }}>Merge</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  </>
}

export function ConnectGitHub({ client }: { client: CodeClient }) {
  const github = useCode(client, s => s.github)
  const offline = useOffline(client)
  const actions = useActions(client)
  const [sent, setSent] = useState(false)
  if (github?.state === "connected") return null
  if (github?.state !== "signedOut") return <p className="text-muted-foreground">{github?.detail ?? "GitHub isn’t available here yet"}</p>
  const { unconfirmedId } = github
  return (
    <div>
      <Button disabled={offline || actions.pending("github")}
        onClick={() => void actions.run("github", { type: "connectGitHub" }).then(setSent)}>Connect GitHub</Button>
      {(sent || github.detail || github.unconfirmed) && <p role="status" className="mt-2 text-small text-muted-foreground">
        {github.detail ?? (github.unconfirmed ? "GitHub hasn’t confirmed the sign-out." : "Finish connecting in your browser.")}</p>}
      {github.unconfirmed && unconfirmedId && <Button key={unconfirmedId} size="sm" variant="outline" className="mt-2" disabled={offline || actions.pending("github")}
        onClick={() => void actions.run("github", { type: "gitHubRemoved", unconfirmedId })}>I removed it on GitHub</Button>}
      {actions.error("github") && <p role="alert" className="mt-2 text-destructive">{actions.error("github")}</p>}
    </div>
  )
}

function OpenForm({ client, thread }: { client: CodeClient; thread: CodeThread }) {
  const offline = useOffline(client)
  const actions = useActions(client)
  const summary = thread.steps.filter(step => step.kind === "assistant").at(-1)?.text ?? ""
  const [title, setTitle] = useDraft(client, `pr-title:${thread.id}`, thread.title)
  const [body, setBody] = useDraft(client, `pr-body:${thread.id}`, summary)
  const [draft, setDraft] = useState(false)
  const key = `${thread.id}:work`
  const busy = actions.pending(key) || Boolean(thread.busy)
  const { changes } = thread
  const submit = async () => {
    const open = { type: "openPullRequest" as const, threadId: thread.id, title: title.trim(), body, ...(draft && { draft }) }
    if (!actions.fits(key, open)) return
    if (!changes?.pushed && !await actions.run(key, { type: "push", threadId: thread.id })) return
    void actions.run(key, open)
  }
  return (
    <form className="space-y-3" onSubmit={e => { e.preventDefault(); void submit() }}>
      <label className="block text-small font-medium">Title
        <input type="text" className="code-field mt-1 text-body font-normal" value={title} readOnly={busy} onChange={e => setTitle(e.target.value)} /></label>
      <label className="block text-small font-medium">Description
        <textarea rows={8} className="code-field mt-1 text-body font-normal" value={body} readOnly={busy} onChange={e => setBody(e.target.value)} /></label>
      <label className="flex items-center gap-2"><Checkbox checked={draft} disabled={busy} onCheckedChange={on => setDraft(on === true)} /> Draft</label>
      {!!changes?.uncommitted && <p className="text-small text-muted-foreground">{count(changes.uncommitted, "uncommitted file")} not included</p>}
      <Button variant="primary" type="submit" disabled={busy || offline || !title.trim() || !changes?.ahead || isActive(thread)}>
        {busy ? thread.busy === "push" ? "Pushing…" : "Opening…" : "Open pull request"}</Button>
    </form>
  )
}

function Comment({ comment }: { comment: CodeComment }) {
  const link = webLink(comment.url)
  return (
    <li className="border-t py-3">
      <div className="mb-1 flex items-center gap-2 text-small text-muted-foreground">
        <span className="font-medium text-foreground">{comment.author}</span>
        {comment.path && <span className="min-w-0 truncate font-mono" title={comment.path}>{comment.path.split("/").at(-1)}{comment.line ? `:${comment.line}` : ""}</span>}
        <span className="ml-auto shrink-0">{ago(Date.parse(comment.at))}</span>
        {link && <a href={link} target="_blank" rel="noreferrer" aria-label={`Open ${comment.author}’s comment on GitHub`} className="rounded outline-ring"><ExternalLink className="size-3.5" /></a>}
      </div>
      <Prose text={comment.body} />
    </li>
  )
}

/** A task's pull request: opening it, its checks and review, fixing what fails, and merging. */
export function PullRequest(props: { client: CodeClient; threadId: string }) {
  const box = useRef<HTMLDivElement>(null)
  useThread(props.client, props.threadId)
  useKeepFocus(box, "[role=switch], a, button")
  return <div ref={box}><WorkError {...props} /><Contents {...props} /></div>
}

function Contents({ client, threadId }: { client: CodeClient; threadId: string }) {
  const thread = useThread(client, threadId)
  const folder = useFolder(client, thread?.folderId)
  const connected = useCode(client, s => s.github?.state === "connected")
  const unconfirmed = useCode(client, s => s.github?.unconfirmed)
  const offline = useOffline(client)
  const actions = useActions(client)
  const [resolved, setResolved] = useState(false)
  const pr = thread?.pullRequest
  const reading = `${threadId}:pr`, commenting = `${threadId}:comments`, watching = `${threadId}:watch`
  const live = pr?.state === "open" || pr?.state === "draft"
  useRequest(client, reading, { type: "pullRequest", threadId }, { needed: connected && !!thread && !thread.readOnly, have: Boolean(pr) })
  useRequest(client, commenting, { type: "comments", threadId }, { needed: connected && !!pr, have: Boolean(thread?.comments), about: `${pr?.url} ${pr?.updatedAt} ${pr?.unresolved}` })
  useRequest(client, watching, { type: "watch", threadId, autoFix: false }, { needed: connected && live && !thread?.watching, have: Boolean(thread?.watching) })
  if (!thread) return null
  const again = (key: string, type: "pullRequest" | "comments") => actions.error(key) && (
    <p role="alert" className="mb-2 flex flex-wrap items-center gap-2 text-small text-destructive">{actions.error(key)}
      <Button size="xs" variant="ghost" disabled={offline || actions.pending(key)} onClick={() => void actions.run(key, { type, threadId })}>Try again</Button></p>)
  if (!folder?.project?.remote) return <p className="text-muted-foreground">This project isn’t on GitHub</p>
  if (!connected && !pr) return <ConnectGitHub client={client} />
  if (!pr) {
    if (actions.pending(reading)) return <p role="status" className="text-muted-foreground">Loading…</p>
    return <>{again(reading, "pullRequest")}{thread.changes?.ahead ? <OpenForm client={client} thread={thread} /> :
      <p className="text-muted-foreground">{thread.changes?.uncommitted ? "Commit first" : "Nothing to open yet"}</p>}</>
  }
  const comments = thread.comments?.filter(comment => resolved || !comment.resolved) ?? []
  const settled = thread.comments?.filter(comment => comment.resolved).length ?? 0
  const link = webLink(pr.url)
  const autoFix = thread.watching?.autoFix ?? false
  return (
    <div>
      {unconfirmed && <div className="mb-4"><ConnectGitHub client={client} /></div>}
      {again(reading, "pullRequest")}
      <h3 className="font-semibold wrap-anywhere">{pr.title}</h3>
      <p className="mt-1 mb-3 flex flex-wrap items-center gap-x-2 text-small text-muted-foreground">
        <span>{states[pr.state]} · into {pr.base}</span>
        {link && <a href={link} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 rounded underline underline-offset-2 outline-ring">#{pr.number} on GitHub</a>}
      </p>
      {live && <>
        {pr.mergeable === "conflicts" && <p className="mb-3 text-destructive">Conflicts with {pr.base}</p>}
        {pr.mergeable === "blocked" && <p className="mb-3 text-muted-foreground">GitHub isn’t allowing a merge yet</p>}
        <label className="mb-1 flex items-center justify-between gap-2">Fix failures automatically
          <Switch checked={autoFix} disabled={offline || actions.pending(watching)}
            onCheckedChange={on => void actions.run(watching, { type: "watch", threadId, autoFix: on })} /></label>
        {actions.error(watching) && <p role="alert" className="text-small text-destructive">{actions.error(watching)}</p>}
        {thread.fixing && isActive(thread) && <p role="status" className="text-small text-muted-foreground">Fixing: {thread.fixing.reason}</p>}
        <div className="my-3"><MergeButton client={client} threadId={threadId} /></div>
      </>}
      {pr.state === "closed" && !!thread.changes?.ahead && <OpenForm client={client} thread={thread} />}
      <h4 className="mt-4 mb-1 font-medium">{checkWords[pr.checks.state]}</h4>
      <ul aria-label="Checks">
        {pr.checks.items.map(({ name, state, url }) => (
          <li key={name} className="flex h-7 items-center gap-2 text-small"><CheckMark state={state} />
            {webLink(url) ? <a href={webLink(url)} target="_blank" rel="noreferrer" className="truncate rounded underline-offset-2 outline-ring hover:underline">{name}</a> : <span className="truncate">{name}</span>}
          </li>
        ))}
      </ul>
      <h4 className="mt-4 mb-1 font-medium">Review{pr.review === "approved" ? " · Approved" : pr.review === "changesRequested" ? " · Changes requested" : ""}</h4>
      {again(commenting, "comments")}
      {!thread.comments && actions.pending(commenting) && <p role="status" className="text-small text-muted-foreground">Loading…</p>}
      {thread.comments && !comments.length && <p className="text-small text-muted-foreground">No open comments</p>}
      <ul aria-label="Comments">{comments.map(comment => <Comment key={comment.id} comment={comment} />)}</ul>
      {settled > 0 && !resolved && <Button size="sm" variant="ghost" onClick={() => setResolved(true)}>Show {count(settled, "resolved comment")}</Button>}
    </div>
  )
}

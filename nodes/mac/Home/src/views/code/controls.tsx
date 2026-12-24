import { useState } from "react"
import { Check, ChevronDown, CircleAlert, CircleStop, Clock3, Eye, Folder, FolderOpen, FolderPlus, PanelLeft, RefreshCw, Shield, SquarePen, Terminal, Trash2 } from "lucide-react"
import { onlyRead, type CodeFolder, type CodeSnapshot, type CodeThread, type EngineState, type Permission } from "@/bridge/code"
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger,
} from "@/components/ui/alert-dialog"
import { Button } from "@/components/ui/button"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { StatusDot } from "@/vendor/boardui/status-dot"
import { cn } from "@/lib/utils"
import { inLine } from "../../../../CodeServer/src/waits"
import { taskState } from "./parts"

const statuses = {
  starting: "Starting", running: "Running", waiting: "Needs you", stopping: "Stopping",
  completed: "Completed", failed: "Failed", interrupted: "Stopped",
}
const engines: Record<EngineState, string> = {
  missing: "Not installed", signedOut: "Signed out", ready: "Ready", limit: "Limit reached", unavailable: "Unavailable", starting: "Starting…",
}
const permissions: Record<Permission, [string, string]> = {
  ask: ["Read-only + checks", "Sandboxed commands can run. Nothing runs outside the sandbox."],
  edit: ["Edit & run local checks", "Can write files and run commands in the workspace. Asks for wider access."],
  auto: ["Full auto", "Unavailable · isolation not verified"],
}

/** What a task waits for before it can begin, as its own page says it. */
const waitsFor = (thread: CodeThread) => {
  const { tone, label, why } = taskState(thread)
  return tone === "queued" ? `${label} · ${why}` : undefined
}

export function Status({ status, compact, onlyRead, waits }: { status: CodeThread["status"]; compact?: boolean; onlyRead?: boolean; waits?: string }) {
  return (
    <span className="inline-flex shrink-0 items-center gap-1 text-small text-muted-foreground" title={waits ?? statuses[status]}>
      {waits ? <Clock3 className="size-3.5" /> : status === "failed" ? <CircleAlert className="size-3.5 text-destructive" /> :
        status === "interrupted" ? <CircleStop className="size-3.5" /> :
        onlyRead ? <Eye className="size-3.5" /> :
        <StatusDot color={status === "waiting" ? "yellow" : status === "completed" ? "green" : "indigo"} />}
      <span className={compact ? "sr-only" : undefined}>{waits ?? statuses[status]}</span>
    </span>
  )
}

export function Projects({ state, folder, thread, select, choose, choosing }: {
  state: CodeSnapshot; folder?: CodeFolder; thread?: CodeThread
  select: (folderId: string, threadId?: string) => void; choose: () => void; choosing: boolean
}) {
  const [open, setOpen] = useState(false)
  const go = (id: string, task?: string) => { setOpen(false); select(id, task) }
  const list = (
    <nav aria-label="Projects" className="min-h-0 space-y-4 overflow-y-auto p-1">
      {state.folders.map(project => (
        <section key={project.id}>
          <div className="flex items-center gap-1">
            <Button variant="ghost" onClick={() => go(project.id)} title={project.path}
              className="min-w-0 flex-1 justify-start px-2 text-body font-semibold">
              {folder?.id === project.id ? <FolderOpen /> : <Folder />}
              <span className="truncate">{project.name}</span>
            </Button>
            <Button variant="ghost" size="icon" aria-label={`New task in ${project.name}`} title="New task" onClick={() => go(project.id)}>
              <SquarePen />
            </Button>
          </div>
          {state.threads.filter(t => t.folderId === project.id).reverse().map(t => {
            const waits = waitsFor(t)
            return <Button key={t.id} variant="ghost" onClick={() => go(project.id, t.id)}
              aria-current={thread?.id === t.id ? "page" : undefined} title={t.title} aria-label={`${t.title}, ${waits ?? statuses[t.status]}`}
              className={cn("my-0.5 h-10 w-full justify-start gap-2 px-2 text-small font-normal",
                thread?.id === t.id && "nav-pill bg-accent font-medium")}>
              <Status compact status={t.status} onlyRead={onlyRead(t, state)} waits={waits} />
              <span className="min-w-0 text-left">
                <span className="block truncate">{t.title}</span>
                {waits && <span className="block truncate text-meta font-normal text-muted-foreground">{inLine(t.waitingFor!.position)}</span>}
              </span>
            </Button>
          })}
        </section>
      ))}
      <Button variant="ghost" className="text-small text-muted-foreground" disabled={choosing || state.offline}
        onClick={() => { setOpen(false); choose() }}>
        <FolderPlus /> Choose folder
      </Button>
    </nav>
  )
  return (
    <>
      <div className="code-projects">
        <h2 className="mb-4 px-3 text-lead font-semibold">Projects</h2>
        {list}
      </div>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <Button aria-label="Projects" title="Projects" variant="ghost" size="icon-lg" className="code-project-trigger"><PanelLeft /></Button>
        </PopoverTrigger>
        <PopoverContent align="start" aria-label="Projects" className="max-h-(--radix-popover-content-available-height) w-[256px] p-1">
          {list}
        </PopoverContent>
      </Popover>
    </>
  )
}

export function Engine({ state, refresh, busy, connect, disconnect, signingIn, working }: {
  state: CodeSnapshot; refresh: () => void; busy: boolean
  connect: () => void; disconnect: () => void; signingIn: boolean; working: boolean
}) {
  const connected = state.codex === "ready" || state.codex === "limit"
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button aria-label="Engine" variant="ghost" className="px-2 text-small">
          <Terminal /> Codex {state.codex !== "ready" &&
            <span className={state.codex === "starting" ? "text-muted-foreground" : "text-destructive"}>{engines[state.codex]}</span>} <ChevronDown />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" aria-label="Engine" className="w-[286px] gap-3 p-4 text-small">
        <div className="flex items-center justify-between font-semibold">Engine
          <Button size="sm" variant="ghost" disabled={busy} onClick={refresh}><RefreshCw /> Refresh</Button>
        </div>
        <div className="flex items-center gap-2"><Check className="size-4" /> Codex <span className="ml-auto">{engines[state.codex]}</span></div>
        {state.codex === "signedOut" && <>
          <Button size="sm" disabled={busy || !!state.offline} onClick={connect}>Connect ChatGPT</Button>
          <p role="status" className="text-muted-foreground">
            {signingIn ? "Finish signing in in your browser. If you closed or declined that page, connect again." : "Uses your ChatGPT plan. Prompts, files and tool output go to OpenAI."}
          </p>
        </>}
        {connected && <>
          <div className="flex min-w-0 items-center gap-2">
            <span className="truncate text-muted-foreground" title={state.codexAccount}>{state.codexAccount ?? "ChatGPT"}</span>
            <Button size="xs" variant="ghost" className="ml-auto" disabled={busy || working || !!state.offline} onClick={disconnect}>Disconnect</Button>
          </div>
          <p className="text-muted-foreground">Check usage and extra credits in ChatGPT. Prompts, files and tool output go to OpenAI.</p>
        </>}
        <div className="flex justify-between" aria-disabled>Claude Code <span>{engines[state.claude]}</span></div>
        {state.claude !== "ready" && <p className="text-muted-foreground">Official terminal not connected</p>}
      </PopoverContent>
    </Popover>
  )
}

export function Permissions({ folder, modes, disabled, change }: {
  folder: CodeFolder; modes: Permission[]; disabled: boolean; change: (mode: Permission) => void
}) {
  const [open, setOpen] = useState(false)
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button variant="ghost" aria-label="Folder permissions" className="px-2 text-small" title={permissions[folder.mode][1]}>
          <Shield /> {permissions[folder.mode][0]} <ChevronDown />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" aria-label="Folder permissions" className="w-[292px] gap-1 p-2">
        <p className="wrap-anywhere px-2 py-1 text-small text-muted-foreground">{folder.path}</p>
        {(["ask", "edit", "auto"] as const).map(mode => (
          <Button key={mode} variant="ghost" aria-pressed={folder.mode === mode}
            className="h-auto items-start justify-between gap-2 px-2 py-2 text-left text-small whitespace-normal"
            disabled={disabled || mode === "auto" || !modes.includes(mode)}
            onClick={() => { setOpen(false); if (folder.mode !== mode) change(mode) }}>
            <span>{permissions[mode][0]}
              <span className="mt-0.5 block font-normal text-muted-foreground">
                {mode === "edit" && !modes.includes(mode) ? "Not available yet. For now Codex can read your project and answer." : permissions[mode][1]}</span>
            </span>
            {folder.mode === mode && <Check />}
          </Button>
        ))}
      </PopoverContent>
    </Popover>
  )
}

export function Forget({ title, forget, disabled }: { title: string; forget: () => void; disabled: boolean }) {
  return (
    <AlertDialog>
      <AlertDialogTrigger asChild>
        <Button variant="ghost" size="icon" aria-label="Forget thread" title="Forget thread" disabled={disabled}><Trash2 /></Button>
      </AlertDialogTrigger>
      <AlertDialogContent size="sm">
        <AlertDialogHeader>
          <AlertDialogTitle className="line-clamp-3 wrap-anywhere">Forget “{title}”?</AlertDialogTitle>
          <AlertDialogDescription>Removes this thread and its saved conversation from Remy on this Mac. The working copy and any history at OpenAI stay.</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction variant="destructive" disabled={disabled} onClick={forget}>Forget</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

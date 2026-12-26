import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { ArrowUp, ChevronDown, CircleAlert, Folder, FolderPlus, GitBranch, Sparkles, X } from "lucide-react"
import type { CodeClient, CodeFolder, CodeModel, CodeSnapshot, Permission } from "@/bridge/code"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Command, CommandEmpty, CommandInput, CommandItem, CommandList } from "@/components/ui/command"
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem,
  DropdownMenuSeparator, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { Permissions } from "./controls"
import { EngineControl, Offline, SignIn } from "./engine-control"
import { draftsFor, isWorking, shortCommit, takesMessages, useActions, useCode, useDraft, useFolder, useOffline } from "./parts"
import { ProjectSetup } from "./project-setup"
import "./harness.css"

const refusals: Record<string, string> = {
  notFound: "This folder has moved or been deleted. Choose it again.",
  notFolder: "That’s a file. Choose the folder it’s in.",
  noPermission: "Remy can’t open this folder. Allow it in System Settings, under Privacy & Security, then choose it again.",
  notRepository: "This folder isn’t a Git project. Choose one that is.",
  noCommits: "This project has no commits yet. Make the first one, then choose it again.",
  bareRepository: "This folder holds Git’s records but no files. Choose a normal copy of the project.",
  gitMissing: "Git isn’t installed on this Mac. Install Apple’s command line tools, then choose the folder again.",
}

/** Why a folder can't be used and what to do about it. */
export function FolderProblem({ client, folder, choose, opened }: {
  client: CodeClient; folder: CodeFolder; choose: () => void; opened: (folderId: string) => void
}) {
  const offline = useOffline(client)
  const actions = useActions(client)
  const { problem } = folder
  if (!problem) return null
  const inside = problem.repositories ?? []
  const key = `repository:${folder.id}`
  const open = async (path: string) => {
    const before = client.getSnapshot().folders.map(f => f.id)
    if (!await actions.run(key, { type: "openRepository", folderId: folder.id, path })) return
    const { folders } = client.getSnapshot()
    const next = folders.find(f => !before.includes(f.id)) ?? folders.find(f => f.path === path && !f.problem)
    if (next) opened(next.id)
  }
  return (
    <div role="alert">
      <h3 className="mb-1 flex items-center gap-2 font-semibold"><CircleAlert className="size-4 text-destructive" />Can’t use {folder.name}</h3>
      <p className="mb-3 wrap-anywhere">{inside.length ? "It holds more than one project. Pick the one to work in." : refusals[problem.reason] ?? problem.detail}</p>
      {!!inside.length && <ul className="mb-3 max-h-64 overflow-y-auto" aria-label="Projects inside">
        {inside.map(path => (
          <li key={path}><Button variant="ghost" className="w-full justify-start px-2 font-normal" title={path} disabled={offline || actions.pending(key)} onClick={() => void open(path)}>
            <Folder /> <span className="truncate">{path.startsWith(`${folder.path}/`) ? path.slice(folder.path.length + 1) : path}</span></Button></li>
        ))}
      </ul>}
      {actions.error(key) && <p className="mb-2 text-destructive">{actions.error(key)}</p>}
      <Button variant="outline" disabled={offline || actions.pending("choose")} onClick={choose}><FolderPlus /> Choose folder</Button>
    </div>
  )
}

function useChooseFolder(client: CodeClient, chosen: (folderId: string) => void) {
  const actions = useActions(client)
  return async () => {
    const before = client.getSnapshot().folders
    if (!await actions.run("choose", { type: "chooseFolder" })) return
    const { folders } = client.getSnapshot()
    const next = folders.find(f => !before.some(b => b.id === f.id)) ?? (folders.at(-1)?.id !== before.at(-1)?.id ? folders.at(-1) : undefined)
    if (next) chosen(next.id)
  }
}

function recents({ folders, threads }: Pick<CodeSnapshot, "folders" | "threads">) {
  const used = new Map<string, string>()
  for (const { folderId, updatedAt = "" } of threads) if (updatedAt > (used.get(folderId) ?? "")) used.set(folderId, updatedAt)
  return folders.map((folder, i) => ({ folder, i })).sort((a, b) =>
    (used.get(b.folder.id) ?? "").localeCompare(used.get(a.folder.id) ?? "") || b.i - a.i).map(({ folder }) => folder)
}

export function ProjectPicker({ client, folderId, pick, choose }: {
  client: CodeClient; folderId?: string; pick: (folderId: string) => void; choose: () => void
}) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState("")
  const folders = useCode(client, s => s.folders)
  const threads = useCode(client, s => s.threads)
  const offline = useOffline(client)
  const actions = useActions(client)
  const folder = folders.find(f => f.id === folderId)
  const needle = query.trim().toLowerCase()
  const shown = useMemo(() => open ? recents({ folders, threads }).filter(f => `${f.name} ${f.path}`.toLowerCase().includes(needle)) : [], [open, folders, threads, needle])
  const error = folders.map(f => actions.error(`remove:${f.id}`)).find(Boolean)
  return (
    <Popover open={open} onOpenChange={next => { setOpen(next); setQuery("") }}>
      <PopoverTrigger asChild>
        <Button variant={folder ? "ghost" : "default"} aria-label={folder ? `Project: ${folder.name}` : "Choose project"} className="max-w-52 px-2 text-small" title={folder?.path}>
          <Folder /> <span className="truncate">{folder?.name ?? "Choose project"}</span> <ChevronDown /></Button>
      </PopoverTrigger>
      <PopoverContent align="start" aria-label="Projects" className="w-80 gap-0 p-0">
        <Command shouldFilter={false} label="Projects">
          <CommandInput placeholder="Find a project" value={query} onValueChange={setQuery} />
          <CommandList>
            {!!folders.length && <CommandEmpty>No match</CommandEmpty>}
            {shown.map(f => (
              <div key={f.id} className="flex items-center">
                <CommandItem value={f.id} data-checked={f.id === folderId} className="min-w-0 flex-1" onSelect={() => { setOpen(false); pick(f.id) }}>
                  {f.problem ? <CircleAlert className="text-destructive" /> : <Folder />}
                  <span className="min-w-0"><span className="block truncate">{f.name}</span>
                    <span className="block truncate text-small text-muted-foreground" title={f.path}>{f.path}</span></span>
                </CommandItem>
                <Button size="icon-xs" variant="ghost" aria-label={`Remove ${f.name}`} title="Remove from Remy"
                  disabled={offline || actions.pending(`remove:${f.id}`) || threads.some(t => t.folderId === f.id && isWorking(t))}
                  onClick={() => void actions.run(`remove:${f.id}`, { type: "removeFolder", folderId: f.id })}><X /></Button>
              </div>
            ))}
          </CommandList>
          {error && <p role="alert" className="px-2 py-1 text-small text-destructive">{error}</p>}
        </Command>
        <Button variant="ghost" className="m-1 justify-start px-2 font-normal" disabled={offline || actions.pending("choose")}
          onClick={() => { setOpen(false); choose() }}><FolderPlus /> Choose folder…</Button>
      </PopoverContent>
    </Popover>
  )
}

type Base = { name?: string; fromOrigin?: boolean }
function BranchPicker({ client, folder, base, setBase }: { client: CodeClient; folder: CodeFolder; base: Base; setBase: (base: Base) => void }) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState("")
  const offline = useOffline(client)
  const actions = useActions(client)
  const key = `branches:${folder.id}`
  const { project, branches } = folder
  useEffect(() => {
    if (!open || offline) return
    const timer = setTimeout(() => void actions.run(key, { type: "branches", folderId: folder.id, ...(query.trim() && { query: query.trim() }) }), query ? 200 : 0)
    return () => clearTimeout(timer)
  }, [actions, key, folder.id, open, offline, query])
  const here = project?.branch || folder.branch || (project?.head ? shortCommit(project.head) : "Current commit")
  const needle = query.trim().toLowerCase()
  const shown = branches?.filter(b => b.name.toLowerCase().includes(needle)) ?? []
  return (
    <Popover open={open} onOpenChange={next => { setOpen(next); setQuery("") }}>
      <PopoverTrigger asChild>
        <Button variant="ghost" aria-label={`Start from: ${base.name ?? here}`} title="Start from" className="max-w-52 px-2 text-small">
          <GitBranch /> <span className="truncate">{base.name ?? here}</span> <ChevronDown /></Button>
      </PopoverTrigger>
      <PopoverContent align="start" aria-label="Start from" className="w-80 gap-0 p-0">
        <Command shouldFilter={false} label="Branches">
          <CommandInput placeholder="Find a branch" value={query} onValueChange={setQuery} />
          <CommandList>
            {shown.map(b => (
              <CommandItem key={`${b.remote}:${b.name}`} value={`${b.remote}:${b.name}`} data-checked={base.name ? b.name === base.name : b.current}
                onSelect={() => { setOpen(false); setBase({ ...base, name: b.current ? undefined : b.name }) }}>
                <GitBranch /><span className="min-w-0 truncate" title={b.name}>{b.name}</span>
                <span className="shrink-0 text-small text-muted-foreground">{b.current ? "Current" : b.default ? "Default" : ""}</span>
              </CommandItem>
            ))}
          </CommandList>
          {!shown.length && !actions.error(key) && <p role="status" className="px-3 py-3 text-small text-muted-foreground">{!branches || actions.pending(key) ? "Loading…" : "No match"}</p>}
          {actions.error(key) && <p role="alert" className="px-3 py-2 text-small text-destructive">{actions.error(key)}</p>}
        </Command>
        {project?.remote && <label className="flex items-center gap-2 border-t px-3 py-2 text-small">
          <Checkbox checked={!!base.fromOrigin} onCheckedChange={on => setBase({ ...base, fromOrigin: on === true })} />
          Get the latest from {project.remote.host === "github.com" ? "GitHub" : project.remote.host} first</label>}
      </PopoverContent>
    </Popover>
  )
}

type Choice = { model?: string; effort?: string }
const CHOICES = "remy.code.choices"
function readChoices(): Record<string, Choice> {
  try { return JSON.parse(localStorage.getItem(CHOICES) ?? "{}") ?? {} } catch { return {} }
}
function rememberChoice(folderId: string, choice: Choice) {
  try { localStorage.setItem(CHOICES, JSON.stringify({ ...readChoices(), [folderId]: choice })) } catch { return }
}
/** What to use for a project: his last pick there while it still exists, otherwise the default. */
export function pickModel(models: CodeModel[], defaultModel: string | undefined, choice: Choice | undefined) {
  const model = models.find(m => m.id === choice?.model) ?? models.find(m => m.id === defaultModel) ?? models[0]
  if (!model) return
  const effort = choice?.effort && model.efforts.includes(choice.effort) ? choice.effort : model.defaultEffort
  return { model, effort }
}
const capital = (word: string) => word[0].toUpperCase() + word.slice(1)

function ModelPicker({ models, picked, change }: {
  models: CodeModel[]; picked: NonNullable<ReturnType<typeof pickModel>>; change: (choice: Choice) => void
}) {
  const { model, effort } = picked
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" aria-label={`Model: ${model.name}${effort ? `, ${effort}` : ""}`} className="max-w-60 px-2 text-small">
          <Sparkles /> <span className="truncate">{model.name}{effort && ` · ${capital(effort)}`}</span> <ChevronDown /></Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-56">
        <DropdownMenuLabel>Model</DropdownMenuLabel>
        <DropdownMenuRadioGroup value={model.id} onValueChange={id => change({ model: id, effort })}>
          {models.map(m => <DropdownMenuRadioItem key={m.id} value={m.id}>{m.name}</DropdownMenuRadioItem>)}
        </DropdownMenuRadioGroup>
        {!!model.efforts.length && <>
          <DropdownMenuSeparator />
          <DropdownMenuLabel>Effort</DropdownMenuLabel>
          <DropdownMenuRadioGroup value={effort} onValueChange={next => change({ model: model.id, effort: next })}>
            {model.efforts.map(e => <DropdownMenuRadioItem key={e} value={e}>{capital(e)}</DropdownMenuRadioItem>)}
          </DropdownMenuRadioGroup>
        </>}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/** Where a new task begins. Starting one never waits for another, in the same project or not. */
export function StartTask({ client, folderId, pick, started }: {
  client: CodeClient; folderId?: string; pick: (folderId: string) => void; started: (threadId: string) => void
}) {
  const folder = useFolder(client, folderId)
  const offline = useOffline(client)
  const codex = useCode(client, s => s.codex)
  const modes = useCode(client, s => s.modes)
  const models = useCode(client, s => s.models)
  const defaultModel = useCode(client, s => s.defaultModel)
  const actions = useActions(client)
  const [text, setText] = useDraft(client, "new")
  const [choices, setChoices] = useState(readChoices)
  const [options, setOptions] = useState<{ folderId?: string; base: Base; uncommitted: boolean; mode?: Permission }>({ base: {}, uncommitted: false })
  const [setup, setSetup] = useState(false)
  const place = useRef<string>(undefined)
  useLayoutEffect(() => { place.current = folderId; return () => { place.current = undefined } }, [folderId])
  if (options.folderId !== folderId) setOptions({ folderId, base: {}, uncommitted: false })
  const choose = useChooseFolder(client, pick)
  const picked = models && pickModel(models, defaultModel, folderId ? choices[folderId] : undefined)
  const mode = options.mode ?? folder?.mode ?? "ask"
  const dirty = folder?.project?.dirty
  const changed = dirty ? dirty.staged + dirty.unstaged + dirty.untracked : 0
  const usable = !!folder && !folder.problem
  const ready = usable && !offline && takesMessages(codex) && modes.includes(mode)
  const offered = folder?.setup && ((!folder.setup.install && folder.setup.suggestedInstall) || (!folder.setup.test && folder.setup.suggestedTest))

  const start = async () => {
    if (!ready || !folder) return
    const drafts = draftsFor(client)
    const taken = drafts.take("new")
    if (!taken) return
    const before = new Set(client.getSnapshot().threads.map(t => t.id))
    const { base, uncommitted } = options
    // While Codex starts there is no list of models yet, only what he picked here before.
    const chosen = models ? picked && { model: picked.model.id, effort: picked.effort } : choices[folder.id]
    const key = `start:${folder.id}:${taken}`
    actions.dismiss("start")
    const done = await actions.run(key, {
      type: "send", folderId: folder.id, text: taken, mode,
      ...(base.name && { base: base.name }), ...(base.fromOrigin && { startFromOrigin: true }), ...(uncommitted && { includeUncommitted: true }),
      ...(chosen?.model && { model: chosen.model }), ...(chosen?.effort && { effort: chosen.effort }),
    })
    if (!done) {
      actions.move(key, "start")
      return drafts.restore("new", taken)
    }
    drafts.sent("new", taken)
    const fresh = client.getSnapshot().threads.filter(t => !before.has(t.id) && t.folderId === folder.id && !t.parentId)
    const mine = fresh.length === 1 ? fresh[0] : fresh.find(t => t.steps[0]?.text === taken)
    // He may have moved on, picked another project, or begun writing the next one.
    if (place.current === folder.id && mine && !drafts.get("new")) started(mine.id)
  }
  const starts = actions.starts()
  const error = actions.error("start") ?? actions.error("choose")
  return (
    <>
      <div className="min-h-0 flex-1 overflow-y-auto px-1 pt-2">
        {folder?.problem && <FolderProblem client={client} folder={folder} choose={() => void choose()} opened={pick} />}
        {folder?.project?.warnings.map(({ reason, detail }) => <p key={reason} className="mb-2 text-small text-muted-foreground">{detail}</p>)}
        {usable && offered && <Button variant="outline" size="sm" onClick={() => setSetup(true)}>Set up install and tests</Button>}
      </div>
      <div className="code-controls">
        <Offline client={client} />
        {!!starts.length && <div role="status"><ul className="mb-2 max-h-24 overflow-y-auto" aria-label="Starting">
          {starts.map((words, i) => (
            <li key={i} className="flex gap-2 text-small">
              <span className="shrink-0 text-muted-foreground">{codex === "starting" ? "Waiting" : "Starting…"}</span>
              <span className="min-w-0 flex-1 truncate" title={words}>{words}</span>
            </li>
          ))}
        </ul></div>}
        {error && <p role="alert" className="mb-2 max-h-16 overflow-y-auto wrap-anywhere text-destructive">{error}</p>}
        <textarea aria-label="Task" className="code-input" rows={3} value={text} placeholder="What needs changing?" onChange={e => setText(e.target.value)}
          onKeyDown={e => {
            if (e.key !== "Enter" || e.shiftKey || e.nativeEvent.isComposing || e.keyCode === 229) return
            e.preventDefault()
            if (!e.repeat) void start()
          }} />
        {usable && changed > 0 && <label className="mb-1 flex items-center gap-2 px-1.5 text-small">
          <Checkbox checked={options.uncommitted} onCheckedChange={on => setOptions({ ...options, uncommitted: on === true })} />
          <span>Include uncommitted files <span className="text-muted-foreground">{[
            dirty!.staged && `${dirty!.staged} staged`, dirty!.unstaged && `${dirty!.unstaged} edited`, dirty!.untracked && `${dirty!.untracked} new`,
          ].filter(Boolean).join(" · ")}</span></span></label>}
        <div className="flex flex-wrap items-center gap-1">
          <ProjectPicker client={client} folderId={folderId} pick={pick} choose={() => void choose()} />
          {usable && <BranchPicker client={client} folder={folder} base={options.base} setBase={base => setOptions({ ...options, base })} />}
          {picked && <ModelPicker models={models} picked={picked} change={choice => {
            if (!folderId) return
            setChoices(all => ({ ...all, [folderId]: choice }))
            rememberChoice(folderId, choice)
          }} />}
          {usable && <Permissions folder={{ ...folder, mode }} modes={modes} disabled={offline} change={next => setOptions({ ...options, mode: next })} />}
          <EngineControl client={client} />
          <span className="ml-auto">{codex === "signedOut" ? <SignIn client={client} /> :
            <Button variant="primary" aria-label="Start" title="Start" size="icon-lg" className="rounded-full" disabled={!ready || !text.trim()} onClick={() => void start()}><ArrowUp /></Button>}</span>
        </div>
      </div>
      {folder && <ProjectSetup client={client} folderId={folder.id} open={setup} onOpenChange={setSetup} />}
    </>
  )
}

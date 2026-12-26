import { lazy, Suspense, useEffect, useLayoutEffect, useReducer, useRef, useState, useSyncExternalStore } from "react"
import { ArrowDown, ArrowLeft, ArrowUp, ChevronRight, FileDiff, Folder, FolderPlus, GitBranch, Paperclip, RefreshCw, ShieldQuestion, Square, SquarePen, SquareTerminal, Terminal, X } from "lucide-react"
import { onlyRead, type CodeClient, type CodeCommand, type CodeThread } from "@/bridge/code"
import { Button } from "@/components/ui/button"
import { Engine, Forget, Permissions, Projects, Status } from "./controls"
import { takesMessages } from "./parts"
import "./workspace.css"

const Changes = lazy(() => import("./changes"))
type Destination = { folderId?: string; threadId?: string; handoff?: number }
type Draft = { text: string; selection: string; attached: boolean }
const empty: Draft = { text: "", selection: "", attached: false }
const active = (t: CodeThread) => ["starting", "running", "waiting", "stopping"].includes(t.status)

function Transcript({ thread, onlyRead }: { thread?: CodeThread; onlyRead: boolean }) {
  const log = useRef<HTMLDivElement>(null)
  const following = useRef(true)
  const [below, setBelow] = useState(false)
  const latest = () => {
    const node = log.current!
    node.scrollTop = node.scrollHeight
    following.current = true
    setBelow(false)
  }
  useLayoutEffect(() => {
    if (!log.current?.clientHeight) return
    if (following.current) latest()
    else setBelow(true)
  }, [thread?.steps, onlyRead])
  return (
    <div className="relative min-h-0 flex-1">
      <div ref={log} role="log" aria-label="Transcript" tabIndex={0}
        onScroll={e => {
          const node = e.currentTarget
          following.current = node.scrollHeight - node.scrollTop - node.clientHeight < 24
          if (following.current) setBelow(false)
        }}
        className="h-full overflow-y-auto overscroll-contain px-1 pt-2 pb-4 outline-ring">
        {thread?.steps.map(({ kind, text }, i) => {
          if (kind === "tool") {
            const [title, ...output] = text.split("\n")
            const label = <><Terminal className="size-4 shrink-0" /><span className="min-w-0 wrap-anywhere">{title}</span></>
            return output.length ? (
              <details key={i} className="group my-2 text-small text-muted-foreground">
                <summary className="flex list-none items-center gap-2 py-1 font-mono">
                  {label}<ChevronRight className="size-4 shrink-0 group-open:rotate-90" />
                </summary>
                <pre className="mt-1 max-h-48 overflow-auto pl-6 wrap-anywhere whitespace-pre-wrap">{output.join("\n")}</pre>
              </details>
            ) : <p key={i} className="my-2 flex items-center gap-2 py-1 font-mono text-small text-muted-foreground">{label}</p>
          }
          if (kind === "notice") return <p key={i} className="my-3 text-small wrap-anywhere whitespace-pre-wrap text-muted-foreground">{text}</p>
          return (
            <div key={i} className="mb-5">
              <h3 className="mb-1 text-small font-semibold text-muted-foreground">{kind === "user" ? "You" : "Codex"}</h3>
              <p className="text-[14px] leading-[21px] wrap-anywhere whitespace-pre-wrap">{text}</p>
            </div>
          )
        })}
        {onlyRead && <p className="my-3 text-small text-muted-foreground">Codex could only read this project, so it changed no files. Code can’t make changes yet.</p>}
        {thread?.error && <p role="alert" className="wrap-anywhere text-destructive">{thread.error}</p>}
      </div>
      {below && <Button variant="pill" className="absolute right-2 bottom-1" onClick={latest}><ArrowDown /> Latest</Button>}
    </div>
  )
}

const lines = new WeakMap<CodeClient, Promise<void>>()
/** Sends once Codex has started: until then the Mac takes no message. Those that waited go one after another, as each changes what the next is checked against. */
function sendInTurn(client: CodeClient, command: CodeCommand) {
  if (client.getSnapshot().codex !== "starting") return client.send(command)
  const before = lines.get(client)
  const mine = (async () => {
    await before
    while (client.getSnapshot().codex === "starting")
      await new Promise<void>(done => { const stop = client.subscribe(() => { stop(); done() }) })
    if (client.getSnapshot().codex === "signedOut") throw new Error("Connect ChatGPT first.")
    await client.send(command)
  })()
  lines.set(client, mine.catch(() => {}))
  return mine
}

function useWorkspaceSession(client: CodeClient) {
  const state = useSyncExternalStore(client.subscribe, client.getSnapshot)
  const [target, setTarget] = useState<Destination>(() => {
    if (client.handoff) return { folderId: client.handoff.folderId, handoff: client.handoff.nonce }
    const kept = client.kept?.target
    if (kept && (!kept.threadId || state.threads.some(t => t.id === kept.threadId))) return kept
    const last = state.threads.at(-1)
    return { threadId: last?.id, folderId: last?.folderId ?? state.folders.at(-1)?.id }
  })
  useEffect(() => {
    void client.wake?.()
    return () => client.sleep?.()
  }, [client])
  const [panel, setPanel] = useState<"Changes" | "Context">()
  const [signingIn, setSigningIn] = useState(() => client.kept?.signingIn === true)
  if (signingIn && state.codex !== "signedOut") setSigningIn(false)
  const panelTrigger = useRef<HTMLButtonElement | null>(null)
  const back = useRef<HTMLButtonElement>(null)
  const [drafts, setDrafts] = useState<Record<string, Draft>>(() => ({
    ...Object.fromEntries(Object.entries(client.kept?.drafts ?? {}).map(([key, text]) => [key, { ...empty, text }])),
    ...client.handoff && { [`chat:${client.handoff.nonce}`]: { ...empty, text: client.handoff.text } },
  }))
  const [kept] = useState(() => client.kept)
  const inFlight = useRef(new Set<string>())
  useLayoutEffect(() => {
    if (!kept || client.kept !== kept) return
    kept.drafts = Object.fromEntries(Object.entries(drafts)
      .filter(([key, d]) => d.text && !key.startsWith("chat:") && !inFlight.current.has(key)).map(([key, d]) => [key, d.text]))
    // One still waiting for Codex from before Code was opened again hasn't gone either.
    const going = Object.entries(kept.unsent ?? {}).filter(([key, one]) => one.why === undefined && !key.startsWith("chat:")).map(([key, one]) => [key, one.text])
    kept.save?.({ ...Object.fromEntries(going), ...Object.fromEntries(Object.entries(drafts).filter(([key, d]) => d.text && !key.startsWith("chat:")).map(([key, d]) => [key, d.text])) })
    kept.target = target.handoff == null ? { folderId: target.folderId, threadId: target.threadId } : undefined
    kept.signingIn = signingIn || undefined
  }, [client, kept, drafts, target, signingIn])
  const [, redraw] = useReducer((n: number) => n + 1, 0)
  const alive = useRef(true)
  useLayoutEffect(() => {
    alive.current = true
    if (!kept || client.kept !== kept) return () => { alive.current = false }
    const view = {
      restore: (key: string, text: string) => setDrafts(all => all[key]?.text ? all : { ...all, [key]: { ...empty, text } }),
      signingIn: () => setSigningIn(true),
      unsent: redraw,
      sent: (key: string, text: string) => setDrafts(all => {
        const { [key]: draft, ...others } = all
        return draft?.text === text ? others : all
      }),
    }
    kept.view = view
    return () => {
      alive.current = false
      if (kept.view === view) kept.view = undefined
    }
  }, [client, kept])
  const [error, setError] = useState<string>()
  const navigation = useRef(0)
  const opened = useRef<number | undefined>(undefined)
  const thread = state.threads.find(t => t.id === target.threadId)
  const folder = state.folders.find(f => f.id === (thread?.folderId ?? target.folderId))
  const key = target.handoff != null ? `chat:${target.handoff}` : thread ? `thread:${thread.id}` : `new:${folder?.id ?? ""}`
  const draft = drafts[key] ?? empty
  useLayoutEffect(() => {
    if (target.handoff != null && drafts[key]) {
      client.handoff = { nonce: target.handoff, folderId: target.folderId, text: drafts[key].text }
    }
  }, [client, target, drafts, key])
  const edit = (patch: Partial<Draft>) => setDrafts(all => ({ ...all, [key]: { ...draft, ...patch } }))
  const navigate = (next: Destination) => {
    navigation.current++
    panelTrigger.current = null
    setTarget(next)
    setError(undefined)
    setPanel(undefined)
  }
  useLayoutEffect(() => {
    if (panel) back.current?.focus({ preventScroll: true })
    else {
      panelTrigger.current?.focus({ preventScroll: true })
      panelTrigger.current = null
    }
  }, [panel])
  useLayoutEffect(() => {
    const open = state.open
    if (!open && !target.folderId && !target.threadId && state.folders.length) {
      const last = target.handoff == null && opened.current == null ? state.threads.at(-1) : undefined
      setTarget({ ...target, folderId: last?.folderId ?? state.folders.at(-1)!.id, threadId: last?.id })
      return
    }
    if (!open || opened.current === open.nonce) return
    opened.current = open.nonce
    if (open.draft !== undefined) {
      navigate({ folderId: state.folders.at(-1)?.id, handoff: open.nonce })
      setDrafts(all => ({ ...all, [`chat:${open.nonce}`]: { ...empty, text: open.draft! } }))
    } else navigate({ threadId: open.threadId, folderId: open.threadId ? undefined : state.folders.at(-1)?.id })
    client.consumeOpen()
  }, [client, state.open, state.folders, state.threads, target])

  const select = (folderId: string, threadId?: string) => {
    if (!threadId && client.handoff && (target.handoff != null || folderId === client.handoff.folderId)) {
      if (target.folderId !== folderId) edit({ selection: "", attached: false })
      navigate({ folderId, handoff: client.handoff.nonce })
    } else navigate({ folderId, threadId })
  }
  return {
    client, state, target, navigate, select, navigation, thread, folder, key, draft, edit,
    panel, setPanel, back, panelTrigger, signingIn, setSigningIn, kept, setDrafts, alive, inFlight, error, setError,
  }
}

type Session = ReturnType<typeof useWorkspaceSession>

function useWorkspaceCommands(session: Session) {
  const {
    client, state, target, navigate, navigation, thread, folder, key, draft, edit,
    setSigningIn, kept, setDrafts, alive, inFlight, error, setError,
  } = session
  const [pending, setPending] = useState<string[]>([])
  const locks = useRef(new Set<string>())
  const unsent = (client.kept === kept && kept?.unsent) || {}
  const waiting = unsent[key]?.why === undefined ? unsent[key] : undefined
  const sending = pending.includes(key) || waiting !== undefined
  const changing = pending.includes(`mode:${folder?.id}`)
  const stopping = pending.includes(`stop:${thread?.id}`)
  const busy = pending.includes(`send:${folder?.id}`) || Object.values(unsent).some(one => one.why === undefined && one.folderId === folder?.id) || state.threads.some(t => t.folderId === folder?.id && active(t))
  const running = thread && active(thread)
  const why = error ?? unsent[key]?.why
  const approval = thread?.status === "waiting" ? thread.approval : undefined
  const unavailable = (target.threadId && !thread) || !folder
  const supported = folder && folder.mode !== "auto" && state.modes.includes(folder.mode)
  const canSend = supported && !unavailable && !busy && !changing && !sending && !pending.includes("disconnect") &&
    !state.offline && takesMessages(state.codex) && !!draft.text.trim()

  const run = async (command: CodeCommand, lock = key) => {
    const keys = command.type === "send" ? [lock, `send:${command.folderId}`] : [lock]
    if (keys.some(id => locks.current.has(id)) || client.getSnapshot() !== state) return
    keys.forEach(id => locks.current.add(id))
    setPending([...locks.current])
    setError(undefined)
    const position = navigation.current
    const keeps = kept && client.kept === kept
    if (command.type === "send") {
      inFlight.current.add(key)
      if (keeps) {
        delete kept.drafts[key]
        const { [key]: _, ...others } = kept.unsent ?? {}
        kept.unsent = state.codex === "starting" ? { ...others, [key]: { folderId: command.folderId, text: draft.text } } : others
      }
    }
    const settle = (why?: string) => {
      if (command.type !== "send" || !keeps || client.kept !== kept) return
      const { [key]: _, ...others } = kept.unsent ?? {}
      kept.unsent = why === undefined ? others : { ...others, [key]: { folderId: command.folderId, text: draft.text, why } }
      kept.view?.unsent()
    }
    try {
      await (command.type === "send" ? sendInTurn(client, command) : client.send(command))
      settle()
      if (command.type === "connect") {
        setSigningIn(true)
        if (keeps && client.kept === kept) {
          kept.signingIn = true
          if (!alive.current) kept.view?.signingIn()
        }
      }
      const next = client.getSnapshot()
      if (command.type === "send" || command.type === "forget") {
        if (command.type === "send" && target.handoff != null && client.handoff?.nonce === target.handoff) {
          client.handoff = undefined
        }
        if (command.type === "send" && keeps && client.kept === kept && !alive.current) {
          kept.view?.sent(key, draft.text)
          kept.sent?.(key, draft.text)
        }
        setDrafts(all => {
          if (command.type === "send" && command.threadId && draft.selection && !draft.attached)
            return { ...all, [key]: { ...draft, text: "" } }
          const updated = { ...all }
          delete updated[key]
          return updated
        })
      }
      if (position !== navigation.current) return
      if (command.type === "chooseFolder" && next.folders.length) {
        if (target.handoff != null) edit({ selection: "", attached: false })
        navigate({ folderId: next.folders.at(-1)!.id, handoff: target.handoff })
      }
      if (command.type === "forget") navigate({ folderId: folder?.id })
      if (command.type === "send" && !command.threadId) {
        const created = next.threads.at(-1)
        if (created?.folderId === command.folderId && !state.threads.some(t => t.id === created.id))
          navigate({ folderId: created.folderId, threadId: created.id })
      }
    } catch (cause) {
      if (command.type === "send" && keeps && client.kept === kept && draft.text) {
        kept.drafts[key] ??= draft.text
        if (!alive.current) kept.view?.restore(key, draft.text)
      }
      if (command.type === "send") edit({ attached: false })
      const why = cause instanceof Error ? cause.message : "No reply"
      const seen = alive.current && position === navigation.current
      settle(seen ? undefined : why)
      if (seen) setError(why)
    } finally {
      if (command.type === "send") inFlight.current.delete(key)
      keys.forEach(id => locks.current.delete(id))
      setPending([...locks.current])
    }
  }
  const send = () => {
    if (!canSend || !folder) return
    void run({ type: "send", folderId: folder.id, ...(thread && { threadId: thread.id }),
      text: draft.text.trim(), ...(draft.attached && { context: draft.selection }) })
  }
  const choose = () => void run({ type: "chooseFolder" }, "choose")
  const refresh = () => {
    setSigningIn(false)
    void client.wake?.()
    void run({ type: "refresh" }, "refresh")
  }
  return {
    pending, waiting, sending, changing, stopping, busy, running, why, approval, unavailable, supported,
    canSend, run, send, choose, refresh,
  }
}

type Commands = ReturnType<typeof useWorkspaceCommands>

function TaskControls({ session, commands }: { session: Session; commands: Commands }) {
  const { state, thread, folder, key, target, panelTrigger, setPanel, draft, edit, kept, signingIn } = session
  const {
    pending, waiting, sending, changing, stopping, busy, running, approval, unavailable, supported,
    canSend, run, send, choose, refresh,
  } = commands
  return (
    <div className="code-controls">
      {busy && !running && <p role="status" className="mb-1 text-small">{sending ? state.codex === "starting" ? "Waiting for Codex" : "Sending…" : "Another task is active in this folder"}</p>}
      {folder && !supported && <p role="status" className="mb-1 text-small">Permission unavailable</p>}
      {thread && approval && <div key={JSON.stringify([thread.id, thread.turnId, approval.id, approval.kind, approval.detail])}
        data-clear className="mb-2" role="group" aria-label="Permission request">
        <h3 className="flex items-center gap-2 font-semibold"><ShieldQuestion className="size-5 text-event-yellow" />
          {approval.kind === "question" ? "Codex asked a question" : approval.kind === "file" ? "Allow file change?" : "Allow command?"}
        </h3>
        <pre tabIndex={0} className="my-2 max-h-[15vh] overflow-auto font-mono text-small wrap-anywhere whitespace-pre-wrap">{approval.detail}</pre>
        {approval.kind === "question" && <p className="mb-2 text-small text-muted-foreground">Remy can only decline questions for now.</p>}
        <div className="flex gap-2">
          {(approval.kind === "question" ? [false] : [false, true]).map(allow => (
            <Button key={String(allow)} variant={allow ? "default" : "outline"}
              disabled={sending || stopping || state.offline || !folder || (allow && (!supported || state.codex !== "ready"))}
              onKeyDown={e => { if (e.repeat) e.preventDefault() }}
              onClick={e => {
                if (e.detail < 2) void run({ type: "answer", threadId: thread.id, approvalId: approval.id, allow })
              }}>
              {allow ? "Allow once" : approval.kind === "question" ? "Decline" : "Deny"}
            </Button>
          ))}
        </div>
      </div>}
      {unavailable && !state.folders.length && <Button className="mb-3" disabled={state.offline || pending.includes("choose")}
        onClick={choose}><FolderPlus /> Choose folder</Button>}
      {draft.attached && <div className="flex items-center gap-1">
        <Button variant="ghost" className="text-small" onClick={e => { panelTrigger.current = e.currentTarget; setPanel("Context") }}><Paperclip /> Attached once</Button>
        <Button variant="ghost" size="icon" aria-label="Remove attachment" onClick={() => edit({ attached: false })}><X /></Button>
      </div>}
      {!running && (!unavailable || target.handoff != null) &&
        <textarea aria-label="Task" className="code-input" rows={2} value={waiting?.text ?? draft.text} readOnly={sending}
          placeholder={thread ? "Follow up…" : "What needs changing?"} onChange={e => {
            if (kept?.unsent) delete kept.unsent[key]
            edit({ text: e.target.value })
          }}
          onKeyDown={e => {
            if (e.key !== "Enter" || e.shiftKey || e.nativeEvent.isComposing || e.keyCode === 229) return
            e.preventDefault()
            if (!e.repeat) send()
          }} />}
      <div className="flex flex-wrap items-center gap-1">
        <Engine state={state} refresh={refresh} busy={pending.includes("refresh") || pending.includes("connect") || pending.includes("disconnect")}
          connect={() => void run({ type: "connect" }, "connect")}
          disconnect={() => void run({ type: "disconnect" }, "disconnect")}
          signingIn={signingIn && state.codex === "signedOut"} working={state.threads.some(active)} />
        {folder && <Permissions folder={folder} modes={state.modes} disabled={busy || sending || changing || !!state.offline}
          change={mode => void run({ type: "mode", mode, folderId: folder.id }, `mode:${folder.id}`)} />}
        {running && thread ?
          <Button variant="destructive" className="ml-auto" disabled={stopping || thread.status === "stopping"}
            onClick={e => { if (e.detail < 2) void run({ type: "stop", threadId: thread.id }, `stop:${thread.id}`) }}><Square /> Stop</Button> :
          <Button variant="primary" aria-label="Send" title="Send" size="icon-lg" className="ml-auto rounded-full" disabled={!canSend}
            onClick={e => { if (e.detail < 2) send() }}><ArrowUp /></Button>}
      </div>
    </div>
  )
}

export function CodeWorkspace({ client }: { client: CodeClient }) {
  const session = useWorkspaceSession(client)
  const commands = useWorkspaceCommands(session)
  const { state, panel, setPanel, folder, thread, select, target, panelTrigger, key, back, error, draft, edit } = session
  const { choose, pending, unavailable, running, sending, run, refresh, why } = commands
  return (
    <div className="code-view h-full text-body" onKeyDown={e => {
      if (e.key === "Escape" && !e.defaultPrevented && !e.nativeEvent.isComposing && e.currentTarget.contains(e.target as Node)) setPanel(undefined)
    }}>
      <div className="code-layout" data-review={panel} data-empty={!state.folders.length || undefined}>
        {!!state.folders.length && <Projects state={state} folder={folder} thread={thread} select={select}
          choose={choose} choosing={pending.includes("choose")} />}
        <section className="code-task" aria-label="Coding task">
          <div className="code-heading">
            <h2 className="min-w-0 flex-1 truncate text-display font-semibold" title={thread?.title}>
              {unavailable && target.threadId ? "Thread unavailable" : thread?.title ?? "New task"}
            </h2>
            {folder && <Button variant="ghost" size="icon-lg" aria-label="New task" title="New task"
              onClick={() => select(folder.id)}><SquarePen /></Button>}
            {(["Changes", "Context"] as const).map(name => (
              <Button key={name} variant="ghost" aria-label={name} title={name}
                className="code-tab text-small aria-pressed:bg-accent" aria-pressed={panel === name}
                onClick={e => { panelTrigger.current = e.currentTarget; setPanel(panel === name ? undefined : name) }}>
                {name === "Changes" ? <FileDiff /> : <Paperclip />} <span>{name}</span>
              </Button>
            ))}
          </div>
          {folder && (
            <div className="mb-5 flex flex-wrap items-center gap-x-3 gap-y-1 px-1 text-small text-muted-foreground">
              <span className="flex min-w-0 max-w-full items-center gap-1.5" title={folder.path}><Folder className="size-4 shrink-0" />
                <span className="truncate">{folder.path}</span></span>
              <span className="flex min-w-0 max-w-full items-center gap-1.5" title={thread?.branch || folder.branch}>
                <GitBranch className="size-4 shrink-0" /><span className="truncate">{thread?.branch || folder.branch || "No branch"}</span>
              </span>
              {thread && <span role="status"><Status status={thread.status} onlyRead={onlyRead(thread, state)} /></span>}
              {thread && !running && <Forget key={thread.id} title={thread.title} disabled={sending || state.offline === true}
                forget={() => void run({ type: "forget", threadId: thread.id })} />}
              {client.openInClaude && thread && !running &&
                <span title={state.claude === "ready" ? "Open this working copy in Claude Code" : "Claude Code isn’t connected on this Mac"}>
                  <Button variant="ghost" className="px-2 text-small font-normal"
                    disabled={sending || state.offline === true || state.claude !== "ready" || pending.includes(key)}
                    onClick={() => void run({ type: "openTerminal", threadId: thread.id })}>
                    <SquareTerminal /> Open in Claude
                  </Button>
                </span>}
            </div>
          )}
          <Transcript key={key} thread={thread} onlyRead={!!thread && onlyRead(thread, state)} />
          {state.offline && (state.revision < 0 && client.connected?.() === false
            ? <p role="status">Code isn’t connected on this Mac.</p>
            : <div className="flex items-center gap-2" role="status">Offline
              <Button variant="ghost" disabled={pending.includes("refresh")} onClick={refresh}><RefreshCw /> Refresh</Button>
            </div>)}
          {why && <p role="alert" className="mb-2 max-h-16 overflow-y-auto wrap-anywhere text-destructive">{why}</p>}
          <TaskControls session={session} commands={commands} />
        </section>
        {panel && <aside className="code-review" aria-label={panel}>
          <header className="mb-4 flex items-center justify-between">
            <h2 className="text-lead font-semibold">{panel}</h2>
            <Button ref={back} aria-label="Back to task" variant="ghost" onClick={() => setPanel(undefined)}>
              <X className="code-close" /><span className="code-back"><ArrowLeft /> Back to task</span>
            </Button>
          </header>
          <div className="min-h-0 overflow-y-auto p-1">
            {panel === "Changes" && thread && (
              <div className="mb-3 flex flex-wrap items-center gap-2 text-small text-muted-foreground">
                {thread.baseline ? <span>Against {thread.baseline}</span> : thread.diff && <span>Codex · This turn</span>}
                {!running && <Button size="xs" variant="outline" disabled={sending || state.offline}
                  onClick={() => void run({ type: "review", threadId: thread.id })}>Compare working copy</Button>}
                {error && <p role="alert" className="w-full text-destructive">{error}</p>}
              </div>
            )}
            {panel === "Changes" ? (thread?.diff ?
              <Suspense fallback={<pre className="wrap-anywhere whitespace-pre-wrap">{thread.diff}</pre>}><Changes patch={thread.diff} /></Suspense> :
              <p className="text-muted-foreground">{thread?.baseline ? "No changes" : "No diff available"}</p>) :
              <div className="space-y-3">
                <label className="block font-medium">Selection for Codex
                  <textarea className="code-input mt-2 font-normal" aria-label="Selection" rows={6}
                    value={draft.selection} readOnly={sending}
                    onChange={e => edit({ selection: e.target.value, attached: false })} />
                </label>
                <p className="text-small text-muted-foreground">Next message only. Codex may keep this text in the thread.</p>
                <Button disabled={!folder || !draft.selection.trim() || sending || draft.attached}
                  onClick={() => { edit({ attached: true }); setPanel(undefined) }}>
                  {draft.attached ? "Attached" : "Attach once"}
                </Button>
                {thread?.context && <div><h3 className="mb-1 font-semibold">Shared with Codex</h3>
                  <p className="wrap-anywhere whitespace-pre-wrap">{thread.context}</p></div>}
              </div>}
          </div>
        </aside>}
      </div>
    </div>
  )
}

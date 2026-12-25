import { useEffect, useRef, useState, type ReactNode } from "react"
import { Plus, X } from "lucide-react"
import type { CodeClient, CodeTerminalEvent } from "@/bridge/code"
import { Button } from "@/components/ui/button"
import { actionsFor, useActions, useOffline, useThread } from "./parts"
import "./harness.css"

const loadTerminal = () => Promise.all([import("@xterm/xterm"), import("@xterm/addon-fit"), import("@xterm/xterm/css/xterm.css")])

function colours() {
  const style = getComputedStyle(document.documentElement)
  const read = (name: string) => style.getPropertyValue(name).trim() || undefined
  return { background: "#00000000", foreground: read("--foreground"), cursor: read("--foreground"), selectionBackground: read("--event-blue-bg"), selectionForeground: read("--foreground") }
}

function Screen({ client, threadId, terminalId, opened }: {
  client: CodeClient; threadId: string; terminalId?: string; opened: (terminalId: string) => void
}) {
  const box = useRef<HTMLDivElement>(null)
  const [state, setState] = useState<"starting" | "open" | "failed">("starting")
  const [ended, setEnded] = useState<{ code?: number | null }>()
  const start = useRef({ terminalId, opened })
  useEffect(() => {
    let gone = false
    const stops: (() => void)[] = []
    const key = `${threadId}:terminal`
    void (async () => {
      const [{ Terminal }, { FitAddon }] = await loadTerminal()
      if (gone || !box.current) return
      const node = box.current
      const term = new Terminal({
        allowTransparency: true, cursorBlink: false, fontSize: 12, scrollback: 5_000, theme: colours(),
        fontFamily: getComputedStyle(document.documentElement).getPropertyValue("--font-mono").trim() || "Menlo, monospace",
      })
      const fit = new FitAddon()
      term.loadAddon(fit)
      term.open(node)
      fit.fit()
      stops.push(() => term.dispose())
      // Tab belongs to the shell, so Control-Tab is the way out. Command shortcuts stay the app's.
      term.attachCustomKeyEventHandler(event => {
        if (event.key === "Tab" && event.ctrlKey) {
          if (event.type === "keydown") node.closest("[data-terminal]")?.querySelector<HTMLElement>("button")?.focus()
          return false
        }
        return !event.metaKey
      })

      // Another shell may still be opening: this one waits its turn, so each finds its own.
      await actionsFor(client).settled(key)
      if (gone) return
      let id = start.current.terminalId
      const early: CodeTerminalEvent[] = []
      const show = ({ data, exitCode }: CodeTerminalEvent) => {
        if (data) term.write(data)
        if (exitCode !== undefined) setEnded({ code: exitCode })
      }
      const receive = (event: Event) => {
        const detail = (event as CustomEvent<CodeTerminalEvent>).detail
        if (!id) early.push(detail)
        else if (detail.terminalId === id) show(detail)
      }
      window.addEventListener("remy:code-terminal", receive)
      stops.push(() => window.removeEventListener("remy:code-terminal", receive))

      const known = () => client.getSnapshot().threads.find(t => t.id === threadId)?.terminals ?? []
      const before = new Set(known().map(t => t.id))
      const sent = { cols: term.cols, rows: term.rows }
      const done = await actionsFor(client).run(key, { type: "terminalOpen", threadId, ...sent, ...(id && { terminalId: id }) })
      if (gone) return
      id ??= known().filter(t => !before.has(t.id)).at(-1)?.id
      if (!done || !id) return setState("failed")
      early.filter(event => event.terminalId === id).forEach(show)
      setState("open")
      start.current.opened(id)
      term.focus()

      // Typed characters go one batch at a time, so they arrive in the order they were typed.
      let typed = "", writing = false
      const flush = async () => {
        if (writing) return
        writing = true
        while (typed && !gone) {
          // A long paste goes in parts the Mac accepts, never cutting a character in two.
          const data = /^[\s\S]{0,16000}(?![\uDC00-\uDFFF])/.exec(typed)![0]
          typed = typed.slice(data.length)
          try { await client.send({ type: "terminalWrite", terminalId: id!, data }) } catch { setState("failed"); break }
        }
        writing = false
      }
      const input = term.onData(data => { typed += data; void flush() })
      stops.push(() => input.dispose())

      let timer: ReturnType<typeof setTimeout> | undefined
      const observer = new ResizeObserver(() => {
        clearTimeout(timer)
        timer = setTimeout(() => {
          if (!node.clientWidth) return
          fit.fit()
          if (term.cols === sent.cols && term.rows === sent.rows) return
          Object.assign(sent, { cols: term.cols, rows: term.rows })
          void client.send({ type: "terminalResize", terminalId: id!, ...sent }).catch(() => {})
        }, 100)
      })
      observer.observe(node)
      const theme = new MutationObserver(() => { term.options.theme = colours() })
      theme.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] })
      stops.push(() => { clearTimeout(timer); observer.disconnect(); theme.disconnect() })
    })().catch(() => { if (!gone) setState("failed") })
    return () => { gone = true; stops.reverse().forEach(stop => stop()) }
  }, [client, threadId])
  const error = useActions(client).error(`${threadId}:terminal`)
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {state === "starting" && <p role="status" className="text-small text-muted-foreground">Opening…</p>}
      {state === "failed" && <p role="alert" className="text-small text-destructive">{error ?? "The terminal lost its connection."}</p>}
      {ended && <p role="status" className="text-small text-muted-foreground">Ended{ended.code ? ` · code ${ended.code}` : ""}</p>}
      <div ref={box} className="min-h-0 flex-1" role="group" aria-label="Terminal. Press Control Tab to leave." />
    </div>
  )
}

/** What the agent ran, if `commands` shows that, and his own shells in the task's folder. The agent can't read those or type into them. */
export function TaskTerminal({ client, threadId, commands }: { client: CodeClient; threadId: string; commands?: ReactNode }) {
  const thread = useThread(client, threadId)
  const offline = useOffline(client)
  const actions = useActions(client)
  const terminals = thread?.terminals ?? []
  const [view, setView] = useState<{ n: number; id?: string; none?: boolean }>(() => ({ n: 0, id: terminals.filter(t => t.running).at(-1)?.id, none: !!commands }))
  if (!thread) return null
  if (commands && (thread.workspaceMissing || thread.readOnly || (!thread.path && thread.status === "starting"))) return commands
  if (thread.workspaceMissing) return <p className="text-muted-foreground">This task’s folder is gone</p>
  if (thread.readOnly || (!thread.path && thread.status === "starting")) return <p className="text-muted-foreground">{thread.readOnly ? "Not available for this task" : "Opens once the task has its folder"}</p>
  const show = (id?: string) => setView(({ n }) => ({ n: n + 1, id }))
  const close = async (id: string) => {
    if (!await actions.run(`${threadId}:terminal:${id}`, { type: "terminalClose", terminalId: id })) return
    const left = terminals.filter(t => t.id !== id).at(-1)?.id
    if (!view.none && id === view.id) setView(({ n }) => ({ n: n + 1, id: left, none: !left }))
  }
  return (
    <div className="flex h-full min-h-64 flex-col" data-terminal>
      <div className="mb-2 flex flex-wrap items-center gap-1">
        {commands && <Button size="sm" variant="ghost" aria-pressed={!!view.none} className="aria-pressed:bg-foreground/10" onClick={() => setView(({ n }) => ({ n: n + 1, none: true }))}>Commands</Button>}
        {terminals.map((terminal, i) => (
          <span key={terminal.id} className="inline-flex items-center">
            <Button size="sm" variant="ghost" aria-pressed={!view.none && terminal.id === view.id} className="aria-pressed:bg-foreground/10"
              onClick={() => { if (view.none || terminal.id !== view.id) show(terminal.id) }}>Shell {i + 1}{!terminal.running && " · Ended"}</Button>
            <Button size="icon-xs" variant="ghost" aria-label={`Close shell ${i + 1}`} title="Close" disabled={offline} onClick={() => void close(terminal.id)}><X /></Button>
          </span>
        ))}
        <Button size="icon-sm" variant="ghost" aria-label="New shell" title="New shell" disabled={offline} onClick={() => show()}><Plus /></Button>
      </div>
      {view.none ? commands ? <div className="min-h-0 flex-1">{commands}</div> : <p className="text-muted-foreground">No shell open</p> : <Screen key={view.n} client={client} threadId={threadId} terminalId={view.id} opened={id => setView(now => ({ ...now, id }))} />}
    </div>
  )
}

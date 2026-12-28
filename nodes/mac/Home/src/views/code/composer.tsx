import { useId, useLayoutEffect, useMemo, useRef, useState } from "react"
import { ArrowUp, ShieldQuestion, Square, X } from "lucide-react"
import type { CodeClient, CodeCommand, CodeQuestion, CodeThread } from "@/bridge/code"
import { Button } from "@/components/ui/button"
import { EngineControl, Offline, SignIn } from "./engine-control"
import { draftsFor, isActive, isHeld, takesMessages, useActions, useCode, useDraft, useKeepFocus, useOffline, useThread } from "./parts"
import "./harness.css"

type Approval = NonNullable<CodeThread["approval"]>
const titles = { command: "Allow command?", file: "Allow file change?", question: "Codex asked a question" }

/** Whether what he is answering is still what is being asked: it may have changed since this was drawn. */
function stillAsked(client: CodeClient, thread: CodeThread, approval: Approval) {
  const now = client.getSnapshot().threads.find(t => t.id === thread.id)
  return now?.status === "waiting" && now.turnId === thread.turnId && now.approval?.id === approval.id &&
    now.approval.kind === approval.kind && now.approval.detail === approval.detail
}

function Question({ question, value, change }: { question: CodeQuestion; value: string[]; change: (value: string[]) => void }) {
  const name = useId()
  const picked = value.filter(answer => question.options.some(o => o.label === answer))
  const typed = value.find(answer => !question.options.some(o => o.label === answer)) ?? ""
  return (
    <fieldset className="mb-3">
      <legend className="mb-1 font-medium wrap-anywhere">{question.question}</legend>
      {question.options.map(option => (
        <label key={option.label} className="flex items-start gap-2 rounded-lg px-2 py-1.5 hover:bg-muted has-checked:bg-muted has-focus-visible:ring-2 has-focus-visible:ring-ring/50">
          <input type={question.multiple ? "checkbox" : "radio"} name={name} className="mt-0.5 accent-primary" checked={picked.includes(option.label)}
            onChange={e => change(!question.multiple ? [option.label]
              : [...(e.target.checked ? [...picked, option.label] : picked.filter(p => p !== option.label)), ...(typed ? [typed] : [])])} />
          <span className="min-w-0 wrap-anywhere">{option.label}
            {option.description && <span className="block text-small text-muted-foreground">{option.description}</span>}</span>
        </label>
      ))}
      {(question.freeText || !question.options.length) &&
        <input type="text" className="code-field mt-1" aria-label={question.options.length ? "Another answer" : "Answer"}
          placeholder={question.options.length ? "Something else" : "Answer"} value={typed}
          onChange={e => change([...(question.multiple ? picked : []), ...(e.target.value ? [e.target.value] : [])])} />}
    </fieldset>
  )
}

/** What the agent needs from him, answered once and here. */
export function NeedsYou({ client, threadId }: { client: CodeClient; threadId: string }) {
  const thread = useThread(client, threadId)
  if (thread?.status !== "waiting" || !thread.approval) return null
  return <Request key={JSON.stringify([thread.turnId, thread.approval])} client={client} thread={thread} approval={thread.approval} />
}

function Request({ client, thread, approval }: { client: CodeClient; thread: CodeThread; approval: Approval }) {
  const offline = useOffline(client)
  const codex = useCode(client, s => s.codex)
  const actions = useActions(client)
  const [typed, setTyped] = useDraft(client, `answer:${thread.id}:${approval.id}`, "{}")
  const answers = useMemo<Record<string, string[]>>(() => JSON.parse(typed), [typed])
  const key = `${thread.id}:answer`
  const pending = actions.pending(key) || actions.pending(`${thread.id}:stop`)
  const questions = approval.kind === "question" ? thread.questions ?? [] : []
  const answered = questions.filter(q => answers[q.id]?.some(answer => answer.trim())).length
  const complete = questions.length > 0 && answered === questions.length
  const reply = (command: CodeCommand) => {
    if (!stillAsked(client, thread, approval)) return
    void actions.run(key, command).then(done => { if (done) setTyped("{}") })
  }
  const decide = (allow: boolean) => reply({ type: "answer", threadId: thread.id, approvalId: approval.id, allow })
  const error = actions.error(key)
  return (
    <form data-clear className="mb-3" role="group" aria-label={approval.kind === "question" ? "Question" : "Permission request"} onSubmit={e => {
      e.preventDefault()
      if (complete && !pending && !offline) reply({ type: "answerQuestion", threadId: thread.id, approvalId: approval.id, answers })
    }}>
      <h3 className="flex items-center gap-2 font-semibold"><ShieldQuestion className="size-5 text-event-yellow" />{titles[approval.kind]}</h3>
      <div className="my-2 max-h-[clamp(96px,100vh_-_430px,38vh)] overflow-y-auto">
        {questions.length ? questions.map(question =>
          <Question key={question.id} question={question} value={answers[question.id] ?? []}
            change={value => setTyped(JSON.stringify({ ...answers, [question.id]: value }))} />) :
          <pre tabIndex={0} className="font-mono text-small wrap-anywhere whitespace-pre-wrap outline-ring">{approval.detail}</pre>}
      </div>
      {error && <p role="alert" className="mb-2 wrap-anywhere text-destructive">{error}</p>}
      <div className="flex items-center gap-2" onKeyDown={e => { if (e.repeat) e.preventDefault() }}>
        <Button type="button" variant="outline" disabled={pending || offline} onClick={() => decide(false)}>
          {approval.kind === "question" ? "Skip" : "Deny"}</Button>
        {questions.length > 0 && <Button variant="primary" type="submit" disabled={!complete || pending || offline}>Answer</Button>}
        {questions.length > 1 && !complete && <span className="text-small text-muted-foreground">{answered} of {questions.length} answered</span>}
        {approval.kind !== "question" && <Button type="button" disabled={pending || offline || codex !== "ready"}
          onClick={e => { if (e.detail < 2) decide(true) }}>Allow once</Button>}
      </div>
    </form>
  )
}

function HeldOpening({ client, thread }: { client: CodeClient; thread: CodeThread }) {
  const actions = useActions(client)
  const offline = useOffline(client)
  const [checked, setChecked] = useState(false)
  const messages = thread.queue?.filter(m => m.uncertain) ?? []
  const key = `${thread.id}:check-opening:${messages.at(-1)?.turnId}`
  const check = async () => {
    if (actions.pending(key)) return
    setChecked(false)
    if (!await actions.run(key, { type: "open", threadId: thread.id })) return
    if (!await actions.run(key, { type: "changes", threadId: thread.id })) return
    setChecked(true)
  }
  const changes = thread.changes
  return <section className="mb-2 max-h-[36vh] space-y-1 overflow-y-auto text-small" aria-label="Held for review">
    <p>Remy lost contact. The first request may have run. Nothing held here will run automatically.</p>
    <div className="flex flex-wrap items-center gap-2">
      <Button size="sm" variant="outline" disabled={offline || actions.pending(key)} onClick={() => void check()}>
        {actions.pending(key) ? "Checking…" : "Check task"}
      </Button>
      {checked && changes && <span>{changes.files.length}{changes.more ? "+" : ""} {changes.files.length === 1 && !changes.more ? "changed file" : "changed files"} · {changes.ahead} {changes.ahead === 1 ? "commit" : "commits"} ahead</span>}
    </div>
    {actions.error(key) && <p role="alert" className="wrap-anywhere text-destructive">{actions.error(key)}</p>}
    <p className="text-muted-foreground">{checked
      ? "Review the conversation and changes. Copy only what still needs doing into a new message, then remove the held copies."
      : "Check the conversation and changes before repeating anything. Removing a message won’t undo work."}</p>
    <ol className="max-h-32 space-y-1 overflow-y-auto" aria-label="Held messages">
      {messages.map(({ turnId, text }, index) => {
        const remove = `${thread.id}:queue:${turnId}`
        return <li key={turnId} className="flex items-start gap-2">
          <span className="min-w-0 flex-1 select-text whitespace-pre-wrap wrap-anywhere">{text}</span>
          <Button variant="ghost" size="sm" aria-label={`Remove held message ${index + 1}`} disabled={offline || actions.pending(remove)}
            onClick={e => { if (e.detail < 2) void actions.run(remove, { type: "unqueue", threadId: thread.id, turnId }) }}>Remove</Button>
          {actions.error(remove) && <span role="alert" className="wrap-anywhere text-destructive">{actions.error(remove)}</span>}
        </li>
      })}
    </ol>
  </section>
}

function Queue({ client, thread }: { client: CodeClient; thread: CodeThread }) {
  const offline = useOffline(client)
  const actions = useActions(client)
  if (!thread.queue?.length) return null
  if (thread.queue.some(m => m.uncertain)) return <HeldOpening key={`${thread.id}:${thread.queue.findLast(m => m.uncertain)?.turnId}`} client={client} thread={thread} />
  const held = isHeld(thread) || Boolean(thread.core && !isActive(thread))
  return <>
    {held && <p className="mb-1 text-small text-muted-foreground">{thread.core ? "Open the conversation in Create to retry these messages, or remove them here." : "Waiting messages go after your next one"}</p>}
    <ul className="mb-2 max-h-24 overflow-y-auto" aria-label="Queued messages">
      {thread.queue.map(({ turnId, text }) => {
        const key = `${thread.id}:queue:${turnId}`
        return (
          <li key={turnId} className="flex items-center gap-2 text-small">
            <span className="shrink-0 text-muted-foreground">{held ? "Held" : "Next"}</span>
            <span className="min-w-0 flex-1 truncate" title={text}>{text}</span>
            {actions.error(key) && <span role="alert" className="truncate text-destructive">{actions.error(key)}</span>}
            <Button size="icon-xs" variant="ghost" aria-label={`Remove “${text.slice(0, 60)}”`} title="Remove" disabled={offline || actions.pending(key)}
              onClick={() => void actions.run(key, { type: "unqueue", threadId: thread.id, turnId })}><X /></Button>
          </li>
        )
      })}
    </ul>
  </>
}

/** Always here while a task is open: write to it, steer it, queue for later, stop it, and answer what it asks. */
export function Composer({ client, threadId, focus }: { client: CodeClient; threadId: string; focus?: boolean }) {
  const thread = useThread(client, threadId)
  const codex = useCode(client, s => s.codex)
  const models = useCode(client, s => s.models)
  const model = models?.find(m => m.id === thread?.model)?.name
  const [choice, choose] = useState<{ thread: string; turn?: string; model: string }>()
  const offline = useOffline(client)
  const actions = useActions(client)
  const draft = `thread:${threadId}`
  const [text, setText] = useDraft(client, draft)
  const box = useRef<HTMLDivElement>(null)
  useKeepFocus(box, "textarea")
  useLayoutEffect(() => { if (focus) box.current?.querySelector("textarea")?.focus({ preventScroll: true }) }, [focus])
  if (!thread) return null
  if (thread.parentId) return (
    <div ref={box} className="code-controls">
      <Offline client={client} />
      <NeedsYou client={client} threadId={threadId} />
      <p className="text-small text-muted-foreground">Part of the main task. Write to it or stop it there.</p>
    </div>
  )
  const active = isActive(thread)
  const started = active && thread.status !== "starting" && !thread.waitingFor
  const key = `${threadId}:message`, stopKey = `${threadId}:stop`
  const stopping = thread.status === "stopping" || (active && actions.pending(stopKey))
  const missing = !active && !thread.readOnly && thread.model && models?.length && !model
  const selected = choice?.thread === threadId && choice.turn === thread.turnId && models?.some((m) => m.id === choice.model) ? choice.model : undefined
  const waiting = thread.queue?.some(m => m.uncertain) || Boolean(thread.core && !active && thread.queue?.length)
  const ready = !waiting && (!missing || Boolean(selected)) && !offline && takesMessages(codex) && !stopping && !thread.workspaceMissing && !actions.pending(key)
  const send = (delivery: "steer" | "queue") => {
    if (!ready || actions.pending(key)) return
    const drafts = draftsFor(client)
    const taken = drafts.take(draft)
    if (!taken) return
    const command: CodeCommand = missing && selected
      ? { type: "send", folderId: thread.folderId, threadId, text: taken, model: selected }
      : { type: "message", threadId, text: taken, delivery }
    void actions.run(key, command).then(done => done ? drafts.sent(draft, taken) : drafts.restore(draft, taken))
  }
  // The Mac lists no message that waits after a failure until Remy opens again, so with nothing running his next one goes first.
  const queued = Boolean(thread.queue?.length)
  const usual = (active ? !started : queued && !isHeld(thread)) ? "queue" : "steer"
  const error = actions.error(key) ?? actions.error(stopKey)
  return (
    <div ref={box} className="code-controls">
      <Offline client={client} />
      <NeedsYou client={client} threadId={threadId} />
      <Queue client={client} thread={thread} />
      {Boolean(missing) && !waiting && <label className="mb-2 flex flex-wrap items-center gap-2 text-small">
        {queued ? "Queue paused. Choose a model and send a follow-up first." : "The previous model is unavailable. Choose another to continue."}
        <select aria-label="Model for next message" value={selected ?? ""} className="max-w-full rounded-md border bg-card px-2 py-1" onChange={(e) => choose({ thread: threadId, turn: thread.turnId, model: e.target.value })}>
          <option value="" disabled>Choose a model</option>
          {models?.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}
        </select>
      </label>}
      {error && <p role="alert" className="mb-2 max-h-16 overflow-y-auto wrap-anywhere text-destructive">{error}</p>}
      {thread.readOnly ? <p className="text-small text-muted-foreground">From an earlier version of Remy. Start a new task to continue.</p> :
        <textarea aria-label="Message" className="code-input" rows={2} value={text}
          placeholder={started ? "Steer or queue…" : active ? "Queue a message…" : "Follow up…"} onChange={e => setText(e.target.value)}
          onKeyDown={e => {
            if (e.key !== "Enter" || e.shiftKey || e.nativeEvent.isComposing || e.keyCode === 229) return
            e.preventDefault()
            if (!e.repeat) send((e.metaKey || e.ctrlKey) && (active || queued) ? "queue" : usual)
          }} />}
      <div className="flex flex-wrap items-center gap-1">
        <EngineControl client={client} />
        {(model || thread.effort || thread.mode) && <span className="truncate px-1 text-small text-muted-foreground">
          {[model, thread.effort && thread.effort[0].toUpperCase() + thread.effort.slice(1), thread.mode === "ask" && "Read-only"].filter(Boolean).join(" · ")}</span>}
        <span className="ml-auto flex items-center gap-1">
          {active && <Button variant="destructive" disabled={stopping}
            onClick={e => { if (e.detail < 2) void actions.run(stopKey, { type: "stop", threadId }) }}><Square /> {stopping ? "Stopping…" : "Stop"}</Button>}
          {!thread.readOnly && (codex === "signedOut" ? <SignIn client={client} /> : active ? <>
            <Button variant="outline" title="Send when this finishes (⌘↩)" disabled={!ready || !text.trim()} onClick={() => send("queue")}>Queue</Button>
            {started ? <Button variant="primary" title="Send now (↩)" disabled={!ready || !text.trim()} onClick={() => send("steer")}>Steer</Button> :
              /* Keeps its place, so Stop doesn't move from under the pointer when the task starts. */
              <Button variant="primary" asChild className="invisible"><span aria-hidden>Steer</span></Button>}
          </> : <Button variant="primary" aria-label="Send" title="Send" size="icon-lg" className="rounded-full" disabled={!ready || !text.trim()}
            onClick={() => send(usual)}><ArrowUp /></Button>)}
        </span>
      </div>
    </div>
  )
}

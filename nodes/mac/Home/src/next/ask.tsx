import { useCallback, useContext, useEffect, useEffectEvent, useMemo, useRef, useState, useSyncExternalStore, type ReactNode, type RefObject } from "react"
import { ArrowUp, CircleDot, Clock, Cloud, Folder, Gauge, GitBranch, Monitor, Plus, Square, Users, X } from "lucide-react"
import { Button } from "@/components/ui/button"
import { DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { useGrow } from "@/hooks/use-grow"
import { cn } from "@/lib/utils"
import type { RemyClient } from "@/bridge/client"
import { WORDS_MAX_AGE_MS } from "@/bridge/words"
import { rememberFolder } from "@/work/start-folder"
import { chatReceipts } from "@/work/chat-replies"
import { useClient, useRemyState } from "@/state"
import { CodeHere } from "./code/here"
import type { CodeClient, CodeThread } from "@/bridge/code"
import { isActive, useActions, useCode } from "@/views/code/parts"
import { available, coderFor, codes as isCoding, NO_CODER, OPEN_FOLDER, refusal } from "@/work/from-core"
import { closed, type About, type Agent, type Coder, type Command, type Effort, type Project, type Thread, type Work } from "@/work/model"
import type { FileInfo } from "@/work/files"
import { unfit, unfitGoal } from "@/work/unfit"
import { useRun, useStore, useWork } from "@/work/store"
import { CreateReply, idleChat } from "./create-reply"
import { Going, useFiles } from "./files"
import { agentChoices, agentOf, Face, IssueGlyph, Pick } from "./bits"
import { TalkButton } from "./talk"

type Sent = Extract<Command, { type: "thread.start" | "thread.say" | "plan.create" }> & { at?: number }
/** What he chose himself. `runner` is the computer he picked, for that project and bot alone. `sent` is a press the brain didn't answer, kept until he changes something, so sending it again is the same press. `pressed` is one made while the app was still opening. */
const noTask = () => () => {}

type Kept = { text: string; files?: FileInfo[]; agent?: string; project?: string | null; issue?: string; effort?: Effort; looks?: true; runner?: { id: string; project?: string; agent?: string; plan?: boolean }; sent?: Sent; earlier?: Extract<Sent, { type: "thread.say" }>; pressed?: true; /** Words he had wait and took back to change, so they wait again unless he says now. */ waits?: true; /** The words of a press on its way. */ going?: Kept & { personal?: boolean } }
/** Not a project: the choice that makes one. */
const NEW = "new"
const EMPTY: Kept = { text: "" }
const written = ({ text, files }: Kept) => Boolean(text || files?.length)
/** Both of them in one box, `a` first. */
const both = (a: Kept, b: Kept) => ({ text: [a.text, b.text].filter(Boolean).join("\n"), ...((a.files || b.files) && { files: [...a.files ?? [], ...b.files ?? []] }), ...((a.waits || b.waits) && { waits: true as const }) })
const said = (kept: Kept) => Boolean(written(kept) || kept.earlier || kept.agent || kept.project !== undefined || kept.issue || kept.runner || kept.effort || kept.looks)
function restore(back: Kept, now: Kept, personal?: boolean, refused?: Sent): Kept {
  if (personal && written(now) && refused?.type === "thread.say") return { ...now, earlier: { ...refused, key: undefined } }
  if (!written(now)) return back
  if (personal && back.sent?.type === "thread.say") return { ...now, earlier: back.sent }
  return { ...back, sent: undefined, ...both(back, now) }
}
/** What the box opens with next time: words still on their way are back in it, ahead of any he has typed since, and none are sent until he presses. */
function reopened({ pressed: _, going, ...now }: Kept): Kept | undefined {
  if (!going) return said(now) ? now : undefined
  const { personal, ...back } = going
  return restore(back, now, personal)
}
/** Unsent words by where they were typed, so moving around never loses them and two boxes for one chat hold the same ones. Another home starts with none. */
const drafts = ({ words }: RemyClient) => ({
  get: (place: string) => words.get<Kept>("ask:" + place) ?? EMPTY,
  set: (place: string, kept: Kept) => {
    const now = { ...kept, going: "going" in kept ? kept.going : words.get<Kept>("ask:" + place)?.going }
    words.set("ask:" + place, said(now) || now.going ? now : undefined, reopened(now))
  },
  subscribe: words.subscribe,
})
/** Whether words wait in the box at `place`. */
export const typed = (client: RemyClient, place: string) => written(drafts(client).get(place))
export const hasDraft = (client: RemyClient, place: string) => drafts(client).get(place) !== EMPTY
/** Takes the words and files at one place to another's box, after any already there. Neither side of a press the brain didn't answer is touched, so sending it again is still that press. */
export function carry(client: RemyClient, from: string, to: string) {
  const all = drafts(client), here = all.get(from), there = all.get(to)
  if (!written(here) || here.sent || there.sent || here.earlier || there.earlier || here.going?.personal || there.going?.personal) return
  all.set(to, { ...there, ...both(there, here), sent: undefined, pressed: undefined })
  all.set(from, { ...here, text: "", files: undefined, waits: undefined, pressed: undefined })
}

/** The words kept for the box at `place`, for one with a send of its own. */
export function useBoxWords(place: string) {
  const kept = drafts(useClient())
  const text = useSyncExternalStore(kept.subscribe, () => kept.get(place).text, () => kept.get(place).text)
  const write = (next: string | ((now: string) => string)) => {
    const now = kept.get(place), text = typeof next === "function" ? next(now.text) : next
    kept.set(place, { ...now, text, waits: text ? now.waits : undefined, sent: undefined, pressed: undefined })
  }
  return [text, write] as const
}
const noFiles: FileInfo[] = []
/** The files kept there. */
export function useBoxFiles(place: string) {
  const kept = drafts(useClient())
  const get = () => kept.get(place).files ?? noFiles
  return useSyncExternalStore(kept.subscribe, get, get)
}
/** Puts a message that waited its turn in the box at `place` to change, ahead of what is there. */
export function useBoxBack(place: string) {
  const kept = drafts(useClient())
  return (text: string, files: FileInfo[]) => {
    const now = kept.get(place)
    kept.set(place, { ...now, ...both({ text, files: files.length ? files : undefined, waits: true }, now), sent: undefined, pressed: undefined })
    focusAsk(place)
  }
}

/** The boxes on screen, by place. */
const boxes = new Map<string, HTMLTextAreaElement>()
let wanted: { place: string; defer: () => boolean } | undefined
const atEnd = (box: HTMLTextAreaElement) => { box.focus(); box.setSelectionRange(box.value.length, box.value.length) }
/** Puts the cursor in the box at `place`, now or when it mounts if `defer` allows. */
export function focusAsk(place: string, defer: () => boolean = () => true) {
  const box = boxes.get(place)
  wanted = !box && defer() ? { place, defer } : undefined
  if (box) atEnd(box)
}

/** Whether he is typing in the box at `place`. */
export const inBox = (place: string) => boxes.has(place) && boxes.get(place) === document.activeElement

/** Makes the box at `place` one that `focusAsk` finds. */
export function useBox(place: string, area: RefObject<HTMLTextAreaElement | null>) {
  useEffect(() => {
    const box = area.current
    if (!box) return
    boxes.set(place, box)
    if (wanted && !wanted.defer()) wanted = undefined
    if (wanted?.place === place) { wanted = undefined; atEnd(box) }
    return () => { if (boxes.get(place) === box) boxes.delete(place) }
  }, [place, area])
}

const codeWords = /\b(fix|bug|refactor|implement|build|code|branch|pull request|pr|tests?|repo|merge|ship|component|endpoint|crash)\b/i
/** The project these words are probably about: one he names, or his main one when it reads like code. */
export function guessProject(text: string, work: Work) {
  const lower = text.toLowerCase()
  const named = work.projects.find((p) => new RegExp("(^|[^a-z0-9-])" + p.name.toLowerCase().replace(/[^a-z0-9]/g, "\\$&") + "(?![a-z0-9-])").test(lower) && (p.name.toLowerCase() !== "remy" || codeWords.test(text)))
  return named ?? (codeWords.test(text) && /\b(the|this|my) (app|repo|code|build|tests?)\b/i.test(text) ? work.projects[0] : undefined)
}
/** Who takes it when he hasn't chosen: the bot that lives in that project, or Remy. */
export const taker = (work: Work, project?: string): Agent | undefined =>
  (project && work.agents.find((a) => a.kind === "code" && a.project === project && !a.paused)) || work.agents.find((a) => a.id === "remy")

const EFFORTS: { value: Effort; label: string; hint: string }[] = [{ value: "low", label: "Low", hint: "Quickest" }, { value: "medium", label: "Medium", hint: "" }, { value: "high", label: "High", hint: "Thinks longest" }]
/** How hard it thinks, which without a choice of his is up to the bot, and whether it may change anything. `now`: whether the work going on may change nothing, which what he picks here leaves as it is. */
function How({ effort, looks, now, onEffort, onLooks }: { effort?: Effort; looks?: boolean; now?: boolean; onEffort: (effort?: Effort) => void; onLooks: (looks: boolean) => void }) {
  const at = EFFORTS.find((e) => e.value === effort), later = now !== undefined
  const only = later && now !== Boolean(looks) ? (looks ? "Only looks next" : "Only looks for now") : looks && "Only looks"
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild><Button variant="ghost" size="xs" title="How it works" className={cn("shrink-0 rounded-full font-normal", !at && !only && "text-muted-foreground")}><Gauge /> {[at && at.label + " effort", only].filter(Boolean).join(" · ") || "Effort"}</Button></DropdownMenuTrigger>
      <DropdownMenuContent align="start" aria-label="How it works" className="w-60">
        <DropdownMenuLabel className="text-small text-muted-foreground">{later ? "From the next work on" : "Effort"}</DropdownMenuLabel>
        <DropdownMenuRadioGroup value={effort ?? ""} onValueChange={(id) => onEffort(EFFORTS.find((e) => e.value === id)?.value)}>
          {[{ value: "", label: "Usual", hint: "" }, ...EFFORTS].map((e) => <DropdownMenuRadioItem key={e.value} value={e.value}>{e.label}{e.hint && <span className="ml-auto text-small text-muted-foreground">{e.hint}</span>}</DropdownMenuRadioItem>)}
        </DropdownMenuRadioGroup>
        <DropdownMenuSeparator />
        <DropdownMenuCheckboxItem checked={Boolean(looks)} onCheckedChange={onLooks}>Only look, change nothing</DropdownMenuCheckboxItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/** What he can mean by the word after an @. */
function Matches<M extends { key: string; label: string; hint?: string; icon: ReactNode }>({ all, at, below, setAt, choose }: { all: M[]; at: number; below?: boolean; setAt: (at: number) => void; choose: (match: M) => void }) {
  return (
    <ul role="listbox" aria-label="Mention" className={cn("absolute right-0 left-0 z-30 overflow-hidden rounded-xl bg-popover p-1 text-body shadow-lg ring-1 ring-foreground/10", below ? "top-full mt-1.5" : "bottom-full mb-1.5")}>
      {all.map((m, i) => (
        <li key={m.key} role="option" aria-selected={i === at} onMouseEnter={() => setAt(i)} onMouseDown={(e) => { e.preventDefault(); choose(m) }} className={cn("flex h-8 items-center gap-2.5 rounded-lg px-2", i === at && "bg-muted")}>
          {m.icon}<span className="truncate font-medium">{m.label}</span><span className="ml-auto truncate pl-4 text-small text-muted-foreground">{m.hint}</span>
        </li>
      ))}
    </ul>
  )
}

function useAskDraft(client: RemyClient, place: string) {
  const kept = useMemo(() => drafts(client), [client])
  const draft = useSyncExternalStore(kept.subscribe, () => kept.get(place), () => kept.get(place))
  const setDraft = (next: Kept | ((now: Kept) => Kept)) => kept.set(place, typeof next === "function" ? next(kept.get(place)) : next)
  const at = (draft.earlier ?? draft.sent)?.at
  useEffect(() => {
    if (at === undefined) return
    let timer: ReturnType<typeof setTimeout>
    const check = () => {
      const left = at + WORDS_MAX_AGE_MS - Date.now()
      if (left <= 0) client.words.expireReply("ask:" + place)
      else timer = setTimeout(check, Math.min(left, 2_000_000_000))
    }
    check()
    return () => clearTimeout(timer)
  }, [client, place, at])
  // An early press lasts only while its box stays on screen. After that it is words for him to send.
  useEffect(() => () => {
    const now = kept.get(place)
    if (now.pressed) kept.set(place, { ...now, pressed: undefined })
  }, [kept, place])
  return { kept, draft, setDraft }
}

type AskProps = {
  place: string; thread?: string; agent?: string; project?: string; about?: About; autoFocus?: boolean | ((box: HTMLTextAreaElement) => boolean); quiet?: boolean; placeholder?: string
  running?: boolean; stopping?: boolean; onStop?: () => void; onStarted?: (thread: Pick<Thread, "id" | "project">) => void; onAddDevice?: () => void
  /** Speech goes to another box on screen. */
  silent?: boolean
  /** Unless he picks one agent, his words are a goal that Remy splits between several. */
  team?: boolean; onPlanned?: (plan: string) => void
  /** Beside the project, or beside Send in a conversation. */
  extra?: (project?: Project) => ReactNode
  /** In a conversation, a line under his words for what is chosen there, with these facts about where it works. He can also have his words wait for what is going. */
  bar?: ReactNode
  /** Keeps the project he picks, where the page has one of its own. */
  onProject?: (project: string) => void; onNewProject?: () => void
}

function selection(draft: Kept): Kept {
  const { sent, text } = draft
  if (sent?.type === "plan.create") return { text, project: sent.project }
  if (sent?.type !== "thread.start") return draft
  const { agent, project, issue, effort, looks, runner } = sent
  return { text, agent, project: project ?? null, issue, effort, looks, runner: runner ? { id: runner, project, agent } : undefined }
}

const checkouts = new WeakMap<NonNullable<Kept["runner"]>, string>()

function checkout(coder: Coder, project: Project) {
  const folders = project.folders?.filter((f) => f.runner === coder.id).flatMap((f) => {
    const offer = coder.offered?.find((o) => o.folder === f.folder)
    return offer ? [[f.folder, offer.repo ?? f.repo]] : []
  })
  return JSON.stringify([project.repo, project.branch, folders])
}

function choice(id: string, coder?: Coder, project?: Project, agent?: Agent) {
  const runner = { id, project: project?.id, agent: agent?.id, plan: Boolean(coder?.offered) }
  if (coder?.offered && project && !refusal(coder, project)) checkouts.set(runner, checkout(coder, project))
  return runner
}

function destination(work: Work, shown: Kept, given?: string, home?: string) {
  const who = work.agents.find((a) => a.id === (shown.agent ?? given))
  const intended = shown.project === undefined ? who?.project ?? home : shown.project
  const project = work.projects.find((p) => p.id === intended)
  const agent = who ?? taker(work, project?.id)
  return { who, intended, project, agent }
}

function chosen(work: Work, draft: Kept, patch: Partial<Kept>) {
  if (!("agent" in patch || "project" in patch)) return patch
  const before = destination(work, draft)
  const { intended, project, agent } = destination(work, { ...draft, ...patch })
  if (intended === before.intended && agent?.id === before.agent?.id) return patch
  if (draft.runner && intended === draft.runner.project && agent?.id === draft.runner.agent) return patch
  if (!work.subscription || !project || !isCoding(project, agent)) return { ...patch, runner: undefined }
  const coder = coderFor(available(work, agent, project.id), project, agent)
  return { ...patch, runner: choice(coder?.id ?? "", coder, project, agent) }
}

function CreateFromReply({ place, composer, onStarted }: {
  place: string; composer: ReturnType<typeof useAskComposer>; onStarted: NonNullable<AskProps["onStarted"]>
}) {
  const client = useClient()
  const owner = client.words
  const store = useStore()
  const work = useSyncExternalStore(store.subscribe, store.read)
  const { draft, kept, setDraft } = composer
  const text = draft.text.trim()
  const start = async (project: Project, runner: string) => {
    if (client.words !== owner || kept.get(place) !== draft || store.read() !== work) return
    const command: Sent = { type: "thread.start", key: crypto.randomUUID(), at: Date.now(), agent: "remy", text, project: project.id, repo: project.repo, runner, looks: true }
    rememberFolder(command, project, available(work).find((one) => one.id === runner))
    chatReceipts.set(command, {
      retry: false, expires: command.at! + WORDS_MAX_AGE_MS,
      settle: (accepted) => {
        const now = kept.get(place)
        if (client.words !== owner || now.sent !== command && now.going?.sent !== command) return
        store.settled(command)
        setDraft({ ...(accepted ? EMPTY : draft), going: undefined })
      },
    })
    setDraft({ text: "", going: { ...draft, personal: true, sent: command } })
    const answer = await store.run(command)
    if (client.words !== owner || kept.get(place).going?.sent !== command) return
    if (!answer?.id) {
      setDraft({ ...draft, going: undefined, sent: store.failure(command) ? undefined : command })
      return
    }
    setDraft({ ...EMPTY, going: undefined })
    onStarted({ id: answer.id, project: project.id })
  }
  return <CreateReply work={work} text={text} start={(project, runner) => void start(project, runner)} />
}

function targets(work: Work, draft: Kept, { thread, about, agent: given, project: home, team, onProject }: AskProps) {
  const sent = draft.sent?.type === "thread.start" ? draft.sent : undefined
  const shown = selection(draft)
  const guess = !thread && !about && shown.project === undefined && !given && !home ? guessProject(draft.text, work) : undefined
  const { who, intended, project, agent } = destination(work, shown, given, home)
  const issue = work.issues.find((i) => i.id === shown.issue)
  const splits = Boolean(team && work.plans && !work.subscription && project && !issue && !shown.agent)
  const codes = splits ? false : sent ? Boolean(sent.runner) : !thread && !about && isCoding(project, agent)
  const picked = codes && (sent || shown.runner?.project === project?.id && shown.runner?.agent === agent?.id) ? shown.runner : undefined
  // One he picked that is gone since is his to replace.
  const devices = available(work, agent, project?.id)
  const on = (id: string) => choice(id, devices.find((c) => c.id === id), project, agent)
  const current = picked ? devices.find((c) => c.id === picked.id) : codes ? coderFor(devices, project, agent) : undefined
  const direct = !thread && !about && !given && !home && !team && !onProject
  const unverified = direct && !draft.sent && project && current?.offered && !refusal(current, project) &&
    (!picked || checkouts.get(picked) !== checkout(current, project))
  const coder = unverified ? undefined : current
  const stale = !thread && !about && !draft.sent && Boolean(
    unverified || intended && !project || (shown.agent ?? given) && !who || shown.issue && !issue ||
    shown.runner && (direct || picked) && (!picked || !coder || shown.runner.plan && !work.subscription || work.subscription && !coder.online))
  return { sent, shown, guess, project, agent, issue, splits, codes, on, picked, devices, coder, direct, stale, unverified }
}

function useAskComposer(props: AskProps) {
  const { place, thread, about, running, team, bar, onStarted, onPlanned, onProject } = props
  const work = useWork()
  const run = useRun()
  const store = useStore()
  const client = useClient()
  const { features } = useRemyState()
  const { kept, draft, setDraft } = useAskDraft(client, place)
  const [busy, setSending] = useState(false)
  const sending = busy || Boolean(draft.going?.personal)
  const [mention, setMention] = useState<{ query: string; from: number } | null>(null)
  const [at, setAt] = useState(0)
  const area = useRef<HTMLTextAreaElement>(null)
  useBox(place, area)
  useGrow(area, draft.text, 180)

  const text = draft.text
  const { sent, shown, guess, project, agent, issue, splits, codes, on, picked, devices, coder, direct, stale, unverified } = targets(work, draft, props)
  const here = thread ? work.threads.find((t) => t.id === thread) : undefined
  const local = useContext(CodeHere)
  const linked = here?.runner_id && thread
  const task = useSyncExternalStore(linked ? local.subscribe : noTask, () =>
    linked ? local.getSnapshot().threads.find((t) => t.core === linked && !t.parentId) : undefined)
  const waiting = task?.queue?.length && !isActive(task) ? task : undefined
  const needsPlan = thread ? here && (here.project || here.runner_id || here.agent !== "remy") : team || place.startsWith("bot:") || project || issue || codes || agent && agent.id !== "remy"
  const invalid = direct && !draft.sent && (stale || picked && work.subscription && refusal(coder, project))
  useEffect(() => {
    if (invalid && draft.runner) checkouts.delete(draft.runner)
  }, [invalid, draft.runner])
  const cannot = unverified ? "Choose a computer again to confirm the project folder."
    : stale ? work.subscription?.problem ?? "Choose the project, agent or computer again." : work.subscription && needsPlan
    ? work.subscription.problem ?? (draft.sent?.type === "plan.create" ? "Edit this goal to send it to one coding agent."
      : thread ? here?.runner_id && work.subscription.macs.includes(here.runner_id) ? undefined : "Start a new coding task in Create on your connected Mac."
      : agent && agent.id !== "remy" && !devices.length ? "Choose this bot’s saved project and reconnect its Mac, or choose Remy."
      : codes ? refusal(coder, project) : project ? OPEN_FOLDER : "Choose a coding agent and a project open on your Mac.")
    : !codes || (coder ? sent : work.coders.length > 0) ? undefined : refusal(coder, project)
  const edit = (patch: Partial<Kept>) => setDraft((d) => ({ ...d, sent: undefined, pressed: undefined,
    ...(direct ? chosen(work, d, patch) : patch) }))
  /** Picking what is already there leaves the press as it was. */
  const pick = (patch: Partial<Kept>, same: boolean) => (same && (!stale || unverified) ? setDraft((d) => ({ ...d, ...patch })) : edit(patch))
  /** An issue brings its own project, so it doesn't stay in another. */
  const into = (id: string | null): Partial<Kept> => ({ project: id && onProject ? undefined : id, ...(issue?.project && issue.project !== id && { issue: undefined }) })

  const { files = noFiles } = draft, ready = Boolean(text.trim() || files.length), opening = work.loading || work.syncing
  const attach = useFiles({ files, on: Boolean(work.files && (team || bar)), change: (next) => { const now = next(kept.get(place).files ?? []); edit({ files: now.length ? now : undefined }) } })
  const where = thread ? here?.runner_id : codes ? coder?.id : undefined, there = work.coders.find((c) => c.id === where)
  // The brain knows better about a computer that isn't here.
  const no = splits ? unfitGoal(files, work) : (where || codes) && !there ? undefined : unfit(files, there)

  const matches = mention && !thread ? [
    ...work.agents.map((a) => ({ key: "a" + a.id, label: a.name, hint: a.role, icon: <Face agent={a} size={18} />, pick: { agent: a.id } as Partial<Kept> })),
    ...work.projects.map((p) => ({ key: "p" + p.id, label: p.name, hint: p.repo, icon: <Folder className="size-4" />, pick: into(p.id), project: p.id })),
    ...work.issues.filter((i) => !closed(i)).map((i) => ({ key: "i" + i.id, label: i.title, hint: i.key, icon: <IssueGlyph state={i.state} />, pick: { issue: i.id, ...(i.project && { project: i.project }) } as Partial<Kept> })),
  ].filter((m) => (m.label + " " + m.hint).toLowerCase().includes(mention.query.toLowerCase())).slice(0, 7) : []
  const choose = ({ pick, project }: { pick: Partial<Kept>; project?: string }) => {
    if (!mention) return
    if (project) onProject?.(project)
    edit({ ...pick, text: (text.slice(0, mention.from) + text.slice(mention.from + mention.query.length + 1)).replace(/ {2,}/g, " ") })
    setMention(null)
    area.current?.focus()
  }

  /** Whether Send has his words wait for what is going. A press that got no answer goes the way it went. */
  const waits = Boolean(bar && running && (draft.sent?.type === "thread.say" ? draft.sent.held : draft.waits))
  const personal = here?.agent === "remy" && !here.project && !here.runner_id && !here.about && !bar && !files.length
  const retryable = personal && !opening && !work.offline && !cannot && draft.earlier?.thread === thread
  const expired = (reply?: Sent) => reply?.at !== undefined && reply.at <= Date.now() - WORDS_MAX_AGE_MS
  const discard = () => edit(draft.earlier ? { earlier: undefined } : { text: "" })
  const send = async (held = waits, retry = false) => {
    if (waiting || thread && (sent || kept.get(place).going?.sent?.type === "thread.start")) return
    if (expired(draft.sent) || (retry && expired(draft.earlier))) return client.words.expireReply("ask:" + place)
    const earlier = expired(draft.earlier) ? undefined : draft.earlier
    const words = earlier?.text ?? text.trim()
    if (sending || attach.adding || no || (retry ? !earlier || !retryable : !ready || earlier)) return
    // The app is still opening: this goes once it is ready, unless he changes it first.
    if (opening && !thread && (shown.project || shown.runner)) return
    if (opening) return setDraft((d) => ({ ...d, pressed: true }))
    if (!agent && !thread || codes && !coder || cannot) return
    const key = crypto.randomUUID(), sends = files.length ? { files } : {}
    const current: Kept = earlier ? { text: earlier.text, sent: earlier.key ? earlier : undefined } : { ...draft, earlier: undefined }
    const command: Sent = current.sent ?? (thread ? { type: "thread.say", thread, text: words, ...(personal && { at: Date.now() }), ...sends, ...(held && { held: true as const }), key } : splits ? { type: "plan.create", project: project!.id, goal: words, ...sends, key } : { type: "thread.start", text: words, ...sends, agent: agent!.id, project: project?.id, issue: issue?.id, runner: coder?.id, repo: coder && project?.repo, about, ...(codes && shown.effort && { effort: shown.effort }), ...(codes && shown.looks && { looks: true as const }), key })
    if (direct && command.type === "thread.start" && command.runner && command.project && (coder?.offered || draft.runner?.plan)) {
      rememberFolder(command, project, current.sent ? undefined : coder)
    }
    if (personal && !chatReceipts.get(command)?.timedOut) chatReceipts.set(command, {
      retry: Boolean(current.sent), expires: command.at === undefined ? undefined : command.at + WORDS_MAX_AGE_MS,
      settle: (accepted) => {
        store.settled(command)
        const now = kept.get(place)
        if (now.going?.sent === command) {
          const settled = accepted ? now : restore({ text: now.going.text }, now, true, command)
          setDraft({ ...settled, going: undefined })
        }
        else if (now.earlier === command) setDraft({ ...now, earlier: accepted ? undefined : { ...now.earlier, key: undefined } })
        else if (now.sent === command) setDraft({ ...now, text: accepted ? "" : now.text, sent: undefined, pressed: undefined })
      },
    })
    setSending(true)
    const going = { ...current, pressed: undefined, going: undefined, sent: command, personal }
    setDraft(earlier ? { ...draft, earlier: undefined, going } : { text: "", going })
    const answer = await run(command)
    setSending(false)
    if (personal && kept.get(place).going?.sent !== command) return
    if (!answer) {
      // One held back here says nothing about an earlier press of it that got no answer.
      const failure = store.failure(command)
      const back: Kept = { ...current, pressed: undefined, sent: failure === "refused" ? undefined : failure === "unsent" ? current.sent : command }
      return setDraft((now) => ({ ...restore(back, now, personal, back.sent ? undefined : command), going: now.going?.sent === command ? undefined : now.going }))
    }
    if (kept.get(place).going?.sent === command) setDraft((now) => ({ ...now, going: undefined }))
    client.files.drop((command.files ?? []).map(({ id }) => id))
    if (command.type === "plan.create") return answer.id && onPlanned?.(answer.id)
    if (!thread && answer.id) onStarted?.(store.read().threads.find((t) => t.id === answer.id) ?? { id: answer.id, project: about ? undefined : project?.id })
  }

  const sendPressed = useEffectEvent(() => {
    // Read again, so it goes once even when this runs twice.
    if (opening || !kept.get(place).pressed) return
    setDraft((d) => ({ ...d, pressed: undefined }))
    void send()
  })
  useEffect(() => { sendPressed() }, [opening, draft.pressed])

  const gone = thread ? agentOf(work, here?.agent) : undefined
  return {
    work, run, features, draft, kept, setDraft, sending: sending || Boolean(draft.earlier), area, text, local, waiting, ready: ready && !waiting, attach, no, waits, send, gone, here,
    unconfirmed: draft.earlier || (personal && draft.sent?.type === "thread.say"), retryable, discard,
    edit, pick, into, on, shown, guess, project, agent, issue, splits, codes, coder, cannot, devices,
    matches, choose, at, setAt, setMention,
  }
}

function AskOptions({ props, composer, buttons }: {
  props: AskProps; composer: ReturnType<typeof useAskComposer>; buttons: ReactNode
}) {
  const { quiet, team, agent: given, extra, onNewProject, onProject, onAddDevice } = props
  const {
    work, features, draft, area, text, attach, edit, pick, into, on, shown, guess,
    project, agent, issue, splits, codes, coder, cannot, devices,
  } = composer
  const client = useContext(CodeHere)
  const actions = useActions(client)
  return (
    <div className={cn("flex flex-wrap items-center gap-1 px-2 pb-2", quiet && !text && draft.project === undefined && !draft.agent && "hidden group-focus-within/ask:flex")}>
      {attach.button}
      {!given && (
        <Pick label="Who takes it" value={splits ? "" : agent?.id} choices={[...(team && work.plans && !work.subscription ? [{ value: "", label: "A team", icon: <Users className="size-4" />, hint: "Splits it into tasks" }] : []), ...agentChoices(work, false, project?.id)]} onPick={(id) => pick(id ? { agent: id } : { agent: undefined, issue: undefined }, id === (splits ? "" : agent?.id))}>
          <Button variant="ghost" size="xs" className="rounded-full pl-1 font-normal">{splits ? <><Users className="ml-1" /> A team</> : <><Face agent={agent} size={16} /> {agent?.name}</>}</Button>
        </Pick>
      )}
      <Pick label="Project" value={project?.id ?? ""} onPick={(id) => { if (id === NEW) return onNewProject?.(); if (id) onProject?.(id); pick(into(id || null), id === (project?.id ?? "")) }} choices={[...(onNewProject ? [{ value: NEW, label: "New project", icon: <Plus className="size-3.5" /> }] : []), { value: "", label: "No project" }, ...work.projects.map((p) => ({ value: p.id, label: p.name, icon: <Folder className="size-3.5" />, hint: p.repo?.split("/")[0] }))]}>
        <Button variant="ghost" size="xs" className={cn("rounded-full font-normal", !project && "text-muted-foreground")}><Folder /> {project?.name ?? "Project"}</Button>
      </Pick>
      {extra?.(project)}
      {codes && devices.length > 0 && (
        <Pick label="Computer" value={coder?.id} onPick={(id) => pick({ runner: on(id) }, id === coder?.id)} choices={devices.map((c) => ({ value: c.id, label: c.name, icon: c.kind === "cloud" ? <Cloud className="size-3.5" /> : <Monitor className="size-3.5" />, hint: c.online ? undefined : "Offline" }))}>
          <Button variant="ghost" size="xs" className="max-w-60 rounded-full font-normal" title={coder?.name} aria-label={coder && "Runs on " + coder.name + (coder.online ? "" : ", offline")}>
            {coder?.kind === "cloud" ? <Cloud /> : <Monitor />} <span className="truncate">{coder?.name ?? "Choose a computer"}</span>{coder && !coder.online && <span className="text-muted-foreground">Offline</span>}
          </Button>
        </Pick>
      )}
      {codes && !cannot && <How effort={shown.effort} looks={shown.looks} onEffort={(effort) => pick({ effort }, effort === shown.effort)} onLooks={(looks) => pick({ looks: looks || undefined }, looks === Boolean(shown.looks))} />}
      {cannot && !work.loading && (
        <span className="flex items-center gap-1 px-1 text-small text-muted-foreground">
          {cannot}
          {cannot === OPEN_FOLDER && client.connected?.() !== false && <Button variant="outline" size="xs" disabled={actions.pending("choose")} onClick={() => void actions.run("choose", { type: "chooseFolder" })}>Open folder on this Mac</Button>}
          {cannot === NO_CODER && onAddDevice && features.includes("devices.link") && <Button variant="outline" size="xs" className="rounded-full font-normal text-foreground" onClick={onAddDevice}>Add a device</Button>}
        </span>
      )}
      {project && codes && coder && !cannot && <span className="flex items-center gap-1 px-1 text-small text-muted-foreground"><GitBranch className="size-3" /> New branch from {project.branch}</span>}
      {issue && <Button variant="ghost" size="xs" className="max-w-52 rounded-full font-normal" onClick={() => edit({ issue: undefined })} aria-label={"Remove " + issue.title}><CircleDot /> <span className="truncate">{issue.key || issue.title}</span> <X /></Button>}
      {guess && !project && (
        <Button variant="ghost" size="xs" onClick={() => { edit({ project: guess.id }); area.current?.focus() }} className="rounded-full border border-dashed border-foreground/25 font-normal text-muted-foreground">
          Work in {guess.name} <kbd className="font-sans text-small text-faint">Tab</kbd>
        </Button>
      )}
      {team && <span className="-mr-0.5 ml-auto flex items-center gap-1.5">{buttons}</span>}
    </div>
  )
}

function WaitingMessages({ client, task, thread, blocked, policy }: { policy?: Thread["retryPolicy"]; client: CodeClient; task: CodeThread; thread: string; blocked: boolean }) {
  const offline = useCode(client, (state) => state.offline)
  const store = useStore()
  const retrying = useSyncExternalStore(store.subscribe, () => store.retrying(thread))
  const actions = useActions(client)
  const queue = task.queue!
  const models = useCode(client, (state) => state.models)
  const [choice, choose] = useState("")
  const required = policy?.model
  const previous = required ?? task.model
  const missing = Boolean(previous && models?.length && !models.some((one) => one.id === previous))
  const options = models?.filter((one) => one.id.length <= 80 && (!policy?.effort || one.efforts.includes(policy.effort)))
  const model = missing && !required ? options?.find((one) => one.id === choice)?.id : undefined
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const key = task.id + ":discard"
  const pending = busy || retrying || actions.pending(key) || offline
  const retry = async () => {
    if (blocked || pending || (missing && !model)) return
    setBusy(true)
    setError("")
    try {
      const ids = JSON.stringify(queue.map(({ turnId, reviewTurn }) => reviewTurn ?? turnId))
      const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(ids))
      const now = client.getSnapshot().threads.find((t) => t.id === task.id && t.core === thread)
      if (!now || isActive(now) || client.getSnapshot().offline || now.model !== task.model ||
          JSON.stringify(client.getSnapshot().models) !== JSON.stringify(models) || JSON.stringify(now.queue) !== JSON.stringify(queue))
        return setError("The waiting messages changed. Check them again.")
      const review = Array.from(new Uint8Array(bytes), (n) => n.toString(16).padStart(2, "0")).join("")
      await store.run({ type: "thread.retry", thread, review, ...(model && { model }) }, setError)
    } catch {
      setError("Couldn’t confirm the retry. Check the task before trying again.")
    } finally { setBusy(false) }
  }
  return <section aria-label="Waiting messages" className="mb-2 max-h-48 shrink-0 overflow-y-auto rounded-xl border bg-card px-3 py-2 text-small">
    <p className="font-medium">Waiting on this Mac</p>
    <p className="text-muted-foreground">Retry these messages or discard them before replying. Your draft stays here.</p>
    <ol className="my-1 divide-y">
      {queue.map(({ turnId, text }) => <li key={turnId} className="flex items-start gap-2 py-1">
        <span className="min-w-0 flex-1 whitespace-pre-wrap wrap-anywhere">{text}</span>
        <Button variant="ghost" size="xs" disabled={pending}
          onClick={() => void actions.run(key, { type: "unqueue", threadId: task.id, turnId })}>Discard</Button>
      </li>)}
    </ol>
    {required ? <p className="mb-2 wrap-anywhere text-muted-foreground">
      {missing ? "This task requires " + required + ". Retry when it’s available on this Mac." : "Required model: " + required}
    </p> : missing && <label className="mb-2 flex flex-wrap items-center gap-2 text-small">
      <span className="min-w-0 wrap-anywhere">{previous} is unavailable. {options?.length ? "Choose a model for this task." : "No available model fits this task’s settings."}</span>
      {Boolean(options?.length) && <select aria-label="Model for retry" value={model ?? ""} disabled={pending || blocked}
        className="min-w-0 max-w-full rounded-md border bg-card px-2 py-1" onChange={(event) => choose(event.target.value)}>
        <option value="" disabled>Choose a model</option>
        {options?.map((one) => <option key={one.id} value={one.id}>{one.name || one.id}</option>)}
      </select>}
    </label>}
    <Button variant="primary" size="sm" disabled={blocked || pending || (missing && !model)} onClick={() => void retry()}>
      {queue.length === 1 ? "Retry this message" : "Retry all " + queue.length + " messages"}
    </Button>
    {(error || actions.error(key)) && <p role="alert" className="mt-1 text-destructive">{error || actions.error(key)}</p>}
  </section>
}

/** The one composer. It starts a question, an email or a coding task, and carries on a conversation. */
export function Ask(props: AskProps) {
  const { thread, about, autoFocus, quiet, placeholder, running, stopping, onStop, silent, team, extra, bar } = props
  const composer = useAskComposer(props)
  const {
    work, run, draft, sending, area, text, ready, attach, no, waits, send, gone, here, edit, guess,
    agent, splits, codes, coder, cannot, matches, choose, at, setAt, setMention,
  } = composer
  const mountArea = useCallback((box: HTMLTextAreaElement | null) => {
    area.current = box
    if (box && typeof autoFocus === "function" && autoFocus(box)) box.focus()
  }, [area, autoFocus])
  if (gone?.deleted) return <p className="px-4 py-2 text-center text-small text-muted-foreground">{gone.name} was deleted. This chat takes no more messages.</p>

  const starting = thread && draft.going?.sent?.type === "thread.start"
  const unsure = thread && draft.sent?.type === "thread.start"
  const offer = props.onStarted && here && idleChat(work, here) && !about && !props.agent && !bar && !team && !running &&
    !sending && ready && !attach.adding && !draft.files?.length && !draft.sent && !draft.earlier && !draft.pressed &&
    !draft.going && !draft.waits && !draft.agent && !draft.project && !draft.issue && !draft.runner
  const buttons = <>
    {thread && extra?.()}
    {!silent && <TalkButton />}
    {bar && running && ready && !draft.sent && <Button variant="ghost" size="sm" className="rounded-full px-2.5 text-small font-normal" title={(waits ? "Send to the work that is going" : "Send once this work is done") + " (⌥↩)"} disabled={sending || attach.adding || Boolean(no || cannot) || work.offline} onClick={() => void send(!waits)}>{waits ? "Send now" : "When done"}</Button>}
    {bar && running && ready && onStop && <Button size="icon-sm" variant="ghost" aria-label="Stop" title="Stop (⌘.)" disabled={stopping} onClick={onStop} className="rounded-full"><Square className="size-3! fill-current" /></Button>}
    {/* It takes the place of Send as his words leave, so the second click of a double one doesn't stop what he just wrote to. */}
    {running && !ready && onStop
      ? <Button variant="primary" size="icon-sm" aria-label="Stop" title="Stop (⌘.)" disabled={stopping} onClick={(e) => { if (e.detail < 2) onStop() }} className="rounded-full"><Square className="size-3! fill-current" /></Button>
      : waits && ready ? <Button variant="primary" size="sm" title="Send once this work is done (↩)" disabled={sending || attach.adding || Boolean(no || cannot) || work.offline} onClick={() => void send()} className="rounded-full text-small"><Clock /> When done</Button>
      : <Button variant="primary" size="icon-sm" aria-label="Send" disabled={Boolean(unsure) || !ready || sending || attach.adding || work.offline || Boolean(codes && !coder || cannot || no)} onClick={() => void send()} className="rounded-full"><ArrowUp /></Button>}
  </>

  return (
    <div className={cn("relative", Boolean(bar) && "flex min-h-0 flex-col")}>
      {matches.length > 0 && <Matches all={matches} at={at} below={quiet} setAt={setAt} choose={choose} />}
      {unsure && <div className="mb-1 flex flex-wrap items-center gap-1 px-2 text-small text-muted-foreground">
        <span role="status" className="mr-auto">Start wasn’t confirmed. Check Create before discarding this copy.</span>
        <Button variant="ghost" size="xs" onClick={composer.discard}>Discard copy</Button>
      </div>}
      {composer.unconfirmed && <div className="mb-1 px-2 text-small text-muted-foreground">
        <div className="flex flex-wrap items-center gap-1">
          <span role="status" className="mr-auto">{draft.earlier && !draft.earlier.key ? "This message wasn’t sent." : "Remy didn’t confirm this message. Check the chat before trying again."}</span>
          {draft.earlier && <Button variant="ghost" size="xs" disabled={!composer.retryable} onClick={() => void send(false, true)}>Try again</Button>}
          <Button variant="ghost" size="xs" onClick={composer.discard}>Discard copy</Button>
        </div>
        {draft.earlier && <p className="max-h-20 overflow-y-auto whitespace-pre-wrap wrap-anywhere">{draft.earlier.text}</p>}
      </div>}
      {thread && composer.waiting && <WaitingMessages policy={here?.retryPolicy}
        key={JSON.stringify([composer.waiting.id, composer.waiting.model, composer.waiting.queue?.map((one) => one.reviewTurn ?? one.turnId), here?.retryPolicy])} client={composer.local} task={composer.waiting} thread={thread}
        blocked={Boolean(cannot || work.offline || work.loading || work.syncing || running || sending || here?.state === "needs_you" || here?.state === "queued")} />}
      {sending && draft.going?.files && <Going files={draft.going.files} />}
      <div data-box {...attach.drop} className={cn("group/ask rounded-[20px] border bg-card shadow-[0_1px_2px_rgb(0_0_0/0.04)] transition-[border-color,box-shadow] focus-within:border-ring/50 focus-within:shadow-[0_0_0_3px_rgb(80_126_236/0.14)]", Boolean(bar) && "flex min-h-0 flex-col overflow-y-auto [&>ul]:min-h-16", attach.over && "border-ring/50 shadow-[0_0_0_3px_rgb(80_126_236/0.14)]")} onMouseDown={(e) => { if (e.target === e.currentTarget) { e.preventDefault(); area.current?.focus() } }}>
        {attach.list}
        {thread && cannot && <p role="status" className="px-4 pt-2 text-small text-muted-foreground">{cannot}</p>}
        {no && <p role="status" className="px-4 pt-2 text-small text-coral">{no}</p>}
        <div className={cn("flex gap-1.5 py-1.5 pr-1.5 pl-4", bar ? "min-h-11 flex-col" : "items-end")}>
          <textarea
            ref={typeof autoFocus === "function" ? mountArea : area} onPaste={attach.paste} rows={1} autoFocus={autoFocus === true} value={text}
            readOnly={Boolean(starting || unsure)}
            maxLength={splits ? 4000 : undefined}
            aria-label={thread ? "Reply" : splits ? "Goal" : "Ask " + (agent?.name ?? "Remy")}
            placeholder={placeholder ?? (thread ? "Reply" : "Ask, email, or build something")}
            onChange={(e) => {
              edit({ text: e.target.value })
              const upTo = e.target.value.slice(0, e.target.selectionStart)
              const found = /(?:^|\s)@([\w-]*)$/.exec(upTo)
              setMention(found ? { query: found[1], from: upTo.length - found[1].length - 1 } : null)
              setAt(0)
            }}
            onBlur={() => { if (!ready && draft.waits) edit({ waits: undefined }) }}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return
              if (matches.length) {
                if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); return setAt((at + (e.key === "ArrowDown" ? 1 : matches.length - 1)) % matches.length) }
                if (e.key === "Enter" || e.key === "Tab") { e.preventDefault(); return choose(matches[at]) }
                if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); return setMention(null) }
              }
              if (e.key === "Tab" && guess && !e.shiftKey) { e.preventDefault(); return edit({ project: guess.id }) }
              if (e.key !== "Enter" || e.shiftKey) return
              e.preventDefault()
              if (!e.repeat) void send(e.altKey && bar && running ? !waits : waits)
            }}
            className={cn("field-sizing-content block max-h-[180px] min-h-8 w-full flex-1 resize-none bg-transparent py-1.5 text-lead outline-none placeholder:text-faint", Boolean(bar) && "flex-auto", team && "min-h-[72px]")}
          />
          {!team && !bar && buttons}
        </div>
        {offer && <div className="px-2 pb-1.5">
          <CreateFromReply place={props.place} composer={composer} onStarted={props.onStarted!} />
        </div>}
        {bar && <div className="flex min-w-0 shrink-0 flex-wrap items-center gap-1 pr-1.5 pb-1.5 pl-2">
          {attach.button}
          {here?.runner_id && <How effort={here.effort} looks={here.looks} now={running ? Boolean(here.looking) : undefined} onEffort={(effort) => void run({ type: "thread.set", thread: here.id, effort: effort ?? null })} onLooks={(looks) => void run({ type: "thread.set", thread: here.id, looks })} />}
          <div className="@container/facts flex min-w-0 flex-1 items-center gap-2.5 overflow-hidden px-1 text-small text-muted-foreground">{bar}</div>
          <span className="ml-auto flex max-w-full shrink-0 flex-wrap items-center justify-end gap-1.5">{buttons}</span>
        </div>}
        {!thread && !about && <AskOptions props={props} composer={composer} buttons={buttons} />}
      </div>
    </div>
  )
}

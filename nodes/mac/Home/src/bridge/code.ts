import { applyUpdate, keepUnchanged } from "./code-updates"
import type { Words } from "./words"

export type Permission = "ask" | "edit" | "auto"
export type EngineState = "missing" | "signedOut" | "ready" | "limit" | "unavailable" | "starting"
export type CodeFolder = {
  id: string; name: string; path: string; mode: Permission; branch: string
  project?: CodeProject
  setup?: CodeSetup
  /** The folder can't be used as it is. It stays listed until it is removed or replaced. */
  problem?: { reason: string; detail: string; repositories?: string[] }
  branches?: CodeBranch[]
}
export type CodeProject = {
  projectId: string; root: string; name: string; branch?: string | null; head?: string | null; defaultBranch?: string | null
  remote?: { host: string; owner: string; name: string; url: string } | null
  linkedWorktree: boolean
  dirty: { staged: number; unstaged: number; untracked: number }
  submodules: number; lfs: "none" | "ready" | "missingTool"; hooks: string[]
  warnings: { reason: string; detail: string }[]
}
export type CodeSetup = { install?: string | null; test?: string | null; suggestedInstall?: string | null; suggestedTest?: string | null }
export type CodeBranch = { name: string; remote: boolean; current: boolean; default: boolean }
export type CodeModel = { id: string; name: string; efforts: string[]; defaultEffort?: string }
export type CodeQuestion = {
  id: string; header: string; question: string; options: { label: string; description: string }[]; multiple: boolean; freeText: boolean
}
export type CodeFile = {
  path: string; oldPath?: string | null; status: "added" | "modified" | "deleted" | "renamed"
  additions?: number | null; deletions?: number | null; binary: boolean
}
export type CodeChanges = {
  branch: string; base: string; head: string; ahead: number; pushed: boolean; uncommitted: number; files: CodeFile[]; more: boolean
}
export type CodePullRequest = {
  number: number; url: string; title: string; state: "open" | "draft" | "merged" | "closed"; head: string; base: string
  /** The commit at the pull request's head: what a merge names and expects. */
  headCommit?: string
  mergeable: "yes" | "conflicts" | "blocked" | "unknown"
  checks: { state: "none" | "pending" | "passing" | "failing"; items: { name: string; state: string; url?: string | null }[] }
  review: "none" | "approved" | "changesRequested" | "pending"
  unresolved: number
  updatedAt?: string
}
export type CodeComment = { id: string; author: string; body: string; path?: string | null; line?: number | null; url: string; resolved: boolean; at: string }
export type CodeTests = {
  runId: string; state: "running" | "passed" | "failed" | "stopped" | "noCommand"
  command?: string; output?: string; ms?: number; scopeUsed?: "affected" | "all"; why?: string
}
export type CodeStep = { id?: string; kind: "user" | "assistant" | "tool" | "notice"; text: string }
/** What the coding harness adds to a task (nodes/mac/CodeServer/HARNESS.md). */
type HarnessThread = {
  /** The conversation in the shared core this task belongs to. */
  core?: string
  parentId?: string; createdAt?: string; updatedAt?: string
  model?: string; effort?: string; mode?: Permission; base?: string; path?: string
  /** Its conversation has been read. */
  loaded?: boolean
  /** Older messages exist. */
  more?: boolean
  waitingFor?: { position: number; why: "memory" | "limit" }
  queue?: { turnId: string; text: string }[]
  setup?: { stage: "worktree" | "uncommitted" | "install"; status: "running" | "done" | "skipped" | "failed"; detail?: string }[]
  questions?: CodeQuestion[]
  changes?: CodeChanges
  /** What has been read of each file's diff; `next` is where the next part starts. */
  diffs?: Record<string, { diff: string; next?: number | null }>
  pullRequest?: CodePullRequest
  comments?: CodeComment[]
  watching?: { autoFix: boolean }
  fixing?: { turnId: string; reason: string }
  tests?: CodeTests
  size?: { files: number; additions: number; deletions: number }
  terminals?: { id: string; running: boolean }[]
  workspaceMissing?: boolean
  /** Why the last removal of its worktree was refused, and what it would lose. */
  kept?: { reason: "uncommitted" | "unmerged" | "running"; detail: string }
  /** The action under way, such as `commit`. */
  busy?: string
  /** From before the harness: it can be read, but not continued or forgotten. */
  readOnly?: boolean
}
export type CodeThread = HarnessThread & {
  id: string
  folderId: string
  title: string
  branch: string
  status: "starting" | "running" | "waiting" | "stopping" | "interrupted" | "completed" | "failed"
  turnId?: string
  steps: CodeStep[]
  approval?: { id: string; kind: "command" | "file" | "question"; detail: string }
  diff?: string
  baseline?: string
  context?: string
  error?: string
}
export type CodeSnapshot = {
  folders: CodeFolder[]
  threads: CodeThread[]
  codex: EngineState
  /** The connected ChatGPT account's display label. */
  codexAccount?: string
  claude: EngineState
  modes: Permission[]
  revision: number
  offline?: boolean
  harness?: boolean
  models?: CodeModel[]
  defaultModel?: string
  /** `unconfirmed`: GitHub never confirmed a sign-out, and Remy can't check it. `unconfirmedId` comes with it and says which one. */
  github?: { state: "connected" | "signedOut" | "unavailable"; login?: string; detail?: string; unconfirmed?: boolean; unconfirmedId?: string }
  open?: { threadId?: string; draft?: string; nonce: number }
}
/** Whether a task finished in a sandbox that let Codex read and nothing more, so it can't have changed a file. */
export const onlyRead = (thread: CodeThread, state: Pick<CodeSnapshot, "harness" | "modes">) =>
  thread.status === "completed" && !thread.diff && (state.harness ? thread.mode === "ask" : state.modes.length > 0 && !state.modes.includes("edit"))
export type CodeCommand =
  | { type: "chooseFolder" }
  | { type: "mode"; folderId: string; mode: Permission }
  | {
      type: "send"; folderId: string; threadId?: string; text: string; context?: string
      base?: string; startFromOrigin?: boolean; includeUncommitted?: boolean; model?: string; effort?: string; mode?: Permission
    }
  | { type: "stop"; threadId: string }
  | { type: "stopAll" }
  | { type: "answer"; threadId: string; approvalId: string; allow: boolean }
  | { type: "refresh" }
  | { type: "wake" }
  | { type: "forget"; threadId: string }
  | { type: "review"; threadId: string }
  | { type: "connect" }
  | { type: "disconnect" }
  | { type: "openTerminal"; threadId: string }
  | HarnessCommand
export type HarnessCommand =
  | { type: "message"; threadId: string; text: string; delivery: "steer" | "queue" }
  | { type: "unqueue"; threadId: string; turnId: string }
  | { type: "answerQuestion"; threadId: string; approvalId: string; answers: Record<string, string[]> }
  | { type: "open" | "older" | "changes" | "stopTest" | "push" | "pullRequest" | "comments" | "restoreWorkspace"; threadId: string }
  | { type: "diff"; threadId: string; path?: string; offset?: number }
  | { type: "test"; threadId: string; scope: "affected" | "all" }
  | { type: "commit"; threadId: string; message: string; paths?: string[] }
  | { type: "openPullRequest"; threadId: string; title: string; body: string; draft?: boolean }
  | { type: "watch"; threadId: string; autoFix: boolean }
  | { type: "merge"; threadId: string; number: number; url: string; base: string; method?: "squash" | "merge" | "rebase"; expectedHead: string }
  | { type: "removeWorkspace"; threadId: string; discard?: boolean }
  | { type: "saveSetup"; folderId: string; install?: string; test?: string }
  | { type: "branches"; folderId: string; query?: string }
  | { type: "openRepository"; folderId: string; path: string }
  | { type: "removeFolder"; folderId: string }
  | { type: "connectGitHub" } | { type: "gitHubRemoved"; unconfirmedId: string }
  | { type: "terminalOpen"; threadId: string; cols: number; rows: number; terminalId?: string }
  | { type: "terminalWrite"; terminalId: string; data: string }
  | { type: "terminalResize"; terminalId: string; cols: number; rows: number }
  | { type: "terminalClose"; terminalId: string }
export type CodeTerminalEvent = { terminalId: string; data?: string; exitCode?: number | null }
/** What the Code view keeps for this Home while it is closed: unsent text by draft, where it was, and a pending sign-in. Never a context grant. */
export type CodeKept = {
  drafts: Record<string, string>
  target?: { folderId?: string; threadId?: string }
  signingIn?: boolean
  /** Writes the unsent text down for the next time Remy opens. */
  save?(drafts: Record<string, string>): void
  /** Drops what went after its view had closed. */
  sent?(key: string, text: string): void
  /** What he sent while Codex starts, by draft, and why one came back where he couldn't see it. */
  unsent?: Record<string, { folderId: string; text: string; why?: string }>
  /** The open Code view, told about answers that reach a view already closed. */
  view?: { restore(key: string, text: string): void; signingIn(): void; unsent(): void; sent(key: string, text: string): void }
}
export type CodeClient = {
  handoff?: { nonce: number; folderId?: string; text: string }
  kept?: CodeKept
  getSnapshot(): CodeSnapshot
  subscribe(listener: () => void): () => void
  send(command: CodeCommand): Promise<void>
  consumeOpen(): void
  connected?(): boolean
  /** The Code surface is open: the Mac may start its Code engine. */
  wake?(): Promise<void>
  /** The Code surface closed. */
  sleep?(): void
  /** Offer Open in Claude for a finished task. Off until signed native attribution evidence lands (JARA-368). */
  openInClaude?: boolean
}

/** The part of a snapshot that changed after `since`. A null field is cleared; `steps` follow the first `stepsFrom` ones kept. */
export type CodeUpdate = {
  since: number
  revision: number
  threads?: ({ id: string; stepsFrom?: number } & { [K in Exclude<keyof CodeThread, "id">]?: CodeThread[K] | null })[]
  removed?: string[]
} & { [K in Exclude<keyof CodeSnapshot, "threads" | "revision" | "open">]?: CodeSnapshot[K] | null }

type Request = { command: CodeCommand; revision: number; turnId?: string }
type Post = (request: Request) => Promise<(CodeSnapshot | CodeUpdate) & { rejection?: string }>
type Home = { state: object; words?: Words; subscribe(listener: () => void): () => void }

const nativeCode = () => (window.webkit?.messageHandlers as { remyCode?: { postMessage: Post } } | undefined)?.remyCode

function nativePost(request: Request) {
  const handler = nativeCode()
  if (!handler) throw new Error("Code isn’t connected on this Mac.")
  return handler.postMessage(request)
}

const disconnected: CodeSnapshot = {
  folders: [], threads: [], revision: -1, modes: [], claude: "unavailable", codex: "unavailable", offline: true,
}

export class LocalCode implements CodeClient {
  handoff?: CodeClient["handoff"]
  kept: CodeKept = { drafts: {} }
  private state = disconnected
  private listeners = new Set<() => void>()
  private nonce = 0
  private post: Post
  private home?: Home
  private generation?: unknown
  private words?: Words
  private key?: string | null
  private awaitingRefresh = false

  constructor(post: Post = nativePost) {
    this.post = post
  }

  getSnapshot = () => this.state
  connected = () => this.post !== nativePost || Boolean(nativeCode())
  bindHome(home: Home) {
    const sync = () => {
      const generation = "homeGeneration" in home.state ? home.state.homeGeneration : undefined
      const { words } = home
      // Signed in with Code open: what was left unsent joins what he has typed since.
      const signedIn = words && words === this.words && !this.key && words.key
      this.key = words?.key
      if (signedIn) {
        const back = words.all<string>("code:")
        this.kept.drafts = { ...Object.fromEntries(back), ...this.kept.drafts }
        for (const [key, text] of back) this.kept.view?.restore(key, text)
      }
      if (home === this.home && generation === this.generation) return
      this.home = home
      this.generation = generation
      this.words = words
      this.handoff = undefined
      const left = () => Object.fromEntries(words?.all<string>("code:") ?? [])
      this.kept = { drafts: left(), ...(words && {
        save: (drafts) => {
          const was = left()
          for (const key of new Set([...Object.keys(was), ...Object.keys(drafts)])) if (was[key] !== drafts[key]) words.set("code:" + key, drafts[key])
        },
        sent: (key, text) => { if (words.get("code:" + key) === text) words.set("code:" + key, undefined) },
      }) }
      this.awaitingRefresh = true
      this.update(disconnected)
    }
    sync()
    return home.subscribe(sync)
  }

  subscribe = (listener: () => void) => {
    const first = this.listeners.size === 0
    this.listeners.add(listener)
    if (first) void this.send({ type: "refresh" }).catch(() => {})
    return () => { this.listeners.delete(listener) }
  }

  private update(state: CodeSnapshot) {
    this.state = state
    this.listeners.forEach(listener => listener())
  }

  openThread(threadId: string) {
    this.update({ ...this.state, open: { threadId, nonce: ++this.nonce } })
  }

  openDraft(draft: string) {
    this.update({ ...this.state, open: { draft, nonce: ++this.nonce } })
  }

  consumeOpen = () => {
    if (this.state.open) this.update({ ...this.state, open: undefined })
  }

  /** The Mac attached Code again, maybe with fresh sessions whose revisions restart: the next refresh is taken as is. */
  reattached = async () => {
    this.awaitingRefresh = true
    this.state = { ...this.state, revision: -1 }
    await this.send({ type: "refresh" })
    if (this.awake) await this.wake()
  }

  private awake = false

  /** Asks the Mac to start its Code engine. Its answer arrives as a snapshot; a failure changes nothing here. */
  wake = async () => {
    this.awake = true
    try {
      await this.post({ command: { type: "wake" }, revision: this.state.revision })
    } catch {}
  }

  sleep = () => { this.awake = false }

  receive(snapshot: CodeSnapshot) {
    if (this.awaitingRefresh || snapshot.revision < this.state.revision) return
    this.update({ ...(snapshot.harness ? keepUnchanged(this.state, snapshot) : snapshot), open: this.state.open })
  }

  private catchingUp?: Promise<void>

  /** Takes only what changed. A page that missed an update asks once for everything. */
  receiveUpdate = async (update: CodeUpdate) => {
    if (this.awaitingRefresh || update.revision < this.state.revision) return
    if (update.since <= this.state.revision) return this.update(applyUpdate(this.state, update))
    this.catchingUp ??= this.send({ type: "refresh" }).catch(() => {}).finally(() => { this.catchingUp = undefined })
    await this.catchingUp
  }

  send = async (command: CodeCommand) => {
    const { home, generation } = this
    const current = () => home === this.home && generation === this.generation
    const { revision, threads } = this.state
    const thread = "threadId" in command ? threads.find(t => t.id === command.threadId) : undefined
    const turnId = thread?.turnId
    const canStop = command.type === "stop" && thread && turnId && ["starting", "running", "waiting", "stopping"].includes(thread.status)
    if (command.type !== "refresh" && command.type !== "stopAll" && !canStop && this.state.offline) throw new Error("Refresh Code first.")
    let timer: ReturnType<typeof setTimeout> | undefined
    let result: Awaited<ReturnType<Post>>
    try {
      result = await Promise.race([
        this.post({ command, revision, ...(turnId && { turnId }) }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("No reply. Refresh to check the result.")), 120_000)
        }),
      ])
    } catch (error) {
      if (current() && this.state.revision === revision && !this.state.offline) this.update({ ...this.state, offline: true })
      throw error
    } finally {
      clearTimeout(timer)
    }
    if (!current()) throw new Error("Home changed.")
    const { rejection, ...snapshot } = result
    if (command.type === "refresh" && !rejection) this.awaitingRefresh = false
    if ("since" in snapshot) await this.receiveUpdate(snapshot)
    else this.receive(snapshot)
    if (rejection) throw new Error(rejection)
  }
}

export const codeClient = new LocalCode()
if (typeof window !== "undefined") {
  window.addEventListener("remy:code", event => codeClient.receive((event as CustomEvent<CodeSnapshot>).detail))
  window.addEventListener("remy:code-update", event => void codeClient.receiveUpdate((event as CustomEvent<CodeUpdate>).detail))
  window.addEventListener("remy:code-ready", () => void codeClient.reattached().catch(() => {}))
}

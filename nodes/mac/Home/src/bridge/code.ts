export type Permission = "ask" | "edit" | "auto"
export type EngineState = "missing" | "signedOut" | "ready" | "limit" | "unavailable" | "starting"
export type CodeFolder = { id: string; name: string; path: string; mode: Permission; branch: string }
export type CodeThread = {
  id: string
  folderId: string
  title: string
  branch: string
  status: "starting" | "running" | "waiting" | "stopping" | "interrupted" | "completed" | "failed"
  turnId?: string
  steps: { kind: "user" | "assistant" | "tool" | "notice"; text: string }[]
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
  open?: { threadId?: string; draft?: string; nonce: number }
}
export type CodeCommand =
  | { type: "chooseFolder" }
  | { type: "mode"; folderId: string; mode: Permission }
  | { type: "send"; folderId: string; threadId?: string; text: string; context?: string }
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
/** What the Code view keeps for this Home while it is closed: unsent text by draft, where it was, and a pending sign-in. Never a context grant. */
export type CodeKept = {
  drafts: Record<string, string>
  target?: { folderId?: string; threadId?: string }
  signingIn?: boolean
  /** The open Code view, told about answers that reach a view already closed. */
  view?: { restore(key: string, text: string): void; signingIn(): void }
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

type Request = { command: CodeCommand; revision: number; turnId?: string }
type Post = (request: Request) => Promise<CodeSnapshot & { rejection?: string }>
type Home = { state: object; subscribe(listener: () => void): () => void }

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
  private awaitingRefresh = false

  constructor(post: Post = nativePost) {
    this.post = post
  }

  getSnapshot = () => this.state
  connected = () => this.post !== nativePost || Boolean(nativeCode())
  bindHome(home: Home) {
    const sync = () => {
      const generation = "homeGeneration" in home.state ? home.state.homeGeneration : undefined
      if (home === this.home && generation === this.generation) return
      this.home = home
      this.generation = generation
      this.handoff = undefined
      this.kept = { drafts: {} }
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

  /** Stops every coding task on this Mac, even ones this page hasn't seen. False when any of them may still be running. */
  stopAll = async () => {
    if (!this.connected()) return true
    try {
      await this.send({ type: "stopAll" })
      return true
    } catch {
      return false
    }
  }

  receive(snapshot: CodeSnapshot) {
    if (!this.awaitingRefresh && snapshot.revision >= this.state.revision) this.update({ ...snapshot, open: this.state.open })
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
    this.receive(snapshot)
    if (rejection) throw new Error(rejection)
  }
}

export const codeClient = new LocalCode()
if (typeof window !== "undefined") {
  window.addEventListener("remy:code", event => codeClient.receive((event as CustomEvent<CodeSnapshot>).detail))
  window.addEventListener("remy:code-ready", () => void codeClient.reattached().catch(() => {}))
}

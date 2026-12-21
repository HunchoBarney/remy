/**
 * Remy's shared shape: one assistant's projects, agents, threads, runs, issues, requests, results and runners. The home
 * keeps them (src/core/) and every client and runner speaks these types. Types only, so Home imports this file as it is.
 * How the messages work together is in docs/core-protocol.md.
 */
export type CoreFeature = "core.v1";

/** Every object carries the home-wide `revision` of its last change, so a client keeps the higher of two copies. */
interface Row { id: string; revision: number; created_at: number; updated_at: number }

export interface Project extends Row {
  name: string;
  /** What its issue keys start with, such as REMY in REMY-12. */
  prefix: string;
  repos: { repo: string; default_branch?: string }[];
  /** Where it lives on each runner. `folder` is that runner's own id for the folder, never a path. */
  folders: { runner: string; folder: string; name: string; repo?: string }[];
  archived?: true;
}

export type ToolGroup = "web" | "memory" | "mail" | "calendar" | "tasks" | "apps" | "issues" | "agents" | "code" | "app";
/** One connected account an agent may use; `key` is its `connection_key` in `apps`, and without it every account of that app. */
export interface ConnectionGrant { app: string; key?: string; access: "read" | "write" }
export interface Schedule { minute: number; days?: number[]; time_zone: string }

/** Remy (`remy`) and every bot. A coding bot is an agent with a project. */
export interface Agent extends Row {
  kind: "remy" | "bot";
  name: string;
  avatar: number;
  instructions: string;
  tools: "all" | ToolGroup[];
  connections: "all" | ConnectionGrant[];
  model?: string;
  effort?: Effort;
  project?: string;
  runner?: string;
  schedule?: Schedule;
  /** Ask before each run it starts by itself. */
  ask_first?: true;
  paused?: true;
}

export type RunState = "queued" | "running" | "needs_you" | "done" | "failed" | "stopped";

/** One conversation. With a project and a workspace it is a coding thread, which is not a different kind of thing. */
export interface Thread extends Row {
  title: string;
  agent: string;
  project?: string;
  issue?: string;
  /** The thread whose run started this one. */
  parent?: string;
  workspace?: Workspace;
  /** The branch a new workspace starts from; without it, the project's default. */
  base?: string;
  /** Its runs may only read. */
  read_only?: true;
  /** What he chose for this thread over its agent's own. */
  model?: string;
  effort?: Effort;
  /** Its runs in one word: what needs him first, then what is working, then how the last run ended. */
  state: "idle" | RunState;
  /** Runs that haven't ended. */
  active: number;
  /** The start of its last message, and when that came. */
  preview?: string;
  last_at: number;
  pinned?: true;
  archived?: true;
}

/** A thread's own copy of a repo on a runner. Files, diffs and terminal output stay there and are fetched when viewed. */
export interface Workspace { runner: string; id: string; repo?: string; branch?: string; base?: string }

export type Effort = "low" | "medium" | "high";
export interface Usage { input: number; output: number; cached?: number; cents?: number }

export interface Run extends Row {
  thread: string;
  agent: string;
  title: string;
  state: RunState;
  /** Where it executes; a queued run with none waits for one. */
  runner?: string;
  /** The run that started it, the top of that tree, and how deep it is (0 for one a person started). */
  parent?: string;
  root: string;
  depth: number;
  issue?: string;
  /** Why it is queued, or how it ended, in one plain sentence. */
  reason?: string;
  /** He pressed Stop and the runner hasn't confirmed it yet. */
  stopping?: true;
  /** Its runner is out of reach, so `state` is the last thing it said. */
  lost?: true;
  started_at?: number;
  ended_at?: number;
  usage?: Usage;
}

export type IssueState = "backlog" | "todo" | "in_progress" | "in_review" | "done" | "canceled";
export type IssuePriority = "none" | "low" | "medium" | "high" | "urgent";
export type Assignee = "me" | { agent: string };
export type IssueLink =
  | { kind: "thread" | "run"; id: string }
  | ({ kind: "pull_request"; url: string; title?: string } & PullRequest)
  | { kind: "url"; url: string; title?: string };

/** `head` is the commit `checks` are about, and the only one a yes to merge covers. */
export interface PullRequest { state?: "draft" | "open" | "merged" | "closed"; checks?: "pending" | "passing" | "failing"; head?: string }

/** Work to track. One with no project is a personal to-do. Its `id` is its key, such as REMY-12, and never changes. */
export interface Issue extends Row {
  title: string;
  /** The start of its body, which only `read` returns in full; `body_at` moves when the body changes. */
  excerpt: string;
  body_at: number;
  state: IssueState;
  priority: IssuePriority;
  labels: string[];
  assignee?: Assignee;
  project?: string;
  parent?: string;
  blocked_by: string[];
  /** In `todo` with nothing open blocking it, so an agent may take it. */
  ready: boolean;
  links: IssueLink[];
  due?: number;
  /** Where it was imported from. */
  source?: { app: string; id: string; url?: string };
  closed_at?: number;
}

/** One question of a request. It takes one of `options`, or `several`, or his own words when it has none or is `open`. */
export interface Question { id: string; text: string; options?: string[]; several?: true; open?: true }
export type RequestState = "open" | "approved" | "declined" | "answered" | "expired" | "canceled";
/** One "needs you" record, answered once from anywhere. */
export interface Request extends Row {
  kind: "approval" | "question";
  /** What a yes does, or what is being asked, in one sentence. */
  title: string;
  /** The exact scope of a yes: who, what, how much. */
  details: { label: string; value: string }[];
  /** At least one when it is a question. */
  questions?: Question[];
  state: RequestState;
  run?: string;
  thread?: string;
  agent?: string;
  issue?: string;
  expires_at?: number;
  /** What he chose or wrote, by question. */
  answers?: Record<string, string[]>;
  answered_at?: number;
}

export interface Result extends Row {
  kind: "draft" | "diff" | "pull_request" | "file" | "call" | "note";
  title: string;
  summary?: string;
  url?: string;
  run?: string;
  thread: string;
  /** What to ask its runner for to see all of it. */
  ref?: { runner: string; id: string };
  stats?: { files: number; added: number; removed: number };
  pull_request?: PullRequest;
}

export interface Runner extends Row {
  kind: "brain" | "mac" | "pc" | "cloud";
  name: string;
  /** Coding engines it can start, such as codex. */
  engines: string[];
  /** Runs it takes at once. */
  parallel: number;
  online: boolean;
  seen_at?: number;
}

export interface CoreObjects {
  project: Project; agent: Agent; thread: Thread; run: Run; issue: Issue; request: Request; result: Result; runner: Runner;
}
export type CoreKind = keyof CoreObjects;

/** What happened in a thread or an issue. A log's `seq` goes up by one, so a gap means events were missed. */
export interface CoreEvent { log: string; seq: number; at: number; run?: string; body: EventBody }
export type EventBody =
  | { type: "message"; from: "me" | "agent"; agent?: string; text: string }
  | { type: "step"; step: string; title: string; state: "started" | "done" | "failed"; tool?: string; detail?: string; ms?: number }
  | { type: "run"; state: RunState; reason?: string }
  | { type: "child"; child: string; thread: string; title: string }
  | { type: "request"; request: string; state: RequestState }
  | { type: "result"; result: string }
  | { type: "changed"; what: string };

export type CoreChange =
  | { [K in CoreKind]: { kind: K; object: CoreObjects[K] } }[CoreKind]
  | { kind: CoreKind; gone: string; revision: number };

export type CoreQuery =
  /** Everything a window opens with, in one read. */
  | { op: "open" }
  /** What changed after `revision`, the last one from `open`, `sync` or `core.changed`; `reset` in the answer means it is too old, so open again. */
  | { op: "sync"; revision: number }
  /** Newest first. A `project` of "" is work with no project. */
  | { op: "list"; kind: CoreKind; state?: string[]; project?: string; agent?: string; thread?: string; parent?: string; issue?: string; ready?: true; archived?: true; text?: string; cursor?: string; limit?: number }
  /** One object with what belongs to it: a thread's runs, open requests, results and last events; an issue's body, blockers, children and events. */
  | { op: "read"; kind: CoreKind; id: string }
  /** A log's events, newest last: the last page, the page before `before`, or what came after `after`. */
  | { op: "events"; log: string; run?: string; before?: number; after?: number; limit?: number };

export type AgentDraft = Pick<Agent, "name" | "instructions"> & Partial<Pick<Agent, "avatar" | "tools" | "connections" | "model" | "effort" | "project" | "runner" | "schedule" | "ask_first">>;
export type ProjectDraft = Pick<Project, "name"> & Partial<Pick<Project, "prefix" | "repos" | "folders">>;
export type IssueDraft = Pick<Issue, "title"> & { body?: string } & Partial<Pick<Issue, "state" | "priority" | "labels" | "assignee" | "project" | "parent" | "blocked_by" | "links" | "due">>;
/** A field set to null is cleared and one left out is kept. `expect` is the revision he saw: a newer one refuses the change. */
type Patch<T> = { [K in keyof T]?: T[K] | null };

export type CoreCommand =
  /** With `text`, its first message, which starts a run. */
  | { op: "thread.create"; title?: string; agent?: string; project?: string; issue?: string; runner?: string; text?: string; base?: string; read_only?: true; model?: string; effort?: Effort }
  | { op: "thread.update"; thread: string; expect?: number; set: Patch<{ title: string; agent: string; project: string; issue: string; base: string; read_only: true; model: string; effort: Effort; pinned: true; archived: true }> }
  | { op: "thread.delete"; thread: string }
  /** Goes to the run in progress when there is one, and starts a run otherwise. With `queue` it always starts one, after what is going. */
  | { op: "thread.send"; thread: string; text: string; queue?: true }
  | { op: "run.stop"; run: string }
  | { op: "run.stop"; thread: string }
  | { op: "run.stop"; all: true }
  | { op: "issue.create"; issue: IssueDraft }
  | { op: "issue.update"; issue: string; expect?: number; set: Patch<IssueDraft> }
  | { op: "issue.comment"; issue: string; text: string }
  | { op: "issue.delete"; issue: string }
  | { op: "request.answer"; request: string; yes: boolean }
  | { op: "request.answer"; request: string; answers: Record<string, string[]> }
  | { op: "agent.create"; agent: AgentDraft }
  | { op: "agent.update"; agent: string; expect?: number; set: Patch<AgentDraft & { paused: true }> }
  | { op: "agent.delete"; agent: string }
  | { op: "project.create"; project: ProjectDraft }
  | { op: "project.update"; project: string; expect?: number; set: Patch<ProjectDraft & { archived: true }> }
  | { op: "project.delete"; project: string };

/** Client → brain. `key` names one press: sending it again returns what the first made and changes nothing more. */
export type CoreInbound =
  | { type: "core.get"; id: string; query: CoreQuery }
  | { type: "core.change"; id: string; key: string; command: CoreCommand }
  /** The logs whose events this window shows, replacing the last ones; objects always arrive. */
  | { type: "core.watch"; id: string; logs: string[] };

export type CoreErrorCode = "invalid" | "not_found" | "conflict" | "limit" | "refused";

/** Brain → client. */
export type CoreOutbound =
  | { type: "core"; id: string; revision: number; changes?: CoreChange[]; events?: CoreEvent[]; reset?: true; cursor?: string; more?: boolean;
      /** What a change made or touched: its object's id. */
      made?: string;
      body?: string;
      /** Each watched log's last `seq`. */
      heads?: Record<string, number>;
      /** Runs a Stop asked for that their runner hasn't confirmed. */
      unconfirmed?: string[] }
  | { type: "core.changed"; revision: number; changes: CoreChange[]; events: CoreEvent[] }
  /** What a run is doing this moment, never stored. `step` is one short line, for every window; `text` adds words to the message being written, for windows watching `log`, and its `message` event then replaces them. */
  | { type: "core.live"; log: string; run: string; step?: string; text?: string }
  | { type: "error"; id: string; error: string; code: CoreErrorCode; current?: CoreChange };

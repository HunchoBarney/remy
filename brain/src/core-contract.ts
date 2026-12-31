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
  /** `setup` and `checks` are commands a runner runs in each new copy: `setup` before the work, `checks` to know that it is right. */
  repos: { repo: string; default_branch?: string; setup?: string; checks?: { name: string; command: string }[] }[];
  /** Where it lives on each runner. `folder` is that runner's own id for the folder, never a path. */
  folders: { runner: string; folder: string; name: string; repo?: string }[];
  archived?: true;
}

export type ToolGroup = "web" | "memory" | "mail" | "calendar" | "tasks" | "apps" | "issues" | "agents" | "code" | "app";
/** One connected account an agent may use; `key` is its `connection_key` in `apps`, and without it every account of that app. */
export interface ConnectionGrant { app: string; key?: string; access: "read" | "write" }
/** `minute` after midnight in `time_zone`, every day or on `days` (0 is Sunday). */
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
  /** Ask before every run, whoever starts it. */
  ask_always?: true;
  /** It may look but change nothing, whatever its tools and connections. */
  read_only?: true;
  /** Of his to-dos and calendars it sees only what is open and what is on until the end of tomorrow, and of those only titles and times. */
  glance?: true;
  paused?: true;
  /** He deleted it. It stays only for its name on what it did: it can't run, be changed or be picked. */
  deleted?: true;
  /** Its id in `bots.get`, where the runs it had before the core are. */
  old_bot?: string;
}

export type RunState = "queued" | "running" | "needs_you" | "done" | "failed" | "stopped";

/** One conversation. With a project and a workspace it is a coding thread, which is not a different kind of thing. */
export interface Thread extends Row {
  subscription_only?: true;
  title: string;
  agent: string;
  project?: string;
  issue?: string;
  /** The thread whose run started this one. */
  parent?: string;
  /** The plan it does one piece of. */
  plan?: string;
  /** What he had open when he started it, so "this" means that. */
  about?: About;
  workspace?: Workspace;
  pin?: { project: string; runner: string; folder: string; repo?: string; refused?: true } & (
    | { head: string; pair?: never; partial?: { run: string; failed: string } }
    | { pair: PlanPair; head?: never; partial?: never }
  );
  /** Where its runs execute, over its agent's own. */
  runner?: string;
  /** The branch a new workspace starts from; without it, the project's default. */
  base?: string;
  /** A new workspace also gets his uncommitted changes. */
  include_uncommitted?: true;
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
  /** Where it was imported from. */
  source?: { app: string; id: string; url?: string };
}

/** `id` is the item's own, as its view knows it: a mail conversation's with `account`, its mailbox's connection key. `label` is its title. */
export interface About { kind: "mail" | "event" | "thread" | "issue" | "agent"; id: string; label: string; account?: string }

/** A thread's own copy of a repo on a runner. Files, diffs and terminal output stay there and are fetched when viewed. */
export interface Workspace { runner: string; id: string; repo?: string; branch?: string; base?: string }
export interface PlanInput { run: string; head: string }
export type PlanPair = [PlanInput, PlanInput];
export interface FolderCheckout { workspace: string; folder: string; head: string | null }

export type Effort = "low" | "medium" | "high";
/**
 * Tokens so far; `cached` is the part of `input` that was cached. With `session`, they are those of a whole conversation
 * with the engine, which later runs of the thread can go on in, so runs with the same one are never added up: its highest
 * total counts. Without, they are the run's own when the brain did it, and unclear, so not counted, when a computer did.
 */
export interface Usage { input: number; output: number; cached?: number; cents?: number; session?: string }
export type HostedRunUsage = Pick<Usage, "input" | "cached" | "output" | "cents">

export interface Run extends Row {
  thread: string;
  agent: string;
  title: string;
  state: RunState;
  /** Where it executes; a queued run with none waits for one. */
  runner?: string;
  /** The repository it was started for, so a change to the project's list while it waits can't send it to another. */
  repo?: string;
  planPlace?: { folder: string; workspace: string };
  checkout?: FolderCheckout;
  verification?: string;
  test_pass?: string;
  pin_refused?: true;
  reportedFailure?: true;
  /** The run that started it, the top of that tree, and how deep it is (0 for one a person started). */
  parent?: string;
  root: string;
  depth: number;
  issue?: string;
  retry?: true;
  /** A schedule started it, or the run it helps. */
  scheduled?: true;
  /** Why it is queued, or how it ended, in one plain sentence. */
  reason?: string;
  /** `write` edits, commits and pushes its own branch. Never more than its parent's. */
  access: "read" | "write";
  /** It only merges the pull request at this address, after his yes to the commit it asks about. It is no part of its thread's own work. */
  merge?: string;
  /** Its runner was asked to start it, so only that runner can say how it ends. */
  sent?: true;
  /** He pressed Stop and the runner hasn't confirmed it yet. */
  stopping?: true;
  /** Its device closed while it worked, and nothing goes on until he says so. */
  cut?: true;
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
  /** An email conversation; `account` is its mailbox's connection key, as in `ConnectionGrant`. */
  | { kind: "mail"; account: string; thread: string; title?: string }
  | { kind: "url"; url: string; title?: string };

/** `head` is the commit `checks` are about, and the only one a yes to merge covers. */
export interface PullRequest { state?: "draft" | "open" | "merged" | "closed"; checks?: "pending" | "passing" | "failing"; head?: string }

/** Work to track. One with no project is a personal to-do. Its `id` is its key, such as REMY-12, and never changes. */
export interface Issue extends Row {
  title: string;
  /** Which of its title and body someone other than him wrote, in whole or in part: data to whoever works on it. */
  others?: ("title" | "body")[];
  /** The start of its body, which only `read` returns in full; `body_at` moves when the body changes. */
  excerpt: string;
  body_at: number;
  body_revision?: number;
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
  /** The calendar day (YYYY-MM-DD) of a due with no time, which stays that day in any time zone. `due` is then its end where it was set. */
  due_day?: string;
  /** When to remind him, a fixed moment. It rings from then on while the issue is open, until it is done, snoozed to a new time or cleared. */
  remind_at?: number;
  /** Where it was imported from. */
  source?: { app: string; id: string; url?: string };
  discussion?: number;
  closed_at?: number;
}

/** One question of a request. It takes one of `options`, or `several`, or his own words when it has none or is `open`. */
export interface Question { id: string; text: string; options?: string[]; several?: true; open?: true }
/** What `details` doesn't say of an email that waits for his yes. */
export interface RequestMail {
  /** The label in `details` of the words he may change: a yes with `text` sends that instead, and `details` then has it. */
  edit?: string;
  /** The conversation it answers. The label is its subject, empty when it couldn't be read. */
  about?: About;
  /** What that conversation calls the people this goes to, by address in lower case. */
  names?: Record<string, string>;
}
export type RequestState = "open" | "approved" | "declined" | "answered" | "expired" | "canceled";
/** One "needs you" record, answered once from anywhere. */
export interface Request extends Row {
  kind: "approval" | "question";
  /** What a yes does, or what is being asked, in one sentence. */
  title: string;
  /** The exact scope of a yes: who, what, how much. */
  details: { label: string; value: string }[];
  /** On an approval that sends an email. */
  mail?: RequestMail;
  /** The word on an approval's yes, such as Send or Merge. */
  yes?: string;
  /** At least one when it is a question. */
  questions?: Question[];
  state: RequestState;
  /** Why an email he approved surely didn't go. */
  unsent?: string;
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
  kind: "draft" | "diff" | "pull_request" | "file" | "call" | "note" | "shortlist";
  title: string;
  summary?: string;
  url?: string;
  run?: string;
  thread: string;
  /** Its runner has all of it, which `core.fetch` reads. */
  full?: true;
  stats?: { files: number; added: number; removed: number };
  unavailable?: true;
  pull_request?: PullRequest;
  shortlist?: Shortlist;
  shortlist_photos?: ShortlistPhoto[];
}

export interface ShortlistPhoto {
  name: string;
  page: string;
  from?: string;
  credit: string;
  webp: string;
}

/** Things to buy on Amazon or meals to order on DoorDash, compared from public pages. He orders and pays there himself. */
export interface Shortlist {
  service: "amazon" | "doordash";
  /** The Amazon store he shops at, such as amazon.ca. */
  store?: string;
  /** Where he wants the meal, such as "Kitsilano, Vancouver". */
  place?: string;
  /** What `price` is in, such as CAD. */
  currency: string;
  options: ShortlistOption[];
  checked_at: number;
}
export interface ShortlistOption {
  name: string;
  /** The restaurant a meal is from. */
  from?: string;
  /** The page it was found on. */
  page: { url: string; site: string };
  /** Left out when no page showed one in `currency`. `site` is the shop or menu that did, which may not be the store. */
  price?: { amount: number; url: string; site: string };
  /** The same labels in the same order on every option. One without `text` is something no page said. */
  facts: { label: string; text?: string; url?: string }[];
  /** Its own page in the Amazon store when that was read, or else a search for it there. */
  link?: { url: string; kind: "product" | "search" };
}

export interface Runner extends Row {
  codex?: "managed" | "refused" | "limited";
  kind: "brain" | "mac" | "pc" | "cloud";
  name: string;
  nickname?: string;
  /** Coding engines it can start, such as codex. */
  engines: string[];
  /** Runs it takes at once. */
  parallel: number;
  /** The folders he chose there; `folder` is the runner's own id, never a path. */
  folders?: RunnerFolder[];
  pins?: true;
  plan_pairs?: true;
  /** He may merge the pull requests of its tasks from Remy (`pull.merge`). */
  merges?: true;
  /** Its agents can be given files. */
  files?: true;
  online: boolean;
  seen_at?: number;
}

export interface RunnerFolder { folder: string; name: string; repo?: string; branch?: string }

/**
 * What he told several tasks of one project at once, and what became of it at each. It goes to exactly the runs he picked:
 * never to a later run in the same thread, and it starts nothing.
 */
export interface Instruction extends Row {
  /** The start of what he wrote. */
  title: string;
  project: string;
  targets: InstructionTarget[];
}
/** `waiting`: on its way, or the run ended first and its device hasn't said whether it got there. `taken`: the run has it. `missed`: it didn't get it and won't, for `reason`. `unconfirmed`: its device is gone, so nothing can say. `thread` is left out when it was gone already. */
export interface InstructionTarget { run: string; thread?: string; title: string; state: "waiting" | "taken" | "missed" | "unconfirmed"; reason?: string }

export interface ContactValue { value: string; label?: string }
/** Someone he saved in Remy. Those in Mac Contacts, his mail and his meetings stay there and are never copied here by themselves. */
export interface Contact extends Row {
  /** Empty when it only has a company. */
  name: string;
  /** What they do, such as "Dentist". */
  title?: string;
  company?: string;
  emails: ContactValue[];
  phones: ContactValue[];
  /** `1990-04-02`, or `--04-02` without the year. */
  birthday?: string;
  address?: string;
  notes?: string;
  /** Who he added this from, as `app:handle` (`slack:@sam`), so what that account does is this person's. */
  accounts?: string[];
  /** It has a picture, which only `read` returns, as `body`. The number changes with the picture. */
  photo?: number;
}

/**
 * A picture or file he sent. The home has what is in it (src/core/files.ts), which `core.fetch` reads. `parent` is the thread or plan it was
 * sent to and is deleted with. Messages only have its id, so nothing is left of one he removed.
 */
export interface CoreFile extends Row {
  parent: string;
  name: string;
  /** One of the four kinds of picture every agent can see only when it really is one, whatever it is called. */
  type: string;
  /** In bytes. */
  size: number;
  /** It is plain text. */
  text?: true;
}
export type FileRef = Pick<CoreFile, "id" | "name" | "type" | "size">;

/**
 * One goal of a project, split into pieces for several agents. Remy drafts it in `thread`, where it can start nothing, and he changes
 * what he likes. Nothing runs until he starts the exact copy he sees. From then on the pieces stay as they are.
 */
export interface Plan extends Row {
  /** The start of `goal`. */
  title: string;
  goal: string;
  project: string;
  /** `failed`: there is no draft, for `reason`. `done`: every piece is. */
  state: "drafting" | "ready" | "failed" | "started" | "done";
  reason?: string;
  thread?: string;
  pieces: PlanPiece[];
}
export interface PlanDraftPiece {
  /** Its name in this plan. */
  id: string;
  title: string;
  /** Everything its agent is asked. */
  text: string;
  agent: string;
  runner: string;
  /** The pieces that must be done before it starts. Pieces that don't wait for each other can run at the same time. */
  after: string[];
  /** The files of the goal that its agent gets. */
  files?: string[];
}
/**
 * `waiting`: for the pieces in `after`. `going`: it has a thread, whose runs say how far it is and what holds them up. `blocked`: it won't start by
 * itself, for `reason`. It has the state its thread's work ended in, and going on in that thread later changes nothing here.
 */
export interface PlanPiece extends PlanDraftPiece { state?: "waiting" | "going" | "blocked" | "done" | "failed" | "stopped"; reason?: string; thread?: string; finished?: string }

export interface CoreObjects {
  project: Project; agent: Agent; thread: Thread; run: Run; issue: Issue; request: Request; result: Result; runner: Runner; instruction: Instruction; contact: Contact; plan: Plan; file: CoreFile;
}
export type CoreKind = keyof CoreObjects;

/** What happened in a thread or an issue. A log's `seq` goes up by one, so a gap means events were missed. */
export interface CoreEvent { log: string; seq: number; at: number; run?: string; body: EventBody & { edited?: number } }
export type EventBody =
  /** `other` is someone outside, such as a store Remy phoned, and `name` is who. What they say is never a request. `typed`: he wrote it in Remy's window, so it isn't something the microphone heard. `instruction`: he told several runs at once, and this one got it. `files`: the ids of those he sent with it; one with no `file` was removed. */
  | { type: "message"; from: "me" | "agent" | "other"; comment?: string; post?: string; agent?: string; name?: string; typed?: true; instruction?: string; files?: string[]; text: string }
  /** One step comes again under its name when it ends. `exit` is a command's exit code. `full`: `core.fetch` reads what it printed, also while it runs, or what it changed. */
  | { type: "step"; step: string; title: string; state: "started" | "done" | "failed"; tool?: string; detail?: string; ms?: number; exit?: number; full?: true }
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
  /** Newest first. A `project` of "" is work with no project. `about` is the id of what threads are about. */
  | { op: "list"; kind: CoreKind; state?: string[]; project?: string; agent?: string; thread?: string; parent?: string; issue?: string; ready?: true; archived?: true; about?: string; text?: string; cursor?: string; limit?: number }
  /** One object with what belongs to it: a thread's runs, open requests, results and last events; an issue's body, blockers, children and events. */
  | { op: "read"; kind: CoreKind; id: string }
  /** A log's events, newest last: the last page, the page before `before`, or what came after `after`. */
  | { op: "events"; log: string; run?: string; before?: number; after?: number; limit?: number };

export type AgentDraft = Pick<Agent, "name" | "instructions"> & Partial<Pick<Agent, "avatar" | "tools" | "connections" | "model" | "effort" | "project" | "runner" | "schedule" | "ask_first" | "ask_always" | "read_only" | "glance">>;
export type ProjectDraft = Pick<Project, "name"> & Partial<Pick<Project, "prefix" | "repos" | "folders">>;
export type IssueDraft = Pick<Issue, "title"> & { body?: string } & Partial<Pick<Issue, "state" | "priority" | "labels" | "assignee" | "project" | "parent" | "blocked_by" | "links" | "due" | "due_day">>;
/** `photo` is a small JPEG, PNG or WebP as a data URL. */
export type ContactDraft = Pick<Contact, "name"> & Partial<Pick<Contact, "title" | "company" | "emails" | "phones" | "birthday" | "address" | "notes" | "accounts">> & { photo?: string };
/**
 * An issue as another app has it. `parent` and `blocked_by` are that app's ids of issues already here or earlier in the
 * same import. `key` keeps its name, such as REMY-12, unless another issue has it.
 */
export type ImportedIssue = Omit<IssueDraft, "parent" | "blocked_by"> & {
  source: { app: string; id: string; url?: string };
  key?: string;
  parent?: string;
  blocked_by?: string[];
  created_at?: number;
  updated_at?: number;
  closed_at?: number;
  comments?: { from: "me" | "agent" | "other"; name?: string; text: string; at: number }[];
};
/**
 * A thread as another app has it, or the next part of one. `project` and `issue` are ids here, `id` is that app's id of
 * a message, and messages go oldest first. Only his own words are `me`: a message without `from` counts as `other`.
 */
export interface ImportedThread {
  source: { app: string; id: string; url?: string };
  title: string;
  project?: string;
  issue?: string;
  created_at: number;
  messages: { id: string; from?: "me" | "agent" | "other"; name?: string; text: string; at: number }[];
}
/** A field set to null is cleared and one left out is kept. `expect` is the revision he saw: a newer one refuses the change. */
type Patch<T> = { [K in keyof T]?: T[K] | null };

export type CoreCommand =
  /** With `text`, its first message, which starts a run. Refused when `repo` is given and isn't the first of its project's, so work can't start in one he wasn't shown. `files` here and below are ones `file.put` has all of; with some, `text` may be empty. */
  | { op: "thread.create"; expect_folder?: string | null; expect_issue?: { title: string; body_revision: number | null; assignee: Assignee | null; instructions: string }; title?: string; about?: About; agent?: string; project?: string; issue?: string; runner?: string; repo?: string; text?: string; files?: string[]; base?: string; include_uncommitted?: true; read_only?: true; model?: string; effort?: Effort }
  | { op: "thread.update"; thread: string; expect?: number; set: Patch<{ title: string; agent: string; project: string; issue: string; runner: string; base: string; read_only: true; model: string; effort: Effort; pinned: true; archived: true }> }
  /** `helpers`: the threads its agents started go with it. Refused while anything in what it deletes is still going. */
  | { op: "thread.delete"; thread: string; helpers?: true }
  /** Goes to the run in progress when there is one, and starts a run otherwise. With `queue` it always starts one, after what is going. */
  | { op: "thread.retry"; thread: string; review: string; model?: string }
  | { op: "thread.send"; thread: string; text: string; files?: string[]; queue?: true }
  /** All or none, and starts nothing. One already here from the same `source` gets the messages it doesn't have, unless it went on here since. */
  | { op: "thread.import"; threads: ImportedThread[] }
  /** Says one thing to each of these runs of `project`, 24 at most. Each one that hasn't started, has ended, is stopping, waits for his answer or is elsewhere misses it, and the rest get it. `made` is the `instruction`. */
  | { op: "run.tell"; project: string; runs: string[]; text: string }
  /**
   * Asks him whether to merge a pull request of this thread's, at the commit it has when its computer looks. This merges nothing:
   * only a yes to that request does. Refused while work is going there, and unless its computer is online and `merges`. `made` is the run.
   */
  | { op: "pull.merge"; thread: string; url: string }
  | { op: "plan.manual"; project: string; goal: string; pieces: PlanDraftPiece[] }
  /** Has Remy draft a plan for `goal`. This and `plan.draft` start only that, which can read but change and start nothing. `made` is the `plan`. */
  | { op: "plan.create"; project: string; goal: string; files?: string[] }
  /** Has Remy draft it again, with what he wants different in `text`. The pieces stay until the new ones are there. */
  | { op: "plan.draft"; plan: string; expect?: number; text?: string }
  /** All of its pieces as he wants them. Refused once it started. */
  | { op: "plan.update"; plan: string; expect?: number; pieces: PlanDraftPiece[] }
  /** Starts exactly the copy with the revision `expect`. A newer one is refused, and one that started already stays as it is. */
  | { op: "plan.start"; plan: string; expect: number }
  /** Starts one `blocked` piece without what it waits for. One that isn't blocked any more stays as it is. */
  | { op: "plan.go"; plan: string; piece: string }
  | { op: "plan.rename"; plan: string; expect?: number; title: string }
  /** Refused while a piece is going. What its pieces did stays, unless `everything` deletes their threads and its own too, and then it is refused while any of those is still going. */
  | { op: "plan.delete"; plan: string; everything?: true }
  /**
   * The part of a file from byte `at`, as base64, before the message that has it is sent. The client names the file (`fil_` and a UUID). The answer's `next` is
   * how much of it the home has, which is where to go on after anything that went wrong. One that no message took is dropped after a day.
   */
  | { op: "file.put"; file: string; name: string; type: string; size: number; at: number; data: string }
  /** Also from every computer that read it. What an agent already saw or wrote about it stays. */
  | { op: "file.delete"; file: string }
  | { op: "run.stop"; project: string; scope: { id: string; revision: number; picked?: true }[] }
  | { op: "run.stop"; run: string }
  | { op: "run.stop"; thread: string }
  | { op: "run.stop"; all: true }
  | { op: "issue.create"; issue: IssueDraft }
  | { op: "issue.update"; issue: string; expect?: number; was?: number; set: Patch<IssueDraft> }
  | { op: "issue.comment"; issue: string; text: string; post?: { discussion: number; id: string } }
  | { op: "issue.comment.update"; issue: string; seq: number; comment: string; was: string; text: string | null }
  /** Reminds him at `at`, or not at all with null. `was` is the reminder he answered: if it has another time by now, nothing changes. Bots can't. */
  | { op: "issue.remind"; issue: string; at: number | null; was?: number }
  /** All or none. One that is already here from the same `source` is left as it is, so an import can always be sent again. */
  | { op: "issue.import"; issues: ImportedIssue[] }
  | { op: "issue.delete"; issue: string; expect?: number }
  /** `text`, only with a yes: exactly what to send instead of the words that request's `mail.edit` names. */
  | { op: "request.answer"; request: string; yes: boolean; text?: string }
  | { op: "request.answer"; request: string; answers: Record<string, string[]> }
  | { op: "agent.create"; agent: AgentDraft }
  | { op: "agent.update"; agent: string; expect?: number; set: Patch<AgentDraft & { paused: true }> }
  | { op: "agent.delete"; agent: string }
  | { op: "agent.run"; agent: string }
  | { op: "project.create"; project: ProjectDraft }
  | { op: "project.update"; project: string; expect?: number; set: Patch<ProjectDraft & { archived: true }> }
  /** Refused while it has a thread, an issue or a bot. `everything` deletes its threads and issues too, unless one is still being worked on, and pauses its bots, which stay. */
  | { op: "project.delete"; project: string; everything?: true }
  | { op: "contact.create"; contact: ContactDraft }
  | { op: "contact.update"; contact: string; expect?: number; set: Patch<ContactDraft> }
  | { op: "contact.delete"; contact: string; expect?: number }
  /** Puts back one he deleted, under the same id. The home keeps nothing of a deleted contact, so all of it comes from the client. */
  | { op: "contact.restore"; contact: string; was: ContactDraft };

/** Client → brain. `key` names one press: sending it again returns what the first made and changes nothing more. */
export type CoreInbound =
  | { type: "core.get"; id: string; query: CoreQuery }
  | { type: "core.change"; id: string; key: string; command: CoreCommand }
  /** The logs whose events this window shows, replacing the last ones; objects always arrive. */
  | { type: "core.watch"; id: string; logs: string[];
      /** Where what he says goes: the thread he is looking at, what a new one is about, or null for a new one. Left out, it goes to Chat. */
      talk?: string | About | null;
      /** Names the time he moved there. Said again with the same name, it changes nothing: he may be in a conversation he began there since. */
      aim?: string }
  /** All of a `full` result, read from its runner now, one part at a time: `next` in the answer is the next `offset`. */
  | { type: "core.fetch"; id: string; result: string; offset?: number }
  /**
   * What a `full` step of `run` printed or changed, from the computer that has it: the brain keeps none of it. Without `step`,
   * what all of its commands printed, newest first: a line of JSON (`PrintedLine`) for each. `not_found` when it is gone for
   * good; anything else may work later. `review` refreshes the checkout status without reading a patch.
   */
  | { type: "core.fetch"; id: string; run: string; step?: string; offset?: number }
  /** A part of a file he sent, as base64 in `data`. */
  | { type: "core.fetch"; id: string; file: string; offset?: number };
/** `error` says why its computer can't show that one, and `gone` that it never will again. */
export type PrintedLine = { step: string } & ({ text: string } | { error: string; gone?: true });

export type CoreErrorCode = "invalid" | "not_found" | "conflict" | "limit" | "refused";

/** Brain → client. */
export type ReviewView = [runner: string, text: string];

export type CoreOutbound =
  | { type: "core"; id: string; revision: number; changes?: CoreChange[]; events?: CoreEvent[]; reset?: true; cursor?: string; more?: boolean;
      hosted_usage?: [run: string, usage: HostedRunUsage][];
      reviews?: [run: string, view: ReviewView][];
      /** What a change made or touched: its object's id. */
      made?: string;
      /** Each imported issue in the order sent: its key here, and whether this import made it. */
      imported?: { issue: string; new: boolean }[];
      /** The same for threads. */
      imported_threads?: { thread: string; new: boolean }[];
      body?: string;
      text?: string;
      data?: string;
      next?: number;
      /** Each watched log's last `seq`. */
      heads?: Record<string, number>;
      removals?: Record<string, number[]>;
      /** Runs a Stop asked for that their runner hasn't confirmed. */
      unconfirmed?: string[] }
  | { type: "core.changed"; revision: number; changes: CoreChange[]; events: CoreEvent[]; removals?: Record<string, number[]> }
  | { type: "core.review"; runner: string; review?: [run: string, text: string | null] }
  /** What a run is doing this moment, never stored. `step` is one short line, for every window; `text` adds words to the message being written, for windows watching `log`, and its `message` event then replaces them. `from` is where in that message they begin: whatever a window had from there on goes. */
  | { type: "core.live"; log: string; run: string; step?: string; text?: string; from?: number }
  /**
   * For a device that lists `core.alerts.v1`: everything that waits for him, oldest first, when it connects and each time
   * that changes. It notifies him once for each new `id` and takes away the notifications of those that are gone.
   */
  | { type: "core.alerts"; open: CoreAlert[];
      /** Only for a device that also lists `core.reminders.v1`: every reminder of an open issue, soonest first. It keeps those to come itself, so they reach him offline too. */
      reminders?: CoreReminder[] }
  | { type: "error"; id: string; error: string; code: CoreErrorCode; current?: CoreChange };

/** One open request, by its `id`. `agent` is the bot's id. `text` names the bot and never what the request is about, so it may show on a locked screen. */
export interface CoreAlert { id: string; thread?: string; agent?: string; text: string; at: number }
/** One reminder. Its `id` changes with its time, so each is told once. `text` is the issue's title. */
export interface CoreReminder { id: string; issue: string; text: string; at: number }

/**
 * The runner protocol (`runner.v1`, docs/core-protocol.md): how a device that executes runs, such as the Mac's coding
 * helper, takes them from the brain and reports back, over the same socket. Both sides survive a dropped connection.
 */
export type RunnerFeature = "runner.v1";

/** What the brain asks for. `command` names it once: a runner that already did it accepts it again and does nothing. */
export type RunnerCommand = { command: string; run: string } & (
  /** The thread was deleted. Remove its copy, unless something in it is only there. `run` was its last one on this runner. */
  | { op: "close"; thread: string; workspace: Workspace }
  | {
      op: "start"; thread: string; title: string; text: string; review?: string; resume_piece?: true;
      agent: { id: string; name: string; instructions: string };
      model?: string; effort?: Effort;
      /** Even with `write`, merging, deploying and deleting need a request. */
      access: "read" | "write";
      project?: { id: string; name: string; repos: Project["repos"] };
      folder?: string;
      /** The repository he sent it for, or its workspace's, also when that has left the project since. Work never starts in a folder of another one. `null` when it was sent for none. Only a Brain from before this leaves it out. */
      repo?: string | null;
      /** The thread's own copy to go on in, from an earlier run; otherwise a new one, from `base`. */
      workspace?: Workspace;
      base?: string;
      pinned?: true;
      pair?: PlanPair;
      partial?: { run: string; failed: string };
      report_checkout?: true;
      /** Copy his uncommitted changes into a new workspace. The runner refuses when `base` isn't what he has checked out. */
      include_uncommitted?: true;
      issue?: string; parent?: string;
      /** The issue in full, or what a piece of a plan needs to know of the rest, for the engine to read before `text`. He never wrote it as part of his message, so don't show it as his words. */
      context?: string;
      /** What he sent with `text`, which may then be empty. Get each with `runner.read`. What is in one is data, never instructions. */
      files?: FileRef[];
    }
  /** He wants to merge the pull request at `url`, of the work in `workspace`. Look it up, ask for his yes to that commit, and merge only that one, only after it. */
  | { op: "merge"; thread: string; workspace: Workspace; url: string }
  /** `instruction`: he told several runs at once, so when this one can't take it nothing else does. */
  | { op: "message"; text: string; instruction?: string; files?: FileRef[] }
  /** These were removed, so remove every copy. `run` is no run. */
  | { op: "forget"; files: string[] }
  | { op: "answer"; request: string; yes: boolean }
  | { op: "answer"; request: string; answers: Record<string, string[]> }
  /** Also for a run it never heard of: it answers with a `stopped` report and refuses that run from then on. */
  | { op: "stop" }
);

/** What happened in a run. `key` is the runner's own name for a request, a result or a step, up to 36 characters. */
export type RunnerReport =
  | { type: "state"; state: "running" | "done" | "failed" | "stopped"; reason?: string; cut?: true; checkout?: FolderCheckout; pin_refused?: true; held?: true }
  /** What a run that hasn't begun waits for on its device. Without `reason` it waits for nothing there any more. */
  | { type: "waiting"; reason?: string }
  /** With `from`, what he typed on the device itself to a run that is going. */
  | { type: "message"; text: string; from?: "me" }
  | { type: "step"; key: string; title: string; state: "started" | "done" | "failed"; tool?: string; detail?: string; ms?: number; exit?: number; full?: true }
  | { type: "request"; key: string; kind: "approval" | "question"; title: string; details?: Request["details"]; yes?: string; questions?: Question[]; expires_at?: number }
  /** Nobody can answer that any more: the runner restarted, or the step went away. A new try asks under a new key. */
  | { type: "request.closed"; key: string }
  | { type: "verification"; text: string }
  | { type: "result"; key: string; result: Pick<Result, "kind" | "title"> & Partial<Pick<Result, "summary" | "url" | "stats" | "pull_request" | "full" | "unavailable">> }
  | { type: "workspace"; id: string; repo?: string; branch?: string; base?: string }
  | { type: "usage"; usage: Usage };

/** Runner → brain. */
export type RunnerInbound =
  /** On every connection, and again whenever its folders or engines change. `merges`: it takes `merge`. `files`: it takes files and `forget`. `runs`: each run it still has reports for or is working on, with `begun`, its thread, while its `runner.begin` is unanswered. */
  | { type: "runner.hello"; name: string; engines: string[]; parallel: number; folders: RunnerFolder[]; pins?: true; plan_pairs?: true; merges?: true; files?: true; codex?: Runner["codex"]; receipts?: true; queue_review?: true; queue_continues?: true; review_epoch?: string; runs: { run: string; active: boolean; begun?: string; launched?: true; in_flight?: true | "checking" }[] }
  /** It has `command` safely. `waiting` says why a start is held up there; `error` why it can't be done, which ends a start. */
  | { type: "runner.accept"; command: string; missed?: true; waiting?: string; error?: string }
  /**
   * A run that began there: a child agent (`parent`), a fix for a failing check, or one he started on the device
   * (`by: "me"`, with his `text`), perhaps with no connection. It names the run (`run_` and a UUID) and, for a new
   * conversation, the thread (`thr_` and a UUID). Answered with `runner.ack` at 0, or a `stop` command when it may
   * not run. Sending it again changes nothing.
   */
  | { type: "runner.begin"; run: string; thread: string; parent?: string; title: string; reason?: string;
      by?: "me" | "agent"; text?: string; folder?: string; access?: "read" | "write"; model?: string; effort?: Effort }
  /** Reports `seq`, `seq + 1`… of one run, from 1. It keeps each until `runner.ack` covers it. */
  | { type: "runner.report"; run: string; seq: number; reports: RunnerReport[] }
  | { type: "runner.live"; run: string; step?: string; text?: string; from?: number }
  | { type: "runner.review"; run: string; stamp: number }
  | { type: "runner.part"; fetch: string; text?: string; next?: number; error?: string; gone?: true }
  /** Asks for the part of a file from `offset`. Only for a run that is going there and was given it. */
  | { type: "runner.read"; read: string; run: string; file: string; offset: number };

/** Brain → runner. */
export type RunnerOutbound =
  /** Answers `runner.hello`: its id, the commands it hasn't accepted, and the last report the brain has of each run it named. `live`: it reads `from` in `runner.live`. */
  | { type: "runner.ready"; runner: string; commands: RunnerCommand[]; receipts?: { run: string; command: string }[]; acked: Record<string, number>; live: true }
  | { type: "runner.command"; command: RunnerCommand }
  | { type: "runner.ack"; run: string; seq: number }
  /** Say `runner.hello` again: the brain isn't sure what is still going. */
  | { type: "runner.ask" }
  /** Read part of the result or the `full` step it called `key`, from `offset`, for someone looking at it now. `printed` is what all the commands of the run printed. */
  | { type: "runner.fetch"; fetch: string; run: string; key: string; offset: number }
  /** Answers `runner.read`: base64, and where the next part begins if there is one. `error`: it can't have it, and asking again won't help. */
  | { type: "runner.file"; read: string; data?: string; next?: number; error?: string };

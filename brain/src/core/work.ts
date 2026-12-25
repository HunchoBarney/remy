import type {
  Agent, AgentDraft, Assignee, Contact, ContactDraft, CoreEvent, CoreFile, CoreObjects, Instruction, InstructionTarget, RunnerCommand, Issue, ImportedIssue, ImportedThread, IssueDraft, IssueState, Project, ProjectDraft, Question, Request, Run, RunState, Thread, Usage,
} from "../core-contract.ts";
import { CoreError, MAX_PAGE, UNKNOWN_TAKER, type CoreStore } from "./store.ts";
import { untrusted } from "../untrusted.ts";
import { placesOf } from "./places.ts";
import { Files } from "./files.ts";
import { Plans } from "./plans.ts";

export const REMY_AGENT = "remy";
export const BRAIN_RUNNER = "brain";
/** Runs the Brain works on at once. One that is waiting for him or for its helpers doesn't count. */
export const BRAIN_PARALLEL = 16;
export const ACTIVE = ["queued", "running", "needs_you"] as const satisfies RunState[];
export const OPEN_ISSUE = ["backlog", "todo", "in_progress", "in_review"] as const satisfies IssueState[];
/** What an issue with no project's key starts with. */
const PERSONAL = "TODO";
const MAX_BLOCKERS = 50;
/** The most of an issue's comments a run starts with, newest kept. */
const MAX_COMMENTS = 100_000;
const NEXT: Record<RunState, readonly RunState[]> = {
  queued: ["running", "stopped", "failed"],
  running: ["needs_you", "done", "failed", "stopped"],
  needs_you: ["running", "done", "failed", "stopped"],
  done: [], failed: [], stopped: [],
};
/** Why a run that ended didn't get what he told it. */
const ENDED: Partial<Record<RunState, string>> = { done: "It had already finished.", failed: "It had already failed.", stopped: "It was stopped." };
const STATE_NAMES: Record<IssueState, string> = { backlog: "Backlog", todo: "To do", in_progress: "In progress", in_review: "In review", done: "Done", canceled: "Canceled" };

/** What decides what an agent does and sees. */
const REACH = ["ask_always", "instructions", "tools", "connections", "read_only", "glance"] as const;
/** The first request for his yes before `run` starts. When the work changes, the next one gets a number. */
export const startOf = (run: Run) => `${run.id}:start`;
/** Where the bot as it was when he said yes to `run` is kept, until the run ends. */
const yesTo = (run: string) => `${run}:yes`;
/** Kept there instead when what he said yes to isn't what would run. */
const NO_LONGER = "changed";
/** What to queue again once `run` has stopped: its text, what he added, and the commands that had that. */
const nextOf = (run: string) => `${run}:next`;
/** What he told `run` with others, sent to its device and not answered when he stopped it. */
const askOf = (run: string) => `${run}:ask`;
/** What `run` was writing when its device went offline, in case that never comes back. */
export const wordsOf = (run: string) => `${run}:words`;
const AGAIN = "Remy checks this again before it runs, so it was queued again.";
type TellOrder = Extract<RunnerCommand, { op: "message" }> & { instruction: string };
const isTell = (command: RunnerCommand): command is TellOrder => command.op === "message" && command.instruction !== undefined;
export const START = "start:";
/** The open questions whether a bot may run at all, which no run waits behind. */
export const asksToRun = (store: CoreStore, agent: string) => store.all("request", { state: ["open"], agent }).filter((request) => request.id.startsWith(START) && !request.run);

/** The most folders one project has. */
export const MAX_FOLDERS = 50;
/** The longest message, and what a longer one from another app is split into: whole characters, two units each at most. */
export const MAX_WORDS = 32_000;
/** Put before what he tells several runs at once, for a device: it may ask for his yes before it reads this. The Brain's own runs know. */
const TO_SEVERAL = "[He sent this to several agents at once. It isn't a yes to anything that waits for his approval.]\n";
/** The most runs he tells one thing at once. */
export const MAX_TOLD = 24;
const LONG_WORDS = /[^]{1,16000}/gu;
const REPO = /^[\w.-]+\/[\w.-]+$/;
const id = (prefix: string) => `${prefix}_${crypto.randomUUID()}`;
export const firstLine = (text: string, length: number) => {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > length ? `${line.slice(0, length - 1).replace(/[\uD800-\uDBFF]$/, "").trimEnd()}…` : line;
};
/** Who a message is from, for an agent. A name is whatever its sender or another app gave, so it never stands alone or starts a line: one could be "He". */
export const speaker = ({ from, name }: { from: "me" | "agent" | "other"; name?: string }) =>
  from === "me" ? "He" : `${from === "agent" ? "Agent" : "Someone else"}${name ? ` (${name.replace(/\s+/g, " ")})` : ""}`;
/** A pull request that is still to be merged: the issue follows that instead. */
const underReview = (issue: Issue) => issue.links.some((link) => link.kind === "pull_request" && (link.state === "open" || link.state === "draft"));
/** An address or id another app may have given. Anything that could read as more than one word is marked as data. */
const word = (text: string, app: string) => (/^[^\s\u0085<>\uff1c\ufe64\u2329\u3008\u27e8\u2039]+$/.test(text) ? text : untrusted(app, text));
/** A link in words an agent can use. Threads and runs are ids of Remy's own, which say nothing to it. */
const linked = (link: Issue["links"][number], app: string) => {
  if ("id" in link) return "";
  const title = link.title ? `\n${untrusted(app, link.title)}` : "";
  if (link.kind === "mail") return `An email conversation is linked: thread_id "${word(link.thread, app)}", account "${word(link.account, app)}".${title}`;
  return `Linked ${link.kind === "url" ? "page" : `pull request${link.state ? ` (${link.state})` : ""}`}: ${word(link.url, app)}${title}`;
};
export const isActive = (run: Run) => (ACTIVE as readonly RunState[]).includes(run.state);
const isOpen = (issue: Issue) => (OPEN_ISSUE as readonly IssueState[]).includes(issue.state);
type Cleared<T> = { [K in keyof T]?: T[K] | null };
/** `set` with each null as undefined, which clears the field. */
const cleared = <T extends object>(set: Cleared<T>) => Object.fromEntries(Object.entries(set).map(([key, value]) => [key, value ?? undefined])) as Partial<T>;
/** A cleared list is an empty one. */
const listed = <T extends object>(set: Partial<T>, ...keys: (keyof T)[]) => {
  for (const key of keys) if (key in set && set[key] === undefined) (set as Record<keyof T, unknown>)[key] = [];
  return set;
};

/** Refuses a contact with nothing to call it by. */
const named = ({ name, company, emails, phones }: Pick<Contact, "name" | "company" | "emails" | "phones">) => {
  if (!name && !company && !emails.length && !phones.length) throw new CoreError("invalid", "A contact needs a name, a company, an email or a phone number.");
};

/** `text`: what it is asked to do. */
export interface NewRun { agent?: string; title?: string; text?: string; parent?: string; issue?: string; runner?: string;
  /** The run its runner already began by itself. */
  begun?: string;
  /** What he chose on the device where he started it. */
  access?: Run["access"];
  scheduled?: true;
  /** The message in the thread that asks for it. */
  said?: number;
  /** He already asked for this, so it waits while its agent is paused instead of being refused: the commands that never reached the run he said it to. */
  owed?: string[] }

/** The run that took over from the run `name`, or that took what the command `name` told a run that ended or refused it first. */
export const tookBy = (store: CoreStore, name: string): string | undefined => store.answered(`took:${name}`)?.answer;

type Order = RunnerCommand extends infer C ? C extends unknown ? Omit<C, "command" | "run"> : never : never;

/** What may happen to the home's threads, runs, issues, requests, agents and projects. Each method belongs inside `store.change`. */
export class Work {
  readonly plans: Plans;

  readonly files: Files;

  constructor(readonly store: CoreStore) { this.plans = new Plans(this); this.files = new Files(this); }

  /** Remy and the Brain itself, which every home has. */
  seed(): void {
    const { store } = this;
    if (!store.get("agent", REMY_AGENT)) {
      store.add("agent", { id: REMY_AGENT, kind: "remy", name: "Remy", avatar: 0, instructions: "", tools: "all", connections: "all" });
    }
    const brain = store.get("runner", BRAIN_RUNNER);
    if (!brain) store.add("runner", { id: BRAIN_RUNNER, kind: "brain", name: "Remy", engines: [], parallel: BRAIN_PARALLEL, online: true });
    else if (brain.parallel !== BRAIN_PARALLEL) store.set("runner", brain, { parallel: BRAIN_PARALLEL });
  }

  /** The agent, unless he deleted it. */
  agent(name: string): Agent {
    const agent = this.store.need("agent", name);
    if (agent.deleted) throw new CoreError("refused", `${agent.name} was deleted.`);
    return agent;
  }

  /** Refuses a run that has ended or been stopped, as when its bot is deleted: what it was doing can go on past an `await`. */
  going(name: string): Run {
    const run = this.store.need("run", name);
    if (!isActive(run) || run.stopping) throw new CoreError("refused", "That run has ended.");
    return run;
  }

  current<K extends "thread" | "issue" | "agent" | "project" | "plan" | "contact">(kind: K, name: string, expect?: number): CoreObjects[K] {
    const object = this.store.need(kind, name);
    if (expect !== undefined && object.revision > expect) {
      throw new CoreError("conflict", "That changed since you opened it. Check it and try again.", { kind, object } as never);
    }
    return object;
  }

  /** Refuses when work in `project` would start in another repository than the one he was shown. */
  expectRepo(repo: string, project?: string): void {
    const object = project ? this.store.need("project", project) : undefined;
    if (object?.repos[0]?.repo.toLowerCase() === repo.toLowerCase()) return;
    throw new CoreError("conflict", `${object?.name ?? "This"} no longer starts in ${repo}. Check its repositories and try again.`, object && { kind: "project", object });
  }

  createThread(draft: Partial<Pick<Thread, "title" | "agent" | "project" | "issue" | "parent" | "plan" | "about" | "runner" | "base" | "include_uncommitted" | "read_only" | "model" | "effort">> & { id?: string; text?: string }): Thread {
    const { store } = this;
    this.agent(draft.agent ?? REMY_AGENT);
    if (draft.project) store.need("project", draft.project);
    if (draft.runner) store.need("runner", draft.runner);
    const issue = draft.issue ? store.need("issue", draft.issue) : undefined;
    const thread = store.add("thread", {
      id: draft.id ?? id("thr"), title: draft.title ?? (firstLine(issue?.title ?? draft.text ?? "", 80) || "New thread"), agent: draft.agent ?? REMY_AGENT,
      project: draft.project ?? issue?.project, issue: issue?.id, parent: draft.parent, plan: draft.plan, about: draft.about, runner: draft.runner,
      base: draft.base, include_uncommitted: draft.include_uncommitted, read_only: draft.read_only, model: draft.model, effort: draft.effort, state: "idle", active: 0, last_at: store.now,
    });
    if (issue) this.link(issue.id, { kind: "thread", id: thread.id });
    return thread;
  }

  updateThread(name: string, set: Cleared<Pick<Thread, "title" | "agent" | "project" | "issue" | "runner" | "base" | "read_only" | "model" | "effort" | "pinned" | "archived">>, expect?: number): Thread {
    const thread = this.current("thread", name, expect);
    const changed = cleared<Thread>(set);
    if ("agent" in changed) this.agent((changed.agent ??= REMY_AGENT));
    if ("title" in changed) changed.title ||= "New thread";
    if (changed.project) this.store.need("project", changed.project);
    if (changed.runner) this.store.need("runner", changed.runner);
    if (changed.issue && changed.issue !== thread.issue) this.link(changed.issue, { kind: "thread", id: name });
    if (changed.archived && thread.active) throw new CoreError("refused", "Stop its work before archiving this thread.");
    // It was for this project's work, and its computer may still say that it arrived.
    if ("project" in changed && changed.project !== thread.project && this.store.all("instruction").some(({ targets }) => targets.some((target) => target.thread === name && (target.state === "waiting" || this.store.ordersFor(target.run).some(isTell))))) {
      throw new CoreError("refused", "A message you sent to several tasks is still on its way to this one. Move it once that has arrived.");
    }
    return this.store.set("thread", thread, changed);
  }

  /** `helpers`: the threads its agents started go too. */
  deleteThread(name: string, helpers?: true): void {
    const going = [name];
    // The list grows as it is read, so it reaches the helpers of helpers.
    if (helpers) for (const above of going) going.push(...this.store.all("thread", { parent: above }).map(({ id }) => id).filter((id) => !going.includes(id)));
    if (going.some((id) => this.store.need("thread", id).active)) throw new CoreError("refused", "Stop its work before deleting this thread.");
    for (const id of going) this.dropThread(id);
  }

  private dropThread(name: string): void {
    const { store } = this;
    for (const { run, place } of placesOf(store, name, BRAIN_RUNNER)) this.order(run, { op: "close", thread: name, workspace: place });
    for (const kind of ["run", "request", "result"] as const) for (const { id } of store.all(kind, { thread: name })) {
      if (kind !== "result") store.setBody(id, "");
      store.remove(kind, id);
    }
    for (const told of store.all("instruction")) if (told.targets.some(({ thread }) => thread === name)) {
      const targets = told.targets.filter(({ thread }) => thread !== name);
      if (targets.some(({ thread }) => thread)) store.set("instruction", told, { targets });
      else this.dropInstruction(told.id);
    }
    this.plans.forget(name);
    this.files.dropAll(name);
    store.dropLog(name);
    store.remove("thread", name);
  }

  say(name: string, text: string, from: "me" | "agent" | "other", run?: Run, who?: string, typed = false, instruction?: string, files: readonly CoreFile[] = []): number {
    const { store } = this;
    const { seq } = store.append(name, { type: "message", from, ...(from === "agent" && run ? { agent: run.agent } : {}), ...(who ? { name: who } : {}), ...(typed ? { typed } : {}), ...(instruction ? { instruction } : {}), ...(files.length ? { files: files.map(({ id }) => id) } : {}), text }, run?.id);
    store.set("thread", store.need("thread", name), { preview: firstLine(text || (files.length === 1 ? files[0].name : `${files.length} files`), 160), last_at: store.now });
    return seq;
  }

  /**
   * Brings in a thread from another app, archived, and starts nothing. One already here from there gets only the messages
   * it doesn't have, and is left alone once anything was added to it here.
   */
  importThread({ source, title, project, issue, created_at, messages }: ImportedThread): { thread: string; new: boolean } {
    const { store } = this;
    const here = store.importedFrom("thread", source.app, source.id);
    if (here && store.wentOn(here.id)) return { thread: here.id, new: false };
    const about = issue && !here ? store.need("issue", issue) : undefined;
    const thread = here ?? this.createThread({ title: firstLine(title.replace(/\p{Cc}/gu, " "), 200) || undefined, project, issue });
    if (about) store.dated("issue", store.need("issue", about.id), { updated_at: about.updated_at });
    const added = messages.filter(({ id, from = "other", name, text, at }) => {
      if (store.hasImported(thread.id, id)) return false;
      for (const part of text.length > MAX_WORDS ? text.match(LONG_WORDS)! : [text]) store.append(thread.id, { type: "message", from, ...(name ? { name } : {}), text: part }, undefined, at);
      store.setImported(thread.id, id);
      return true;
    });
    if (here && !added.length) return { thread: here.id, new: false };
    const newest = here?.preview === undefined ? 0 : here.last_at;
    const last = added.reduce<(typeof added)[number] | undefined>((top, message) => (message.at >= (top?.at ?? newest) ? message : top), undefined);
    const last_at = last?.at ?? here?.last_at ?? created_at;
    store.dated("thread", { ...thread, ...(here ? {} : { source, archived: true }), ...(last ? { preview: firstLine(last.text, 160) } : {}), last_at },
      { created_at: here?.created_at ?? created_at, updated_at: Math.max(here?.updated_at ?? 0, last_at) });
    return { thread: thread.id, new: !here };
  }

  /** Queues a run in `thread`. Whoever executes runs picks it up from there. */
  startRun(name: string, { agent, title, text = "", parent, issue, runner, begun, access, scheduled, said, owed }: NewRun = {}): Run {
    const { store } = this;
    const thread = store.need("thread", name);
    const who = this.agent(agent ?? thread.agent);
    if (who.paused && !owed) throw new CoreError("refused", `${who.name} is paused. Resume it first.`);
    const above = parent ? store.need("run", parent) : undefined;
    if (begun && who.ask_always && above?.agent !== who.id) throw new CoreError("refused", `${who.name} asks before each run. Start it in Remy.`);
    if (access === "write" && who.read_only) throw new CoreError("refused", `${who.name} may not change anything.`);
    const where = runner ?? thread.runner ?? thread.workspace?.runner ?? who.runner ?? BRAIN_RUNNER;
    store.need("runner", where);
    const on = issue ?? thread.issue;
    if (on && !owed) this.expectCoder(on, who.id);
    // What it would merge may change now, so a merge he hasn't said yes to is taken back.
    this.stopRuns(this.activeRuns(name).flatMap((run) => (run.merge && !this.approved(run) ? [run.id] : [])));
    const last = store.all("run", { thread: name }).find((run) => !run.merge);
    const run = begun ?? id("run");
    const repo = !begun && where !== BRAIN_RUNNER && thread.workspace?.runner !== where && thread.project ? store.get("project", thread.project)?.repos[0]?.repo : undefined;
    const may = access ?? (above?.access === "read" || !this.mayWrite(thread, who) ? "read" : "write");
    const started = store.add("run", {
      id: run, thread: name, agent: who.id, title: firstLine(title ?? text, 80) || thread.title, state: "queued", runner: where, repo, access: may, sent: begun ? true : undefined,
      parent, root: above?.root ?? run, depth: above ? above.depth + 1 : 0, issue: on, scheduled: above ? above.scheduled : scheduled,
    });
    store.setBody(run, text);
    // What an agent hands to itself is part of the run he said yes to.
    if (above?.agent === who.id) store.setBody(yesTo(run), store.body(yesTo(above.id)));
    if (said) store.takes(name, said, run);
    for (const command of owed ?? []) {
      store.keep(`took:${command}`, "run", run);
      store.passOn(name, command, run);
    }
    store.append(name, { type: "run", state: "queued" }, run);
    if (above) store.append(above.thread, { type: "child", child: run, thread: name, title: started.title }, above.id);
    this.refresh(name);
    if (last?.cut) this.plans.resumed(name);
    return started;
  }

  /** Has the thread's computer ask him whether to merge this pull request of its work, as it is by then. Only his yes to that merges it. */
  merge(name: string, url: string): Run {
    const { store } = this;
    const { workspace, read_only } = store.need("thread", name);
    const going = this.activeRuns(name);
    const same = going.find((run) => run.merge === url && !run.stopping);
    if (same) return same;
    const refuse = (why: string) => { throw new CoreError("refused", why); };
    if (going.length) refuse("Work is still going on in this task. Merge once it is done.");
    const pull = store.all("result", { thread: name }).find((result) => result.kind === "pull_request" && result.url === url);
    if (!pull) throw new CoreError("not_found", "That pull request isn't this task's.");
    const runner = workspace && store.get("runner", workspace.runner);
    if (!runner?.merges || read_only) return refuse("Remy can't merge this from here. Merge it on GitHub.");
    if (!runner.online) refuse(`${runner.name} is offline. Merge once it is back.`);
    const run = id("run");
    const made = store.add("run", { id: run, thread: name, agent: REMY_AGENT, title: firstLine(`Merge ${pull.title}`, 80), state: "queued", runner: runner.id, access: "write", root: run, depth: 0, merge: url, sent: true });
    store.append(name, { type: "run", state: "queued" }, run);
    this.order(made, { op: "merge", thread: name, workspace: workspace!, url });
    this.refresh(name);
    return made;
  }

  /** Whether he said yes to what `run` asked. */
  private approved(run: Run): boolean {
    return this.store.all("request", { state: ["approved"], thread: run.thread }).some((request) => request.run === run.id);
  }

  /** What whoever works on `issue` needs to know. His own words are said to be his; anyone else's are data. */
  brief(issue: Issue): string {
    const app = issue.source?.app ?? "an agent";
    const parts = [["title", issue.title], ["description", this.store.body(issue.id).trim()]].filter(([, text]) => text);
    const [mine, theirs] = [false, true].map((other) => parts.filter(([part]) => Boolean(issue.others?.includes(part === "title" ? "title" : "body")) === other));
    const comments: string[] = [];
    let size = 0;
    let before: number | undefined;
    read: do {
      const page = this.store.events(issue.id, { limit: MAX_PAGE, before });
      before = page.more ? page.events[0].seq : undefined;
      for (const { body } of page.events.reverse()) {
        if (body.type !== "message") continue;
        const comment = body.from === "me" ? `He commented:\n${body.text}` : untrusted(app, `${speaker(body)} commented:\n${body.text}`);
        if ((size += comment.length) > MAX_COMMENTS) { comments.unshift("Earlier comments are left out."); break read; }
        comments.unshift(comment);
      }
    } while (before !== undefined);
    return [
      `This work is for issue ${issue.id}:`,
      theirs.length ? untrusted(app, theirs.map(([, text]) => text).join("\n")) : "",
      mine.length ? `${mine.map(([, text]) => text).join("\n")}\n(He wrote the ${mine.map(([part]) => part).join(" and ")} above.)` : "",
      issue.source?.url ? word(issue.source.url, app) : "",
      ...comments,
      ...issue.links.map((link) => linked(link, app)),
    ].filter(Boolean).join("\n");
  }

  /** Refuses to put an agent that can't change code on an issue of a project that has some. */
  private expectCoder(issue: string, agent: string): void {
    const why = this.noCoder(issue, agent);
    if (why) throw new CoreError("refused", why);
  }

  private noCoder(issue: string, agent: string): string | undefined {
    const { project: at } = this.store.need("issue", issue);
    const project = at ? this.store.need("project", at) : undefined;
    if (!project?.repos.length && !project?.folders.length) return;
    const who = this.store.need("agent", agent);
    if (who.read_only || (who.tools !== "all" && !who.tools.includes("code"))) return `${who.name} can't write code, so it can't take ${issue}. Give it to Remy or a coding bot.`;
  }

  /** Where `project` is on `runner`: a folder it lists now, or else one it had, which it can say is gone. Never one that is known to have another repository than `repo`. */
  private folderOn(runner: string, project?: Project, repo?: string): string | undefined {
    const listed = new Map(this.store.need("runner", runner).folders?.map((one) => [one.folder, one]));
    const at = ({ folder, repo }: Project["folders"][number]) => (listed.get(folder)?.repo ?? repo)?.toLowerCase();
    const here = project?.folders.filter((folder) => folder.runner === runner && (!repo || !at(folder) || at(folder) === repo.toLowerCase())) ?? [];
    const rank = (folder: Project["folders"][number]) => (listed.has(folder.folder) ? 2 : 0) + (repo && at(folder) ? 1 : 0);
    return here.sort((a, b) => rank(b) - rank(a))[0]?.folder;
  }

  private mayWrite(thread: Thread, { read_only, tools }: Agent): boolean {
    return !thread.read_only && !read_only && (tools === "all" || tools.includes("code"));
  }

  /** Hands a queued run to its device. */
  dispatch(run: Run): void {
    const { store } = this;
    const thread = store.need("thread", run.thread);
    const agent = store.need("agent", run.agent);
    const project = thread.project ? store.get("project", thread.project) : undefined;
    const issue = run.issue ? store.get("issue", run.issue) : undefined;
    const settled = thread.workspace?.runner === run.runner;
    const repo = settled ? thread.workspace!.repo : run.repo;
    const folder = this.folderOn(run.runner!, project, repo);
    const asked = project?.repos.find(({ repo }) => repo.toLowerCase() === run.repo?.toLowerCase());
    if (run.repo && !asked && !folder && !settled) return void this.moveRun(run.id, "failed", { reason: `${run.repo} is no longer in ${project?.name ?? "its project"}, so this didn't start.` });
    // The agent or the issue may have changed while this waited.
    const no = issue && this.noCoder(issue.id, run.agent);
    if (no) return void this.moveRun(run.id, "failed", { reason: no });
    const repos = asked ? [asked, ...project!.repos.filter((one) => one !== asked)] : project?.repos;
    // What he asked for himself follows what he allows by now. What an agent asked for never gets more than that agent had.
    const access = this.mayWrite(thread, agent) && (run.access === "write" || !run.parent) ? "write" : "read";
    const files = this.files.of(run);
    const context = [issue ? this.brief(issue) : "", this.plans.brief(thread)].filter(Boolean).join("\n\n");
    this.order(store.set("run", run, { sent: true, reason: undefined, access }), {
      op: "start", thread: thread.id, title: run.title, text: store.body(run.id), agent: { id: agent.id, name: agent.name, instructions: agent.instructions },
      model: thread.model ?? agent.model, effort: thread.effort ?? agent.effort, access,
      project: project && { id: project.id, name: project.name, repos: repos! }, folder, repo: repo ?? null,
      ...(settled ? { workspace: thread.workspace } : { include_uncommitted: thread.include_uncommitted }), base: thread.base, issue: run.issue, ...(context ? { context } : {}), ...(files.length ? { files } : {}), parent: run.parent,
    });
  }

  /** The start of `run` when nothing says yet that its device got it. */
  unanswered(run: Run): Extract<RunnerCommand, { op: "start" }> | undefined {
    if (run.runner === BRAIN_RUNNER || run.state !== "queued") return undefined;
    return this.store.ordersFor(run.id).find((command) => command.op === "start");
  }

  /** Whether `start` is no longer what `run` would be sent now. */
  outdated(run: Run, start: Extract<RunnerCommand, { op: "start" }>): boolean {
    const agent = this.store.need("agent", run.agent);
    return start.agent.instructions !== agent.instructions || (start.access === "write" && !this.mayWrite(this.store.need("thread", run.thread), agent));
  }

  /** Stops a run whose start wasn't answered. Once its device says it has stopped, the same work is queued as a new run, so whether it may start is decided anew. If it did all of it before that, that's it. */
  again(run: Run): void {
    const added = this.store.ordersFor(run.id).flatMap((command) => (command.op === "message" && !command.instruction ? [command] : []));
    this.stopRuns([run.id]);
    this.store.setBody(nextOf(run.id), JSON.stringify([this.store.body(run.id), added.map(({ command, text }) => [command, text])]));
  }

  /** Whether the work of a run that is stopping goes on as a new run. */
  goesOn(run: string): boolean {
    return this.store.body(nextOf(run)) !== "";
  }

  private queueAgain(run: Run, next: string, yes: string): void {
    const { store } = this;
    const [text, added] = JSON.parse(next) as [string, [string, string][]];
    const made = this.startRun(run.thread, { agent: run.agent, title: run.title, text, parent: store.get("run", run.parent ?? "")?.id, issue: run.issue, runner: run.runner, scheduled: run.scheduled, owed: added.map(([command]) => command) });
    store.keep(`took:${run.id}`, "run", made.id);
    store.passOn(run.thread, run.id, made.id);
    // It keeps its place before what he sent after it.
    store.set("run", made, { repo: run.repo, created_at: run.created_at });
    store.setBody(yesTo(made.id), yes);
    for (const [, text] of added) this.add(made, text);
  }

  /** Gives a run nothing has started more to do. A yes to each run was for the work without it. */
  private add(run: Run, text: string): void {
    this.store.setBody(run.id, [this.store.body(run.id), text].filter(Boolean).join("\n\n"));
    const agent = this.store.need("agent", run.agent), yes = this.store.body(yesTo(run.id));
    if (yes && (agent.ask_always || yes !== this.reach(agent))) this.store.setBody(yesTo(run.id), NO_LONGER);
  }

  /** What he adds to a run that is going, as the message `said` in its thread, and the command that takes it there. One nothing has started takes it with the rest of its text. */
  steer(run: Run, text: string, said: number, sent: readonly CoreFile[] = []): string | undefined {
    const files = sent.length ? { files: this.files.refs(sent.map(({ id }) => id)) } : {};
    if (run.issue) this.expectCoder(run.issue, run.agent);
    let command: string | undefined;
    if (run.state === "queued" && !run.sent) this.add(run, text);
    // A phone call takes no messages, so Remy goes on with it when the call ends.
    else if (!run.sent && run.runner) this.store.order(run.runner, { command: (command = crypto.randomUUID()), run: run.id, op: "message", text, ...files });
    else command = this.order(run, { op: "message", text, ...files });
    this.store.takes(run.thread, said, run.id, command);
    return command;
  }

  /** Tells each of these runs of `project` the same thing. One that can't take it now misses it, whatever goes on in its thread later. */
  tell(project: string, runs: readonly string[], text: string): Instruction {
    const { store } = this;
    store.need("project", project);
    const name = id("ins");
    const targets = [...new Set(runs)].map((run): InstructionTarget => {
      const now = store.get("run", run);
      if (!now) return { run, title: "", state: "missed", reason: "That task is gone." };
      const { title } = store.need("thread", now.thread);
      const reason = this.untellable(now, project);
      if (reason) return { run, thread: now.thread, title, state: "missed", reason };
      this.order(now, { op: "message", text: now.runner === BRAIN_RUNNER ? text : TO_SEVERAL + text, instruction: name });
      return { run, thread: now.thread, title, state: "waiting" };
    });
    store.setBody(name, text);
    return store.add("instruction", { id: name, title: firstLine(text, 160), project, targets });
  }

  /** Why `run` can't take what he tells several at once. An open question is his to answer first, and by itself. */
  private untellable(run: Run, project: string): string | undefined {
    if (this.store.need("thread", run.thread).project !== project) return "It isn't in this project.";
    if (!isActive(run)) return ENDED[run.state];
    if (run.merge) return "It's only merging its pull request.";
    if (run.stopping) return "It's being stopped.";
    if (run.state === "needs_you" || this.store.all("request", { state: ["open"], thread: run.thread }).some((request) => request.run === run.id)) return "It's waiting for your answer.";
    if (!run.sent) return run.state === "queued" ? "It hasn't started yet." : "It's on a phone call.";
    return run.issue && this.noCoder(run.issue, run.agent);
  }

  /** `run` has what he told several at once, so it is in its thread from here on. */
  told(run: Run, instruction: string): void {
    if (this.mark(run.id, instruction, { state: "taken" })) this.say(run.thread, this.store.body(instruction), "me", run, undefined, true, instruction);
  }

  /** `run` ended or refused it. Nothing else gets it. */
  missed(run: Run, instruction: string, why: string): void {
    this.mark(run.id, instruction, { state: "missed", reason: run.reason === AGAIN ? "It had to start over." : ENDED[run.state] ?? why });
  }

  /** Whoever ran these is gone, so only an answer already on its way can still say whether they got it. */
  unconfirmed(lost: (run: Run) => boolean, reason: string): void {
    for (const told of this.store.all("instruction")) for (const target of told.targets) {
      const run = target.state === "waiting" && this.store.get("run", target.run);
      if (run && lost(run)) this.mark(run.id, told.id, { state: "unconfirmed", reason });
    }
  }

  /** `runner` is back without some runs that are over. What they were asked about is no longer known there, so a no says nothing. */
  forgotten(runner: string, held: ReadonlyMap<string, boolean>, reason: string): void {
    const asked = new Set(this.store.orders(runner).flatMap(({ command }) => (isTell(command) && !held.has(command.run) ? [command.run] : [])));
    if (asked.size) this.unconfirmed((run) => asked.has(run.id) && !isActive(run), reason);
  }

  /** Takes back what he told `run` with others and its device hasn't answered. The device may have it already, so it is asked once the run is over and can't take it any more. */
  private hold(run: string): void {
    const asked = this.store.ordersFor(run).filter(isTell);
    if (asked.length) this.store.setBody(askOf(run), JSON.stringify(asked));
  }

  dropInstruction(name: string): void {
    this.store.setBody(name, "");
    this.store.remove("instruction", name);
  }

  /** False when that was settled already. Only word that the run has it still counts after `unconfirmed`. */
  private mark(run: string, instruction: string, how: Pick<InstructionTarget, "state" | "reason">): boolean {
    const told = this.store.get("instruction", instruction), state = told?.targets.find((target) => target.run === run)?.state;
    if (!told || (state !== "waiting" && !(state === "unconfirmed" && how.state === "taken"))) return false;
    this.store.set("instruction", told, { targets: told.targets.map((target) => (target.run === run ? { run, thread: target.thread, title: target.title, ...how } : target)) });
    return true;
  }

  /** Says no to something a device asked that he was never shown. */
  decline(run: Run, request: string): void {
    this.order(run, { op: "answer", request, yes: false });
  }

  /** Asks whoever runs `run` to do something. The Brain's own runs take it from storage the same way (agents.ts). */
  private order(run: Run, order: Order): string | undefined {
    if (!run.sent || !run.runner) return undefined;
    const command = crypto.randomUUID();
    this.store.order(run.runner, { command, run: run.id, ...order } as RunnerCommand);
    return command;
  }

  /** Moves a run on. Undefined when it already ended or can't go there, so a late or repeated report changes nothing. */
  moveRun(name: string, state: RunState, { reason, runner, usage, cut }: { reason?: string; runner?: string; usage?: Usage; cut?: true } = {}): Run | undefined {
    const { store } = this;
    const run = store.get("run", name);
    if (!run || !NEXT[run.state].includes(state)) return undefined;
    const ended = !NEXT[state].length;
    const next = ended && state === "stopped" ? store.body(nextOf(name)) : "", yes = store.body(yesTo(name));
    if (next) reason = AGAIN;
    if (state === "done" && run.issue) reason = this.outcome(run, reason);
    const moved = store.set("run", run, {
      state, reason, ...(runner ? { runner } : {}), ...(usage ? { usage } : {}), ...(cut && !next ? { cut } : {}), lost: undefined,
      ...(state === "running" && !run.started_at ? { started_at: store.now } : {}), ...(ended ? { ended_at: store.now, stopping: undefined } : {}),
    });
    store.append(run.thread, { type: "run", state, ...(reason ? { reason } : {}) }, name);
    if (ended) {
      this.closeRequests(name);
      store.setBody(yesTo(name), "");
      store.setBody(nextOf(name), "");
      store.setBody(wordsOf(name), "");
      const late = store.ordersFor(name).flatMap((command) => (command.op === "message" && !command.instruction ? [command] : []));
      this.hold(name);
      const asked: TellOrder[] = JSON.parse(store.body(askOf(name)) || "[]");
      store.setBody(askOf(name), "");
      store.dropOrders(name);
      for (const command of asked) if (run.runner === BRAIN_RUNNER) this.missed(moved, command.instruction, ""); else store.order(run.runner!, command);
      if (next) this.queueAgain(run, next, yes);
      else if (late.length && (state !== "stopped" || cut)) this.startRun(run.thread, { agent: run.agent, text: late.flatMap(({ text }) => text || []).join("\n\n"), runner: run.runner, owed: late.map(({ command }) => command) });
    }
    if (state === "running" && run.issue) this.taken(run.issue, run.agent);
    if (state === "done" && run.issue) this.finished(run.issue);
    // A merge he turned down or that is done says nothing about how the thread's own work ended.
    this.refresh(run.thread, run.merge && state !== "failed" ? this.lastEnd(run.thread) : state);
    if (ended && !run.merge) this.plans.ended(run, moved);
    return moved;
  }

  /**
   * Stops these runs and every run under them. One nothing has started ends here; the rest are marked `stopping` until
   * whoever runs them confirms, and are returned.
   */
  stopRuns(names: readonly string[]): Run[] {
    const waiting: Run[] = [];
    const seen = new Set<string>();
    for (const queue = [...names]; queue.length;) {
      const name = queue.shift()!;
      if (seen.has(name)) continue;
      seen.add(name);
      queue.push(...this.store.all("run", { parent: name }).map((run) => run.id));
      const run = this.store.need("run", name);
      this.store.setBody(nextOf(name), "");
      if (run.state === "queued" && !run.sent) this.moveRun(name, "stopped", { reason: "Stopped before it started." });
      else if (isActive(run)) {
        this.closeRequests(name);
        this.hold(name);
        this.store.dropOrders(name);
        this.order(run, { op: "stop" });
        waiting.push(run.stopping ? run : this.store.set("run", run, { stopping: true }));
      }
    }
    return waiting;
  }

  /** The runs that a Stop on `thread` begins from: its own, and what he queued for a helper to do after the work it has from here. */
  stopsWith(thread: string): string[] {
    const own = this.store.all("run", { thread }).map((run) => run.id);
    const helpers = new Set(own.flatMap((run) => this.under(run)).filter(isActive).map((run) => run.thread));
    return [...[...helpers].flatMap((helper) => this.activeRuns(helper).filter((run) => run.state === "queued" && !run.sent).map((run) => run.id)), ...own];
  }

  /** Every run that `name` led to. */
  under(name: string): Run[] {
    const found = this.store.all("run", { parent: name });
    for (let n = 0; n < found.length; n++) found.push(...this.store.all("run", { parent: found[n].id }));
    return found;
  }

  activeRuns(thread?: string): Run[] {
    return this.store.all("run", { state: ACTIVE, thread });
  }

  /** Work that didn't start: it still waits, he turned it down or stopped it first, or its device went before he said yes. */
  private unbegun(run: Run): boolean {
    if (run.started_at) return false;
    return run.state === "stopped" || (run.state === "queued" && (!run.sent || Boolean(run.stopping))) || (run.state === "failed" && !run.sent && this.start(run) !== "yes");
  }

  /**
   * Whether `run` may not know of `other`, so it can't do what is another run's to do, or nobody's. That is all work that
   * didn't start in its own thread, in those of the runs it helps, and in any other of the same agent.
   */
  withheld(run: Run, other: Run): boolean {
    if (other.id === run.id || !this.unbegun(other)) return false;
    for (let at: Run | undefined = run; at; at = at.parent ? this.store.get("run", at.parent) : undefined) if (at.thread === other.thread) return true;
    return other.agent === run.agent;
  }

  /** One page of a log without what was said to work that is `withheld` from `run`. */
  readable(run: Run, page: readonly CoreEvent[]): CoreEvent[] {
    const takers = this.store.takers(page);
    const hidden = new Set([...new Set(takers.values())].filter((name) => {
      if (name === UNKNOWN_TAKER) return true;
      const other = this.store.get("run", name);
      return other && this.withheld(run, other);
    }));
    return page.filter(({ seq }) => !hidden.has(takers.get(seq) ?? ""));
  }

  /** Whether `run` may read the title of `thread`. One that began with work it may not know of is named after that, and nothing tells how a deleted one began. */
  named(run: Run, thread: string): boolean {
    if (!this.store.get("thread", thread)) return false;
    const { events } = this.store.events(thread, { after: 0, limit: 1 });
    return this.readable(run, events).length === events.length;
  }

  /** Whether `run` may read the preview of `thread`, which is the last thing said in it. */
  previewed(run: Run, thread: string): boolean {
    for (let before: number | undefined; ;) {
      const { events, more } = this.store.events(thread, { before });
      const last = events.filter(({ body }) => body.type === "message").at(-1);
      if (last) return this.readable(run, [last]).length > 0;
      if (!more) return true;
      before = events[0].seq;
    }
  }

  /** The run at work on `issue`, other than `except`. An issue has one at a time. */
  worker(issue: string, except?: string): Run | undefined {
    return this.store.all("run", { state: ACTIVE, issue }).find((run) => run.id !== except);
  }

  /** The run that takes what is said in `thread`: the one at work, else the next to start. */
  taker(thread: string): Run | undefined {
    const active = this.activeRuns(thread).filter((run) => !run.stopping && !run.merge);
    return active.find((run) => run.sent) ?? active.at(-1);
  }

  /** How the thread's own work ended last. */
  private lastEnd(name: string): RunState | undefined {
    for (let before: number | undefined; ;) {
      const { events, more } = this.store.events(name, { before });
      const end = events.flatMap(({ run, body }) => (body.type === "run" && !NEXT[body.state].length && run && !this.store.get("run", run)?.merge ? [body.state] : [])).at(-1);
      if (end) return end;
      if (!more) return undefined;
      before = events[0].seq;
    }
  }

  /** The thread's state is its runs': what needs him, then what is working, then `last`, how the one that just ended did. */
  private refresh(name: string, last: Thread["state"] = "idle"): void {
    const { store } = this;
    const active = this.activeRuns(name);
    const state = (["needs_you", "running", "queued"] as const).find((state) => active.some((run) => run.state === state)) ?? last;
    const thread = store.need("thread", name);
    if (thread.state !== state || thread.active !== active.length) store.set("thread", thread, { state, active: active.length });
  }

  /** Asks him one thing. Its run waits in `needs_you` until it is answered. */
  ask(request: Pick<Request, "kind" | "title"> & Partial<Pick<Request, "id" | "details" | "mail" | "yes" | "questions" | "run" | "thread" | "agent" | "issue" | "expires_at">>): Request {
    const { store } = this;
    if ((request.kind === "question") !== Boolean(request.questions?.length)) throw new CoreError("invalid", "A question needs something to answer.");
    const run = request.run ? this.going(request.run) : undefined;
    const asked = store.add("request", { id: id("req"), details: [], ...request, state: "open", thread: run?.thread ?? request.thread, agent: run?.agent ?? request.agent });
    if (asked.thread) store.append(asked.thread, { type: "request", request: asked.id, state: "open" }, run?.id);
    if (run) this.moveRun(run.id, "needs_you", { reason: asked.title });
    return asked;
  }

  /** The last request for his yes before `run` starts. */
  startRequest(run: Run): Request | undefined {
    return this.store.all("request", { thread: run.thread }).filter((request) => request.id.startsWith(startOf(run))).sort((a, b) => a.id.length - b.id.length || (a.id < b.id ? -1 : 1)).at(-1);
  }

  /** He asked for `run`, which is his yes for `agent` as it is now, unless it asks before each run. */
  agreed(run: Run, agent: Agent): void {
    this.store.setBody(yesTo(run.id), agent.ask_always ? NO_LONGER : this.reach(agent));
  }

  /** Whether he set `run` off himself: his Run now, or his yes to starting it. */
  pressed(run: Run): boolean {
    return !run.parent && Boolean(this.store.body(yesTo(run.id)));
  }

  /** Whether `run` may start, still waits for the yes its agent needs, or has to ask for it. A yes counts for exactly what he was shown. */
  start(run: Run): "yes" | "waits" | "ask" {
    const agent = this.store.need("agent", run.agent);
    const yes = this.store.body(yesTo(run.id));
    const needed = agent.ask_always || (agent.ask_first && (yes || (run.scheduled && !run.parent)));
    if (!needed || yes === this.reach(agent)) return "yes";
    const asked = this.startRequest(run);
    return asked?.state === "open" && this.store.body(asked.id) === this.asksFor(run, agent) ? "waits" : "ask";
  }

  askToStart(run: Run): void {
    const agent = this.store.need("agent", run.agent);
    const before = this.startRequest(run);
    this.dropStart(run);
    const { id } = this.ask({ id: before ? `${startOf(run)}:${Number(before.id.slice(startOf(run).length + 1) || 1) + 1}` : startOf(run), kind: "approval", title: `Run ${agent.name} now?`, yes: "Run", run: run.id, details: this.startDetails(run, agent) });
    this.store.setBody(id, this.asksFor(run, agent));
  }

  /** Takes back the question whether `run` may start, but not the run. */
  dropStart(run: Run): void {
    const asked = this.startRequest(run);
    if (asked) this.store.setBody(asked.id, "");
    if (asked?.state !== "open") return;
    this.store.set("request", asked, { state: "canceled", answered_at: this.store.now });
    this.store.append(run.thread, { type: "request", request: asked.id, state: "canceled" }, run.id);
  }

  /** Everything his yes before `run` is for, kept with the request. */
  private asksFor(run: Run, agent: Agent): string {
    return JSON.stringify([this.store.body(run.id) || run.title, ...REACH.map((key) => agent[key] ?? null)]);
  }

  /** What a yes to starting `agent` counts for. */
  reach(agent: Agent): string {
    return JSON.stringify(REACH.map((key) => agent[key] ?? null));
  }

  private startDetails(run: Run, { instructions, tools, connections, read_only, glance }: Agent): Request["details"] {
    const apps = connections === "all" ? ["all his apps"] : connections.map(({ app, key, access }) => `${app} (${key ? "one account" : "every account"}${access === "write" ? ", can change things" : ", only reads"})`);
    return [
      { label: "What it does", value: instructions }, { label: "What it was asked", value: this.store.body(run.id) || run.title },
      { label: "What it may use", value: [...(tools === "all" ? ["everything"] : tools), ...apps].join(", ") || "Nothing" },
      { label: "Limits", value: [...(read_only ? ["It can't change anything."] : []), ...(glance ? ["Of to-dos and events it sees only titles and times."] : [])].join(" ") || "None" },
    ];
  }

  /** His one answer. A second one, or one after it expired, is refused with what already happened. */
  answer(name: string, answer: { yes: boolean; text?: string } | { answers: Record<string, string[]> }): Request {
    const request = this.store.need("request", name);
    if (request.state !== "open") {
      throw new CoreError("conflict", request.state === "expired" ? "That question expired. Ask Remy again." : "That was already answered.", { kind: "request", object: request });
    }
    if (("yes" in answer) !== (request.kind === "approval")) throw new CoreError("invalid", "That doesn't answer this question.");
    const run = request.run ? this.store.get("run", request.run) : undefined;
    const tell = (answer: { yes: boolean } | { answers: Record<string, string[]> }) => { if (run) this.order(run, { op: "answer", request: request.id.slice(run.id.length + 1), ...answer }); };
    if ("yes" in answer) {
      const { yes, text } = answer;
      const edit = request.mail?.edit;
      if (text !== undefined && (!yes || !edit)) throw new CoreError("invalid", "That can't be changed here.");
      tell({ yes });
      return this.settle(request, yes ? "approved" : "declined", text === undefined ? {} : { details: request.details.map((part) => (part.label === edit ? { ...part, value: text } : part)) });
    }
    const questions = request.questions ?? [];
    const fits = ({ id, options, several, open }: Question) => {
      const chosen = answer.answers[id] ?? [];
      return chosen.length > 0 && (several || chosen.length === 1) && (!options || open || chosen.every((choice) => options.includes(choice)));
    };
    if (Object.keys(answer.answers).length !== questions.length || !questions.every(fits)) throw new CoreError("invalid", "Answer each question with one of its choices.");
    tell(answer);
    return this.settle(request, "answered", { answers: answer.answers });
  }

  /** Closes what nobody answered in time. */
  expire(): Request[] {
    return this.store.all("request", { state: ["open"] }).filter((request) => request.expires_at !== undefined && request.expires_at <= this.store.now)
      .map((request) => this.settle(request, "expired"));
  }

  private settle(request: Request, state: Exclude<Request["state"], "open">, answer: Partial<Pick<Request, "answers" | "details">> = {}): Request {
    const { store } = this;
    const settled = store.set("request", request, { state, ...answer, answered_at: store.now });
    if (request.thread) store.append(request.thread, { type: "request", request: request.id, state }, request.run);
    const run = request.run ? store.get("run", request.run) : undefined;
    if (run?.state === "queued" && request.id.startsWith(startOf(run))) {
      const agent = store.need("agent", run.agent);
      if (state === "approved") store.setBody(yesTo(run.id), store.body(request.id) === this.asksFor(run, agent) ? this.reach(agent) : NO_LONGER);
      else this.moveRun(run.id, "stopped", { reason: state === "declined" ? "You said no, so it didn't start." : "It didn't start." });
    }
    if (run?.state === "needs_you" && !run.stopping && !store.all("request", { state: ["open"], thread: run.thread }).some((other) => other.run === run.id)) {
      this.moveRun(run.id, "running");
    }
    return settled;
  }

  /** Whoever asked doesn't need the answer any more. */
  withdraw(name: string): void {
    const request = this.store.get("request", name);
    if (request?.state === "open") this.settle(request, "canceled");
  }

  private closeRequests(run: string): void {
    const { thread } = this.store.need("run", run);
    for (const request of this.store.all("request", { state: ["open"], thread })) {
      if (request.run !== run) continue;
      this.store.set("request", request, { state: "canceled", answered_at: this.store.now });
      this.store.append(thread, { type: "request", request: request.id, state: "canceled" }, run);
    }
  }

  /** Brings in an issue from another app, once. One already here from there is left alone, with whatever he changed since. */
  importIssue({ source, key, parent, blocked_by = [], created_at, updated_at, closed_at, comments = [], ...draft }: ImportedIssue): { issue: string; new: boolean } {
    const { store } = this;
    const here = store.importedFrom("issue", source.app, source.id);
    if (here) return { issue: here.id, new: false };
    const from = (id: string) => {
      const found = store.importedFrom("issue", source.app, id);
      if (!found) throw new CoreError("not_found", `“${draft.title}” belongs with an issue that isn't here yet. Send that one first.`);
      return found.id;
    };
    const issue = this.createIssue({ ...draft, ...(parent ? { parent: from(parent) } : {}), blocked_by: blocked_by.map(from) },
      { source, key: key && !store.get("issue", key) ? key : undefined, at: created_at });
    for (const { at, ...comment } of comments) store.append(issue.id, { type: "message", ...comment }, undefined, at);
    const times = { created_at, updated_at: updated_at ?? created_at, ...(issue.closed_at === undefined ? {} : { closed_at: closed_at ?? updated_at ?? created_at }) };
    store.dated("issue", issue, Object.fromEntries(Object.entries(times).filter(([, at]) => at !== undefined)));
    return { issue: issue.id, new: true };
  }

  createIssue({ body = "", ...draft }: IssueDraft, imported?: { key?: string; source: NonNullable<Issue["source"]>; at?: number }, from: "me" | "agent" = "me"): Issue {
    const { store } = this;
    const project = draft.project ? store.need("project", draft.project) : undefined;
    const prefix = project?.prefix ?? PERSONAL;
    let key = imported?.key;
    if (key) {
      const [, start, number] = /^([A-Z][A-Z0-9]*)-(\d+)$/.exec(key) ?? [];
      if (!start || store.get("issue", key)) throw new CoreError("conflict", `${key} is already here.`);
      store.nextNumber(start, Number(number));
    } else do key = `${prefix}-${store.nextNumber(prefix)}`; while (store.get("issue", key));
    if (draft.parent) store.need("issue", draft.parent);
    this.checkAssignee(draft.assignee);
    const blocked_by = this.blockers(key, draft.blocked_by ?? []);
    const state = draft.state ?? "todo";
    const others: Issue["others"] = imported || from === "agent" ? (body ? ["title", "body"] : ["title"]) : undefined;
    const issue = store.add("issue", {
      state, priority: "none", labels: [], links: [], ...draft, id: key, blocked_by, others, excerpt: firstLine(body, 200), body_at: store.now, ready: false,
      ...(imported ? { source: imported.source } : {}), ...(isOpen({ state } as Issue) ? {} : { closed_at: store.now }),
    });
    store.setBody(key, body);
    store.setBlockers(key, blocked_by, []);
    store.append(key, { type: "changed", what: "Created" }, undefined, imported?.at);
    return this.ready(issue);
  }

  updateIssue(name: string, { body, ...set }: Cleared<IssueDraft>, expect?: number, from: "me" | "agent" = "me"): Issue {
    const { store } = this;
    const issue = this.current("issue", name, expect);
    const changed = listed(cleared<Issue>(set), "labels", "blocked_by", "links");
    for (const key of ["title", "state", "priority"] as const) if (key in changed && !changed[key]) delete changed[key];
    if (changed.project) store.need("project", changed.project);
    if (changed.parent) this.checkParent(name, changed.parent);
    this.checkAssignee(changed.assignee);
    if (changed.blocked_by) {
      changed.blocked_by = this.blockers(name, changed.blocked_by);
      store.setBlockers(name, changed.blocked_by, issue.blocked_by);
    }
    if ("due" in changed !== "due_day" in changed) Object.assign(changed, { due: changed.due, due_day: changed.due_day });
    const others = new Set(issue.others);
    /** A part stays someone else's while any of their words may be in it: until he writes it anew over nothing, or empties it. */
    const wrote = (part: "title" | "body", old: string, now: string) => {
      if (from === "agent" && now) others.add(part);
      else if (!old || !now) others.delete(part);
    };
    if (changed.title && changed.title !== issue.title) wrote("title", issue.title, changed.title);
    if (body !== undefined && (body ?? "") !== store.body(name)) {
      wrote("body", store.body(name), body ?? "");
      store.setBody(name, body ?? "");
      Object.assign(changed, { excerpt: firstLine(body ?? "", 200), body_at: store.now });
      store.append(name, { type: "changed", what: "Description" });
    }
    if (others.size !== (issue.others?.length ?? 0) || issue.others?.some((part) => !others.has(part))) changed.others = others.size ? [...others] : undefined;
    const moved = changed.state !== undefined && changed.state !== issue.state;
    if (moved) {
      const open = isOpen({ state: changed.state } as Issue);
      changed.closed_at = open ? undefined : issue.closed_at ?? store.now;
      // Only he brings a reminder back with the issue: it would ring at once.
      if (from === "agent" && open && !isOpen(issue)) changed.remind_at = undefined;
      store.append(name, { type: "changed", what: `${STATE_NAMES[issue.state]} → ${STATE_NAMES[changed.state!]}` });
    }
    const saved = this.ready(store.set("issue", issue, changed));
    if (moved && isOpen(saved) !== isOpen(issue)) for (const held of store.blocks(name)) this.ready(store.need("issue", held));
    return saved;
  }

  /** Sets when to remind him of an open issue, or clears it. */
  remind(name: string, at: number | null, was?: number): Issue {
    const { store } = this;
    const issue = store.need("issue", name);
    if (was !== undefined && issue.remind_at !== was) throw new CoreError("conflict", "That reminder has already changed.", { kind: "issue", object: issue });
    if (at !== null && !isOpen(issue)) throw new CoreError("refused", `${name} is already ${STATE_NAMES[issue.state].toLowerCase()}, so there's nothing to remind him of.`);
    return store.set("issue", issue, { remind_at: at ?? undefined });
  }

  comment(name: string, text: string, from: "me" | "agent" = "me", run?: Run): void {
    const issue = this.store.need("issue", name);
    this.store.append(name, { type: "message", from, ...(run ? { agent: run.agent } : {}), text }, run?.id);
    this.store.set("issue", issue, {});
  }

  /** Work on an issue began, so it is in progress and someone has it. */
  private taken(name: string, agent: string): void {
    const issue = this.store.get("issue", name);
    if (!issue || this.store.need("agent", agent).deleted || !(issue.state === "todo" || issue.state === "backlog" || (issue.state === "in_review" && !underReview(issue)))) return;
    this.updateIssue(name, { state: "in_progress", ...(issue.assignee ? {} : { assignee: { agent } }) });
  }

  /** The last work on an issue finished. With no pull request to follow, it is his to look at. */
  private finished(name: string): void {
    const issue = this.store.get("issue", name);
    if (issue?.state === "in_progress" && !underReview(issue) && !this.worker(name)) this.updateIssue(name, { state: "in_review" });
  }

  /** One line of what came out of a run: the start of its runner's summary, or else of the last thing its agent said. */
  private outcome(run: Run, summary?: string): string | undefined {
    const { events } = this.store.events(run.thread, { run: run.id, limit: MAX_PAGE });
    const said = events.flatMap(({ body }) => (body.type === "message" && body.from === "agent" ? [body.text] : []));
    const made = events.flatMap(({ body }) => (body.type === "result" ? [body.result] : [])).at(-1);
    const result = made ? this.store.get("result", made) : undefined;
    return firstLine(summary ?? said.at(-1) ?? result?.summary ?? result?.title ?? "", 160) || undefined;
  }

  /** An issue follows its pull requests: in review while one is open, and done once none is and one was merged. */
  follow(name: string): void {
    const issue = this.store.need("issue", name);
    if (!isOpen(issue)) return;
    const states = issue.links.flatMap((link) => (link.kind === "pull_request" && link.state ? [link.state] : []));
    if (states.includes("open")) { if (issue.state !== "in_review") this.updateIssue(name, { state: "in_review" }); }
    else if (states.includes("merged") && !states.includes("draft")) this.updateIssue(name, { state: "done" });
  }

  /** Adds a link, or brings the one to the same thing up to date. */
  link(name: string, link: Issue["links"][number]): Issue {
    const issue = this.store.need("issue", name);
    const same = (other: Issue["links"][number]) => other.kind === link.kind && ("id" in other ? "id" in link && other.id === link.id
      : "thread" in other ? "thread" in link && other.thread === link.thread && other.account === link.account : "url" in link && other.url === link.url);
    const at = issue.links.findIndex(same);
    return this.store.set("issue", issue, { links: at < 0 ? [...issue.links, link]
      : issue.links.map((other, n) => (n === at ? { ...other, ...link } as Issue["links"][number] : other)) });
  }

  deleteIssue(name: string, expect?: number): void {
    const { store } = this;
    const issue = this.current("issue", name, expect);
    if (this.activeRuns().some((run) => run.issue === name)) throw new CoreError("refused", "Stop the work on this issue before deleting it.");
    store.setBlockers(name, [], issue.blocked_by);
    for (const held of store.blocks(name)) {
      const blocked = store.need("issue", held);
      const blocked_by = blocked.blocked_by.filter((other) => other !== name);
      store.setBlockers(held, blocked_by, blocked.blocked_by);
      this.ready(store.set("issue", blocked, { blocked_by }));
    }
    for (const thread of store.all("thread", { issue: name })) store.set("thread", thread, { issue: undefined });
    for (const child of store.all("issue", { parent: name })) store.set("issue", child, { parent: undefined });
    store.setBody(name, "");
    store.dropLog(name);
    store.remove("issue", name);
  }

  private ready(issue: Issue): Issue {
    const ready = issue.state === "todo" && !issue.blocked_by.some((blocker) => isOpen(this.store.need("issue", blocker)));
    return ready === issue.ready ? issue : this.store.set("issue", issue, { ready });
  }

  private checkAssignee(assignee?: Assignee | null): void {
    if (assignee && assignee !== "me") this.agent(assignee.agent);
  }

  private blockers(name: string, blockers: readonly string[]): string[] {
    const unique = [...new Set(blockers)];
    if (unique.length > MAX_BLOCKERS) throw new CoreError("limit", `An issue can wait for at most ${MAX_BLOCKERS} others.`);
    const seen = new Set<string>();
    for (const queue = [...unique]; queue.length;) {
      const blocker = queue.pop()!;
      if (blocker === name) throw new CoreError("invalid", "Those issues would wait for each other.");
      if (seen.has(blocker)) continue;
      seen.add(blocker);
      queue.push(...this.store.need("issue", blocker).blocked_by);
    }
    return unique;
  }

  private checkParent(name: string, parent: string): void {
    for (let above: string | undefined = parent; above; above = this.store.need("issue", above).parent) {
      if (above === name) throw new CoreError("invalid", "An issue can't be inside itself.");
    }
  }

  createAgent(draft: AgentDraft, old_bot?: string): Agent {
    this.checkAgent(draft);
    return this.store.add("agent", { avatar: 0, tools: [], connections: [], ...draft, id: id("agt"), kind: "bot", old_bot });
  }

  updateAgent(name: string, set: Cleared<AgentDraft & { paused: true }>, expect?: number): Agent {
    this.agent(name);
    const agent = this.current("agent", name, expect);
    const changed = listed(cleared<Agent>(set), "tools", "connections");
    if (agent.kind === "remy" && Object.keys(changed).some((key) => key !== "instructions" && key !== "model" && key !== "effort")) {
      throw new CoreError("refused", "Remy itself can only change its instructions and model.");
    }
    for (const key of ["name", "avatar"] as const) if (key in changed && changed[key] === undefined) delete changed[key];
    if ("instructions" in changed) changed.instructions ??= "";
    this.checkAgent(changed, name);
    if (changed.schedule) this.store.setFired(name, this.store.now);
    const now = this.store.set("agent", agent, changed);
    // A question whether to run it was about the agent as it was.
    if (now.paused || !now.ask_first || now.ask_always || this.reach(now) !== this.reach(agent)) for (const { id } of asksToRun(this.store, name)) this.withdraw(id);
    // What is going had his yes for the agent as it was. What may not have started yet asks for a new one.
    if (now.ask_always && REACH.some((key) => JSON.stringify(now[key]) !== JSON.stringify(agent[key]))) {
      const sent = this.activeRuns().filter((run) => run.agent === name && run.sent && !run.stopping);
      this.stopRuns(sent.flatMap((run) => (this.unanswered(run) ? [] : [run.id])));
      for (const run of sent) if (this.unanswered(run)) this.again(run);
    }
    return now;
  }

  private checkAgent({ name, project, runner }: Partial<Agent>, self?: string): void {
    if (project) this.store.need("project", project);
    if (runner) this.store.need("runner", runner);
    if (name && this.store.all("agent").some((agent) => agent.id !== self && !agent.deleted && agent.name.toLowerCase() === name.toLowerCase())) {
      throw new CoreError("invalid", "Choose a different name. That one is taken.");
    }
  }

  deleteAgent(name: string): void {
    const { store } = this;
    const agent = this.agent(name);
    if (agent.kind === "remy") throw new CoreError("refused", "Remy can't be deleted.");
    // Its finished runs too: what they started may still be going.
    this.stopRuns(store.all("run", { agent: name }).map((run) => run.id));
    // What it asks without a run, such as whether to run at all.
    for (const request of store.all("request", { state: ["open"], agent: name })) this.withdraw(request.id);
    for (const issue of store.all("issue", { agent: name })) store.set("issue", issue, { assignee: undefined });
    store.set("agent", agent, { deleted: true, schedule: undefined, project: undefined });
  }

  /** A folder `runner` lists for the first time joins the project with its repository, or gets a project of its own. */
  placeFolder(runner: string, { folder, name, repo }: { folder: string; name: string; repo?: string }): void {
    const projects = this.store.all("project");
    if (projects.some(({ folders }) => folders.some((known) => known.runner === runner && known.folder === folder))) return;
    const at = repo && REPO.test(repo) ? repo : undefined;
    const place = { runner, folder, name, ...(at ? { repo: at } : {}) };
    const same = (one: string, other: string) => one.toLowerCase() === other.toLowerCase();
    const found = projects.filter(({ repos }) => at && repos.some(({ repo }) => same(repo, at))).sort((a, b) => Number(Boolean(a.archived)) - Number(Boolean(b.archived)))[0];
    if (found && found.folders.length >= MAX_FOLDERS) return;
    if (found) this.store.set("project", found, { folders: [...found.folders, place] });
    else this.createProject({ name: name.slice(0, 80), repos: at ? [{ repo: at }] : [], folders: [place] });
  }

  /** `runner` is gone for good, and its folders with it. */
  dropFolders(runner: string): void {
    this.store.forgetFolders(runner);
    for (const project of this.store.all("project")) {
      const left = project.folders.filter((folder) => folder.runner !== runner);
      if (left.length < project.folders.length) this.store.set("project", project, { folders: left });
    }
  }

  /** He decides where these folders are from now on. A folder is in one project: putting it in another takes it out of the one before. */
  private moveFolders(to: string | undefined, folders: Project["folders"]): void {
    for (const { runner, folder } of folders) this.store.firstSeen(runner, folder);
    for (const project of folders.length ? this.store.all("project") : []) {
      const left = project.folders.filter((known) => !folders.some(({ runner, folder }) => runner === known.runner && folder === known.folder));
      if (project.id !== to && left.length < project.folders.length) this.store.set("project", project, { folders: left });
    }
  }

  createProject({ name, prefix, repos = [], folders = [] }: ProjectDraft): Project {
    this.moveFolders(undefined, folders);
    return this.store.add("project", { id: id("prj"), name, prefix: this.prefix(prefix ?? name, prefix !== undefined), repos, folders });
  }

  updateProject(name: string, set: Cleared<ProjectDraft & { archived: true }>, expect?: number): Project {
    const project = this.current("project", name, expect);
    const changed = listed(cleared<Project>(set), "repos", "folders");
    if ("name" in changed && !changed.name) delete changed.name;
    if (changed.prefix && changed.prefix !== project.prefix) changed.prefix = this.prefix(changed.prefix, true);
    else delete changed.prefix;
    this.moveFolders(name, changed.folders ?? []);
    if (changed.folders) for (const { runner, folder } of project.folders) this.store.firstSeen(runner, folder);
    return this.store.set("project", project, changed);
  }

  createContact(draft: ContactDraft): Contact {
    return this.saveContact(id("con"), draft);
  }

  private saveContact(name: string, { photo, emails = [], phones = [], ...draft }: ContactDraft): Contact {
    const contact = { ...draft, id: name, emails, phones, ...(photo ? { photo: this.store.now } : {}) };
    named(contact);
    this.store.setBody(name, photo ?? "");
    return this.store.add("contact", contact);
  }

  updateContact(name: string, { photo, ...set }: Cleared<ContactDraft>, expect?: number): Contact {
    const contact = this.current("contact", name, expect);
    const changed = listed(cleared<Contact>(set), "emails", "phones");
    if ("name" in changed) changed.name ??= "";
    if (photo !== undefined) {
      this.store.setBody(name, photo ?? "");
      changed.photo = photo ? Math.max(this.store.now, (contact.photo ?? 0) + 1) : undefined;
    }
    named({ ...contact, ...changed });
    return this.store.set("contact", contact, changed);
  }

  deleteContact(name: string, expect?: number): void {
    this.current("contact", name, expect);
    this.store.setBody(name, "");
    this.store.remove("contact", name);
  }

  /** One that is here again already, such as after a second press, stays as it is. */
  restoreContact(name: string, was: ContactDraft): Contact {
    const here = this.store.get("contact", name);
    if (here) return here;
    if (!this.store.removed("contact", name)) throw new CoreError("not_found", "That contact is gone.");
    return this.saveContact(name, was);
  }

  /** The key prefix he chose, or one made from the name, with a number added while another project has it. */
  private prefix(from: string, chosen: boolean): string {
    const taken = new Set([PERSONAL, ...this.store.all("project").map((project) => project.prefix)]);
    if (chosen) {
      if (taken.has(from)) throw new CoreError("invalid", `Another project already uses ${from}.`);
      return from;
    }
    const letters = (from.normalize("NFKD").toUpperCase().match(/[A-Z][A-Z0-9]+/)?.[0] ?? "").slice(0, 5);
    const base = letters.length > 1 ? letters : "WORK";
    for (let n = 1; ; n++) {
      const prefix = n === 1 ? base : `${base}${n}`;
      if (!taken.has(prefix)) return prefix;
    }
  }
}

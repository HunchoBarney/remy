import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { ProtocolError, fail, type TurnMode, type TurnOutcome } from "../protocol.ts";
import { Git, GitError, engineGit, inside, real } from "./git.ts";
import { Programs } from "./programs.ts";
import { inspect, refuse, type Ignores, type ProjectInfo } from "./projects.ts";
import { State, type Task } from "./state.ts";
import { findTools, type Tools } from "./tools.ts";
import { applyUncommitted, choosePlace, createWorktree, resolveBase, snapshotUncommitted, undoWorktree } from "./worktree.ts";

export interface Plan {
  readonly projectId: string;
  readonly root: string;
  readonly commonDir: string;
  readonly path: string;
  readonly branch: string;
  readonly base: string;
  readonly baseCommit: string;
  readonly title: string;
  readonly lfs: boolean;
  readonly includeUncommitted: boolean;
  readonly note?: string;
}

export type SetupStage = (stage: "worktree" | "uncommitted", status: "running" | "done" | "skipped" | "failed", detail?: string) => void;

export type ThreadStatus = "idle" | "queued" | "running" | "waiting" | "completed" | "failed" | "stopped";

const TITLE_LENGTH = 60;
const MAX_BRANCHES = 200;
const MAX_THREADS = 1_000;

const text = (value: unknown, name: string): string | undefined => {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || value.trim() === "" || value.includes("\0")) return fail("invalid", `${name} must be a string.`);
  return value;
};

const quoteParameter = (entry: readonly [string, string]) => `'${entry.join("=").replaceAll("'", "'\\''")}'`;

/**
 * The coding harness (HARNESS.md): the person's repositories, and a worktree and branch per task.
 * It never writes in his folder. A task's files are the agent's, so Git here runs nothing they name.
 */
export class Harness {
  readonly tools: Tools;
  private readonly worktrees: string;
  private readonly git: Git;
  private readonly state: State;
  private readonly globalConfig: string;
  private readonly projects = new Map<string, ProjectInfo>();
  private readonly inFlight = new Map<string, Promise<Record<string, unknown>>>();
  private recovered: Promise<void> | undefined;
  private readonly log: (message: string) => void;
  private readonly userHome: string | undefined;
  private readonly engineTools: string;

  constructor(input: { baseDir: string; worktrees: string; userHome: string | undefined; path: string; log: (message: string) => void }) {
    this.log = input.log;
    this.userHome = input.userHome;
    this.tools = findTools(input.userHome, input.path);
    mkdirSync(input.worktrees, { recursive: true, mode: 0o700 });
    this.worktrees = real(input.worktrees);
    const folder = join(input.baseDir, "harness");
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    this.globalConfig = join(folder, "gitconfig");
    writeFileSync(this.globalConfig, "", { mode: 0o600 });
    const programs = new Programs(join(folder, "programs.gitconfig"), this.tools.find("git-lfs"));
    this.git = new Git({ path: this.tools.path, globalConfig: this.globalConfig, programs, home: input.baseDir });
    this.state = new State(join(folder, "state.json"));
    this.engineTools = join(folder, "bin");
    mkdirSync(this.engineTools, { recursive: true, mode: 0o700 });
    writeFileSync(join(this.engineTools, "git"), engineGit(this.worktrees, this.tools.find("git")), { mode: 0o700 });
  }

  /**
   * What T3, Codex and its commands run with: the person's tools, and Git that starts nothing by
   * itself. T3's and Codex's own Git stays out of task folders; the agent's commands get the person's.
   */
  get environment(): NodeJS.ProcessEnv {
    return {
      PATH: `${this.engineTools}${delimiter}${this.tools.path}`,
      REMY_AGENT_PATH: this.tools.path,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: this.globalConfig,
      GIT_CONFIG_PARAMETERS: this.git.config.map(quoteParameter).join(" "),
      GIT_TERMINAL_PROMPT: "0",
      GIT_LFS_SKIP_SMUDGE: "1",
    };
  }

  /** Runs an action once per `commandId`, whether it is repeated now or after a restart. */
  async once<A extends { readonly result: Record<string, unknown> }>(
    commandId: unknown,
    run: () => Promise<A> | A,
  ): Promise<A | { readonly result: Record<string, unknown> }> {
    if (typeof commandId !== "string" || commandId === "" || commandId.length > 200) return fail("invalid", "commandId must be a short string.");
    await this.recover();
    const known = this.state.command(commandId);
    if (known) return { result: known };
    const running = this.inFlight.get(commandId);
    if (running) return { result: await running };
    const handled = Promise.resolve().then(run);
    const result = handled.then((value) => value.result);
    result.catch(() => {});
    this.inFlight.set(commandId, result);
    try {
      const value = await handled;
      if (this.state.command(commandId) === undefined) this.state.saveCommand(commandId, value.result);
      return value;
    } finally {
      this.inFlight.delete(commandId);
    }
  }

  /** Undoes tasks an earlier helper died while preparing. Nothing ran in them, so nothing is lost. */
  private recover(): Promise<void> {
    this.recovered ??= (async () => {
      for (const task of this.state.tasks) if (!task.launched) await this.abandon(task.threadId);
    })();
    return this.recovered;
  }

  async handle(method: string, params: Record<string, unknown>): Promise<Record<string, unknown> | undefined> {
    switch (method) {
      case "project.open":
        return this.open(params);
      case "project.branches":
        return this.branches(params);
      case "tools.list":
        return { tools: this.tools.list() };
      default:
        return undefined;
    }
  }

  /**
   * What the person's own settings say to ignore: often keys and other private files, which must
   * never come along with his uncommitted work.
   */
  private async ignores(root: string): Promise<Ignores> {
    if (this.userHome === undefined) return [];
    const his = new Git({ path: this.tools.path, home: this.userHome });
    const { text, exitCode } = await his.run(root, ["config", "-z", "--path", "--get", "core.excludesFile"], { allow: [1] });
    return ["-c", `core.excludesFile=${exitCode === 0 ? text.replace(/\0$/, "") : join(this.userHome, ".config", "git", "ignore")}`];
  }

  // ---- projects

  private async open(params: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (!this.tools.find("git")) return refuse("gitMissing", "Git isn't installed on this Mac. Install Apple's command line tools, then try again.");
    let project: ProjectInfo;
    try {
      project = await inspect(this.git, params.path, (id) => this.state.setup(id), () => this.tools.find("git-lfs") !== undefined, (root) => this.ignores(root));
    } catch (error) {
      if (!(error instanceof GitError)) throw error;
      this.log(`project.open: ${error.message}`);
      return refuse("unreadableRepository", "Git can't read this repository. Open it in Terminal and run git status to see why.");
    }
    if (inside(project.root, this.worktrees)) return refuse("taskWorktree", "This folder belongs to one of Remy's own tasks. Choose the project it came from.");
    this.projects.set(project.projectId, project);
    const { commonDir: _, ...shown } = project;
    return shown;
  }

  private project(projectId: unknown): ProjectInfo {
    const project = typeof projectId === "string" ? this.projects.get(projectId) : undefined;
    return project ?? fail("stale", "Open this project first.", { reason: "projectClosed", detail: "This project isn't open. Open it again." });
  }

  private async branches(params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const project = this.project(params.projectId);
    const query = text(params.query, "query")?.toLowerCase();
    const [current, refs] = await Promise.all([
      this.git.ask(project.root, ["symbolic-ref", "--quiet", "--short", "HEAD"]),
      this.git.run(project.root, ["for-each-ref", "--sort=-committerdate", "--format=%(refname)", "refs/heads", "refs/remotes"]),
    ]);
    const branches = refs.text
      .split("\n")
      .filter((ref) => ref !== "" && !/^refs\/remotes\/[^/]+\/HEAD$/.test(ref))
      .map((ref) => ({ remote: ref.startsWith("refs/remotes/"), name: ref.replace(/^refs\/(?:heads|remotes)\//, "") }))
      .filter(({ name }) => query === undefined || name.toLowerCase().includes(query))
      .map(({ name, remote }) => ({ name, remote, current: !remote && name === current, default: !remote && name === project.defaultBranch }));
    branches.sort((a, b) => Number(b.current) - Number(a.current) || Number(b.default) - Number(a.default) || Number(a.remote) - Number(b.remote));
    return { branches: branches.slice(0, MAX_BRANCHES) };
  }

  // ---- tasks

  /** Checks everything a new task needs before anything is made. */
  async plan(workspace: unknown, prompt: string, titled: unknown): Promise<Plan> {
    await this.recover();
    if (typeof workspace !== "object" || workspace === null || Array.isArray(workspace)) return fail("invalid", "workspace must be an object.");
    const wanted = workspace as Record<string, unknown>;
    const project = this.project(wanted.projectId);
    if (!existsSync(project.root)) return refuse("notFound", "That folder isn't there any more.");
    const title = (text(titled, "title") ?? prompt.split("\n").find((line) => line.trim())?.trim() ?? "Task").slice(0, TITLE_LENGTH).trim();
    const fromOrigin = wanted.startFromOrigin === true;
    const named = text(wanted.base, "workspace.base") ?? (fromOrigin ? project.defaultBranch : undefined);
    const { base, commit } = await resolveBase(
      this.git,
      project.root,
      fromOrigin && named !== undefined ? `origin/${named.replace(/^origin\//, "")}` : named,
    );
    const includeUncommitted = wanted.includeUncommitted === true;
    if (includeUncommitted && commit !== (await this.git.line(project.root, ["rev-parse", "HEAD"]))) {
      return refuse("uncommittedNeedsCurrent", "Your uncommitted changes can only come along when the task starts from the commit you have open.");
    }
    const place = await choosePlace(this.git, { root: project.root, projectId: project.projectId, worktrees: this.worktrees, title });
    return {
      ...place,
      projectId: project.projectId,
      root: project.root,
      commonDir: project.commonDir,
      base,
      baseCommit: commit,
      title,
      lfs: project.lfs === "ready",
      includeUncommitted,
      ...(fromOrigin ? { note: "Started from the last copy fetched from the remote." } : {}),
    };
  }

  /** Remembers a task before its worktree exists, so a helper that dies meanwhile can undo it. */
  begin(
    plan: Plan,
    input: { threadId: string; turnId: string; commandId: string | undefined; mode: TurnMode; model: string; effort: string | undefined },
  ) {
    const now = new Date().toISOString();
    this.state.saveTask({
      threadId: input.threadId,
      projectId: plan.projectId,
      root: plan.root,
      commonDir: plan.commonDir,
      path: plan.path,
      branch: plan.branch,
      base: plan.base,
      baseCommit: plan.baseCommit,
      title: plan.title,
      createdAt: now,
      updatedAt: now,
      turnId: input.turnId,
      firstTurnId: input.turnId,
      mode: input.mode,
      model: input.model,
      launched: false,
      ...(input.commandId === undefined ? {} : { commandId: input.commandId }),
      ...(input.effort === undefined ? {} : { effort: input.effort }),
    });
  }

  /** Makes the worktree and brings uncommitted work along, reporting each stage. */
  async build(plan: Plan, signal: AbortSignal, stage: SetupStage) {
    let at: "worktree" | "uncommitted" = "worktree";
    try {
      stage("worktree", "running");
      // Read his folder at once: the copy is of the moment he asked.
      const snapshot = plan.includeUncommitted ? this.ignores(plan.root).then((ignores) => snapshotUncommitted(this.git, plan.root, ignores, signal)) : undefined;
      snapshot?.catch(() => {});
      const incomplete = await createWorktree(this.git, { ...plan, commit: plan.baseCommit, signal });
      const notes = [plan.note, incomplete].filter((note) => note !== undefined).join(" ");
      stage("worktree", "done", notes || undefined);
      if (!snapshot) return;
      at = "uncommitted";
      stage("uncommitted", "running");
      const tree = await snapshot;
      if (tree === undefined) return stage("uncommitted", "skipped", "There was nothing uncommitted.");
      await applyUncommitted(this.git, plan.path, tree, signal);
      stage("uncommitted", "done");
    } catch (error) {
      if (error instanceof GitError) this.log(`${at}: ${error.message}`);
      stage(at, "failed", signal.aborted ? "Stopped." : failureOf(at, error));
      throw error;
    }
  }

  /** Removes a task nothing ever ran in, with its worktree and branch. */
  async abandon(threadId: string) {
    const task = this.state.task(threadId);
    if (!task || task.launched) return;
    try {
      if (existsSync(task.root)) await undoWorktree(this.git, { ...task, commit: task.baseCommit });
    } catch (error) {
      return this.log(`undo failed: ${error instanceof Error ? error.message : "error"}`);
    }
    this.state.dropTask(threadId);
  }

  update(threadId: string, change: { readonly launched?: true; readonly outcome?: TurnOutcome }) {
    const task = this.state.task(threadId);
    if (task) this.state.saveTask({ ...task, ...change, updatedAt: new Date().toISOString() });
  }

  /** A new turn began, so how the last one ended no longer describes the task. */
  resumed(threadId: string, change: { turnId: string; mode: TurnMode; model: string; effort: string | undefined }) {
    const task = this.state.task(threadId);
    if (!task) return;
    const { outcome: _, effort: __, ...kept } = task;
    const { effort, ...rest } = change;
    this.state.saveTask({ ...kept, ...rest, ...(effort === undefined ? {} : { effort }), updatedAt: new Date().toISOString() });
  }

  task(threadId: string): Task | undefined {
    return this.state.task(threadId);
  }

  /** Where a task's next turn runs. */
  folder(task: Task): string {
    if (existsSync(join(task.path, ".git"))) return task.path;
    return fail("stale", "This task's folder is gone.", { reason: "workspaceMissing", detail: "This task's folder is gone. Restore it to go on." });
  }

  checkForgettable(threadId: string) {
    const task = this.state.task(threadId);
    if (task && existsSync(task.path)) fail("busy", "Remove this task's folder first.", { reason: "workspaceKept", detail: "Remove this task's folder first." });
  }

  forget(threadId: string) {
    this.state.dropTask(threadId);
  }

  async threads(params: Record<string, unknown>, live: (threadId: string) => { status: ThreadStatus; turnId: string } | undefined) {
    await this.recover();
    const projectId = text(params.projectId, "projectId");
    const tasks = this.state.tasks
      .filter((task) => projectId === undefined || task.projectId === projectId)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return {
      more: tasks.length > MAX_THREADS,
      threads: tasks.slice(0, MAX_THREADS).map((task) => {
        const now = live(task.threadId);
        return {
          threadId: task.threadId,
          projectId: task.projectId,
          title: task.title,
          status: now?.status ?? ended(task.outcome),
          branch: task.branch,
          base: task.base,
          path: task.path,
          model: task.model,
          ...(task.effort === undefined ? {} : { effort: task.effort }),
          mode: task.mode,
          createdAt: task.createdAt,
          updatedAt: task.updatedAt,
          workspaceMissing: task.launched && !existsSync(join(task.path, ".git")),
          ...(now === undefined ? {} : { turnId: now.turnId }),
        };
      }),
    };
  }
}

const failureOf = (at: "worktree" | "uncommitted", error: unknown): string => {
  if (error instanceof ProtocolError) return error.message;
  if (error instanceof GitError && /No space left/i.test(error.stderr)) return "There isn't enough free space on this Mac for a copy of the project.";
  return at === "worktree" ? "Git couldn't make a folder for this task." : "Your uncommitted changes couldn't be copied.";
};

/** Without an outcome the helper died in the middle of the turn, which stopped it. */
const ended = (outcome: TurnOutcome | undefined): ThreadStatus =>
  outcome === "completed" ? "completed" : outcome === undefined || outcome === "stopped" ? "stopped" : "failed";

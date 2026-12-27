import { existsSync } from "node:fs";
import type { Folder } from "../../../../../runner/src/protocol.ts";
import { fail, text } from "../protocol.ts";
import { remoteName } from "./changes.ts";
import { GitError, inside, type Git } from "./git.ts";
import { currentBranch, inspect, refuse, repositoryAt, type Ignores, type ProjectInfo } from "./projects.ts";
import type { State } from "./state.ts";
import type { Tools } from "./tools.ts";
import { choosePlace, resolveBase } from "./worktree.ts";
import { pinnedBase } from "./planCheckout.ts";

export interface Plan {
  readonly projectId: string;
  readonly root: string;
  readonly commonDir: string;
  /** The only repository its worktree may be made in. */
  readonly repository?: string;
  readonly path: string;
  readonly branch: string;
  readonly base: string;
  readonly baseCommit: string;
  readonly pinned?: true;
  readonly title: string;
  readonly lfs: boolean;
  readonly includeUncommitted: boolean;
  /** The remote's branch to bring up to date before the task starts from it. */
  readonly fetch?: string;
  /** An earlier helper ended while making this task's worktree. */
  readonly again?: boolean;
  /** His uncommitted work, when that helper had already copied it. */
  readonly copied?: string;
}

const TITLE_LENGTH = 60;
const MAX_BRANCHES = 200;

interface Context {
  readonly git: Git;
  readonly state: State;
  readonly worktrees: string;
  readonly tools: Tools;
  readonly log: (message: string) => void;
  readonly ignores: (root: string) => Promise<Ignores>;
}

export class OpenProjects {
  private readonly projects = new Map<string, ProjectInfo>();
  private readonly context: Context;

  constructor(context: Context) {
    this.context = context;
  }

  async open(params: Record<string, unknown>) {
    if (!this.context.tools.find("git")) return refuse("gitMissing", "Git isn't installed on this Mac. Install Apple's command line tools, then try again.");
    let project: ProjectInfo;
    try {
      project = await inspect(this.context.git, params.path, (id) => this.context.state.setup(id), () => this.context.tools.find("git-lfs") !== undefined, (root) => this.context.ignores(root));
    } catch (error) {
      if (!(error instanceof GitError)) throw error;
      this.context.log(`project.open: ${error.message}`);
      return refuse("unreadableRepository", "Git can't read this repository. Open it in Terminal and run git status to see why.");
    }
    if (inside(project.root, this.context.worktrees)) return refuse("taskWorktree", "This folder belongs to one of Remy's own tasks. Choose the project it came from.");
    this.projects.set(project.projectId, project);
    const { commonDir: _, ...shown } = project;
    return shown;
  }

  /**
   * Open projects as the Brain may name them, each looked at now: another repository can be in its folder since. To the
   * Brain that one is another folder, so work for the one before never reaches it.
   */
  async offered(projectIds: readonly unknown[]): Promise<Array<{ readonly projectId: string; readonly repository: string; readonly folder: Folder }>> {
    const looked = await Promise.all(
      projectIds.map(async (projectId) => {
        try {
          const { root, commonDir } = this.get(projectId);
          // Before the look, so that one put there during it isn't taken for the one that was seen.
          const repository = repositoryAt(commonDir) ?? refuse("notFound", "That folder isn't there any more.");
          return { ...(await this.open({ path: root })), repository };
        } catch (error) {
          this.context.log(`folder: ${error instanceof Error ? error.message : "error"}`);
          return undefined;
        }
      }),
    );
    return looked.flatMap((project, at) => {
      if (project?.projectId !== projectIds[at]) return [];
      const { projectId, repository, name, remote, branch } = project!;
      return [{ projectId, repository, folder: { folder: `${projectId}.${repository}`, name, ...(remote?.host === "github.com" ? { repo: `${remote.owner}/${remote.name}` } : {}), ...(branch === undefined ? {} : { branch }) } }];
    });
  }

  get(projectId: unknown): ProjectInfo {
    const project = typeof projectId === "string" ? this.projects.get(projectId) : undefined;
    return project ?? fail("stale", "Open this project first.", { reason: "projectClosed", detail: "This project isn't open. Open it again." });
  }

  async branches(params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const project = this.get(params.projectId);
    const query = text(params.query, "query")?.toLowerCase();
    const [current, refs] = await Promise.all([
      currentBranch(this.context.git, project.root),
      this.context.git.run(project.root, ["for-each-ref", "--sort=-committerdate", "--format=%(refname)", "refs/heads", "refs/remotes"]),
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

  /** Checks everything a new task needs before anything is made. */
  async plan(workspace: unknown, prompt: string, titled: unknown): Promise<Plan> {
    if (typeof workspace !== "object" || workspace === null || Array.isArray(workspace)) return fail("invalid", "workspace must be an object.");
    const wanted = workspace as Record<string, unknown>;
    const project = this.get(wanted.projectId);
    if (!existsSync(project.root)) return refuse("notFound", "That folder isn't there any more.");
    const title = (text(titled, "title") ?? prompt.split("\n").find((line) => line.trim())?.trim() ?? "Task").slice(0, TITLE_LENGTH).trim();
    const fromOrigin = wanted.startFromOrigin === true;
    const pinned = wanted.pinned === true;
    if (pinned && (fromOrigin || wanted.includeUncommitted || typeof wanted.repository !== "string" || repositoryAt(project.commonDir) !== wanted.repository)) {
      return refuse("unknownBase", "Reopen the earlier task's original folder and try again.");
    }
    const named = text(wanted.base, "workspace.base") ?? (fromOrigin ? project.defaultBranch : undefined);
    const remote = fromOrigin ? ((await remoteName(this.context.git, project.root)) ?? refuse("noRemote", "This project has no remote to start from.")) : undefined;
    const remoteBranch = remote === undefined ? undefined : (named ?? "").startsWith(`${remote}/`) ? named!.slice(remote.length + 1) : (named ?? refuse("unknownBase", "This project's remote has no default branch. Choose a branch."));
    const { base, commit } = pinned ? await pinnedBase(this.context.git, project.root, named)
      : await resolveBase(this.context.git, project.root, remoteBranch === undefined ? named : `${remote}/${remoteBranch}`, remote !== undefined);
    const includeUncommitted = wanted.includeUncommitted === true;
    if (includeUncommitted && commit !== (await this.context.git.line(project.root, ["rev-parse", "HEAD"]))) {
      return refuse("uncommittedNeedsCurrent", "Your uncommitted changes can only come along when the task starts from the commit you have open.");
    }
    const place = await choosePlace(this.context.git, { root: project.root, projectId: project.projectId, worktrees: this.context.worktrees, title });
    return {
      ...place,
      projectId: project.projectId,
      root: project.root,
      commonDir: project.commonDir,
      ...(typeof wanted.repository === "string" ? { repository: wanted.repository } : {}),
      base,
      baseCommit: commit,
      ...(pinned && { pinned: true as const }),
      title,
      lfs: project.lfs === "ready",
      includeUncommitted,
      // His uncommitted work fits only the commit he has open, so that one stays.
      ...(remoteBranch === undefined || includeUncommitted ? {} : { fetch: remoteBranch }),
    };
  }
}

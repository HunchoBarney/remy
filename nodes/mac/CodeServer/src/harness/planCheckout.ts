import { isWorktree, type Git } from "./git.ts";
import { projectIdOf, refuse, repositoryAt } from "./projects.ts";
import type { Task } from "./state.ts";

type Place = Pick<Task, "threadId" | "path" | "commonDir" | "projectId" | "repository">;
const full = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

export async function pinnedBase(git: Git, root: string, base?: string) {
  if (!base || !full.test(base) || await git.ask(root, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${base}^{commit}`]) !== base) {
    return refuse("unknownBase", "The earlier task's exact commit isn't here. Restore it in the original folder and try again.");
  }
  return { base, commit: base };
}

export async function taskCheckout(git: Git, task: Place) {
  const { path, projectId, commonDir, repository } = task;
  const same = () => repository && repositoryAt(commonDir) === repository && projectIdOf(commonDir) === projectId && isWorktree(task);
  if (!same()) return;
  await git.guard(path);
  const head = await git.line(path, ["rev-parse", "--verify", "HEAD^{commit}"]);
  if (!full.test(head) || (await git.submodules(path)).length || await git.line(path, ["replace", "-l"])) return;
  const { text } = await git.run(path, ["status", "--porcelain", "-z", "--untracked-files=normal", "--ignore-submodules=dirty"]);
  if (!same() || head !== await git.line(path, ["rev-parse", "HEAD"])) return;
  return { folder: `${projectId}.${repository}`, head: text ? null : head };
}

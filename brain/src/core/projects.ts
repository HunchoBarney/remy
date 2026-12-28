import type { Project, Run } from "../core-contract.ts";
import { folderOn, moveFolders, projectPrefix } from "./project-settings.ts";
import { CoreError, type CoreStore } from "./store.ts";
import type { Work } from "./work.ts";

export const FOLDER_CHANGED = "Check the project folder in Create, then choose the project and Mac again.";

function offeredFolder(store: CoreStore, project: string, runner: string, repo?: string) {
  const current = store.get("project", project);
  if (!current || current.archived) return;
  const folder = folderOn(store, runner, current, repo ?? current.repos[0]?.repo);
  return store.need("runner", runner).folders?.some((one) => one.folder === folder) ? folder : undefined;
}

export function expectFolder(store: CoreStore, project: string, runner: string, folder: string | null): void {
  if (!folder || folder !== offeredFolder(store, project, runner)) throw new CoreError("refused", FOLDER_CHANGED);
}

function standalone(work: Work, run: Run) {
  if (!work.billing || run.parent || run.retry || run.scheduled || run.merge || !run.runner || work.store.get("runner", run.runner)?.kind !== "mac") return;
  const thread = work.store.need("thread", run.thread);
  if (!thread.project || thread.plan || thread.pin || thread.workspace || thread.parent) return;
  return { project: thread.project, runner: run.runner };
}

export function changedStart(work: Work, run: Run) {
  const place = standalone(work, run);
  if (!place) return false;
  const start = work.unanswered(run);
  return !!start && (!start.folder || start.project?.id !== place.project || start.folder !== offeredFolder(work.store, place.project, place.runner, run.repo));
}

export function pendingFolders(work: Work, mac?: string) {
  if (!work.billing) return;
  const waiting = work.activeRuns().flatMap((run) => {
    if ((mac && run.runner !== mac) || (run.sent && !(run.stopping && work.goesOn(run.id)))) return [];
    const place = standalone(work, run);
    if (!place) return [];
    const folder = offeredFolder(work.store, place.project, place.runner, run.repo);
    return [{ run, ...place, folder }];
  });
  return () => {
    for (const { run, project, runner, folder } of waiting) {
      if (folder && offeredFolder(work.store, project, runner, run.repo) === folder) continue;
      if (run.sent) work.stopForFolder(run);
      else work.moveRun(run.id, "failed", { reason: FOLDER_CHANGED });
    }
  };
}

export function setProject(work: Work, project: Project, changed: Partial<Project>): Project {
  const { store } = work;
  if ("name" in changed && !changed.name) delete changed.name;
  if (changed.prefix && changed.prefix !== project.prefix) changed.prefix = projectPrefix(store, changed.prefix, true);
  else delete changed.prefix;
  const check = changed.folders || changed.repos || "archived" in changed ? pendingFolders(work) : undefined;
  moveFolders(store, project.id, changed.folders ?? []);
  if (changed.folders) for (const { runner, folder } of project.folders) store.firstSeen(runner, folder);
  const updated = store.set("project", project, changed);
  check?.();
  return updated;
}

/** `everything`: its threads and issues go too, and its bots stay, paused, because they were made to work here. */
export function deleteProject(work: Work, name: string, everything?: true): void {
  const { store } = work;
  store.need("project", name);
  const threads = store.all("thread", { project: name }), issues = store.all("issue", { project: name }), agents = store.all("agent", { project: name });
  if (!everything && (threads.length || issues.length || agents.length)) throw new CoreError("refused", "This project still has work in it. Archive it instead.");
  const gone = new Set([...threads, ...issues].map(({ id }) => id));
  if (work.activeRuns().some(({ thread, issue }) => gone.has(thread) || (issue && gone.has(issue)))) throw new CoreError("refused", "Stop its work before deleting this project.");
  for (const told of store.all("instruction", { project: name })) work.dropInstruction(told.id);
  for (const plan of store.all("plan", { project: name })) work.plans.drop(plan);
  for (const { id } of threads) work.deleteThread(id);
  for (const { id } of issues) work.deleteIssue(id);
  for (const agent of agents) {
    // A deleted one is only a name on its threads now, and takes no other change.
    if (agent.deleted) store.set("agent", agent, { project: undefined });
    else work.updateAgent(agent.id, { project: null, paused: true });
  }
  store.remove("project", name);
}

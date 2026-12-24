import { CoreError } from "./store.ts";
import type { Work } from "./work.ts";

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

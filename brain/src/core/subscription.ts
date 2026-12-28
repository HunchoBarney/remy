import type { Agent, AgentDraft, Run, Runner, Thread } from "../core-contract.ts";
import { unavailable } from "./plan-checkout.ts";
import { folderOn } from "./project-settings.ts";
import { BRAIN_RUNNER, isCallThread, REMY_AGENT } from "./states.ts";
import { CoreError, type CoreStore } from "./store.ts";

export const CONNECT = "Open Create on your Mac and connect ChatGPT with Codex access.";
export const DEVICE_ONLY = "Your subscription can run coding tasks on a Mac, not server bots or team planning. Choose a single coding agent in Create.";

export function deviceProblem(runner?: Runner): string | undefined {
  if (!runner || runner.kind !== "mac" || !runner.online || !runner.engines.includes("codex")) return CONNECT;
  if (runner.codex === "limited") return "ChatGPT has reached its limit. Check Usage in ChatGPT, then reconnect in Create when it resets.";
  if (runner.codex === "refused") return "ChatGPT declined access. Reconnect in Create with a plan that allows Codex and enable token sharing.";
  if (runner.codex !== "managed") return CONNECT;
}

export function folderProblem(store: CoreStore, runner: string, projectId?: string, repo?: string): string | undefined {
  const project = projectId && store.get("project", projectId);
  if (project && !project.archived) {
    const folder = folderOn(store, runner, project, repo ?? project.repos[0]?.repo);
    if (folder && store.need("runner", runner).folders?.some((offer) => offer.folder === folder)) return;
  }
  return "Open this project's folder in Remy on the chosen Mac, then try again.";
}

export function retryPolicy(thread: Thread, agent: Agent): string {
  return JSON.stringify([thread.agent, thread.plan, thread.base, thread.issue, thread.model, thread.effort, agent.model, agent.effort]);
}

export function retryFolder(store: CoreStore, thread: Thread, runner: string): string | undefined {
  const { workspace, project, pin } = thread;
  const first = workspace && store.get("run", workspace.id);
  if (!workspace || workspace.runner !== runner || !first || first.thread !== thread.id || first.runner !== runner ||
      (thread.runner && thread.runner !== runner) || !project) return;
  const current = store.get("project", project);
  if (!current || current.archived || (pin && (pin.refused || unavailable(store, pin, runner, project)))) return;
  const folder = pin?.folder ?? folderOn(store, runner, current, workspace.repo);
  if (store.get("runner", runner)?.folders?.some((one) => one.folder === folder)) return folder;
}

export function botProblem(store: CoreStore, bot: Partial<AgentDraft>): string | undefined {
  if (!bot.project || !bot.tools?.includes("code") && bot.tools !== "all") return DEVICE_ONLY;
  if (!bot.runner || bot.runner === BRAIN_RUNNER) return "Choose a project on a Mac with ChatGPT connected for this coding bot.";
  const problem = deviceProblem(store.get("runner", bot.runner));
  if (problem) return problem;
  return folderProblem(store, bot.runner, bot.project);
}

export const subscriptionWork = (thread: Thread) => Boolean(thread.agent !== REMY_AGENT || thread.runner || thread.workspace ||
  thread.project || thread.issue || thread.plan || (thread.parent && !isCallThread(thread.id)) || thread.base || thread.include_uncommitted || thread.subscription_only);

export function codingProblem(store: CoreStore, thread: Pick<Thread, "project" | "workspace" | "issue">, run: Pick<Run, "runner" | "agent" | "issue" | "repo" | "sent">): string | undefined {
  const problem = deviceProblem(store.get("runner", run.runner ?? ""));
  if (problem) return problem;
  const who = store.need("agent", run.agent);
  if (who.tools !== "all" && !who.tools.includes("code")) return DEVICE_ONLY;
  if (who.kind === "bot" && (!who.project || who.project !== thread.project || who.runner !== run.runner)) {
    return "Use this bot's saved project and Mac, or choose another coding agent.";
  }
  const issue = run.issue ?? thread.issue;
  if (issue && store.need("issue", issue).project !== thread.project) return "Choose the project this issue belongs to.";
  if (!run.sent && thread.workspace?.runner !== run.runner) return folderProblem(store, run.runner!, thread.project, run.repo);
  return;
}

export function routeProblem(store: CoreStore, thread: Thread, run: Pick<Run, "runner" | "agent" | "parent" | "scheduled" | "issue" | "repo" | "sent">): string | undefined {
  if (run.runner !== BRAIN_RUNNER) return codingProblem(store, thread, run);
  if (run.agent !== REMY_AGENT || run.parent || run.scheduled || run.issue || subscriptionWork(thread) || store.all("plan", { thread: thread.id }).length) return DEVICE_ONLY;
}

export function requireRoute(problem?: string): void {
  if (problem) throw new CoreError("refused", problem);
}

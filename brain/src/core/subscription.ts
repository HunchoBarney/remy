import type { AgentDraft, Run, Runner, Thread } from "../core-contract.ts";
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

export function botProblem(store: CoreStore, bot: Partial<AgentDraft>): string | undefined {
  if (!bot.project || !bot.tools?.includes("code") && bot.tools !== "all") return DEVICE_ONLY;
  if (!bot.runner || bot.runner === BRAIN_RUNNER) return "Choose a project on a Mac with ChatGPT connected for this coding bot.";
  const problem = deviceProblem(store.get("runner", bot.runner));
  if (problem) return problem;
  const project = store.get("project", bot.project);
  if (!project || project.archived || (!project.repos.length && !project.folders.some((folder) => folder.runner === bot.runner))) return "Choose a project with a repository or a folder on this Mac.";
}

export const subscriptionWork = (thread: Thread) => Boolean(thread.agent !== REMY_AGENT || thread.runner || thread.workspace ||
  thread.project || thread.issue || thread.plan || (thread.parent && !isCallThread(thread.id)) || thread.base || thread.include_uncommitted || thread.subscription_only);

export function routeProblem(store: CoreStore, thread: Thread, run: Pick<Run, "runner" | "agent" | "parent" | "scheduled" | "issue">): string | undefined {
  if (run.runner !== BRAIN_RUNNER) {
    const problem = deviceProblem(store.get("runner", run.runner ?? ""));
    if (problem) return problem;
    const who = store.need("agent", run.agent);
    if (who.tools !== "all" && !who.tools.includes("code")) return DEVICE_ONLY;
    return;
  }
  if (run.agent !== REMY_AGENT || run.parent || run.scheduled || run.issue || subscriptionWork(thread) || store.all("plan", { thread: thread.id }).length) return DEVICE_ONLY;
}

export function requireRoute(problem?: string): void {
  if (problem) throw new CoreError("refused", problem);
}

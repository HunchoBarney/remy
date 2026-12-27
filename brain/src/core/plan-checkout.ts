import type { FolderCheckout, Plan, PlanPiece, Run, Thread } from "../core-contract.ts";
import { BRAIN_RUNNER } from "./states.ts";
import type { CoreStore } from "./store.ts";

type Pin = NonNullable<Thread["pin"]>;

export function planPlace(store: CoreStore, thread: Thread, run: Run, folder?: string): Run["planPlace"] {
  const plan = thread.plan && store.get("plan", thread.plan);
  if (!plan || thread.project !== plan.project) return;
  const piece = plan.pieces.find((one) => one.thread === thread.id && one.state === "going");
  if (!piece || piece.runner !== run.runner || !plan.pieces.some((next) => next.runner !== BRAIN_RUNNER && next.after.includes(piece.id))) return;
  if (thread.workspace) {
    const first = store.get("run", thread.workspace.id);
    return first?.thread === thread.id && first.runner === run.runner ? first.planPlace : undefined;
  }
  if (folder) return { folder, workspace: run.id };
}

export function completedCheckout(store: CoreStore, run: Run, checkout: FolderCheckout): boolean {
  const thread = store.need("thread", run.thread);
  return Boolean(run.sent && run.planPlace?.folder === checkout.folder && run.planPlace.workspace === checkout.workspace
    && thread.workspace?.id === checkout.workspace && thread.workspace.runner === run.runner
    && (!run.repo || run.repo.toLowerCase() === thread.workspace.repo?.toLowerCase()));
}

export function planInput(store: CoreStore, plan: Plan, piece: PlanPiece): Pin | string | undefined {
  if (piece.runner === BRAIN_RUNNER) return;
  let pin: Pin | undefined;
  for (const parent of plan.pieces) {
    if (!piece.after.includes(parent.id) || parent.runner === BRAIN_RUNNER || parent.state !== "done") continue;
    if (piece.runner !== parent.runner) return `Start a new plan with this task and “${parent.title}” on the same computer.`;
    const run = parent.finished && store.get("run", parent.finished);
    if (!run || run.thread !== parent.thread || run.runner !== parent.runner || !run.checkout) {
      return `Remy couldn't verify the final commit of “${parent.title}”. Check its worktree and start a new plan from the reviewed commit.`;
    }
    const { head, folder, workspace } = run.checkout;
    const repo = store.get("run", workspace)?.repo?.toLowerCase();
    if (!head) return `“${parent.title}” has uncommitted changes. Review and commit them there, then start a new plan from that commit.`;
    if (pin && (pin.folder !== folder || pin.repo !== repo || pin.head !== head)) return "These tasks finished on different revisions. Combine their changes in one commit and start a new plan from it.";
    pin = { project: plan.project, runner: piece.runner, folder, repo, head };
  }
  return pin;
}

export function unavailable(store: CoreStore, pin: Pin, runner?: string, project?: string): string | undefined {
  const device = store.get("runner", pin.runner);
  if (device && device.kind !== "mac") return "Use the same local Mac folder for both coding tasks in a new plan.";
  if (!device?.pins) return "Update Remy on the computer that made the changes, then try again.";
  const current = store.get("project", pin.project);
  if (runner !== pin.runner || project !== pin.project || current?.repos[0]?.repo.toLowerCase() !== pin.repo
    || !current?.folders.some((one) => one.runner === runner && one.folder === pin.folder)
    || !device.folders?.some((one) => one.folder === pin.folder)) return "Reopen the original folder on the computer that made the changes, then try again.";
}

import type { FolderCheckout, Plan, PlanInput, PlanPiece, Run, RunnerCommand, Thread } from "../core-contract.ts";
import { lastEnd } from "./last-end.ts";
import { folderOn } from "./project-settings.ts";
import { ACTIVE, BRAIN_RUNNER } from "./states.ts";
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

export function planInput(store: CoreStore, plan: Plan, piece: PlanPiece, manual = false): Pin | string | undefined {
  if (piece.runner === BRAIN_RUNNER) return;
  const parents = [...new Set(piece.after)].flatMap((id) => plan.pieces.find((one) => one.id === id && one.runner !== BRAIN_RUNNER) ?? []);
  if (piece.after.some((id) => !plan.pieces.some((one) => one.id === id))) return "An earlier task is missing. Check the plan before starting new work.";
  const failed = parents.find((one) => one.state === "failed");
  if (parents.length > 1 && parents.some((one) => one.state !== "done") &&
      !(manual && failed && parents.length === 2 && piece.after.length === 2 && parents.some((one) => one.state === "done")))
    return "Finish all the coding tasks first. A partial checkout can't be tested together.";
  const inputs: PlanInput[] = [];
  const different = "These tasks finished on different revisions. Combine their changes in one commit and start a new plan from it.";
  let pin: Pin | undefined;
  for (const parent of parents) {
    if (parent.state !== "done") continue;
    if (piece.runner !== parent.runner) return `Start a new plan with this task and “${parent.title}” on the same computer.`;
    const run = parent.finished && store.get("run", parent.finished);
    if (!run || run.thread !== parent.thread || run.runner !== parent.runner || !run.checkout) {
      return `Remy couldn't verify the final commit of “${parent.title}”. Check its worktree and start a new plan from the reviewed commit.`;
    }
    const { head, folder, workspace } = run.checkout;
    const repo = store.get("run", workspace)?.repo?.toLowerCase();
    if (!head) return `“${parent.title}” has uncommitted changes. Review and commit them there, then start a new plan from that commit.`;
    if (pin && (pin.folder !== folder || pin.repo !== repo)) return different;
    inputs.push({ run: run.id, head });
    pin = { project: plan.project, runner: piece.runner, folder, repo, head };
  }
  const [a, b] = inputs;
  if (!pin || !a || (!failed && inputs.every(({ head }) => head === a.head))) return pin;
  if (piece.after.length !== 2 || parents.length !== 2) return different;
  const changed = "The earlier tasks changed. Check their original plan and folder.";
  let failure: string | undefined;
  for (const parent of parents) {
    const thread = parent.thread && store.get("thread", parent.thread);
    if (!thread || thread.plan !== plan.id || thread.project !== plan.project || parent.runner !== piece.runner || thread.runner !== piece.runner || thread.agent !== parent.agent) return changed;
    if (store.all("run", { state: ACTIVE, thread: thread.id }).some((one) => !one.merge)) return changed;
    const id = lastEnd(store, thread.id)?.id;
    if (parent !== failed && id !== parent.finished) return changed;
    const run = id && store.get("run", id);
    if (!run || run.thread !== thread.id || run.runner !== piece.runner || run.agent !== parent.agent || run.state !== parent.state ||
        run.stopping || !run.sent || run.started_at === undefined || run.planPlace?.folder !== pin.folder) return changed;
    if (parent === failed) {
      if (!run.reportedFailure || thread.workspace?.id !== run.planPlace.workspace || thread.workspace.runner !== piece.runner) return changed;
      failure = run.id;
    } else if (!run.checkout || !completedCheckout(store, run, run.checkout)) return changed;
  }
  const place = { project: plan.project, runner: piece.runner, folder: pin.folder, repo: pin.repo };
  if (failure) return { ...place, head: a.head, partial: { run: a.run, failed: failure } };
  if (!b || a.run === b.run) return different;
  return { ...place, pair: [a, b] };
}

export function checkoutChanged(store: CoreStore, thread: Thread, run: Run, start: Extract<RunnerCommand, { op: "start" }>): boolean {
  if (start.workspace || run.runner === BRAIN_RUNNER) return false;
  const project = thread.project ? store.get("project", thread.project) : undefined;
  if (!start.folder || !store.need("runner", run.runner!).folders?.some(({ folder }) => folder === start.folder)) return true;
  const pin = thread.pin;
  if (!pin) return start.folder !== folderOn(store, run.runner!, project, run.repo);
  return !start.pinned || start.folder !== pin.folder || start.base !== pin.head ||
    JSON.stringify(start.pair) !== JSON.stringify(pin.pair) || JSON.stringify(start.partial) !== JSON.stringify(pin.partial);
}

export function pairChanged(store: CoreStore, thread: Thread, run: Run): string | undefined {
  const pin = thread.pin;
  if (!pin?.pair && !pin?.partial) return;
  const plan = thread.plan && store.get("plan", thread.plan);
  const piece = plan && plan.pieces.find((one) => one.thread === thread.id);
  const changed = "The original plan or its inputs changed. Check the plan before starting new work.";
  if (!plan || !piece || plan.state !== "started" || plan.project !== thread.project || thread.agent !== run.agent ||
      piece.agent !== run.agent || thread.runner !== run.runner || piece.runner !== run.runner || thread.base !== pin.head) return changed;
  const at = thread.workspace;
  const first = at && store.get("run", at.id);
  if (!pin.refused && at?.runner === pin.runner && at.base && (!pin.partial || at.base === pin.head) &&
      first?.thread === thread.id && first.runner === at.runner && store.all("run", { thread: thread.id }).some((prior) =>
        prior.id !== run.id && !prior.merge && prior.runner === at.runner && prior.created_at >= first.created_at &&
        prior.started_at !== undefined && prior.sent && !prior.pin_refused)) return;
  const current = planInput(store, plan, piece, !!pin.partial);
  if (!current || typeof current === "string" || current.folder !== pin.folder || current.repo !== pin.repo ||
      current.head !== pin.head || JSON.stringify(current.partial) !== JSON.stringify(pin.partial) || JSON.stringify(current.pair) !== JSON.stringify(pin.pair)) return changed;
}

export function unavailable(store: CoreStore, pin: Pin, runner?: string, project?: string): string | undefined {
  const device = store.get("runner", pin.runner);
  if (device && device.kind !== "mac") return "Use the same local Mac folder for both coding tasks in a new plan.";
  if (pin.partial && (!device?.plan_pairs || device.codex !== "managed" || !device.engines.includes("codex")))
    return "Update Remy and connect ChatGPT on the original Mac to check the partial run.";
  if (pin.pair && (!device?.plan_pairs || device.codex !== "managed" || !device.engines.includes("codex"))) {
    return "These tasks finished on different revisions. Update Remy and connect ChatGPT on their Mac to combine them.";
  }
  if (!device?.pins) return "Update Remy on the computer that made the changes, then try again.";
  const current = store.get("project", pin.project);
  if (runner !== pin.runner || project !== pin.project || current?.repos[0]?.repo.toLowerCase() !== pin.repo
    || !current?.folders.some((one) => one.runner === runner && one.folder === pin.folder)
    || !device.folders?.some((one) => one.folder === pin.folder)) return "Reopen the original folder on the computer that made the changes, then try again.";
}

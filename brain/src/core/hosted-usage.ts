import type { CoreEvent, HostedRunUsage, Run, Thread } from "../core-contract.ts";
import { BRAIN_RUNNER, isCallThread, REMY_AGENT } from "./states.ts";

export function personalHostedChat(chat: Thread | undefined): chat is Thread {
  return chat?.agent === REMY_AGENT && !isCallThread(chat.id) && !chat.source && !chat.about && !chat.parent &&
    !chat.project && !chat.issue && !chat.plan && !chat.runner && !chat.workspace && !chat.pin && !chat.base && !chat.include_uncommitted && !chat.subscription_only;
}

export function hostedReplyRun({ run, body }: CoreEvent): string | undefined {
  if (body.type === "message" && body.from === "agent" && (!body.agent || body.agent === REMY_AGENT) && !body.comment && !body.post && body.text) return run;
}

export function hostedRunUsage(run: Run | undefined, log: string): HostedRunUsage | undefined {
  if (run?.thread !== log || run.agent !== REMY_AGENT || run.runner !== BRAIN_RUNNER || run.state !== "done" ||
      !run.sent || run.root !== run.id || run.parent || run.scheduled || run.issue || run.cut || run.lost ||
      !run.usage || run.usage.session !== undefined) return;
  const { input, cached, output, cents } = run.usage;
  return { input, cached, output, cents };
}

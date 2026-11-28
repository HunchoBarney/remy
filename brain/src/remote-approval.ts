import { actionHash, type ApprovalKeys } from "./approval-keys.ts";

/**
 * The brain's part of a yes for a step another device asked for (remote-yes v3, docs/node-protocol.md). An ordinary
 * consequential step is approved by a tap or voice yes on the requester; JARA-165's relay owns that. Buying or paying
 * needs the requester's approval key (Face ID, Touch ID or Windows Hello): its signature over this confirm and the
 * action's hash. Either way the yes is bound to the action hash, recomputed from what the brain will forward.
 */

/** A held remote step as the relay keeps it: `args` exactly as forwarded, `prompt` exactly as shown, `said` the target's `kind`. */
export interface RemoteStep {
  confirm: string;
  requester: string;
  target: string;
  home: string;
  tool: string;
  args: Record<string, unknown>;
  prompt: string;
  expires: number;
  said?: string;
}
/** What `remoteConfirm` added to the confirm, which the relay keeps on the step and passes back to `remoteYes`. */
export interface RemoteFields { action: string; approval?: { nonce: string; expires: number; target: string; action: string } }

/** Tools and questions that buy or pay. The target can only raise the tier, by saying `kind: "pay"`, never lower it. */
const PAY_TOOL = /(^|_)(PAY|PAYMENT|PURCHASE|CHECKOUT|BUY|ORDER|SUBSCRIBE|CHARGE|SEND_MONEY|TRANSFER_MONEY|TIP|DONATE)(_|$)/i;
const PAY_PROMPT = /\b(pay|payment|buy|purchase|checkout|check out|place (?:the |your |an? )?order|order now|subscribe|subscription|send money|transfer money|wire (?:money|transfer)|send (?:a |the )?tip|donate|venmo|zelle|paypal|cash app|apple pay|google pay)\b/i;

/** Whether a remote step buys or pays, so its yes needs the approval key. */
export const pays = (step: Pick<RemoteStep, "tool" | "prompt" | "said">) => step.said === "pay" || PAY_TOOL.test(step.tool) || PAY_PROMPT.test(step.prompt);

/** The fields a remote confirm carries: the action's hash, and for the pay tier a single-use approve nonce good until the confirm expires. */
export async function remoteConfirm(approvals: ApprovalKeys, step: RemoteStep, now = Date.now()): Promise<RemoteFields> {
  const action = await actionHash(step);
  if (!pays(step) || !approvals.trusted(step.requester, step.home)) return { action };
  const issued = approvals.nonce(step.requester, "approve", Math.max(step.expires - now, 0), now);
  return issued ? { action, approval: { nonce: issued.nonce, expires: step.expires, target: step.target, action } } : { action };
}

export type RemoteYes = "ok" | "approval_key_required" | "refused";

/**
 * Whether a yes may release a held remote step. The action is recomputed from the step the brain holds and must match
 * what its confirm showed. A pay-tier step also needs the requester's trusted approval key to sign the brain's own
 * nonce, expiry, target and action (never the client's). `enabled` is APPROVAL_KEYS: off, every pay-tier step is refused.
 */
export async function remoteYes(approvals: ApprovalKeys, step: RemoteStep & RemoteFields, signature: unknown, enabled: boolean, now = Date.now()): Promise<RemoteYes> {
  if (step.expires < now || (await Promise.resolve(step).then(actionHash).catch(() => null)) !== step.action) return "refused";
  if (!pays(step)) return "ok";
  if (!enabled || !approvals.trusted(step.requester, step.home)) return "approval_key_required";
  if (!step.approval || step.approval.action !== step.action || step.approval.target !== step.target || step.approval.expires !== step.expires) return "refused";
  const approved = await approvals.approve(step.requester, step.home, { confirm: step.confirm, nonce: step.approval.nonce, target: step.target, expires: step.expires, action: step.action, signature }, now);
  return approved ? "ok" : "refused";
}

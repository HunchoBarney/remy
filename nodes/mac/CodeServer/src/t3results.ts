import type { OrchestrationV2ThreadFamily, OrchestrationV2ThreadProjection, ServerConfig } from "@t3tools/contracts";
import type { AuthState } from "./protocol.ts";

/**
 * Codex's sign-in as Swift sees it. A Codex T3 cannot find to run reads unavailable: T3 reports
 * it unauthenticated whatever its sign-in, and a sign-in could never make it ready.
 */
export const authFrom = (providers: ServerConfig["providers"]): AuthState => {
  const codex = providers.find((provider) => provider.instanceId === "codex");
  if (!codex || !codex.enabled || codex.installed === false) return { state: "unavailable" };
  switch (codex.auth.status) {
    case "authenticated": {
      const account = codex.auth.email ?? codex.auth.label;
      return account ? { state: "connected", account } : { state: "connected" };
    }
    case "unauthenticated":
      return { state: "signedOut" };
    default:
      return { state: "unavailable" };
  }
};

/** T3 hasn't looked at Codex yet. A Codex it looked for and couldn't start is an error instead. */
export const unchecked = (providers: ServerConfig["providers"]): boolean =>
  providers.some(({ instanceId, enabled, installed, status, auth }) => instanceId === "codex" && enabled && !installed && status === "warning" && auth.status === "unknown");

export interface Used {
  readonly input: number;
  readonly output: number;
  /** The part of `input` that was cached. */
  readonly cached?: number;
}

type Counts = Pick<OrchestrationV2ThreadProjection, "providerTurns" | "providerThreads" | "subagents">;
type Worker = { parent: string; provider: string | null; native: boolean };

const wholeFamily = (threads: ReadonlyMap<string, Worker | undefined>, family: OrchestrationV2ThreadFamily["threads"]) => {
  const missing = new Set(threads.keys());
  for (const { id, lineage, activeRunId, status } of family) {
    const parent = lineage.relationshipToParent === "subagent" ? lineage.parentThreadId : null;
    if (parent && threads.has(parent) && !threads.has(id)) return false;
    if (!threads.has(id)) continue;
    if (parent !== (threads.get(id)?.parent ?? null) || activeRunId !== null || (status !== "completed" && status !== "idle")) return false;
    missing.delete(id);
  }
  return missing.size === 0;
};

/** One cumulative report for the task. T3's per-turn counts cover the main agent of each thread only. */
export const usedBy = async (
  root: string,
  read: (threadId: string) => Promise<Counts | undefined>,
  knownChildren: () => readonly string[],
  readFamily: () => Promise<OrchestrationV2ThreadFamily["threads"] | undefined>,
): Promise<Used | undefined> => {
  const threads = new Map<string, Worker | undefined>([[root, undefined]]);
  const owners = new Map<string, string>();
  const missingForks = new Map<string, { id: string; ordinal: number }>();
  let checkFamily = false;
  let input = 0;
  let output = 0;
  let cached: number | undefined = 0;
  for (const [id, child] of threads) {
    const projection = await read(id);
    if (!projection) return undefined;
    const { providerTurns, subagents } = projection;
    if (child?.native) {
      const ordinals = new Set<number>(providerTurns.map(({ ordinal }) => ordinal));
      if (providerTurns.some(({ providerThreadId }, index) => providerThreadId !== child.provider || !ordinals.has(index + 1))) return undefined;
    }
    const nativeParents = new Set<string>();
    for (const agent of subagents) {
      const { childThreadId, providerThreadId, status } = agent;
      if (!childThreadId || agent.remoteChild || agent.parked || (status !== "completed" && status !== "idle")) return undefined;
      const native = agent.origin === "provider_native";
      if (native) {
        if (!providerThreadId) return undefined;
        nativeParents.add(agent.parentNodeId);
      }
      const prior = threads.get(childThreadId);
      if (childThreadId === root || (prior && (prior.parent !== id || prior.provider !== providerThreadId || prior.native !== native))) return undefined;
      threads.set(childThreadId, { parent: id, provider: providerThreadId, native });
    }
    const firstHelper = new Map<string, number>();
    for (const { nodeId, providerThreadId, ordinal } of providerTurns) {
      if (nativeParents.has(nodeId)) firstHelper.set(providerThreadId, Math.min(firstHelper.get(providerThreadId) ?? Infinity, ordinal));
    }
    let counted = 0;
    for (const { id: turnId, startedAt, status, ordinal, providerThreadId, turnTokenUsage: usage } of providerTurns) {
      if (startedAt === null && !usage && (status === "cancelled" || status === "failed")) continue;
      if (status !== "completed" || usage?.usageStatus !== "complete") return undefined;
      if (usage.hasSubagents) {
        const first = firstHelper.get(providerThreadId);
        if (first === undefined) {
          if (!child?.native || subagents.length > 0) return undefined;
          checkFamily = true;
        } else if (ordinal < first && ordinal < (missingForks.get(providerThreadId)?.ordinal ?? Infinity)) {
          missingForks.set(providerThreadId, { id: turnId, ordinal });
        }
      }
      if (child?.provider && child.provider !== providerThreadId) return undefined;
      if (owners.has(providerThreadId) && owners.get(providerThreadId) !== id) return undefined;
      owners.set(providerThreadId, id);
      counted++;
      input += usage.inputTokens;
      output += usage.outputTokens;
      if (usage.cachedInputTokens === undefined) cached = undefined;
      else if (cached !== undefined) cached += usage.cachedInputTokens;
    }
    if (!counted) return undefined;
    if (child?.native && counted > 1 && missingForks.size > 0) {
      const fork = projection.providerThreads.find((thread) => thread.id === child.provider)?.forkedFrom;
      if (fork?.providerTurnId && owners.get(fork.providerThreadId) === child.parent && missingForks.get(fork.providerThreadId)?.id === fork.providerTurnId) {
        missingForks.delete(fork.providerThreadId);
      }
    }
  }
  if (input + output === 0 || missingForks.size > 0) return undefined;
  if (checkFamily && !wholeFamily(threads, (await readFamily()) ?? [])) return undefined;
  if (knownChildren().some((id) => !threads.has(id))) return undefined;
  return { input, output, ...(cached !== undefined && { cached }) };
};

/** T3's reply when a request names a thread it has no record of (ProjectionStoreThreadNotFoundError), itself or as the cause. */
export const isUnknownThread = (error: unknown, threadId: string): boolean => {
  const expected = `No orchestration projection exists for thread ${threadId}.`;
  if (typeof error !== "object" || error === null) return false;
  const { detail, message, cause } = error as { detail?: unknown; message?: unknown; cause?: unknown };
  return detail === expected || message === expected || isUnknownThread(cause, threadId);
};

/** The link to T3 broke, so it may have done what it was asked or not. */
export const isUnanswered = (error: unknown) => tagOf(error) === "RpcClientError";

export const tagOf = (error: unknown) =>
  typeof error === "object" && error !== null && "_tag" in error ? String((error as { _tag: unknown })._tag) : error instanceof Error ? error.name : "error";

export const messageOf = (error: unknown) =>
  typeof error === "object" && error !== null && "message" in error ? String((error as { message: unknown }).message) : "";

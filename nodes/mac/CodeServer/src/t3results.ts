import type { OrchestrationV2ThreadProjection, ServerConfig } from "@t3tools/contracts";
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
  readonly cached: number;
}

/**
 * What a whole conversation used, as Codex counted it. Undefined unless T3 has the count of every turn: one that a crash cut
 * off has none, and the agents a turn started aren't in it. A turn that was stopped has what Codex had counted until then.
 */
export const usedBy = (turns: OrchestrationV2ThreadProjection["providerTurns"]): Used | undefined => {
  const used = { input: 0, output: 0, cached: 0 };
  for (const { status, startedAt, turnTokenUsage: usage } of turns) {
    if (startedAt === null && !usage) continue;
    if (!usage || usage.hasSubagents || (usage.usageStatus === "unavailable" && status === "completed")) return undefined;
    used.input += usage.inputTokens ?? 0;
    used.output += usage.outputTokens ?? 0;
    used.cached += usage.cachedInputTokens ?? 0;
  }
  return used.input + used.output > 0 ? used : undefined;
};

/** T3's reply when a request names a thread it has no record of (ProjectionStoreThreadNotFoundError), itself or as the cause. */
export const isUnknownThread = (error: unknown, threadId: string): boolean => {
  const expected = `No orchestration projection exists for thread ${threadId}.`;
  if (typeof error !== "object" || error === null) return false;
  const { detail, message, cause } = error as { detail?: unknown; message?: unknown; cause?: unknown };
  return detail === expected || message === expected || isUnknownThread(cause, threadId);
};

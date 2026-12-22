import type { OrchestrationGetTurnDiffResult, ServerConfig } from "@t3tools/contracts";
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

/** Paths in one file header of a Git patch, rewritten under `prefix` (`a/x` becomes `a/<prefix>x`). */
const prefixHeader = (line: string, prefix: string): string => {
  if (line.startsWith("diff --git ")) {
    const rest = line.slice("diff --git ".length);
    const half = (rest.length - 5) / 2;
    if (Number.isInteger(half) && rest === `a/${rest.slice(2, 2 + half)} b/${rest.slice(2, 2 + half)}`) {
      const path = rest.slice(2, 2 + half);
      return `diff --git a/${prefix}${path} b/${prefix}${path}`;
    }
    const split = rest.lastIndexOf(" b/");
    if (!rest.startsWith("a/") || split === -1) return line;
    return `diff --git a/${prefix}${rest.slice(2, split)} b/${prefix}${rest.slice(split + 3)}`;
  }
  const side = /^(--- |\+\+\+ )("?)([ab])\//.exec(line);
  if (side) return `${side[1]}${side[2]}${side[3]}/${prefix}${line.slice(side[0].length)}`;
  const moved = /^(rename from |rename to |copy from |copy to )("?)/.exec(line);
  if (moved) return `${moved[1]}${moved[2]}${prefix}${line.slice(moved[0].length)}`;
  if (line.startsWith("Binary files ")) {
    return line.replace(/^Binary files ("?)a\//, `Binary files $1a/${prefix}`).replace(/ and ("?)b\//, ` and $1b/${prefix}`);
  }
  return line;
};

/** A repository's patch, whose paths Git prints from the repository, with paths from the thread's folder. */
const underFolder = (diff: string, folder: string): string => {
  if (folder === "" || folder === ".") return diff;
  const prefix = folder.endsWith("/") ? folder : `${folder}/`;
  let header = false;
  return diff
    .split("\n")
    .map((line) => {
      if (line.startsWith("diff --git ")) header = true;
      else if (line.startsWith("@@")) header = false;
      return header ? prefixHeader(line, prefix) : line;
    })
    .join("\n");
};

/**
 * One unified diff for a turn: T3's patch for the thread's folder, which leaves out
 * tracked repositories inside it, followed by each changed repository's patch.
 */
export const turnDiffText = (result: Pick<OrchestrationGetTurnDiffResult, "diff" | "repositories">): string =>
  [result.diff, ...(result.repositories ?? []).map((repository) => underFolder(repository.diff, repository.relativePath))]
    .filter((part) => part !== "")
    .map((part) => (part.endsWith("\n") ? part : `${part}\n`))
    .join("");

/** T3's reply when a request names a thread it has no record of (ProjectionStoreThreadNotFoundError), itself or as the cause. */
export const isUnknownThread = (error: unknown, threadId: string): boolean => {
  const expected = `No orchestration projection exists for thread ${threadId}.`;
  if (typeof error !== "object" || error === null) return false;
  const { detail, message, cause } = error as { detail?: unknown; message?: unknown; cause?: unknown };
  return detail === expected || message === expected || isUnknownThread(cause, threadId);
};

import { type OrchestrationV2CommandOutputFrame, type OrchestrationV2TurnItem, ThreadId, TurnItemId } from "@t3tools/contracts";
import { bare, clip, KEPT, plain } from "../../../../../runner/src/output.ts";
import type { T3Client } from "../t3client.ts";
import { firstLine } from "../turns.ts";

/** One thing the agent did, by the engine's name for it, which reads it again when he opens it. */
export interface Step {
  readonly id: string;
  readonly doing: string;
  readonly done: string;
  readonly command?: string;
  readonly files?: readonly string[];
  readonly tool?: "search" | "tool";
  readonly ended?: { readonly ok: boolean; readonly cut?: true; readonly code?: number; readonly ms?: number };
}

const FILES = 50;
/** The engine cuts the end off a long output and says so with this. */
const CUT_END = "\n… output truncated for transport";

const endOf = (item: OrchestrationV2TurnItem): Step["ended"] => {
  const { status, startedAt, completedAt } = item;
  if (status !== "completed" && status !== "failed" && status !== "cancelled" && status !== "interrupted") return undefined;
  const code = item.type === "command_execution" ? item.exitCode : undefined;
  const ms = startedAt && completedAt ? Number(completedAt.epochMilliseconds) - Number(startedAt.epochMilliseconds) : -1;
  // A command that ran to its end did what it was asked to, whatever it says of itself.
  const ok = status === "completed" || (status === "failed" && code !== undefined);
  return { ok, ...((status === "cancelled" || status === "interrupted") && { cut: true as const }), ...(code !== undefined && { code }), ...(ms >= 0 && { ms }) };
};

/** What of a turn is a step he can open. `cwd` is the task's folder, which the names of its files leave out. */
export const stepOf = (item: OrchestrationV2TurnItem, cwd: string): Step | undefined => {
  const ended = endOf(item);
  const step = (doing: string, done: string, more: Partial<Step> = {}): Step => ({ id: item.id, doing: firstLine(doing), done: firstLine(done), ...more, ...(ended && { ended }) });
  switch (item.type) {
    case "command_execution": {
      if (item.nativeItemRef === null) return undefined;
      const command = bare(item.input);
      return step(`Running ${command}`, `Ran ${command}`, { command });
    }
    case "file_change": {
      const names = item.changes?.length ? item.changes.map(({ path }) => path) : [item.fileName];
      const files = names.slice(0, FILES).map((name) => (name.startsWith(`${cwd}/`) ? name.slice(cwd.length + 1) : name));
      const what = names.length === 1 ? files[0]! : `${names.length} files`;
      return step(`Editing ${what}`, ended?.ok === false ? `Didn't edit ${what}` : `Edited ${what}`, { files });
    }
    case "web_search": {
      const what = item.patterns?.length ? `: ${item.patterns.join(", ")}` : "";
      return step(`Searching the web${what}`, `Searched the web${what}`, { tool: "search" });
    }
    case "dynamic_tool": {
      const what = item.viewedImagePath?.split("/").at(-1);
      const name = item.title ?? item.toolName ?? "a tool";
      return what ? step(`Looking at ${what}`, `Looked at ${what}`, { tool: "tool" }) : step(`Using ${name}`, `Used ${name}`, { tool: "tool" });
    }
    default:
      return undefined;
  }
};

/** What the engine gives of a command isn't its end, which has to be read by itself. */
const lacksEnd = (item: OrchestrationV2TurnItem) => item.type === "command_execution" && (endOf(item) === undefined || item.output?.endsWith(CUT_END) === true);

const wordsOf = (value: unknown): string => {
  if (value === undefined || value === null) return "";
  if (typeof value === "string") return value;
  const { content } = value as { content?: unknown };
  const texts = Array.isArray(content) ? content.flatMap((part: { text?: unknown }) => (typeof part?.text === "string" ? [part.text] : [])) : [];
  return texts.length > 0 ? texts.join("\n") : JSON.stringify(value, null, 2);
};

/** What there is to see of a step: what a command printed, the lines an edit changed, what was searched for, or what a tool got and gave. */
const shownOf = (item: OrchestrationV2TurnItem, end: OrchestrationV2CommandOutputFrame | undefined, hide: (text: string) => string): string => {
  const clean = (text: string) => hide(plain(text));
  switch (item.type) {
    case "command_execution": {
      const output = item.output ?? "";
      if (!end) return clip(clean(output));
      const last = clean(end.text);
      if (output.endsWith(CUT_END)) return `${clean(output.slice(0, -CUT_END.length)).slice(0, KEPT / 2)}\n… the middle is left out …\n${last.slice(-KEPT / 2)}`;
      return end.truncated || last.length > KEPT ? `… what it printed first is left out …\n${last.slice(-KEPT)}` : last;
    }
    case "file_change":
      return clip(clean(item.diffStr?.trim() ? item.diffStr : [item.oldStr, item.newStr].filter(Boolean).join("\n\n")));
    case "web_search":
      return clip(clean([...(item.patterns ?? []), ...(item.results ?? []).map((result) => wordsOf(result))].join("\n")));
    case "dynamic_tool":
      return clip(clean([wordsOf(item.input), wordsOf(item.output)].filter(Boolean).join("\n\n")));
    default:
      return "";
  }
};

/** Reads one step from the engine, so far if it still goes on. Undefined when the engine doesn't have it. */
export const readStep = async (client: T3Client, threadId: string, id: string, hide: (text: string) => string): Promise<string | undefined> => {
  const target = { threadId: ThreadId.make(threadId), itemId: TurnItemId.make(id) };
  const { item } = await client.call(client.rpc["orchestration.getTurnItem"](target));
  if (!item) return undefined;
  return shownOf(item, lacksEnd(item) ? await client.first(client.rpc["orchestration.subscribeCommandOutput"](target)) : undefined, hide);
};

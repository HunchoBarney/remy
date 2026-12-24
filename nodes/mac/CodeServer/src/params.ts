import { MessageId } from "@t3tools/contracts";
import { fail, type TurnMode } from "./protocol.ts";

export const optionalString = (value: unknown, name: string): string | undefined => {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || value.length === 0) return fail("invalid", `${name} must be a string.`);
  return value;
};

export const promptAndMode = (params: Record<string, unknown>): { prompt: string; mode: TurnMode } => {
  if (typeof params.prompt !== "string") return fail("invalid", "prompt must be a string.");
  if (params.mode !== "readOnly" && params.mode !== "workspaceWrite") return fail("invalid", "mode must be readOnly or workspaceWrite.");
  return { prompt: params.prompt, mode: params.mode };
};

/** What the person chose or wrote for each question. */
export const answersFrom = (given: unknown): Record<string, string[]> => {
  const entries = typeof given === "object" && given !== null && !Array.isArray(given) ? Object.entries(given) : [];
  if (entries.length === 0 || !entries.every(([, value]) => Array.isArray(value) && value.length > 0 && value.every((part) => typeof part === "string" && part.trim() !== ""))) {
    return fail("invalid", "answers must have a list of answers for each question.");
  }
  return Object.fromEntries(entries) as Record<string, string[]>;
};

/** What Swift calls this one thing the person said. */
export const said = ({ commandId }: Record<string, unknown>): { readonly commandId?: string } => (typeof commandId === "string" ? { commandId } : {});

/** The engine's id for a message into a running turn, which a repeat of the same command finds again. */
export const steerId = (commandId: string) => MessageId.make(`remy-steer-${encodeURIComponent(commandId)}`);

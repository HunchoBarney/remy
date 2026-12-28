export const PROTOCOL = 1;
export const UPSTREAM = "t3code v0.1.17 7d83e0c";
export const MAX_LINE_BYTES = 1024 * 1024;
export const MAX_DIFF_BYTES = 512 * 1024;
export const MAX_OUTPUT_BYTES = 64 * 1024;
export const MAX_IN_FLIGHT = 64;

export type ErrorCode =
  | "invalid"
  | "unavailable"
  | "stale"
  | "authRequired"
  | "limitReached"
  | "unsupported"
  | "busy";

export class ProtocolError extends Error {
  readonly code: ErrorCode;
  /** More about a harness refusal, such as its `reason`. */
  readonly extra: Readonly<Record<string, unknown>>;

  constructor(code: ErrorCode, message: string, extra: Readonly<Record<string, unknown>> = {}) {
    super(message);
    this.code = code;
    this.extra = extra;
  }
}

export const fail = (code: ErrorCode, message: string, extra?: Readonly<Record<string, unknown>>): never => {
  throw new ProtocolError(code, message, extra);
};

export const text = (value: unknown, name: string): string | undefined => {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || value.trim() === "" || value.includes("\0")) return fail("invalid", `${name} must be a string.`);
  return value;
};

export interface Request {
  readonly id: number;
  readonly method: string;
  readonly params: Record<string, unknown>;
}

export type AuthState = {
  readonly state: "connected" | "signedOut" | "unavailable";
  readonly account?: string;
  readonly disconnectRequired?: true;
  readonly planUnavailable?: true;
};

export type TurnMode = "readOnly" | "workspaceWrite";

export type TurnOutcome =
  | "completed"
  | "stopped"
  | "failed"
  | "authenticationRequired"
  | "limitReached"
  | "crashed"
  | "unsupported";

export type ApprovalKind =
  | "command"
  | "fileRead"
  | "fileChange"
  | "permission"
  | "mcpElicitation"
  | "question"
  | "other";

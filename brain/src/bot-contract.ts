export type BotAccess = "off" | "ask" | "allow";
export interface BotDraft {
  name: string;
  avatar: number;
  instructions: string;
  trigger: "manual" | "daily";
  /** A daily bot's local time in minutes after midnight; 8:00 when absent. */
  time?: number;
  confirmRun?: boolean;
  tasks: BotAccess;
  calendar: BotAccess;
}
export interface Bot extends BotDraft { id: string; version: number; paused: boolean }
export interface BotRun {
  id: string;
  bot: string;
  at: number;
  request: string;
  state: "running" | "waiting" | "done" | "failed" | "stopped";
  usage?: "pending" | "recorded" | "unknown";
  result?: string;
}
export interface WaitingOn { id: string; title: string; detail: string; at: number; item?: string }
export interface BotSnapshot {
  bots: Bot[];
  history: BotRun[];
  revision: number;
  tracking: boolean;
}
export type BotCommand =
  | { op: "save"; bot: BotDraft; edit?: string; version?: number }
  | { op: "pause"; bot: string; version: number; paused: boolean }
  | { op: "run"; bot: string; version: number; request?: string }
  | { op: "visit" }
  | { op: "approve" | "stop"; run: string }
  | { op: "tracking"; enabled: boolean; revision: number }
  | { op: "track"; item: string }
  | { op: "resolve"; thread: string };

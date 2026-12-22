export type BotAccess = "off" | "ask" | "allow";
export interface BotDraft {
  name: string;
  avatar: number;
  instructions: string;
  trigger: "manual" | "daily";
  /** A daily bot's local time in minutes after midnight, chosen to run it from the schedule; absent, it runs on the first visit to Bots each day. */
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
  /** Waiting for a yes that only another Mac in the home can give. Any of them can decline it. */
  elsewhere?: true;
}
export interface WaitingOn { id: string; title: string; detail: string; at: number; item?: string }
export interface BotSnapshot {
  bots: Bot[];
  history: BotRun[];
  revision: number;
  tracking: boolean;
}
export type BotCommand =
  | { op: "save"; bot: BotDraft; edit?: string; version?: number; consent?: true }
  | { op: "pause"; bot: string; version: number; paused: boolean }
  | { op: "run"; bot: string; version: number; request?: string }
  | { op: "visit" }
  | { op: "approve" | "stop"; run: string }
  | { op: "tracking"; enabled: boolean; revision: number }
  | { op: "track"; item: string }
  | { op: "resolve"; thread: string };

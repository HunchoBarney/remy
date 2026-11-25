export type Via = "voice" | "typed"
export type FactKind = "preference" | "person" | "place" | "routine" | "note"
export type ConfirmKind = "send" | "delete" | "pay" | "other"
export type RunState = "running" | "waiting" | "done" | "stopped" | "failed"
export type VoiceState = "standby" | "listening" | "thinking" | "speaking"
export type Connection = "online" | "connecting" | "offline"
export type SuggestionLevel = "off" | "few" | "more"

export interface TurnAction { tool?: string; app?: string; summary: string }
export interface Turn { id: string; conversation: string; at: number; who: "you" | "remy"; via?: Via; text: string; actions?: TurnAction[] }
export type ConnectError = "no_managed_auth" | "no_auth" | "unknown" | "ambiguous" | "unavailable"
export type AppStatus = "connected" | "needs_auth" | "error"
export interface ConnectedApp { slug: string; name: string; logo?: string; account?: string; status: AppStatus; error?: string }
export type FeedKind = "reply" | "mention" | "review" | "assigned" | "due" | "invite"
export interface FeedItem { id: string; app: string; kind: FeedKind; from?: { name: string; handle?: string }; title: string; snippet?: string; at: number; due_at?: number; url?: string }
export interface Place { city: string; region?: string; country: string; lat: number; lon: number; tz?: string; source?: "mac" | "ip" }
export interface Fact { id: number; kind: FactKind; text: string; at: number }
export interface Confirm { id: string; prompt: string; app?: string; kind: ConfirmKind; expires_at: number }
export interface Run { id: string; title: string; app: string; device: string; step?: string; state: RunState; progress?: number }
export interface AgendaItem { id: string; at: number; end?: number; title: string; kind: "event" | "reminder"; place?: string; link?: string }
export interface ActivityItem { id: string; at: number; app: string; text: string; undoable: boolean; undone?: boolean; afterYes?: boolean }
export interface Suggestion { id: string; text: string; reason: string; action: string }
export interface AppPermission { app: string; granted: boolean }
export interface Settings { voice: "live" | "standby"; suggestions: SuggestionLevel; hotkey: string; sounds: boolean; apps: AppPermission[]; liveMinutes?: { used: number; total: number } }

export type BrainIn =
  | { type: "history"; id: string; turns: Turn[]; more: boolean }
  | { type: "turn"; turn: Turn }
  | { type: "memory"; id?: string; facts: Fact[]; learning: boolean }
  | ({ type: "confirm" } & Confirm)
  | { type: "confirm.cleared"; id: string; outcome: "yes" | "no" | "expired" }
  | ({ type: "run" } & Run)
  | { type: "error"; id: string; message?: string; error?: string }
  | { type: "history.deleted"; id?: string; turns: string[] }
  | { type: "apps"; id?: string; apps: ConnectedApp[] }
  | { type: "apps.connect"; id: string; url?: string; error?: ConnectError; name?: string }
  | { type: "feed"; id?: string; items: FeedItem[]; partial?: string[] }
  | ({ type: "place" } & Place)

export type NodeIn =
  | { type: "connection"; state: Connection }
  | { type: "voice"; state: VoiceState; level?: number; partial?: string }
  | { type: "agenda"; items: AgendaItem[] }
  | { type: "activity"; items: ActivityItem[] }
  | { type: "suggestion"; suggestion: Suggestion | null }
  | { type: "settings"; settings: Settings }
  | { type: "ok"; id: string }

export type Inbound = BrainIn | NodeIn

export type BrainOut =
  | { type: "request"; id: string; text: string; via: Via }
  | { type: "history.get"; id: string; before?: string; limit?: number; conversation?: string }
  | { type: "history.delete"; id: string; turns?: string[]; conversation?: string }
  | { type: "apps.list"; id: string }
  | { type: "apps.connect"; id: string; slug: string }
  | { type: "apps.disconnect"; id: string; slug: string }
  | { type: "feed.get"; id: string; kinds?: FeedKind[] }
  | { type: "feed.act"; id: string; item: string; action: "reply" | "done" | "snooze" | "rsvp"; until?: number; answer?: "yes" | "no" | "maybe" }
  | { type: "memory.list"; id: string }
  | { type: "memory.update"; id: string; fact: number; text: string }
  | { type: "memory.forget"; id: string; ids: number[] | "all" }
  | { type: "memory.learning"; id: string; on: boolean }
  | { type: "confirm.answer"; id: string; yes: boolean }
  | { type: "stop"; id: string; run?: string }

export type NodeOut =
  | { type: "hello"; id: string }
  | { type: "undo"; id: string; activity: string }
  | { type: "reminder.complete"; id: string; reminder: string }
  | { type: "voice.start"; id: string }
  | { type: "suggestion.answer"; id: string; suggestion: string; answer: "accept" | "later" | "never" }
  | { type: "settings.set"; id: string; patch: Partial<Omit<Settings, "apps" | "liveMinutes">> }
  | { type: "permission.request"; id: string; app: string }
  | { type: "open"; id: string; target: string }
  | { type: "window.close"; id: string }
  | { type: "window.drag"; id: string }

export type Outbound = BrainOut | NodeOut

export interface Bridge {
  send(message: Outbound): void
  subscribe(listener: (message: Inbound) => void): () => void
}

import type { BotCommand, BotSnapshot, WaitingOn } from "../../../../../brain/src/bot-contract"
import type { EventAsk, EventDetails, EventSaved } from "../../../../../brain/src/event-contract"
import type { GmailReview, MailAnswer, MailRequest } from "../../../../../brain/src/mail-contract"
import type { MailFileIn, MailFileOut } from "@/lib/mail"
import type { WhoopIn, WhoopOut } from "./whoop"
export type { Bot, BotAccess, BotDraft, BotRun, BotCommand, BotSnapshot, WaitingOn } from "../../../../../brain/src/bot-contract"

export type Via = "voice" | "typed"
export type FactKind = "preference" | "person" | "place" | "routine" | "note"
export type ConfirmKind = "send" | "delete" | "pay" | "other"
export type RunState = "running" | "waiting" | "done" | "stopped" | "failed"
export type VoiceState = "standby" | "listening" | "thinking" | "speaking"
export type Connection = "online" | "connecting" | "offline"

/** device_id: the Device.id of the device that ran it; none when the brain ran it itself. */
export interface TurnAction { tool?: string; app?: string; summary: string; device_id?: string }
/** A web page a fact came from. Mail facts send only url; the brain adds the site it names and when it read the page. */
export interface Source { url: string; site?: string; checked_at?: number }
export interface Turn { id: string; conversation: string; at: number; who: "you" | "remy"; via?: Via; text: string; /** The same answer with its bold, links and headings, when `text` had to leave them out. */ markdown?: string; actions?: TurnAction[]; sources?: Source[]; /** The turn whose question went unanswered, when he can ask it again as it was. */ again?: string }
/** A browser sign-in that added nothing: it failed, or `account` was already connected. */
export type SignIn = { slug: string; result: "failed" | "repeat"; account?: string; key?: string }
export type ConnectError = "no_managed_auth" | "no_auth" | "unknown" | "ambiguous" | "unavailable"
export type AppStatus = "connected" | "needs_auth" | "error"
export interface ConnectionAccount { key: string; account?: string; status: AppStatus; stopped_at?: number; /** A removal was sent but its result is unknown; Remy isn't reading this account until it is settled. */ removal?: "unconfirmed" }
export interface SourceCheck { slug: string; key?: string; status: "ok" | "failed" | "partial"; checked_at: number; last_success?: number }
export interface ConnectedApp { accounts?: ConnectionAccount[]; slug: string; name: string; logo?: string; account?: string; status: AppStatus; error?: string; /** When the provider ended a connection that stopped, in ms. */ stopped_at?: number; /** Accounts of this app that stopped, labelled, even while another still works. */ lost?: { account?: string; stopped_at?: number }[] }
/** Someone a detail shows: their name, and a photo when the app gives one. */
export type DeviceKind = "mac" | "windows" | "ios" | "tv"
/** A device in this home. One with no hello yet has no kind and the name "New device". */
export interface Device { id: string; nickname?: string; kind?: DeviceKind; name: string; /** What its system calls it, as a computer that codes does too. */ computer?: string; linked_at?: number; online?: boolean; this?: boolean; seen_at?: number }
/**
 * Proposed with JARA-165, not a shipped brain endpoint: what a device is playing and its volume, keyed by Device.id, or "tv" for the paired TV.
 * can says which controls it has: Fire TV reads and sets a volume level, Roku only steps it and toggles mute. Home shows controls only when the brain advertises device.control.
 */
export interface DeviceState {
  device_id: string
  playing?: { app: string; title: string; paused?: boolean }
  volume?: { level?: number; max?: number; muted?: boolean }
  power?: boolean
  can?: { playback?: boolean; skip?: boolean; volume?: "level" | "steps"; mute?: "state" | "toggle"; power?: boolean }
}
export type DeviceAction = "play" | "pause" | "next" | "previous" | "volume" | "volume_up" | "volume_down" | "mute" | "unmute" | "mute_toggle" | "power"
export type DeviceLinkError = "rate_limited" | "no_account" | "unavailable"

export interface Person { name: string; handle?: string; email?: string; avatar?: string; you?: boolean }
export interface ContactWork { app: string; handle: string; name: string; id: string; title: string; at: number }
/** What an address is called, for showing it by name. Nothing he dealt with. */
export type KnownName = Pick<ContactWork, "app" | "id" | "handle" | "name">
/** labels are the Mac's own for an address or number ("mobile", "work"), by the value as written. */
export interface MacContact { id: string; name: string; organization: string; emails: string[]; phones: string[]; title?: string; labels?: Record<string, string> }
/** One text in his one-on-one chat with `handle`, read from Messages on this Mac and never sent to the brain. */
export interface ChatMessage { id: string; at: number; text: string; handle: string; you?: true }
export type ContactLink = "call" | "facetime" | "facetime-audio" | "message" | "card" | "settings"
/** A file Remy found or a message carries; preview is a thumbnail URL when the app gives one. */
export interface FileRef { name: string; kind: "pdf" | "slides" | "doc" | "sheet" | "image" | "file"; app: string; where: string; size?: number; pages?: number; modified?: number; url?: string; preview?: string }
/** One message as it was written, where it was written. */
export interface Message { from: Person; at: number; text: string; app: string; where?: string; url?: string }
/** Something nearby: an earlier thread, a meeting, a task. */
export interface Related { kind: "thread" | "event" | "task" | "pr"; app: string; title: string; at?: number; meta?: string; url?: string }
export interface Draft { app: string; to: Person[]; subject?: string; text: string }
export type FeedKind = "reply" | "mention" | "review" | "assigned" | "due" | "invite" | "waiting" | "promised"
/** A sender he has told Remy about twice: their mail needs him, or it doesn't. */
export interface TaughtSender { /** The mailbox he taught it in, as mail ids start. */ box: string; connection_key?: string; app: string; id: string; name: string; needs: boolean }
/** One conversation in his inbox, whether or not it needs him. */
export interface MailRow extends FeedItem { mail_kind: string; matters: boolean; unread?: true; answered?: true; can_reply?: true; asks?: true; needed?: "said" | "sender"; /** He put it off, marked it done or answered it from Remy. */ dealt?: true }
/** The version of his own unsent reply that a reply from Home is (`saved`, and `edited` once he changed it here), or that he saw and is answering over (`over`). */
export type { GmailReview }
export type ReviewReply = { item: string; text: string; seen?: string[] } & ReplyBase
export interface ReplyBase { saved?: number; edited?: true; over?: number; /** The message in Mail these words are, so it can't go from there too. */ key?: string }
/** With a `key` the card shows the message in Mail. `typed`: he has written on the card since, and Mail hasn't got that yet. `kept`: he picked these words over that version. `other`: he has another reply there, and picks. */
export interface KeptBase extends ReplyBase { typed?: true; kept?: true; other?: { text?: string; version?: number } }
/** Mail that came into a card's conversation after the email on it. `seen` is every message there he has been shown, by Gmail's id. */
export interface NewerMail { seen: string[]; messages: Message[] }
export interface FeedItem { connection_key?: string; id: string; /** On a row of the saved Home: it had words under its title, which aren't kept, so it keeps their line. */ under?: boolean; app: string; kind: FeedKind; from?: Person & { id?: string }; title: string; snippet?: string; at: number; due_at?: number; /** For an invite: when it ends, whether it takes whole days (midnight UTC), and his own event at the same time. */ end_at?: number; all_day?: boolean; clash?: string; /** The invite is one date of an event that repeats. */ series?: string; url?: string; why?: string; ask?: string; draft?: string; /** He has begun a reply himself, in Mail or in Gmail: `draft` is then his own words, or nothing when only Mail can show them. */ saved_reply?: { version: number; thread: string; gmail?: string; unconfirmed?: true; /** The message in Mail it was saved from. */ key?: string }; reply_expected?: boolean | null; maybe_sent?: boolean; sent_at?: number; rank?: number; chip?: string; bundle?: boolean; thread?: Message[]; files?: FileRef[]; history?: Related[]; /** With `thread`, for an email: every message its conversation had then. */ seen?: string[]; /** For an email, its conversation: a newer email in it takes this one's place. */ conversation?: string }
export interface Place { city: string; region?: string; country: string; lat: number; lon: number; tz?: string; source?: "mac" | "ip" | "set" }
export interface Fact { id: string; kind: FactKind; text: string; at: number; source: "saved" | "learned"; fromNote?: boolean }
/** breakdown: a bulk change's biggest groups with their counts, such as a Gmail cleanup's senders. */
export interface Confirm { id: string; prompt: string; app?: string; kind: ConfirmKind; expires_at: number; breakdown?: { label: string; count: number }[] }
/** label is the word voice uses for a run ("stop the desk one"); slot (0–7) is its cursor colour on the Mac, an index into agentColors. */
export interface Run { id: string; title: string; label?: string; slot?: number; app: string; device: string; device_id?: string; step?: string; /** The steps before this one, oldest first. Kept by Home; the Mac sends only the current step. */ steps?: string[]; /** The answer as far as it is written, in Markdown. It may end in the middle of a mark, or start over. */ partial?: string; state: RunState; progress?: number; started_at?: number; stuck?: string; frame?: string; stage?: { n: number; of: number }; changes?: { app: string; text: string; activity?: string }[]; undoRetryable?: boolean }
export interface AgendaItem { id: string; at: number; end?: number; title: string; kind: "event" | "reminder"; calendar?: string; place?: string; link?: string }
export interface ActivityItem { id: string; at: number; app: string; text: string; undoable: boolean; run?: string; undone?: boolean; afterYes?: boolean; proof?: { label: string; url: string }; verified?: boolean; /** It was already there, so nothing was added. */ existing?: boolean }
/** What a row in the record is about, so Home can open exactly that. */
export interface DidItem { kind: "mail" | "message" | "event" | "task" | "issue" | "pull_request" | "page" | "agent"; id?: string; title?: string; url?: string }
/** One thing Remy or a bot did, from the brain's lasting record. `undo` is there only while it can be taken back; `why` is for when he opens the row. */
export interface Did { id: string; at: number; agent: string; name?: string; text: string; app?: string; about?: string; item?: DidItem; why?: string; state: "done" | "failed" | "unconfirmed"; /** Work he stopped before it finished. */ stopped?: true; undo?: true; run?: string; undone?: true; thread?: string; turn?: string }
export type SuggestionKind = "nudge" | "follow_up" | "offer" | "brief"
export type MailActionKind = "calendar" | "rsvp" | "reminder" | "tracking" | "availability" | "draft_reply" | "check_in_reminder" | "travel_profile"
export interface Suggestion { connection_key?: string; id: string; kind: SuggestionKind; title: string; detail?: string; detail_sources?: Source[]; why?: string; at: number; expires_at?: number; offer?: { label: string; request: string }; mail_actions?: { kind: MailActionKind; label: string }[]; ticket_needs_date?: true; mail_checklist?: string[]; mail_facts?: { text: string; sources: Pick<Source, "url">[] }[]; items?: { app: string; connection_key?: string; title: string; why: string; url?: string; due_at?: number }[]; rule?: { id: string; label: string }; source?: Message[]; files?: FileRef[]; draft?: Draft; related?: Related[]; event?: string; place?: { name: string; lat: number; lon: number }; catchup?: true; card?: TypedCard }
/** One thing he owes from a catch-up, with what finishes it: a task by its deadline, a reply, or moving his own event to a free slot. */
export interface CatchupRow { item: string; who: string; ask: string; due_at?: number; due_all_day?: boolean; move?: { event: CalEvent; slots: number[] }; message: Message }
export interface Catchup { summary: string; rows: CatchupRow[] }
/** What one lookup found when he opened an errand task: each fact or option with the page that states it, and the step Remy can do next. */
export interface ErrandFact { label: "Fee" | "What you need" | "Deadline" | "Where"; text: string; source: Source }
export interface ErrandOption { name: string; price: string; why: string; source: Source }
export interface Errand { facts: ErrandFact[]; options: ErrandOption[]; next?: { kind: "fill_form"; label: string; url: string } | { kind: "save_note"; label: string }; checked_at: number }
/** A task as its buttons send it: the brain reads its words as data from his list, never as his request. */
export type TaskRef = Pick<Task, "id" | "title" | "notes" | "due" | "due_all_day">
export interface ProactiveSettings { on: boolean; brief_at: string; kinds: Record<SuggestionKind, boolean>; muted: { id: string; label: string }[] }
export type CalendarPermission = { id: string; source: "googlecalendar"; connection_key: string; writable: boolean; list_at: number }
export interface CalendarSource { connection_key?: string; id: string; name: string; source: string; account?: string; color: string; writable: boolean; shown: boolean; default?: boolean; manual?: boolean }
/** Where an event's own calendar puts its place. */
export interface Pin { lat: number; lon: number }
export type Answer = "yes" | "no" | "maybe"
export interface CalEvent { id: string; calendar: string; title: string; start: number; end: number; all_day?: boolean; place?: string; pin?: Pin; link?: string; notes?: string; leave_by?: number; travel?: string; attendees?: (Person & { status?: "yes" | "no" | "maybe" | "pending"; organizer?: boolean })[]; guest_list?: CalEvent["attendees"]; /** His answer to someone else's invite, only where Remy can change it. `series`: the event repeats. */ answer?: { status: Answer | "pending"; series?: string }; /** It is one date of a repeating event. */ repeats?: true; lat?: number; lon?: number; prep?: Related[] }
/** An event in a year: its times, then 1 when it takes whole days, 2 when he declined it, 3 for both. */
export type Mark = [start: number, end: number, kind?: number]
/** One event a ⌘K search found, on any day, with its calendar's name and color. */
export type FoundEvent = CalEvent & { calendar_name: string; color: string; connection_key: string }
export interface TaskList { connection_key?: string; id: string; name: string; source: string; account?: string; writable: boolean; default?: boolean }
export interface Task { id: string; list: string; title: string; due?: number; due_all_day?: boolean; done?: boolean; url?: string; notes?: string; priority?: "high" | "medium" | "low"; subtasks?: { title: string; done?: boolean }[]; links?: { title: string; url: string; app: string }[]; source?: Message }
/** Leave-by for an event with a place, from the Mac's coarse location and Apple Maps; at is when Home heard it. */
export interface Travel { minutes?: number; leave_by?: number; mode?: "drive"; unavailable?: "location" | "place" | "failed"; at: number; place?: string; start?: number }
export type NewTask = Pick<Task, "list" | "title" | "due" | "due_all_day" | "notes"> & { alert?: true }
/** Which half of a calendar or tasks answer: the Mac's EventKit, or the brain's apps and Remy's own. */
export type Part = "mac" | "brain"
export type NewEvent = Omit<CalEvent, "id" | "leave_by" | "travel">
export type EventDeletion = string | Pick<CalEvent, "id" | "calendar" | "title" | "start" | "end" | "all_day">
/** One forecast per home, prefetched and cached by the brain and pushed after ready. code is the WMO weather code; rain is the expected amount (inches when units is "f", mm when "c"); rain_chance only when the source gives it. */
export interface Weather {
  place: { city: string; source?: Place["source"] }
  at: number
  units: "c" | "f"
  credit: { name: string; url: string }
  now: { temp: number; feels: number; code: number; text: string; wind?: number; humidity?: number }
  today: { high: number; low: number; rain: number; rain_chance?: number; sunrise?: number; sunset?: number }
  hours: { at: number; temp: number; code: number; rain: number; rain_chance?: number }[]
  days: { date: string; high: number; low: number; code: number; text: string; rain: number; rain_chance?: number }[]
}
export interface QuickAction { text: string; count: number; pinned?: boolean }
export interface CatalogApp { slug: string; name: string; logo?: string; description?: string; categories: string[]; auth: "managed" | "none" | "unavailable"; status?: AppStatus }
export interface CatalogCategory { id: string; name: string; count: number }
export interface AppPermission { app: string; granted: boolean }
/** Eye tracking on this Mac: its one toggle, whether it has calibrated, and the camera permission. */
export interface EyesSettings { on: boolean; calibrated: boolean; camera: "allowed" | "denied" | "ask" | "unavailable" }
export type TvBrand = "fire_tv" | "roku" | "google_tv" | "samsung" | "lg" | "apple_tv"
/** A TV on this network. brand defaults to fire_tv. */
export interface Tv { name: string; host: string; brand?: TvBrand }
/** TV control: present only when the brain allows it for this home. tv is the paired TV. */
export interface TvSettings { on: boolean; tv?: Tv; revision?: string }
/** Where a pairing is. The native side keeps re-checking through needs_debugging and waiting_for_allow, so each moves on by itself. */
export type TvPairState = "connecting" | "needs_debugging" | "waiting_for_allow" | "needs_code" | "connected" | "failed"
export interface Account { name: string; home: string; mac: string }
/** The installed build and the last update check. */
export interface AppVersion { version: string; build: string }
export type SettingKey = "login" | "crash_reports" | "floating" | "menu_events" | "alerts_notify" | "alerts_speak" | "alerts_quiet_nights"
/** Important offers reaching him outside Home: notifications, one spoken line, quiet nights. permission is macOS's answer for notifications. */
export interface OfferAlertSettings { notify: boolean; speak: boolean; quiet_nights: boolean; permission: "on" | "off" | "ask"; focus_readable: boolean }
/** login is "approval" while macOS still waits for the person's OK in Login Items, and "unavailable" when this copy can't be added. */
/** The epoch names the Home this Mac is signed in to now; a card write carries the one its yes was given in. */
export interface Settings { /** macOS already lets Remy read Contacts, so Home may read them without asking. */ contacts?: boolean; contacts_access?: "ready" | "off" | "denied" | "restricted" | "unavailable"; epoch?: string; account_key?: string; notes_session?: string; appOnly?: boolean; /** The app-only window can talk: the Mac and the brain both take speech. */ talk?: boolean; hotkey: string; apps: AppPermission[]; wake?: { on: boolean; /** The app-only window: this Mac waits for “Hey Remy” right now. */ listening?: boolean }; eyes?: EyesSettings; tv?: TvSettings; account?: Account; version?: AppVersion; login?: "on" | "off" | "approval" | "unavailable"; crash_reports?: boolean; floating?: boolean; menu_events?: boolean; alerts?: OfferAlertSettings; /** The app-only window: he turned notifications off for Remy in System Settings, so nothing reaches him outside it. */ notifications_off?: true; /** Email was skipped in first run: Home leads with Connect your email until it's connected. */ connect_email?: boolean }
export type PlanId = "trial" | "standard" | "pro" | "max"
export type BillingPlan = "remy" | "pro" | "max"
export type BillingAction = "checkout" | "portal" | "site"
export interface BillingStatus {
  revision: number
  plan: BillingPlan | null
  interval: "month" | "year" | null
  state: "trial" | "paid" | "past_due" | "free"
  trial_end: string | null
  paid_through: string | null
  cancel_at_period_end: boolean
  grant_source?: "billing" | "beta" | "none"
}
/** A paid home's month so far, in cents, from the brain. percent is the budget's share; live (Live voice, in seconds) and a trial's ends_at (ms) arrive with later brain changes. */
export interface PlanUsage { plan: PlanId; month: string; budget: { cents: number; limit: number }; today: { cents: number; guard: number }; speed: { cents: number; allowance: number }; tasks: number; percent: number; live?: { seconds: number; limit: number }; ends_at?: number; payment_due?: true }

export type PhoneCallState = "asking" | "starting" | "dialing" | "live" | "done" | "failed" | "cancelled"
export type PhoneOutcome = "answered" | "no_answer" | "busy" | "voicemail" | "dropped" | "refused" | "wrong_pin" | "limit" | "declined"
/** Something the other side asked while the call is live, open until expires_at. */
export interface PhoneQuestion { id: string; text: string; expires_at: number; answer?: string }
/** One phone call of Remy's. find_out and may_share are what it may ask and tell them; action stands for the call as shown, echoed with his yes; starts_at is when a "starting" one dials by itself, set once a window says it shows the call (phone.call.shown). */
export interface PhoneCall { id: string; direction: "in" | "out"; kind: "you" | "business" | "contact"; who: string; number: string; purpose?: string; find_out?: string; may_share?: string; source_url?: string; action?: string; warning?: string; consent?: "needed" | "given"; state: PhoneCallState; starts_at?: number; at: number; answered_at?: number; ended_at?: number; seconds?: number; outcome?: PhoneOutcome; summary?: string; follow_ups?: string[]; questions?: PhoneQuestion[]; timing?: { answer_ms?: number; stop_ms?: number; reconnects?: number } }
export interface PhoneLineTurn { who: "remy" | "you" | "them" | "note"; text: string; at: number }
export interface PhoneCallDetail extends PhoneCall { transcript: PhoneLineTurn[] }
/** Something Remy asked for during a phone call that needs a tap here. */
export interface PhoneRequest { id: string; call: string; prompt: string; app?: string; kind: ConfirmKind; expires_at: number }
/** Remy's own phone number and how it may be used. The PIN itself is never sent to Home. */
export interface Phone { number: string; owner_number?: string; owner_name?: string; callback_number?: string; pin_set: boolean; quiet: { from: string; to: string }; call_me: boolean; other_phones: boolean; calls_for_you: boolean; day_minutes: number; used_minutes: number; locked_until?: number; calls: PhoneCall[]; requests: PhoneRequest[] }
export interface PhoneChanges { owner_number?: string; owner_name?: string; callback_number?: string; pin?: string; quiet?: Phone["quiet"]; call_me?: boolean; other_phones?: boolean; calls_for_you?: boolean; day_minutes?: number; unlock?: true }

/** The brain's connection scan after Gmail or Google Calendar connects (KAR-432); `id` only on a scan.status reply. */
export interface ScanFrame { connection_key?: string; scan: string; source: "gmail" | "googlecalendar" | "outlook"; state: "running" | "partial" | "done" | "failed"; read: number; found: number; window_days: number; started_at: number; connected_at: number; deadline_at: number; first_offer_at?: number; retry?: true; found_by?: Record<string, number> }

export type BrainIn =
  | ({ type: "bots"; id: string; waitingOn?: WaitingOn[] } & BotSnapshot)
  | { type: "bots.changed"; revision: number }
  | ({ type: "scan"; id?: string } & ScanFrame)
  | { type: "history"; id: string; turns: Turn[]; more: boolean }
  | { type: "turn"; turn: Turn }
  | { type: "memory"; id?: string; facts: Fact[]; learning: boolean; forgotten?: number; chatsForgotten?: true; pending?: boolean; remembered?: string }
  | ({ type: "confirm" } & Confirm)
  | { type: "confirm.cleared"; id: string; outcome: "yes" | "no" | "expired" }
  | ({ type: "run" } & Run)
  | { type: "reply.partial"; id: string; text: string }
  | { type: "error"; checks?: SourceCheck[]; id: string; error: string; calendar_permissions?: CalendarPermission[] }
  | { type: "history.deleted"; id?: string; turns: string[] }
  | { type: "apps"; id?: string; apps: ConnectedApp[]; removed?: { slug: string; key: string }; removals?: { slug: string; key: string }[]; signin?: SignIn }
  | { type: "apps"; id?: string; apps?: undefined; removed: { slug: string; mailKey?: string } }
  | { type: "devices"; id?: string; devices: Device[] }
  | { type: "device.state"; states: DeviceState[] }
  | { type: "devices.link"; id: string; code?: string; url?: string; app_url?: string; expires_at?: number; error?: DeviceLinkError }
  | { type: "apps.connect"; id: string; connection_key?: string; url?: string; error?: ConnectError; name?: string }
  | { type: "feed"; checks?: SourceCheck[]; id?: string; /** The invite he just answered, which leaves. */ accepted?: string; /** Google hasn't said that yes landed. */ unconfirmed?: true; items?: FeedItem[]; mail?: MailRow[]; /** His inbox holds more than `mail` lists. */ mail_more?: true; contacts?: ContactWork[]; names?: KnownName[]; waitingOn?: WaitingOn[]; botRevision?: number; updates?: string[]; no_reply?: string[]; updates_for?: string; updates_reset?: true; updates_discarded?: true; /** The sender whose mail his last answer settled. */ taught?: TaughtSender; partial?: string[]; reading?: string[]; sent?: string[]; failed?: { item: string; error: string; maybe_sent?: true; /** Someone wrote before it could go: what he hasn't been shown yet. */ newer?: NewerMail }[] }
  | { type: "run.reviewed"; id: string; run: string; undone: string[]; remaining: string[]; retryable: boolean }
  | ({ type: "place" } & Place)
  | ({ type: "weather"; id?: string } & Weather)
  | { type: "apps.catalog"; id: string; apps: CatalogApp[]; total: number; next?: string; categories?: CatalogCategory[] }
  | { type: "suggestion"; suggestion: Suggestion }
  | { type: "suggestions"; id?: string; suggestions: Suggestion[]; used?: number }
  | { type: "features"; types: string[] }
  | { type: "feed.detail"; id?: string; item: FeedItem }
  | { type: "feed.review"; id: string; review: GmailReview }
  | { type: "feed.found"; id: string; items: MailRow[]; failed?: true }
  | { type: "event.answered"; id?: string; event: string; answer: Answer; scope: "one" | "all"; series?: string; /** Google hasn't said that it landed. */ unconfirmed?: true; /** It was his answer already, so nothing was sent. */ kept?: true }
  | { type: "event.opened"; id: string; event: string; details: EventDetails }
  | EventSaved
  | { type: "calendar.found"; id: string; events: FoundEvent[]; accounts?: string[]; failed?: true }
  | ({ type: "catchup"; id?: string; suggestion: string } & Catchup)
  | ({ type: "errand"; id?: string; task: string } & Errand)
  | ({ type: "suggestions.settings"; id?: string } & ProactiveSettings)
  | { type: "hosted.settings"; id?: string; paused: boolean; revision: number; conflict?: true }
  | { type: "usage"; id?: string; usage: PlanUsage | null; live?: PlanUsage["live"]; billing?: BillingStatus | null }
  | { type: "usage.notice" | "usage.paused"; usage: PlanUsage; live?: PlanUsage["live"]; resets_at: number }
  /** The owner's own monthly spending limit, nearly used. */
  | { type: "usage.notice"; usage?: undefined; spending: { /** Of `limit`, which is in cents. */ percent: number; limit: number }; resets_at: number }
  | { type: "billing.url"; id: string; action: BillingAction; url: string }
  | { type: "undone"; id: string; undone: string[]; failed: string[] }
  | { type: "did"; id?: string; items: Did[]; more?: boolean; gone?: string[] }
  | { type: "phone"; id?: string; phone: Phone }
  | { type: "phone.call"; id?: string; call: PhoneCall | PhoneCallDetail }
  | WhoopIn

export type NodeIn =
  | { type: "contacts.mac"; id: string; status: "ready"; entries: MacContact[] }
  | { type: "contacts.mac"; id: string; status: "denied" | "unavailable" }
  | { type: "contacts.revoked" }
  | { type: "contacts.photo"; id: string; photo?: string }
  | { type: "contacts.messages"; id: string; messages: ChatMessage[] }
  | { type: "connection"; state: Connection; /** When the Mac next tries Remy's servers, in ms, while it can't reach them. */ retry_at?: number }
  /** The Mac signed out or changed account: the saved Home goes, with everything from it on screen. */
  | { type: "snapshot.clear" }
  /** The signed-in home's key, once this Mac knows whose it is. */
  | { type: "home.key"; key: string }
  | { type: "voice"; state: VoiceState; level?: number; partial?: string; /** What he asked for in this talk, by the brain's names for those requests, oldest first. */ said?: string[]; error?: string }
  | { type: "agenda"; items: AgendaItem[] }
  | { type: "activity"; home?: string; items: ActivityItem[] }
  | { type: "activity"; home?: string; item: ActivityItem }
  | { type: "feed.mutes"; id: string; senders: { app: string; id: string; name: string }[]; taught?: TaughtSender[] }
  | { type: "tasks"; id?: string; part?: Part; lists: TaskList[]; tasks: Task[]; made?: CardMade }
  | { type: "calendar"; checks?: SourceCheck[]; id?: string; part?: Part; from: number; to: number; calendars: CalendarSource[]; events: CalEvent[]; made?: CardMade; incomplete?: string[]; behind?: true; oldest_at?: number; calendar_evidence?: Record<string, { list_at?: number; events_from?: number; events_at?: number }>; /** How long ago the oldest of these days was read from its app, in ms. */ age?: number; /** For a year: when its events are, by calendar. One that couldn't be read is left out. */ marks?: Record<string, Mark[]>; /** For a year: the calendars with only some of their marks, and the apps with only some of their calendars. */ cut?: { calendars: string[]; lists: string[] }; /** The other days asked for were read again too. */ also_read?: true; deleted?: true }
  /** The past email found for today's meetings, by event, when finding it would have held up the events themselves. */
  | { type: "calendar.prep"; prep: Record<string, Related[]> }
  | { type: "quick"; items: QuickAction[] }
  | { type: "paused"; paused: boolean }
  | { type: "settings"; settings: Settings }
  /** Every TV a scan has found so far; done when the browse ends. */
  | { type: "tv.found"; id: string; tvs: Tv[]; done: boolean }
  /** length: how many characters the code shown on the TV has, while needs_code. */
  | { type: "tv.pairing"; id: string; host: string; state: TvPairState; brand?: TvBrand; length?: number; message?: string }
  | { type: "ok"; id: string; made?: CardMade }
  /** The drive to an event's place from this Mac, or why there isn't one: Location off or no fix yet, a place Maps can't find, or Maps failing. */
  | ({ type: "travel"; id?: string; event: string } & Omit<Travel, "at" | "place" | "start">)

export type Inbound = BrainIn | NodeIn | Exclude<MailAnswer, { type: "ok" }> | MailFileIn

export type BrainOut =
  | { type: "bots.get"; id: string }
  | { type: "bots.change"; id: string; command: BotCommand }
  /** `card`: the one waiting card he was looking at as he typed, which is all a typed yes can approve. */
  | { type: "request"; id: string; text: string; via: Via; receipt?: true; card?: string }
  | { type: "history.get"; id: string; before?: string; limit?: number; conversation?: string }
  | { type: "history.delete"; id: string; turns?: string[]; conversation?: string }
  | { type: "apps.list"; id: string; removal_history?: true }
  | { type: "devices.list"; id: string }
  | { type: "devices.link"; id: string }
  | { type: "device.remove"; id: string; device: string }
  | { type: "device.nickname"; id: string; target: "device" | "runner"; device: string; nickname: string | null; was: string | null }
  | { type: "device.control"; id: string; device_id: string; action: DeviceAction; level?: number }
  | { type: "apps.connect"; id: string; slug: string; add?: true }
  | { type: "apps.remove"; id: string; slug: string; key: string }
  | { type: "apps.disconnect"; id: string; slug: string }
  | { type: "feed.get"; id: string; kinds?: FeedKind[]; retry?: true; contacts?: true; check?: true; mail?: true }
  | { type: "feed.act"; id: string; item: string; action: "reply" | "done" | "snooze" | "rsvp" | "mute" | "teach"; until?: number; answer?: "yes" | "no" | "maybe"; needs?: boolean | null; /** The invite as its row showed it; without it, Remy asks before accepting. */ shown?: { title: string; start?: number; end?: number; all_day?: boolean; from?: string } }
  | { type: "feed.send"; id: string; replies: ReviewReply[] }
  | { type: "feed.review"; id: string; reply: ReviewReply }
  | { type: "feed.review.cancel"; id: string; ticket: string }
  | { type: "feed.submit"; id: string; replies: (ReviewReply & { ticket?: string })[] }
  | { type: "feed.draft"; id: string; items: string[]; explicit?: true }
  | { type: "feed.mutes"; id: string }
  | { type: "feed.unmute"; id: string; app: string; sender: string; taught?: string }
  | { type: "calendar.get"; id: string; from: number; to: number; check_today?: true; /** Other days to read again with these. */ also?: { from: number; to: number }; /** These are the days open in Calendar. */ open?: true; /** Past email with today's guests may follow in `calendar.prep`. */ prep?: "later"; /** Only when each event is, for a year or a part of one. */ year?: true; retry?: true }
  | { type: "tasks.get"; id: string }
  | { type: "tasks.create"; id: string; task: NewTask; dedupe?: true; epoch?: string; key?: string }
  | { type: "tasks.update"; id: string; task: Pick<Task, "id" | "list"> & { due: number | null; due_all_day: boolean } }
  | { type: "tasks.complete"; id: string; task: string; done: boolean }
  | { type: "calendar.create"; id: string; event: NewEvent; dedupe?: true; epoch?: string; key?: string; recheck?: true; manual_key?: string }
  | { type: "activity.undo"; id: string; activities: string[] }
  | { type: "did.get"; id: string; before?: number; agent?: string }
  | { type: "calendar.update"; id: string; event: CalEvent }
  | { type: "calendar.delete"; id: string; event: EventDeletion; /** He has decided: the addresses of everyone his window showed on it. */ seen?: string[] }
  | { type: "calendar.show"; id: string; calendar: string; shown: boolean }
  | { type: "apps.catalog"; id: string; query?: string; category?: string; ready?: boolean; cursor?: string; limit?: number }
  | { type: "suggestions.get"; id: string; shape?: 2 }
  | { type: "feed.detail"; id: string; item: string; fresh?: true }
  | { type: "feed.find"; id: string; query: string }
  | { type: "calendar.find"; id: string; query: string }
  | { type: "catchup.get"; id: string; suggestion: string }
  | { type: "task.errand"; id: string; task: TaskRef }
  | { type: "task.errand.cancel"; id: string; task: string }
  | { type: "task.help"; id: string; task: TaskRef; step?: boolean }
  | { type: "suggestion.feedback"; id: string; suggestion: string; less: "kind" | "rule" | null }
  | { type: "run.review"; id: string; run: string; keep: boolean; receipt?: true; activity?: string }
  | EventAsk
  | { type: "event.rsvp"; id: string; event: string; answer: Answer; /** With `event.answer` in features: this date or every one, and the event as he saw it. Anything else and the brain sends nothing. */ scope?: "one" | "all"; shown?: { title: string; start: number; end: number; all_day?: boolean; series?: string } }
  | { type: "weather.get"; id: string }
  | { type: "scan.status"; id: string }
  | { type: "scan.retry"; id: string; scan: string }
  | { type: "suggestion.act"; id: string; suggestion: string; action: "accept" | "dismiss" | "snooze" | "never"; until?: number; draft?: string; mail_action?: MailActionKind }
  | { type: "suggestions.settings"; id: string; on?: boolean; brief_at?: string; kinds?: Partial<Record<SuggestionKind, boolean>>; unmute?: string | string[]; mute?: string | string[] }
  | { type: "memory.list"; id: string; query?: string; limit?: number }
  | { type: "memory.update"; id: string; fact: string; text: string }
  | { type: "memory.forget"; id: string; ids?: string[] | "all"; about?: string; confirmChats?: true }
  | { type: "memory.learning"; id: string; on: boolean }
  | { type: "confirm.answer"; id: string; yes: boolean }
  | { type: "stop"; id: string; run?: string }
  | { type: "hosted.settings"; id: string; paused?: boolean; expect?: number }
  | { type: "usage.get"; id: string }
  | { type: "billing.open"; id: string; action: BillingAction; plan?: BillingPlan; interval?: "month" | "year" }
  | { type: "phone.get"; id: string }
  | { type: "phone.set"; id: string; changes: PhoneChanges }
  | { type: "phone.ring"; id: string }
  | { type: "phone.call.shown"; id: string; call: string }
  | { type: "phone.call.get"; id: string; call: string }
  | { type: "phone.call.answer"; id: string; call: string; yes: boolean; action?: string; consent?: true }
  | { type: "phone.call.stop"; id: string; call: string }
  | { type: "phone.call.delete"; id: string; call: string }
  | { type: "phone.call.reply"; id: string; call: string; question: string; text: string }
  | { type: "phone.request.answer"; id: string; request: string; yes: boolean }
  | WhoopOut

export type NodeOut =
  | { type: "memory.remember"; id: string; text: string; session: string }
  | { type: "contacts.mac"; id: string; requestAccess: boolean }
  | { type: "contacts.photo"; id: string; contact: string }
  /** A card's own numbers and emails are looked up on the Mac by its id; anyone else is asked for by handle. */
  | { type: "contacts.messages"; id: string; contact?: string; handle?: string }
  /** The Mac builds the link itself from `how` and a checked number or email, so nothing else can be opened with it. */
  | { type: "contacts.open"; id: string; how: ContactLink; to?: string }
  | { type: "hello"; id: string }
  /** Try again while Remy's servers are out of reach: the Mac connects now instead of waiting. */
  | { type: "reconnect"; id: string }
  | { type: "undo"; id: string; activity?: string; activities?: string[] }
  | { type: "reminder.complete"; id: string; reminder: string }
  | { type: "voice.start"; id: string }
  | { type: "voice.stop"; id: string }
  | { type: "quick.pin"; id: string; text: string; pinned: boolean }
  | { type: "quick.remove"; id: string; text: string }
  | { type: "pause"; id: string; on: boolean }
  | { type: "wake.settings"; id: string; on: boolean }
  | { type: "settings.set"; id: string; key: SettingKey; on: boolean }
  | { type: "update.check"; id: string }
  | { type: "logs.export"; id: string }
  | { type: "account.sign_out"; id: string; invite?: boolean }
  | { type: "remy.remove"; id: string }
  | { type: "eyes.settings"; id: string; on: boolean }
  | { type: "eyes.calibrate"; id: string }
  | { type: "tv.settings"; id: string; on: boolean }
  | { type: "tv.scan"; id: string }
  | { type: "tv.pair"; id: string; host: string; name?: string }
  | { type: "tv.code"; id: string; host: string; code: string }
  | { type: "tv.forget"; id: string; revision: string }
  /** Stops a scan or a pairing that's still retrying: sent when setup closes. */
  | { type: "tv.cancel"; id: string }
  | { type: "place.set"; id: string; place: Place }
  | { type: "permission.request"; id: string; app: string }
  | { type: "travel.get"; id: string; event: string; place: string; start: number }
  | { type: "open"; id: string; target: string }
  | { type: "window.close"; id: string }
  | { type: "window.drag"; id: string }
  | { type: "feedback.send"; id: string; text: string }

export type Outbound = BrainOut | NodeOut | MailRequest | MailFileOut

export interface Bridge<Sent = void> {
  send(message: Outbound, workHome?: string | null): Sent
  subscribe(listener: (message: Inbound) => void): () => void
}

/** A typed card from the brain: the facts that matter for this kind of item and the steps one yes performs. */
export type CardType = "trip" | "flight" | "car" | "hotel" | "event" | "appointment" | "bill" | "renewal"
export interface CardFact { label: string; value: string; quote?: string; url?: string }
/** A card writes names and places as shown; amounts and email links wait in a to-do's exact until the person includes them. */
export interface CardEvent { title: string; start: number; end: number; all_day?: boolean; place?: string; notes?: string; exact?: { title?: string; place?: string } }
export interface CardTask { title: string; due?: number; due_all_day?: boolean; notes?: string; exact?: { title?: string; notes?: string } }
export interface CardStep { id: string; kind: "event" | "task"; label: string; detail?: string; checked: boolean; events?: CardEvent[]; task?: CardTask; sources?: { url: string }[] }
export interface TypedCard { version: 1; type: CardType; title: string; subtitle?: string; facts: CardFact[]; steps: CardStep[]; sources: string[]; ends_at: number; /** The time zone its first part starts in. */ zone?: string }
/** What one add made: its activity id (and the Mac's item id); `existing` when an identical item was already there, so nothing was added. */
export interface CardMade { id?: string; activity?: string; existing?: boolean; verified?: boolean; undo: boolean; request?: string }

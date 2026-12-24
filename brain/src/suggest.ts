import { type CalEvent, type CalendarInviteEvidence, instant, localDay, nextDay, Refusal, startOfDay } from "./calendar.ts";
import { type FeedItem, googleEventId, type Message, type Related } from "./feed.ts";
import type { Sql } from "./memory.ts";
import { forecastSource, type Source } from "./sources.ts";
import type { Forecast } from "./weather.ts";
import { isMailRule, MAIL_RULE, MAIL_RULES, type MailOffer } from "./mail-actions.ts";
import type { TypedCard } from "./cards.ts";
import { fmt } from "./bulk.ts";
import type { MailFact } from "./mail-research.ts";

/**
 * Proactive suggestions: rules over data the home already has (the feed's cache, the calendar, the forecast),
 * with no model call. Every live suggestion is sent, ranked closest deadline first, and none is made twice.
 */

export type Kind = "nudge" | "follow_up" | "offer" | "brief";

export interface Suggestion {
  /** "<rule>:<source>", so one source is suggested at most once. */
  id: string;
  connection_key?: string;
  kind: Kind;
  rule: { id: string; label: string };
  title: string;
  /** The one line of context under the title. */
  detail?: string;
  /** Where the detail's facts came from on the web (the brief's weather). */
  detail_sources?: Source[];
  /** Why the rule fired, behind the window's info button. */
  why?: string;
  at: number;
  expires_at?: number;
  /** Accepting runs `request` as a typed turn, so a send still asks first. */
  offer?: { label: string; request: string };
  mail_actions?: MailOffer[];
  mail_rank?: number;
  mail_local?: true;
  ticket_needs_date?: true;
  mail_facts?: MailFact[];
  /** A typed card: the facts that matter for this kind of item and the steps one yes performs. */
  card?: TypedCard;
  /** Only a brief has items. */
  items?: { app: string; title: string; why?: string; url?: string; due_at?: number; connection_key?: string }[];
  /** The messages behind it, oldest first. */
  source?: Message[];
  /** For an unanswered invite, the calendar event's id, which event.rsvp takes. */
  event?: string;
  /** Opening it runs catchup.get, which says what each message wants and offers the actions that finish it. */
  catchup?: true;
  /** What it's about, such as the pull request a review nudge is for. */
  related?: Related[];
}

export interface Settings { on: boolean; brief_at: string; kinds: Record<Kind, boolean>; muted: { id: string; label: string }[] }

/** A suggestion a rule found, its app, the feed item behind it if any, and the deadline it's ranked by. */
export interface Candidate { suggestion: Suggestion; app: string; item?: string; deadline?: number }
export const CALENDAR_CONNECT_RULE = { id: "calendar.connect", label: "Upcoming Calendar invitations" };
export const calendarConnectScope = (key: string) => CALENDAR_CONNECT_RULE.id + ":" + key;
export const isHomeBriefingOffer = (suggestion: Suggestion) =>
  isMailRule(suggestion.rule.id) || suggestion.rule.id === CALENDAR_CONNECT_RULE.id;

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const KINDS: Kind[] = ["nudge", "follow_up", "offer", "brief"];
const DEFAULTS: Settings = { on: true, brief_at: "08:00", kinds: { nudge: true, follow_up: true, offer: true, brief: true }, muted: [] };
/** Checks run at these local hours, plus once at the brief's time. */
const CHECK_HOURS = [8, 10, 12, 14, 16, 18, 20, 22];
const BRIEF_ITEMS = 5;
/** A brief that missed its time is dropped at noon, or this long after a brief time set later in the day. */
const BRIEF_LATE_MS = 4 * HOUR;
const BRIEF = "brief.morning";
/** At most this many messages behind one suggestion. */
const SOURCE_MAX = 5;
/** Slack mentions and direct messages it takes before a catch-up is offered, at most once a day. */
const CATCHUP_MIN = 3;

/** A feed item as the message behind a suggestion, saying `text`. */
const said = (item: FeedItem, text = item.snippet ?? item.title): Message[] => (item.from ? [{
  from: { name: item.from.name, ...(item.from.handle ? (item.from.handle.includes("@") ? { email: item.from.handle } : { handle: item.from.handle }) : {}) },
  at: item.at, text, app: item.app, ...(item.url ? { url: item.url } : {}),
}] : []);
/** Only the fields that have something in them. */
const filled = (fields: { source?: Message[]; related?: Related[] }) => Object.fromEntries(Object.entries(fields).filter(([, value]) => value?.length));

export const CLEANUP_RULE = { id: "gmail.cleanup", label: "Inbox cleanup" };

export const RULES: Record<string, { label: string; kind: Kind }> = {
  "calendar.rsvp": { label: "Invites you haven't answered", kind: "nudge" },
  "linear.due": { label: "Issues due today", kind: "nudge" },
  "github.review": { label: "Reviews waiting on you", kind: "nudge" },
  "gmail.reply": { label: "People waiting on a reply", kind: "offer" },
  "slack.catchup": { label: "Slack catch-ups", kind: "offer" },
  [CALENDAR_CONNECT_RULE.id]: { label: CALENDAR_CONNECT_RULE.label, kind: "offer" },
  [MAIL_RULE.id]: { label: MAIL_RULE.label, kind: "offer" },
  ...Object.fromEntries(Object.values(MAIL_RULES).map((rule) => [rule.id, { label: rule.label, kind: "offer" as Kind }])),
  [CLEANUP_RULE.id]: { label: CLEANUP_RULE.label, kind: "offer" },
  [BRIEF]: { label: "Morning brief", kind: "brief" },
};

const rule = (id: string) => ({ id, label: RULES[id].label });
const clock = (at: number, timeZone: string) =>
  new Intl.DateTimeFormat("en-US", { timeZone, hour: "numeric", minute: "2-digit" }).format(at).replace(":00", "").replace(/\s([AP])M$/, (_, half: string) => ` ${half.toLowerCase()}m`);
const weekday = (at: number, timeZone: string) => new Intl.DateTimeFormat("en-US", { timeZone, weekday: "long" }).format(at);
/** The first instant of the local day after `at`'s. */
const midnight = (at: number, timeZone: string) => startOfDay(nextDay(localDay(at, timeZone)), timeZone);

/** Whether `settings` let `suggestion` through: its kind is on and its rule isn't stopped. */
/** Whether `rule` is stopped, by itself or, for a typed email rule, by stopping all email next steps. */
const muted = (settings: Settings, rule: string) => settings.muted.some((one) => one.id === rule || (isMailRule(rule) && one.id === MAIL_RULE.id));
export const allowed = (settings: Settings, suggestion: Suggestion) => settings.kinds[suggestion.kind] && !muted(settings, suggestion.rule.id);

/** Clutter it takes before a cleanup is offered. */
const CLEANUP_MIN = 100;
/** About 12,900: two significant figures. */
const about = (n: number) => {
  const step = 10 ** Math.max(0, Math.floor(Math.log10(n)) - 1);
  return Math.round(n / step) * step;
};

/** When an account's next clutter estimate is due after this one: a low estimate waits for the next UTC day, a failed one an hour. */
export const nextEstimate = (estimate: { total: number } | undefined, now: number) => estimate ? (Math.floor(now / DAY) + 1) * DAY : now + 60 * 60 * 1000;

/** This week's cleanup offer, so a check reuses it instead of asking Gmail again. */
export const cleanupId = (now: number) => `${CLEANUP_RULE.id}:${Math.floor(now / (7 * DAY))}`;

/** A cleanup offer from Gmail's own estimate of the inbox's clutter, once a week at most; its yes asks for the full scan and its one plan. */
export function cleanupOffer(estimate: { total: number; month: number } | undefined, now: number, timeZone: string): Candidate | undefined {
  if (!estimate || estimate.total < CLEANUP_MIN) return undefined;
  return { app: "gmail", suggestion: {
    id: cleanupId(now), kind: "offer", rule: CLEANUP_RULE, at: now, expires_at: midnight(now, timeZone),
    title: `About ${fmt(about(estimate.total))} promotions and updates in your inbox`,
    ...(estimate.month ? { detail: `About ${fmt(about(estimate.month))} in the last 30 days` } : {}),
    offer: { label: "Review cleanup", request: "Clean up my Gmail inbox" },
  } };
}

/** What the rules find in the feed right now. */
export function candidates(items: FeedItem[], now: number, timeZone: string): Candidate[] {
  const today = localDay(now, timeZone);
  const found: Candidate[] = [];
  const add = (id: string, app: string, source: string, fields: Omit<Suggestion, "id" | "kind" | "rule" | "at">, item?: string, deadline?: number) => found.push({
    suggestion: { id: `${id}:${source}`, kind: RULES[id].kind, rule: rule(id), at: now, expires_at: Math.min(deadline ?? Infinity, midnight(now, timeZone)), ...fields },
    app, ...(item ? { item } : {}), ...(deadline !== undefined ? { deadline } : {}),
  });
  for (const item of items) {
    if (item.kind === "invite" && item.due_at !== undefined && item.due_at > now && item.due_at - now <= DAY) {
      const starts = `Starts${localDay(item.due_at, timeZone) === today ? "" : " tomorrow"} at ${clock(item.due_at, timeZone)}`;
      const clash = item.clash ? `, when you have ${item.clash}` : "";
      add("calendar.rsvp", item.app, item.id, { title: item.title, detail: `${starts}${clash}`, why: `${starts}${clash ? `${clash}, and` : " and"} you haven't answered${item.from ? ` ${item.from.name}` : ""}`,
        event: item.id, ...filled({ source: said(item, item.title) }) }, item.id, item.due_at);
    } else if (item.app === "linear" && item.kind === "due" && item.due_at !== undefined && localDay(item.due_at, timeZone) === today) {
      const issue = /^linear:([A-Z][A-Z0-9]*-\d+)$/.exec(item.id)?.[1];
      add("linear.due", item.app, item.id, { title: item.title, why: `${item.title.split(" ")[0]} is due today`,
        ...(issue ? { offer: { label: "Where it stands", request: `Look up ${issue} in Linear and tell me where it stands and what's left before it's due today. Offer to move the due date or hand it to someone, and ask me before changing anything.` } } : {}) }, item.id, item.due_at);
    } else if (item.kind === "review" && now - item.at > DAY) {
      const ago = localDay(item.at, timeZone) === localDay(now - DAY, timeZone) ? "yesterday" : `on ${weekday(item.at, timeZone)}`;
      const pull = item.url && /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/.test(item.url) ? item.url : undefined;
      add("github.review", item.app, item.id, { title: item.title, ...(item.snippet ? { detail: item.snippet } : {}), why: `${item.from?.name ?? "Someone"} asked for your review ${ago}`,
        ...(pull ? { offer: { label: "Summarise", request: `Read the pull request at ${pull} and tell me in two sentences what it changes and what needs my judgment. Don't comment, approve or merge anything.` } } : {}),
        ...filled({ source: said(item, item.title), related: [{ kind: "pr", app: item.app, title: item.title, at: item.at, ...(item.snippet ? { meta: item.snippet } : {}), ...(item.url ? { url: item.url } : {}) }] }) }, item.id);
    }
  }
  const unread = new Map<string, FeedItem[]>();
  for (const item of items) if (item.app === "gmail" && item.kind === "reply" && item.from?.id) {
    const key = (/^gmail:[a-f0-9]{64}:/.exec(item.id)?.[0] ?? "") + item.from.id;
    unread.set(key, [...(unread.get(key) ?? []), item]);
  }
  for (const mail of unread.values()) {
    const oldest = Math.min(...mail.map((item) => item.at));
    if (mail.length < 2 || now - oldest <= DAY) continue;
    const newest = mail.reduce((a, b) => (b.at > a.at ? b : a));
    const name = newest.from!.name;
    const sender = newest.from!.id!;
    add("gmail.reply", "gmail", `${sender}:${newest.id}`, {
      title: `Reply to ${name}`, detail: `${mail.length} unread emails`, why: `${name} wrote ${mail.length} times since ${weekday(oldest, timeZone)}`,
      ...(!mail.some((item) => /^gmail:[a-f0-9]{64}:/.test(item.id)) && /^[\w.!#$%&'*+/=?^`{|}~-]+@[\w-]+(?:\.[\w-]+)+$/.test(sender)
        ? { offer: { label: "Draft replies", request: `Draft replies to the ${mail.length} unread emails from ${sender}, and show me before sending anything.` } } : {}),
      ...filled({ source: [...mail].sort((a, b) => a.at - b.at).slice(-SOURCE_MAX).flatMap((item) => said(item)) }),
    }, newest.id);
  }
  const pings = items.filter((item) => item.app === "slack" && item.kind === "mention").sort((a, b) => a.at - b.at);
  if (pings.length >= CATCHUP_MIN) {
    const people = [...new Set(pings.map((item) => item.from?.name?.split(" ")[0]).filter((name): name is string => Boolean(name)))];
    const names = people.length > 3 ? `${people.slice(0, 2).join(", ")} and ${people.length - 2} more` : people.length > 1 ? `${people.slice(0, -1).join(", ")} and ${people.at(-1)}` : people[0];
    add("slack.catchup", "slack", today, {
      title: people.length > 1 ? `${people.length} people need you on Slack` : `${people[0] ?? "Someone"} needs you on Slack`,
      ...(names ? { detail: names } : {}),
      why: `${pings.length} mentions and direct messages since ${localDay(pings[0].at, timeZone) === today ? clock(pings[0].at, timeZone) : weekday(pings[0].at, timeZone)}`,
      catchup: true,
      ...filled({ source: pings.slice(-SOURCE_MAX).flatMap((item) => said(item)) }),
    });
  }
  return found;
}

/** Whether he said no to it. On someone else's calendar `attendees` marks its holder as him, and `guest_list` marks him. */
const declined = ({ answer, attendees, guest_list }: CalEvent) => (answer?.status ?? (guest_list ?? attendees)?.find((guest) => guest.you)?.status) === "no";

/** The morning brief: today's events still ahead, the top suggestions, and the day's weather. */
export function brief(found: Candidate[], events: (CalEvent & { app: string; connection_key?: string })[], forecast: Forecast | undefined, now: number, timeZone: string): Candidate {
  const day = localDay(now, timeZone);
  const timed = events.filter((event) => !event.all_day && !declined(event) && localDay(event.start, timeZone) === day);
  const items = [
    ...timed.filter((event) => event.start > now).map((event) => {
      const clash = timed.find((other) => other !== event && !(other.title === event.title && other.start === event.start)
        && other.start < event.end && other.end > event.start);
      return { app: event.app, title: event.title, why: `At ${clock(event.start, timeZone)}${clash ? `, when you also have ${clash.title}` : ""}`, ...(event.link ? { url: event.link } : {}), due_at: event.start,
        ...(event.connection_key ? { connection_key: event.connection_key } : {}) };
    }),
    ...ranked(found, now).map(({ suggestion, app }) => ({ app, title: suggestion.title, ...(suggestion.why ? { why: suggestion.why } : {}),
      ...(suggestion.connection_key ? { connection_key: suggestion.connection_key } : {}) })),
  ].slice(0, BRIEF_ITEMS);
  const unit = forecast?.units === "c" ? "°C" : "°F";
  const today = forecast?.days.find((entry) => entry.date === day);
  const weather = today ? `${today.text[0].toUpperCase()}${today.text.slice(1)}, high ${Math.round(today.high)}${unit}, low ${Math.round(today.low)}${unit}` : undefined;
  return {
    suggestion: { id: `${BRIEF}:${day}`, kind: "brief", rule: rule(BRIEF), title: "Your morning", ...(weather ? { detail: weather, detail_sources: [forecastSource(forecast!)] } : {}), at: now, expires_at: midnight(now, timeZone), items },
    app: "remy",
  };
}

/** Closest deadline first, then the rest oldest first. */
function ranked(found: Candidate[], now: number): Candidate[] {
  const byTime = [...found].sort((a, b) => (a.deadline ?? Infinity) - (b.deadline ?? Infinity) || a.suggestion.at - b.suggestion.at);
  return rankMail(byTime, now);
}

function rankMail<T extends Pick<Candidate, "suggestion" | "deadline">>(items: T[], now: number | undefined, demoted: (item: Suggestion) => boolean = () => false): T[] {
  const positions = items.flatMap(({ suggestion }, index) => isHomeBriefingOffer(suggestion) ? [index] : []);
  const mail = positions.map((index) => {
    const item = items[index];
    const { suggestion, deadline } = item;
    const steps = suggestion.card?.steps.flatMap((step) => step.task?.due ? [step.task.due] : step.events?.map((event) => event.start) ?? []) ?? [];
    const next = now === undefined ? Infinity : suggestion.mail_rank === 0 ? now : suggestion.rule.id === CALENDAR_CONNECT_RULE.id ? Infinity
      : Math.min(deadline ?? Infinity, ...steps.filter((at) => at > now));
    return { item, next, less: Number(demoted(suggestion)), rank: suggestion.mail_rank ?? 5 };
  }).sort((a, b) => a.less - b.less || a.next - b.next || a.rank - b.rank);
  for (const [i, index] of positions.entries()) items[index] = mail[i].item;
  return items;
}

/** The next check in `timeZone`: every 2 hours from 8 am to 10 pm, and at the brief's time; undefined while suggestions are off. */
export function nextCheck(now: number, timeZone: string, settings: Settings): number | undefined {
  if (!settings.on) return undefined;
  const today = localDay(now, timeZone);
  return Math.min(...[today, nextDay(today)].flatMap((day) => [
    ...CHECK_HOURS.map((hour) => `${day}T${String(hour).padStart(2, "0")}:00:00`), `${day}T${settings.brief_at}:00`,
  ]).map((wall) => instant(wall, timeZone)).filter((at) => at > now));
}

/** The day whose brief is due: past its time, and before noon or 4 hours after it, whichever is later. */
export function briefDue(now: number, timeZone: string, settings: Settings): string | undefined {
  const day = localDay(now, timeZone);
  const at = instant(`${day}T${settings.brief_at}:00`, timeZone);
  const late = Math.max(instant(`${day}T12:00:00`, timeZone), at + BRIEF_LATE_MS);
  return settings.on && now >= at && now < late ? day : undefined;
}

/** Whether any rule that reads the feed can still suggest something, so a check is worth its Composio reads. */
export const readsFeed = (settings: Settings) =>
  Object.entries(RULES).some(([id, { kind }]) => kind !== "brief" && id !== CALENDAR_CONNECT_RULE.id
    && settings.kinds[kind] && !muted(settings, id));

/** The home's suggestions and their settings, in its SQLite. */
export class Suggestions {
  constructor(private readonly sql: Sql) {
    sql.exec(`CREATE TABLE IF NOT EXISTS suggestions (id TEXT PRIMARY KEY, app TEXT NOT NULL, item TEXT, rule TEXT NOT NULL, state TEXT NOT NULL, until INTEGER,
      deadline INTEGER, at INTEGER NOT NULL, expires INTEGER NOT NULL, value TEXT NOT NULL)`);
    sql.exec("CREATE TABLE IF NOT EXISTS suggestion_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  }

  settings(): Settings {
    const row = this.sql.exec("SELECT value FROM suggestion_settings WHERE key = 'settings'").toArray()[0];
    if (!row) return structuredClone(DEFAULTS);
    const settings: Settings = { ...structuredClone(DEFAULTS), ...JSON.parse(String(row.value)) };
    settings.muted = settings.muted.map((muted) => ({ id: muted.id, label: RULES[muted.id]?.label ?? muted.label }));
    return settings;
  }

  /** Applies the window's change; `unmute` takes rule ids off the muted list and `mute` puts them on it. A rule this
   * brain doesn't know yet is kept by its id, so it's honored once the rule arrives. */
  configure(change: { on?: unknown; brief_at?: unknown; kinds?: unknown; unmute?: unknown; mute?: unknown }): Settings {
    const settings = this.settings();
    if (change.on !== undefined) settings.on = change.on === true;
    if (change.brief_at !== undefined) {
      const at = String(change.brief_at);
      if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(at)) throw new Refusal("Choose a time like 08:00 for the brief.");
      settings.brief_at = at;
    }
    const kinds = (change.kinds && typeof change.kinds === "object" ? change.kinds : {}) as Record<string, unknown>;
    for (const kind of KINDS) if (typeof kinds[kind] === "boolean") settings.kinds[kind] = kinds[kind];
    const unmute = new Set([change.unmute ?? []].flat().map(String));
    settings.muted = settings.muted.filter((muted) => !unmute.has(muted.id));
    for (const id of new Set([change.mute ?? []].flat().map(String))) {
      if (!/^[a-z0-9_-]+(\.[a-z0-9_-]+)+$/i.test(id) || id.length > 80) throw new Refusal("That suggestion can't be stopped.");
      if (!settings.muted.some((muted) => muted.id === id)) settings.muted.push({ id, label: RULES[id]?.label ?? id });
    }
    this.save(settings);
    return settings;
  }

  /** The rules and kinds he asked to see less of: they rank after everything else and stay out of the brief. */
  less(): { rules: string[]; kinds: string[] } {
    const row = this.sql.exec("SELECT value FROM suggestion_settings WHERE key = 'less'").toArray()[0];
    return row ? JSON.parse(String(row.value)) : { rules: [], kinds: [] };
  }

  /** Whether he asked to see less of the suggestion's rule or kind. */
  demoted(suggestion: Suggestion, less = this.less()): boolean {
    return less.rules.includes(suggestion.rule.id) || less.kinds.includes(suggestion.kind);
  }

  /** "Less like this" on a suggestion: its rule or its kind ranks last and leaves the brief; null takes both back. */
  feedback(id: string, less: unknown): void {
    const suggestion = this.get(id);
    if (!suggestion) throw new Refusal("That suggestion has gone.");
    if (less !== "rule" && less !== "kind" && less !== null) throw new Refusal("Choose less of this rule or this kind.");
    const current = this.less();
    const rules = current.rules.filter((rule) => rule !== suggestion.rule.id);
    const kinds = current.kinds.filter((kind) => kind !== suggestion.kind);
    if (less === "rule") rules.push(suggestion.rule.id);
    if (less === "kind") kinds.push(suggestion.kind);
    this.sql.exec("INSERT OR REPLACE INTO suggestion_settings (key, value) VALUES ('less', ?)", JSON.stringify({ rules, kinds }));
  }

  /** Stops a rule suggesting anything. */
  mute(id: string): void {
    if (!RULES[id]) throw new Refusal("That suggestion can't be stopped.");
    const settings = this.settings();
    if (!settings.muted.some((muted) => muted.id === id)) settings.muted.push(rule(id));
    this.save(settings);
  }

  private save(settings: Settings): void {
    this.sql.exec("INSERT OR REPLACE INTO suggestion_settings (key, value) VALUES ('settings', ?)", JSON.stringify(settings));
  }

  /**
   * Keeps what a check found and returns the suggestions it never made before. Open or snoozed ones from an app
   * in `read` that the check no longer finds are gone: the invite was answered, the review done. One whose feed item he
   * hid is kept, so it returns when a feed snooze ends. A brief is kept the same way. Nothing is made while suggestions are off.
   */
  found(found: Candidate[], now: number, read: string[], briefed?: Candidate, hidden: (item: string) => boolean = () => false,
    mail?: { complete: boolean; completeApps?: ReadonlySet<string>; answered: ReadonlySet<string> }): Suggestion[] {
    const settings = this.settings();
    const ids = new Set(found.map((candidate) => candidate.suggestion.id));
    for (const row of this.sql.exec("SELECT id, app, item, rule, value FROM suggestions WHERE state IN ('open', 'snoozed') AND rule != ?", BRIEF).toArray()) {
      if (ids.has(String(row.id)) || (row.item && hidden(String(row.item)))) continue;
      const localGone = mail && (mail.answered.has(String(row.item))
        || ((mail.completeApps ? mail.completeApps.has(String(row.app)) : row.app === "gmail" && mail.complete)
          && isMailRule(String(row.rule)) && (JSON.parse(String(row.value)) as Suggestion).mail_local));
      if (read.includes(String(row.app)) || localGone) this.sql.exec("UPDATE suggestions SET state = 'gone' WHERE id = ?", String(row.id));
    }
    for (const row of this.sql.exec("SELECT id, app, rule FROM suggestions WHERE expires < ?", now - 7 * DAY).toArray()) {
      if (!ids.has(String(row.id)) && (row.rule === BRIEF || read.includes(String(row.app)))) this.sql.exec("DELETE FROM suggestions WHERE id = ?", String(row.id));
    }
    const fresh: Suggestion[] = [];
    if (!settings.on) return fresh;
    for (const { suggestion, app, item, deadline } of [...(briefed ? [briefed] : []), ...ranked(found, now)]) {
      if (!allowed(settings, suggestion)) continue;
      const held = this.sql.exec("SELECT state, value FROM suggestions WHERE id = ?", suggestion.id).toArray()[0];
      if (held) {
        const value = JSON.stringify(suggestion);
        if (isHomeBriefingOffer(suggestion) && (held.state === "gone" || ((held.state === "open" || held.state === "snoozed") && held.value !== value))) {
          const state = held.state === "snoozed" ? "snoozed" : "open";
          this.sql.exec("UPDATE suggestions SET state = ?, value = ?, deadline = ?, expires = ? WHERE id = ?", state, value,
            deadline ?? null, suggestion.expires_at ?? Number.MAX_SAFE_INTEGER, suggestion.id);
          if (state === "open") fresh.push(suggestion);
        } else if (suggestion.connection_key && !(JSON.parse(String(held.value)) as Suggestion).connection_key) {
          this.sql.exec("UPDATE suggestions SET item = ?, value = ? WHERE id = ?", item ?? null, value, suggestion.id);
        }
        continue;
      }
      this.sql.exec("INSERT INTO suggestions (id, app, item, rule, state, deadline, at, expires, value) VALUES (?, ?, ?, ?, 'open', ?, ?, ?, ?)",
        suggestion.id, app, item ?? null, suggestion.rule.id, deadline ?? null, now, suggestion.expires_at ?? Number.MAX_SAFE_INTEGER, JSON.stringify(suggestion));
      fresh.push(suggestion);
    }
    return fresh;
  }

  reconcileCalendarConnect(key: string, from: number, to: number, events: ReadonlyMap<string, CalendarInviteEvidence>, complete: boolean): boolean {
    const observed = new Map([...events].map(([id, evidence]) => [googleEventId("googlecalendar:" + key + ":", id), evidence]));
    let changed = false;
    for (const { id, item, deadline } of this.sql.exec(
      "SELECT id, item, deadline FROM suggestions WHERE app = ? AND state IN ('open', 'snoozed') AND deadline >= ? AND deadline < ?",
      calendarConnectScope(key), from, to).toArray()) {
      const evidence = observed.get(String(item));
      const gone = evidence ? evidence.response === "closed" || (evidence.time && evidence.time.start !== Number(deadline)) : complete;
      if (!gone) continue;
      this.sql.exec("UPDATE suggestions SET state = 'gone' WHERE id = ?", String(id));
      changed = true;
    }
    return changed;
  }

  clearCalendarConnect(): void {
    this.sql.exec("UPDATE suggestions SET state = 'gone' WHERE rule = ? AND state IN ('open', 'snoozed')", CALENDAR_CONNECT_RULE.id);
  }

  /** Forgets what came from one account, or from every account of an app. */
  removeConnection(app: string, hash?: string, key?: string): void {
    const calendar = app === "googlecalendar" && hash ? calendarConnectScope(hash) : app;
    for (const row of this.sql.exec("SELECT id, app, item, rule, value FROM suggestions WHERE app IN (?, ?) OR rule = ?", app, calendar, BRIEF).toArray()) {
      const suggestion = JSON.parse(String(row.value)) as Suggestion;
      if (row.rule === BRIEF) {
        const items = suggestion.items?.filter((item) => key && item.connection_key ? item.connection_key !== key : item.app !== app && item.app !== calendar)
          .map((item) => item.due_at && (app === "googlecalendar" || app === "outlook")
            ? { ...item, why: item.why?.split(", when you also have ")[0] } : item);
        this.sql.exec("UPDATE suggestions SET value = ? WHERE id = ?", JSON.stringify({ ...suggestion, items }), String(row.id));
        continue;
      }
      if (key && suggestion.connection_key) {
        if (suggestion.connection_key !== key) continue;
      } else if (hash) {
        const scoped = /^(gmail|outlook|googlecalendar):([a-f0-9]{64}):/.exec(String(row.item));
        if (scoped && scoped[2] !== hash && (suggestion.source?.length ?? 0) <= 1) continue;
      }
      this.sql.exec("DELETE FROM suggestions WHERE id = ?", String(row.id));
    }
  }

  /** Whether `day`'s brief has been made. */
  briefed(day: string): boolean {
    return this.sql.exec("SELECT 1 FROM suggestions WHERE id = ?", `${BRIEF}:${day}`).toArray().length > 0;
  }

  /** Every live suggestion, the brief first, then closest deadline first, with what he wants less of last; `hidden` drops any whose feed item he has dealt with. */
  open(now: number, hidden: (item: string) => boolean, visible: (suggestion: Suggestion) => boolean = () => true, order: "inbox" | "briefing" = "inbox"): Suggestion[] {
    const settings = this.settings();
    if (!settings.on) return [];
    const less = this.less();
    const items = this.sql.exec(`SELECT item, value, deadline FROM suggestions WHERE expires > ? AND (state = 'open' OR (state = 'snoozed' AND until <= ?))
      ORDER BY rule = ? DESC, deadline IS NULL, deadline, at`, now, now, BRIEF).toArray()
      .filter((row) => !(row.item && hidden(String(row.item))))
      .map((row) => ({ suggestion: JSON.parse(String(row.value)) as Suggestion, deadline: row.deadline == null ? undefined : Number(row.deadline) }))
      .filter(({ suggestion }) => allowed(settings, suggestion) && visible(suggestion))
      .sort((a, b) => Number(this.demoted(a.suggestion, less)) - Number(this.demoted(b.suggestion, less)));
    return rankMail(items, order === "briefing" ? undefined : now, (suggestion) => this.demoted(suggestion, less)).map(({ suggestion }) => suggestion);
  }

  get(id: string): Suggestion | undefined {
    const row = this.sql.exec("SELECT value FROM suggestions WHERE id = ?", id).toArray()[0];
    return row ? JSON.parse(String(row.value)) : undefined;
  }

  /** Whether he accepted or dismissed `id`, or snoozed it past `now`. */
  dealt(id: string, now: number): boolean {
    return this.sql.exec("SELECT 1 FROM suggestions WHERE id = ? AND (state IN ('accepted', 'dismissed') OR (state = 'snoozed' AND until > ?))", id, now).toArray().length > 0;
  }

  /** Accepted and dismissed suggestions never come back; a snoozed one returns at `until`. */
  act(id: string, action: "accept" | "dismiss" | "snooze", until?: number): void {
    if (action === "snooze") this.sql.exec("UPDATE suggestions SET state = 'snoozed', until = ? WHERE id = ?", until ?? null, id);
    else this.sql.exec("UPDATE suggestions SET state = ? WHERE id = ?", action === "accept" ? "accepted" : "dismissed", id);
  }
}

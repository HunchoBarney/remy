import type { ActivityItem, App, AppAction } from "./apps.ts";
import type { Bot, BotRun } from "./bot-contract.ts";
import { fmt } from "./bulk.ts";
import type { Changed, CoreStore } from "./core/store.ts";
import { CALENDAR_APPS } from "./calendar.ts";
import type { MailScanFrame } from "./mail-connect-scan.ts";
import { SECRETS, type Sql } from "./memory.ts";
import { TASK_APPS } from "./tasks.ts";

/**
 * The lasting record of what Remy and its bots did, one row per thing done, written where the home learns how it ended
 * and never where it was only asked for. Code writes every line from what it knows: a person's name, a subject or a title
 * may be in it, never a body, a code, an amount or a credential.
 */
export type DidState = "done" | "failed" | "unconfirmed";

/** What a row is about, so a client can open exactly that. `id` is the item's own, as its view knows it. */
export interface DidItem { kind: "mail" | "message" | "event" | "task" | "issue" | "pull_request" | "page" | "agent"; id?: string; title?: string; url?: string }

export interface Did {
  /** The same id as its `activity` receipt, when it has one. */
  id: string;
  at: number;
  /** "remy" or a bot's id, and `name` is the bot's name when it did this. */
  agent: string;
  name?: string;
  /** One plain line in the past tense. */
  text: string;
  app?: string;
  /** What it is about, in words, when the line doesn't already say it. */
  about?: string;
  item?: DidItem;
  /** The reason or the request that led to it. */
  why?: string;
  state: DidState;
  /** Only while it can be taken back: with `run` through `run.review`, otherwise through `activity.undo`. */
  undo?: true;
  run?: string;
  undone?: true;
  /** The conversation it happened in. */
  thread?: string;
}

/** A row as it is written. */
export interface Entry extends Omit<Did, "at" | "agent" | "state" | "undo" | "run" | "undone"> {
  at?: number;
  agent?: string;
  state?: DidState;
  /** What stays of the line once its account is removed: no name and no title. */
  bare?: string;
  /** Names one thing to do: a later try replaces an earlier one that didn't work. */
  key?: string;
  /** The account's hash, as in feed ids. */
  account?: string;
  /** The chat turn `why` quotes. */
  turn?: string;
}

type Kept = Pick<Did, "name" | "text" | "app" | "about" | "item" | "why" | "state" | "thread" | "undone"> & { bare?: string };

const DAY = 24 * 60 * 60 * 1000;
export const DID_DAYS = 90;
export const DID_ROWS = 2000;
export const DID_PAGE = 50;

const MONEY = /(?:[$€£¥]\s?\d[\d,.]*\d|[$€£¥]\s?\d|\b\d[\d,]*(?:\.\d+)?\s?(?:USD|EUR|GBP|CAD|dollars|euros|pounds)\b)(?:\s?[kKmM]\b)?/gi;
const CODED = /\b(?:codes?|passcodes?|passwords?|pins?|otp|2fa|verif\w+|log[- ]?in|sign[- ]?in|security)\b/i;
const CODE = /\b(?=[\w-]*\d)[A-Za-z0-9][\w-]{2,}[A-Za-z0-9]\b/g;

/** Someone else's words on one short line, without any amount or code in them. */
export function plain(value: unknown, max = 120): string | undefined {
  if (typeof value !== "string") return undefined;
  let text = value.replace(/[\s\p{Cc}\p{Cf}]+/gu, " ").trim().replace(MONEY, "…");
  if (CODED.test(text)) text = text.replace(CODE, "…");
  return (text.length > max ? text.slice(0, max - 1).trimEnd() + "…" : text) || undefined;
}

/** Requests that may carry the words of a message, which never go in the record. */
const MESSAGE = /\b(?:text|message|e-?mail|mail|tell|repl(?:y|ies)|respond|send|write|say|saying|dm|slack|post|comment|note)\b/i;

/** His request in his own words, when they hold nothing private. */
export const asked = (request: string): string | undefined => SECRETS.test(request) || MESSAGE.test(request) ? undefined : plain(request, 100);
export const YES = "You said yes.";
const ASKED = "You asked Remy to.";
export const because = (request: string, quiet = false): string => {
  const words = quiet ? undefined : asked(request);
  return words ? `You asked: “${words}”` : ASKED;
};

/** Each past-tense verb a line starts with, and how it reads after "Couldn't". */
const VERBS: Record<string, string> = {
  "Checked off": "check off", "Said maybe to": "say maybe to", "Set up": "set up", Sent: "send", Drafted: "draft", Added: "add", Created: "create", Updated: "update", Moved: "move", Deleted: "delete", Removed: "remove",
  Accepted: "accept", Declined: "decline", Reopened: "reopen", Closed: "close", Merged: "merge", Archived: "archive", Shared: "share", Invited: "invite",
  Posted: "post", Forwarded: "forward", Cancelled: "cancel", Uploaded: "upload", Renamed: "rename", Marked: "mark", Approved: "approve", Resolved: "resolve",
  Completed: "complete", Assigned: "assign", Saved: "save", Set: "set", Ran: "run", Connected: "connect", Changed: "change", Finished: "finish", Put: "put", Unsubscribed: "unsubscribe",
};
const HEAD = new RegExp(`^(${Object.keys(VERBS).join("|")})\\b`);

/** A line that says it was done, as it reads when it wasn't or when nobody could tell. */
export function told(line: string, state: DidState): string {
  if (state === "done") return line;
  const head = HEAD.exec(line)?.[1];
  const did = head ? VERBS[head] + line.slice(head.length) : `finish “${line}”`;
  return state === "failed" ? `Couldn't ${did}` : `Tried to ${did}, but couldn't confirm it`;
}

const TITLE = /“([^”]+)”/;
const NAMES: Record<string, string> = { gmail: "Gmail", outlook: "Outlook", slack: "Slack", github: "GitHub", linear: "Linear", notion: "Notion", remy: "Remy" };
const appName = (slug: string, app?: Pick<App, "name">) => app?.name ?? NAMES[slug] ?? CALENDAR_APPS[slug]?.name ?? TASK_APPS[slug]?.name ?? slug.replace(/^./, (letter) => letter.toUpperCase());
/** The account a feed or calendar id belongs to, as a hash. */
const accountIn = (id?: unknown) => /^[a-z_-]+:([0-9a-f]{64}):/.exec(String(id ?? ""))?.[1];

/** A calendar or to-do receipt as a row. `about` is the event or to-do he changed, when its id is known. */
export function fromReceipt(item: Omit<ActivityItem, "at">, kind: "event" | "task", { state = "done", about, ...extra }: { state?: DidState; about?: unknown } & Partial<Pick<Entry, "why" | "turn" | "key">> = {}): Entry {
  const line = plain(item.text.replace(/"([^"]*)"/g, "“$1”"), 200)!;
  const id = typeof about === "string" && about ? about : undefined;
  return {
    id: item.id, app: item.app, account: accountIn(id), text: told(line, state), state,
    item: { kind, id, title: TITLE.exec(line)?.[1], url: item.proof?.url },
    bare: told(`${HEAD.exec(line)?.[1] ?? "Changed"} ${kind === "event" ? "an event" : "a to-do"}`, state), ...extra,
  };
}

interface Write { type: string; id: string; event?: unknown; task?: unknown; done?: boolean }
const given = ({ type, event, task }: Write) => type.startsWith("tasks.") ? task : event;
const field = (value: unknown, key: string) => value && typeof value === "object" ? (value as Record<string, unknown>)[key] : undefined;
const writeKey = (message: Write) => `${message.type}:${plain(field(given(message), "title"), 100) ?? (typeof given(message) === "string" ? given(message) : "")}`;

/** What a change to his calendar or to-dos did, by the request that made it. `own` is the undo kept for it, which names the new item. */
export function written(message: Write, item: ActivityItem, own?: AppAction): Entry {
  const what = given(message);
  const id = typeof what === "string" ? what : field(what, "id") ?? (/^REMY_DELETE_(?:EVENT|TASK)$/.test(own?.tool ?? "") ? own!.arguments.id : undefined);
  return { ...fromReceipt(item, message.type.startsWith("tasks.") ? "task" : "event", { about: id, key: writeKey(message), why: "You did this in Remy." }),
    account: accountIn(id) ?? accountIn(field(what, "calendar")) };
}

/** One yes to a change of many items, by how many of them went through. */
export function bulked(id: string, bulk: { app: string; noun: string; ids: unknown[] }, done: { done: number; unsure?: boolean; receipt: string }): Entry {
  const state: DidState = done.unsure ? "unconfirmed" : done.done ? "done" : "failed";
  const many = `Changed ${fmt(done.done || bulk.ids.length)} items in ${appName(bulk.app)}`;
  return { id, app: bulk.app, state, bare: told(many, state), text: done.done ? plain(done.receipt, 200)! : told(`Changed ${fmt(bulk.ids.length)} ${plain(bulk.noun, 60)}`, state) };
}

interface Source { id: string; app: string; kind: string; from?: { name: string }; title: string; url?: string; gmailAccount?: string }

export const unsubscribed = (id: string, of: number, { done, unsure }: { done: number; unsure?: boolean }): Entry => {
  const state: DidState = unsure ? "unconfirmed" : done ? "done" : "failed";
  return { id, app: "gmail", state, text: told(`Unsubscribed from ${done && done < of ? `${fmt(done)} of ` : ""}${count(of, "sender")}`, state) };
};

/** A reply he sent from Home: sent, not sent, or sent without the app ever saying so. */
export const replied = (id: string, item: Source, state: DidState, url?: string): Entry => ({
  id, app: item.app, state, key: `reply:${item.id}`, account: accountIn(item.id),
  text: told(`Sent your reply to ${plain(item.from?.name, 60) ?? "them"}`, state), bare: told("Sent a reply", state),
  about: plain(item.title), item: { kind: item.app === "slack" ? "message" : "mail", id: item.id, title: plain(item.title), url: url ?? item.url },
  why: state === "done" ? "You pressed Send." : state === "failed" ? `You pressed Send, but ${appName(item.app)} didn't take it.` : `You pressed Send, but ${appName(item.app)} didn't say whether it went out.`,
});

/** A reply, nudge or promised message Remy wrote and left for him to send. */
export function drafted(item: Source & { at: number; why?: string }, wasAsked: boolean): Entry {
  const who = plain(item.from?.name, 60) ?? "them";
  return {
    id: `draft:${item.id}:${item.at}`, app: item.app, account: accountIn(item.id),
    text: item.kind === "waiting" ? `Drafted a nudge to ${who}` : item.kind === "promised" ? `Drafted what you promised ${who}` : `Drafted a reply to ${who}`, bare: "Drafted a reply",
    about: plain(item.title), item: { kind: item.app === "slack" ? "message" : "mail", id: item.id, title: plain(item.title), url: item.url },
    why: wasAsked ? "You asked for a draft. Nothing was sent." : `${item.kind === "waiting" ? `${who} hasn't answered you.` : item.kind === "promised" ? "You said you would send it." : `${who} is waiting for an answer.`} Nothing was sent.`,
  };
}

const ACTIONS: Record<string, string> = {
  CREATE: "Created", INSERT: "Added", ADD: "Added", APPEND: "Added", UPDATE: "Updated", PATCH: "Updated", MODIFY: "Updated", EDIT: "Updated", REPLACE: "Updated", DELETE: "Deleted", TRASH: "Deleted", REMOVE: "Removed",
  SEND: "Sent", POST: "Posted", REPLY: "Sent", FORWARD: "Forwarded", MOVE: "Moved", ARCHIVE: "Archived", SHARE: "Shared", INVITE: "Invited", ACCEPT: "Accepted", DECLINE: "Declined", CANCEL: "Cancelled", UPLOAD: "Uploaded",
  RENAME: "Renamed", MARK: "Marked", MERGE: "Merged", APPROVE: "Approved", CLOSE: "Closed", REOPEN: "Reopened", RESOLVE: "Resolved", COMPLETE: "Completed", ASSIGN: "Assigned", SAVE: "Saved", SET: "Set",
};
/** Words in a tool's name that say nothing to a person. */
const FILLER = new Set(["A", "AN", "THE", "NEW", "API", "V1", "V2", "V3", "BY", "ID", "LINEAR", "GITHUB", "NOTION", "TODOIST", "FOR", "AUTHENTICATED", "USER"]);
const TITLES = ["title", "summary", "name", "subject", "task_name"];
/** Tools whose words are a message to someone, which never go in the record. */
const WORDS = /MESSAGE|COMMENT|REPLY|CHAT|_DM(?:_|$)|_SMS(?:_|$)/;
const LINKS = ["htmlLink", "permalink", "webViewLink", "web_url", "html_url", "url"];
const PLAYBACK = /^SPOTIFY_(START|PAUSE|SKIP|SEEK|SET_PLAYBACK|TOGGLE|SET_REPEAT)/;
const article = (noun: string) => `${/^[aeiou]/i.test(noun) ? "an" : "a"} ${noun}`;
const first = (value: unknown): unknown => Array.isArray(value) ? value[0] : value;

/** A connected app's action, built from its tool and arguments alone; nothing for one that only plays music. */
export function acted(id: string, action: AppAction, app: App | undefined, result: { ok: boolean; unsure?: boolean; data?: unknown }): Entry | undefined {
  const { tool, arguments: args } = action;
  if (PLAYBACK.test(tool)) return undefined;
  const state: DidState = result.unsure ? "unconfirmed" : result.ok ? "done" : "failed";
  const slug = app?.slug ?? tool.split("_")[0].toLowerCase();
  const name = appName(slug, app);
  const words = tool.split("_").slice(app && tool.startsWith(app.slug.toUpperCase() + "_") ? app.slug.split("_").length : 1);
  const at = words.findIndex((word) => ACTIONS[word]);
  const verb = ACTIONS[words[at]] ?? "Changed";
  const data = (result.data ?? {}) as Record<string, any>;
  const found = [data, data.data, data.event, data.issue, data.message, data.response_data].filter((value) => value && typeof value === "object");
  const url = found.flatMap((value) => LINKS.map((key) => value[key])).find((value) => typeof value === "string" && /^https:\/\//.test(value)) as string | undefined;
  const nativeId = found.map((value) => value.identifier ?? value.id).find((value) => typeof value === "string" || typeof value === "number");
  const mail = /^(?:GMAIL|OUTLOOK)_/.test(tool) && /EMAIL|MESSAGE|MAIL|DRAFT|THREAD|REPLY/.test(tool);
  const title = mail || WORDS.test(tool) ? undefined : [...TITLES, ...(/^TODOIST_.*TASK/.test(tool) ? ["content"] : [])].map((key) => plain(args[key], 100)).find(Boolean);
  const common = { id, app: slug, state };
  if (mail && /SEND|REPLY|FORWARD|DRAFT/.test(tool)) {
    const to = plain(first(args.recipient_email ?? args.to ?? args.to_email ?? args.to_recipients ?? args.recipients), 60);
    const subject = plain(args.subject);
    const thread = found.map((value) => value.threadId).find((value) => typeof value === "string");
    const line = /CREATE.*DRAFT/.test(tool) ? "Drafted an email" : /SEND_DRAFT/.test(tool) ? "Sent your draft" : /REPLY/.test(tool) ? "Sent a reply" : /FORWARD/.test(tool) ? "Forwarded an email" : "Sent an email";
    return { ...common, text: told(line + (to ? ` to ${to}` : ""), state), bare: told(line, state), about: subject,
      item: { kind: "mail", title: subject, url: thread && slug === "gmail" ? `https://mail.google.com/mail/u/0/#all/${thread}` : url } };
  }
  const noun = words.filter((word, i) => i !== at && !FILLER.has(word) && !/^\d+$/.test(word)).join(" ").toLowerCase();
  const kind = /CALENDAR|EVENT/.test(tool) ? "event" as const : /ISSUE/.test(tool) ? "issue" as const : /PULL_REQUEST/.test(tool) ? "pull_request" as const : /TASK/.test(tool) ? "task" as const
    : slug === "slack" ? "message" as const : undefined;
  const thing = kind === "event" && /EVENT/.test(tool) ? "event" : kind === "pull_request" ? "pull request" : kind === "task" ? "to-do" : kind === "issue" && !/COMMENT/.test(tool) ? "issue" : noun || "change";
  const number = kind === "pull_request" || kind === "issue" ? first(args.pull_number ?? args.issue_number) : undefined;
  const repo = typeof args.owner === "string" && typeof args.repo === "string" ? plain(`${args.owner}/${args.repo}`, 80) : undefined;
  const which = number !== undefined && repo ? `${thing} ${repo}#${number}` : title ? `the ${thing} “${title}”` : article(thing);
  const where = number !== undefined && repo ? "" : ` in ${name}`;
  return { ...common, text: told(`${verb} ${which}${where}`, state), bare: told(`${verb} ${article(thing)} in ${name}`, state),
    ...(kind ? { item: { kind, ...(nativeId !== undefined ? { id: `${slug}:${nativeId}` } : {}), title, url } } : url ? { item: { kind: "page", title, url } } : {}) };
}

/** The Mac's and iPhone's own tools that make or send something. Any other change on a device is one step of a run. */
const DEVICE: Record<string, (args: Record<string, unknown>) => { line: string; app?: string; kind?: DidItem["kind"]; title?: string }> = {
  messages_send: (args) => ({ line: `Sent a text${args.group === true ? " to a group" : plain(args.chat, 60) ? ` to ${plain(args.chat, 60)}` : ""}`, app: "Messages", kind: "message" }),
  mail_send: () => ({ line: "Sent an email", app: "Mail", kind: "mail" }),
  mail_draft: (args) => ({ line: `Drafted an email${plain(args.to, 60) ? ` to ${plain(args.to, 60)}` : ""}`, app: "Mail", kind: "mail", title: plain(args.subject) }),
  mail_reply: () => ({ line: "Drafted a reply", app: "Mail", kind: "mail" }),
  add_reminder: (args) => named("Added", "reminder", args.title, "Reminders", "task"),
  reminder_add: (args) => named("Added", "reminder", args.title, "Reminders", "task"),
  complete_reminder: () => ({ line: "Checked off a reminder", app: "Reminders", kind: "task" }),
  new_event: (args) => named("Added", "event", args.title, "Calendar", "event"),
  event_add: (args) => named("Added", "event", args.title, "Calendar", "event"),
  move_event: () => ({ line: "Moved an event", app: "Calendar", kind: "event" }),
  delete_event: () => ({ line: "Deleted an event", app: "Calendar", kind: "event" }),
  new_note: (args) => named("Created", "note", args.title, "Notes"),
  run_shortcut: (args) => named("Ran", "shortcut", args.name, "Shortcuts"),
  set_timer: () => ({ line: "Set a timer", app: "Clock" }),
  timer_set: () => ({ line: "Set a timer", app: "Clock" }),
  alarm_set: () => ({ line: "Set an alarm", app: "Clock" }),
};
const named = (verb: string, noun: string, value: unknown, app: string, kind?: DidItem["kind"]) => {
  const title = plain(value, 100);
  return { line: title ? `${verb} the ${noun} “${title}”` : `${verb} ${article(noun)}`, app, kind, title };
};

/** Whether a device's step has a row of its own rather than counting toward its run's. */
export const ownRow = (tool: string): boolean => Object.hasOwn(DEVICE, tool);

/** One of a device's own tools, by how it ended; nothing when it stopped to ask or never started. */
export function onDevice(run: string, tool: string, args: Record<string, unknown>, result: { ok: boolean; unsure?: boolean; busy?: unknown; error?: string }): Entry | undefined {
  if (!ownRow(tool) || (!result.ok && !result.unsure && (result.busy || /\?\s*$|^stopped$|not approved|Nobody answered/i.test(result.error ?? "")))) return undefined;
  const { line, app, kind, title } = DEVICE[tool](args);
  const state: DidState = result.unsure ? "unconfirmed" : result.ok ? "done" : "failed";
  return { id: crypto.randomUUID(), app, state, key: `${run}:${line}`, text: told(line, state), about: kind === "mail" ? title : undefined, ...(kind ? { item: { kind, title } } : {}) };
}

/** A request that worked through several steps on a device, which no other row shows. */
export function ranFor(run: string, request: string, quiet: boolean, end: "done" | "failed" | "stopped" | "unconfirmed"): Entry {
  const words = quiet ? undefined : asked(request);
  const what = words ? `“${words}”` : "what you asked";
  return { id: `run:${run}`, state: end === "stopped" ? "failed" : end,
    text: end === "done" ? `Finished ${what}` : end === "stopped" ? `Stopped partway through ${what}` : end === "failed" ? `Didn't finish ${what}` : `Couldn't confirm ${what}`,
    why: end === "stopped" ? "You stopped it." : ASKED };
}

const oclock = (minutes: number) => `${(Math.floor(minutes / 60) + 11) % 12 + 1}:${String(minutes % 60).padStart(2, "0")} ${minutes < 720 ? "AM" : "PM"}`;

/** A bot's run, once it finished or failed. `cut` says what ended it early. */
export const botRan = (bot: Bot | undefined, run: BotRun, cut?: string): Entry => {
  const name = bot?.name ?? "A bot";
  const own = run.request === bot?.instructions;
  return {
    id: `bot:${run.id}`, agent: run.bot, name, item: { kind: "agent", id: run.bot, title: name }, state: run.state === "done" ? "done" : "failed",
    text: run.state === "done" ? `${name} finished its run` : `${name} didn't finish its run`,
    why: cut ?? (own && bot?.trigger === "daily" ? `It runs every day${bot.time === undefined ? "" : ` at ${oclock(bot.time)}`}.` : own ? "You started it." : because(run.request)),
  };
};

/** What a change to the shared record says ended: a run of a bot, or of Remy on a project or an issue. Remy answering in Chat isn't one. */
export function coreEnded({ changes }: Changed, store: Pick<CoreStore, "get" | "all">): Entry[] {
  return changes.flatMap((change) => {
    if (change.kind !== "run" || "gone" in change || (change.object.state !== "done" && change.object.state !== "failed")) return [];
    const { object: run } = change;
    const thread = store.get("thread", run.thread);
    const remy = run.agent === "remy";
    if (remy && !run.parent && !run.issue && !thread?.project) return [];
    const name = remy ? undefined : store.get("agent", run.agent)?.name ?? "A bot";
    const words = asked(run.title);
    const what = words ? `“${words}”` : remy ? "what you asked" : "its run";
    const pull = store.all("result", { thread: run.thread }).find((result) => result.run === run.id && result.kind === "pull_request");
    const parent = run.parent && store.get("run", run.parent);
    const from = parent && store.get("agent", parent.agent)?.name;
    return [{
      id: `core:${run.id}`, agent: run.agent, name, state: run.state, thread: run.thread, about: plain(pull?.title) ?? run.issue,
      item: pull ? { kind: "pull_request", title: plain(pull.title), url: pull.url } : run.issue ? { kind: "issue", id: run.issue } : name ? { kind: "agent", id: run.agent, title: name } : undefined,
      text: run.state === "done" ? `${name ? `${name} finished` : "Finished"} ${what}` : `${name ? `${name} didn't` : "Didn't"} finish ${what}`,
      why: (run.state === "failed" ? plain(run.reason) : undefined) ?? (from ? `${from} asked for it.` : ASKED),
    } as Entry];
  });
}

const count = (n: number, one: string) => `${fmt(n)} ${n === 1 ? one : one + "s"}`;

/** What the first read of a newly connected account came to. Trying the same connection again updates its row. */
export const scanned = (frame: MailScanFrame): Entry => {
  const calendar = frame.source === "googlecalendar";
  const name = appName(frame.source);
  const read = count(frame.read, calendar ? "event" : "email");
  return {
    id: `scan:${frame.source}:${frame.connected_at}`, app: frame.source, state: frame.state === "failed" ? "failed" : "done",
    text: frame.state === "failed" ? `Couldn't read your ${name}` : `Read ${read} in ${name} and found ${frame.found ? count(frame.found, "thing") + " for you" : "nothing that needs you"}`,
    why: frame.state === "partial" ? `You connected ${name}. Remy ran out of time, so some of it isn't read yet.` : `You connected ${name}, so Remy read ${calendar ? "the days ahead" : `its last ${frame.window_days} days`}.`,
  };
};

export const connected = (app: string, key: string, account?: string, label?: string): Entry =>
  ({ id: `connected:${key}`, key: `account:${key}`, app, account, text: `Connected ${appName(app)}`, bare: `Connected ${appName(app)}`, about: plain(label, 64), why: "You signed in." });
/** Without `key`, all of the app's accounts. */
export const removed = (app: string, key = app): Entry =>
  ({ id: `removed:${key}`, key: `account:${key}`, app, text: `Removed ${appName(app)}`, why: "You removed the account, so Remy forgot what was in it." });

/** A change to his calendar or to-dos that an app refused or never answered. */
export function notWritten(message: Write, unsure: boolean): Entry | undefined {
  const [area, op] = message.type.split(".");
  const verb = ({ create: "Added", update: "Updated", complete: message.done === false ? "Reopened" : "Checked off", rsvp: "Set" } as Record<string, string>)[op];
  if (!verb || !["calendar", "tasks", "event"].includes(area)) return undefined;
  const what = given(message);
  const title = plain(field(what, "title"), 100);
  const scope = String((typeof what === "string" ? what : field(what, "calendar") ?? field(what, "list") ?? field(what, "id")) ?? "");
  const noun = op === "rsvp" ? "your answer to an invite" : area === "tasks" ? "a to-do" : "an event";
  const state = unsure ? "unconfirmed" : "failed";
  return { id: `write:${message.id}`, app: scope.split(":")[0] || undefined, account: accountIn(scope), state, key: writeKey(message),
    text: told(`${verb} ${title ? `“${title}”` : noun}`, state), bare: told(`${verb} ${noun}`, state), item: { kind: area === "tasks" ? "task" : "event", title }, why: "You did this in Remy." };
}

export class DidLog {
  constructor(private readonly sql: Sql, private readonly options: {
    /** How the thing `id` made can be taken back now, if it can. */
    undo?: (id: string) => { run?: string } | undefined;
    changed?: (items: Did[], gone: string[]) => void;
    now?: () => number;
  } = {}) {
    sql.exec("CREATE TABLE IF NOT EXISTS did (id TEXT PRIMARY KEY, at INTEGER NOT NULL, agent TEXT NOT NULL, key TEXT, app TEXT, account TEXT, turn TEXT, data TEXT NOT NULL)");
    sql.exec("CREATE INDEX IF NOT EXISTS did_at ON did (at)");
  }

  private get now() { return this.options.now?.() ?? Date.now(); }

  /** Adds or updates a row; the same thing recorded again changes nothing and tells nobody, and what was done stays done. */
  record(entry: Entry): void {
    const { id, agent = "remy", key, account, turn, at, state = "done", ...rest } = entry;
    const data: Kept = JSON.parse(JSON.stringify({ ...rest, state }));
    const before = this.sql.exec("SELECT at, data FROM did WHERE id = ?", id).toArray()[0];
    const old: Kept | undefined = before && JSON.parse(String(before.data));
    if (old?.undone) data.undone = true;
    if (old && (JSON.stringify(old) === JSON.stringify(data) || (old.state === "done" && state !== "done"))) return;
    const gone = key ? this.sql.exec("SELECT id FROM did WHERE key = ? AND id != ? AND json_extract(data, '$.state') != 'done'", key, id).toArray().map((row) => String(row.id)) : [];
    for (const old of gone) this.sql.exec("DELETE FROM did WHERE id = ?", old);
    this.sql.exec("INSERT OR REPLACE INTO did (id, at, agent, key, app, account, turn, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      id, old?.state === "done" ? Number(before.at) : at ?? this.now, agent, key ?? null, rest.app ?? null, account ?? null, turn ?? null, JSON.stringify(data));
    this.prune();
    this.tell([id], gone);
  }

  /** An account that came or went. Hearing the same again updates its row, and one that changed back gets a new row. */
  account(entry: Entry): void {
    const [last] = this.sql.exec("SELECT id, data FROM did WHERE key = ? OR key = ? ORDER BY at DESC, rowid DESC LIMIT 1", entry.key!, `account:${entry.app}`).toArray();
    const same = last && String(last.id).startsWith(`${entry.id}@`);
    this.record({ ...entry, id: same ? String(last.id) : `${entry.id}@${this.now}`, about: entry.about ?? (same ? (JSON.parse(String(last.data)) as Kept).about : undefined) });
  }

  undone(id: string): void {
    this.change("id = ?", [id], (row) => ({ ...row, undone: true }));
  }

  /** An undo the app never answered: the row says so, since nobody knows which way it went. */
  undoUnconfirmed(id: string): void {
    this.change("id = ?", [id], (row) => ({ ...row, state: "unconfirmed", why: `Remy tried to undo this, but ${appName(row.app ?? "remy")} didn't confirm it. Check there.` }));
  }

  /** Newest first. `before` is the time of the last row shown; rows of one moment are never split between two pages. */
  page({ before, agent, limit = DID_PAGE }: { before?: unknown; agent?: unknown; limit?: number } = {}): { items: Did[]; more: boolean } {
    const from = this.now - DID_DAYS * DAY;
    const until = typeof before === "number" && Number.isFinite(before) ? before : Number.MAX_SAFE_INTEGER;
    const who = typeof agent === "string" && agent ? agent : null;
    const where = "at >= ? AND (? IS NULL OR agent = ?)";
    const rows = this.sql.exec(`SELECT id, at, agent, data FROM did WHERE at < ? AND ${where} ORDER BY at DESC, rowid DESC LIMIT ?`, until, from, who, who, limit).toArray();
    const last = rows.length ? Number(rows[rows.length - 1].at) : 0;
    if (rows.length === limit) {
      const shown = new Set(rows.map((row) => row.id));
      rows.push(...this.sql.exec(`SELECT id, at, agent, data FROM did WHERE at = ? AND ${where} ORDER BY rowid DESC`, last, from, who, who).toArray().filter((row) => !shown.has(row.id)));
    }
    const more = rows.length >= limit && this.sql.exec(`SELECT id FROM did WHERE at < ? AND ${where} LIMIT 1`, last, from, who, who).toArray().length > 0;
    return { items: rows.map((row) => this.shown(row)), more };
  }

  /** A removed account's rows keep what kind of thing was done and when, without a name, a title or a link. A row that never said which account is treated as this one's. */
  forgetAccount(app: string, account?: string): void {
    this.change(account ? "app = ? AND (account IS NULL OR account = ?)" : "app = ?", account ? [app, account] : [app], (row) => ({
      text: row.bare ?? (row.item || row.about ? told(`Changed something in ${appName(app)}`, row.state) : row.text), app: row.app, state: row.state, ...(row.name ? { name: row.name } : {}), ...(row.undone ? { undone: true } : {}),
      ...(row.item || row.about || row.bare ? { why: "You removed this account, so Remy forgot what it was about." } : { why: row.why }),
    }));
  }

  /** Chat turns he deleted: no row quotes them any more. */
  forgetTurns(turns: string[]): void {
    for (const turn of turns) this.change("turn = ?", [turn], (row) => ({ ...row, why: ASKED, ...(/^run:/.test(row.id) ? { text: row.text.replace(/“[^”]*”/, "what you asked") } : {}) }));
  }

  private change(where: string, bindings: string[], next: (row: Kept & { id: string }) => Kept): void {
    const changed: string[] = [];
    for (const { id, data } of this.sql.exec(`SELECT id, data FROM did WHERE ${where}`, ...bindings).toArray()) {
      const { id: _, ...row } = next({ ...JSON.parse(String(data)) as Kept, id: String(id) }) as Kept & { id?: string };
      const text = JSON.stringify(row);
      if (text === data) continue;
      this.sql.exec("UPDATE did SET data = ? WHERE id = ?", text, String(id));
      changed.push(String(id));
    }
    this.tell(changed);
  }

  prune(): void {
    this.sql.exec("DELETE FROM did WHERE at < ?", this.now - DID_DAYS * DAY);
    this.sql.exec("DELETE FROM did WHERE rowid IN (SELECT rowid FROM did ORDER BY at DESC, rowid DESC LIMIT -1 OFFSET ?)", DID_ROWS);
  }

  private tell(ids: string[], gone: string[] = []): void {
    if (!this.options.changed || (!ids.length && !gone.length)) return;
    const items = ids.flatMap((id) => this.sql.exec("SELECT id, at, agent, data FROM did WHERE id = ?", id).toArray()).map((row) => this.shown(row));
    this.options.changed(items, gone);
  }

  private shown({ id, at, agent, data }: Record<string, unknown>): Did {
    const { bare: _, ...row } = JSON.parse(String(data)) as Kept;
    const undo = row.undone ? undefined : this.options.undo?.(String(id));
    return { id: String(id), at: Number(at), agent: String(agent), ...row, ...(undo ? { undo: true as const, ...undo } : {}) };
  }
}

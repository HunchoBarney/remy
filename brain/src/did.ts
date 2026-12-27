import { createHash } from "node:crypto";
import type { AccountRoute, ActivityItem, App, AppAction } from "./apps.ts";
import { jcs } from "./approval-keys.ts";
import type { Bot, BotRun } from "./bot-contract.ts";
import { fmt } from "./bulk.ts";
import type { Agent, Run } from "./core-contract.ts";
import type { Changed, CoreStore } from "./core/store.ts";
import { BRAIN_RUNNER, isActive } from "./core/work.ts";
import { CALENDAR_APPS } from "./calendar.ts";
import type { MailScanFrame } from "./mail-connect-scan.ts";
import type { MailOut } from "./mail-contract.ts";
import type { Sql } from "./memory.ts";
import { isCallThread } from "./phone/record.ts";
import type { Call } from "./phone/store.ts";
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
  /** Work he stopped, so nothing was finished. Its `state` stays "done" for the apps that don't know this. */
  stopped?: true;
  /** Only while it can be taken back: with `run` through `run.review`, otherwise through `activity.undo`. */
  undo?: true;
  run?: string;
  undone?: true;
  /** The conversation it happened in. */
  thread?: string;
  /** The chat turn that asked for it, where the reason can be read for as long as he keeps it. */
  turn?: string;
}

/** A row as what was done tells it. */
export interface Row extends Omit<Did, "at" | "agent" | "state" | "undo" | "run" | "undone"> {
  at?: number;
  agent?: string;
  state?: DidState;
  /** What stays of the line once its account is removed: no name and no title. */
  bare?: string;
  /** Written while the work still goes on, so how it ends takes its place, at its own time. */
  open?: true;
  /** Names one thing to do: a later try replaces an earlier one that didn't work. Only its hash is kept, and none when the app isn't known. */
  key?: string;
  /** The connections what it says may have come from, each by its hash as in feed ids or by its key; null when it's in none. Undefined when the change didn't say which, and empty when none of the app's was known yet. */
  from: string[] | null | undefined;
}

/** A row that says where it is from. It has a name, title or link only while every one of those is still connected. */
export interface Entry extends Row { from: string[] | null }
/** What its row is to say over what was done, and the connections already removed when the work began: one that doesn't say where it is from may be from any other of its app. */
export type By = { gone: ReadonlySet<string> } & Partial<Row>;

/** Nothing of a key can be read back from what is kept of it. */
const hashed = (key: string) => createHash("sha256").update(key).digest("hex");
/** One connection as rows name it: its hash as in feed ids, and its key. */
const names = ({ app, id }: AccountRoute) => [hashed(id), hashed(JSON.stringify([app, id]))];

type Kept = Pick<Did, "name" | "text" | "app" | "about" | "item" | "why" | "state" | "thread" | "undone" | "stopped"> & { bare?: string; open?: true };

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

export const YES = "You said yes.";
export const ASKED = "You asked Remy to.";

/** Each past-tense verb a line starts with, and how it reads after "Couldn't". */
const VERBS: Record<string, string> = {
  "Checked off": "check off", "Said maybe to": "say maybe to", "Set up": "set up", Sent: "send", Drafted: "draft", Added: "add", Created: "create", Updated: "update", Moved: "move", Deleted: "delete", Removed: "remove",
  Accepted: "accept", Declined: "decline", Reopened: "reopen", Closed: "close", Merged: "merge", Archived: "archive", Shared: "share", Invited: "invite",
  Posted: "post", Forwarded: "forward", Cancelled: "cancel", Uploaded: "upload", Renamed: "rename", Marked: "mark", Approved: "approve", Resolved: "resolve",
  Completed: "complete", Assigned: "assign", Saved: "save", Set: "set", Ran: "run", Connected: "connect", Changed: "change", Finished: "finish", Put: "put", Called: "call", Unsubscribed: "unsubscribe",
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
/** The connection the first of these feed, calendar or list ids to name one belongs to. */
const fromIn = (...ids: unknown[]): string[] | undefined => {
  const found = ids.map((id) => /^[a-z_-]+:([0-9a-f]{64}):/.exec(String(id ?? ""))?.[1]).find(Boolean);
  return found ? [found] : undefined;
};
/** An action and everything it was given, however its fields are ordered: only the very same again is another try at it. */
export const keyOf = (action: object) => hashed(jcs(JSON.parse(JSON.stringify(action))));

/** A calendar or to-do receipt as a row. `about` is the event or to-do he changed, when its id is known. */
export function fromReceipt(item: Omit<ActivityItem, "at">, kind: "event" | "task", { state = "done", about, ...extra }: { state?: DidState; about?: unknown } & Pick<Row, "from" | "why" | "key">): Row {
  const line = plain(item.text.replace(/"([^"]*)"/g, "“$1”"), 200)!;
  const id = typeof about === "string" && about ? about : undefined;
  return {
    id: item.id, app: item.app, text: told(line, state), state,
    item: { kind, id, title: TITLE.exec(line)?.[1], url: linkIn(item.app, item.proof?.url) },
    bare: told(`${HEAD.exec(line)?.[1] ?? "Changed"} ${kind === "event" ? "an event" : "a to-do"}`, state), ...extra,
  };
}

export interface Write { type: string; id: string; event?: unknown; task?: unknown; done?: boolean; answer?: string; /** An answer to every event of a series. */ scope?: "all" }
const given = ({ type, event, task }: Write) => type.startsWith("tasks.") ? task : event;
const field = (value: unknown, key: string) => value && typeof value === "object" ? (value as Record<string, unknown>)[key] : undefined;
/** Where a change goes: its calendar or list, or else the item itself, whose id starts with the app and may name the account. */
const scopeOf = (what: unknown) => String((typeof what === "string" ? what : field(what, "calendar") ?? field(what, "list") ?? field(what, "id")) ?? "");
const writeKey = ({ id: _, ...asked }: Write) => keyOf(asked);

/** What a change to his calendar or to-dos did, by the request that made it. `own` is the undo kept for it, which names the new item. */
export function written(message: Write, item: ActivityItem, own?: AppAction, state?: DidState): Row {
  const what = given(message);
  const id = typeof what === "string" ? what : field(what, "id") ?? (/^REMY_DELETE_(?:EVENT|TASK)$/.test(own?.tool ?? "") ? own!.arguments.id : undefined);
  return fromReceipt(item, message.type.startsWith("tasks.") ? "task" : "event", { state, about: id, from: item.app === "remy" ? null : fromIn(id, scopeOf(what)), key: writeKey(message), why: "You did this in Remy." });
}

const NOUNS = /^(?:emails?|events?|issues?|messages?|notifications?|pages?|pull requests?|tasks?|to-dos?)$/;
/** One yes to a change of many items, by how many of them went through. The model names the change and the items, so only plain words for them are kept. */
export function bulked(id: string, bulk: { app: string; noun: string; verb: string; ids: unknown[] }, done: { done: number; unsure?: boolean }): Row {
  const state: DidState = done.unsure ? "unconfirmed" : done.done ? "done" : "failed";
  const said = bulk.verb.replace(/^./, (letter) => letter.toUpperCase());
  const verb = said === "Archived and marked read" || Object.hasOwn(VERBS, said) ? said : "Changed";
  return { id, app: bulk.app, from: null, state, text: told(`${verb} ${fmt(done.done || bulk.ids.length)} ${NOUNS.test(bulk.noun) ? bulk.noun : "items"} in ${appName(bulk.app)}`, state) };
}

interface Source { id: string; app: string; kind: string; from?: { name: string }; title: string; url?: string; gmailAccount?: string }

export const unsubscribed = (id: string, of: number, { done, unsure }: { done: number; unsure?: boolean }): Row => {
  const state: DidState = unsure ? "unconfirmed" : done ? "done" : "failed";
  return { id, app: "gmail", from: null, state, text: told(`Unsubscribed from ${done && done < of ? `${fmt(done)} of ` : ""}${count(of, "sender")}`, state) };
};

/** An email's subject or a Slack channel's name. A promise's title is made of the message's own words, so it stays out. */
const subjectOf = (item: Source) => item.kind !== "promised" && ["gmail", "outlook", "slack"].includes(item.app) ? plain(item.title) : undefined;

const replyKey = (item: string, words: string) => keyOf({ type: "reply", item, words });

export function homePressAt(id: string): number | undefined {
  const press = /^write-home-[0-9]+-ui-([0-9a-z]+)-[0-9a-z]+$/.exec(id);
  return press ? parseInt(press[1], 36) : undefined;
}

/** A reply he sent from Home: sent, not sent, or sent without the app ever saying so. */
export const replied = (id: string, item: Source, words: string, state: DidState, url?: string): Row => ({
  id, app: item.app, state, key: replyKey(item.id, words), from: fromIn(item.id),
  text: told(`Sent your reply to ${plain(item.from?.name, 60) ?? "them"}`, state), bare: told("Sent a reply", state),
  about: subjectOf(item), item: { kind: item.app === "slack" ? "message" : "mail", id: item.id, title: subjectOf(item), url: url ?? item.url },
  why: state === "done" ? "You pressed Send." : state === "failed" ? `You pressed Send, but ${appName(item.app)} didn't take it.` : `You pressed Send, but ${appName(item.app)} didn't say whether it went out.`,
});

/** A message from the Mail view, once Gmail has it, refused it or never said. */
export function mailed({ key, account, state, to, subject, thread }: MailOut): Entry | undefined {
  const end = ({ sent: "done", failed: "failed", unsure: "unconfirmed" } as Partial<Record<MailOut["state"], DidState>>)[state];
  if (!end) return undefined;
  const who = plain(to[0]?.replace(/^\s*"?([^"<]+?)"?\s*<[^>]*>\s*$/, "$1"), 60);
  const line = `Sent an email${who ? ` to ${who}` : ""}${to.length > 1 ? ` and ${count(to.length - 1, "other")}` : ""}`;
  return { id: `mail:${key}`, app: "gmail", from: account ? [account] : [], state: end, text: told(line, end), bare: told("Sent an email", end), about: plain(subject), why: "You pressed Send.",
    item: { kind: "mail", title: plain(subject), url: thread ? `https://mail.google.com/mail/u/0/#all/${thread}` : undefined } };
}

/** A reply, nudge or promised message Remy wrote and left for him to send. */
export function drafted(item: Source & { at: number; why?: string }, wasAsked: boolean): Row {
  const who = plain(item.from?.name, 60) ?? "them";
  return {
    id: `draft:${item.id}:${item.at}`, app: item.app, from: fromIn(item.id),
    text: item.kind === "waiting" ? `Drafted a nudge to ${who}` : item.kind === "promised" ? `Drafted what you promised ${who}` : `Drafted a reply to ${who}`, bare: "Drafted a reply",
    about: subjectOf(item), item: { kind: item.app === "slack" ? "message" : "mail", id: item.id, title: subjectOf(item), url: item.url },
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
/** The only tools whose arguments hold a title, and where. Any other tool's words may be a message's, so its row has none. */
const TITLES: [RegExp, string][] = [
  [/^LINEAR_(?:CREATE_LINEAR|CREATE|UPDATE)_ISSUE$/, "title"],
  [/^GITHUB_(?:CREATE|UPDATE)_(?:AN_ISSUE|A_PULL_REQUEST)$/, "title"],
  [/^GOOGLECALENDAR_(?:CREATE|UPDATE|PATCH)_EVENT$/, "summary"],
  [/^OUTLOOK_(?:CREATE_EVENT|CALENDAR_CREATE_EVENT|UPDATE_CALENDAR_EVENT)$/, "subject"],
  [/^TODOIST_(?:CREATE|UPDATE)_TASK$/, "content"],
  [/^GOOGLETASKS_(?:INSERT|UPDATE|PATCH)_TASK$/, "title"],
  [/^ASANA_(?:CREATE|UPDATE)_(?:A_)?TASK$/, "name"],
  [/^NOTION_CREATE_NOTION_PAGE$/, "title"],
  [/^GOOGLEDOCS_CREATE_DOCUMENT(?:_MARKDOWN)?$/, "title"],
];
const UUID = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";
const TODOIST_ID = "\\d{8,12}|(?=[A-Za-z]*\\d)[0-9A-Za-z]{16}";
/** The ids and links each app makes, and the link to keep, without the words some put in it. Any other could hold what was written. */
const MADE: Record<string, { id?: RegExp; link?: [RegExp, string] }> = {
  slack: { link: [/^(https:\/\/[a-z0-9-]+\.slack\.com\/archives\/[A-Z0-9]{8,}\/p\d{16})(?:\?.*)?$/, "$1"] },
  github: { id: /^\d+$/, link: [/^(https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/(?:issues|pull)\/\d+(?:#[a-z_-]+\d+)?)$/, "$1"] },
  linear: { id: new RegExp(`^(?:[A-Z][A-Z0-9]{0,9}-\\d+|${UUID})$`), link: [/^(https:\/\/linear\.app\/[\w-]+\/issue\/[A-Z][A-Z0-9]{0,9}-\d+)(?:[/#].*)?$/, "$1"] },
  notion: { link: [/^https:\/\/(?:www\.)?notion\.so\/(?:[^?#]*[-/])?([0-9a-f]{32})(?:[?#].*)?$/, "https://www.notion.so/$1"] },
  googlecalendar: { id: /^(?=[a-v]*\d)[a-v0-9]{20,}(?:_\w+)?$/, link: [/^(https:\/\/(?:www|calendar)\.google\.com\/calendar\/event\?eid=[\w=-]{20,})(?:&.*)?$/, "$1"] },
  googledocs: { link: [/^(https:\/\/docs\.google\.com\/document\/d\/[\w-]{25,})(?:\/.*)?$/, "$1"] },
  googletasks: { id: /^(?=[A-Za-z_-]*\d)[\w-]{20,}$/, link: [/^(https:\/\/tasks\.google\.com\/task\/[\w-]{16,})(?:\?.*)?$/, "$1"] },
  todoist: { id: new RegExp(`^(?:${TODOIST_ID})$`), link: [new RegExp(`^https://(?:app\\.)?todoist\\.com/(?:app/task/(?:[^/?#]*-)?|showTask\\?id=)(${TODOIST_ID})$`), "https://app.todoist.com/app/task/$1"] },
  asana: { link: [/^(https:\/\/app\.asana\.com\/(?:0\/\d+\/\d+|1\/\d+\/(?:project\/\d+\/)?task\/\d+))(?:[/?].*)?$/, "$1"] },
};
/** An app's link as a row keeps it; none when it isn't one that app is known to make. */
const linkIn = (app: string, url: unknown): string | undefined => {
  const link = Object.hasOwn(MADE, app) ? MADE[app].link : undefined;
  return link && link[0].test(String(url ?? "")) ? String(url).replace(...link) : undefined;
};
const LINKS = ["htmlLink", "permalink", "webViewLink", "web_url", "html_url", "url"];
const NAME = /^[\w.-]{1,100}$/;
const PLAYBACK = /^SPOTIFY_(START|PAUSE|SKIP|SEEK|SET_PLAYBACK|TOGGLE|SET_REPEAT)/;
const article = (noun: string) => `${/^[aeiou]/i.test(noun) ? "an" : "a"} ${noun}`;
const first = (value: unknown): unknown => Array.isArray(value) ? value[0] : value;

/** A connected app's action: what kind of thing was done, where, and how it ended. Nothing for one that only plays music, or for one the home runs itself, which has its own row. */
export function acted(id: string, action: AppAction, app: App | undefined, result: { ok: boolean; unsure?: boolean; data?: unknown }): Row | undefined {
  const { tool, arguments: args } = action;
  if (PLAYBACK.test(tool) || tool.startsWith("REMY_")) return undefined;
  const state: DidState = result.unsure ? "unconfirmed" : result.ok ? "done" : "failed";
  const slug = app?.slug ?? tool.split("_")[0].toLowerCase();
  const name = appName(slug, app);
  const words = tool.split("_").slice(app && tool.startsWith(app.slug.toUpperCase() + "_") ? app.slug.split("_").length : 1);
  const at = words.findIndex((word) => ACTIONS[word]);
  const verb = ACTIONS[words[at]] ?? "Changed";
  const data = (result.data ?? {}) as Record<string, any>;
  const found = state !== "done" ? [] : [data, data.data, data.event, data.issue, data.message, data.response_data].filter((value) => value && typeof value === "object");
  const known = Object.hasOwn(MADE, slug) ? MADE[slug].id : undefined;
  const url = found.flatMap((value) => LINKS.map((key) => linkIn(slug, value[key]))).find(Boolean);
  const nativeId = found.map((value) => String(value.identifier ?? value.id ?? "")).find((value) => known?.test(value));
  const mail = /^(?:GMAIL|OUTLOOK)_/.test(tool) && /EMAIL|MESSAGE|MAIL|DRAFT|THREAD|REPLY/.test(tool);
  const from = TITLES.find(([titled]) => titled.test(tool))?.[1];
  const title = from && plain(args[from], 100);
  const common = { id, app: slug, from: action.from, state, key: keyOf({ tool, arguments: args, account: action.account }) };
  if (mail && /SEND|REPLY|FORWARD|DRAFT/.test(tool)) {
    const to = plain(first(args.recipient_email ?? args.to ?? args.to_email ?? args.to_recipients ?? args.recipients), 60);
    const subject = plain(args.subject);
    const thread = found.map((value) => value.threadId).find((value) => /^[0-9a-f]{12,20}$/.test(String(value)));
    const line = /CREATE.*DRAFT/.test(tool) ? "Drafted an email" : /SEND_DRAFT/.test(tool) ? "Sent your draft" : /REPLY/.test(tool) ? "Sent a reply" : /FORWARD/.test(tool) ? "Forwarded an email" : "Sent an email";
    return { ...common, text: told(line + (to ? ` to ${to}` : ""), state), bare: told(line, state), about: subject,
      item: { kind: "mail", title: subject, url: thread && slug === "gmail" ? `https://mail.google.com/mail/u/0/#all/${thread}` : url } };
  }
  const noun = words.filter((word, i) => i !== at && !FILLER.has(word) && !/^\d+$/.test(word)).slice(0, 4).join(" ").toLowerCase();
  const kind = /CALENDAR|EVENT/.test(tool) ? "event" as const : /ISSUE/.test(tool) ? "issue" as const : /PULL_REQUEST/.test(tool) ? "pull_request" as const : /TASK/.test(tool) ? "task" as const
    : slug === "slack" ? "message" as const : undefined;
  const thing = kind === "event" && /EVENT/.test(tool) ? "event" : kind === "pull_request" ? "pull request" : kind === "task" ? "to-do" : kind === "issue" && !/COMMENT/.test(tool) ? "issue" : noun || "change";
  const number = kind === "pull_request" || kind === "issue" ? Number(first(args.pull_number ?? args.issue_number)) || undefined : undefined;
  const repo = NAME.test(String(args.owner ?? "")) && NAME.test(String(args.repo ?? "")) ? `${args.owner}/${args.repo}` : undefined;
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

/** One of a device's own tools, by how it ended; nothing when it stopped to ask or never started. `asked` is everything it was given, when `args` isn't. */
export function onDevice(run: string, tool: string, args: Record<string, unknown>, result: { ok: boolean; unsure?: boolean; busy?: unknown; error?: string }, asked: Record<string, unknown> = args): Row | undefined {
  if (!ownRow(tool) || (!result.ok && !result.unsure && (result.busy || /\?\s*$|^stopped$|not approved|Nobody answered/i.test(result.error ?? "")))) return undefined;
  const { line, app, kind, title } = DEVICE[tool](args);
  const state: DidState = result.unsure ? "unconfirmed" : result.ok ? "done" : "failed";
  return { id: crypto.randomUUID(), app, from: null, state, key: keyOf({ run, tool, asked: { ...asked, final: undefined } }), text: told(line, state), about: kind === "mail" ? title : undefined, ...(kind ? { item: { kind, title } } : {}) };
}

/** A request that worked through several steps on a device, which no other row shows. */
export function ranFor(run: string, end: "done" | "failed" | "stopped" | "unconfirmed"): Row {
  return { id: `run:${run}`, from: null, state: end === "stopped" ? "failed" : end,
    text: `${{ done: "Finished", stopped: "Stopped partway through", failed: "Didn't finish", unconfirmed: "Couldn't confirm" }[end]} what you asked`,
    why: end === "stopped" ? "You stopped it." : ASKED };
}

const oclock = (minutes: number) => `${(Math.floor(minutes / 60) + 11) % 12 + 1}:${String(minutes % 60).padStart(2, "0")} ${minutes < 720 ? "AM" : "PM"}`;

/** A bot's run, once it finished or failed. `cut` says what ended it early. */
export const botRan = (bot: Bot | undefined, run: BotRun, cut?: string): Entry => {
  const name = bot?.name ?? "A bot";
  return {
    id: `bot:${run.id}`, from: null, agent: run.bot, name, item: { kind: "agent", id: run.bot, title: name }, state: run.state === "done" ? "done" : "failed",
    text: run.state === "done" ? `${name} finished its run` : `${name} didn't finish its run`,
    why: cut ?? (run.request === bot?.instructions && bot?.trigger === "daily" ? `It runs every day${bot.time === undefined ? "" : ` at ${oclock(bot.time)}`}.` : "You started it."),
  };
};

const coreWhy = (run: Run, store: Pick<CoreStore, "get">): string => {
  if (!run.parent) return run.title === store.get("agent", run.agent)?.name ? "It ran on its schedule." : run.title === "Run now" ? "You started it." : ASKED;
  const from = store.get("agent", store.get("run", run.parent)?.agent ?? "")?.name;
  return from ? `${from} asked for it.` : ASKED;
};
/** Whose work a change by an agent on the shared core was, and where. */
export const coreBy = (agent: Agent, run: Run, store: Pick<CoreStore, "get">) => ({ agent: agent.id, name: agent.id === "remy" ? undefined : agent.name, thread: run.thread, why: coreWhy(run, store) });

/** A run of a bot, or of Remy on a project or an issue, once it is over. Remy answering in Chat isn't one, and a call has its own row. Stopped counts only for work on a project, an issue or a computer that had begun. */
function ran(run: Run, store: Pick<CoreStore, "get" | "all">): Entry[] {
  if ((run.state !== "done" && run.state !== "failed" && run.state !== "stopped") || isCallThread(run.thread)) return [];
  const { name, words, project } = subject(run, store);
  if (run.merge) {
    // Only what he said yes to was done, or tried.
    if (run.state === "stopped" || !store.all("request", { state: ["approved"], thread: run.thread }).some((request) => request.run === run.id)) return [];
    return [{
      id: `core:${run.id}`, at: run.ended_at, from: null, agent: run.agent, state: run.state, thread: run.thread, item: { kind: "pull_request", url: pullLink(run.merge) },
      text: `${run.state === "done" ? "Merged" : "Tried to merge"} a pull request${project ? ` in ${project}` : ""}`, why: run.state === "done" ? "You said yes to it." : "You said yes to it. The task says what went wrong.",
    }];
  }
  const coding = Boolean(run.issue || store.get("thread", run.thread)?.project || (run.runner && run.runner !== BRAIN_RUNNER));
  const stopped = run.state === "stopped";
  if (stopped ? !coding || !run.started_at : run.agent === "remy" && !run.parent && !coding) return [];
  const what = words ? `“${words}”` : name ? "its run" : "what you asked";
  const ready = run.state === "done" && run.issue && store.get("issue", run.issue)?.state === "in_review";
  const where = words ? ` on “${words}”` : project ? ` in ${project}` : "";
  const line = stopped ? (name ? `${name}'s work${where} was stopped` : `Stopped work${where}`)
    : run.state === "done" ? `${name ? `${name} finished` : "Finished"} ${what}${ready ? ", ready for you" : ""}` : `${name ? `${name} didn't` : "Didn't"} finish ${what}`;
  const pull = store.all("result", { thread: run.thread }).find((result) => result.run === run.id && result.kind === "pull_request");
  return [{
    id: `core:${run.id}`, at: run.ended_at, from: null, agent: run.agent, name, state: run.state === "failed" ? "failed" : "done", stopped: stopped || undefined, thread: run.thread, about: stopped ? undefined : plain(pull?.title) ?? run.issue,
    item: pull ? { kind: "pull_request", title: stopped ? undefined : plain(pull.title), url: pullLink(pull.url) } : run.issue ? { kind: "issue", id: run.issue } : name && !stopped ? { kind: "agent", id: run.agent, title: name } : undefined,
    text: line,
    why: run.state === "failed" ? "Something went wrong while it was working." : coreWhy(run, store),
  }];
}

/** Whose run it is and what it works on, by the names he gave them. Never the thread's title, which is what he asked. */
function subject(run: Run, store: Pick<CoreStore, "get">) {
  const project = store.get("thread", run.thread)?.project;
  return {
    name: run.agent === "remy" ? undefined : store.get("agent", run.agent)?.name ?? "A bot",
    words: run.issue ? plain(store.get("issue", run.issue)?.title, 100) : undefined,
    project: project ? plain(store.get("project", project)?.name, 60) : undefined,
  };
}

/** A pull request's address, built again from its owner, repository and number so that nothing else a runner put in it is kept; none when the link doesn't give exactly those. */
function pullLink(url: string | undefined): string | undefined {
  const [, owner, repo, number] = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/([1-9]\d*)(?:[?#].*)?$/.exec(url ?? "") ?? [];
  return number ? `https://github.com/${owner}/${repo}/pull/${number}` : undefined;
}

/** A pull request a run opened while it goes on. Its title and text are the run's own words, so neither is kept. */
function opened(run: Run, url: string | undefined, store: Pick<CoreStore, "get">): Entry[] {
  if (isCallThread(run.thread)) return [];
  const { name, words, project } = subject(run, store);
  return [{
    id: `core:${run.id}`, from: null, agent: run.agent, name, state: "done", open: true, thread: run.thread, item: { kind: "pull_request", url: pullLink(url) },
    text: `${name ? `${name} opened` : "Opened"} a pull request${words ? ` for “${words}”` : project ? ` in ${project}` : ""}`, why: coreWhy(run, store),
  }];
}

/** A bot that Remy or another bot made. One he made himself is his own doing, not theirs. */
export function botMade(by: Agent, id: string, run: Run | undefined, store: Pick<CoreStore, "get">): Entry {
  const bot = plain(store.get("agent", id)?.name, 60) ?? "A bot";
  const name = by.id === "remy" ? undefined : by.name;
  return {
    id: `agent:${id}`, from: null, agent: by.id, name, state: "done", thread: run?.thread, item: { kind: "agent", id, title: bot },
    text: `${name ? `${name} set` : "Set"} up the bot ${bot}`, why: run ? coreWhy(run, store) : ASKED,
  };
}

/** What a change to the shared record says is worth a row: work that ended, a pull request it opened. */
export function coreChanged({ changes }: Changed, store: Pick<CoreStore, "get" | "all">): Entry[] {
  return changes.flatMap((change): Entry[] => {
    if ("gone" in change) return [];
    if (change.kind === "run") return change.object.updated_at === change.object.ended_at ? ran(change.object, store) : [];
    if (change.kind === "result") {
      const { kind, run: id, url, created_at, updated_at } = change.object;
      const run = id && kind === "pull_request" && created_at === updated_at ? store.get("run", id) : undefined;
      return !run ? [] : isActive(run) ? opened(run, url, store) : ran(run, store);
    }
    return [];
  });
}

const count = (n: number, one: string) => `${fmt(n)} ${n === 1 ? one : one + "s"}`;

/** What the first read of a newly connected account came to. Trying the same connection again updates its row. */
export const scanned = (frame: MailScanFrame): Entry => {
  const calendar = frame.source === "googlecalendar";
  const name = appName(frame.source);
  const read = count(frame.read, calendar ? "event" : "email");
  return {
    id: `scan:${frame.source}:${frame.connected_at}`, from: null, app: frame.source, state: frame.state === "failed" ? "failed" : "done",
    text: frame.state === "failed" ? `Couldn't read your ${name}` : `Read ${read} in ${name} and found ${frame.found ? count(frame.found, "thing") + " for you" : "nothing that needs you"}`,
    why: frame.state === "partial" ? `You connected ${name}. Remy ran out of time, so some of it isn't read yet.` : `You connected ${name}, so Remy read ${calendar ? "the days ahead" : `its last ${frame.window_days} days`}.`,
  };
};

export const connected = (app: string, key: string, account?: string, label?: string): Entry =>
  ({ id: `connected:${key}`, key: `account:${key}`, app, from: account ? [account] : [], text: `Connected ${appName(app)}`, bare: `Connected ${appName(app)}`, about: plain(label, 64), why: "You signed in." });
/** Without `key`, all of the app's accounts. */
export const removed = (app: string, key = app): Entry =>
  ({ id: `removed:${key}`, from: null, key: `account:${key}`, app, text: `Removed ${appName(app)}`, why: "You removed the account, so Remy forgot what was in it." });

/** A change to his calendar or to-dos that an app refused or never answered. */
export function notWritten(message: Write, unsure: boolean): Row | undefined {
  const [area, op] = message.type.split(".");
  const verb = ({ create: "Added", update: "Updated", delete: "Deleted", complete: message.done === false ? "Reopened" : "Checked off", rsvp: "Set" } as Record<string, string>)[op];
  if (!verb || !["calendar", "tasks", "event"].includes(area)) return undefined;
  const what = given(message);
  const scope = scopeOf(what);
  const app = /^(?:remy$|[a-z_-]+:)/.exec(scope)?.[0].replace(":", "");
  /** Without the app it was for, nothing could take the title out when that is removed. */
  const title = app && plain(field(what, "title"), 100);
  const noun = op === "rsvp" ? "your answer to an invite" : area === "tasks" ? "a to-do" : "an event";
  const state = unsure ? "unconfirmed" : "failed";
  return { id: `write:${message.id}`, app, from: app === "remy" ? null : fromIn(scope), state, key: writeKey(message),
    text: told(`${verb} ${title ? `“${title}”` : noun}`, state), bare: told(`${verb} ${noun}`, state), item: { kind: area === "tasks" ? "task" : "event", title }, why: "You did this in Remy." };
}

/** A phone call Remy made for him, once it is over: who it was to and whether they were reached, never what was said. */
export function called({ id, who, outcome, answered_at }: Pick<Call, "id" | "who" | "outcome" | "answered_at">): Entry {
  const to = plain(who, 60) ?? "someone";
  const [text, state = "failed"]: [string, DidState?] = outcome === "voicemail" ? [`Called ${to} and got voicemail`, "done"] : outcome === "declined" ? [`Called ${to}, who didn't want the call`, "done"]
    : outcome === "dropped" ? [`Called ${to}, but the call dropped`] : outcome === "no_answer" ? [`Called ${to}, but nobody answered`] : outcome === "busy" ? [`Called ${to}, but the line was busy`]
    : answered_at ? [`Called ${to}`, "done"] : [`Couldn't call ${to}`];
  return { id: `call:${id}`, app: "Phone", from: null, state, text, why: ASKED };
}

/** A call that wasn't made after all, or that Remy lost track of (`unsure`). It has the call's own row, so one that is heard of again corrects it. */
export function notCalled(id: string, who: string, unsure = false): Entry {
  const state = unsure ? "unconfirmed" : "failed";
  return { id: `call:${id}`, app: "Phone", from: null, state, text: told(`Called ${plain(who, 60) ?? "someone"}`, state), why: ASKED };
}

type Plan = "calendar" | "tasks";
type Change = "create" | "update" | "complete" | "reopen" | "delete";
/** The event or to-do a change was for, as far as it was known: what it is called, where it goes and when it is. */
export interface Planned { title?: unknown; id?: unknown; calendar?: unknown; list?: unknown; start?: unknown; due?: unknown }
const planWrite = (what: Plan, id: string, thing: Planned, change: Change): Write =>
  ({ type: `${what}.${change === "reopen" ? "complete" : change}`, id, [what === "tasks" ? "task" : "event"]: thing, ...(change === "reopen" ? { done: false } : {}) });
const CHANGES: Record<string, Change> = { Added: "create", "Checked off": "complete", Reopened: "reopen", Deleted: "delete" };
/** What Remy or an agent changed in his calendar or to-dos; one that was already there added nothing. */
export const planned = (what: Plan, item: ActivityItem, own?: AppAction, thing: Planned = {}): Row | undefined => item.existing ? undefined
  : written(planWrite(what, item.id, thing, CHANGES[HEAD.exec(item.text)?.[1] ?? ""] ?? "update"), item, own);
export const notPlanned = (what: Plan, thing: Planned, unsure: boolean, change: Change = "create"): Row | undefined =>
  notWritten(planWrite(what, crypto.randomUUID(), thing, change), unsure);

/** A row once its account is removed, or when nobody knows which it was: what kind of thing was done and how it ended, without a name, a title or a link. */
const bared = (row: Kept, unknown = false): Kept => ({
  text: row.bare ?? (row.item || row.about ? told(`Changed something in ${appName(row.app ?? "remy")}`, row.state) : row.text), app: row.app, state: row.state, ...(row.name ? { name: row.name } : {}), ...(row.undone ? { undone: true } : {}),
  why: !unknown && (row.item || row.about || row.bare) ? "You removed this account, so Remy forgot what it was about." : row.why,
});

export class DidLog {
  constructor(private readonly sql: Sql, private readonly options: {
    /** How the thing `id` made can be taken back now, if it can. */
    undo?: (id: string) => { run?: string } | undefined;
    changed?: (items: Did[], gone: string[]) => void;
    /** The connections there are now that the home itself keeps. The others are heard of in `connected`. */
    kept?: () => AccountRoute[];
    now?: () => number;
  } = {}) {
    sql.exec("CREATE TABLE IF NOT EXISTS did (id TEXT PRIMARY KEY, at INTEGER NOT NULL, agent TEXT NOT NULL, key TEXT, app TEXT, account TEXT, turn TEXT, data TEXT NOT NULL)");
    sql.exec("CREATE INDEX IF NOT EXISTS did_at ON did (at)");
    sql.exec("CREATE TABLE IF NOT EXISTS did_by (id TEXT PRIMARY KEY, at INTEGER NOT NULL, by TEXT NOT NULL)");
    sql.exec("CREATE TABLE IF NOT EXISTS did_connections (key TEXT PRIMARY KEY, account TEXT NOT NULL, app TEXT NOT NULL, gone INTEGER NOT NULL DEFAULT 0)");
    sql.exec("UPDATE did SET key = NULL WHERE key GLOB '*[^0-9a-f]*'");
  }

  private get now() { return this.options.now?.() ?? Date.now(); }

  /** Says whose work something is before it is sent, for what may only be known to have ended after a restart. */
  claim(id: string, by: Partial<Row>): void {
    this.sql.exec("INSERT OR REPLACE INTO did_by (id, at, by) VALUES (?, ?, ?)", id, this.now, JSON.stringify(by));
  }

  /** Adds or updates a row; the same thing recorded again changes nothing and tells nobody, and what was done stays done. */
  record(entry: Entry | (Row & By)): void {
    const { id, agent = "remy", key: named, gone: earlier, from: said, turn, at, state = "done", ...rest } = { ...entry as Row & Partial<By>, ...this.claimed(entry.id) };
    const from = said === null || said?.length ? said : this.connections(entry.app, "", true).filter((one) => said || !earlier?.has(one));
    const removed = !this.still(from);
    const key = removed || !named || !rest.app ? undefined : hashed(named);
    const data: Kept = JSON.parse(JSON.stringify(removed ? bared({ ...rest, state }, !from?.length) : { ...rest, state }));
    const before = this.sql.exec("SELECT at, data FROM did WHERE id = ?", id).toArray()[0];
    const old: Kept | undefined = before && JSON.parse(String(before.data));
    if (old?.undone) data.undone = true;
    if (old && (JSON.stringify(old) === JSON.stringify(data) || (!old.open && (data.open || (old.state === "done" && state !== "done"))))) return;
    const gone = key ? this.sql.exec("SELECT id FROM did WHERE key = ? AND id != ? AND json_extract(data, '$.state') != 'done'", key, id).toArray().map((row) => String(row.id)) : [];
    for (const old of gone) this.sql.exec("DELETE FROM did WHERE id = ?", old);
    this.sql.exec("INSERT OR REPLACE INTO did (id, at, agent, key, app, account, turn, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      id, old?.state === "done" && (!old.open || data.open) ? Number(before.at) : at ?? this.now, agent, key ?? null, rest.app ?? null, from?.length === 1 ? from[0] : null, turn ?? null, JSON.stringify(data));
    this.tell([id], [...gone, ...this.expired()]);
  }

  /** Hears which accounts are connected. One that was removed never comes back: signing in again makes a new one. */
  connected(accounts: AccountRoute[]): void {
    for (const account of accounts) this.sql.exec("INSERT OR IGNORE INTO did_connections (account, key, app) VALUES (?, ?, ?)", ...names(account), account.app);
  }

  private get keeps() {
    this.connected(this.options.kept?.() ?? []);
    return this.sql;
  }

  /** The app's connections, or those of the app that `tool` belongs to; the removed ones too with `ever`. */
  connections(app?: string, tool = "", ever = false): string[] {
    const rows = this.keeps.exec("SELECT app, account FROM did_connections WHERE gone <= ?", ever ? 1 : 0).toArray();
    return rows.filter((row) => row.app === app || tool.startsWith(String(row.app).toUpperCase().replace(/[^A-Z0-9]/g, "_") + "_")).map(({ account }) => String(account));
  }

  /** Where an action goes: its account, or any of its app's when it names none. */
  reach({ tool, account }: Pick<AppAction, "tool" | "account">): string[] {
    return account ? [hashed(account.id)] : this.connections(undefined, tool);
  }

  /** The connections removed so far, for work that begins now. */
  gone(): ReadonlySet<string> {
    return new Set(this.sql.exec("SELECT account FROM did_connections WHERE gone = 1").toArray().map(({ account }) => String(account)));
  }

  /** Whether everything a row says may have come from is still connected. */
  private still(from: string[] | null): boolean {
    return from === null || (from.length > 0 && from.every((one) => this.keeps.exec("SELECT 1 FROM did_connections WHERE (account = ? OR key = ?) AND gone = 0", one, one).toArray().length > 0));
  }

  private claimed(id: string): Partial<Entry> | undefined {
    const [row] = this.sql.exec("SELECT by FROM did_by WHERE id = ?", id).toArray();
    return row && JSON.parse(String(row.by));
  }

  priorReply(id: string, item: string, words: string, since?: number): "same" | "other" | undefined {
    const key = hashed(replyKey(item, words));
    const rows = this.sql.exec("SELECT key FROM did WHERE (id = ? OR key = ?) AND json_extract(data, '$.state') = 'done'", `${id}:${item}`, key).toArray();
    if (rows.some((row) => row.key === key)) return "same";
    if (rows.length) return "other";
    if (since === undefined) return;
    const at = homePressAt(id);
    if (at !== undefined && at < this.now - DID_DAYS * DAY) return "other";
    if (this.sql.exec("SELECT 1 FROM did WHERE at >= ? LIMIT 1 OFFSET ?", since, DID_ROWS - 1).toArray().length) return "other";
  }

  confirmReply(id: string, item: Source, words: string, url: string | undefined, gone: ReadonlySet<string>): boolean {
    try {
      this.record({ ...replied(`${id}:${item.id}`, item, words, "done", url), gone });
      return this.priorReply(id, item.id, words) === "same";
    } catch {
      return false;
    }
  }

  /** An account that came or went. Hearing the same again updates its row, and one that changed back gets a new row. */
  account(entry: Entry): void {
    const [last] = this.sql.exec("SELECT id, data FROM did WHERE key = ? OR key = ? ORDER BY at DESC, rowid DESC LIMIT 1", hashed(entry.key!), hashed(`account:${entry.app}`)).toArray();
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
    const rows = this.sql.exec(`SELECT id, at, agent, turn, data FROM did WHERE at < ? AND ${where} ORDER BY at DESC, rowid DESC LIMIT ?`, until, from, who, who, limit).toArray();
    const last = rows.length ? Number(rows[rows.length - 1].at) : 0;
    if (rows.length === limit) {
      const shown = new Set(rows.map((row) => row.id));
      rows.push(...this.sql.exec(`SELECT id, at, agent, turn, data FROM did WHERE at = ? AND ${where} ORDER BY rowid DESC`, last, from, who, who).toArray().filter((row) => !shown.has(row.id)));
    }
    const more = rows.length >= limit && this.sql.exec(`SELECT id FROM did WHERE at < ? AND ${where} LIMIT 1`, last, from, who, who).toArray().length > 0;
    return { items: rows.map((row) => this.shown(row)), more };
  }

  /** A removed account's rows keep what kind of thing was done and when, without a name, a title or a link. A row that may be from more than one is treated as this one's. Without `id`, all of the app's. */
  forgetAccount(app: string, id?: string): void {
    const accounts = id === undefined ? [] : names({ app, id });
    if (id !== undefined) this.connected([{ app, id }]);
    this.sql.exec(`UPDATE did_connections SET gone = 1 WHERE app = ?${accounts.length ? " AND account = ?" : ""}`, app, ...accounts.slice(0, 1));
    const where = accounts.length ? `app = ? AND (account IS NULL OR account IN (${accounts.map(() => "?").join(",")}))` : "app = ?";
    this.sql.exec(`UPDATE did SET key = NULL WHERE ${where} AND id NOT LIKE 'connected:%' AND id NOT LIKE 'removed:%'`, app, ...accounts);
    this.change(where, [app, ...accounts], bared);
  }

  /** Chat turns he deleted: no row leads to them any more. */
  forgetTurns(turns: string[]): void {
    this.tell(turns.flatMap((turn) => this.sql.exec("UPDATE did SET turn = NULL WHERE turn = ? RETURNING id", turn).toArray().map((row) => String(row.id))));
  }

  /** A thread he deleted: its rows keep what was done, and lead nowhere. */
  forgetThread(thread: string): void {
    this.sql.exec("UPDATE did_by SET by = json_remove(by, '$.thread') WHERE json_extract(by, '$.thread') = ?", thread);
    this.change("json_extract(data, '$.thread') = ?", [thread], ({ thread: _, ...row }) => row);
  }

  private change(where: string, bindings: string[], next: (row: Kept) => Kept): void {
    const changed: string[] = [];
    for (const { id, data } of this.sql.exec(`SELECT id, data FROM did WHERE ${where}`, ...bindings).toArray()) {
      const text = JSON.stringify(next(JSON.parse(String(data))));
      if (text === data) continue;
      this.sql.exec("UPDATE did SET data = ? WHERE id = ?", text, String(id));
      changed.push(String(id));
    }
    this.tell(changed);
  }

  prune(): void {
    this.tell([], this.expired());
  }

  /** Drops what is too old or too many, and says which rows went. */
  private expired(): string[] {
    const old = this.now - DID_DAYS * DAY;
    this.sql.exec("DELETE FROM did_by WHERE at < ?", old);
    return [...this.sql.exec("DELETE FROM did WHERE at < ? RETURNING id", old).toArray(),
      ...this.sql.exec("DELETE FROM did WHERE rowid IN (SELECT rowid FROM did ORDER BY at DESC, rowid DESC LIMIT -1 OFFSET ?) RETURNING id", DID_ROWS).toArray()].map((row) => String(row.id));
  }

  private tell(ids: string[], gone: string[] = []): void {
    if (!this.options.changed || (!ids.length && !gone.length)) return;
    const items = ids.flatMap((id) => this.sql.exec("SELECT id, at, agent, turn, data FROM did WHERE id = ?", id).toArray()).map((row) => this.shown(row));
    this.options.changed(items, gone);
  }

  private shown({ id, at, agent, turn, data }: Record<string, unknown>): Did {
    const { bare: _, open: __, ...row } = JSON.parse(String(data)) as Kept;
    const undo = row.undone ? undefined : this.options.undo?.(String(id));
    return { id: String(id), at: Number(at), agent: String(agent), ...row, ...(turn ? { turn: String(turn) } : {}), ...(undo ? { undo: true as const, ...undo } : {}) };
  }
}

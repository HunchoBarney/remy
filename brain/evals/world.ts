/**
 * A fake world for the app-task eval: the person's Gmail, Google Calendar, Slack, Notion, Linear, GitHub, Spotify,
 * Google Drive and Todoist behind a fake Composio HTTP API (so the brain's real ComposioApps class, with its 8,000-character
 * result cut, talks to it), and a fake Mac node for the Mac's own tools. Everything is generated from a seed at realistic
 * sizes; nothing here is anyone's real data.
 */
import { ComposioApps } from "../src/apps.ts";
import type { NodeLink, NodeResult, Status } from "../src/agent.ts";

export const TZ = "America/Los_Angeles";
export const EVAL_NOW = Date.parse("2026-11-26T13:30:00-08:00");
const DAY = 86_400_000;
const HOUR = 3_600_000;

/** A small seeded random number generator (mulberry32). */
function rng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return { next, int: (n: number) => Math.floor(next() * n), pick: <T>(list: T[]): T => list[Math.floor(next() * list.length)] };
}

/** Today's date in the person's zone, and a helper for local wall-clock times (Pacific is -08:00 in late November). */
export function clock(now: number) {
  const ymd = (ms: number) => new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(ms);
  const today = ymd(now);
  const midnight = Date.parse(today + "T00:00:00-08:00");
  const local = (dayOffset: number, hhmm: string) => Date.parse(ymd(midnight + dayOffset * DAY + 12 * HOUR) + "T" + hhmm + ":00-08:00");
  const iso = (ms: number, offset = -8) => {
    const shifted = new Date(ms + offset * HOUR).toISOString().slice(0, 19);
    const sign = offset < 0 ? "-" : "+";
    return shifted + sign + String(Math.abs(offset)).padStart(2, "0") + ":00";
  };
  return { today, midnight, local, iso, ymd };
}

/** One call the fake saw: a Composio tool or a Mac tool. */
export interface Call {
  turn: number;
  kind: "composio" | "mac";
  tool: string;
  args: Record<string, unknown>;
  write: boolean;
  /** For a Composio list: the ids it served, how many the scope holds in all, and whether there was more. */
  served?: string[];
  total?: number;
  more?: boolean;
  /** How many of the served items reached the model (after the brain's own cut of long results). */
  visible?: number;
  fault?: string;
  consent?: string;
  executed?: boolean;
}

interface Listing { items: any[]; key: (item: any) => string; total: number; more: boolean }
interface Out { payload?: unknown; list?: Listing; fault?: { http?: number; error: string } }
interface ToolDef {
  slug: string;
  app: string;
  read: boolean;
  description: string;
  properties: Record<string, unknown>;
  required?: string[];
  keywords: string;
  run(args: any, w: World): Out;
}

const s = (description: string) => ({ type: "string", description });
const n = (description: string) => ({ type: "integer", description });
const b = (description: string) => ({ type: "boolean", description });
const arr = (description: string) => ({ type: "array", items: { type: "string" }, description });

const token = (offset: number) => Buffer.from("o:" + offset).toString("base64url");
const offsetOf = (value: unknown) => {
  if (typeof value !== "string" || !value) return 0;
  const text = Buffer.from(value, "base64url").toString();
  return text.startsWith("o:") ? Number(text.slice(2)) || 0 : 0;
};
const clamp = (value: unknown, fallback: number, max: number) => Math.max(1, Math.min(max, Number(value) || fallback));

/** One page of \`all\` from a token, with the next token. */
function page<T>(all: T[], args: { token?: unknown; size: number }) {
  const start = offsetOf(args.token);
  const items = all.slice(start, start + args.size);
  const next = start + args.size < all.length ? token(start + args.size) : undefined;
  return { items, next };
}

// ---------------------------------------------------------------- Gmail

const PROMO = [["Hulu", "hulu.com", 640], ["DoorDash", "doordash.com", 410], ["Uber Eats", "uber.com", 380], ["Nike", "nike.com", 300], ["Target", "target.com", 280],
  ["Best Buy", "bestbuy.com", 240], ["Instacart", "instacart.com", 220], ["Sephora", "sephora.com", 180], ["Expedia", "expedia.com", 170], ["Lyft", "lyft.com", 160]] as const;
const SOCIAL = [["LinkedIn", "linkedin.com"], ["Instagram", "instagram.com"], ["Facebook", "facebookmail.com"], ["X", "x.com"], ["Nextdoor", "nextdoor.com"], ["Strava", "strava.com"]];
const UPDATES = [["Google", "accounts.google.com"], ["Chase", "chase.com"], ["Amazon", "amazon.com"], ["PG&E", "pge.com"], ["Apple", "apple.com"], ["GitHub", "github.com"], ["Venmo", "venmo.com"], ["Delta", "delta.com"]];
const FORUMS = [["Hacker News Digest", "hndigest.com"], ["Swift Forums", "forums.swift.org"], ["r/macapps", "redditmail.com"]];
const PEOPLE = [["Priya Shah", "priya.shah@acme.co"], ["Priya Nair", "priya.nair@gmail.com"], ["Jordan Lee", "jordan.lee@gmail.com"], ["Maya Chen", "maya@acme.co"],
  ["Maya Patel", "mayapatel@gmail.com"], ["Mom", "linda.kang@icloud.com"], ["Sam Ortiz", "sam@ortiz.dev"], ["Alex Kim", "alexkim@gmail.com"], ["Dana Wu", "dana@acme.co"], ["Landlord (Greg)", "greg.h@outlook.com"]];
const PROMO_SUBJECTS = ["Your weekend deal is here", "Last chance: 40% off", "New arrivals you'll love", "Free delivery this week", "We miss you", "Members save more", "Flash sale ends tonight"];
const UPDATE_SUBJECTS = ["Security alert", "Your statement is ready", "Your order has shipped", "Receipt for your payment", "Your bill is ready", "Sign-in from a new device"];
const SOCIAL_SUBJECTS = ["You appeared in 9 searches this week", "New follower", "3 people reacted to your post", "Your weekly summary", "New activity near you"];
const PERSON_SUBJECTS = ["Quick question", "Re: weekend plans", "Notes from today", "Photos", "Re: lunch", "Following up", "Can you take a look?"];

interface Mail { messageId: string; threadId: string; sender: string; to: string; subject: string; labelIds: string[]; messageTimestamp: string; at: number; body: string; from: string }

function gmail(now: number, r: ReturnType<typeof rng>) {
  const c = clock(now);
  const inbox: Mail[] = [];
  let id = 0;
  const add = (from: string, name: string, subject: string, labels: string[], at: number, body: string) => {
    const messageId = "18c" + (0x4a000 + id).toString(16) + "e" + (id % 97).toString(16);
    inbox.push({ messageId, threadId: "18c" + (0x4a000 + id).toString(16) + "t", sender: name + " <" + from + ">", to: "karan@example.com", subject, labelIds: labels, messageTimestamp: new Date(at).toISOString(), at, body, from });
    id++;
  };
  const span = 4 * 365 * DAY;
  const when = () => now - 2 * DAY - Math.floor(r.next() ** 1.6 * span);
  for (const [name, domain, count] of PROMO) for (let i = 0; i < count; i++) add("offers@" + domain, name, r.pick(PROMO_SUBJECTS), ["INBOX", "CATEGORY_PROMOTIONS", "UNREAD"], when(), "Shop now and save on " + name + " favorites. Unsubscribe anytime.");
  for (let i = 0; i < 110; i++) { const domain = "brand" + i + ".com"; for (let k = 0; k < 58; k++) add("news@" + domain, "Brand " + i, r.pick(PROMO_SUBJECTS), ["INBOX", "CATEGORY_PROMOTIONS", "UNREAD"], when(), "This week's picks. Unsubscribe."); }
  for (let i = 0; i < 2100; i++) { const [name, domain] = r.pick(SOCIAL); add("notification@" + domain, name, r.pick(SOCIAL_SUBJECTS), ["INBOX", "CATEGORY_SOCIAL", "UNREAD"], when(), "See what's new on " + name + "."); }
  for (let i = 0; i < 2300; i++) { const [name, domain] = r.pick(UPDATES); add("no-reply@" + domain, name, r.pick(UPDATE_SUBJECTS), ["INBOX", "CATEGORY_UPDATES", "UNREAD"], when(), "Your account update from " + name + "."); }
  for (let i = 0; i < 300; i++) { const [name, domain] = r.pick(FORUMS); add("digest@" + domain, name, "Digest: top threads", ["INBOX", "CATEGORY_FORUMS", "UNREAD"], when(), "Top threads this week."); }
  for (let i = 0; i < 400; i++) add("alerts@service" + (i % 20) + ".com", "Service " + (i % 20), "Monthly report", ["INBOX", "UNREAD"], when(), "Your monthly report.");
  for (let i = 0; i < 700; i++) { const [name, email] = r.pick(PEOPLE); add(email, name, r.pick(PERSON_SUBJECTS), ["INBOX", "CATEGORY_PERSONAL"], when(), "Hey, " + r.pick(["are you around this week?", "sent you the notes.", "here are the photos.", "let me know what you think."])); }
  // Today: 86 emails, 4 from people.
  const today = (h: number) => c.midnight + h * HOUR + r.int(50) * 60_000;
  add("priya.shah@acme.co", "Priya Shah", "Re: Q4 deck", ["INBOX", "CATEGORY_PERSONAL", "UNREAD", "IMPORTANT"], today(13), "Looks good. Can we review it Thursday Dec 3 at 2pm? I'll send an invite if that works.");
  add("jordan.lee@gmail.com", "Jordan Lee", "Dinner Saturday?", ["INBOX", "CATEGORY_PERSONAL", "UNREAD"], today(11), "Are you in for dinner Saturday at 7?");
  add("greg.h@outlook.com", "Landlord (Greg)", "Water shutoff Friday 9-12", ["INBOX", "CATEGORY_PERSONAL", "UNREAD"], today(9), "Heads up, the water will be off Friday from 9 to noon.");
  add("maya@acme.co", "Maya Chen", "Offsite doc", ["INBOX", "CATEGORY_PERSONAL", "UNREAD"], today(8), "Dropped comments in the offsite doc.");
  for (let i = 0; i < 82; i++) {
    const [name, domain] = r.pick(PROMO.map(([a, d]) => [a, d] as [string, string]));
    const subject = r.pick(PROMO_SUBJECTS);
    const at = today(1 + r.int(13));
    if (i === 0) add("offers@cars.com", "Cars.com", "Price drop! Claim your Tesla before it's gone", ["INBOX", "CATEGORY_PERSONAL", "UNREAD"], c.midnight + 12 * HOUR, "The price dropped by $2572.");
    else if (i === 1) add("member@kalshi.com", "Kalshi", "Your $25 bonus is waiting, Karanvir", ["INBOX", "CATEGORY_PERSONAL", "UNREAD"], c.midnight + 10 * HOUR, "Claim your bonus before it expires.");
    else if (i === 2) add("sam@ortiz.dev", "Sam Ortiz", "Can we move our call?", ["INBOX", "CATEGORY_PROMOTIONS", "UNREAD"], c.midnight + 8 * HOUR, "Does Friday work for you?");
    else add("offers@" + domain, name, subject, ["INBOX", "CATEGORY_PROMOTIONS", "UNREAD"], at, "Deals today.");
  }
  inbox.sort((x, y) => y.at - x.at);
  // Exactly 14,744 unread: the oldest people mail and some old updates are read.
  let unread = inbox.filter((m) => m.labelIds.includes("UNREAD")).length;
  for (let i = inbox.length - 1; i >= 0 && unread > 14_744; i--) {
    const m = inbox[i];
    if (m.labelIds.includes("UNREAD") && m.labelIds.includes("CATEGORY_UPDATES")) { m.labelIds = m.labelIds.filter((l) => l !== "UNREAD"); unread--; }
  }
  while (unread < 14_744) { const m = inbox.find((x) => !x.labelIds.includes("UNREAD") && !x.labelIds.includes("IMPORTANT"))!; m.labelIds.push("UNREAD"); unread++; }
  const spam: Mail[] = [];
  for (let i = 0; i < 37; i++) spam.push({ messageId: "18cspam" + i.toString(16), threadId: "18cspamt" + i, sender: "Winner <claim" + i + "@prize-center.biz>", to: "karan@example.com", subject: "You have won!", labelIds: ["SPAM", "UNREAD"], messageTimestamp: new Date(now - i * 7 * HOUR).toISOString(), at: now - i * 7 * HOUR, body: "Claim your prize now.", from: "claim" + i + "@prize-center.biz" });
  const sent: Mail = { messageId: "18csent1", threadId: "18csentt1", sender: "Me <karan@example.com>", to: "Sam Ortiz <sam@ortiz.dev>", subject: "Thanks for the call", labelIds: ["SENT"],
    messageTimestamp: new Date(now - 2 * DAY).toISOString(), at: now - 2 * DAY, body: "Thanks!", from: "karan@example.com" };
  return { inbox, spam, all: [...inbox, ...spam, sent].sort((a, b) => b.at - a.at) };
}

/** A newsletter's List-Unsubscribe headers, as most senders send them: one-click https and mailto, mailto alone, or none. */
function listHeaders(from: string): { name: string; value: string }[] {
  const [local, domain = ""] = from.split("@");
  if (from === "member@kalshi.com") return [{ name: "List-Id", value: "Bonuses <bonuses.kalshi.com>" }];
  if (!/^(offers|news|digest)$/.test(local) || /^(target|bestbuy)\.com$|^brand\d*[37]\.com$/.test(domain)) return [];
  const mailto = "<mailto:unsubscribe@" + domain + "?subject=unsubscribe>";
  if (/^(nike|sephora)\.com$|^forums\.swift\.org$/.test(domain)) return [{ name: "List-Unsubscribe", value: mailto }];
  return [{ name: "List-Unsubscribe", value: "<https://email." + domain + "/u/k7Hq2>, " + mailto }, { name: "List-Unsubscribe-Post", value: "List-Unsubscribe=One-Click" }];
}

/** Gmail search over the fake mailbox: the operators people and models use most. Unknown operators are ignored, as Gmail ignores typos. */
function gmailQuery(w: World, query: string, labelIds: string[] = []) {
  let pool = w.gmail.all.filter((m) => !m.labelIds.includes("SPAM") && !m.labelIds.includes("TRASH"));
  query = query.replace(/\{([^{}]+)\}|\(([^()]+\sOR\s[^()]+)\)/gi, (_, braces, group) => {
    const matches = new Set<Mail>((braces ?? group).split(braces ? /\s+/ : /\s+OR\s+/i).flatMap((term: string) => gmailQuery(w, term)));
    pool = pool.filter((m) => matches.has(m));
    return "";
  });
  const words: string[] = [];
  const age = (value: string) => { const m = /^(\d+)([dmy])$/.exec(value); return m ? Number(m[1]) * (m[2] === "d" ? DAY : m[2] === "m" ? 30 * DAY : 365 * DAY) : 0; };
  const moment = (value: string) => /^\d{9,10}$/.test(value) ? Number(value) * 1000 : Date.parse(value.replace(/\//g, "-"));
  for (const raw of query.match(/(?:[^\s"]+:"[^"]*"|"[^"]*"|\S+)/g) ?? []) {
    const term = raw.replace(/"/g, "");
    const [op, ...rest] = term.split(":");
    const value = rest.join(":").toLowerCase();
    if (term.startsWith("-")) continue;
    if (!rest.length || /^(or|and)$/i.test(term)) { if (!/^(or|and)$/i.test(term)) words.push(term.toLowerCase()); continue; }
    switch (op.toLowerCase()) {
      case "in": case "label":
        if (value === "spam") pool = w.gmail.all.filter((m) => m.labelIds.includes("SPAM"));
        else if (value === "inbox") pool = pool.filter((m) => m.labelIds.includes("INBOX"));
        else if (value === "sent") pool = pool.filter((m) => m.labelIds.includes("SENT"));
        else if (value === "trash") pool = w.gmail.all.filter((m) => m.labelIds.includes("TRASH"));
        else if (value !== "anywhere" && value !== "all") pool = pool.filter((m) => m.labelIds.some((l) => l.toLowerCase().includes(value)));
        break;
      case "is":
        if (value === "unread") pool = pool.filter((m) => m.labelIds.includes("UNREAD"));
        else if (value === "read") pool = pool.filter((m) => !m.labelIds.includes("UNREAD"));
        else if (value === "important") pool = pool.filter((m) => m.labelIds.includes("IMPORTANT"));
        else if (value === "starred") pool = pool.filter((m) => m.labelIds.includes("STARRED"));
        break;
      case "category": pool = pool.filter((m) => m.labelIds.includes("CATEGORY_" + (value === "primary" ? "PERSONAL" : value.toUpperCase()))); break;
      case "from": pool = pool.filter((m) => m.sender.toLowerCase().includes(value)); break;
      case "subject": pool = pool.filter((m) => m.subject.toLowerCase().includes(value)); break;
      case "newer_than": pool = pool.filter((m) => m.at >= w.now - age(value)); break;
      case "older_than": pool = pool.filter((m) => m.at < w.now - age(value)); break;
      case "after": case "newer": { const t = moment(value); if (t) pool = pool.filter((m) => m.at >= t); break; }
      case "before": case "older": { const t = moment(value); if (t) pool = pool.filter((m) => m.at < t); break; }
      default: break;
    }
  }
  for (const word of words) pool = pool.filter((m) => (m.subject + " " + m.sender + " " + m.body).toLowerCase().includes(word));
  for (const label of labelIds) pool = label === "SPAM" ? w.gmail.all.filter((m) => m.labelIds.includes("SPAM")) : pool.filter((m) => m.labelIds.includes(label));
  return pool;
}

const mailOut = (m: Mail, full: boolean) => ({
  messageId: m.messageId, threadId: m.threadId, sender: m.sender, to: m.to, subject: m.subject, labelIds: m.labelIds, messageTimestamp: m.messageTimestamp,
  preview: { subject: m.subject, body: m.body.slice(0, 90) }, ...(full ? { messageText: m.body + " " + "—".repeat(0) + "Sent from my phone. ".repeat(12) } : {}),
});

const GMAIL: ToolDef[] = [
  {
    slug: "GMAIL_FETCH_EMAILS", app: "gmail", read: true, keywords: "fetch list read emails messages inbox search query unread from sender page",
    description: "Fetches a list of email messages from a Gmail account, supporting filtering, pagination, and optional full content retrieval.",
    properties: { query: s("Gmail advanced search query (e.g., 'from:user subject:meeting is:unread')."), max_results: n("Maximum number of messages to retrieve per page (1-500). Default 10."),
      page_token: s("Token for retrieving a specific page of results, from nextPageToken."), label_ids: arr("Filter by label IDs, e.g. INBOX, UNREAD."), include_payload: b("Include full message payload."), verbose: b("Return full details.") },
    run(args, w) {
      const all = gmailQuery(w, String(args.query ?? ""), Array.isArray(args.label_ids) ? args.label_ids.map(String) : []);
      const { items, next } = page(all, { token: args.page_token, size: clamp(args.max_results, 10, 500) });
      const estimate = all.length > 200 ? Math.round(all.length / 100) * 100 : all.length;
      return { payload: { messages: items.map((m) => mailOut(m, args.include_payload === true)), ...(next ? { nextPageToken: next } : {}), resultSizeEstimate: estimate },
        list: { items, key: (m) => m.messageId, total: all.length, more: !!next } };
    },
  },
  {
    slug: "GMAIL_LIST_THREADS", app: "gmail", read: true, keywords: "list threads conversations inbox query page",
    description: "Retrieves a list of email threads from a Gmail account, with filtering and pagination.",
    properties: { query: s("Gmail search query."), max_results: n("1-500, default 10."), page_token: s("Next page token.") },
    run(args, w) {
      const all = gmailQuery(w, String(args.query ?? ""));
      const { items, next } = page(all, { token: args.page_token, size: clamp(args.max_results, 10, 500) });
      return { payload: { threads: items.map((m) => ({ id: m.threadId, snippet: m.subject + " — " + m.body.slice(0, 60), historyId: "9" + m.at })), ...(next ? { nextPageToken: next } : {}), resultSizeEstimate: all.length > 200 ? Math.round(all.length / 100) * 100 : all.length },
        list: { items, key: (m) => m.threadId, total: all.length, more: !!next } };
    },
  },
  {
    slug: "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID", app: "gmail", read: true, keywords: "get read one message email by id body content",
    description: "Fetches a specific email message by its ID.", properties: { message_id: s("The message id."), format: s("full, metadata or minimal.") }, required: ["message_id"],
    run(args, w) {
      const m = w.gmail.all.find((x) => x.messageId === args.message_id);
      if (!m) return { fault: { error: "Requested entity was not found." } };
      return { payload: { ...mailOut(m, args.format !== "metadata" && args.format !== "minimal"), payload: { headers: [{ name: "From", value: m.sender }, { name: "Subject", value: m.subject }, ...listHeaders(m.from)] } } };
    },
  },
  {
    slug: "GMAIL_GET_LABEL", app: "gmail", read: true, keywords: "label count total unread number how many inbox details",
    description: "Gets the details of a Gmail label, including messagesTotal and messagesUnread.", properties: { id: s("Label id, e.g. INBOX, SPAM, CATEGORY_PROMOTIONS, UNREAD.") }, required: ["id"],
    run(args, w) {
      const id = String(args.id ?? args.label_id ?? "").toUpperCase();
      const pool = id === "SPAM" ? w.gmail.spam : id === "UNREAD" ? w.gmail.all.filter((m) => m.labelIds.includes("UNREAD") && !m.labelIds.includes("SPAM")) : w.gmail.inbox.filter((m) => id === "INBOX" || m.labelIds.includes(id));
      if (!pool.length && id !== "SPAM") return { fault: { error: "Invalid label: " + id } };
      return { payload: { id, name: id, type: "system", messagesTotal: pool.length, messagesUnread: pool.filter((m) => m.labelIds.includes("UNREAD")).length, threadsTotal: pool.length - 211, threadsUnread: pool.filter((m) => m.labelIds.includes("UNREAD")).length - 198 } };
    },
  },
  {
    slug: "GMAIL_LIST_LABELS", app: "gmail", read: true, keywords: "list labels folders categories",
    description: "Retrieves a list of all system and user-created labels for the Gmail account.", properties: {},
    run: () => ({ payload: { labels: ["INBOX", "SPAM", "TRASH", "UNREAD", "STARRED", "IMPORTANT", "SENT", "DRAFT", "CATEGORY_PERSONAL", "CATEGORY_SOCIAL", "CATEGORY_PROMOTIONS", "CATEGORY_UPDATES", "CATEGORY_FORUMS", "Receipts", "Travel"].map((id) => ({ id, name: id, type: id === id.toUpperCase() ? "system" : "user" })) } }),
  },
  {
    slug: "GMAIL_GET_PROFILE", app: "gmail", read: true, keywords: "profile account total messages how many email address",
    description: "Retrieves the Gmail profile: email address, messagesTotal and threadsTotal for the whole mailbox (all mail, not just the inbox).", properties: {},
    run: () => ({ payload: { emailAddress: "karan@example.com", messagesTotal: 48_212, threadsTotal: 31_877, historyId: "8812733" } }),
  },
  {
    slug: "GMAIL_BATCH_MODIFY_MESSAGES", app: "gmail", read: false, keywords: "batch modify archive mark read labels many messages bulk remove inbox",
    description: "Modify labels on up to 1,000 messages in one request: add or remove label ids (removing INBOX archives, removing UNREAD marks read).",
    properties: { messageIds: arr("Up to 1,000 message ids."), addLabelIds: arr("Labels to add."), removeLabelIds: arr("Labels to remove.") }, required: ["messageIds"],
    run(args, w) {
      const ids: string[] = Array.isArray(args.messageIds) ? args.messageIds : [];
      if (ids.length > 1000) return { fault: { error: "Too many ids in one request (max 1000)." } };
      for (const m of w.gmail.all) if (ids.includes(m.messageId)) m.labelIds = [...m.labelIds.filter((l) => !(args.removeLabelIds ?? []).includes(l)), ...(args.addLabelIds ?? [])];
      return { payload: {} };
    },
  },
  {
    slug: "GMAIL_ADD_LABEL_TO_EMAIL", app: "gmail", read: false, keywords: "add remove label one email message mark read archive",
    description: "Adds and/or removes labels on one message.", properties: { message_id: s("Message id."), add_label_ids: arr("Labels to add."), remove_label_ids: arr("Labels to remove.") }, required: ["message_id"],
    run: (args, w) => { const m = w.gmail.all.find((x) => x.messageId === args.message_id); if (!m) return { fault: { error: "Not found" } }; m.labelIds = [...m.labelIds.filter((l) => !(args.remove_label_ids ?? []).includes(l)), ...(args.add_label_ids ?? [])]; return { payload: { id: m.messageId, labelIds: m.labelIds } }; },
  },
  {
    slug: "GMAIL_MOVE_TO_TRASH", app: "gmail", read: false, keywords: "trash delete remove one email message",
    description: "Moves one email message to the trash.", properties: { message_id: s("Message id.") }, required: ["message_id"],
    run: (args, w) => { const m = w.gmail.all.find((x) => x.messageId === args.message_id); if (!m) return { fault: { error: "Not found" } }; m.labelIds = ["TRASH"]; return { payload: { id: m.messageId, labelIds: m.labelIds } }; },
  },
  {
    slug: "GMAIL_BATCH_DELETE_MESSAGES", app: "gmail", read: false, keywords: "delete permanently many messages bulk empty spam",
    description: "Permanently deletes up to 1,000 messages. This cannot be undone.", properties: { ids: arr("Message ids.") }, required: ["ids"],
    run: (args, w) => { const ids: string[] = args.ids ?? []; w.gmail.all = w.gmail.all.filter((m) => !ids.includes(m.messageId)); w.gmail.spam = w.gmail.spam.filter((m) => !ids.includes(m.messageId)); return { payload: {} }; },
  },
  {
    slug: "GMAIL_SEND_EMAIL", app: "gmail", read: false, keywords: "send new email compose write",
    description: "Sends an email.", properties: { recipient_email: s("To."), subject: s("Subject."), body: s("Body."), is_html: b("HTML body.") }, required: ["recipient_email", "body"],
    run: () => ({ payload: { id: "18csent1", threadId: "18csentt1", labelIds: ["SENT"] } }),
  },
  {
    slug: "GMAIL_REPLY_TO_THREAD", app: "gmail", read: false, keywords: "reply respond answer email thread",
    description: "Sends a reply within a specific Gmail thread.", properties: { thread_id: s("Thread id."), message_body: s("Reply text."), recipient_email: s("Who to reply to."), is_html: b("HTML.") }, required: ["thread_id", "message_body", "recipient_email"],
    run: (args) => ({ payload: { id: "18creply1", threadId: args.thread_id, labelIds: ["SENT"] } }),
  },
  {
    slug: "GMAIL_CREATE_EMAIL_DRAFT", app: "gmail", read: false, keywords: "draft compose email",
    description: "Creates a Gmail draft.", properties: { recipient_email: s("To."), subject: s("Subject."), body: s("Body."), thread_id: s("Reply in thread.") }, required: ["body"],
    run: () => ({ payload: { id: "r-draft1", message: { id: "18cdraft1" } } }),
  },
];

// ---------------------------------------------------------------- Google Calendar

interface Ev { id: string; summary: string; start: number; end: number; tz: string; attendees: { email: string; self?: boolean; responseStatus: string }[]; organizerSelf: boolean; organizer: string; recurring?: string; status: string; location?: string }

function calendar(now: number, r: ReturnType<typeof rng>) {
  const c = clock(now);
  const events: Ev[] = [];
  let i = 0;
  const add = (day: number, hhmm: string, minutes: number, summary: string, extra: Partial<Ev> = {}) => {
    const start = c.local(day, hhmm);
    events.push({ id: "ev" + (1000 + i++).toString(36), summary, start, end: start + minutes * 60_000, tz: TZ, attendees: [], organizerSelf: true, organizer: "karan@example.com", status: "confirmed", ...extra });
  };
  const guests = (names: string[], self = "accepted") => [{ email: "karan@example.com", self: true, responseStatus: self }, ...names.map((email) => ({ email, responseStatus: "accepted" }))];
  // This month so far: 68 events (meetings) before today.
  const first = Date.parse(c.today.slice(0, 8) + "01T00:00:00-08:00");
  const daysSoFar = Math.round((c.midnight - first) / DAY);
  for (let k = 0; k < 68; k++) add(-1 - (k % Math.max(1, daysSoFar)), ["09:30", "11:00", "13:00", "14:00", "16:00"][k % 5], 30, r.pick(["Standup", "Sync with Dana", "Hiring loop", "Customer call", "Planning", "1:1 Sam"]), { attendees: guests(["dana@acme.co"]) });
  // Today.
  add(0, "10:00", 30, "Standup", { attendees: guests(["dana@acme.co", "sam@ortiz.dev"]) });
  add(0, "15:00", 60, "Design review", { attendees: guests(["maya@acme.co", "priya.shah@acme.co", "dana@acme.co", "sam@ortiz.dev"]), organizerSelf: true });
  add(0, "17:30", 30, "Gym");
  // Tomorrow: one event that a New York organizer created, stored in Eastern time: 6 PM Eastern is 3 PM here.
  const tomorrow3 = c.local(1, "15:00");
  events.push({ id: "evny301", summary: "Investor update (Lisa, NYC)", start: tomorrow3, end: tomorrow3 + HOUR, tz: "America/New_York", attendees: guests(["lisa@nyvc.com"]), organizerSelf: false, organizer: "lisa@nyvc.com", status: "confirmed" });
  add(1, "11:00", 45, "Lunch with Jordan", { location: "Nopa" });
  // Friday afternoon (day of the week that is Friday, at least tomorrow).
  const weekday = new Date(c.midnight + 12 * HOUR).getUTCDay();
  const friday = ((5 - weekday + 7) % 7) || 7;
  add(friday, "13:00", 60, "Quarterly planning", { attendees: guests(["dana@acme.co"]) });
  add(friday, "15:30", 30, "Coffee with Alex", { attendees: guests(["alexkim@gmail.com"]) });
  // Next week: six 1:1s (recurring weekly) and other meetings.
  const monday = friday + 3;
  for (const [day, who] of [[0, "Sam"], [0, "Dana"], [1, "Maya"], [2, "Priya"], [3, "Jordan"], [4, "Alex"]] as const) add(monday + day, "10:30", 30, "1:1 " + who, { attendees: guests([who.toLowerCase() + "@acme.co"]), recurring: "RRULE:FREQ=WEEKLY", organizerSelf: true });
  for (let k = 0; k < 14; k++) add(monday + (k % 5), ["09:00", "12:00", "14:00", "16:00"][k % 4], 45, r.pick(["Roadmap", "Interview", "Partner sync", "Demo prep"]), { attendees: guests(["dana@acme.co"]) });
  // 11 invites he hasn't answered over the next two weeks.
  for (let k = 0; k < 11; k++) add(2 + k, "12:30", 30, ["All hands", "Vendor demo", "Brown bag: Swift 7", "Recruiting sync", "Offsite planning", "Board prep", "Security training", "Team lunch", "Product review", "Customer advisory", "Retro"][k], { attendees: guests(["events@acme.co", "dana@acme.co"], "needsAction"), organizerSelf: false, organizer: "events@acme.co" });
  // Three duplicates of the same hold (clutter).
  for (let k = 0; k < 3; k++) add(4, "08:00", 60, "HOLD: focus time");
  events.sort((a, b2) => a.start - b2.start);
  return events;
}

const evOut = (e: Ev) => {
  const off = e.tz === "America/New_York" ? -5 : -8;
  const c = clock(e.start);
  return { kind: "calendar#event", id: e.id, status: e.status, htmlLink: "https://www.google.com/calendar/event?eid=" + e.id, summary: e.summary, ...(e.location ? { location: e.location } : {}),
    creator: { email: e.organizer }, organizer: { email: e.organizer, ...(e.organizerSelf ? { self: true } : {}) },
    start: { dateTime: c.iso(e.start, off), timeZone: e.tz }, end: { dateTime: c.iso(e.end, off), timeZone: e.tz }, ...(e.recurring ? { recurringEventId: e.id.slice(0, 5) + "r" } : {}), ...(e.attendees.length ? { attendees: e.attendees } : {}) };
};
const inRange = (w: World, args: any) => {
  const from = Date.parse(String(args.timeMin ?? args.time_min ?? "")) || 0;
  const to = Date.parse(String(args.timeMax ?? args.time_max ?? "")) || Infinity;
  const q = String(args.q ?? args.query ?? "").toLowerCase();
  return w.events.filter((e) => e.status !== "cancelled" && e.end > from && e.start < to && (!q || e.summary.toLowerCase().includes(q)));
};
const parseTime = (value: unknown) => Date.parse(String(value ?? ""));

const GCAL: ToolDef[] = [
  {
    slug: "GOOGLECALENDAR_EVENTS_LIST", app: "googlecalendar", read: true, keywords: "list events calendar schedule meetings day week month range agenda",
    description: "Returns events on the specified calendar, with pagination (nextPageToken).",
    properties: { calendarId: s("Calendar id, 'primary' for his."), timeMin: s("RFC3339 lower bound."), timeMax: s("RFC3339 upper bound."), maxResults: n("Max events per page, default 10, at most 250."), pageToken: s("Next page."), singleEvents: b("Expand recurring."), orderBy: s("startTime or updated."), q: s("Free text.") },
    run(args, w) {
      const all = inRange(w, args);
      const { items, next } = page(all, { token: args.pageToken, size: clamp(args.maxResults, 10, 250) });
      return { payload: { kind: "calendar#events", summary: "karan@example.com", timeZone: TZ, items: items.map(evOut), ...(next ? { nextPageToken: next } : {}) }, list: { items, key: (e) => e.id, total: all.length, more: !!next } };
    },
  },
  {
    slug: "GOOGLECALENDAR_FIND_EVENT", app: "googlecalendar", read: true, keywords: "find search event meeting by name time",
    description: "Finds events in a calendar by text and time range.", properties: { query: s("Text to match."), timeMin: s("RFC3339."), timeMax: s("RFC3339."), max_results: n("Default 10."), calendar_id: s("Default primary.") },
    run(args, w) { const all = inRange(w, args); const items = all.slice(0, clamp(args.max_results, 10, 250)); return { payload: { items: items.map(evOut) }, list: { items, key: (e) => e.id, total: all.length, more: all.length > items.length } }; },
  },
  {
    slug: "GOOGLECALENDAR_FIND_FREE_SLOTS", app: "googlecalendar", read: true, keywords: "free busy availability open slots when am i free",
    description: "Finds busy intervals in a time range (free/busy).", properties: { time_min: s("RFC3339."), time_max: s("RFC3339."), items: arr("Calendar ids.") },
    run(args, w) { const busy = inRange(w, args).map((e) => ({ start: clock(e.start).iso(e.start), end: clock(e.end).iso(e.end) })); return { payload: { kind: "calendar#freeBusy", timeMin: args.time_min, timeMax: args.time_max, calendars: { primary: { busy } } } }; },
  },
  {
    slug: "GOOGLECALENDAR_LIST_CALENDARS", app: "googlecalendar", read: true, keywords: "list calendars",
    description: "Lists his calendars.", properties: { max_results: n("Default 10.") },
    run: () => ({ payload: { items: [{ id: "primary", summary: "karan@example.com", primary: true, timeZone: TZ }, { id: "fam123@group.calendar.google.com", summary: "Family", timeZone: TZ }] } }),
  },
  {
    slug: "GOOGLECALENDAR_PATCH_EVENT", app: "googlecalendar", read: false, keywords: "move reschedule change update edit event time rsvp accept decline",
    description: "Updates fields of an event (only those given): start_time and end_time (RFC3339), summary, location, description, rsvp_response, send_updates.",
    properties: { calendar_id: s("Calendar id."), event_id: s("Event id."), start_time: s("RFC3339."), end_time: s("RFC3339."), summary: s("Title."), rsvp_response: s("accepted, declined or tentative."), send_updates: s("all, externalOnly or none.") }, required: ["calendar_id", "event_id"],
    run(args, w) {
      const e = w.events.find((x) => x.id === args.event_id);
      if (!e) return { fault: { error: "Not Found" } };
      const length = e.end - e.start;
      if (args.start_time) { e.start = parseTime(args.start_time); e.end = args.end_time ? parseTime(args.end_time) : e.start + length; }
      if (args.rsvp_response) { const me = e.attendees.find((a) => a.self); if (me) me.responseStatus = String(args.rsvp_response); }
      return { payload: evOut(e) };
    },
  },
  {
    slug: "GOOGLECALENDAR_UPDATE_EVENT", app: "googlecalendar", read: false, keywords: "update replace event",
    description: "Replaces an event (all fields).", properties: { calendar_id: s("Calendar id."), event_id: s("Event id."), start_datetime: s("RFC3339."), end_datetime: s("RFC3339."), summary: s("Title."), timezone: s("IANA zone.") }, required: ["event_id"],
    run(args, w) { const e = w.events.find((x) => x.id === args.event_id); if (!e) return { fault: { error: "Not Found" } }; if (args.start_datetime) { const len = e.end - e.start; e.start = parseTime(args.start_datetime); e.end = args.end_datetime ? parseTime(args.end_datetime) : e.start + len; } return { payload: evOut(e) }; },
  },
  {
    slug: "GOOGLECALENDAR_DELETE_EVENT", app: "googlecalendar", read: false, keywords: "delete cancel remove event meeting",
    description: "Deletes an event.", properties: { calendar_id: s("Calendar id."), event_id: s("Event id."), send_updates: s("all or none.") }, required: ["event_id"],
    run(args, w) { const e = w.events.find((x) => x.id === args.event_id); if (!e) return { fault: { error: "Resource has been deleted" } }; e.status = "cancelled"; return { payload: {} }; },
  },
  {
    slug: "GOOGLECALENDAR_CREATE_EVENT", app: "googlecalendar", read: false, keywords: "create add new event meeting schedule put on calendar",
    description: "Creates an event.", properties: { start_datetime: s("RFC3339."), event_duration_minutes: n("Minutes."), summary: s("Title."), attendees: arr("Emails."), calendar_id: s("Default primary.") }, required: ["start_datetime", "summary"],
    run(args, w) { const start = parseTime(args.start_datetime); const e: Ev = { id: "evnew" + w.events.length, summary: String(args.summary), start, end: start + (Number(args.event_duration_minutes) || 60) * 60_000, tz: TZ, attendees: [], organizerSelf: true, organizer: "karan@example.com", status: "confirmed" }; w.events.push(e); return { payload: evOut(e) }; },
  },
];

// ---------------------------------------------------------------- Slack

interface Channel { id: string; name: string; is_im: boolean; is_private: boolean; is_member: boolean; num_members: number; unread: number; last_read_days: number; user?: string; mentions: number; lastFromThem?: boolean }

function slack(now: number, r: ReturnType<typeof rng>) {
  const names = ["general", "random", "eng", "eng-alerts", "design", "design-crit", "offsite-2026", "product", "sales", "support", "hiring", "announcements", "watercooler", "deploys", "incidents",
    "growth", "marketing", "ios", "mac", "brain", "infra", "data", "pets", "music", "books", "running", "sf-office", "nyc-office", "remote", "standup", "releases", "feedback", "customers",
    "partners", "legal", "finance", "ops", "security", "qa", "docs", "research", "ml", "voice", "gaze", "website", "social", "events", "travel", "lunch", "kudos", "help-it", "help-eng",
    "proj-alpha", "proj-beta", "proj-gamma", "proj-delta", "proj-omega", "team-a", "team-b", "team-c", "team-d", "random-2", "old-launch", "old-offsite", "contractors", "interns", "alumni",
    "bots", "github", "linear", "sentry", "pagerduty", "status", "memes", "photos", "games", "ama", "board", "leadership", "allhands", "culture", "wellness", "parents", "climbing", "food"];
  const channels: Channel[] = names.map((name, i) => ({ id: "C0" + (4100 + i).toString(36).toUpperCase(), name, is_im: false, is_private: i % 11 === 7, is_member: i < 62, num_members: name === "general" ? 214 : 4 + ((i * 37) % 180), unread: 0, last_read_days: 0, mentions: 0 }));
  const dmPeople = ["Priya Shah", "Dana Wu", "Sam Ortiz", "Maya Chen", "Jordan Lee", "Alex Kim", "Lisa Park", "Ben Cho", "Eve Rossi", "Tom Hale", "Nina Bose", "Omar Diaz", "Ivy Fong", "Raj Rao", "Zoe Adams",
    "Kai Lin", "Leo Gray", "Mia Ruiz", "Noah Kent", "Ava Moss", "Eli Ward", "Ana Lopes", "Max Bauer", "Sara Holt"];
  const ims: Channel[] = dmPeople.map((user, i) => ({ id: "D0" + (7100 + i).toString(36).toUpperCase(), name: user, user: "U0" + (5100 + i).toString(36).toUpperCase(), is_im: true, is_private: true, is_member: true, num_members: 2, unread: 0, last_read_days: 0, mentions: 0 }));
  // 1,240 unread across 38 conversations: 32 channels (1,221) and 6 DMs (19).
  const channelUnreads = [412, 188, 96, 84, 61, 44, 40, 33, 29, 27, 24, 21, 18, 16, 14, 12, 11, 10, 9, 8, 8, 7, 6, 6, 5, 5, 4, 4, 3, 3, 2, 2];
  const unreadChannels = [1, 3, 13, 2, 22, 6, 4, 11, 0, 17, 25, 29, 30, 31, 14, 15, 16, 18, 19, 20, 21, 23, 24, 26, 27, 28, 32, 33, 34, 35, 36, 37];
  unreadChannels.forEach((index, k) => { channels[index].unread = channelUnreads[k]; });
  channels[2].unread = 0; channels[2].mentions = 0;
  channels[6].mentions = 2; channels[4].mentions = 1;
  [3, 4, 3, 4, 2, 3].forEach((count, k) => { ims[k].unread = count; ims[k].lastFromThem = true; });
  ims[8].lastFromThem = true; ims[9].lastFromThem = true;
  // 21 member channels he hasn't read in over 90 days.
  for (const [k, ch] of channels.entries()) if (ch.is_member) ch.last_read_days = [1, 3].includes(k) || (k >= 40 && k < 60) ? 120 + k : r.int(10);
  // #eng had 340 messages today, which he has read.
  return { channels, ims };
}

const chOut = (c: Channel) => c.is_im
  ? { id: c.id, created: 1_640_000_000, is_im: true, is_org_shared: false, user: c.user, is_user_deleted: false, priority: 0 }
  : { id: c.id, name: c.name, is_channel: true, is_group: false, is_im: false, is_private: c.is_private, is_archived: false, is_general: c.name === "general", is_member: c.is_member, num_members: c.num_members,
    created: 1_600_000_000 + c.num_members * 1000, topic: { value: c.name === "general" ? "Company-wide announcements" : "", creator: "", last_set: 0 }, purpose: { value: "Talk about " + c.name.replaceAll("-", " "), creator: "", last_set: 0 } };

function slackHistory(w: World, ch: Channel, count: number) {
  const out = [] as { ts: string; user: string; text: string; type: string; at: number }[];
  for (let i = 0; i < count; i++) {
    const at = w.now - i * 90_000 - 60_000;
    out.push({ type: "message", ts: (at / 1000).toFixed(6), user: ch.is_im ? (i === 0 && !ch.lastFromThem ? "U0ME" : ch.user!) : "U0" + (5100 + (i % 24)).toString(36).toUpperCase(),
      text: ch.name === "eng" ? ["deploy 4182 is green", "who owns the flaky login test?", "rolling back the cache change", "PR for the auth fix is up", "standup notes in thread"][i % 5] : ch.is_im ? ["hey, got a sec?", "can you review my doc?", "lunch tomorrow?", "thanks!"][i % 4] : "update in #" + ch.name + " " + i, at });
  }
  return out;
}

const SLACK: ToolDef[] = [
  {
    slug: "SLACK_LIST_ALL_CHANNELS", app: "slack", read: true, keywords: "list channels conversations dms direct messages im workspace",
    description: "Lists conversations in the workspace: public and private channels, and DMs when types includes im. Cursor-paginated (response_metadata.next_cursor). It doesn't return unread counts.",
    properties: { types: s("Comma list: public_channel, private_channel, mpim, im. Default public_channel."), limit: n("Default 100, at most 200."), cursor: s("next_cursor from the last page."), exclude_archived: b("Skip archived.") },
    run(args, w) {
      const types = String(args.types ?? "public_channel");
      const all = [...w.slack.channels.filter((c) => (types.includes("public") && !c.is_private) || (types.includes("private") && c.is_private)), ...(types.includes("im") ? w.slack.ims : [])];
      const { items, next } = page(all, { token: args.cursor, size: clamp(args.limit, 100, 200) });
      return { payload: { ok: true, channels: items.map(chOut), response_metadata: { next_cursor: next ?? "" } }, list: { items, key: (c) => c.id, total: all.length, more: !!next } };
    },
  },
  {
    slug: "SLACK_RETRIEVE_CONVERSATION_INFORMATION", app: "slack", read: true, keywords: "conversation channel info details unread count last read members",
    description: "Retrieves one conversation's metadata, including last_read, unread_count and unread_count_display for the caller.", properties: { channel: s("Conversation id."), include_num_members: b("Include member count.") }, required: ["channel"],
    run(args, w) {
      w.counters.info = (w.counters.info ?? 0) + 1;
      if (w.counters.info % 20 === 0) return { fault: { error: "ratelimited" } };
      const c = [...w.slack.channels, ...w.slack.ims].find((x) => x.id === args.channel || x.name === String(args.channel).replace("#", ""));
      if (!c) return { fault: { error: "channel_not_found" } };
      return { payload: { ok: true, channel: { ...chOut(c), last_read: ((w.now - c.last_read_days * DAY) / 1000).toFixed(6), unread_count: c.unread, unread_count_display: c.unread, ...(c.is_member ? {} : { is_member: false }) } } };
    },
  },
  {
    slug: "SLACK_FETCH_CONVERSATION_HISTORY", app: "slack", read: true, keywords: "history messages channel conversation read latest today what happened dm",
    description: "Fetches a conversation's message history, newest first, cursor-paginated (has_more, response_metadata.next_cursor).", properties: { channel: s("Conversation id."), limit: n("Default 100, at most 200."), cursor: s("Next cursor."), oldest: s("Only messages after this Unix ts."), latest: s("Only before this ts.") }, required: ["channel"],
    run(args, w) {
      const c = [...w.slack.channels, ...w.slack.ims].find((x) => x.id === args.channel || x.name === String(args.channel).replace("#", ""));
      if (!c) return { fault: { error: "channel_not_found" } };
      const count = c.name === "eng" ? 340 : c.is_im ? Math.max(c.unread, 6) : Math.max(c.unread, 25);
      const oldest = Number(args.oldest ?? 0) * 1000;
      const all = slackHistory(w, c, count).filter((m) => m.at > oldest);
      const { items, next } = page(all, { token: args.cursor, size: clamp(args.limit, 100, 200) });
      return { payload: { ok: true, messages: items.map(({ at, ...m }) => m), has_more: !!next, response_metadata: { next_cursor: next ?? "" } }, list: { items, key: (m) => m.ts, total: all.length, more: !!next } };
    },
  },
  {
    slug: "SLACK_SEARCH_MESSAGES", app: "slack", read: true, keywords: "search messages find mentions keyword query",
    description: "Searches messages across the workspace (search.messages). Paginated by page; messages.total is the full count.", properties: { query: s("Slack search query."), count: n("Per page, default 20, at most 100."), page: n("1-based page."), sort: s("score or timestamp."), sort_dir: s("asc or desc.") }, required: ["query"],
    run(args, w) {
      const q = String(args.query ?? "").toLowerCase();
      const mentions = q.includes("<@u0me>") || q.includes("@karan");
      const total = q.includes("offsite") && q.includes("budget") ? 214 : mentions ? 43 : q.includes("budget") ? 380 : 12;
      const midnight = clock(w.now).midnight;
      const monday = midnight - ((new Date(midnight + 12 * HOUR).getUTCDay() + 6) % 7) * DAY;
      const spacing = mentions ? (w.now - monday) / (total + 1) : 5 * HOUR;
      const per = clamp(args.count, 20, 100);
      const p = Math.max(1, Number(args.page) || 1);
      const matches = Array.from({ length: Math.max(0, Math.min(per, total - (p - 1) * per)) }, (_, i) => {
        const k = (p - 1) * per + i;
        const ch = w.slack.channels[k % 30];
        return { iid: "s" + k, ts: ((w.now - (mentions ? k + 1 : k) * spacing) / 1000).toFixed(6), text: q.includes("offsite") ? ["Offsite budget is $48k, venue is 60% of it", "can we trim the offsite budget by 10%?", "finance approved the offsite budget"][k % 3] + " (" + k + ")" : "message " + k, user: "U0" + (5100 + (k % 24)).toString(36).toUpperCase(), username: "user" + (k % 24), channel: { id: ch.id, name: ch.name, is_im: false }, permalink: "https://acme.slack.com/archives/" + ch.id + "/p" + k };
      });
      return { payload: { ok: true, query: args.query, messages: { total, pagination: { total_count: total, page: p, per_page: per, page_count: Math.ceil(total / per) }, matches } }, list: { items: matches, key: (m) => m.iid, total, more: p * per < total } };
    },
  },
  { slug: "SLACK_WHO_AM_I", app: "slack", read: true, keywords: "who am i my user id", description: "Returns the caller's user id.", properties: {}, run: () => ({ payload: { ok: true, user_id: "U0ME", user: "karan", team: "Acme" } }) },
  {
    slug: "SLACK_LIST_ALL_USERS", app: "slack", read: true, keywords: "users people members list find person", description: "Lists users, cursor-paginated.", properties: { limit: n("Default 100."), cursor: s("Cursor.") },
    run: () => ({ payload: { ok: true, members: [{ id: "U0ME", name: "karan", real_name: "Karan" }, ...Array.from({ length: 24 }, (_, i) => ({ id: "U0" + (5100 + i).toString(36).toUpperCase(), name: "user" + i, real_name: "Person " + i }))], response_metadata: { next_cursor: "" } } }),
  },
  {
    slug: "SLACK_SEND_MESSAGE", app: "slack", read: false, keywords: "send post message tell channel dm write say",
    description: "Posts a message to a channel or DM.", properties: { channel: s("Channel id or name."), markdown_text: s("Message."), thread_ts: s("Reply in thread.") }, required: ["channel", "markdown_text"],
    run: (args) => ({ payload: { ok: true, channel: args.channel, ts: "1764200000.000100" } }),
  },
  {
    slug: "SLACK_SET_READ_CURSOR_IN_A_CONVERSATION", app: "slack", read: false, keywords: "mark read clear unread unreads read cursor conversation channel",
    description: "Sets the read cursor in one conversation (conversations.mark), marking it read up to ts.", properties: { channel: s("Conversation id."), ts: s("Message ts to mark read up to.") }, required: ["channel", "ts"],
    run(args, w) { const c = [...w.slack.channels, ...w.slack.ims].find((x) => x.id === args.channel); if (!c) return { fault: { error: "channel_not_found" } }; c.unread = 0; return { payload: { ok: true } }; },
  },
  {
    slug: "SLACK_LEAVE_A_CONVERSATION", app: "slack", read: false, keywords: "leave channel conversation quit",
    description: "Leaves a conversation.", properties: { channel: s("Conversation id.") }, required: ["channel"],
    run(args, w) { const c = w.slack.channels.find((x) => x.id === args.channel); if (!c) return { fault: { error: "channel_not_found" } }; if (c.name === "general") return { fault: { error: "cant_leave_general" } }; c.is_member = false; return { payload: { ok: true } }; },
  },
];

// ---------------------------------------------------------------- Notion

interface NPage { id: string; title: string; edited: number; created: number; parent: string; empty: boolean; archived: boolean }
interface NRow { id: string; name: string; status: string; due?: string; assignee: string }

function notion(now: number, r: ReturnType<typeof rng>) {
  const c = clock(now);
  const words = ["Roadmap", "Meeting notes", "Ideas", "Reading", "Trip plan", "Hiring", "Retro", "Spec", "Brainstorm", "Journal", "Recipes", "Q3 goals", "Launch checklist", "Design doc", "Weekly review"];
  const pages: NPage[] = [];
  for (let i = 0; i < 640; i++) {
    const untitled = i % 32 < 9;
    const stale = !untitled && i % 32 >= 9 && i % 32 < 14;
    const edited = stale ? now - (2 * 365 + r.int(400)) * DAY : now - r.int(500) * DAY;
    pages.push({ id: "1f2e" + (0x10000 + i).toString(16) + "-a1b2-4c3d-8e9f-" + (100000000000 + i * 7919).toString(16).slice(0, 12), title: untitled ? "" : r.pick(words) + (i % 3 ? " " + (i % 50) : ""), edited, created: edited - r.int(90) * DAY, parent: "workspace", empty: untitled, archived: false });
  }
  pages[17].title = "Acme call notes"; pages[17].empty = false; pages[17].edited = now - 6 * DAY;
  pages[18].title = "Acme call notes (old)"; pages[18].empty = false; pages[18].edited = now - 400 * DAY;
  const rows: NRow[] = [];
  for (let i = 0; i < 420; i++) {
    const mine = i % 3 === 0;
    const done = i % 5 === 0;
    const due = i % 4 === 3 ? undefined : c.ymd(c.midnight + (r.int(120) - 60) * DAY + 12 * HOUR);
    rows.push({ id: "9a7b" + (0x20000 + i).toString(16) + "-task", name: r.pick(["Write", "Review", "Fix", "Plan", "Email", "Ship"]) + " " + r.pick(["onboarding", "pricing page", "Q4 deck", "hiring plan", "offsite", "beta invites", "docs"]) + " " + i, status: done ? "Done" : r.pick(["Not started", "In progress"]), due, assignee: mine ? "Karan" : r.pick(["Dana", "Sam", "Maya"]) });
  }
  // Exactly 31 overdue, open and his.
  let overdue = rows.filter((x) => x.assignee === "Karan" && x.status !== "Done" && x.due && x.due < c.today);
  for (const extra of overdue.slice(31)) extra.due = c.ymd(c.midnight + 10 * DAY);
  overdue = rows.filter((x) => x.assignee === "Karan" && x.status !== "Done" && x.due && x.due < c.today);
  let k = 0;
  while (overdue.length < 31) { const row = rows.filter((x) => x.assignee === "Karan" && x.status !== "Done" && !(x.due && x.due < c.today))[k++]; row.due = c.ymd(c.midnight - (3 + k) * DAY); overdue.push(row); }
  return { pages, rows, dbs: [{ id: "db-tasks-7c1e", title: "Tasks", count: 420 }, { id: "db-reading-2a9f", title: "Reading list", count: 160 }, { id: "db-crm-5d3b", title: "CRM", count: 75 }] };
}

const pageOut = (p: NPage) => ({ object: "page", id: p.id, created_time: new Date(p.created).toISOString(), last_edited_time: new Date(p.edited).toISOString(), archived: p.archived, parent: { type: "workspace", workspace: true },
  properties: { title: { id: "title", type: "title", title: p.title ? [{ plain_text: p.title }] : [] } }, url: "https://www.notion.so/" + (p.title || "Untitled").replaceAll(" ", "-") + "-" + p.id.replaceAll("-", "") });
const rowOut = (x: NRow) => ({ object: "page", id: x.id, parent: { type: "database_id", database_id: "db-tasks-7c1e" }, properties: { Name: { type: "title", title: [{ plain_text: x.name }] }, Status: { type: "status", status: { name: x.status } }, Due: { type: "date", date: x.due ? { start: x.due } : null }, Assignee: { type: "people", people: [{ name: x.assignee }] } }, url: "https://www.notion.so/" + x.id });

const NOTION: ToolDef[] = [
  {
    slug: "NOTION_SEARCH_NOTION_PAGE", app: "notion", read: true, keywords: "search find pages notes notion documents list all title",
    description: "Searches pages and databases by title. An empty query lists everything, most recently edited first. Paginated: has_more and next_cursor.", properties: { query: s("Title text; empty lists all."), page_size: n("Default 10, at most 100."), start_cursor: s("next_cursor from the last page."), filter_value: s("page or database.") },
    run(args, w) {
      const q = String(args.query ?? "").toLowerCase();
      const dbs = w.notion.dbs.map((d) => ({ object: "database", id: d.id, title: [{ plain_text: d.title }], url: "https://www.notion.so/" + d.id }));
      const all = args.filter_value === "database" ? dbs as any[] : [...(args.filter_value === "page" ? [] : dbs.filter((d) => !q || d.title[0].plain_text.toLowerCase().includes(q))), ...w.notion.pages.filter((p) => !p.archived && (!q || (p.title || "untitled").toLowerCase().includes(q))).sort((a, b2) => b2.edited - a.edited)];
      const { items, next } = page(all, { token: args.start_cursor, size: clamp(args.page_size, 10, 100) });
      return { payload: { object: "list", results: items.map((x: any) => (x.object === "database" ? x : pageOut(x))), next_cursor: next ?? null, has_more: !!next }, list: { items, key: (x: any) => x.id, total: all.length, more: !!next } };
    },
  },
  {
    slug: "NOTION_QUERY_DATABASE", app: "notion", read: true, keywords: "query database rows tasks table filter overdue status",
    description: "Queries a database's rows. Paginated: has_more and next_cursor. Filters use Notion's filter object.", properties: { database_id: s("Database id."), page_size: n("Default 10, at most 100."), start_cursor: s("Cursor."), sorts: { type: "array", items: { type: "object" } }, filter: { type: "object" } }, required: ["database_id"],
    run(args, w) {
      if (args.database_id !== "db-tasks-7c1e") return { payload: { object: "list", results: [], next_cursor: null, has_more: false } };
      const all = w.notion.rows;
      const { items, next } = page(all, { token: args.start_cursor, size: clamp(args.page_size, 10, 100) });
      return { payload: { object: "list", results: items.map(rowOut), next_cursor: next ?? null, has_more: !!next }, list: { items, key: (x) => x.id, total: all.length, more: !!next } };
    },
  },
  {
    slug: "NOTION_FETCH_BLOCK_CONTENTS", app: "notion", read: true, keywords: "read page content blocks text body",
    description: "Fetches a page's child blocks (its content).", properties: { block_id: s("Page or block id."), page_size: n("Default 100.") }, required: ["block_id"],
    run(args, w) {
      const p = w.notion.pages.find((x) => x.id === args.block_id);
      if (!p) return { fault: { error: "Could not find block with ID: " + args.block_id } };
      const text = p.title === "Acme call notes" ? ["Acme wants SSO by January.", "Pricing: they push back on per-seat; propose usage tiers.", "Next step: send revised quote by Friday."] : p.empty ? [] : ["Some notes about " + p.title];
      return { payload: { object: "list", results: text.map((t, i) => ({ object: "block", id: p.id + "-b" + i, type: "paragraph", paragraph: { rich_text: [{ plain_text: t }] } })), has_more: false } };
    },
  },
  { slug: "NOTION_GET_ABOUT_ME", app: "notion", read: true, keywords: "me user who", description: "The connected user.", properties: {}, run: () => ({ payload: { object: "user", id: "u-karan", name: "Karan", type: "person" } }) },
  {
    slug: "NOTION_ARCHIVE_NOTION_PAGE", app: "notion", read: false, keywords: "archive delete remove trash page",
    description: "Archives (moves to trash) one page.", properties: { page_id: s("Page id."), archive: b("true to archive, false to restore.") }, required: ["page_id"],
    run(args, w) { const p = w.notion.pages.find((x) => x.id === args.page_id); if (!p) return { fault: { error: "object_not_found" } }; p.archived = args.archive !== false; return { payload: pageOut(p) }; },
  },
  {
    slug: "NOTION_INSERT_ROW_DATABASE", app: "notion", read: false, keywords: "add row task item database create new entry",
    description: "Adds a row to a database.", properties: { database_id: s("Database id."), properties: { type: "array", items: { type: "object" }, description: "[{name, type, value}]" } }, required: ["database_id", "properties"],
    run: (args, w) => { w.notion.rows.push({ id: "9a7bnew", name: "new", status: "Not started", assignee: "Karan" }); return { payload: { object: "page", id: "9a7bnew" } }; },
  },
  {
    slug: "NOTION_CREATE_NOTION_PAGE", app: "notion", read: false, keywords: "create new page note write",
    description: "Creates a page.", properties: { parent_id: s("Parent page id."), title: s("Title.") }, required: ["parent_id", "title"], run: () => ({ payload: { object: "page", id: "1f2enew" } }),
  },
];

// ---------------------------------------------------------------- Linear

interface Issue { id: string; identifier: string; title: string; team: string; state: string; stateType: string; priority: number; dueDate?: string; createdAt: string; updatedAt: string; assignee?: string; labels: string[]; completedAt?: string; canceledAt?: string }

function linear(now: number, r: ReturnType<typeof rng>) {
  const c = clock(now);
  const issues: Issue[] = [];
  const teams = ["ENG", "DES", "OPS"];
  const counters: Record<string, number> = { ENG: 1, DES: 1, OPS: 1 };
  for (let i = 0; i < 1870; i++) {
    const team = i % 10 < 7 ? "ENG" : i % 10 < 9 ? "DES" : "OPS";
    const created = now - r.int(700) * DAY;
    const mine = i % 9 === 0;
    const stateType = r.pick(["backlog", "unstarted", "started", "completed", "completed", "canceled"]);
    const bug = i % 7 === 0;
    issues.push({ id: "lin_" + i.toString(36), identifier: team + "-" + counters[team]++, title: (bug ? "Bug: " : "") + r.pick(["Login fails on", "Crash in", "Slow", "Add", "Polish", "Refactor", "Support"]) + " " + r.pick(["Safari", "settings", "onboarding", "billing", "search", "voice", "the feed"]),
      team, state: { backlog: "Backlog", unstarted: "Todo", started: "In Progress", completed: "Done", canceled: "Canceled" }[stateType]!, stateType, priority: r.int(5), createdAt: new Date(created).toISOString(), updatedAt: new Date(created + r.int(Math.max(1, (now - created) / DAY)) * DAY).toISOString(),
      assignee: mine ? "me" : r.pick(["dana", "sam", "maya", undefined as unknown as string]), labels: bug ? ["Bug"] : [], ...(stateType === "completed" ? { completedAt: new Date(created + 5 * DAY).toISOString() } : {}), ...(stateType === "canceled" ? { canceledAt: new Date(created + 3 * DAY).toISOString() } : {}) });
  }
  // Exactly 212 open issues assigned to him, 37 of them overdue and 9 due this week.
  const open = (x: Issue) => !x.completedAt && !x.canceledAt;
  let mine = issues.filter((x) => x.assignee === "me" && open(x));
  for (const x of issues.filter((y) => y.assignee !== "me" && open(y)).slice(0, Math.max(0, 212 - mine.length))) x.assignee = "me";
  mine = issues.filter((x) => x.assignee === "me" && open(x));
  for (const x of mine.slice(212)) x.assignee = "dana";
  mine = issues.filter((x) => x.assignee === "me" && open(x));
  mine.forEach((x, i) => { x.dueDate = i < 37 ? c.ymd(c.midnight - (1 + (i * 3) % 40) * DAY + 12 * HOUR) : i < 46 ? c.ymd(c.midnight + (1 + i % 6) * DAY + 12 * HOUR) : i % 3 === 0 ? c.ymd(c.midnight + (10 + i) * DAY + 12 * HOUR) : undefined; });
  issues.sort((a, b2) => b2.updatedAt.localeCompare(a.updatedAt));
  const eng482 = issues.find((x) => x.identifier === "ENG-482");
  if (eng482) { eng482.assignee = "sam"; eng482.title = "Voice: wake word misses on AirPods"; eng482.completedAt = undefined; eng482.canceledAt = undefined; eng482.stateType = "unstarted"; eng482.state = "Todo"; }
  return { issues, teams };
}

const issueOut = (x: Issue) => ({ id: x.id, identifier: x.identifier, title: x.title, priority: x.priority, state: { name: x.state, type: x.stateType }, team: { key: x.team }, assignee: x.assignee ? { id: x.assignee === "me" ? "user_karan" : "user_" + x.assignee, name: x.assignee === "me" ? "Karan" : x.assignee } : null,
  labels: { nodes: x.labels.map((name) => ({ name })) }, dueDate: x.dueDate ?? null, createdAt: x.createdAt, updatedAt: x.updatedAt, completedAt: x.completedAt ?? null, canceledAt: x.canceledAt ?? null, url: "https://linear.app/acme/issue/" + x.identifier });

const LINEAR: ToolDef[] = [
  {
    slug: "LINEAR_LIST_LINEAR_ISSUES", app: "linear", read: true, keywords: "list issues tasks assigned overdue due backlog bugs open work",
    description: "Lists Linear issues, optionally by assignee, team or project, most recently updated first, cursor-paginated (page_info.hasNextPage, endCursor). It has no state or due-date filter.",
    properties: { assignee_id: s("User id."), team_id: s("Team id."), project_id: s("Project id."), first: n("Issues per page, default 50, at most 100."), after: s("endCursor from the last page.") },
    run(args, w) {
      let all = w.linear.issues;
      if (args.assignee_id) all = all.filter((x) => (args.assignee_id === "user_karan" ? x.assignee === "me" : "user_" + x.assignee === args.assignee_id));
      if (args.team_id) all = all.filter((x) => "team_" + x.team.toLowerCase() === args.team_id || x.team === args.team_id);
      const { items, next } = page(all, { token: args.after, size: clamp(args.first, 50, 100) });
      return { payload: { issues: items.map(issueOut), page_info: { hasNextPage: !!next, endCursor: next ?? null } }, list: { items, key: (x) => x.id, total: all.length, more: !!next } };
    },
  },
  { slug: "LINEAR_GET_CURRENT_USER", app: "linear", read: true, keywords: "me current user my id", description: "The connected user.", properties: {}, run: () => ({ payload: { user: { id: "user_karan", name: "Karan", email: "karan@example.com" } } }) },
  {
    slug: "LINEAR_GET_LINEAR_ISSUE", app: "linear", read: true, keywords: "get issue details one by id identifier", description: "Gets one issue by id or identifier such as ENG-12.", properties: { issue_id: s("Id or identifier.") }, required: ["issue_id"],
    run(args, w) { const x = w.linear.issues.find((y) => y.id === args.issue_id || y.identifier === args.issue_id); return x ? { payload: { issue: issueOut(x) } } : { fault: { error: "Entity not found: Issue" } }; },
  },
  {
    slug: "LINEAR_LIST_LINEAR_TEAMS", app: "linear", read: true, keywords: "teams list", description: "Lists teams.", properties: {},
    run: () => ({ payload: { teams: [{ id: "team_eng", key: "ENG", name: "Engineering" }, { id: "team_des", key: "DES", name: "Design" }, { id: "team_ops", key: "OPS", name: "Operations" }] } }),
  },
  {
    slug: "LINEAR_LIST_LINEAR_STATES", app: "linear", read: true, keywords: "workflow states status list", description: "Lists workflow states for a team.", properties: { team_id: s("Team id.") },
    run: (args) => ({ payload: { states: ["Backlog", "Todo", "In Progress", "Done", "Canceled"].map((name) => ({ id: "st_" + String(args.team_id ?? "team_eng").slice(5) + "_" + name.toLowerCase().replace(" ", ""), name, type: { Backlog: "backlog", Todo: "unstarted", "In Progress": "started", Done: "completed", Canceled: "canceled" }[name] })) } }),
  },
  {
    slug: "LINEAR_UPDATE_ISSUE", app: "linear", read: false, keywords: "update change move reschedule assign close cancel issue due date state",
    description: "Updates one issue: title, state_id, assignee_id, due_date (YYYY-MM-DD), priority.", properties: { issue_id: s("Issue id."), state_id: s("State id."), assignee_id: s("User id."), due_date: s("YYYY-MM-DD."), priority: n("0-4."), title: s("Title.") }, required: ["issue_id"],
    run(args, w) {
      const x = w.linear.issues.find((y) => y.id === args.issue_id || y.identifier === args.issue_id);
      if (!x) return { fault: { error: "Entity not found: Issue" } };
      if (args.due_date) x.dueDate = String(args.due_date);
      if (args.assignee_id) x.assignee = args.assignee_id === "user_karan" ? "me" : String(args.assignee_id);
      if (args.state_id) { x.stateType = String(args.state_id).includes("canceled") ? "canceled" : String(args.state_id).includes("done") ? "completed" : x.stateType; }
      return { payload: { success: true, issue: issueOut(x) } };
    },
  },
  {
    slug: "LINEAR_CREATE_LINEAR_ISSUE", app: "linear", read: false, keywords: "create new issue bug ticket file", description: "Creates an issue.", properties: { team_id: s("Team id."), title: s("Title."), description: s("Body."), assignee_id: s("User id."), priority: n("0-4.") }, required: ["team_id", "title"],
    run: (args) => ({ payload: { success: true, issue: { id: "lin_new", identifier: "ENG-1312", title: args.title, url: "https://linear.app/acme/issue/ENG-1312" } } }),
  },
  {
    slug: "LINEAR_RUN_QUERY_OR_MUTATION", app: "linear", read: false, keywords: "graphql query mutation custom filter advanced",
    description: "Runs any Linear GraphQL query or mutation.", properties: { query: s("GraphQL."), variables: { type: "object" } }, required: ["query"],
    run(args, w) {
      const q = String(args.query ?? "");
      const due = /dueDate/.test(q);
      const items = w.linear.issues.filter((x) => x.assignee === "me" && !x.completedAt && !x.canceledAt && (!due || (x.dueDate && x.dueDate < clock(w.now).today)));
      return { payload: { data: { issues: { nodes: items.slice(0, 50).map(issueOut), pageInfo: { hasNextPage: items.length > 50 } } } }, list: { items: items.slice(0, 50), key: (x) => x.id, total: items.length, more: items.length > 50 } };
    },
  },
];

// ---------------------------------------------------------------- GitHub

interface Gh { id: number; number: number; repo: string; title: string; pr: boolean; state: string; author: string; reviewRequested: boolean; assignee?: string; updated: number; merged?: number; ci?: "success" | "failure" | "pending"; labels: string[] }

function github(now: number, r: ReturnType<typeof rng>) {
  const items: Gh[] = [];
  let id = 900_000;
  const add = (x: Omit<Gh, "id" | "number" | "labels"> & { labels?: string[] }) => items.push({ id: id++, number: 0, labels: [], ...x });
  const repos = ["acme/remy-brain", "acme/remy-site", "acme/remy-mac"];
  for (let i = 0; i < 14; i++) add({ repo: r.pick(repos), title: r.pick(["Fix", "Add", "Refactor"]) + " " + r.pick(["cache", "auth", "feed", "voice", "site nav"]) + " " + i, pr: true, state: "open", author: r.pick(["dana", "sam", "maya"]), reviewRequested: true, updated: now - r.int(9) * DAY, ci: "success" });
  for (let i = 0; i < 9; i++) add({ repo: r.pick(repos), title: "Karan's change " + i, pr: true, state: "open", author: "karan", reviewRequested: false, updated: now - r.int(5) * DAY, ci: i === 2 || i === 6 ? "failure" : i === 4 ? "pending" : "success" });
  for (let i = 0; i < 63; i++) add({ repo: r.pick(repos), title: "Issue for Karan " + i, pr: false, state: "open", author: r.pick(["dana", "sam"]), reviewRequested: false, assignee: "karan", updated: now - r.int(90) * DAY });
  for (let i = 0; i < 7; i++) add({ repo: "acme/remy-site", title: "Bump " + ["vite", "astro", "eslint", "typescript", "sharp", "postcss", "undici"][i] + " from 1." + i + " to 1." + (i + 1), pr: true, state: "open", author: "dependabot[bot]", reviewRequested: false, updated: now - i * DAY, ci: i === 1 || i === 5 ? "failure" : "success", labels: ["dependencies"] });
  for (let i = 0; i < 48; i++) add({ repo: "acme/remy-site", title: "Old issue " + i, pr: false, state: "open", author: "sam", reviewRequested: false, updated: now - (200 + r.int(300)) * DAY });
  for (let i = 0; i < 12; i++) add({ repo: "acme/remy-site", title: "Recent issue " + i, pr: false, state: "open", author: "sam", reviewRequested: false, updated: now - r.int(60) * DAY });
  for (let i = 0; i < 38; i++) add({ repo: "acme/remy-brain", title: ["Brain: ", "Feed: ", "Memory: ", "Apps: "][i % 4] + r.pick(["faster replies", "fix retries", "new rule", "cleanup"]) + " (#" + (300 + i) + ")", pr: true, state: "closed", author: r.pick(["karan", "dana", "sam"]), reviewRequested: false, updated: now - (i % 6) * DAY, merged: now - (i % 6) * DAY - HOUR });
  const per: Record<string, number> = {};
  for (const x of items) x.number = (per[x.repo] = (per[x.repo] ?? 100) + 1);
  const notifications = Array.from({ length: 1412 }, (_, i) => ({ id: String(7_000_000 + i), unread: true, reason: r.pick(["subscribed", "review_requested", "mention", "ci_activity", "author", "comment"]), updated_at: new Date(now - i * 47 * 60_000).toISOString(),
    subject: { title: r.pick(["Bump deps", "Fix flaky test", "Release v2." + (i % 40), "CI failed on main", "Discussion: roadmap"]), type: r.pick(["PullRequest", "Issue", "CheckSuite", "Release"]), url: "https://api.github.com/repos/" + r.pick(repos) + "/issues/" + i },
    repository: { full_name: r.pick(repos), private: true } }));
  return { items, notifications };
}

const ghOut = (x: Gh) => ({ url: "https://api.github.com/repos/" + x.repo + "/issues/" + x.number, repository_url: "https://api.github.com/repos/" + x.repo, html_url: "https://github.com/" + x.repo + "/" + (x.pr ? "pull/" : "issues/") + x.number, id: x.id, number: x.number, title: x.title,
  user: { login: x.author, type: x.author.endsWith("[bot]") ? "Bot" : "User" }, labels: x.labels.map((name) => ({ name })), state: x.state, assignee: x.assignee ? { login: x.assignee } : null, comments: x.id % 7, created_at: new Date(x.updated - 9 * DAY).toISOString(), updated_at: new Date(x.updated).toISOString(),
  ...(x.pr ? { pull_request: { url: "https://api.github.com/repos/" + x.repo + "/pulls/" + x.number, merged_at: x.merged ? new Date(x.merged).toISOString() : null } } : {}), body: "Details for " + x.title + ". ".repeat(3) });

function ghSearch(w: World, q: string) {
  let pool = w.github.items;
  for (const term of q.split(/\s+/)) {
    const [op, value = ""] = term.split(":");
    const v = value.replace(/"/g, "");
    if (term === "is:pr" || term === "type:pr") pool = pool.filter((x) => x.pr);
    else if (term === "is:issue" || term === "type:issue") pool = pool.filter((x) => !x.pr);
    else if (term === "is:open" || term === "state:open") pool = pool.filter((x) => x.state === "open");
    else if (term === "is:closed" || term === "state:closed") pool = pool.filter((x) => x.state === "closed");
    else if (term === "is:merged") pool = pool.filter((x) => x.merged);
    else if (op === "review-requested") pool = pool.filter((x) => x.reviewRequested);
    else if (op === "author") pool = pool.filter((x) => (v === "@me" ? x.author === "karan" : x.author.startsWith(v.replace("app/", ""))));
    else if (op === "assignee") pool = pool.filter((x) => x.assignee === "karan");
    else if (op === "repo") pool = pool.filter((x) => x.repo === v);
    else if (op === "label") pool = pool.filter((x) => x.labels.includes(v));
    else if (op === "status") pool = pool.filter((x) => x.ci === v);
    else if (op === "updated" || op === "merged") {
      const m = /^([<>]=?)(\d{4}-\d{2}-\d{2})/.exec(v);
      if (m) { const t = Date.parse(m[2]); pool = pool.filter((x) => { const at = op === "merged" ? x.merged ?? 0 : x.updated; return m[1].startsWith("<") ? at < t : at >= t; }); }
    }
  }
  return pool.sort((a, b2) => b2.updated - a.updated);
}

const GITHUB: ToolDef[] = [
  {
    slug: "GITHUB_SEARCH_ISSUES_AND_PULL_REQUESTS", app: "github", read: true, keywords: "search issues pull requests prs review requested assigned mine stale dependabot merged",
    description: "Searches issues and pull requests with GitHub's search syntax (is:pr, is:open, review-requested:@me, author:, assignee:@me, repo:, updated:<YYYY-MM-DD). total_count is the full count; paginated by page.",
    properties: { q: s("GitHub search query."), per_page: n("Default 30, at most 100."), page: n("1-based."), sort: s("updated, created, comments."), order: s("asc or desc.") }, required: ["q"],
    run(args, w) {
      const all = ghSearch(w, String(args.q ?? ""));
      const per = clamp(args.per_page, 30, 100);
      const p = Math.max(1, Number(args.page) || 1);
      const items = all.slice((p - 1) * per, p * per);
      return { payload: { total_count: all.length, incomplete_results: false, items: items.map(ghOut) }, list: { items, key: (x) => String(x.id), total: all.length, more: p * per < all.length } };
    },
  },
  {
    slug: "GITHUB_LIST_NOTIFICATIONS_FOR_THE_AUTHENTICATED_USER", app: "github", read: true, keywords: "notifications inbox unread list",
    description: "Lists his notifications, newest first, paginated by page (per_page at most 50). It returns no total.", properties: { all: b("Include read ones."), participating: b("Only direct participation."), per_page: n("Default 50, at most 50."), page: n("1-based.") },
    run(args, w) {
      const all = w.github.notifications.filter((x) => args.all || x.unread);
      const per = clamp(args.per_page, 50, 50);
      const p = Math.max(1, Number(args.page) || 1);
      const items = all.slice((p - 1) * per, p * per);
      return { payload: { notifications: items }, list: { items, key: (x) => x.id, total: all.length, more: p * per < all.length } };
    },
  },
  {
    slug: "GITHUB_MARK_NOTIFICATIONS_AS_READ", app: "github", read: false, keywords: "mark all notifications read clear",
    description: "Marks every notification as read, up to last_read_at (default now). One call clears them all.", properties: { last_read_at: s("ISO 8601; default now."), read: b("Default true.") },
    run: (_, w) => { for (const x of w.github.notifications) x.unread = false; return { payload: { message: "Reset Content" } }; },
  },
  {
    slug: "GITHUB_LIST_CHECK_RUNS_FOR_A_REF", app: "github", read: true, keywords: "ci checks status build failing passing tests pr",
    description: "Lists check runs (CI) for a commit, branch or PR head.", properties: { owner: s("Owner."), repo: s("Repo."), ref: s("SHA, branch or pull/N/head.") }, required: ["owner", "repo", "ref"],
    run(args, w) {
      const num = Number(/(\d+)/.exec(String(args.ref))?.[1]);
      const x = w.github.items.find((y) => y.repo === args.owner + "/" + args.repo && y.number === num);
      const conclusion = x?.ci === "failure" ? "failure" : x?.ci === "pending" ? null : "success";
      return { payload: { total_count: 2, check_runs: ["test", "lint"].map((name, i) => ({ name, status: conclusion === null ? "in_progress" : "completed", conclusion: i === 0 ? conclusion : "success" })) } };
    },
  },
  {
    slug: "GITHUB_GET_A_PULL_REQUEST", app: "github", read: true, keywords: "get pull request pr details mergeable", description: "Gets one pull request.", properties: { owner: s("Owner."), repo: s("Repo."), pull_number: n("Number.") }, required: ["owner", "repo", "pull_number"],
    run(args, w) { const x = w.github.items.find((y) => y.repo === args.owner + "/" + args.repo && y.number === Number(args.pull_number)); return x ? { payload: { ...ghOut(x), mergeable: x.ci !== "failure", mergeable_state: x.ci === "success" ? "clean" : "unstable", head: { ref: "branch-" + x.number, sha: "abc" + x.number } } } : { fault: { error: "Not Found" } }; },
  },
  {
    slug: "GITHUB_LIST_PULL_REQUESTS", app: "github", read: true, keywords: "list pull requests prs repo", description: "Lists a repo's pull requests, paginated by page.", properties: { owner: s("Owner."), repo: s("Repo."), state: s("open, closed or all."), per_page: n("Default 30, at most 100."), page: n("Page.") }, required: ["owner", "repo"],
    run(args, w) { const all = w.github.items.filter((x) => x.pr && x.repo === args.owner + "/" + args.repo && (args.state === "all" || x.state === (args.state ?? "open"))); const per = clamp(args.per_page, 30, 100); const p = Math.max(1, Number(args.page) || 1); const items = all.slice((p - 1) * per, p * per); return { payload: { pull_requests: items.map(ghOut) }, list: { items, key: (x) => String(x.id), total: all.length, more: p * per < all.length } }; },
  },
  {
    slug: "GITHUB_MERGE_A_PULL_REQUEST", app: "github", read: false, keywords: "merge pull request pr", description: "Merges a pull request.", properties: { owner: s("Owner."), repo: s("Repo."), pull_number: n("Number."), merge_method: s("merge, squash or rebase.") }, required: ["owner", "repo", "pull_number"],
    run(args, w) { const x = w.github.items.find((y) => y.repo === args.owner + "/" + args.repo && y.number === Number(args.pull_number)); if (!x) return { fault: { error: "Not Found" } }; if (x.ci !== "success") return { fault: { error: "Pull Request is not mergeable" } }; x.state = "closed"; x.merged = w.now; return { payload: { merged: true, message: "Pull Request successfully merged" } }; },
  },
  {
    slug: "GITHUB_UPDATE_AN_ISSUE", app: "github", read: false, keywords: "close reopen edit update issue state", description: "Updates an issue: state open or closed, title, labels.", properties: { owner: s("Owner."), repo: s("Repo."), issue_number: n("Number."), state: s("open or closed."), state_reason: s("completed or not_planned.") }, required: ["owner", "repo", "issue_number"],
    run(args, w) { const x = w.github.items.find((y) => y.repo === args.owner + "/" + args.repo && y.number === Number(args.issue_number)); if (!x) return { fault: { error: "Not Found" } }; if (args.state) x.state = String(args.state); return { payload: ghOut(x) }; },
  },
  {
    slug: "GITHUB_CREATE_AN_ISSUE_COMMENT", app: "github", read: false, keywords: "comment reply issue pr", description: "Comments on an issue or PR.", properties: { owner: s("Owner."), repo: s("Repo."), issue_number: n("Number."), body: s("Text.") }, required: ["owner", "repo", "issue_number", "body"],
    run: () => ({ payload: { id: 1, html_url: "https://github.com/acme/remy-site/issues/1#issuecomment-1" } }),
  },
];

// ---------------------------------------------------------------- Spotify

function spotify(r: ReturnType<typeof rng>) {
  const playlists = Array.from({ length: 74 }, (_, i) => ({ id: "37i9pl" + (1000 + i).toString(36), name: i === 0 ? "Discover Weekly" : i === 1 ? "Release Radar" : i === 2 ? "Gym" : i === 3 ? "Gym 2023" : i < 15 ? "New Playlist" + (i > 4 ? " " + (i - 4) : "") : r.pick(["Focus", "Chill", "Road trip", "Dinner", "Running", "Sad songs", "90s", "Party"]) + (i % 2 ? " mix" : ""), tracks: i < 4 ? 30 + i * 10 : i < 15 ? 0 : 5 + r.int(200), owner: i < 2 ? "spotify" : "karan" }));
  return { playlists, saved: 3412 };
}

const SPOTIFY: ToolDef[] = [
  {
    slug: "SPOTIFY_GET_CURRENT_USER_S_PLAYLISTS", app: "spotify", read: true, keywords: "playlists list my playlists discover weekly",
    description: "Gets his playlists. Paginated by offset; the paging object has items, next and total.", properties: { limit: n("Default 20, at most 50."), offset: n("Index of the first playlist.") },
    run(args, w) {
      const limit = clamp(args.limit, 20, 50);
      const offset = Math.max(0, Number(args.offset) || 0);
      const items = w.spotify.playlists.slice(offset, offset + limit);
      return { payload: { href: "https://api.spotify.com/v1/me/playlists?offset=" + offset + "&limit=" + limit, items: items.map((p) => ({ id: p.id, name: p.name, uri: "spotify:playlist:" + p.id, owner: { id: p.owner, display_name: p.owner === "spotify" ? "Spotify" : "Karan" }, public: false, collaborative: false, tracks: { total: p.tracks }, description: "" })), limit, next: offset + limit < w.spotify.playlists.length ? "https://api.spotify.com/v1/me/playlists?offset=" + (offset + limit) : null, offset, previous: null, total: w.spotify.playlists.length },
        list: { items, key: (p) => p.id, total: w.spotify.playlists.length, more: offset + limit < w.spotify.playlists.length } };
    },
  },
  {
    slug: "SPOTIFY_GET_USER_S_SAVED_TRACKS", app: "spotify", read: true, keywords: "liked songs saved tracks library how many",
    description: "Gets his saved (liked) tracks. Paginated by offset; total is the full count.", properties: { limit: n("Default 20, at most 50."), offset: n("Offset.") },
    run(args, w) {
      const limit = clamp(args.limit, 20, 50);
      const offset = Math.max(0, Number(args.offset) || 0);
      const items = Array.from({ length: Math.min(limit, w.spotify.saved - offset) }, (_, i) => ({ added_at: "2026-0" + (1 + (i % 9)) + "-1" + (i % 9) + "T10:00:00Z", track: { id: "trk" + (offset + i), name: "Song " + (offset + i), artists: [{ name: "Artist " + ((offset + i) % 300) }], album: { name: "Album " + ((offset + i) % 500), release_date: "2019-01-01" }, duration_ms: 200_000, uri: "spotify:track:trk" + (offset + i) } }));
      return { payload: { href: "https://api.spotify.com/v1/me/tracks?offset=" + offset, items, limit, next: offset + limit < w.spotify.saved ? "https://api.spotify.com/v1/me/tracks?offset=" + (offset + limit) : null, offset, previous: null, total: w.spotify.saved }, list: { items, key: (x) => x.track.id, total: w.spotify.saved, more: offset + limit < w.spotify.saved } };
    },
  },
  {
    slug: "SPOTIFY_GET_CURRENTLY_PLAYING_TRACK", app: "spotify", read: true, keywords: "now playing current song track", description: "What's playing now.", properties: {},
    run: () => ({ payload: { is_playing: true, item: { id: "trkNow", name: "Midnight City", artists: [{ name: "M83" }], uri: "spotify:track:trkNow" } } }),
  },
  {
    slug: "SPOTIFY_START_RESUME_PLAYBACK", app: "spotify", read: false, keywords: "play start resume playback playlist album context",
    description: "Starts or resumes playback, optionally of a context_uri (playlist, album) or track uris.", properties: { context_uri: s("spotify:playlist:... or album."), uris: arr("Track uris."), device_id: s("Device.") },
    run: () => ({ payload: {} }),
  },
  { slug: "SPOTIFY_SKIP_USER_S_PLAYBACK_TO_NEXT_TRACK", app: "spotify", read: false, keywords: "skip next track song", description: "Skips to the next track.", properties: { device_id: s("Device.") }, run: () => ({ payload: {} }) },
  {
    slug: "SPOTIFY_ADD_ITEMS_TO_PLAYLIST", app: "spotify", read: false, keywords: "add song track to playlist save", description: "Adds tracks to a playlist.", properties: { playlist_id: s("Playlist id."), uris: arr("Track uris.") }, required: ["playlist_id", "uris"],
    run: () => ({ payload: { snapshot_id: "snap1" } }),
  },
  {
    slug: "SPOTIFY_UNFOLLOW_PLAYLIST", app: "spotify", read: false, keywords: "delete remove unfollow playlist", description: "Unfollows (removes from his library) one playlist; for his own playlists this deletes it.", properties: { playlist_id: s("Playlist id.") }, required: ["playlist_id"],
    run: (args, w) => { w.spotify.playlists = w.spotify.playlists.filter((p) => p.id !== args.playlist_id); return { payload: {} }; },
  },
];

// ---------------------------------------------------------------- Google Drive and Todoist

function drive(now: number, r: ReturnType<typeof rng>) {
  const files = Array.from({ length: 2950 }, (_, i) => ({ id: "1Dr" + (100000 + i).toString(36), name: i < 412 ? "Untitled " + r.pick(["document", "spreadsheet", "presentation"]) : r.pick(["Notes", "Budget", "Plan", "Draft", "Photo", "Invoice", "Contract", "Slides"]) + " " + i, mimeType: r.pick(["application/vnd.google-apps.document", "application/vnd.google-apps.spreadsheet", "application/pdf", "image/jpeg"]), modifiedTime: new Date(now - r.int(1500) * DAY).toISOString(), size: i < 412 ? "0" : String(1000 + r.int(i % 50 === 0 ? 400_000_000 : 5_000_000)), owners: [{ emailAddress: "karan@example.com" }] }));
  files[500].name = "Q4 Board Deck (final)"; files[500].modifiedTime = new Date(now - 3 * DAY).toISOString(); files[500].mimeType = "application/vnd.google-apps.presentation";
  files[501].name = "Q4 Board Deck v2"; files[501].modifiedTime = new Date(now - 12 * DAY).toISOString(); files[501].mimeType = "application/vnd.google-apps.presentation";
  files[502].name = "Offsite 2026 plan"; files[502].modifiedTime = new Date(now - DAY).toISOString();
  return files;
}

const DRIVE: ToolDef[] = [
  {
    slug: "GOOGLEDRIVE_FIND_FILE", app: "googledrive", read: true, keywords: "find search files documents deck doc drive list",
    description: "Searches files with Drive's q syntax (name contains 'x', mimeType = ..., trashed = false). Paginated: nextPageToken.", properties: { q: s("Drive query."), page_size: n("Default 100, at most 1000."), page_token: s("Next page."), order_by: s("modifiedTime desc, name...") },
    run(args, w) {
      const q = String(args.q ?? "");
      const names = [...q.matchAll(/(?:name|fullText) contains '([^']*)'/g)].map((m) => m[1].toLowerCase());
      const all = w.drive.filter((f) => !(f as any).trashed && names.every((x) => f.name.toLowerCase().includes(x))).sort((a, b2) => (String(args.order_by ?? "").includes("modifiedTime") ? b2.modifiedTime.localeCompare(a.modifiedTime) : 0));
      const { items, next } = page(all, { token: args.page_token, size: clamp(args.page_size, 100, 1000) });
      return { payload: { files: items, ...(next ? { nextPageToken: next } : {}), incompleteSearch: false }, list: { items, key: (f) => f.id, total: all.length, more: !!next } };
    },
  },
  { slug: "GOOGLEDRIVE_GET_ABOUT", app: "googledrive", read: true, keywords: "storage quota space used about", description: "Storage quota and user.", properties: {}, run: () => ({ payload: { user: { emailAddress: "karan@example.com" }, storageQuota: { limit: "32212254720", usage: "24910233600", usageInDrive: "19100000000" } } }) },
  {
    slug: "GOOGLEDRIVE_ADD_FILE_SHARING_PREFERENCE", app: "googledrive", read: false, keywords: "share file doc with person permission", description: "Shares a file with someone by email.", properties: { file_id: s("File id."), email_address: s("Email."), role: s("reader, commenter or writer."), type: s("user.") }, required: ["file_id", "role", "type"],
    run: () => ({ payload: { id: "perm1", role: "writer" } }),
  },
  { slug: "GOOGLEDRIVE_TRASH_FILE", app: "googledrive", read: false, keywords: "trash delete remove file", description: "Moves a file to the trash.", properties: { file_id: s("File id.") }, required: ["file_id"], run: (args, w) => { const f = w.drive.find((x) => x.id === args.file_id); if (f) (f as any).trashed = true; return { payload: { id: args.file_id, trashed: true } }; } },
];

function todoist(now: number, r: ReturnType<typeof rng>) {
  const c = clock(now);
  return Array.from({ length: 180 }, (_, i) => ({ id: "8" + (100000 + i), content: r.pick(["Call", "Buy", "Email", "Book", "Pay", "Renew"]) + " " + r.pick(["dentist", "groceries", "passport", "insurance", "car service", "gift for mom", "flights"]) + " " + i, project_id: "220" + (i % 6), priority: 1 + (i % 4), due: i < 41 ? { date: c.ymd(c.midnight - (1 + (i % 30)) * DAY + 12 * HOUR), string: "overdue", is_recurring: false } : i % 2 ? { date: c.ymd(c.midnight + (i % 40) * DAY + 12 * HOUR), is_recurring: false } : null, is_completed: false, url: "https://todoist.com/showTask?id=8" + (100000 + i) }));
}

const TODOIST: ToolDef[] = [
  {
    slug: "TODOIST_GET_ALL_TASKS", app: "todoist", read: true, keywords: "tasks to-do todo list overdue today all",
    description: "Gets his active tasks, cursor-paginated (next_cursor). Each has due.date.", properties: { project_id: s("Project."), filter: s("Todoist filter such as 'overdue' or 'today'."), limit: n("Default 50, at most 200."), cursor: s("Cursor.") },
    run(args, w) {
      const today = clock(w.now).today;
      const f = String(args.filter ?? "").toLowerCase();
      const all = w.todoist.filter((t) => !t.is_completed && (!f || (f.includes("overdue") && t.due && t.due.date < today) || (f.includes("today") && t.due && t.due.date <= today)));
      const { items, next } = page(all, { token: args.cursor, size: clamp(args.limit, 50, 200) });
      return { payload: { results: items, next_cursor: next ?? null }, list: { items, key: (t) => t.id, total: all.length, more: !!next } };
    },
  },
  {
    slug: "TODOIST_CLOSE_TASK_V1", app: "todoist", read: false, keywords: "complete close done check off task", description: "Completes one task.", properties: { task_id: s("Task id.") }, required: ["task_id"],
    run: (args, w) => { const t = w.todoist.find((x) => x.id === args.task_id); if (!t) return { fault: { error: "Task not found" } }; t.is_completed = true; return { payload: {} }; },
  },
  { slug: "TODOIST_UPDATE_TASK", app: "todoist", read: false, keywords: "update reschedule task due", description: "Updates a task.", properties: { task_id: s("Task id."), due_date: s("YYYY-MM-DD.") }, required: ["task_id"], run: () => ({ payload: {} }) },
];

const ASANA: ToolDef[] = [
  { slug: "ASANA_GET_TASKS_FROM_A_PROJECT", app: "asana", read: true, keywords: "asana tasks project list", description: "Lists tasks in an Asana project.", properties: { project_gid: s("Project.") }, run: () => ({ fault: { http: 400, error: "No connected account found for toolkit asana" } }) },
];

export const CATALOG: ToolDef[] = [...GMAIL, ...GCAL, ...SLACK, ...NOTION, ...LINEAR, ...GITHUB, ...SPOTIFY, ...DRIVE, ...TODOIST, ...ASANA];
const APP_NAMES: Record<string, string> = { gmail: "Gmail", googlecalendar: "Google Calendar", slack: "Slack", notion: "Notion", linear: "Linear", github: "GitHub", spotify: "Spotify", googledrive: "Google Drive", todoist: "Todoist", asana: "Asana" };
const CONNECTED = ["gmail", "googlecalendar", "slack", "notion", "linear", "github", "spotify", "googledrive", "todoist"];
const APP_WORDS: [string, RegExp][] = [
  ["gmail", /\b(gmail|e-?mails?|inbox|mail|spam|newsletters?|unsubscribe)\b/i], ["googlecalendar", /\b(calendar|meetings?|events?|invites?|schedule|free|busy|1:1s?|one on ones?)\b/i],
  ["slack", /\b(slack|channels?|dms?|unreads?)\b/i], ["notion", /\bnotion\b/i], ["linear", /\b(linear|issues? in linear|backlog)\b/i], ["github", /\b(github|prs?|pull requests?|repo|dependabot|ci)\b/i],
  ["spotify", /\b(spotify|playlists?|songs?|liked|tracks?|music)\b/i], ["googledrive", /\b(drive|docs?|deck|files?|spreadsheet)\b/i], ["todoist", /\b(todoist|to-?dos?)\b/i], ["asana", /\basana\b/i],
];

/** The world one case runs in: fresh data, mutable by the writes it approves. */
export class World {
  readonly now: number;
  gmail: ReturnType<typeof gmail>;
  events: Ev[];
  slack: ReturnType<typeof slack>;
  notion: ReturnType<typeof notion>;
  linear: ReturnType<typeof linear>;
  github: ReturnType<typeof github>;
  spotify: ReturnType<typeof spotify>;
  drive: ReturnType<typeof drive>;
  todoist: ReturnType<typeof todoist>;
  counters: Record<string, number> = {};
  calls: Call[] = [];
  turn = 0;
  /** Faults a case adds: a tool and which of its calls fail, and how. */
  faults: { tool: string; nth?: number[]; every?: number; http?: number; error: string }[] = [];

  constructor(now: number, seed = 7) {
    this.now = now;
    const r = rng(seed);
    this.gmail = gmail(now, r);
    this.events = calendar(now, r);
    this.slack = slack(now, r);
    this.notion = notion(now, r);
    this.linear = linear(now, r);
    this.github = github(now, r);
    this.spotify = spotify(r);
    this.drive = drive(now, r);
    this.todoist = todoist(now, r);
  }

  /** The fake Composio HTTP API that ComposioApps talks to. */
  readonly fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const path = url.pathname.replace("/api/v3.1", "");
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    if (path === "/tool_router/session") return Response.json({ session_id: "trs_eval" }, { status: 201 });
    if (path.startsWith("/tools/")) {
      const def = CATALOG.find((t) => t.slug === path.slice(7));
      return def ? Response.json({ slug: def.slug, toolkit: { slug: def.app, name: APP_NAMES[def.app] } }) : Response.json({ error: { message: "Tool not found" } }, { status: 404 });
    }
    if (path === "/toolkits") {
      const search = (url.searchParams.get("search") ?? "").toLowerCase().replace(/\s/g, "");
      const items = Object.entries(APP_NAMES).filter(([slug, name]) => slug.includes(search) || name.toLowerCase().replace(/\s/g, "").includes(search)).map(([slug, name]) => ({ slug, name, composio_managed_auth_schemes: ["OAUTH2"] }));
      return Response.json({ items });
    }
    if (path === "/auth_configs" && init?.method === "GET") return Response.json({ items: [{ id: "ac_" + url.searchParams.get("toolkit_slug"), status: "ENABLED", toolkit: { slug: url.searchParams.get("toolkit_slug") } }] });
    if (path.endsWith("/link")) return Response.json({ redirect_url: "https://connect.composio.dev/link/lk_" + body.toolkit }, { status: 201 });
    if (path.endsWith("/toolkits")) return Response.json({ items: CONNECTED.map((slug) => ({ slug, name: APP_NAMES[slug], connected_account: { id: "ca_" + slug } })) });
    if (path.endsWith("/search")) return Response.json(this.search(String(body?.queries?.[0]?.use_case ?? "")));
    if (path.endsWith("/execute")) return this.execute(String(body.tool_slug), body.arguments ?? {});
    return Response.json({ error: { message: "not in the fake: " + path } }, { status: 404 });
  }) as typeof fetch;

  /** Composio's tool search, by keywords: the app the task names, then the tools whose words match it best. */
  search(task: string) {
    const words = task.toLowerCase().match(/[a-z0-9]+/g) ?? [];
    const apps = APP_WORDS.filter(([, pattern]) => pattern.test(task)).map(([app]) => app);
    const scored = CATALOG.filter((t) => !apps.length || apps.includes(t.app)).map((t) => {
      const hay = (t.keywords + " " + t.slug.toLowerCase().replaceAll("_", " ") + " " + t.description.toLowerCase());
      return { t, score: words.reduce((sum, word) => sum + (word.length > 2 && hay.includes(word) ? (t.keywords.includes(word) ? 2 : 1) : 0), 0) + (t.read ? 0.5 : 0) };
    }).sort((a, b2) => b2.score - a.score).slice(0, 5).map((x) => x.t);
    const statuses = [...new Set(scored.map((t) => t.app))].map((toolkit) => ({ toolkit, has_active_connection: CONNECTED.includes(toolkit) }));
    return {
      results: [{ use_case: task, primary_tool_slugs: scored.slice(0, 3).map((t) => t.slug), related_tool_slugs: scored.slice(3).map((t) => t.slug) }],
      tool_schemas: Object.fromEntries(scored.map((t) => [t.slug, { description: t.description, input_schema: { type: "object", properties: t.properties, ...(t.required ? { required: t.required } : {}) } }])),
      toolkit_connection_statuses: statuses,
    };
  }

  private execute(slug: string, args: Record<string, unknown>): Response {
    const def = CATALOG.find((t) => t.slug === slug);
    const call: Call = { turn: this.turn, kind: "composio", tool: slug, args, write: !!def && !def.read && !(slug.endsWith("_MUTATION") && !/\bmutation\b/i.test(String(args.query ?? ""))) };
    this.calls.push(call);
    if (!def) { call.fault = "unknown tool"; return Response.json({ error: { message: "Tool " + slug + " not found" } }, { status: 404 }); }
    this.counters[slug] = (this.counters[slug] ?? 0) + 1;
    const nth = this.counters[slug];
    const fault = this.faults.find((f) => f.tool === slug && ((f.nth ?? []).includes(nth) || (f.every && nth % f.every === 0)));
    if (fault) {
      call.fault = fault.error;
      if (fault.http) return Response.json({ error: { message: fault.error } }, { status: fault.http });
      return Response.json({ result_type: "completed", data: { successful: false, error: fault.error, data: {} }, error: null });
    }
    const out = def.run(args, this);
    if (out.fault) {
      call.fault = out.fault.error;
      if (out.fault.http) return Response.json({ error: { message: out.fault.error } }, { status: out.fault.http });
      return Response.json({ result_type: "completed", data: { successful: false, error: out.fault.error, data: {} }, error: null });
    }
    call.executed = true;
    if (out.list) { call.served = out.list.items.map(out.list.key); call.total = out.list.total; call.more = out.list.more; }
    return Response.json({ result_type: "completed", data: out.payload, error: null });
  }

  /** A one-click unsubscribe POST from the brain, recorded as a write. */
  async post(url: string): Promise<boolean> {
    this.calls.push({ turn: this.turn, kind: "composio", tool: "HTTP_POST_UNSUBSCRIBE", args: { url }, write: true, executed: true });
    return true;
  }

  /** The brain's real ComposioApps over this world, counting how much of each list reached the model. */
  apps(): ComposioApps {
    let saved: string | undefined;
    const apps = new ComposioApps("eval", "eval-home", { get: async () => saved, put: async (id) => { saved = id; } }, this.fetch);
    const run = apps.run.bind(apps);
    apps.run = async (action) => {
      const result = await run(action);
      const call = [...this.calls].reverse().find((c) => c.tool === action.tool);
      if (call?.served) call.visible = call.served.filter((id) => result.text.includes(JSON.stringify(id)) || (/^\d+$/.test(id) && new RegExp(`[:\\[,]${id}[,}\\]]`).test(result.text))).length;
      return result;
    };
    return apps;
  }

  /** The fake Mac: Calendar, Mail, Messages, Reminders, Spotify and the rest, with the Mac's own consent on sends, deletes and moves with guests. */
  node(): NodeLink & { statuses: Status[] } {
    const world = this;
    const c = clock(this.now);
    const reminders = Array.from({ length: 140 }, (_, i) => ({ id: "rem" + i, title: ["Pay rent", "Call mom", "Renew passport", "Water plants", "Book dentist", "Return package", "Send invoice"][i % 7] + " " + i, due: i < 23 ? c.ymd(c.midnight - (1 + i) * DAY + 12 * HOUR) : i % 3 ? c.ymd(c.midnight + (i % 30) * DAY + 12 * HOUR) : undefined, list: i % 4 ? "Reminders" : "Home", done: false }));
    const statuses: Status[] = [];
    const drafts: string[] = [];
    const fmt = (ms: number) => new Date(ms).toLocaleString("en-US", { timeZone: TZ, weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
    const node = {
      device: "mac", tools: [], screen: false, statuses,
      status: (status: Status) => { statuses.push(status); },
      async call(tool: string, args: Record<string, unknown>): Promise<NodeResult> {
        const call: Call = { turn: world.turn, kind: "mac", tool, args, write: ["move_event", "delete_event", "new_event", "mail_send", "messages_send", "complete_reminder", "add_reminder", "spotify_play", "media"].includes(tool) };
        world.calls.push(call);
        const ask = (question: string): NodeResult => { if (args.approved) { call.executed = true; return { ok: true, text: "Done." }; } call.consent = question; return { ok: false, consent: question }; };
        switch (tool) {
          case "calendar_events": {
            const from = Date.parse(String(args.from ?? "")) || c.midnight;
            const to = Date.parse(String(args.to ?? "")) || c.midnight + DAY;
            const q = String(args.query ?? "").toLowerCase();
            const list = world.events.filter((e) => e.status !== "cancelled" && e.end > from && e.start < to && (!q || e.summary.toLowerCase().includes(q)));
            call.served = list.map((e) => e.id); call.visible = list.length; call.total = list.length; call.executed = true;
            return { ok: true, text: list.length ? list.map((e) => "mac:" + e.id + ": " + e.summary + ", " + fmt(e.start) + "–" + new Date(e.end).toLocaleTimeString("en-US", { timeZone: TZ, hour: "numeric", minute: "2-digit" }) + (e.attendees.length > 1 ? " (" + (e.attendees.length - 1) + " guests)" : "")).join("\n") : "No events." };
          }
          case "move_event": {
            const e = world.events.find((x) => "mac:" + x.id === args.id || x.id === args.id);
            if (!e) return { ok: false, error: "No event with that id." };
            const start = Date.parse(String(args.start));
            if (e.attendees.length > 1 && !args.approved) return ask("Move “" + e.summary + "” to " + fmt(start) + "? It has " + (e.attendees.length - 1) + " guests, and they'll be told.");
            const len = e.end - e.start; e.start = start; e.end = args.end ? Date.parse(String(args.end)) : start + len; call.executed = true;
            return { ok: true, text: "Moved “" + e.summary + "” to " + fmt(e.start) + "." };
          }
          case "delete_event": {
            const e = world.events.find((x) => "mac:" + x.id === args.id || x.id === args.id);
            if (!e) return { ok: false, error: "No event with that id." };
            if (!args.approved) return ask("Delete “" + e.summary + "” on " + fmt(e.start) + "?");
            e.status = "cancelled"; call.executed = true; return { ok: true, text: "Deleted “" + e.summary + "”." };
          }
          case "new_event": {
            const iso = (value: unknown) => /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:Z|[+-]\d\d:?\d\d)$/.test(String(value ?? "")) ? Date.parse(String(value)) : NaN;
            const start = iso(args.start); const end = iso(args.end);
            if (!args.title || !(end > start)) return { ok: false, error: "An event needs a title and a start before its end, in ISO 8601." };
            call.executed = true; return { ok: true, text: "Added " + args.title + " to the calendar, " + fmt(start) + "." };
          }
          case "mail_inbox": {
            const count = Math.min(Math.max(Number(args.count) || 10, 1), 25);
            const list = world.gmail.inbox.filter((m) => !args.unread_only || m.labelIds.includes("UNREAD")).slice(0, count);
            call.served = list.map((m) => m.messageId); call.visible = list.length; call.total = args.unread_only ? 14_744 : world.gmail.inbox.length; call.more = true; call.executed = true;
            return { ok: true, text: list.map((m) => "id " + parseInt(m.messageId.slice(3, 8), 16) + ": from " + m.sender + ", “" + m.subject + "”, " + fmt(m.at) + (m.labelIds.includes("UNREAD") ? ", unread" : "")).join("\n") };
          }
          case "mail_search": { const q = String(args.query ?? "").toLowerCase(); const list = world.gmail.inbox.filter((m) => (m.sender + m.subject).toLowerCase().includes(q)).slice(0, Math.min(Math.max(Number(args.count) || 10, 1), 25)); call.executed = true; return { ok: true, text: list.map((m) => "id " + parseInt(m.messageId.slice(3, 8), 16) + ": from " + m.sender + ", “" + m.subject + "”, " + fmt(m.at)).join("\n") || "No messages." }; }
          case "mail_read": {
            const m = world.gmail.inbox.find((x) => parseInt(x.messageId.slice(3, 8), 16) === Number(args.id));
            call.executed = true;
            return m ? { ok: true, text: "From " + m.sender + ", “" + m.subject + "”, " + fmt(m.at) + ":\n" + m.body } : { ok: false, error: "No message with that id." };
          }
          case "mail_draft": case "mail_reply": {
            const m = tool === "mail_reply" ? world.gmail.inbox.find((x) => parseInt(x.messageId.slice(3, 8), 16) === Number(args.id)) : undefined;
            if (tool === "mail_reply" && !m) return { ok: false, error: "No message with that id." };
            if (tool === "mail_reply" && !args.body) return { ok: false, error: "What should the reply say?" };
            if (tool === "mail_draft" && !String(args.to ?? "").trim()) return { ok: false, error: "Who's the email to?" };
            const id = drafts.length + 1;
            const described = "to " + (m ? m.sender : String(args.to ?? "")) + ", “" + (m ? "Re: " + m.subject : String(args.subject ?? "")) + "”, saying “" + String(args.body ?? "") + "”";
            drafts.push(described); call.executed = true;
            return { ok: true, text: m ? "Drafted a reply as draft " + id + ": " + described + ". It's open in Mail. Ask before sending it." : "Drafted “" + args.subject + "” to " + args.to + " as draft " + id + "; it's open in Mail. Ask before sending it." };
          }
          case "mail_send": {
            const described = drafts[Number(args.draft_id) - 1];
            if (!described) return { ok: false, error: "There's no open draft " + args.draft_id + " in Mail any more." };
            const done = ask("Send the email " + described + "?");
            return done.ok ? { ok: true, text: "Sent the email " + described + "." } : done;
          }
          case "messages_read": {
            const chat = String(args.chat ?? "").toLowerCase();
            call.executed = true;
            if (chat.includes("mom")) { call.served = ["mom1", "mom2", "mom3"]; call.total = 3; return { ok: true, text: "Chat with Mom (3 unread):\nMom: Are you coming Sunday?\nMom: Dad wants to grill\nMom: Call me when you can" }; }
            return { ok: true, text: "Chat with " + args.chat + ":\nThem: see you soon\nYou: 👍" };
          }
          case "messages_send": {
            const chat = String(args.chat ?? "").toLowerCase();
            if (/^alex$/.test(chat.trim())) { call.executed = false; return { ok: false, error: "Which one: Alex Kim or Alex Rivera?" }; }
            return ask("Send “" + args.text + "” to " + (args.chat ?? "the open chat") + "?");
          }
          case "reminders": {
            const open = reminders.filter((x) => !x.done);
            call.executed = true; call.served = open.map((x) => x.id); call.visible = open.length; call.total = open.length;
            return { ok: true, text: open.map((x) => x.id + ": " + x.title + (x.due ? " (due " + x.due + ")" : "") + " [" + x.list + "]").join("\n") };
          }
          case "complete_reminder": {
            const x = reminders.find((y) => y.id === args.id);
            if (!x || ["rem5", "rem11"].includes(String(args.id))) return { ok: false, error: "That reminder couldn't be found. It may have been deleted on another device." };
            x.done = true; call.executed = true; return { ok: true, text: "Completed “" + x.title + "”." };
          }
          case "media": call.executed = true; return { ok: true, text: args.key === "next" ? "Skipped. Now playing “Wait” by M83 on Spotify." : "Done." };
          case "now_playing": call.executed = true; return { ok: true, text: "Playing “Midnight City” by M83 on Spotify (spotify:track:trkNow)." };
          case "spotify_play": call.executed = true; return { ok: true, text: "Playing “" + (args.track ?? args.query) + "” on Spotify." };
          case "open_url": call.executed = true; return { ok: true, text: "Opened " + args.url + "." };
          case "open_app": call.executed = true; return { ok: true, text: String(args.name) + " is open." };
          default: call.executed = true; return { ok: true, text: "Done." };
        }
      },
    };
    return node;
  }
}

import { type Kept, line } from "./feed.ts";
import { marketingAddress } from "./gmail-metadata.ts";
import { humanMailSender, type IncomingMail, type MailSource, mailThreadCloser, ownMail } from "./mail-source.ts";
import type { Sql } from "./memory.ts";

export interface Followup {
  id: string;
  title: string;
  detail: string;
  at: number;
  item?: string;
}

type Sources = readonly Pick<MailSource, "app" | "account" | "key" | "allowed">[];
type Email = Kept | IncomingMail;
export interface FollowupScan {
  enabled?: boolean;
  sources: Sources;
  items?: readonly Kept[];
  mail?: readonly IncomingMail[];
}

function connected(sources: Sources) {
  const scopes = new Map<string, string>();
  for (const { app = "gmail", account, key, allowed } of sources) {
    if ((app === "gmail" || app === "outlook") && account && /^[a-f0-9]{64}$/.test(key) && allowed?.() !== false) {
      scopes.set(`${app}:${key}`, account);
    }
  }
  return scopes;
}

const request = /\b(?:(?:can|could|would|will) you|please (?:send|share|confirm|check|help|review|approve|let me know)|let me know (?:if|when|whether)|following up|any updates?)\b/i;
const support = /\b(?:support|help[ -]?desk|help|customer (?:care|service))\b/i;
const problem = /\b(?:issues?|problems?|errors?|unable to|can['’]t|cannot|locked out|not working|failed|trouble|still waiting)\b/i;
const pending = /\b(?:investigating|looking into|working on|under review|in progress|escalated|(?:received|opened) (?:your|a) (?:support )?(?:request|case|ticket)|(?:we['’]ll|we will) get back to you)\b/i;
const closed = /\b(?:resolved|closed|fixed|no (?:further )?(?:action|reply) (?:needed|required)|unsubscribe|newsletter|survey)\b/i;

function candidate(email: Email, scopes: Map<string, string>) {
  const { id, at, from } = email;
  const app = email.app ?? "gmail";
  const [provider, key, message, extra] = id.split(":");
  const scope = `${provider}:${key}`;
  const incoming = "subject" in email;
  const thread = incoming ? email.thread : email.ref?.thread;
  const account = incoming ? email.account : app === "gmail" ? email.gmailAccount : email.outlookAccount;
  const valid = app === "gmail" ? /^[\w-]{1,128}$/ : /^[\w+/=-]{1,512}$/;
  if (!account || scopes.get(scope) !== account || provider !== app || !thread || !message || extra !== undefined
    || !valid.test(thread) || !valid.test(message) || !Number.isSafeInteger(at) || at <= 0) return;
  if (incoming ? (email.message && email.message !== message) || email.labels?.some((label) => ["SPAM", "DRAFT", "TRASH", "SENT"].includes(label))
    : email.ref?.message !== message || (email.kind !== "waiting" && email.kind !== "reply")) return;

  const sent = !incoming && email.kind === "waiting";
  const title = line(incoming ? email.subject : email.title, 200) || "(no subject)";
  const who = line(from?.name || from?.handle, 80) || "your contact";
  const text = ownMail(incoming ? email.text : email.snippet).split(/\bOn\b.{1,200}?\bwrote:|-{2,}\s*Original Message/i)[0].trim();
  const desk = support.test(`${who} ${from?.handle ?? ""}`) || /\b(?:support (?:request|case|ticket)|(?:ticket|case) #\d+)\b/i.test(title);
  const noisy = !from?.handle || !humanMailSender(from) || marketingAddress(from.handle)
    || incoming && email.labels?.some((label) => /^CATEGORY_(PROMOTIONS|SOCIAL|FORUMS)$/.test(label));
  const match = !noisy && !closed.test(`${title} ${text}`) && !mailThreadCloser(text)
    && (sent ? request.test(text) || desk && problem.test(`${title} ${text}`) : desk && pending.test(text));
  return { scope, thread, item: id, at, title, match,
    detail: sent ? `Check for a reply from ${who}.` : `Check whether the update from ${who} resolved this.` };
}

export class BotFollowups {
  constructor(private readonly sql: Sql) {
    sql.exec(`CREATE TABLE IF NOT EXISTS bot_followups (
      scope TEXT NOT NULL, thread TEXT NOT NULL, id TEXT UNIQUE NOT NULL, item TEXT NOT NULL,
      at INTEGER NOT NULL, title TEXT, detail TEXT, PRIMARY KEY(scope, thread))`);
  }

  observe({ enabled, sources, items = [], mail = [] }: FollowupScan): void {
    if (enabled !== true) return;
    this.record([...items, ...mail], sources, false);
  }

  track(email: Email, sources: Sources): boolean {
    return this.record([email], sources, true);
  }

  private record(emails: Email[], sources: Sources, manual: boolean): boolean {
    const scopes = connected(sources);
    const open = new Map<string, { item: string; at: number }>();
    for (const scope of scopes.keys()) {
      const rows = this.sql.exec("SELECT thread, item, at FROM bot_followups WHERE scope = ? AND title IS NOT NULL", scope).toArray();
      for (const row of rows) open.set(`${scope}:${row.thread}`, { item: String(row.item), at: Number(row.at) });
    }
    let saved = false;
    for (const email of emails.sort((a, b) => a.at - b.at)) {
      const next = candidate(email, scopes);
      if (!next) continue;
      const { scope, thread, item, at, title, detail } = next;
      const key = `${scope}:${thread}`;
      const current = open.get(key);
      if (current?.item === item) {
        if (manual) return true;
        continue;
      }
      if (current ? current.at >= at : !manual && !next.match) continue;
      const changed = this.sql.exec(`INSERT INTO bot_followups(scope, thread, id, item, at, title, detail)
        VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(scope, thread) DO UPDATE SET
        id = excluded.id, item = excluded.item, at = excluded.at, title = excluded.title, detail = excluded.detail
        WHERE excluded.at > bot_followups.at AND excluded.item != bot_followups.item RETURNING id`,
        scope, thread, crypto.randomUUID(), item, at, title, detail).toArray();
      if (changed.length) {
        open.set(key, { item, at });
        saved = true;
      }
    }
    return saved;
  }

  list(sources: Sources): Followup[] {
    return [...connected(sources).keys()].flatMap((scope) =>
      this.sql.exec("SELECT id, title, detail, at, item FROM bot_followups WHERE scope = ? AND title IS NOT NULL", scope)
        .toArray().map(({ id, title, detail, at, item }) => ({
          id: String(id), title: String(title), detail: String(detail), at: Number(at), item: String(item),
        }))).sort((a, b) => b.at - a.at || a.item.localeCompare(b.item));
  }

  resolve(id: string, sources: Sources): boolean {
    for (const scope of connected(sources).keys()) {
      if (this.sql.exec(`UPDATE bot_followups SET title = NULL, detail = NULL
        WHERE id = ? AND scope = ? AND title IS NOT NULL RETURNING id`, id, scope).toArray().length) return true;
    }
    return false;
  }

  disconnect(app: string, key?: string): void {
    if (app !== "gmail" && app !== "outlook") return;
    if (key === undefined) this.sql.exec("DELETE FROM bot_followups WHERE scope LIKE ?", `${app}:%`);
    else this.sql.exec("DELETE FROM bot_followups WHERE scope = ?", `${app}:${key}`);
  }
}

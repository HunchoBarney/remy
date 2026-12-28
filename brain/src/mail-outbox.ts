import { type ReplyPermit, REVIEW_REPLY } from "./gmail-review.ts";
import { Refusal } from "./calendar.ts";
import { sha256 } from "./homes.ts";
import { type MailCompose, type MailOut, SEND_HOLD_MAX_MS, SEND_HOLD_MS } from "./mail-contract.ts";
import { couldBeHome, FRAME_BYTES, jsonBytes, deliveryText } from "./mail-read.ts";
import type { Sql } from "./memory.ts";
import type { SavedReply } from "./saved-replies.ts";

/** A message that couldn't go out within this long of when it was due isn't sent later without him. */
export const LATE_MS = 3 * 60_000;
/** How long a sent message stays in the list, without its words, for Home to catch up. */
const SHOWN_MS = 10 * 60_000;
/** How long its key alone is remembered: longer than a Mac keeps words he hasn't sent (90 days), so one that went is never sent again from there. */
const REMEMBERED_MS = 100 * 24 * 60 * 60_000;
const LIVE = "state IN ('held', 'sending', 'sent', 'failed', 'unsure')";
/** How long what Home sent is kept: a press in Mail within `SHOWN_MS` can still be waiting this much later. */
const HOME_KEPT_MS = SHOWN_MS + SEND_HOLD_MAX_MS + 2 * LATE_MS;
/** How long after a reply from Mail one from Home in the same conversation is taken for a late press. */
const JUST_SENT_MS = 2 * 60_000;
const KEYS_MAX = 100;
const UNDONE = "undone";
const AMBIGUOUS = "Another send could match this copy. Check Sent in Gmail.";
const REVIEW = "Open the conversation and check Sent before sending this reply.";
const NO_ANSWER = "Gmail didn't say whether it sent";

type Receipt = { thread?: string; id?: string; at?: number; question?: string };
type SavedAttempt = { at: number; same: boolean };

export interface MailCourier {
  /** Sends it, once. */
  deliver(mail: MailCompose, approval?: ReplyPermit): Promise<Receipt | string | undefined>;
  evidence?(account: string, id: string): Promise<{ thread?: string; matches: (mail: MailCompose) => boolean } | undefined>;
  /** Looks for it in Gmail's Sent mail. With `asked`, a copy from before the last email he had by then was another reply. */
  mailbox?(account: string): Promise<string>;
  firstReply?(mail: MailCompose): Promise<boolean>;
  homeQuestion?(mail: MailCompose, since: number): Promise<string | undefined>;
  reviewedReply?(mail: MailCompose, pressed: number): Promise<boolean>;
  draftHistory?(mail: MailCompose): Promise<"retired" | "active" | undefined>;
  held?(mail: MailCompose): Promise<SavedAttempt | undefined>;
  sent(mail: MailCompose, since: number, asked?: number, eligible?: (thread: string | undefined, at: number) => Promise<boolean>): Promise<Receipt | "earlier" | undefined>;
  /** Gmail has it: whatever it was drafted as can go. */
  gone(mail: MailCompose): Promise<void>;
  /** Whether a send that failed may have gone through all the same. */
  unclear(error: unknown): boolean;
  reason(error: unknown): string;
  /** Anything in the list changed. `ended`: the key of the one that was just sent, failed or left unsure. */
  changed(ended?: string): void;
  /** Wake the brain at `due`, even if it sleeps before then. */
  wake(due: number): void;
}
type State = MailOut["state"] | "gone";

export interface HomeApproval {
  id: string;
  at: number;
  state: number | null;
  set(state: 2 | 3 | null): void;
}

export const homeReplyText = (text: string) => text.trim();

const savedRevision = (version?: number | string) => typeof version === "number" ? "v:" + version : null;

const homeReply = (mail: MailCompose) => ({ ...mail, text: homeReplyText(mail.text) });

export async function approvalHashes(account: string | undefined, thread: string, person: string, text: string) {
  const words = deliveryText(text);
  const scoped = (to: string) => JSON.stringify([account, thread, to, words]);
  return Promise.all([...new Set([scoped(person.toLowerCase()), scoped(person), text, words, words.replace(/\n/g, "\r\n")])].map(sha256));
}

export function approvalMarkers(sql: Sql, hashes: string[]): HomeApproval[] {
  const keys = hashes.flatMap((hash) => [hash, "2:" + hash, "3:" + hash]);
  return sql.exec(`SELECT item, at, text FROM feed_unsure WHERE item GLOB 'approval:*' AND text IN (${keys.map(() => "?").join(",")}) ORDER BY at DESC, rowid DESC`, ...keys).toArray().map((row) => {
    const [, id] = String(row.item).split(":");
    const parts = String(row.text).split(":");
    const hash = parts.pop()!;
    return {
      id, at: Number(row.at), state: Number(parts[0] ?? 1),
      set: (state) => {
        const key = "approval:" + id;
        if (state === null) sql.exec("DELETE FROM feed_unsure WHERE item = ? AND at = ?", key, Number(row.at));
        else sql.exec("UPDATE feed_unsure SET text = ? WHERE item = ? AND at = ?", state + ":" + hash, key, Number(row.at));
      },
    };
  });
}

export function resolveApproval(text: string, read: () => HomeApproval[], id?: string, at?: number) {
  const rows = read().sort((a, b) => b.at - a.at);
  const own = rows.find((row) => id ? row.id === id : row.state != null && (at === undefined || row.at === at));
  if (!own) return;
  const confirmed = own.state == null;
  const prior = own.state === 3 || rows.some((row) => row !== own && row.state == null);
  return {
    at: own.at, text, confirmed, after: !confirmed && prior ? own.at + 1 : 0,
    disputed: () => !confirmed && read().some((row) => row.id === own.id ? row.state === 2 : row.state != null || row.at >= own.at),
    remember: () => {
      if (rows.some((row) => row !== own && row.state != null)) own.set(2);
      else if (prior) own.set(3);
    },
    confirm: () => {
      if (!confirmed) for (const row of read()) if (row.state != null) row.set(row.id === own.id ? null : 2);
    },
  };
}


/**
 * Messages he pressed Send on, from then until Gmail has them. Each is stored before anything else happens, so a
 * restart never loses one, and marked before its one call to Gmail, so nothing ever sends one twice on its own.
 */
export class MailOutbox {
  private readonly working = new Set<string>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Conversations Home is sending a reply in, until Gmail answers. */
  private readonly approvals = new Map<string, ReplyPermit>();
  private readonly fresh = new Set<string>();

  private release(key: string) {
    this.approvals.get(key)?.release();
    this.approvals.delete(key);
    this.fresh.delete(key);
  }

  private readonly fromHome = new Set<string>();

  constructor(private readonly sql: Sql, private readonly courier: MailCourier, private readonly now = () => Date.now(), private readonly recheckMs = 3000) {
    sql.exec(`CREATE TABLE IF NOT EXISTS mail_outbox (key TEXT PRIMARY KEY, account TEXT NOT NULL, state TEXT NOT NULL, at INTEGER NOT NULL,
      due INTEGER, tried INTEGER, mail TEXT, thread TEXT, error TEXT)`);
    sql.exec("CREATE INDEX IF NOT EXISTS mail_outbox_state ON mail_outbox (state, at)");
    sql.exec("CREATE TABLE IF NOT EXISTS mail_from_home (id TEXT PRIMARY KEY, account TEXT NOT NULL, thread TEXT NOT NULL, person TEXT NOT NULL, text TEXT NOT NULL, draft TEXT, at INTEGER NOT NULL, key TEXT, asked INTEGER)");
    // Unsure from the start, so one the brain was restarted in the middle of stays so.
    if (!sql.exec("SELECT 1 FROM pragma_table_info('mail_from_home') WHERE name = 'unsure'").toArray().length) sql.exec("ALTER TABLE mail_from_home ADD COLUMN unsure INTEGER");
    if (!sql.exec("SELECT 1 FROM pragma_table_info('mail_from_home') WHERE name = 'version'").toArray().length) sql.exec("ALTER TABLE mail_from_home ADD COLUMN version INTEGER");
    if (!sql.exec("SELECT 1 FROM pragma_table_info('mail_from_home') WHERE name = 'revision'").toArray().length) sql.exec("ALTER TABLE mail_from_home ADD COLUMN revision TEXT");
  }

  private rows(where = LIVE, ...values: string[]) {
    return this.sql.exec(`SELECT key, account, state, at, due, tried, mail, thread, error FROM mail_outbox WHERE ${where} ORDER BY at DESC`, ...values).toArray().map((row) => ({
      key: String(row.key), account: String(row.account), state: row.state === "failed" && row.due != null && this.approvals.has(String(row.key)) ? "held" as const : String(row.state) as State, at: Number(row.at),
      due: row.due == null ? undefined : Number(row.due), tried: row.tried == null ? undefined : Number(row.tried),
      mail: row.mail == null ? undefined : JSON.parse(String(row.mail)) as MailCompose, thread: row.thread == null ? undefined : String(row.thread), error: row.error == null ? undefined : String(row.error),
    }));
  }

  updated(mail: MailCompose): void {
    this.sql.exec("UPDATE mail_outbox SET mail = ? WHERE key = ? AND state = 'sending'", JSON.stringify(mail), mail.key);
  }

  private row(key: string) { return this.rows("key = ?", key)[0]; }

  /** Which of these keys are used up: their message went or was dealt with, so there's nothing left to send. One he took back isn't: its words are still his. */
  spent(keys: unknown): string[] {
    return Array.isArray(keys) ? keys.slice(0, KEYS_MAX).filter((key) => {
      const row = typeof key === "string" ? this.row(key) : undefined;
      return row?.state === "gone" && row.error !== UNDONE;
    }) : [];
  }

  /** Everything in it, newest first. What he wrote is left out of the older ones, marked `more`, when all of it is too big for one answer. */
  items(undo?: MailCompose): MailOut[] {
    const items = this.whole();
    let left = FRAME_BYTES - jsonBytes(items.map(({ compose: _, ...item }) => item));
    return items.map(({ compose, ...item }) => {
      if (!compose) return item;
      if (undo && item.state === "held" && item.key === undo.key && compose.account === undo.account && compose.thread === undo.thread
        && compose.draft === undo.draft && compose.opened === undo.opened && compose.base === undo.base
        && compose.opened_people === undefined && compose.opened_cc === undefined) {
        compose = { ...compose, opened_people: { to: undo.to, bcc: [] }, opened_cc: [] };
      }
      left -= jsonBytes(compose);
      return left > 0 ? { ...item, compose } : { ...item, more: true };
    });
  }

  /** One of them, with what he wrote. */
  item(key: string): MailOut {
    const found = this.whole().find((item) => item.key === key);
    if (!found) throw new Refusal("That message isn't waiting any more");
    return found;
  }

  /** Where a reply of his in this conversation is: one Gmail doesn't have for sure, or one it just got since the email from `asked`. */
  replying(account: string, thread: string, asked: number): MailOut["state"] | "home" | undefined {
    if (this.fromHome.has(`${account}:${thread}`)) return "home";
    const states = this.rows().flatMap((row) => row.account === account && row.mail?.thread === thread && !row.mail.forward && row.state !== "gone"
      && row.error !== REVIEW && (row.state !== "sent" || (row.tried !== undefined && row.at > Math.max(asked, this.now() - JUST_SENT_MS))) ? [row.state] : []);
    return states.find((state) => state !== "sent") ?? states[0];
  }

  /** Home is sending a reply in this conversation, bound to the saved revision if there is one, so nothing else can until it's settled. Call the answer then, with whether Gmail refused it, or didn't say. */
  sendingFromHome(account: string, thread: string, person: string, text: string, revision?: number | string, id: string = crypto.randomUUID(), markers: () => HomeApproval[] = () => [], at = this.now(), used?: SavedReply): (refused: boolean, unsure?: boolean) => void {
    const key = `${account}:${thread}`;
    const mail = { key: "", account, thread, to: [person], subject: "", text };
    this.sql.exec("INSERT INTO mail_from_home (id, account, thread, person, text, draft, at, unsure, version, revision) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", id, account, thread, person.toLowerCase(), text, used?.draft ?? savedRevision(revision), at, 1, used?.version ?? null, used?.revisions?.[0]?.id ?? null);
    this.homeAttempt(mail, markers, id)?.remember();
    this.fromHome.add(key);
    return (refused, unsure = false) => {
      this.fromHome.delete(key);
      if (refused) this.sql.exec("DELETE FROM mail_from_home WHERE id = ?", id);
      else if (!unsure) this.homeAttempt(mail, markers, id)?.confirm();
    };
  }

  hasApproval(id: string) {
    return !!this.sql.exec("SELECT 1 FROM mail_from_home WHERE id = ?", id).toArray().length;
  }

  private homeRows(mail: MailCompose, markers: () => HomeApproval[]) {
    const rows = this.sql.exec("SELECT id, at, text, unsure FROM mail_from_home WHERE key IS NULL AND account = ? AND thread = ? AND person = ? ORDER BY at DESC, rowid DESC", mail.account, mail.thread!, mail.to[0].toLowerCase()).toArray();
    return [...markers(), ...rows.filter((row) => deliveryText(String(row.text)) === deliveryText(mail.text)).map(({ id, at, unsure }): HomeApproval => ({
      id: String(id), at: Number(at), state: unsure == null ? null : Number(unsure),
      set: (state) => {
        this.sql.exec("UPDATE mail_from_home SET id = ?, unsure = ? WHERE id = ? AND unsure IS NOT NULL", state === null ? crypto.randomUUID() : String(id), state, String(id));
      },
    }))];
  }

  private priorMail(mail: MailCompose, since: number, thread = mail.thread) {
    return this.sql.exec(`SELECT 1 FROM mail_outbox WHERE account = ? AND key != ? AND state IN ('sent', 'gone')
      AND tried IS NOT NULL AND tried <= ? AND at >= ? AND (thread IS NULL OR ? IS NULL OR thread IS ?) LIMIT 1`,
      mail.account, mail.key, since, Math.floor(since / 1000) * 1000, thread ?? null, thread ?? null).toArray().length > 0;
  }

  private unattributed(account: string, since: number, through: number) {
    return this.sql.exec(`SELECT 1 FROM mail_outbox WHERE account = ? AND state IN ('sent', 'gone') AND error = ?
      AND at >= ? AND tried <= ? LIMIT 1`, account, AMBIGUOUS, since, through).toArray().length > 0;
  }

  homeAttempt(mail: MailCompose, markers: () => HomeApproval[], id?: string, at?: number) {
    const read = () => this.homeRows(mail, markers);
    const attempt = resolveApproval(mail.text, read, id, at);
    return attempt && {
      ...attempt,
      after: !attempt.confirmed && this.priorMail(mail, attempt.at) ? attempt.at + 1 : attempt.after,
      disputed: (through?: number) => attempt.disputed() || (!attempt.confirmed && (
        (through !== undefined && this.unattributed(mail.account, attempt.at, through))
        || this.pending(mail).some(({ mail: other }) => other && this.possible(mail, other))
      )),
      confirm: () => {
        if (!attempt.confirmed) this.markCompeting(mail);
        attempt.confirm();
      },
    };
  }


  private homeMail(row: Record<string, unknown>): MailCompose {
    return { key: "", account: String(row.account), thread: String(row.thread), to: [String(row.person)], text: String(row.text), subject: "" };
  }

  unsureFromHome(account: string, thread: string, person: string, text: string) {
    return this.homeAttempt({ key: "", account, thread, to: [person], subject: "", text }, () => []);
  }

  /** Home sent what he had open in Mail as this message, so there's nothing left of it to send. */
  spend(key: string, account: string): void {
    if (!this.row(key)) this.sql.exec("INSERT INTO mail_outbox (key, account, state, at) VALUES (?, ?, 'gone', ?)", key, account, this.now());
  }

  /** Whether this message, or the reply from Home it may be again, is settled here when he presses Send. */
  knows(mail: MailCompose): boolean {
    return Boolean(this.row(mail.key) ?? this.homeSent(mail, this.now()));
  }

  /** The reply from Home a message he pressed Send on at `pressed` may be again: when it went, and by when an email it answers had come. That's when Home sent the same saved revision, or else when he first pressed this one. */
  private homeSent(mail: MailCompose, pressed: number, markers?: HomeApproval[]): { at: number; asked: number; draft?: "saved" | "none" } | undefined {
    if (!mail.thread || mail.forward || mail.to.length !== 1 || mail.cc?.length || mail.bcc?.length || mail.files?.length || mail.draft_files) return undefined;
    const revision = savedRevision(mail.base);
    const rows = this.sql.exec(`SELECT at, draft, asked, key, version, revision, unsure FROM mail_from_home WHERE key = ? OR (key IS NULL AND account = ? AND thread = ? AND person = ? AND replace(text, char(13) || char(10), char(10)) = ? AND (at > ? OR unsure IS NOT NULL))
      ORDER BY key IS NULL, (revision IS NOT NULL AND revision IS ? AND draft IS ?) DESC, (draft IS NOT NULL AND draft IS ?) DESC, at DESC, rowid DESC LIMIT 2`, mail.key, mail.account, mail.thread, mail.to[0].toLowerCase(), deliveryText(homeReplyText(mail.text)), pressed - SHOWN_MS, mail.opened ?? null, mail.draft ?? null, revision).toArray();
    const row = rows[0];
    const marker = markers?.find((one) => one.state != null || one.at > pressed - SHOWN_MS);
    const draft = rows.some((one) => one.draft != null) ? "saved" : rows.length === 1 && row.key == null && !marker ? "none" : undefined;
    if (marker && (!row || (row.key == null && marker.at > Number(row.at)))) return { at: marker.at, asked: pressed, draft };
    if (!row) return undefined;
    const at = Number(row.at);
    const exact = !!mail.opened && row.revision === mail.opened && row.draft === mail.draft && (mail.base === row.version || (mail.base === undefined && !row.unsure));
    return { at, draft, asked: row.asked != null ? Number(row.asked) : exact || (revision && row.draft === revision && row.revision == null) ? at : pressed };
  }

  /** Whether another message he pressed Send on will take this draft with it. */
  claims(account: string, draft: string, key: string): boolean {
    return this.rows().some((row) => row.account === account && row.key !== key && row.mail?.draft === draft && row.state !== "sent" && row.error !== REVIEW);
  }

  approved(account: string, draft: string, key?: string): boolean {
    return this.rows().some((row) => row.account === account && (row.state === "held" || row.state === "sending")
      && (row.key === key || row.mail?.draft === draft));
  }

  private whole(): MailOut[] {
    this.prune();
    return this.rows().flatMap(({ key, account, state, at, due, mail, thread, error }): MailOut[] => state === "gone" || !mail ? [] : [{
      key, account, state, to: mail.to, subject: mail.subject, at, ...(thread ?? mail.thread ? { thread: thread ?? mail.thread } : {}), ...(state === "held" && due ? { due } : {}),
      ...(error && state !== "sent" && state !== "held" ? { error } : {}), ...(state === "held" || state === "failed" || state === "unsure" ? { compose: mail } : {}),
    }]);
  }

  private prune(): void {
    this.sql.exec("UPDATE mail_outbox SET state = 'gone', mail = NULL, thread = NULL WHERE state = 'sent' AND at < ?", this.now() - SHOWN_MS);
    this.sql.exec("DELETE FROM mail_outbox WHERE state = 'gone' AND at < ?", this.now() - REMEMBERED_MS);
    this.sql.exec("DELETE FROM mail_from_home WHERE (at < ? OR (at < ? AND unsure IS NULL)) AND (key IS NULL OR key NOT IN (SELECT key FROM mail_outbox WHERE state NOT IN ('sent', 'gone')))", this.now() - REMEMBERED_MS, this.now() - HOME_KEPT_MS);
  }

  /** Takes a message to send once Undo has passed. The same key again is the same message, unless he's trying one that failed again. */
  hold(mail: MailCompose, hold: unknown = SEND_HOLD_MS, approval?: ReplyPermit): void {
    const before = this.row(mail.key);
    if (before && (this.working.has(mail.key) || (before.state === "unsure" && before.error === AMBIGUOUS) || (before.state !== "failed" && before.state !== "unsure"))) {
      approval?.release();
      return;
    }
    const now = this.now();
    if (mail.thread && !mail.forward && this.fromHome.has(`${mail.account}:${mail.thread}`)) throw new Refusal("Your reply from Home is already on its way");
    const previous = before?.mail;
    if (previous?.updated_from) {
      const approval = (one: MailCompose) => JSON.stringify([one.account, one.thread, one.draft, one.base, one.opened, one.draft_files, one.opened_kept,
        one.shown, one.seen, one.subject, one.text, one.signed, one.to, one.cc, one.bcc, one.opened_people, one.opened_cc]);
      if (approval(previous) !== approval(mail)) throw new Refusal("Open this draft again before sending.");
      mail = previous;
    }
    if (previous?.shown && !mail.shown && !mail.seen && previous.account === mail.account && previous.thread === mail.thread && !mail.forward)
      mail = { ...mail, shown: previous.shown };
    if (previous && (mail.draft !== previous.draft || mail.base !== previous.base || mail.opened !== previous.opened))
      this.sql.exec("UPDATE mail_from_home SET asked = ? WHERE key = ?", now, mail.key);
    const recheck = before?.state === "unsure";
    const due = recheck ? now : now + Math.min(SEND_HOLD_MAX_MS, Math.max(0, typeof hold === "number" && Number.isFinite(hold) ? hold : SEND_HOLD_MS));
    if (recheck) {
      approval?.release();
      this.sql.exec("UPDATE mail_outbox SET state = 'sending', error = NULL WHERE key = ?", mail.key);
    } else {
      approval?.current();
      this.sql.exec("INSERT OR REPLACE INTO mail_outbox (key, account, state, at, due, mail, error) VALUES (?, ?, ?, ?, ?, ?, ?)",
        mail.key, mail.account, approval ? "failed" : "held", now, due, JSON.stringify(mail), approval ? REVIEW_REPLY : null);
      if (approval) this.approvals.set(mail.key, approval);
      else if (mail.thread && !mail.forward) this.fresh.add(mail.key);
    }
    this.courier.changed();
    this.start(mail.key, due);
    this.courier.wake(due);
  }

  sendingDraft(mail: MailCompose): void {
    this.sql.exec("UPDATE mail_outbox SET mail = ? WHERE key = ? AND state = 'sending'", JSON.stringify(mail), mail.key);
  }

  /** Sends one he already said yes to and waits for the outcome; undefined when its mailbox was removed meanwhile. The same key never sends twice, not even after an unclear answer: that takes a new yes. */
  async sendNow(mail: MailCompose): Promise<MailOut | undefined> {
    const before = this.row(mail.key);
    if (!before || before.state === "unsure") this.hold(mail, 0);
    await this.run();
    while (this.working.has(mail.key)) await new Promise((resolve) => setTimeout(resolve, 100));
    return this.items().find((item) => item.key === mail.key);
  }

  private pending(mail: MailCompose) {
    return this.rows("account = ? AND key != ? AND tried IS NOT NULL AND state IN ('sending', 'unsure')", mail.account, mail.key);
  }

  private markCompeting(mail: MailCompose, matches?: (other: MailCompose) => boolean): void {
    for (const { key, mail: other } of this.pending(mail)) {
      if (!other || !(matches ? matches(other) : this.possible(mail, other))) continue;
      this.sql.exec("UPDATE mail_outbox SET error = ? WHERE key = ?", AMBIGUOUS, key);
    }
  }

  private possible(mail: MailCompose, other: MailCompose) {
    if (mail.forward || other.forward) return true;
    if (mail.thread && other.thread && mail.thread !== other.thread) return false;
    if (deliveryText(mail.text) !== deliveryText(other.text)) return false;
    if (!!(mail.draft_files || mail.files?.length) !== !!(other.draft_files || other.files?.length)) return false;
    return mail.to.some((to) => other.to.some((person) => person.toLowerCase() === to.toLowerCase()));
  }

  private async markers(mail: MailCompose, thread: string, scoped = false) {
    if (!this.courier.mailbox || !this.sql.exec("SELECT 1 FROM sqlite_master WHERE name = 'feed_unsure'").toArray().length) return () => [];
    const hashes = await approvalHashes(await this.courier.mailbox(mail.account), thread, mail.to[0], mail.text);
    return () => approvalMarkers(this.sql, scoped ? [hashes[0]] : hashes);
  }

  private async eligible(mail: MailCompose, since: number, thread: string | undefined, at: number) {
    if (at <= since && this.priorMail(mail, since, thread)) return false;
    if (!thread || !couldBeHome(mail)) return true;
    if (at <= since && this.now() - at > HOME_KEPT_MS) return false;
    const rows = this.homeRows({ ...mail, thread }, await this.markers(mail, thread));
    return !rows.some((row) => row.state != null || row.at >= since || at <= since);
  }

  private nextDispatch(mail: MailCompose, since: number) {
    const next = this.sql.exec(`SELECT MIN(tried) AS next FROM mail_outbox WHERE account = ? AND tried >= ?
      AND state IN ('sent', 'gone') AND (thread IS NULL OR thread = ?)`, mail.account, since, mail.thread!).toArray()[0]?.next;
    return next == null ? undefined : Number(next);
  }

  private async lookup(mail: MailCompose, since: number, asked?: number) {
    if (asked !== undefined) {
      mail = homeReply(mail);
      const next = this.nextDispatch(mail, since);
      if (next !== undefined) {
        const rows = this.homeRows(mail, await this.markers(mail, mail.thread!));
        const question = !rows.length && await this.courier.homeQuestion?.(mail, since);
        if (question || (rows.some((one) => one.at === since && one.state == null) && rows.every((one) => one.state == null))) {
          return this.courier.sent(mail, since, asked, async (_, at) => (at % 1000 ? at : at + 999) < next);
        }
      }
      return this.courier.sent(mail, since, asked);
    }
    return this.courier.sent(mail, since, asked, (thread, at) => this.eligible(mail, since, thread, at));
  }

  private async acceptCopy(mail: MailCompose, { thread, id, at, question }: Receipt): Promise<boolean> {
    const row = this.row(mail.key);
    if (!row || row.state === "gone" || row.error === AMBIGUOUS) return false;
    const home = row.tried === undefined && this.homeSent(mail, row.at);
    if (home) mail = homeReply(mail);
    const markers = home && thread ? await this.markers(mail, thread) : undefined;
    const held = home && markers ? await this.courier.held?.(mail) : undefined;
    if (row.tried !== undefined && at && !await this.eligible(mail, row.tried, thread, at)) return false;
    const matches = id && this.pending(mail).length ? (await this.courier.evidence?.(mail.account, id).catch(() => undefined))?.matches : undefined;
    const original = home && question && await this.courier.homeQuestion?.(mail, home.at) === question;
    const current = this.row(mail.key);
    if (current?.state !== row.state || current.error === AMBIGUOUS) return false;
    if (this.pending(mail).some(({ mail: other }) => other && (matches ? matches(other) : this.possible(mail, other)))) return false;
    if (home && markers) {
      const attempt = this.homeAttempt({ ...mail, key: "" }, markers, undefined, home.at);
      if (!attempt) {
        const next = this.nextDispatch(mail, home.at);
        if (next !== undefined && (!at || (at % 1000 ? at : at + 999) >= next)) return false;
        const rows = this.homeRows(mail, markers);
        if (!rows.length && (held?.at === home.at || original)) return !this.priorMail(mail, home.at) && !this.unattributed(mail.account, home.at, at ?? home.at);
        return rows.some((one) => one.at === home.at && one.state == null);
      }
      if (attempt.disputed(at && at % 1000 ? at : (at ?? 0) + 999) || (at ?? 0) < attempt.after) return false;
      attempt.confirm();
    }
    return true;
  }

  async check(key: string): Promise<boolean> {
    const row = this.row(key);
    if (row?.state !== "unsure" || !row.mail || this.working.has(key)) return false;
    const mail = row.mail;
    const home = row.tried === undefined ? this.homeSent(mail, row.at) : undefined;
    let checked = false;
    await this.hands(key, async () => {
      const read = await this.lookup(mail, row.tried ?? home?.at ?? row.at, home?.asked).then((copy) => ({ copy }), () => undefined);
      if (!read) return;
      const { copy } = read;
      checked = true;
      if (copy && copy !== "earlier" && await this.acceptCopy(mail, copy) && this.row(key)?.state === "unsure") await this.sent(mail, copy);
    });
    return checked;
  }

  private start(key: string, due: number): void {
    clearTimeout(this.timers.get(key));
    this.timers.set(key, setTimeout(() => { this.timers.delete(key); this.run().catch((error) => console.error(JSON.stringify({ event: "mail_outbox_failed", error: error instanceof Error ? error.name : "error" }))); }, Math.max(0, due - this.now())));
  }

  /** Takes a message back before it goes. Its key is spent, so a late copy of the Send can't bring it back. */
  undo(key: string): void {
    const row = this.row(key);
    if (row?.state !== "held" || this.working.has(key)) throw new Refusal(row && ["held", "sending", "sent"].includes(row.state) ? "It already went" : "There's nothing to undo");
    clearTimeout(this.timers.get(key));
    this.timers.delete(key);
    this.forget(key, UNDONE);
  }

  /** He has dealt with one that failed or that nobody is sure about. */
  clear(key: string): void {
    const row = this.row(key);
    if (row?.state === "unsure" && row.mail) {
      const mail = row.mail;
      if (row.tried !== undefined) this.markCompeting(mail);
      const reply = row.tried !== undefined && couldBeHome(mail);
      return this.forget(key, reply ? AMBIGUOUS : undefined);
    }
    if (row?.state === "failed" || row?.state === "sent") this.forget(key, row.error === AMBIGUOUS ? AMBIGUOUS : undefined);
  }

  private forget(key: string, why?: string): void {
    this.release(key);
    this.sql.exec("UPDATE mail_outbox SET state = 'gone', mail = NULL, thread = NULL, error = ?, at = ? WHERE key = ?", why ?? null, this.now(), key);
    this.courier.changed();
  }

  /** A mailbox was removed: nothing goes out from it, and its words are deleted. */
  drop(account: string): void {
    for (const row of this.rows("account = ?", account)) this.release(row.key);
    this.sql.exec("UPDATE mail_outbox SET state = 'gone', mail = NULL, thread = NULL, error = NULL, at = ? WHERE account = ? AND state != 'gone'", this.now(), account);
    this.sql.exec("DELETE FROM mail_from_home WHERE account = ?", account);
    this.courier.changed();
  }

  /** Gmail was disconnected: what Home sent is deleted for every mailbox, also one nothing else here knows of. */
  dropFromHome(): void {
    this.sql.exec("DELETE FROM mail_from_home");
  }

  /** When the brain has to be awake for one next. */
  next(): number | undefined {
    this.prune();
    const due = this.rows().flatMap((row) => this.working.has(row.key) ? [] : row.state === "held" ? [row.due ?? 0] : row.state === "sending" ? [0] : []);
    return due.length ? Math.max(Math.min(...due), this.now()) : undefined;
  }

  /** Sends every message whose Undo has passed, and settles any the brain was restarted in the middle of. */
  async run(): Promise<void> {
    const now = this.now();
    await Promise.all(this.rows().map(async (row) => {
      if (!row.mail || this.working.has(row.key)) return;
      if (row.state === "sending" || (row.state === "held" && row.tried !== undefined)) {
        const home = row.tried === undefined ? this.homeSent(row.mail, row.at) : undefined;
        return this.hands(row.key, () => this.settle(row.mail!, row.tried ?? home?.at ?? row.at, home?.asked));
      }
      if (row.state !== "held") return;
      // A timer can fire a millisecond early, and a restarted brain has none.
      if ((row.due ?? 0) > now) return this.start(row.key, row.due!);
      if (now - (row.due ?? 0) > LATE_MS) return this.set(row.key, "failed", "It wasn't sent in time");
      if (row.mail.thread && !row.mail.forward && !this.approvals.has(row.key) && !this.fresh.has(row.key)) return this.set(row.key, "failed", REVIEW_REPLY);
      return this.hands(row.key, () => this.send(row.mail!, row.at).finally(() => this.release(row.key)));
    }));
  }

  private async hands(key: string, work: () => Promise<void>): Promise<void> {
    this.working.add(key);
    try { await work(); } finally { this.working.delete(key); }
  }

  private async send(mail: MailCompose, pressed: number): Promise<void> {
    let markers: (() => HomeApproval[]) | undefined;
    const unreviewed = mail.thread && !mail.shown && !mail.seen && couldBeHome(mail);
    let history: "retired" | "active" | undefined;
    let held: SavedAttempt | undefined;
    if (mail.thread && couldBeHome(mail)) {
      try {
        markers = await this.markers(homeReply(mail), mail.thread, true);
        if (unreviewed) history = await this.courier.draftHistory?.(mail);
        held = await this.courier.held?.(homeReply(mail));
      } catch (error) {
        return this.set(mail.key, "failed", this.courier.reason(error));
      }
      if (this.row(mail.key)?.state !== "held") return;
    }
    const home = this.homeSent(mail, pressed, markers?.()) ?? (held && { at: held.at, asked: pressed, draft: undefined });
    const retired = history === "retired";
    const original = unreviewed && home && (retired || (held?.same && held.at === home.at));
    const saved = mail.draft || mail.base !== undefined || held || history || home?.draft === "saved";
    if (unreviewed && saved && !original && !(home?.draft === "none" && !held)) {
      const first = !home && !retired && await this.courier.firstReply?.(homeReply(mail)).catch(() => false);
      if (this.row(mail.key)?.state !== "held") return;
      if (!first) return this.set(mail.key, "failed", REVIEW);
    }
    if (!home && markers && !unreviewed && this.courier.reviewedReply) {
      const clear = await this.courier.reviewedReply(homeReply(mail), pressed).catch(() => false);
      if (this.row(mail.key)?.state !== "held") return;
      if (!clear) return this.set(mail.key, "unsure", AMBIGUOUS);
    }
    if (home) {
      if (original) home.asked = home.at;
      const copy = await this.courier.sent(homeReply(mail), home.at, home.asked).catch(() => undefined);
      if (this.row(mail.key)?.state !== "held") return;
      if (copy !== "earlier" || original) {
        this.sql.exec(`INSERT INTO mail_from_home (id, account, thread, person, text, at, key, asked)
          SELECT ?, ?, ?, '', '', ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM mail_from_home WHERE key = ?)`,
          crypto.randomUUID(), mail.account, mail.thread!, home.at, mail.key, home.asked, mail.key);
        if (!copy || copy === "earlier" || !await this.acceptCopy(mail, copy).catch(() => false)) return this.set(mail.key, "unsure", NO_ANSWER);
        if (this.row(mail.key)?.state !== "held") return;
        this.sql.exec("UPDATE mail_outbox SET state = 'sending' WHERE key = ?", mail.key);
        return this.sent(mail, copy);
      }
    }
    const started = this.now();
    this.sql.exec("UPDATE mail_outbox SET state = 'sending', tried = ? WHERE key = ?", started, mail.key);
    this.courier.changed();
    let receipt: Receipt | string | undefined;
    try {
      receipt = await this.courier.deliver(mail, this.approvals.get(mail.key));
    } catch (error) {
      return this.courier.unclear(error) ? this.settle(mail, started) : this.set(mail.key, "failed", this.courier.reason(error));
    }
    await this.sent(mail, typeof receipt === "string" ? { thread: receipt } : receipt);
  }

  /** Nobody confirmed it: look in Sent, twice, since Gmail can still be filing it. Only finding it proves it went. */
  private async settle(mail: MailCompose, since: number, asked?: number): Promise<void> {
    for (let i = 0; i < 2; i++) {
      if (i) await new Promise((resolve) => setTimeout(resolve, this.recheckMs));
      const copy = await this.lookup(mail, since, asked).catch(() => undefined);
      if (copy && copy !== "earlier" && await this.acceptCopy(mail, copy).catch(() => false)) return this.sent(mail, copy);
    }
    this.set(mail.key, "unsure", this.row(mail.key)?.error === AMBIGUOUS ? AMBIGUOUS : NO_ANSWER);
  }

  private async sent(mail: MailCompose, { thread, id }: Receipt = {}): Promise<void> {
    const reply = couldBeHome(mail);
    const detail = () => id ? this.courier.evidence?.(mail.account, id).catch(() => undefined) : undefined;
    const resolveThread = !thread && reply;
    let evidence = resolveThread ? await detail() : undefined;
    thread ??= evidence?.thread;
    const markers = thread && reply ? await this.markers(mail, thread).catch(() => undefined) : undefined;
    const homes = thread ? this.sql.exec("SELECT id, account, thread, person, text FROM mail_from_home WHERE account = ? AND thread = ? AND key IS NULL AND unsure IN (1, 3)", mail.account, thread).toArray() : [];
    const disputed = this.pending(mail).length || homes.length;
    if (disputed && !resolveThread) evidence = await detail();
    const matches = evidence?.matches;
    const independent = this.row(mail.key)?.tried !== undefined;
    if (independent) this.markCompeting(mail, matches);
    if (independent) for (const marker of markers?.() ?? []) if (marker.state != null) marker.set(2);
    if (independent) for (const row of homes) {
      const other = this.homeMail(row);
      if (matches ? matches(other) : this.possible(mail, other)) this.sql.exec("UPDATE mail_from_home SET unsure = 2 WHERE id = ? AND unsure IN (1, 3)", String(row.id));
    }
    if (independent) await this.courier.gone(mail);
    this.set(mail.key, "sent", independent && reply && !markers ? AMBIGUOUS : undefined, thread);
    if (!independent) this.sql.exec("DELETE FROM mail_from_home WHERE key = ?", mail.key);
  }

  private set(key: string, state: MailOut["state"], error?: string, thread?: string): void {
    this.release(key);
    const mail = state === "sent" ? this.row(key)?.mail : undefined;
    if (mail) this.sql.exec("UPDATE mail_outbox SET mail = ? WHERE key = ?", JSON.stringify({ key, account: mail.account, to: mail.to, subject: mail.subject, text: "", ...(mail.thread ? { thread: mail.thread } : {}) } satisfies MailCompose), key);
    this.sql.exec("UPDATE mail_outbox SET state = ?, error = ?, thread = COALESCE(?, thread), at = ?, due = NULL WHERE key = ? AND state != 'gone'", state, error ?? null, thread ?? null, this.now(), key);
    this.courier.changed(key);
  }
}
